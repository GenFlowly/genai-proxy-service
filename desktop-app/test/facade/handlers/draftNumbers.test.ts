import { buildHandlers } from '../../../src/facade/handlers';
import type { Handler } from '../../../src/facade/types';
import { call, tempStore } from './fakeRequest';

/*
 * One draft open in two windows as This Mac (UA-874). The first window stays open with the number of its last save while the
 * second one publishes or discards that draft and writes another. Whatever the first one then sends is refused, and the
 * second one's draft stays as it is. For each kind of item, whether its drafts are typed or restored from a version.
 */

type Body = Record<string, unknown>;
type Write = (rev: number | null, n: number) => Promise<number>;

const SAVES = 3;
const AGENT = {
  name: 'v1', category: 'CODE',
  nodes: [{ tempId: 'new-1', nodeType: 'CODING_AGENT', name: 'Code', config: JSON.stringify({ agent: 'codex', workspace: 'repo', input_template: '{original_query}' }) }],
  edges: JSON.stringify({ edges: [{ from: 'new-1', to: '__end__' }] }), entryPoint: 'new-1', maxIterations: 1,
};

describe.each(['agents', 'instructions', 'parts'])("the numbers of a draft's saves: %s", (type) => {
  let t: ReturnType<typeof tempStore>;
  let h: Record<string, Handler>;
  let id: string;
  /** The published copy, as a draft of it starts. */
  let snapshot: Body;

  const versioning = async (name: string, init: { method?: string; body?: Body; query?: Record<string, string> } = {}, version?: string) =>
    call(h[`versioning.${name}`], init, { type, entityId: id, ...(version && { version }) });
  const draft = async () => (await versioning('draftGet')).body as { publishedVersion: number; draft: { rev: number } | null; snapshot: Body };
  const revOf = (answer: { status: number; body: unknown }): number => {
    expect(answer.status).toBe(200);
    return (answer.body as { draft: { rev: number } }).draft.rev;
  };
  const text = (value: string): Body => (type === 'instructions' ? { name: value, blocks: [{ type: 'text', text: value }] } : type === 'parts' ? { name: value, text: value } : { ...snapshot, name: value });
  const put = async (rev: number | null, value: string) => versioning('draftPut', { method: 'PUT', body: { baseVersion: (await draft()).publishedVersion, rev, snapshot: text(value) } });
  const restore = (rev: number | null, version: number) => versioning('restore', { method: 'POST', body: { version, rev } });
  const commit = (rev: number) => versioning('commit', { method: 'POST', body: { rev } });
  const discard = (rev: number) => versioning('draftDelete', { method: 'DELETE', query: { rev: String(rev) } });

  const typed: Write = async (rev, n) => revOf(await put(rev, `text ${n}`));
  const restored: Write = async (rev) => revOf(await restore(rev, 1));

  /** A new draft, saved this many times: the number of each save. */
  async function write(how: Write, times: number): Promise<number[]> {
    const revs: number[] = [];
    for (let n = 0; n < times; n += 1) revs.push(await how(revs.at(-1) ?? null, n));
    return revs;
  }

  async function refusedAll(stale: number): Promise<void> {
    const before = await draft();
    for (const [what, send] of Object.entries({ put: () => put(stale, "the first window's"), restore: () => restore(stale, 1), commit: () => commit(stale), discard: () => discard(stale) })) {
      expect([what, await send()]).toMatchObject([what, { status: 409, body: { code: 'VERSION_DRAFT_CHANGED' } }]);
      expect(await draft()).toEqual(before);
    }
  }

  /** Gives the open draft the number it had when a draft's saves were counted from 1. */
  function numberAsBefore(rev: number): void {
    const { store } = t;
    const [entry, save] = type === 'agents' ? [store.draft('local', id), store.saveDraft] : type === 'parts' ? [store.partDraft('local', id), store.savePartDraft] : [store.instructionDraft('local', id), store.saveInstructionDraft];
    save.call(store, 'local', id, { ...(entry!.draft as Body), rev });
  }

  beforeEach(async () => {
    t = tempStore();
    h = buildHandlers(t.store);
    if (type === 'agents') {
      const agent = (await call(h['agents.create'], { body: AGENT })).body as Body & { graphId: string };
      id = agent.graphId;
      snapshot = ((await versioning('version', {}, '1')).body as { snapshot: Body }).snapshot;
    } else {
      id = ((await call(h[`${type}.draft`], { method: 'POST', body: text('v1') })).body as { id: string }).id;
      expect(await commit((await draft()).draft!.rev)).toMatchObject({ status: 200, body: { version: 1 } });
    }
    expect(await commit(revOf(await put(null, 'v2')))).toMatchObject({ status: 200, body: { version: 2 } });
  });
  afterEach(() => t.cleanup());

  it('a number that is none is refused as one that can\'t be read, and the draft stays', async () => {
    const [rev] = await write(typed, 1);
    const before = await draft();
    for (const said of ['latest', '1.5', '0x1', '1e3']) {
      expect([said, await versioning('draftDelete', { method: 'DELETE', query: { rev: said } })]).toMatchObject([said, { status: 400, body: { code: 'INVALID_REQUEST_FORMAT' } }]);
    }
    expect(await versioning('draftDelete', { method: 'DELETE', query: { rev: ' ' } })).toMatchObject({ status: 409 });
    expect(await draft()).toEqual(before);
    expect(await discard(rev)).toMatchObject({ status: 200 });
  });

  it.each([
    ['typed', 'published', typed, commit],
    ['typed', 'discarded', typed, discard],
    ['restored', 'published', restored, commit],
    ['restored', 'discarded', restored, discard],
  ])('a window with a draft that was %s and %s since changes nothing of the next one', async (_how, _end, how, end) => {
    const stale = (await write(how, SAVES)).at(-1)!;
    expect(await end(stale)).toMatchObject({ status: 200 });

    let rev: number | null = null;
    for (let n = 0; n < SAVES + 2; n += 1) {
      rev = await how(rev, 10 + n);
      await refusedAll(stale);
    }
  });

  it('a draft from before the numbers were drawn is saved, restored into, published and discarded by its number', async () => {
    await write(typed, 1);
    numberAsBefore(3);
    const saved = await typed(3, 5);
    expect(saved).toBeGreaterThan(3);
    numberAsBefore(4);
    expect(revOf(await restore(4, 1))).toBeGreaterThan(4);
    numberAsBefore(1);
    expect(await commit(1)).toMatchObject({ status: 200, body: { version: 3 } });
    await write(typed, 1);
    numberAsBefore(2);
    expect(await discard(2)).toMatchObject({ status: 200, body: { draft: null } });
  });

  it('a discard that names no draft leaves the one there is, and is fine when there is none (UA-876)', async () => {
    const unnamed = (query?: Record<string, string>) => versioning('draftDelete', { method: 'DELETE', ...(query && { query }) });
    expect(await unnamed()).toMatchObject({ status: 200, body: { draft: null } });
    await write(typed, 1);
    const before = await draft();
    for (const query of [undefined, { rev: '' }]) {
      expect(await unnamed(query)).toMatchObject({ status: 409, body: { code: 'VERSION_DRAFT_CHANGED' } });
      expect(await draft()).toEqual(before);
    }
  });

  it('every save has a number of its own, one the page reads exactly', async () => {
    const revs = [...await write(typed, 20), ...await write(async (rev, n) => (n ? restored(rev, n) : restored((await draft()).draft!.rev, n)), 20)];
    expect(new Set(revs).size).toBe(40);
    expect(revs.every((rev) => Number.isSafeInteger(rev) && rev >= 2 ** 32 && JSON.parse(JSON.stringify(rev)) === rev)).toBe(true);
  });

  if (type !== 'agents') {
    it("a new one's first number is never the number of a later draft of it", async () => {
      id = ((await call(h[`${type}.draft`], { method: 'POST', body: text('new') })).body as { id: string }).id;
      const first = (await draft()).draft!.rev;
      expect(await commit(first)).toMatchObject({ status: 200, body: { version: 1 } });
      let rev: number | null = null;
      for (let n = 0; n < 3; n += 1) {
        rev = await typed(rev, n);
        await refusedAll(first);
      }
    });
  }
});
