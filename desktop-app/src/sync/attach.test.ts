import { LOCAL_PARTITION, PUSHED_TABLES } from '../store/buildStore';
import { codingAgentSpec, Harness, harness, LOCAL, OTHER, settle, synced, USER } from '../../test/sync/harness';
import { AttachOffer } from './syncEngine';

const SIGNED_IN = { mode: 'signedIn' as const, user: USER };
const P = USER.id;

describe('attaching the local Build data on the first sign-in (UA-459)', () => {
  let h: Harness;
  afterEach(() => {
    h?.cleanup();
    h = undefined as unknown as Harness;
  });

  it('offers to attach after a sign-in on a Mac with local conversations, jobs or agents, with their counts', async () => {
    h = await harness({ identity: LOCAL });
    const conversation = h.store.createConversation(LOCAL_PARTITION, { title: 'Done as This Mac' });
    h.store.createConversation(LOCAL_PARTITION, { title: 'Another' });
    h.store.putJob(LOCAL_PARTITION, { status: 'succeeded', conversationId: conversation.id });
    h.store.putAgent(LOCAL_PARTITION, { spec: codingAgentSpec('mine'), origin: 'local' });
    const offers: AttachOffer[] = [];
    h.engine.onAttachOffer((offer) => offers.push(offer));
    h.engine.start();

    h.identity.set(SIGNED_IN);
    await synced(h);

    const expected = { account: USER, conversations: 2, agents: 1, jobs: 1, instructions: 0, parts: 0, connectors: 0, keys: [] };
    expect(offers).toEqual([expected]);
    expect(h.engine.status().offer).toEqual(expected);
    expect(h.engine.status().local).toEqual({ conversations: 2, agents: 1, jobs: 1, instructions: 0, parts: 0, connectors: 0 });
    expect(h.server.conversations.size).toBe(0);
  });

  it('offers to attach a Mac whose only Build data is instructions and parts, and Attach pushes them (UA-549)', async () => {
    h = await harness({ identity: LOCAL });
    h.store.putPart(LOCAL_PARTITION, { id: '0b5e3f2a-6c1d-4e8f-9a7b-1c2d3e4f5a6b', snapshot: { name: 'Citations', text: 'Cite sources.' }, origin: 'local', version: 1 });
    h.store.putInstruction(LOCAL_PARTITION, {
      id: '1f2e3d4c-5b6a-4789-8a9b-0c1d2e3f4a5b', origin: 'local', version: 1,
      snapshot: { name: 'Analyst', instruction: 'Cite sources.', blocks: [{ type: 'part', partId: '0b5e3f2a-6c1d-4e8f-9a7b-1c2d3e4f5a6b', version: null }], frozen: { '0b5e3f2a-6c1d-4e8f-9a7b-1c2d3e4f5a6b': { name: 'Citations', version: 1, text: 'Cite sources.' } } },
    });
    h.store.putInstruction(LOCAL_PARTITION, { id: '2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d', origin: 'local', snapshot: { name: 'Draft only' } });
    const offers: AttachOffer[] = [];
    h.engine.onAttachOffer((offer) => offers.push(offer));
    h.engine.start();
    h.identity.set(SIGNED_IN);
    await synced(h);
    expect(offers).toEqual([{ account: USER, conversations: 0, agents: 0, jobs: 0, instructions: 2, parts: 1, connectors: 0, keys: [] }]);
    await h.engine.attachLocalData();
    await synced(h);
    expect(h.server.parts.size).toBe(1);
    expect(h.server.instructions.size).toBe(1);
    expect(h.store.instruction(P, '2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d')).toMatchObject({ version: 0 });
    expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
  });

  it('asks nothing when the local partition is empty, nor on a launch that remembers the account', async () => {
    h = await harness({ identity: LOCAL });
    const offers: AttachOffer[] = [];
    h.engine.onAttachOffer((offer) => offers.push(offer));
    h.engine.start();
    h.identity.set(SIGNED_IN);
    await synced(h);
    expect(offers).toEqual([]);
    expect(h.engine.status().offer).toBeNull();
    h.cleanup();

    h = await harness({ identity: { mode: 'cached', user: USER } });
    h.store.createConversation(LOCAL_PARTITION, { title: 'Local work' });
    h.engine.onAttachOffer((offer) => offers.push(offer));
    h.engine.start();
    h.identity.set(SIGNED_IN);
    await synced(h);
    expect(offers).toEqual([]);
  });

  it('Attach moves every local row to the account, keeps the ids, marks it all pending and pushes it, agents first', async () => {
    h = await harness({ identity: LOCAL });
    const agent = h.store.putAgent(LOCAL_PARTITION, { spec: codingAgentSpec('mine'), origin: 'local' });
    const conversation = h.store.createConversation(LOCAL_PARTITION, { title: 'Done as This Mac', agentId: agent.id });
    const message = h.store.appendMessage(LOCAL_PARTITION, { conversationId: conversation.id, role: 'user', content: 'hello' });
    const project = h.store.createProject(LOCAL_PARTITION, 'Site');
    h.store.savePreference(LOCAL_PARTITION, { scope: 'chat', id: conversation.id, level: 'edit' });
    h.engine.start();
    h.identity.set(SIGNED_IN);
    await synced(h);
    expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);

    const moved = await h.engine.attachLocalData();
    expect(h.engine.status().offer).toBeNull();
    await synced(h);

    expect(moved.rows).toBeGreaterThanOrEqual(5);
    expect(h.store.counts(LOCAL_PARTITION)).toMatchObject({ conversations: 0, agents: 0, jobs: 0, messages: 0 });
    expect(h.store.conversation(P, conversation.id)?.title).toBe('Done as This Mac');
    expect(h.store.message(P, message.id)?.content).toBe('hello');
    expect(h.store.project(P, project.id)?.name).toBe('Site');
    expect(h.store.preference(P, 'chat', conversation.id)?.level).toBe('edit');
    expect(h.store.account(LOCAL_PARTITION)?.attachedAt).toBeTruthy();
    const serverAgentId = [...h.server.agents.keys()][0];
    expect((h.server.pushes[0] as { agents: unknown[] }).agents).toHaveLength(1);
    expect(h.server.conversations.get(conversation.id)).toMatchObject({ title: 'Done as This Mac', agentId: serverAgentId });
    expect(h.server.projects.get(project.id)?.name).toBe('Site');
    expect(h.server.messages.get(message.id)?.text).toBe('hello');
    expect(h.store.pendingCount(P, PUSHED_TABLES)).toBe(0);
    expect(h.log).toHaveBeenCalledWith('local data attached', { account: P, rows: moved.rows });
  });

  it('Keep apart changes nothing, and the question comes back on the next sign-in', async () => {
    h = await harness({ identity: LOCAL });
    h.store.createConversation(LOCAL_PARTITION, { title: 'Stays local' });
    const offers: AttachOffer[] = [];
    h.engine.onAttachOffer((offer) => offers.push(offer));
    h.engine.start();
    h.identity.set(SIGNED_IN);
    await synced(h);
    const before = { local: h.store.counts(LOCAL_PARTITION), account: h.store.counts(P), pushes: h.server.pushes.length };

    h.engine.dismissAttachOffer();
    await settle();

    expect(h.engine.status().offer).toBeNull();
    expect(h.store.counts(LOCAL_PARTITION)).toEqual(before.local);
    expect(h.store.counts(P)).toEqual(before.account);
    expect(h.server.pushes).toHaveLength(before.pushes);
    expect(h.store.account(LOCAL_PARTITION)?.attachedAt ?? null).toBeNull();
    h.identity.set(LOCAL);
    h.identity.set(SIGNED_IN);
    await synced(h);
    expect(offers).toHaveLength(2);
  });

  it('two accounts on one Mac never see each other: each syncs its own partition, the local one belongs to nobody', async () => {
    h = await harness({ identity: SIGNED_IN });
    h.store.createConversation(LOCAL_PARTITION, { title: 'Nobody’s yet' });
    const mine = h.store.createConversation(P, { title: 'Mine' });
    const theirs = h.store.createConversation(OTHER.id, { title: 'Theirs' });
    h.engine.start();
    await synced(h);

    expect([...h.server.conversations.keys()]).toEqual([mine.id]);
    expect(h.store.listConversations(P).items.map((c) => c.id)).toEqual([mine.id]);
    expect(h.store.listConversations(OTHER.id).items.map((c) => c.id)).toEqual([theirs.id]);
    expect(h.store.conversation(P, theirs.id)).toBeNull();
    expect(h.store.pendingCount(OTHER.id, PUSHED_TABLES)).toBe(1);
    expect(h.store.pendingCount(LOCAL_PARTITION, PUSHED_TABLES)).toBe(1);
    expect(h.engine.partitions().map((p) => ({ id: p.id, current: p.current, conversations: p.counts.conversations }))).toEqual([{ id: P, current: true, conversations: 1 }]);
  });

  it('Remove this account’s data deletes that partition alone, signing out when it is the one in use, and refuses an unknown account', async () => {
    h = await harness({ identity: SIGNED_IN });
    h.store.upsertAccount({ id: OTHER.id, kind: 'customer', displayName: 'Someone Else' });
    h.store.createConversation(LOCAL_PARTITION, { title: 'Local' });
    h.store.createConversation(P, { title: 'Mine' });
    h.store.createConversation(OTHER.id, { title: 'Theirs' });
    h.store.putAgent(OTHER.id, { spec: codingAgentSpec('theirs'), origin: 'account', pendingSync: false });
    h.engine.start();
    await synced(h);
    expect(h.engine.partitions().map((p) => p.id).sort()).toEqual([P, OTHER.id].sort());

    await expect(h.engine.removeAccountData('99999999-9999-4999-8999-999999999999')).rejects.toThrow('Not an account on this Mac.');
    await expect(h.engine.removeAccountData(LOCAL_PARTITION)).rejects.toThrow('Not an account on this Mac.');
    await h.engine.removeAccountData(OTHER.id);

    expect(h.identity.signOut).not.toHaveBeenCalled();
    expect(h.store.counts(OTHER.id)).toMatchObject({ conversations: 0, agents: 0 });
    expect(h.store.counts(P).conversations).toBe(1);
    expect(h.store.counts(LOCAL_PARTITION).conversations).toBe(1);
    expect(h.engine.partitions().map((p) => p.id)).toEqual([P]);

    await h.engine.removeAccountData(P);
    expect(h.identity.signOut).toHaveBeenCalledTimes(1);
    expect(h.store.counts(P).conversations).toBe(0);
    expect(h.store.counts(LOCAL_PARTITION).conversations).toBe(1);
    expect(h.engine.status()).toMatchObject({ account: null, phase: 'signedOut' });
  });
});
