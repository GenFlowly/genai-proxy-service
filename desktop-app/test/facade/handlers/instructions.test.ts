import { buildHandlers } from '../../../src/facade/handlers';
import type { Handler, HostIdentity } from '../../../src/facade/types';
import { call, expectShape, FakeRequestInit, proxyShape, tempStore } from './fakeRequest';

/*
 * The instruction routes and their versioning as This Mac (UA-545): the proxy's shapes, its commit
 * rules (InstructionVersionAdapter, InstructionComposer) and the part re-render cascade (rules 7,
 * 8 and 29), answered from the Build store.
 */

type Body = Record<string, unknown>;
const text = (t: string) => ({ type: 'text', text: t });
const part = (partId: string, version: number | null = null) => ({ type: 'part', partId, version });

describe('instruction handlers (UA-545)', () => {
  let t: ReturnType<typeof tempStore>;
  let h: Record<string, Handler>;
  beforeEach(() => {
    t = tempStore();
    h = buildHandlers(t.store);
  });
  afterEach(() => t.cleanup());

  const send = (name: string, init: FakeRequestInit = {}, params: Record<string, string> = {}) => call(h[name], init, params);
  const versioning = (name: string, type: string, id: string, init: FakeRequestInit = {}, extra: Record<string, string> = {}) => send(`versioning.${name}`, init, { type, entityId: id, ...extra });

  /** A part at v1 made as This Mac. */
  async function makePart(name: string, partText: string): Promise<string> {
    const made = await send('parts.create', { method: 'POST', body: { name, text: partText } });
    expect(made.status).toBe(200);
    return (made.body as Body).id as string;
  }

  /** A new instruction through its draft and first commit; its id. */
  async function makeInstruction(name: string, blocks: unknown[]): Promise<string> {
    const started = await send('instructions.draft', { method: 'POST', body: { name, blocks } });
    expect(started.status).toBe(200);
    const id = (started.body as Body).id as string;
    const draft = await versioning('draftGet', 'instructions', id);
    const committed = await versioning('commit', 'instructions', id, { method: 'POST', body: { rev: ((draft.body as Body).draft as Body).rev } });
    expect(committed).toEqual({ status: 200, body: { version: 1 } });
    return id;
  }

  /** Saves a draft over the published version and commits it; the answer. */
  async function commitDraft(type: string, id: string, snapshot: Body, message?: string) {
    const current = await versioning('draftGet', type, id);
    const base = (current.body as Body).publishedVersion as number;
    const rev = ((current.body as Body).draft as Body | null)?.rev ?? null;
    const saved = await versioning('draftPut', type, id, { method: 'PUT', body: { baseVersion: base, rev, snapshot } });
    expect(saved.status).toBe(200);
    return versioning('commit', type, id, { method: 'POST', body: { rev: ((saved.body as Body).draft as Body).rev, ...(message && { message }) } });
  }

  const version = async (id: string, v: number) => (await send('instructions.version', { query: { instructionId: id, version: String(v) } })).body as Body;

  it('starts an instruction as a draft at version 0, lists it first, and its first commit makes v1 in the proxy\'s shapes', async () => {
    const started = await send('instructions.draft', { method: 'POST', body: { name: 'Analyst', blocks: [text('You are an analyst.')] } });
    expectShape(started.body, proxyShape('createdDraft'));
    const id = (started.body as Body).id as string;
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const older = await makeInstruction('Older', [text('Be brief.')]);

    let list = (await send('instructions.list')).body as { instructions: Body[] };
    expectShape(list, proxyShape('instructions'));
    expect(list.instructions.map((i) => [i.id, i.version, i.name])).toEqual([[id, 0, 'Analyst'], [older, 1, 'Older']]);
    expect(list.instructions[0]).toMatchObject({ instruction: 'You are an analyst.', draft: { baseVersion: 0 }, role: 'OWNER' });
    expect(list.instructions[1]).toMatchObject({ usageCount: 0, lastUsedAt: null, draft: null });
    expect(t.store.pendingInstructions('local').map((i) => i.id)).toEqual([older]);

    const draft = await versioning('draftGet', 'instructions', id);
    expectShape(draft.body, proxyShape('itemDraft'));
    expect(draft.body).toMatchObject({ publishedVersion: 0, draft: { baseVersion: 0, rev: 1 }, snapshot: { name: 'Analyst', blocks: [text('You are an analyst.')] }, rebaseable: false });
    expect(await versioning('commit', 'instructions', id, { method: 'POST', body: { rev: 1, message: 'First' } })).toEqual({ status: 200, body: { version: 1 } });

    const v1 = await version(id, 1);
    expectShape(v1, proxyShape('instruction'));
    expect(v1).toMatchObject({ id, version: 1, name: 'Analyst', instruction: 'You are an analyst.', blocks: [text('You are an analyst.')], parts: [], role: 'OWNER' });
    const history = await versioning('versions', 'instructions', id);
    expectShape(history.body, proxyShape('versionHistory'));
    expect(history.body).toMatchObject({ type: 'instructions', entityId: id, publishedVersion: 1, versions: [{ version: 1, reason: 'CREATED', message: 'First', authorId: 'local' }], draft: null });
    const detail = await versioning('version', 'instructions', id, {}, { version: '1' });
    expectShape(detail.body, proxyShape('versionDetail'));
    expect(detail.body).toMatchObject({ snapshot: { name: 'Analyst', instruction: 'You are an analyst.', frozen: {} }, text: 'Analyst\n\nYou are an analyst.' });
    list = (await send('instructions.list')).body as { instructions: Body[] };
    expect(list.instructions.map((i) => i.version)).toEqual([1, 1]);
    expect(t.store.pendingInstructions('local').map((i) => i.id).sort()).toEqual([id, older].sort());
  });

  it('renders the part boxes into the text every reader uses, and describes each box as this Mac sees the part', async () => {
    const cite = await makePart('Citations', 'Cite every source with a link.');
    const format = await makePart('Output format', 'Use bullet points.');
    await commitDraft('parts', format, { name: 'Output format', text: 'Use numbered lists.' });
    const id = await makeInstruction('Analyst', [text('You are an analyst.\n'), part(cite), part(format, 1)]);

    const v1 = await version(id, 1);
    expectShape(v1, proxyShape('instruction'));
    expect(v1.instruction).toBe('You are an analyst.\n\nCite every source with a link.\n\nUse bullet points.');
    expect(v1.blocks).toEqual([text('You are an analyst.\n'), part(cite), part(format, 1)]);
    expect(v1.parts).toEqual([
      { partId: cite, name: 'Citations', creatorName: null, visibility: 'private', role: 'OWNER', version: null, renderedVersion: 1, latestVersion: 1, unavailable: false, text: 'Cite every source with a link.' },
      { partId: format, name: 'Output format', creatorName: null, visibility: 'private', role: 'OWNER', version: 1, renderedVersion: 1, latestVersion: 2, unavailable: false, text: 'Use bullet points.' },
    ]);
    expect(t.store.followersOf('local', cite).map((f) => [f.instructionId, f.mode])).toEqual([[id, 'latest']]);
    expect(t.store.followersOf('local', format).map((f) => [f.instructionId, f.mode, f.pinnedVersion])).toEqual([[id, 'pinned', 1]]);
    expect(((await versioning('version', 'instructions', id, {}, { version: '1' })).body as { snapshot: Body }).snapshot.frozen).toEqual({
      [cite]: { name: 'Citations', version: 1, text: 'Cite every source with a link.' }, [format]: { name: 'Output format', version: 1, text: 'Use bullet points.' },
    });
  });

  it('checks the blocks at commit, not when the draft is saved, with the proxy\'s codes', async () => {
    const cite = await makePart('Citations', 'Cite sources.');
    const id = await makeInstruction('Analyst', [text('You are an analyst.')]);
    const refusals: [unknown[], number, string, Body?][] = [
      [[part(cite), part(cite)], 400, 'INSTRUCTION_PART_DUPLICATE'],
      [[text('x'), { type: 'newpart', name: 'Empty', text: ' ' }], 400, 'INSTRUCTION_NEW_PART_EMPTY'],
      [[text('x'), part('8b3e4d5c-6f7a-4b82-8c3d-000000000000')], 400, 'PART_NOT_FOUND', { name: '8b3e4d5c-6f7a-4b82-8c3d-000000000000' }],
      [[text('x'), part(cite, 7)], 400, 'PART_VERSION_NOT_FOUND', { name: 'Citations', version: '7' }],
      [[text('  \n')], 400, 'INSTRUCTION_TEXT_BLANK'],
    ];
    for (const [blocks, status, code, params] of refusals) {
      const answer = await commitDraft('instructions', id, { name: 'Analyst', blocks });
      expect([code, answer.status]).toEqual([code, status]);
      expect(answer.body).toMatchObject({ code, ...(params && { params }) });
    }
    expect((await version(id, 1)).instruction).toBe('You are an analyst.');

    const same = await commitDraft('instructions', id, { name: 'Analyst', blocks: [text('You are an analyst.')] });
    expect(same).toMatchObject({ status: 400, body: { code: 'VERSION_NOTHING_TO_COMMIT', params: { version: '1' } } });
    expect(t.store.instructionDraft('local', id)).toBeNull();

    const long = await commitDraft('instructions', id, { name: 'Analyst', blocks: [text('Changed.')] }, 'x'.repeat(501));
    expect(long).toMatchObject({ status: 400, body: { code: 'VERSION_MESSAGE_TOO_LONG', params: { max: '500' } } });
    const draft = await versioning('draftGet', 'instructions', id);
    expect(await versioning('commit', 'instructions', id, { method: 'POST', body: { rev: 99 } })).toMatchObject({ status: 409, body: { code: 'VERSION_DRAFT_CHANGED' } });
    expect(await versioning('draftPut', 'instructions', id, { method: 'PUT', body: { baseVersion: 1, rev: 99, snapshot: { name: 'x' } } })).toMatchObject({ status: 409, body: { code: 'VERSION_DRAFT_CHANGED' } });
    expect(await versioning('draftPut', 'instructions', id, { method: 'PUT', body: { baseVersion: 1, rev: ((draft.body as Body).draft as Body).rev, snapshot: { name: 'x'.repeat(201) } } }))
      .toMatchObject({ status: 400, body: { code: 'VERSION_DRAFT_INVALID', params: { problem: 'the name is too long' } } });
    expect(await versioning('draftPut', 'instructions', id, { method: 'PUT', body: { baseVersion: 1, rev: ((draft.body as Body).draft as Body).rev, snapshot: { blocks: [{ type: 'video' }] } } }))
      .toMatchObject({ status: 400, body: { code: 'VERSION_DRAFT_INVALID', params: { problem: 'it is not an instruction' } } });
  });

  it('refuses a draft without blocks on an instruction that has parts, and a draft whose base moved for anything but a part', async () => {
    const cite = await makePart('Citations', 'Cite sources.');
    const id = await makeInstruction('Analyst', [text('Intro.'), part(cite)]);
    expect(await commitDraft('instructions', id, { name: 'Analyst', instruction: 'Text only.' })).toMatchObject({ status: 409, body: { code: 'INSTRUCTION_HAS_PARTS' } });

    const refused = (await versioning('draftGet', 'instructions', id)).body as { draft: { rev: number } };
    await versioning('draftDelete', 'instructions', id, { method: 'DELETE', query: { rev: String(refused.draft.rev) } });
    const stale = await versioning('draftPut', 'instructions', id, { method: 'PUT', body: { baseVersion: 1, rev: null, snapshot: { name: 'Analyst', blocks: [text('Mine.'), part(cite)] } } });
    expect(await send('instructions.create', { method: 'POST', body: { existingInstructionId: id, instructionName: 'Analyst', blocks: [text('Theirs.'), part(cite)] } })).toMatchObject({ status: 200, body: { version: 2 } });
    expect(await versioning('commit', 'instructions', id, { method: 'POST', body: { rev: ((stale.body as Body).draft as Body).rev } }))
      .toMatchObject({ status: 409, body: { code: 'VERSION_CHANGED_SINCE_DRAFT', params: { base: '1', current: '2' } } });
  });

  it('makes a new part box a part at commit, created from this instruction and followed at its latest', async () => {
    const id = await makeInstruction('Analyst', [text('Intro.')]);
    const committed = await commitDraft('instructions', id, { name: 'Analyst', blocks: [text('Intro.'), { type: 'newpart', name: ' Tone ', text: 'Be warm.' }] });
    expect(committed).toEqual({ status: 200, body: { version: 2 } });
    const v2 = await version(id, 2);
    const made = (v2.blocks as Body[])[1];
    expect(made).toMatchObject({ type: 'part', version: null });
    expect(v2.instruction).toBe('Intro.\n\nBe warm.');
    const partId = made.partId as string;
    expect((await send('parts.get', {}, { partId })).body).toMatchObject({ id: partId, version: 1, name: 'Tone', text: 'Be warm.', role: 'OWNER', visibility: 'private' });
    expect((await versioning('versions', 'parts', partId)).body).toMatchObject({ versions: [{ version: 1, reason: 'CREATED', details: { fromInstruction: id } }] });
    expect(t.store.followersOf('local', partId).map((f) => f.instructionId)).toEqual([id]);
  });

  it('re-renders the followers of a part when it commits, in the same transaction; a pinned one stays; a draft behind only by re-renders still commits', async () => {
    const cite = await makePart('Citations', 'Cite sources.');
    const follower = await makeInstruction('Follower', [text('Intro.'), part(cite)]);
    const pinned = await makeInstruction('Pinned', [text('Intro.'), part(cite, 1)]);
    const draft = await versioning('draftPut', 'instructions', follower, { method: 'PUT', body: { baseVersion: 1, rev: null, snapshot: { name: 'Follower', blocks: [text('Changed intro.'), part(cite)] } } });

    expect(await commitDraft('parts', cite, { name: 'Citations', text: 'Cite every source with a link.' })).toEqual({ status: 200, body: { version: 2 } });

    const history = (await versioning('versions', 'instructions', follower)).body as { publishedVersion: number; versions: Body[] };
    expect(history.publishedVersion).toBe(2);
    expect(history.versions[0]).toMatchObject({ version: 2, reason: 'PART_UPDATED', authorId: 'local', details: { partId: cite, from: '1', to: '2', by: 'local' } });
    expect((await version(follower, 2)).instruction).toBe('Intro.\n\nCite every source with a link.');
    expect((await version(follower, 2)).parts).toMatchObject([{ partId: cite, renderedVersion: 2, latestVersion: 2 }]);
    expect((await versioning('versions', 'instructions', pinned)).body).toMatchObject({ publishedVersion: 1 });
    expect((await version(pinned, 1)).instruction).toBe('Intro.\n\nCite sources.');

    const rebase = await versioning('draftGet', 'instructions', follower);
    expect(rebase.body).toMatchObject({ publishedVersion: 2, draft: { baseVersion: 1 }, rebaseable: true });
    expect(await versioning('commit', 'instructions', follower, { method: 'POST', body: { rev: ((draft.body as Body).draft as Body).rev } })).toEqual({ status: 200, body: { version: 3 } });
    expect((await version(follower, 3)).instruction).toBe('Changed intro.\n\nCite every source with a link.');

    expect(await commitDraft('parts', cite, { name: 'Citations', text: 'Cite every source, with its date.' })).toEqual({ status: 200, body: { version: 3 } });
    const after = (await versioning('versions', 'instructions', follower)).body as { publishedVersion: number; versions: Body[] };
    expect(after.publishedVersion).toBe(4);
    expect(after.versions.map((v) => [v.version, v.reason])).toEqual([[4, 'PART_UPDATED'], [3, 'COMMITTED'], [2, 'PART_UPDATED'], [1, 'CREATED']]);
    expect(after.versions[0]).toMatchObject({ details: { partId: cite, from: '2', to: '3' } });
    expect(t.store.pendingInstructions('local').map((i) => i.id).sort()).toEqual([follower, pinned].sort());
  });

  it('restores an older version into the draft and commits it as RESTORED; discarding a new item\'s draft deletes it', async () => {
    const id = await makeInstruction('Analyst', [text('One.')]);
    await commitDraft('instructions', id, { name: 'Analyst', blocks: [text('Two.')] });
    const restored = await versioning('restore', 'instructions', id, { method: 'POST', body: { version: 1, rev: null } });
    expect(restored.body).toMatchObject({ publishedVersion: 2, draft: { baseVersion: 2, restoredFrom: 1 }, snapshot: { blocks: [text('One.')] } });
    expect(await versioning('commit', 'instructions', id, { method: 'POST', body: { rev: ((restored.body as Body).draft as Body).rev } })).toEqual({ status: 200, body: { version: 3 } });
    expect((await versioning('versions', 'instructions', id)).body).toMatchObject({ versions: [{ version: 3, reason: 'RESTORED', details: { restoredFrom: '1' } }, { version: 2 }, { version: 1 }] });
    expect(await versioning('version', 'instructions', id, {}, { version: '9' })).toMatchObject({ status: 404, body: { code: 'VERSION_NOT_FOUND' } });

    const fresh = (await send('instructions.draft', { method: 'POST', body: { name: 'Never mind' } })).body as Body;
    expect(await versioning('draftDelete', 'instructions', fresh.id as string, { method: 'DELETE', query: { rev: '1' } })).toMatchObject({ status: 200, body: { publishedVersion: 0, draft: null } });
    expect(((await send('instructions.list')).body as { instructions: Body[] }).instructions.map((i) => i.id)).toEqual([id]);
    expect(await versioning('draftGet', 'instructions', fresh.id as string)).toMatchObject({ status: 404, body: { code: 'VERSION_ITEM_NOT_FOUND' } });
    expect(t.store.pendingInstructions('local').map((i) => i.id)).toEqual([id]);
  });

  it('POST /instruction: a new instruction at v1, the next version of one it may edit, nothing for the same content, a copy of one it may only read', async () => {
    const created = await send('instructions.create', { method: 'POST', body: { instruction: '# Research helper\nFind papers.' } });
    expectShape(created.body, proxyShape('instruction'));
    const id = (created.body as Body).id as string;
    expect(created.body).toMatchObject({ version: 1, name: 'Research helper', instruction: '# Research helper\nFind papers.', blocks: [text('# Research helper\nFind papers.')] });
    expect((await versioning('versions', 'instructions', id)).body).toMatchObject({ versions: [{ version: 1, reason: 'CREATED' }] });

    expect(await send('instructions.create', { method: 'POST', body: { existingInstructionId: id, instructionName: 'Research helper', instruction: 'Find recent papers.' } }))
      .toMatchObject({ status: 200, body: { id, version: 2, name: 'Research helper', instruction: 'Find recent papers.' } });
    expect(await send('instructions.create', { method: 'POST', body: { existingInstructionId: id, instructionName: 'Research helper', instruction: 'Find recent papers.' } }))
      .toMatchObject({ status: 200, body: { version: 2 } });
    expect((await versioning('versions', 'instructions', id)).body).toMatchObject({ versions: [{ version: 2, reason: 'COMMITTED' }, { version: 1 }] });

    t.store.putInstruction('local', { id: 'INS-shared', origin: 'account', role: 'VIEW', pendingSync: false, snapshot: { id: 'INS-shared', version: 4, name: 'Theirs', instruction: 'Their text.', blocks: [text('Their text.')], parts: [], role: 'VIEW' } });
    const copy = await send('instructions.create', { method: 'POST', body: { existingInstructionId: 'INS-shared', instructionName: 'Mine now', instruction: 'Their text.' } });
    expect(copy.body).toMatchObject({ version: 1, name: 'Mine now', role: 'OWNER' });
    expect((copy.body as Body).id).not.toBe('INS-shared');
    expect((await versioning('versions', 'instructions', (copy.body as Body).id as string)).body).toMatchObject({ versions: [{ reason: 'FORKED', details: { forkedFrom: 'INS-shared', forkedFromVersion: '4' } }] });
    expect(await send('instructions.create', { method: 'POST', body: { blocks: [{ type: 'part' }] } })).toMatchObject({ status: 400, body: { code: 'INVALID_REQUEST_FORMAT' } });
    expect(await send('instructions.create', { method: 'POST', body: { blocks: [text(' ')] } })).toMatchObject({ status: 400, body: { code: 'INSTRUCTION_TEXT_BLANK' } });
  });

  it('deletes its creator\'s instruction, refuses one shared with this account, and answers success for one already gone', async () => {
    const id = await makeInstruction('Mine', [text('x')]);
    t.store.putInstruction('local', { id: 'INS-shared', origin: 'account', role: 'EDIT', pendingSync: false, snapshot: { id: 'INS-shared', version: 1, name: 'Theirs', instruction: 'y' } });
    expect(await send('instructions.delete', { method: 'DELETE' }, { instructionId: 'INS-shared' })).toMatchObject({ status: 403, body: { code: 'INSTRUCTION_DELETE_FORBIDDEN' } });
    expect(await send('instructions.delete', { method: 'DELETE' }, { instructionId: id })).toEqual({ status: 200, body: { status: 'success' } });
    expect(await send('instructions.delete', { method: 'DELETE' }, { instructionId: id })).toEqual({ status: 200, body: { status: 'success' } });
    expect(await send('instructions.version', { query: { instructionId: id, version: '1' } })).toMatchObject({ status: 404, body: { code: 'INSTRUCTION_VERSION_NOT_FOUND' } });
    expect(await send('instructions.version', { query: { instructionId: id } })).toMatchObject({ status: 400, body: { code: 'INSTRUCTION_ID_OR_VERSION_INVALID' } });
    expect(t.store.pendingInstructions('local').map((i) => [i.id, i.deletedAt !== null])).toEqual([[id, true]]);
  });

  it('answers the recent list from the local usage rows, templates as none, every version with all=true, and the onboard with this partition\'s instructions', async () => {
    const a = await makeInstruction('A', [text('a')]);
    const b = await makeInstruction('B', [text('b')]);
    await commitDraft('instructions', b, { name: 'B', blocks: [text('b2')] });
    const c1 = t.store.createConversation('local', { title: 'One' });
    const c2 = t.store.createConversation('local', { title: 'Two' });
    t.store.noteInstructionUse('local', b, c1.id);
    t.store.noteInstructionUse('local', a, c2.id);
    t.store.noteInstructionUse('local', 'gone', c2.id);

    const recent = (await send('instructions.recent', { query: { limit: '5' } })).body as { instructions: Body[] };
    expect(recent.instructions.map((i) => [i.id, i.version])).toEqual([[a, 1], [b, 2]]);
    expect(((await send('instructions.recent')).body as { instructions: Body[] }).instructions).toHaveLength(2);
    expect((await send('instructions.templates')).body).toEqual({ instructions: [] });
    const listed = ((await send('instructions.list')).body as { instructions: Body[] }).instructions;
    expect(listed.find((i) => i.id === b)).toMatchObject({ usageCount: 1, lastUsedAt: expect.any(String) });
    const every = ((await send('instructions.list', { query: { all: 'true' } })).body as { instructions: Body[] }).instructions;
    expect(every.map((i) => [i.id, i.version]).sort()).toEqual([[a, 1], [b, 1], [b, 2]].sort());

    const onboard = await send('onboard.post', { method: 'POST', body: {} });
    expect(onboard.body).toMatchObject({ customerId: 'local', onboardingCompleted: true });
    expect(((onboard.body as Body).customerInstructions as Body[]).map((i) => [i.id, i.version])).toEqual([[b, 2], [a, 1]]);
  });

  it('keeps each account\'s instructions apart', async () => {
    const id = await makeInstruction('Mine', [text('x')]);
    const other: HostIdentity = { mode: 'cached', user: { id: 'cus_2', name: 'Other' } };
    expect(((await send('instructions.list', { identity: other, partition: 'cus_2' })).body as { instructions: unknown[] }).instructions).toEqual([]);
    expect(await send('instructions.version', { identity: other, partition: 'cus_2', query: { instructionId: id, version: '1' } })).toMatchObject({ status: 404 });
    expect(await versioning('draftGet', 'instructions', id, { identity: other, partition: 'cus_2' })).toMatchObject({ status: 404 });
  });
});
