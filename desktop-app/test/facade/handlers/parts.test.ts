import { buildHandlers } from '../../../src/facade/handlers';
import { isForward } from '../../../src/facade/handlers/agentNeeds';
import type { Handler } from '../../../src/facade/types';
import { call, expectShape, fakeRequest, FakeRequestInit, proxyShape, tempStore } from './fakeRequest';

/*
 * The part routes and their versioning as This Mac (UA-545): PartActivity's shapes and codes,
 * PartService's rules, answered from the Build store.
 */

type Body = Record<string, unknown>;
const text = (t: string) => ({ type: 'text', text: t });
const part = (partId: string, version: number | null = null) => ({ type: 'part', partId, version });

describe('part handlers (UA-545)', () => {
  let t: ReturnType<typeof tempStore>;
  let h: Record<string, Handler>;
  beforeEach(() => {
    t = tempStore();
    h = buildHandlers(t.store);
  });
  afterEach(() => t.cleanup());

  const send = (name: string, init: FakeRequestInit = {}, params: Record<string, string> = {}) => call(h[name], init, params);
  const versioning = (name: string, type: string, id: string, init: FakeRequestInit = {}, extra: Record<string, string> = {}) => send(`versioning.${name}`, init, { type, entityId: id, ...extra });

  async function makePart(name: string, partText: string): Promise<string> {
    return ((await send('parts.create', { method: 'POST', body: { name, text: partText } })).body as Body).id as string;
  }

  async function commitPart(id: string, snapshot: Body) {
    const current = (await versioning('draftGet', 'parts', id)).body as Body;
    const saved = await versioning('draftPut', 'parts', id, { method: 'PUT', body: { baseVersion: current.publishedVersion, rev: (current.draft as Body | null)?.rev ?? null, snapshot } });
    return versioning('commit', 'parts', id, { method: 'POST', body: { rev: ((saved.body as Body).draft as Body).rev } });
  }

  async function makeInstruction(name: string, blocks: unknown[]): Promise<string> {
    const id = ((await send('instructions.draft', { method: 'POST', body: { name, blocks } })).body as Body).id as string;
    expect(await versioning('commit', 'instructions', id, { method: 'POST', body: { rev: 1 } })).toEqual({ status: 200, body: { version: 1 } });
    return id;
  }

  it('creates v1 of a part, private to this partition, in the proxy\'s shape, and refuses one that isn\'t a part', async () => {
    const made = await send('parts.create', { method: 'POST', body: { name: '  Citations ', text: 'Cite sources.', fromInstructionId: 'ins-1' } });
    expectShape(made.body, proxyShape('part'));
    expect(made.body).toMatchObject({ version: 1, name: 'Citations', text: 'Cite sources.', role: 'OWNER', creatorId: 'local', creatorName: null, visibility: 'private', draft: null });
    const id = (made.body as Body).id as string;
    expect((await versioning('versions', 'parts', id)).body).toMatchObject({ versions: [{ version: 1, reason: 'CREATED', details: { fromInstruction: 'ins-1' } }] });
    const refusals: [Body, string, Body?][] = [
      [{ name: ' ', text: 'x' }, 'PART_NAME_BLANK'],
      [{ name: 'x'.repeat(201), text: 'x' }, 'PART_NAME_TOO_LONG', { max: '200' }],
      [{ name: 'N', text: ' \n' }, 'PART_TEXT_BLANK'],
      [{ name: 'N', text: 'x'.repeat(350_001) }, 'PART_TEXT_TOO_LONG', { max: '350000' }],
      [{ name: 'N' }, 'INVALID_REQUEST_FORMAT'],
    ];
    for (const [body, code, params] of refusals) expect(await send('parts.create', { method: 'POST', body })).toMatchObject({ status: 400, body: { code, ...(params && { params }) } });
    expect(t.store.pendingParts('local').map((p) => p.id)).toEqual([id]);
  });

  it('starts a part as a draft at version 0, lists it with this partition\'s parts newest first, and pages them by offset', async () => {
    const first = await makePart('First', 'one');
    const started = await send('parts.draft', { method: 'POST', body: { name: 'Draft only', text: 'later' } });
    expectShape(started.body, proxyShape('createdDraft'));
    const draftId = (started.body as Body).id as string;
    const second = await makePart('Second', 'two');
    t.store.putPart('local', { id: 'PRT-library', origin: 'account', role: 'VIEW', pendingSync: false, snapshot: { id: 'PRT-library', version: 3, name: 'Library', text: 'lib', role: 'VIEW', creatorId: 'cus_9', creatorName: 'maria', visibility: 'public' } });

    const page = (await send('parts.list')).body as { parts: Body[]; nextCursor: string | null };
    expectShape(page, proxyShape('parts'));
    expect(page.parts.map((p) => [p.name, p.version])).toEqual([['Second', 1], ['Draft only', 0], ['First', 1]]);
    expect(page.parts[1]).toMatchObject({ id: draftId, text: 'later', draft: { baseVersion: 0 } });
    expect(page.nextCursor).toBeNull();
    const one = (await send('parts.list', { query: { scope: 'mine', limit: '1' } })).body as { parts: Body[]; nextCursor: string };
    expect([one.parts.map((p) => p.id), one.nextCursor]).toEqual([[second], '1']);
    const next = (await send('parts.list', { query: { cursor: one.nextCursor, limit: '1' } })).body as { parts: Body[]; nextCursor: string };
    expect([next.parts.map((p) => p.id), next.nextCursor]).toEqual([[draftId], '2']);
    expect(((await send('parts.list', { query: { cursor: '2', limit: '500' } })).body as { parts: Body[] }).parts.map((p) => p.id)).toEqual([first]);
    expect(await send('parts.list', { query: { scope: 'everything' } })).toMatchObject({ status: 400, body: { code: 'PART_SCOPE_UNKNOWN', params: { scope: 'everything' } } });
    expect(await send('parts.list', { query: { cursor: 'abc' } })).toMatchObject({ status: 400, body: { code: 'INVALID_REQUEST' } });
    for (const scope of ['shared', 'library', 'all']) expect(isForward(await h['parts.list'](fakeRequest({ query: { scope } }), {}))).toBe(true);

    expect(await send('parts.get', {}, { partId: draftId })).toMatchObject({ status: 404, body: { code: 'PART_NOT_FOUND', params: { name: draftId } } });
    expect(await versioning('commit', 'parts', draftId, { method: 'POST', body: { rev: 1 } })).toEqual({ status: 200, body: { version: 1 } });
    expect((await send('parts.get', {}, { partId: draftId })).body).toMatchObject({ version: 1, name: 'Draft only', text: 'later' });
    expect((await versioning('versions', 'parts', draftId)).body).toMatchObject({ versions: [{ version: 1, reason: 'CREATED' }] });
    expect(t.store.pendingParts('local').map((p) => p.id).sort()).toEqual([first, second, draftId].sort());
  });

  it('answers a version it holds, refuses one it doesn\'t, and lists the instructions that place it', async () => {
    const id = await makePart('Citations', 'Cite sources.');
    expect(await commitPart(id, { name: 'Citations', text: 'Cite every source.' })).toEqual({ status: 200, body: { version: 2 } });
    const v1 = await send('parts.version', { query: { version: '1' } }, { partId: id });
    expectShape(v1.body, proxyShape('part'));
    expect(v1.body).toMatchObject({ id, version: 1, text: 'Cite sources.' });
    expect((await send('parts.version', { query: { version: '2' } }, { partId: id })).body).toMatchObject({ version: 2, text: 'Cite every source.' });
    expect(await send('parts.version', { query: { version: '9' } }, { partId: id })).toMatchObject({ status: 404, body: { code: 'PART_NOT_FOUND' } });
    expect(await send('parts.version', {}, { partId: id })).toMatchObject({ status: 400, body: { code: 'MISSING_PARAMETER', params: { name: 'version' } } });

    const follower = await makeInstruction('Follower', [text('Intro.'), part(id)]);
    const pinned = await makeInstruction('Pinned', [text('Intro.'), part(id, 1)]);
    const followers = await send('parts.followers', {}, { partId: id });
    expectShape(followers.body, proxyShape('partFollowers'));
    expect(followers.body).toEqual({ followers: [{ instructionId: follower, name: 'Follower', mode: 'latest', pinnedVersion: null }, { instructionId: pinned, name: 'Pinned', mode: 'pinned', pinnedVersion: 1 }], hidden: 0, failed: [] });
    expect(await send('parts.followers', {}, { partId: 'nope' })).toMatchObject({ status: 404, body: { code: 'PART_NOT_FOUND', params: { name: 'nope' } } });
    expect(await commitPart(id, { name: 'Citations', text: 'Cite every source.' })).toMatchObject({ status: 400, body: { code: 'VERSION_NOTHING_TO_COMMIT' } });
    expect(await commitPart(id, { name: ' ', text: 'x' })).toMatchObject({ status: 400, body: { code: 'PART_NAME_BLANK' } });
    const t2 = await versioning('draftPut', 'parts', id, { method: 'PUT', body: { baseVersion: 2, rev: 1, snapshot: { name: 'x'.repeat(201), text: 'x' } } });
    expect(t2).toMatchObject({ status: 400, body: { code: 'PART_NAME_TOO_LONG' } });
  });

  it('deletes a part nothing uses; refuses one in use with its users\' names, unless freezeOwn turns each box into its text (PART_REMOVED)', async () => {
    const unused = await makePart('Unused', 'u');
    const r = await h['parts.delete'](fakeRequest({ method: 'DELETE' }), { partId: unused });
    expect(r.status).toBe(204);
    expect(await send('parts.get', {}, { partId: unused })).toMatchObject({ status: 404 });

    const id = await makePart('Citations', 'Cite sources.');
    const a = await makeInstruction('Alpha', [text('Intro.'), part(id), text('Outro.')]);
    const b = await makeInstruction('Beta', [part(id, 1)]);
    expect(await send('parts.delete', { method: 'DELETE' }, { partId: id })).toMatchObject({ status: 409, body: { code: 'PART_IN_USE', params: { names: 'Alpha, Beta', count: '2', blocking: '0' } } });
    const frozen = await h['parts.delete'](fakeRequest({ method: 'DELETE', query: { freezeOwn: 'true' } }), { partId: id });
    expect(frozen.status).toBe(204);
    const alpha = (await send('instructions.version', { query: { instructionId: a, version: '2' } })).body as Body;
    expect(alpha).toMatchObject({ instruction: 'Intro.\n\nCite sources.\n\nOutro.', blocks: [text('Intro.'), text('Cite sources.'), text('Outro.')], parts: [] });
    expect((await send('versioning.versions', {}, { type: 'instructions', entityId: b })).body).toMatchObject({ publishedVersion: 2, versions: [{ version: 2, reason: 'PART_REMOVED', details: { partId: id } }, { version: 1 }] });
    expect(t.store.followersOf('local', id)).toEqual([]);
    expect(await send('parts.get', {}, { partId: id })).toMatchObject({ status: 404 });

    t.store.putPart('local', { id: 'PRT-theirs', origin: 'account', role: 'VIEW', pendingSync: false, snapshot: { id: 'PRT-theirs', version: 1, name: 'Theirs', text: 't', role: 'VIEW', creatorId: 'cus_9' } });
    expect(await send('parts.delete', { method: 'DELETE' }, { partId: 'PRT-theirs' })).toMatchObject({ status: 403, body: { code: 'PART_DELETE_FORBIDDEN' } });
    expect(await send('parts.delete', { method: 'DELETE' }, { partId: 'nope' })).toMatchObject({ status: 404, body: { code: 'PART_NOT_FOUND' } });
    const shared = await makePart('Shared', 's');
    t.store.putInstruction('local', { id: 'INS-viewer', origin: 'account', role: 'VIEW', pendingSync: false, snapshot: { id: 'INS-viewer', version: 1, name: 'Viewer', instruction: 's', blocks: [part(shared)], parts: [] } });
    expect(await send('parts.delete', { method: 'DELETE', query: { freezeOwn: 'true' } }, { partId: shared })).toMatchObject({ status: 409, body: { code: 'PART_IN_USE', params: { names: 'Viewer', count: '1', blocking: '1' } } });
  });

  it('a read-only part pulled from the account renders at the version it holds and can\'t be changed here', async () => {
    t.store.putPart('local', { id: 'PRT-lib', origin: 'account', role: 'VIEW', pendingSync: false, snapshot: { id: 'PRT-lib', version: 3, name: 'Library part', text: 'Public text.', role: 'VIEW', creatorId: 'cus_9', creatorName: 'maria', visibility: 'public' } });
    const id = await makeInstruction('Uses the Library', [text('Intro.'), part('PRT-lib', 3)]);
    const v1 = (await send('instructions.version', { query: { instructionId: id, version: '1' } })).body as Body;
    expect(v1.instruction).toBe('Intro.\n\nPublic text.');
    expect(v1.parts).toEqual([{ partId: 'PRT-lib', name: 'Library part', creatorName: 'maria', visibility: 'public', role: 'VIEW', version: 3, renderedVersion: 3, latestVersion: 3, unavailable: false, text: 'Public text.' }]);
    const draft = await send('instructions.draft', { method: 'POST', body: { name: 'Older pin', blocks: [part('PRT-lib', 2)] } });
    expect(await versioning('commit', 'instructions', (draft.body as Body).id as string, { method: 'POST', body: { rev: 1 } }))
      .toMatchObject({ status: 400, body: { code: 'PART_VERSION_NOT_FOUND', params: { name: 'Library part', version: '2' } } });
    expect(await versioning('draftPut', 'parts', 'PRT-lib', { method: 'PUT', body: { baseVersion: 3, rev: null, snapshot: { name: 'Mine', text: 'x' } } })).toMatchObject({ status: 403, body: { code: 'VERSION_NOT_EDITABLE' } });
    expect((await versioning('draftGet', 'parts', 'PRT-lib')).body).toMatchObject({ publishedVersion: 3, draft: null, rebaseable: false });
    expect((await versioning('versions', 'parts', 'PRT-lib')).body).toMatchObject({ publishedVersion: 3, versions: [{ version: 3, reason: 'BASELINE' }] });
  });
});
