import { LOCAL_PARTITION, PUSHED_TABLES } from '../store/buildStore';
import { STAGED_KEY_SUFFIX } from '../runner/secrets';
import { connectorKeys } from '../../test/helpers/connectorKeys';
import { codingAgentSpec, Harness, harness, LOCAL, OTHER, settle, synced, USER } from '../../test/sync/harness';
import type { EngineCounts, EnginePartitions } from '../engine/partitions';
import { AttachOffer, SyncError } from './syncEngine';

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

  describe('the vendor keys This Mac holds (UA-666)', () => {
    async function withKeys(): Promise<Harness> {
      const h = await harness({ identity: LOCAL, mac: true });
      h.store.createConversation(LOCAL_PARTITION, { title: 'Done as This Mac' });
      await h.vault.set('llm', 'local/openai', 'sk-local-openai');
      await h.vault.set('llm', `local/openai${STAGED_KEY_SUFFIX}`, 'sk-local-staged');
      await h.vault.set('embedding', 'local/voyage', 'pa-local');
      await h.vault.set('search', 'local/tavily', 'tvly-local');
      return h;
    }

    it('the offer names them by vendor after the connector keys, flagging one the account already has here', async () => {
      h = await withKeys();
      await h.vault.set('llm', `${P}/openai`, 'sk-account-openai');
      const offers: AttachOffer[] = [];
      h.engine.onAttachOffer((offer) => offers.push(offer));
      h.engine.start();
      h.identity.set(SIGNED_IN);
      await synced(h);
      expect(offers[0].keys).toEqual([
        { name: 'OpenAI', replaces: true, vendorKey: { namespace: 'llm', vendor: 'openai' } },
        { name: 'Voyage', replaces: false, vendorKey: { namespace: 'embedding', vendor: 'voyage' } },
        { name: 'Tavily', replaces: false, vendorKey: { namespace: 'search', vendor: 'tavily' } },
      ]);
    });

    it('Attach moves them, staged twins too, to the account; the one the offer flagged replaces the account\'s, as the dialog had it confirmed', async () => {
      h = await withKeys();
      await h.vault.set('llm', `${P}/openai`, 'sk-account-openai');
      h.engine.start();
      h.identity.set(SIGNED_IN);
      await synced(h);
      await h.engine.attachLocalData();
      await synced(h);
      expect(h.vault.names('llm').sort()).toEqual([`${P}/openai`, `${P}/openai${STAGED_KEY_SUFFIX}`]);
      expect(await h.vault.get('llm', `${P}/openai`)).toBe('sk-local-openai');
      expect(await h.vault.get('llm', `${P}/openai${STAGED_KEY_SUFFIX}`)).toBe('sk-local-staged');
      expect(h.vault.names('embedding')).toEqual([`${P}/voyage`]);
      expect(h.vault.names('search')).toEqual([`${P}/tavily`]);
      expect(h.log).toHaveBeenCalledWith('local data attached', expect.objectContaining({ account: P, keys: 4 }));
    });

    it("a key the account got after the offer was raised isn't replaced unasked: nothing moves, and the question comes again with that said", async () => {
      h = await withKeys();
      h.engine.start();
      h.identity.set(SIGNED_IN);
      await synced(h);
      expect(h.engine.status().offer?.keys.map((key) => key.replaces)).toEqual([false, false, false]);
      await h.vault.set('llm', `${P}/openai`, 'sk-account-openai');
      await expect(h.engine.attachLocalData()).rejects.toMatchObject({ code: 'ATTACH_KEYS_CHANGED', message: '{"keys":"OpenAI"} ATTACH_KEYS_CHANGED' });
      expect([await h.vault.get('llm', `${P}/openai`), await h.vault.get('llm', 'local/openai'), h.store.counts(LOCAL_PARTITION).conversations]).toEqual(['sk-account-openai', 'sk-local-openai', 1]);
      expect(h.engine.status().offer?.keys.map((key) => key.replaces)).toEqual([true, false, false]);
      await h.engine.attachLocalData();
      await synced(h);
      expect(await h.vault.get('llm', `${P}/openai`)).toBe('sk-local-openai');
    });

    it('Not now moves no key', async () => {
      h = await withKeys();
      h.engine.start();
      h.identity.set(SIGNED_IN);
      await synced(h);
      h.engine.dismissAttachOffer();
      await settle();
      expect(h.vault.names('llm').sort()).toEqual(['local/openai', `local/openai${STAGED_KEY_SUFFIX}`]);
      expect(h.vault.names('embedding')).toEqual(['local/voyage']);
      expect(h.vault.names('search')).toEqual(['local/tavily']);
    });
  });

  describe('the connector keys This Mac holds (UA-663)', () => {
    const MINE = 'https://wiki.mine.example';
    const THEIRS = 'https://wiki.account.example';
    async function withKey(): Promise<Harness> {
      const h = await harness({ identity: LOCAL, mac: true });
      h.store.putConnector(LOCAL_PARTITION, { id: 'wiki', kind: 'mcp', label: 'Wiki', ref: `${MINE}/mcp`, credentialRef: 'WIKI', tools: [{ name: 'search', description: '' }] });
      await connectorKeys(h.vault).set(LOCAL_PARTITION, 'WIKI', { token: 'of This Mac' }, [MINE]);
      return h;
    }
    const kept = async (partition: string) => [(await connectorKeys(h.vault).read(partition, 'WIKI'))?.credentials.token, connectorKeys(h.vault).addressesOf(partition, 'WIKI')];

    it("the offer flags one the account already has here, and Sync, which the dialog had confirmed, replaces it with its addresses", async () => {
      h = await withKey();
      await connectorKeys(h.vault).set(P, 'WIKI', { token: 'of the account' }, [THEIRS]);
      h.engine.start();
      h.identity.set(SIGNED_IN);
      await synced(h);
      expect(h.engine.status().offer?.keys).toEqual([{ name: 'Wiki', replaces: true, connectorKey: 'WIKI' }]);
      await h.engine.attachLocalData();
      await synced(h);
      expect([await kept(P), await kept(LOCAL_PARTITION)]).toEqual([['of This Mac', [MINE]], [undefined, []]]);
    });

    it("the offer flags one the cloud already has for the account, though this Mac has no copy of it: confirmed, this Mac's goes up in its place", async () => {
      h = await withKey();
      h.store.putConnector(P, { id: 'wiki_2', kind: 'mcp', label: 'Wiki', ref: `${MINE}/mcp`, credentialRef: 'WIKI', tools: [{ name: 'search', description: '' }] });
      h.store.markKeyInCloud(P, 'WIKI');
      h.server.storeKey('WIKI');
      h.engine.start();
      h.identity.set(SIGNED_IN);
      await synced(h);
      expect(h.engine.status().offer?.keys).toEqual([{ name: 'Wiki', replaces: true, connectorKey: 'WIKI' }]);
      await h.engine.attachLocalData();
      await synced(h);
      expect(await kept(P)).toEqual(['of This Mac', [MINE]]);
      expect([h.server.openKey(P, 'WIKI'), connectorKeys(h.vault).changedHere(P, 'WIKI')]).toEqual([{ token: 'of This Mac' }, null]);
    });

    it("one the account got after the offer was raised isn't replaced unasked, nor does it get an address of the other", async () => {
      h = await withKey();
      h.engine.start();
      h.identity.set(SIGNED_IN);
      await synced(h);
      expect(h.engine.status().offer?.keys).toEqual([{ name: 'Wiki', replaces: false, connectorKey: 'WIKI' }]);
      await connectorKeys(h.vault).set(P, 'WIKI', { token: 'of the account' }, [THEIRS]);
      await expect(h.engine.attachLocalData()).rejects.toMatchObject({ code: 'ATTACH_KEYS_CHANGED' });
      await synced(h);
      expect([await kept(P), await kept(LOCAL_PARTITION)]).toEqual([['of the account', [THEIRS]], ['of This Mac', [MINE]]]);
      expect(h.engine.status().offer?.keys).toEqual([{ name: 'Wiki', replaces: true, connectorKey: 'WIKI' }]);
    });

    it("the Account page's Sync asks the question again, for what is there now; Sync needs one that was asked for the account in use", async () => {
      h = await withKey();
      h.engine.start();
      h.identity.set(SIGNED_IN);
      await synced(h);
      h.engine.dismissAttachOffer();
      await expect(h.engine.attachLocalData()).rejects.toThrow('Nothing is offered to this account.');
      const offers: AttachOffer[] = [];
      h.engine.onAttachOffer((offer) => offers.push(offer));
      await connectorKeys(h.vault).set(P, 'WIKI', { token: 'of the account' }, [THEIRS]);
      await h.engine.offerAttach();
      expect(offers.map((offer) => [offer.account.id, offer.connectors, offer.keys])).toEqual([[P, 1, [{ name: 'Wiki', replaces: true, connectorKey: 'WIKI' }]]]);
      h.identity.set({ mode: 'signedIn', user: OTHER });
      await expect(h.engine.attachLocalData()).rejects.toThrow('Nothing is offered to this account.');
      expect(await kept(LOCAL_PARTITION)).toEqual(['of This Mac', [MINE]]);
      await synced(h);
      h.identity.set(LOCAL);
      await synced(h);
      await h.engine.offerAttach();
      expect([h.engine.status().offer, offers.length]).toEqual([null, 1]);
    });
  });

  it("a question that can't be asked yet is left out: the sign-in and its sync go on", async () => {
    h = await harness({ identity: LOCAL });
    h.store.createConversation(LOCAL_PARTITION, { title: 'Done as This Mac' });
    jest.spyOn((h.engine as unknown as { attach: { offer(): Promise<unknown> } }).attach, 'offer').mockRejectedValueOnce(new SyncError('ENGINE_STARTING'));
    h.engine.start();
    h.identity.set(SIGNED_IN);
    await synced(h);
    expect(h.log).toHaveBeenCalledWith('attach not offered', { error: expect.stringContaining('(ENGINE_STARTING)') });
    expect(h.engine.status()).toMatchObject({ phase: 'idle', offer: null });
    await h.engine.offerAttach();
    expect(h.engine.status().offer).toMatchObject({ conversations: 1 });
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
    expect(h.engine.partitions().map((p) => ({ id: p.id, current: p.current, conversations: p.counts?.conversations }))).toEqual([{ id: P, current: true, conversations: 1 }]);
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
    expect(Object.fromEntries(h.engine.partitions().map((p) => [p.id, p.unsynced]))).toEqual({ [P]: 0, [OTHER.id]: 1 });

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

  describe('with the engine sidecar running (UA-630)', () => {
    const ENGINE_COUNTS: EngineCounts = { onlyHere: null, conversations: 5, projects: 1, agents: 2, jobs: 0, instructions: 1, parts: 3, connectors: 1 };

    function fakeEngine(options: { refuse?: string; countsFail?: boolean } = {}) {
      const calls: string[] = [];
      const refusal = () => Promise.reject(new SyncError(options.refuse!));
      const engine: EnginePartitions = {
        attach: jest.fn(async (from, to) => {
          calls.push(`attach ${from} ${to} store=${h.store.counts(LOCAL_PARTITION).conversations}`);
          if (options.refuse) await refusal();
          return { rows: 0 };
        }),
        remove: jest.fn(async (partition) => {
          calls.push(`remove ${partition} store=${h.store.counts(partition).conversations} signedIn=${h.identity.state().mode === 'signedIn'}`);
          if (options.refuse) await refusal();
        }),
        counts: jest.fn(async (partition) => {
          calls.push(`counts ${partition}`);
          if (options.countsFail) throw new SyncError('ENGINE_STARTING');
          return ENGINE_COUNTS;
        }),
        erased: jest.fn(async () => undefined),
        keysQuiet: jest.fn(async () => undefined),
        keySet: jest.fn(async () => undefined),
        keyAddress: jest.fn(async () => null),
        removeLater: jest.fn(() => false),
      };
      return { engine, calls };
    }

    it('the offer counts what the sidecar holds, jobs and keys staying this side’s', async () => {
      h = await harness({ identity: LOCAL });
      const { engine, calls } = fakeEngine();
      h.engine.useEngine(engine);
      const conversation = h.store.createConversation(LOCAL_PARTITION, { title: 'Stale copy in the store' });
      h.store.putJob(LOCAL_PARTITION, { status: 'succeeded', conversationId: conversation.id });
      const offers: AttachOffer[] = [];
      h.engine.onAttachOffer((offer) => offers.push(offer));
      h.engine.start();
      h.identity.set(SIGNED_IN);
      await synced(h);
      expect(offers).toEqual([{ account: USER, conversations: 5, agents: 2, jobs: 1, instructions: 1, parts: 3, connectors: 1, keys: [] }]);
      expect(calls).toEqual(['counts local']);
      expect(h.log).toHaveBeenCalledWith('attach offered', { conversations: 5, agents: 2, jobs: 1, instructions: 1, parts: 3, connectors: 1, from: 'engine' });
    });

    it('offers even when the store is empty but the sidecar is not, and falls back to the store when the sidecar cannot say', async () => {
      h = await harness({ identity: LOCAL, deps: { engine: fakeEngine().engine } });
      const offers: AttachOffer[] = [];
      h.engine.onAttachOffer((offer) => offers.push(offer));
      h.engine.start();
      h.identity.set(SIGNED_IN);
      await synced(h);
      expect(offers).toHaveLength(1);
      expect(offers[0]).toMatchObject({ conversations: 5, jobs: 0 });
      h.cleanup();

      h = await harness({ identity: LOCAL, deps: { engine: fakeEngine({ countsFail: true }).engine } });
      h.store.createConversation(LOCAL_PARTITION, { title: 'In the store' });
      h.engine.onAttachOffer((offer) => offers.push(offer));
      h.engine.start();
      h.identity.set(SIGNED_IN);
      await synced(h);
      expect(offers).toHaveLength(2);
      expect(offers[1]).toMatchObject({ conversations: 1, agents: 0 });
      expect(h.log).toHaveBeenCalledWith('attach counts from the store', { error: expect.stringContaining('(ENGINE_STARTING)') });
    });

    it('a sign-out while the sidecar is still counting raises no offer', async () => {
      h = await harness({ identity: LOCAL });
      let release: () => void = () => undefined;
      h.engine.useEngine({ ...fakeEngine().engine, counts: () => new Promise<EngineCounts>((resolve) => { release = () => resolve(ENGINE_COUNTS); }) });
      const offers: AttachOffer[] = [];
      h.engine.onAttachOffer((offer) => offers.push(offer));
      h.engine.start();
      h.identity.set(SIGNED_IN);
      await settle();
      h.identity.set(LOCAL);
      release();
      await settle();
      expect(offers).toEqual([]);
      expect(h.engine.status().offer).toBeNull();
    });

    it('Attach moves the sidecar’s rows before the store’s; a PARTITION_BUSY leaves the store and the offer as they were', async () => {
      h = await harness({ identity: LOCAL });
      h.store.createConversation(LOCAL_PARTITION, { title: 'Mine' });
      const busy = fakeEngine({ refuse: 'PARTITION_BUSY' });
      h.engine.useEngine(busy.engine);
      h.engine.start();
      h.identity.set(SIGNED_IN);
      await synced(h);
      expect(h.engine.status().offer).not.toBeNull();
      await expect(h.engine.attachLocalData()).rejects.toMatchObject({ code: 'PARTITION_BUSY' });
      expect(h.store.counts(LOCAL_PARTITION).conversations).toBe(1);
      expect(h.store.counts(P).conversations).toBe(0);
      expect(h.engine.status().offer).not.toBeNull();

      const ok = fakeEngine();
      h.engine.useEngine(ok.engine);
      await h.engine.attachLocalData();
      await synced(h);
      expect(ok.calls).toEqual([`attach local ${P} store=1`]);
      expect(h.store.counts(LOCAL_PARTITION).conversations).toBe(0);
      expect(h.store.counts(P).conversations).toBe(1);
      expect(h.engine.status().offer).toBeNull();
    });

    it('Remove this account’s data removes the sidecar’s partition first, then signs out and clears the store; a refusal changes nothing', async () => {
      h = await harness({ identity: SIGNED_IN });
      h.store.createConversation(P, { title: 'Mine' });
      h.engine.start();
      await synced(h);
      const busy = fakeEngine({ refuse: 'PARTITION_BUSY' });
      h.engine.useEngine(busy.engine);
      await expect(h.engine.removeAccountData(P)).rejects.toMatchObject({ code: 'PARTITION_BUSY' });
      expect(h.identity.signOut).not.toHaveBeenCalled();
      expect(h.store.counts(P).conversations).toBe(1);
      expect(h.store.account(P)).not.toBeNull();

      const ok = fakeEngine();
      h.engine.useEngine(ok.engine);
      await h.engine.removeAccountData(P);
      expect(ok.calls).toEqual([`remove ${P} store=1 signedIn=true`]);
      expect(h.identity.signOut).toHaveBeenCalledTimes(1);
      expect(h.store.account(P)).toBeNull();
      expect(h.engine.status()).toMatchObject({ account: null, phase: 'signedOut' });
    });
  });
});
