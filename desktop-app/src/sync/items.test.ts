import { buildHandlers } from '../facade/handlers';
import type { Handler, HostIdentity } from '../facade/types';
import { PUSHED_TABLES } from '../store/buildStore';
import { call, FakeRequestInit } from '../../test/facade/handlers/fakeRequest';
import { FAKE_ACCOUNT } from '../../test/sync/fakeSyncServer';
import { Harness, harness, LOCAL, synced, USER } from '../../test/sync/harness';
import { BACKOFF_MS } from './syncEngine';

/*
 * Parts and instructions in the Build sync (UA-549, design rules 33 to 36) against the fake
 * server's UA-548 contract: pushed in dependency order with their id maps applied before anything
 * naming them goes, last writer wins both ways, tombstones, SYNC_UNKNOWN_PART requeued after the
 * next pull, the pinned clamp, SYNC_FORBIDDEN, read-only parts never pushed, and the counts.
 */

const SIGNED_IN: HostIdentity = { mode: 'signedIn', user: USER };
const P = USER.id;
type Body = Record<string, unknown>;
const text = (t: string) => ({ type: 'text' as const, text: t });
const partBlock = (partId: string, version: number | null = null) => ({ type: 'part' as const, partId, version });

describe('SyncEngine: parts and instructions (UA-549)', () => {
  let h: Harness;
  let handlers: Record<string, Handler>;
  afterEach(() => {
    h?.cleanup();
    h = undefined as unknown as Harness;
  });

  async function start(identity: HostIdentity = SIGNED_IN): Promise<void> {
    h = await harness({ identity });
    handlers = buildHandlers(h.store);
  }

  const send = (name: string, init: FakeRequestInit = {}, params: Record<string, string> = {}) =>
    call(handlers[name], { identity: SIGNED_IN, partition: P, ...init }, params);

  async function makePart(name: string, partText: string): Promise<string> {
    return ((await send('parts.create', { method: 'POST', body: { name, text: partText } })).body as Body).id as string;
  }

  async function makeInstruction(name: string, blocks: unknown[]): Promise<string> {
    const id = ((await send('instructions.draft', { method: 'POST', body: { name, blocks } })).body as Body).id as string;
    expect(await send('versioning.commit', { method: 'POST', body: { rev: 1 } }, { type: 'instructions', entityId: id })).toMatchObject({ status: 200 });
    return id;
  }

  async function commitPart(id: string, partText: string) {
    const current = (await send('versioning.draftGet', {}, { type: 'parts', entityId: id })).body as Body;
    const saved = await send('versioning.draftPut', { method: 'PUT', body: { baseVersion: current.publishedVersion, rev: (current.draft as Body | null)?.rev ?? null, snapshot: { name: h.store.part(P, id)!.name, text: partText } } }, { type: 'parts', entityId: id });
    return send('versioning.commit', { method: 'POST', body: { rev: ((saved.body as Body).draft as Body).rev } }, { type: 'parts', entityId: id });
  }

  const pushedTables = () => h.server.pushes.map((push) => Object.keys(push as object));

  it('pushes parts alone, then instructions alone with the server\'s part ids in their blocks, then the rest with the server\'s instruction id on messages and jobs', async () => {
    await start();
    const cite = await makePart('Citations', 'Cite sources.');
    const ins = await makeInstruction('Analyst', [text('You are an analyst.'), partBlock(cite)]);
    const conversation = h.store.createConversation(P, { title: 'With it' });
    const message = h.store.appendMessage(P, { conversationId: conversation.id, role: 'user', content: 'q', instructionId: ins, instructionVersion: '1' });
    const job = h.store.putJob(P, { status: 'finished', conversationId: conversation.id, instructionId: ins, instructionVersion: '1' });
    h.engine.start();
    await synced(h);

    expect(pushedTables().slice(0, 2)).toEqual([['parts'], ['instructions']]);
    const [first, second, third] = h.server.pushes as Record<string, Body[]>[];
    expect(first.parts).toEqual([{ id: cite, updatedAt: expect.any(String), name: 'Citations', snapshot: { name: 'Citations', text: 'Cite sources.' } }]);
    const serverPart = [...h.server.parts.keys()][0];
    expect(serverPart).toMatch(/^PRT-/);
    expect(second.instructions).toEqual([{
      id: ins, updatedAt: expect.any(String), name: 'Analyst',
      snapshot: { name: 'Analyst', instruction: 'You are an analyst.\n\nCite sources.', blocks: [text('You are an analyst.'), partBlock(serverPart)], frozen: { [serverPart]: { name: 'Citations', version: 1, text: 'Cite sources.' } } },
    }]);
    const serverInstruction = [...h.server.instructions.keys()][0];
    expect(serverInstruction).toMatch(/^INS-/);
    expect(h.server.instructions.get(serverInstruction)!.clientId).toBe(ins);
    expect(h.server.textOf(serverInstruction)).toBe('You are an analyst.\n\nCite sources.');
    expect((third.messages as Body[])[0]).toMatchObject({ id: message.id, instructionId: serverInstruction, instructionVersion: '1' });
    expect(((third.jobs as Body[])[0].record as Body)).toMatchObject({ jobId: job.id, instructionId: serverInstruction });

    expect(h.store.part(P, cite)).toBeNull();
    expect(h.store.part(P, serverPart)).toMatchObject({ name: 'Citations', version: 1 });
    expect(h.store.instruction(P, serverInstruction)).toMatchObject({ name: 'Analyst', version: 1 });
    expect(h.store.followersOf(P, serverPart).map((f) => f.instructionId)).toEqual([serverInstruction]);
    expect(h.store.message(P, message.id)!.instructionId).toBe(serverInstruction);
    expect(h.store.job(P, job.id)!.instructionId).toBe(serverInstruction);
    expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
    expect(h.log).toHaveBeenCalledWith('parts mapped', { parts: 1 });
    expect(h.log).toHaveBeenCalledWith('instructions mapped', { instructions: 1 });
  });

  it('a lost reply to the parts push re-pushes without a duplicate: the server answers the same map by client id', async () => {
    await start();
    const cite = await makePart('Citations', 'Cite sources.');
    await makeInstruction('Analyst', [text('Intro.'), partBlock(cite)]);
    h.server.loseReplies = 1;
    h.engine.start();
    await synced(h);
    expect(h.engine.status().phase).toBe('offline');
    expect(h.store.part(P, cite)).not.toBeNull();
    await h.timers.advance(BACKOFF_MS[0]);
    await synced(h);

    expect(h.server.parts.size).toBe(1);
    expect(h.server.instructions.size).toBe(1);
    const serverPart = [...h.server.parts.keys()][0];
    expect(h.store.parts(P).map((p) => p.id)).toEqual([serverPart]);
    expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
  });

  it('last writer wins both ways: a later server edit is pulled, a later Mac edit is taken; a server part change reaches the follower\'s text', async () => {
    await start();
    const cite = await makePart('Citations', 'Cite sources.');
    await makeInstruction('Analyst', [text('Intro.'), partBlock(cite)]);
    h.engine.start();
    await synced(h);
    const serverPart = [...h.server.parts.keys()][0];
    const serverInstruction = [...h.server.instructions.keys()][0];

    h.clock.now += 60_000;
    h.server.putPart({ id: serverPart, name: 'Citations', text: 'Cite every source with a link.' });
    await h.engine.syncNow();
    expect(h.store.part(P, serverPart)).toMatchObject({ version: 2, origin: 'account', role: 'OWNER' });
    expect(h.server.textOf(serverInstruction)).toBe('Intro.\n\nCite every source with a link.');
    const pulled = (await send('instructions.version', { query: { instructionId: serverInstruction, version: '2' } })).body as Body;
    expect(pulled).toMatchObject({ instruction: 'Intro.\n\nCite every source with a link.', parts: [{ partId: serverPart, renderedVersion: 2, latestVersion: 2 }] });
    expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);

    h.clock.now += 60_000;
    expect(await commitPart(serverPart, 'Cite every source, with its date.')).toEqual({ status: 200, body: { version: 3 } });
    await h.engine.syncNow();
    expect((h.server.parts.get(serverPart)!.versions.at(-1) as Body).text).toBe('Cite every source, with its date.');
    expect(h.server.textOf(serverInstruction)).toBe('Intro.\n\nCite every source, with its date.');
    expect((await send('instructions.version', { query: { instructionId: serverInstruction, version: '3' } })).body).toMatchObject({ instruction: 'Intro.\n\nCite every source, with its date.' });
    expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
  });

  it('a tombstone wins over an edit on either side, and the creator-only rule answers SYNC_FORBIDDEN, which clears the mark', async () => {
    await start();
    const unused = await makePart('Unused', 'u');
    const ins = await makeInstruction('Doomed', [text('x')]);
    h.engine.start();
    await synced(h);
    const serverPart = [...h.server.parts.values()].find((p) => p.clientId === unused)!.id;
    const serverInstruction = [...h.server.instructions.values()].find((i) => i.clientId === ins)!.id;

    expect((await send('parts.delete', { method: 'DELETE' }, { partId: serverPart })).status).toBe(204);
    await h.engine.syncNow();
    expect(h.server.parts.get(serverPart)!.deletedAt).toBeTruthy();
    expect((h.server.pushes.at(-1) as { tombstones: Body[] }).tombstones).toEqual([{ table: 'parts', id: serverPart, deletedAt: expect.any(String) }]);

    h.server.deleteItem('instructions', serverInstruction);
    h.clock.now += 60_000;
    await h.engine.syncNow();
    expect(h.store.instruction(P, serverInstruction)).toBeNull();

    // Someone else's part, shared with this account to edit: deleting it here is refused there, and the account's copy comes back here.
    const theirs = h.server.putPart({ name: 'Shared with me', text: 't', creator: 'someone-else', role: 'EDIT', creatorName: 'maria' });
    await h.engine.syncNow();
    expect(h.store.part(P, theirs.id)).toMatchObject({ role: 'EDIT', origin: 'account' });
    expect(await send('parts.delete', { method: 'DELETE' }, { partId: theirs.id })).toMatchObject({ status: 403 });
    h.store.deletePart(P, theirs.id);
    await h.engine.syncNow();
    expect(h.server.parts.get(theirs.id)!.deletedAt ?? null).toBeNull();
    expect(h.log).toHaveBeenCalledWith('tombstone refused', { table: 'parts', code: 'SYNC_FORBIDDEN' });
    expect(h.store.part(P, theirs.id)).toMatchObject({ name: 'Shared with me', role: 'EDIT' });
    expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);

    // A pushed change to an instruction this account may only read is refused, and its mark goes.
    const readOnly = h.server.putInstruction({ name: 'Read only', blocks: [text('Theirs.')], creator: 'someone-else', role: 'VIEW' });
    await h.engine.syncNow();
    h.store.putInstruction(P, { id: readOnly.id, origin: 'account', role: 'EDIT', version: 2, pendingSync: true, snapshot: { name: 'Read only', instruction: 'Mine.', blocks: [text('Mine.')], frozen: {} } });
    await h.engine.syncNow();
    expect(h.log).toHaveBeenCalledWith('row forbidden', { table: 'instructions', code: 'SYNC_FORBIDDEN' });
    expect(h.server.textOf(readOnly.id)).toBe('Theirs.');
    expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
    expect(FAKE_ACCOUNT).toBe('me');
  });

  it('a part someone else\'s instruction places can\'t be deleted on the server: PART_IN_USE restores it here; the creator\'s own instructions get its text', async () => {
    await start();
    const cite = await makePart('Citations', 'Cite sources.');
    const mine = await makeInstruction('Mine', [text('Intro.'), partBlock(cite)]);
    h.engine.start();
    await synced(h);
    const serverPart = [...h.server.parts.keys()][0];
    const serverMine = [...h.server.instructions.values()].find((i) => i.clientId === mine)!.id;
    h.server.putInstruction({ name: 'Theirs', blocks: [partBlock(serverPart)], creator: 'someone-else', role: 'VIEW' });
    await h.engine.syncNow();

    h.store.deletePart(P, serverPart);
    await h.engine.syncNow();
    expect(h.log).toHaveBeenCalledWith('tombstone refused', { table: 'parts', code: 'PART_IN_USE' });
    expect(h.server.parts.get(serverPart)!.deletedAt ?? null).toBeNull();
    expect(h.store.part(P, serverPart)).toMatchObject({ name: 'Citations' });
    expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);

    const alone = await makePart('Alone', 'Only mine.');
    const own = await makeInstruction('Own', [text('Intro.'), partBlock(alone)]);
    await h.engine.syncNow();
    const serverAlone = [...h.server.parts.values()].find((p) => p.clientId === alone)!.id;
    const serverOwn = [...h.server.instructions.values()].find((i) => i.clientId === own)!.id;
    h.store.deletePart(P, serverAlone);
    await h.engine.syncNow();
    expect(h.server.parts.get(serverAlone)!.deletedAt).toBeTruthy();
    expect(h.server.textOf(serverOwn)).toBe('Intro.\n\nOnly mine.');
    expect(h.server.textOf(serverMine)).toBe('Intro.\n\nCite sources.');
  });

  it('a pulled item whose clientId is a local row is that row under its server id: no duplicate after a lost reply; a pulled message keeps its instruction', async () => {
    await start();
    const cite = await makePart('Citations', 'Cite sources.');
    const ins = await makeInstruction('Analyst', [text('Intro.'), partBlock(cite)]);
    h.store.applyPull(P, {
      parts: [{ id: 'PRT-0b5e3f2a-6c1d-4e8f-9a7b-1c2d3e4f5a6b', clientId: cite, name: 'Citations', version: 1, role: 'OWNER', creatorName: null, updatedAt: '2027-01-01T00:00:00.000Z', snapshot: { name: 'Citations', text: 'Cite sources.' } }],
      instructions: [{
        id: 'INS-1f2e3d4c-5b6a-4789-8a9b-0c1d2e3f4a5b', clientId: ins, name: 'Analyst', version: 1, role: 'OWNER', creatorName: null, updatedAt: '2027-01-01T00:00:00.000Z',
        snapshot: { name: 'Analyst', instruction: 'Intro.\n\nCite sources.', blocks: [text('Intro.'), partBlock('PRT-0b5e3f2a-6c1d-4e8f-9a7b-1c2d3e4f5a6b')], frozen: {} },
      }],
    });
    expect(h.store.parts(P).map((p) => p.id)).toEqual(['PRT-0b5e3f2a-6c1d-4e8f-9a7b-1c2d3e4f5a6b']);
    expect(h.store.instructions(P).map((i) => i.id)).toEqual(['INS-1f2e3d4c-5b6a-4789-8a9b-0c1d2e3f4a5b']);
    expect(h.store.followersOf(P, 'PRT-0b5e3f2a-6c1d-4e8f-9a7b-1c2d3e4f5a6b').map((f) => f.instructionId)).toEqual(['INS-1f2e3d4c-5b6a-4789-8a9b-0c1d2e3f4a5b']);
    expect(h.store.instructionVersions(P, 'INS-1f2e3d4c-5b6a-4789-8a9b-0c1d2e3f4a5b').map((v) => v.version)).toEqual([1]);

    const conversation = '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f';
    const message = '4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f7a';
    h.store.applyPull(P, {
      conversations: [{ id: conversation, title: 'Pulled', createdAt: '2027-01-01T00:00:00.000Z', updatedAt: '2027-01-01T00:00:00.000Z' }],
      messages: [{ id: message, conversationId: conversation, role: 'user', text: 'Hi', createdAt: '2027-01-01T00:00:00.000Z', instructionId: 'INS-1f2e3d4c-5b6a-4789-8a9b-0c1d2e3f4a5b', instructionVersion: 1 }],
    });
    expect(h.store.message(P, message)).toMatchObject({ instructionId: 'INS-1f2e3d4c-5b6a-4789-8a9b-0c1d2e3f4a5b', instructionVersion: '1' });
  });

  it('keeps an instruction whose part the server doesn\'t have pending, and pushes it again after the next pull brings the part', async () => {
    await start();
    h.store.putPart(P, { id: 'PRT-0b5e3f2a-6c1d-4e8f-9a7b-1c2d3e4f5a6b', origin: 'account', role: 'VIEW', pendingSync: false, snapshot: { id: 'PRT-0b5e3f2a-6c1d-4e8f-9a7b-1c2d3e4f5a6b', version: 1, name: 'Library', text: 'Public.', creatorId: 'cus_9', creatorName: 'maria', visibility: 'public' } });
    const ins = await makeInstruction('Uses the Library', [text('Intro.'), partBlock('PRT-0b5e3f2a-6c1d-4e8f-9a7b-1c2d3e4f5a6b', 1)]);
    h.engine.start();
    await synced(h);
    expect(h.server.instructions.size).toBe(0);
    expect(h.store.instruction(P, ins)).not.toBeNull();
    expect(h.store.pendingInstructions(P).map((i) => i.id)).toEqual([ins]);
    expect(h.server.pushes.filter((push) => 'instructions' in (push as object))).toHaveLength(2);

    h.server.putPart({ id: 'PRT-0b5e3f2a-6c1d-4e8f-9a7b-1c2d3e4f5a6b', name: 'Library', text: 'Public.', creator: 'cus_9', role: 'VIEW', visibility: 'public' });
    await h.engine.syncNow();
    expect(h.server.instructions.size).toBe(1);
    expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
    expect(h.server.pushes.some((push) => JSON.stringify(push).includes('"parts":'))).toBe(false);
  });

  it('after a sync the server\'s numbering is the truth: offline commits squashed into one version drop the numbers above it, and the next commit follows the server\'s', async () => {
    await start();
    const cite = await makePart('Citations', 'one');
    h.engine.start();
    await synced(h);
    const serverPart = [...h.server.parts.keys()][0];
    expect(h.store.partVersions(P, serverPart).map((v) => [v.version, (v.record as { reason: string }).reason])).toEqual([[1, 'CREATED']]);
    expect(cite).not.toBe(serverPart);

    h.engine.stop();
    h.clock.now += 60_000;
    expect(await commitPart(serverPart, 'two')).toMatchObject({ status: 200, body: { version: 2 } });
    expect(await commitPart(serverPart, 'three')).toMatchObject({ status: 200, body: { version: 3 } });
    h.clock.now += 1_000;
    h.engine.start();
    await synced(h);
    await h.engine.syncNow();
    expect(h.server.parts.get(serverPart)!.versions).toHaveLength(2);
    expect(h.store.part(P, serverPart)).toMatchObject({ version: 2 });
    expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
    expect(h.store.partVersions(P, serverPart).map((v) => [v.version, (v.record as { snapshot: { text: string } }).snapshot.text])).toEqual([[1, 'one'], [2, 'three']]);

    expect(await commitPart(serverPart, 'four')).toMatchObject({ status: 200, body: { version: 3 } });
    expect(h.store.partVersions(P, serverPart).map((v) => [v.version, (v.record as { snapshot: { text: string } }).snapshot.text])).toEqual([[1, 'one'], [2, 'three'], [3, 'four']]);
    expect((await send('parts.version', { query: { version: '3' } }, { partId: serverPart })).body).toMatchObject({ text: 'four' });
  });

  it('takes the server\'s pinned clamp: a block pinned past the part\'s latest is pinned to it, the row rewritten and not pending', async () => {
    await start();
    const cite = await makePart('Citations', 'one');
    h.engine.start();
    await synced(h);
    const serverPart = [...h.server.parts.keys()][0];
    h.engine.stop();
    expect(await commitPart(serverPart, 'two')).toMatchObject({ status: 200, body: { version: 2 } });
    h.store.clearPending(P, 'build_parts', [{ id: serverPart }]);
    const ins = await makeInstruction('Pinned to two', [text('Intro.'), partBlock(serverPart, 2)]);
    h.engine.start();
    await synced(h);
    await h.engine.syncNow();
    await synced(h);

    const serverInstruction = [...h.server.instructions.keys()][0];
    const row = h.store.instruction(P, serverInstruction)!;
    expect((row.snapshot as Body).blocks).toEqual([text('Intro.'), partBlock(serverPart, 1)]);
    expect((row.snapshot as Body).instruction).toBe('Intro.\n\none');
    expect(h.store.pendingInstructions(P)).toEqual([]);
    expect(h.store.instruction(P, ins)).toBeNull();
    expect(cite).not.toBe(serverPart);
  });

  it('never pushes a read-only part pulled for an instruction, nor anything that is only a draft', async () => {
    await start();
    h.server.putPart({ id: 'PRT-1f2e3d4c-5b6a-4789-8a9b-0c1d2e3f4a5b', name: 'Library', text: 'Public.', creator: 'cus_9', role: 'VIEW', creatorName: 'maria', visibility: 'public' });
    h.engine.start();
    await synced(h);
    expect(h.store.part(P, 'PRT-1f2e3d4c-5b6a-4789-8a9b-0c1d2e3f4a5b')).toMatchObject({ role: 'VIEW', origin: 'account' });
    expect((await send('parts.get', {}, { partId: 'PRT-1f2e3d4c-5b6a-4789-8a9b-0c1d2e3f4a5b' })).body).toMatchObject({ creatorId: '', creatorName: 'maria', visibility: 'shared', role: 'VIEW' });
    h.store.raw('update build_parts set pending_sync = 1');
    await send('parts.draft', { method: 'POST', body: { name: 'Draft only', text: 'later' } });
    await send('instructions.draft', { method: 'POST', body: { name: 'Draft only', blocks: [text('later')] } });
    const pushes = h.server.pushes.length;
    await h.engine.syncNow();
    expect(h.server.pushes.length).toBe(pushes);
    expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
    expect(h.server.parts.size).toBe(1);
  });

  it('counts this Mac\'s instructions and parts in the attach offer and its status, and attaches them', async () => {
    await start(LOCAL);
    const local = { identity: LOCAL, partition: 'local' };
    const cite = ((await call(handlers['parts.create'], { ...local, method: 'POST', body: { name: 'Citations', text: 'Cite sources.' } })).body as Body).id as string;
    const draft = ((await call(handlers['instructions.draft'], { ...local, method: 'POST', body: { name: 'Mine', blocks: [partBlock(cite)] } })).body as Body).id as string;
    await call(handlers['versioning.commit'], { ...local, method: 'POST', body: { rev: 1 } }, { type: 'instructions', entityId: draft });
    const offers: unknown[] = [];
    h.engine.onAttachOffer((offer) => offers.push(offer));
    h.engine.start();
    expect(h.engine.status().local).toEqual({ conversations: 0, agents: 0, jobs: 0, instructions: 1, parts: 1, connectors: 0 });
    h.identity.set(SIGNED_IN);
    await synced(h);
    expect(offers).toEqual([{ account: USER, conversations: 0, agents: 0, jobs: 0, instructions: 1, parts: 1, connectors: 0, keys: [] }]);
    await h.engine.attachLocalData();
    await synced(h);
    expect(h.server.parts.size).toBe(1);
    expect(h.server.instructions.size).toBe(1);
    expect(h.engine.partitions()[0].counts).toMatchObject({ instructions: 1, parts: 1 });
    expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
  });
});
