import { conversationHandlers } from '../../../src/facade/handlers/conversations';
import { instructionHandlers, MAX_USAGE_CONVERSATIONS, pickInstruction } from '../../../src/facade/handlers/instructions';
import type { Job } from '../../../src/runner/job';
import { serverGet, type ServerGet } from '../../../src/facade/forward';
import { call, LOCAL_IDENTITY } from '../handlers/fakeRequest';
import { CACHED_IDENTITY, harness, readFrames, SIGNED_IN_IDENTITY, type Harness } from './harness';

/*
 * A Build turn with an instruction picked (UA-547, design rule 30): the instruction comes from the
 * Build store, the job carries its rendered text, the messages and the job record name it, and the
 * conversation's use of it answers the Usage card.
 */

const CLAUDE = 'bundled:claude-code';
const RUNNER = 'r-1';
const INS = '8b3e4d5c-6f7a-4b82-8c3d-4e5f6a7b8c9d';

/** An instruction as the proxy serves it, the row's snapshot. */
function instruction(id: string, version: number, text: string): Record<string, unknown> {
  return { id, version, name: 'Early-stage VC', instruction: text, blocks: [{ type: 'text', text }], parts: [], role: 'OWNER' };
}

async function finish(t: Harness, job: Job): Promise<void> {
  await t.local.startJob(RUNNER, job.jobId, { folder: '/Users/me/site', level: 'edit' });
  await t.local.finish(RUNNER, job.jobId, { finalAnswer: 'Done.', exitStatus: 0 });
}

describe('a Build turn with an instruction picked (UA-547)', () => {
  let t: Harness;
  beforeEach(() => {
    t = harness();
  });
  afterEach(() => t.cleanup());

  it('hands the job the latest version\'s rendered text, names the instruction on the message and the job record, and notes the use once per conversation', async () => {
    t.store.putInstruction('local', { id: INS, snapshot: instruction(INS, 3, 'Be brief. Cite sources.'), origin: 'local' });
    const response = await t.generate({ agentId: CLAUDE, prompt: 'Review the README.', instructionId: INS, instructionVersion: '3' });
    expect(response.status).toBe(200);
    const conversationId = response.headers.get('X-Conversation-Id')!;
    const stream = readFrames(response);
    const job = await t.take();
    expect(job.instructions).toEqual({ id: INS, name: 'Early-stage VC', version: '3', text: 'Be brief. Cite sources.' });
    expect(t.store.job('local', job.jobId)).toMatchObject({ instructionId: INS, instructionVersion: '3' });
    expect(JSON.stringify(t.store.job('local', job.jobId))).not.toContain('Cite sources');
    await finish(t, job);
    await stream.done;

    const [user, reply] = t.store.messages('local', conversationId);
    expect(user).toMatchObject({ role: 'user', instructionId: INS, instructionVersion: '3' });
    expect(reply).toMatchObject({ role: 'assistant', content: 'Done.' });
    expect(t.store.instructionUses('local', INS).map((u) => u.conversationId)).toEqual([conversationId]);

    const second = readFrames(await t.generate({ agentId: CLAUDE, prompt: 'And the tests.', conversationId, instructionId: INS, instructionVersion: '3' }));
    await finish(t, await t.take());
    await second.done;
    expect(t.store.instructionUses('local', INS)).toHaveLength(1);

    const history = await call(conversationHandlers(t.store)['conversations.get'], { query: { conversationId } });
    const turns = (history.body as { promptAndResponseList: { prompt: { instructionId: string; instructionVersion: string } }[] }).promptAndResponseList;
    expect(turns.map((turn) => turn.prompt)).toEqual([
      expect.objectContaining({ instructionId: INS, instructionVersion: '3' }),
      expect.objectContaining({ instructionId: INS, instructionVersion: '3' }),
    ]);
  });

  it('takes an earlier version\'s text from its version record, a blank version being v1, and the account\'s cached copy when cached', async () => {
    t.store.putInstruction('local', { id: INS, snapshot: instruction(INS, 2, 'Second text.'), origin: 'local' });
    t.store.addInstructionVersion('local', INS, { snapshot: { name: 'Early-stage VC', instruction: 'First text.', blocks: [] }, reason: 'CREATED' });
    t.store.addInstructionVersion('local', INS, { snapshot: { name: 'Early-stage VC', instruction: 'Second text.', blocks: [] }, reason: 'COMMITTED' });
    expect(pickInstruction(t.store, 'local', INS, '1')).toEqual({ id: INS, name: 'Early-stage VC', version: '1', text: 'First text.' });
    expect(pickInstruction(t.store, 'local', INS, '')).toEqual({ id: INS, name: 'Early-stage VC', version: '1', text: 'First text.' });
    expect(pickInstruction(t.store, 'local', INS, 2)).toEqual({ id: INS, name: 'Early-stage VC', version: '2', text: 'Second text.' });
    expect(pickInstruction(t.store, 'local', '', '2')).toBeNull();
    expect(pickInstruction(t.store, 'local', undefined, undefined)).toBeNull();

    t.store.putInstruction('cust_1', { id: 'INS-account', snapshot: instruction('INS-account', 7, 'The account\'s text.'), origin: 'account', pendingSync: false });
    const response = await t.generate({ agentId: CLAUDE, prompt: 'Go.', identity: CACHED_IDENTITY, instructionId: 'INS-account', instructionVersion: '7' });
    expect(response.status).toBe(200);
    const stream = readFrames(response);
    const job = await t.take();
    expect(job.instructions).toEqual({ id: 'INS-account', name: 'Early-stage VC', version: '7', text: 'The account\'s text.' });
    await finish(t, job);
    await stream.done;
  });

  it('refuses an instruction the store doesn\'t have, has only a draft of, or not at that version, before anything is written', async () => {
    t.store.putInstruction('local', { id: INS, snapshot: instruction(INS, 2, 'Text.'), origin: 'local' });
    t.store.putInstruction('local', { id: 'draft-only', snapshot: { name: 'Draft', blocks: [] }, origin: 'local' });
    t.store.putInstruction('local', { id: 'gone', snapshot: instruction('gone', 1, 'x'), origin: 'local' });
    t.store.deleteInstruction('local', 'gone');
    const cases: [string, string, string][] = [
      ['nope', '1', 'INSTRUCTION_NOT_FOUND'],
      ['draft-only', '', 'INSTRUCTION_NOT_FOUND'],
      ['gone', '1', 'INSTRUCTION_NOT_FOUND'],
      [INS, '9', 'INSTRUCTION_VERSION_NOT_FOUND'],
      [INS, '1', 'INSTRUCTION_VERSION_NOT_FOUND'],
    ];
    for (const [instructionId, instructionVersion, code] of cases) {
      const response = await t.generate({ agentId: CLAUDE, prompt: 'Go.', instructionId, instructionVersion });
      expect([instructionId, response.status]).toEqual([instructionId, 404]);
      const body = JSON.parse((await response.text()).trim());
      expect(body).toMatchObject({ t: 'done', status: 'error', c: code, code, error: expect.stringMatching(/^Instruction (version )?not found$/) });
    }
    expect(t.store.listConversations('local').items).toEqual([]);
    expect(t.store.jobs('local')).toEqual([]);
    expect(t.store.raw('select count(*) as n from build_messages')[0].n).toBe(0);
    expect(t.store.raw('select count(*) as n from build_instruction_usage')[0].n).toBe(0);
  });

  it('runs as before with no instruction picked: the job has none and the message names none', async () => {
    const response = await t.generate({ agentId: CLAUDE, prompt: 'Plain.', instructionId: '', instructionVersion: '' });
    const conversationId = response.headers.get('X-Conversation-Id')!;
    const stream = readFrames(response);
    const job = await t.take();
    expect(job.instructions).toBeUndefined();
    expect(t.store.job('local', job.jobId)).toMatchObject({ instructionId: null, instructionVersion: null });
    await finish(t, job);
    await stream.done;
    expect(t.store.messages('local', conversationId)[0]).toMatchObject({ instructionId: null, instructionVersion: null });
  });

  it('a Try it run gets the instruction it is given on its job but writes no message and no use', async () => {
    t.store.putInstruction('local', { id: INS, snapshot: instruction(INS, 1, 'Text.'), origin: 'local' });
    const response = await t.generate({ agentId: CLAUDE, prompt: 'Try.', testRun: true, instructionId: INS, instructionVersion: '1' });
    const stream = readFrames(response);
    const job = await t.take();
    expect(job.instructions).toEqual({ id: INS, name: 'Early-stage VC', version: '1', text: 'Text.' });
    await finish(t, job);
    await stream.done;
    expect(t.store.instructionUses('local', INS)).toEqual([]);
    expect(t.store.listConversations('local').items).toEqual([]);
  });

  describe('signed in, an instruction the store lacks comes from the server (the Mac answers as the website while it can reach it)', () => {
    const asked: string[] = [];
    const ACCOUNT = 'INS-account';
    const server: ServerGet = async (account, path) => {
      asked.push(path);
      expect(account).toBe('cust_1');
      if (path === `/v1/instruction/version?instructionId=${ACCOUNT}&version=4`) {
        return new Response(JSON.stringify({ ...instruction(ACCOUNT, 4, 'The account\'s v4.'), createdAt: '2026-12-20T10:00:00.000Z' }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'Instruction version not found', code: 'INSTRUCTION_VERSION_NOT_FOUND' }), { status: 404 });
    };
    beforeEach(() => {
      t.cleanup();
      asked.length = 0;
      t = harness({ server });
    });

    it('fetches that version, keeps it as the account\'s, and a later turn while cached runs on the kept copy without asking', async () => {
      const response = await t.generate({ agentId: CLAUDE, prompt: 'Go.', identity: SIGNED_IN_IDENTITY, instructionId: ACCOUNT, instructionVersion: '4' });
      expect(response.status).toBe(200);
      const stream = readFrames(response);
      const job = await t.take();
      expect(job.instructions).toEqual({ id: ACCOUNT, name: 'Early-stage VC', version: '4', text: 'The account\'s v4.' });
      await finish(t, job);
      await stream.done;
      expect(asked).toEqual([`/v1/instruction/version?instructionId=${ACCOUNT}&version=4`]);
      expect(t.store.instruction('cust_1', ACCOUNT)).toMatchObject({ origin: 'account', version: 4, updatedAt: '2026-12-20T10:00:00.000Z' });
      expect(t.store.instructionVersions('cust_1', ACCOUNT).map((v) => [v.version, (v.record as { snapshot: { instruction: string } }).snapshot.instruction])).toEqual([[4, 'The account\'s v4.']]);
      expect(t.store.pendingCount('cust_1', ['build_instructions'])).toBe(0);

      const offline = readFrames(await t.generate({ agentId: CLAUDE, prompt: 'Again.', identity: CACHED_IDENTITY, instructionId: ACCOUNT, instructionVersion: '4' }));
      const again = await t.take();
      expect(again.instructions?.text).toBe('The account\'s v4.');
      await finish(t, again);
      await offline.done;
      expect(asked).toHaveLength(1);
    });

    it('refuses with the store\'s code when the server hasn\'t it either, and never asks as This Mac or cached', async () => {
      const refused = await t.generate({ agentId: CLAUDE, prompt: 'Go.', identity: SIGNED_IN_IDENTITY, instructionId: 'INS-nope', instructionVersion: '1' });
      expect(refused.status).toBe(404);
      expect(JSON.parse((await refused.text()).trim())).toMatchObject({ code: 'INSTRUCTION_NOT_FOUND' });
      expect(asked).toEqual(['/v1/instruction/version?instructionId=INS-nope&version=1']);
      expect(t.store.instruction('cust_1', 'INS-nope')).toBeNull();
      for (const identity of [LOCAL_IDENTITY, CACHED_IDENTITY]) {
        const response = await t.generate({ agentId: CLAUDE, prompt: 'Go.', identity, instructionId: ACCOUNT, instructionVersion: '4' });
        expect(response.status).toBe(404);
      }
      expect(asked).toHaveLength(1);
      expect(t.store.listConversations('cust_1').items).toEqual([]);
    });
  });

  describe('serverGet: the Mac\'s own GET to our API', () => {
    it('sends the path below /api with the account\'s token and the app\'s User-Agent; null without a token or a connection', async () => {
      const sent: { url: string; init: RequestInit }[] = [];
      const get = serverGet({ apiOrigin: 'https://api.example.test', userAgent: 'UnbiaseCode/1', token: async (account) => (account === 'cust_1' ? 'tok' : null), fetch: async (url, init) => {
        sent.push({ url, init });
        return new Response('{}', { status: 200 });
      } });
      // The app is another account's by now: its token isn't sent for this one's call (UA-859).
      expect(await get('cust_2', '/v1/instruction/version?instructionId=a&version=2')).toBeNull();
      expect(sent).toEqual([]);
      expect((await get('cust_1', '/v1/instruction/version?instructionId=a&version=2'))?.status).toBe(200);
      expect(sent[0].url).toBe('https://api.example.test/api/v1/instruction/version?instructionId=a&version=2');
      const headers = new Headers(sent[0].init.headers);
      expect([sent[0].init.method, headers.get('authorization'), headers.get('user-agent')]).toEqual(['GET', 'Bearer tok', 'UnbiaseCode/1']);
      expect(await serverGet({ apiOrigin: 'https://x', token: async () => null, fetch: async () => new Response('{}') })('cust_1', '/v1/x')).toBeNull();
      expect(await serverGet({ apiOrigin: 'https://x', token: async () => 't', fetch: async () => { throw new Error('offline'); } })('cust_1', '/v1/x')).toBeNull();
    });
  });

  describe('the Usage card: GET /instruction/:id/usage', () => {
    const usage = (instructionId: string, partition = 'local') => call(instructionHandlers(t.store)['instructions.usage'], { partition, identity: LOCAL_IDENTITY }, { instructionId });

    it('answers the proxy\'s InstructionUsageResponse from this partition\'s uses, newest first, a deleted conversation gone', async () => {
      t.store.putInstruction('local', { id: INS, snapshot: instruction(INS, 1, 'Text.'), origin: 'local' });
      expect(await usage(INS)).toEqual({ status: 200, body: { usageCount: 0, lastUsedAt: null, conversations: [], omitted: 0 } });
      const first = t.store.createConversation('local', { title: 'First chat' });
      const second = t.store.createConversation('local', { title: null });
      const third = t.store.createConversation('local', { title: 'Third' });
      for (const c of [first, second, third]) expect(t.store.noteInstructionUse('local', INS, c.id)).toBe(true);
      expect(t.store.noteInstructionUse('local', INS, first.id)).toBe(false);
      t.store.deleteConversation('local', third.id);
      const answer = await usage(INS);
      expect(answer.status).toBe(200);
      const body = answer.body as { usageCount: number; lastUsedAt: string; conversations: { conversationId: string; title: string | null; firstUsedAt: string }[]; omitted: number };
      expect(body.usageCount).toBe(2);
      expect(body.omitted).toBe(0);
      expect(body.conversations.map((c) => [c.conversationId, c.title])).toEqual([[second.id, null], [first.id, 'First chat']]);
      expect(body.lastUsedAt).toBe(body.conversations[0].firstUsedAt);
      expect(t.store.raw('select count(*) as n from build_instruction_usage where conversation_id = ?', third.id)[0].n).toBe(0);
      expect(await usage(INS, 'cust_1')).toMatchObject({ status: 404, body: { code: 'INSTRUCTION_NOT_FOUND' } });
      expect(await usage('nope')).toMatchObject({ status: 404, body: { code: 'INSTRUCTION_NOT_FOUND', error: 'Instruction not found' } });
    });

    it(`lists ${MAX_USAGE_CONVERSATIONS} conversations at most and counts the rest as omitted`, async () => {
      t.store.putInstruction('local', { id: INS, snapshot: instruction(INS, 1, 'Text.'), origin: 'local' });
      for (let i = 0; i < MAX_USAGE_CONVERSATIONS + 3; i++) t.store.noteInstructionUse('local', INS, t.store.createConversation('local', { title: `c${i}` }).id);
      const body = (await usage(INS)).body as { usageCount: number; conversations: unknown[]; omitted: number };
      expect(body).toMatchObject({ usageCount: MAX_USAGE_CONVERSATIONS + 3, omitted: 3 });
      expect(body.conversations).toHaveLength(MAX_USAGE_CONVERSATIONS);
    });
  });
});
