import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { SEALING_ALGORITHM, type Sealed, sealingAad } from '../../src/connectors/sealing';
import type { ApiReply } from '../../src/runner/api';
import { afterEachRun, KeyUploader, type KeyedConnector } from '../../src/sync/keyUpload';
import { MemoryVault } from '../../src/runner/secrets';
import { SyncError } from '../../src/sync/syncError';
import { connectorKeys, copyKey } from '../helpers/connectorKeys';

/*
 * A connector key's way to the cloud (I-9 rule 9) as one piece, used by the TypeScript engine and,
 * with the engine on, by Electron after the sidecar's runs: sealed with the cloud's key, bound to the
 * account and the name, once per key until a snapshot says otherwise, resealed once when the cloud's
 * key changed, refused ones left alone for the session, a cloud that can't take it waited for.
 */
const P = 'cus_1';
const PUBLIC_KEY = crypto.generateKeyPairSync('rsa', { modulusLength: 4096 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

const API = 'https://api.example.com';
/** A connector whose key is due, at one address. */
const due = (credentialRef: string, origins: string[] | null = [API]): KeyedConnector => ({ credentialRef, origins, synced: true, inCloud: false });

/** `vault` is the account's own keys, each allowed at API; another account's of the same names are beside them. */
function harness(connectors: KeyedConnector[], vault: Record<string, Record<string, string>>) {
  const allowed = new Map(Object.keys(vault).map((ref) => [ref, [API]]));
  let changes = 0;
  const stored: { toolType: string; sealed: Sealed; addresses?: string[] }[] = [];
  const calls: string[] = [];
  const log = jest.fn();
  const tokenRejected = jest.fn(async () => undefined);
  let keyId = 'kms-key-1';
  const replies: { sealing?: ApiReply[]; store?: ApiReply[] } = {};
  const cloud = { takesAddresses: undefined as boolean | undefined };
  const client = {
    sealingKey: async (account: string): Promise<ApiReply> => {
      accounts.push(account);
      calls.push('sealing-key');
      return replies.sealing?.shift() ?? { status: 200, body: { keyId, algorithm: SEALING_ALGORITHM, publicKey: PUBLIC_KEY, ...cloud } };
    },
    storeSealed: async (body: { toolType: string; authType: string; sealed: Sealed; addresses?: string[] }, account: string): Promise<ApiReply> => {
      accounts.push(account);
      calls.push(`store ${body.toolType}`);
      const next = replies.store?.shift();
      if (next) return next;
      if (body.sealed.keyId !== keyId) return { status: 409, body: { code: 'KEY_SEALING_KEY_CHANGED' } };
      stored.push({ toolType: body.toolType, sealed: body.sealed, ...(body.addresses && { addresses: body.addresses }) });
      return { status: 200, body: {} };
    },
  };
  const accounts: string[] = [];
  const uploaded: string[] = [];
  const who = { account: P as string | null };
  const looked = { now: (): void => undefined };
  const uploader = new KeyUploader({
    client,
    keys: {
      read: async (partition, ref) => {
        const now = changes;
        const credentials = partition === P ? vault[ref] : { token: 'of-another-account' };
        return credentials ? { credentials, unchanged: () => changes === now, same: () => changes === now } : null;
      },
      has: (partition, ref) => partition !== P || ref in vault,
      goesTo: (partition, ref, origin) => partition === P && !!allowed.get(ref)?.includes(origin),
      addressesOf: (partition, ref) => (partition === P ? allowed.get(ref) ?? [] : []),
      changedHere: () => null,
      replaces: () => null,
      uploaded: () => undefined,
      notTaken: () => undefined,
      untold: () => [],
      tellOf: () => undefined,
      sentAs: () => null,
      goesAs: () => undefined,
    },
    account: () => who.account,
    load: async () => looked.now(),
    connectors: () => connectors,
    uploaded: (_partition, ref) => void uploaded.push(ref),
    tokenRejected,
    log,
  });
  return { uploader, stored, calls, accounts, log, tokenRejected, uploaded, replies, looked, who, allowed, change: () => { changes++; }, client, cloud, rotate: (id: string) => { keyId = id; } };
}

describe('the connector keys sealed to the cloud (I-9 rule 9)', () => {
  it("uploads this Mac's keys of the connectors the cloud holds without one, sealed and bound to the account, once; never a built-in tool's or one the cloud has", async () => {
    const h = harness([
      due('GITHUB'), due('GITHUB'), { ...due('LINEAR'), inCloud: true },
      due('WEB_SEARCH'), due('NOT_HERE'), due(''),
    ], { GITHUB: { token: 'gh-key' }, LINEAR: { token: 'li-key' }, WEB_SEARCH: { key: 'ws' } });
    await h.uploader.upload(P);
    expect(h.stored.map((s) => s.toolType)).toEqual(['GITHUB']);
    expect(h.stored[0].sealed).toMatchObject({ v: 1, keyId: 'kms-key-1' });
    expect(JSON.stringify(h.stored)).not.toContain('gh-key');
    expect(h.uploaded).toEqual(['GITHUB']);
    expect(h.log).toHaveBeenCalledWith('connector keys sealed to the cloud', { keys: 1 });

    await h.uploader.upload(P);
    expect(h.calls.filter((c) => c.startsWith('store'))).toHaveLength(1);
    // A snapshot said the cloud lost it: it goes again.
    h.uploader.forget(P);
    await h.uploader.upload(P);
    expect(h.calls.filter((c) => c.startsWith('store'))).toHaveLength(2);
    expect(h.calls.filter((c) => c === 'sealing-key')).toHaveLength(2);
  });

  it("seals a key again once when the cloud's key changed, and waits for the next run when the cloud can't take it", async () => {
    const h = harness([due('GITHUB'), due('GHE')], { GITHUB: { token: 'a' }, GHE: { token: 'b' } });
    h.replies.sealing = [{ status: 200, body: { keyId: 'kms-key-0', algorithm: SEALING_ALGORITHM, publicKey: PUBLIC_KEY } }];
    await h.uploader.upload(P);
    expect(h.stored.map((s) => [s.toolType, s.sealed.keyId])).toEqual([['GITHUB', 'kms-key-1'], ['GHE', 'kms-key-1']]);
    expect(h.calls).toEqual(['sealing-key', 'store GITHUB', 'sealing-key', 'store GITHUB', 'store GHE']);

    const later = harness([due('GHE')], { GHE: { token: 'b' } });
    later.replies.sealing = [{ status: 503, body: { code: 'KEY_SEALING_UNAVAILABLE' } }];
    await later.uploader.upload(P);
    expect(later.stored).toEqual([]);
    expect(later.log).toHaveBeenCalledWith('connector keys wait: no sealing key', { status: 503, code: 'KEY_SEALING_UNAVAILABLE' });
    later.replies.store = [{ status: 503, body: { code: 'KEY_SEALING_UNAVAILABLE' } }];
    await later.uploader.upload(P);
    expect(later.log).toHaveBeenCalledWith('connector key waits', { status: 503, code: 'KEY_SEALING_UNAVAILABLE' });
    await later.uploader.upload(P);
    expect(later.stored.map((s) => s.toolType)).toEqual(['GHE']);
  });

  it('a key the cloud refuses is not tried again this session; a refused token is reported and stops the run', async () => {
    const h = harness([due('BAD'), due('GOOD')], { BAD: { token: 'x' }, GOOD: { token: 'y' } });
    h.replies.store = [{ status: 400, body: { code: 'KEY_SEALED_INVALID' } }];
    await h.uploader.upload(P);
    expect(h.stored.map((s) => s.toolType)).toEqual(['GOOD']);
    await h.uploader.upload(P);
    expect(h.calls.filter((c) => c === 'store BAD')).toHaveLength(1);

    const refused = harness([due('GOOD')], { GOOD: { token: 'y' } });
    refused.replies.store = [{ status: 401, body: null }];
    await expect(refused.uploader.upload(P)).rejects.toBeInstanceOf(SyncError);
    expect(refused.tokenRejected.mock.calls).toEqual([[P]]);
    expect(new Set([...h.accounts, ...refused.accounts])).toEqual(new Set([P]));
  });

  describe('a key only leaves for addresses the person allowed it to go to on this Mac (UA-663)', () => {
    it.each([
      ['none was allowed', [due('GITHUB', ['https://elsewhere.example'])]],
      ['only some of an API connector\'s were', [due('GITHUB', [API, 'https://elsewhere.example'])]],
      ['an address can\'t be told', [due('GITHUB', null)]],
      ['it has none', [due('GITHUB', [])]],
      ['another connector of the account that names it leads elsewhere', [due('GITHUB'), { ...due('GITHUB', ['https://elsewhere.example']), synced: false }]],
    ])('not when %s', async (_case, connectors) => {
      const h = harness(connectors, { GITHUB: { token: 'gh-key' } });
      expect(await h.uploader.due(P)).toEqual([]);
      await h.uploader.upload(P);
      expect(h.calls).toEqual([]);
      // Once it is allowed there, it goes.
      h.allowed.set('GITHUB', [API, 'https://elsewhere.example']);
      await h.uploader.upload(P);
      expect(h.stored).toHaveLength(connectors.every((c) => c.origins?.length) ? 1 : 0);
    });

    describe('and in the cloud it goes to no other (UA-810)', () => {
      const HERE = 'https://nas.example.com';
      const nowhere = { status: 400, body: { code: 'KEY_ADDRESS_INVALID', params: { address: HERE } } };

      it('the addresses go up with it, those the cloud can reach', async () => {
        const h = harness([due('GITHUB', [API, HERE])], { GITHUB: { token: 'gh-key' } });
        h.cloud.takesAddresses = true;
        h.allowed.set('GITHUB', [API, HERE, 'http://127.0.0.1:9000']);
        h.replies.store = [nowhere];
        await h.uploader.upload(P);
        expect(h.stored).toEqual([{ toolType: 'GITHUB', sealed: expect.anything(), addresses: [API] }]);
        expect(h.uploaded).toEqual(['GITHUB']);
        // The key's request and both tries name the account.
        expect(h.accounts).toEqual([P, P, P]);
      });

      it('one the cloud can send nowhere stays here, and holds up no other', async () => {
        const h = harness([due('NAS', [HERE]), due('GITHUB')], { NAS: { token: 'nas-key' }, GITHUB: { token: 'gh-key' } });
        h.cloud.takesAddresses = true;
        h.allowed.set('NAS', [HERE]);
        h.replies.store = [nowhere];
        await h.uploader.upload(P);
        expect(h.stored.map((s) => [s.toolType, s.addresses])).toEqual([['GITHUB', [API]]]);
        expect(await h.uploader.due(P)).toEqual([]);
        // Another key is asked about again.
        h.change();
        expect(await h.uploader.due(P)).toEqual(['NAS']);
      });

      it('one whose address was taken back between two tries is not sent again', async () => {
        const h = harness([due('GITHUB', [API, HERE])], { GITHUB: { token: 'gh-key' } });
        h.cloud.takesAddresses = true;
        h.allowed.set('GITHUB', [API, HERE]);
        const { storeSealed } = h.client;
        h.replies.store = [nowhere];
        h.client.storeSealed = async (body, account) => {
          h.allowed.set('GITHUB', [HERE]);
          return storeSealed(body, account);
        };
        await h.uploader.upload(P);
        expect(h.stored).toEqual([]);
      });
    });

    it("never another partition's of the same name", async () => {
      const h = harness([due('GITHUB')], { GITHUB: { token: 'gh-key' } });
      await h.uploader.upload('cus_2');
      await h.uploader.upload('local');
      expect(h.calls).toEqual([]);
      // Nor the account's own with nobody, or somebody else, signed in by the time it is sent.
      const { sealingKey } = h.client;
      for (const account of [null, 'cus_2']) {
        h.who.account = P;
        h.client.sealingKey = async (given) => {
          h.who.account = account;
          return sealingKey(given);
        };
        await h.uploader.upload(P);
      }
      expect(h.calls).toEqual(['sealing-key', 'sealing-key']);
    });

    it('nor when an address was taken back, or the key changed, while the cloud was asked', async () => {
      const h = harness([due('GITHUB')], { GITHUB: { token: 'gh-key' } });
      const sealingKey = h.client.sealingKey;
      h.client.sealingKey = async (account) => {
        h.allowed.set('GITHUB', []);
        return sealingKey(account);
      };
      await h.uploader.upload(P);
      expect(h.calls).toEqual(['sealing-key']);

      const replaced = harness([due('GITHUB')], { GITHUB: { token: 'gh-key' } });
      let times = 0;
      replaced.looked.now = () => {
        times += 1;
        // The key was read, and its connectors are looked at once more before it is sealed.
        if (times === 2) replaced.change();
      };
      await replaced.uploader.upload(P);
      expect([times, replaced.calls]).toEqual([2, ['sealing-key']]);

      const changed = harness([due('GITHUB')], { GITHUB: { token: 'gh-key' } });
      changed.replies.store = [{ status: 409, body: { code: 'KEY_SEALING_KEY_CHANGED' } }];
      const store = changed.client.storeSealed;
      changed.client.storeSealed = async (body, account) => {
        const reply = await store(body, account);
        changed.change();
        return reply;
      };
      await changed.uploader.upload(P);
      expect(changed.calls).toEqual(['sealing-key', 'store GITHUB', 'sealing-key']);
      expect(changed.stored).toEqual([]);
    });
  });

  describe('a key that changed here since the cloud took one (UA-663)', () => {
    const NEW = 'https://mcp.example.com';
    /** Real keys of this Mac, the account's connectors as the cloud last described them, and what the cloud was sent. */
    async function mac(connectors: KeyedConnector[] = [due('GITHUB')]) {
      const keys = connectorKeys(new MemoryVault());
      const its = { connectors, account: P as string | null, held: [] as string[] };
      const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      const cloud: { refuse: number | null; before: () => Promise<void> | void; took: string[] } = { refuse: null, before: () => undefined, took: [] };
      const uploader = new KeyUploader({
        keys, account: () => its.account, connectors: (partition) => (partition === P ? its.connectors : []), tokenRejected: async () => undefined, log: () => undefined,
        held: async (partition, ref) => partition === P && its.held.includes(ref),
        client: {
          sealingKey: async () => ({ status: 200, body: { keyId: 'k', algorithm: SEALING_ALGORITHM, publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') } }),
          storeSealed: async ({ sealed, toolType }) => {
            await cloud.before();
            if (cloud.refuse) return { status: cloud.refuse, body: {} };
            const aes = crypto.privateDecrypt({ key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(sealed.wrappedKey, 'base64'));
            const data = Buffer.from(sealed.ciphertext, 'base64');
            const decipher = crypto.createDecipheriv('aes-256-gcm', aes, Buffer.from(sealed.iv, 'base64'));
            decipher.setAAD(sealingAad(P, toolType));
            decipher.setAuthTag(data.subarray(data.length - 16));
            cloud.took.push((JSON.parse(Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]).toString('utf8')) as { token: string }).token);
            return { status: 200, body: {} };
          },
        },
      });
      const type = (token: string, partition = P) => keys.set(partition, 'GITHUB', { token }, [API]);
      const snapshot = (inCloud: boolean) => {
        its.connectors = its.connectors.map((c) => ({ ...c, inCloud }));
        uploader.forget(P);
      };
      return { keys, uploader, cloud, its, type, snapshot, has: () => uploader.cloudHasThis(P, 'GITHUB') };
    }

    it('one typed again goes up in the place of the older one, and until then the cloud has no copy of it', async () => {
      const t = await mac();
      await t.type('old');
      expect(t.has()).toBe(false);
      await t.uploader.upload(P);
      expect([t.cloud.took, t.has()]).toEqual([['old'], true]);
      for (const inCloud of [false, true]) {
        // The same, whether the cloud's own word of the older one has come back or not.
        if (inCloud) t.snapshot(true);
        await t.type(`new ${inCloud}`);
        expect([t.has(), t.uploader.cloudHasOne(P, 'GITHUB')]).toEqual([false, true]);
        await t.uploader.upload(P);
        await t.uploader.upload(P);
        expect([t.cloud.took.at(-1), t.has()]).toEqual([`new ${inCloud}`, true]);
      }
      expect(t.cloud.took).toHaveLength(3);
    });

    it('one the cloud could not take, or that changed again on its way, still waits; two uploads never cross', async () => {
      const t = await mac([{ ...due('GITHUB'), inCloud: true }]);
      await t.type('new');
      t.cloud.refuse = 503;
      await t.uploader.upload(P);
      expect([t.has(), t.keys.changedHere(P, 'GITHUB')]).toEqual([false, 'typed']);
      t.cloud.refuse = null;
      let second: Promise<void> | null = null;
      t.cloud.before = async () => {
        t.cloud.before = () => undefined;
        await t.type('newer');
        second = t.uploader.upload(P);
        await new Promise((resolve) => setTimeout(resolve, 5));
      };
      await t.uploader.upload(P);
      expect(t.cloud.took).toEqual(['new']);
      expect(t.has()).toBe(false);
      await second;
      expect([t.cloud.took, t.has()]).toEqual([['new', 'newer'], true]);
    });

    it('one typed while the account was away goes up after the next run that went well, once for each run', async () => {
      const uploads: string[] = [];
      const heard = afterEachRun((account) => uploads.push(account));
      const status = (phase: string, lastSyncAt: string | null, account: string | null = P) => heard({ account, phase, lastSyncAt });
      for (const [phase, at] of [['signedOut', null], ['syncing', null], ['offline', null], ['syncing', '1'], ['idle', '1'], ['idle', '1'], ['syncing', '1'], ['backoff', '1'], ['idle', '2']] as const) status(phase, at);
      status('idle', '3', null);
      expect(uploads).toEqual([P, P]);
      const main = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'main.ts'), 'utf8');
      expect(main).toContain('sidecarSync.onStatus(afterEachRun((account) => void uploadKeys(account)));');
    });

    it('one the cloud refused is left alone until it is another key', async () => {
      const t = await mac();
      await t.type('bad');
      t.cloud.refuse = 400;
      await t.uploader.upload(P);
      t.cloud.refuse = null;
      await t.uploader.upload(P);
      expect(t.cloud.took).toEqual([]);
      await t.type('good');
      await t.uploader.upload(P);
      expect(t.cloud.took).toEqual(['good']);
    });

    it("one that came with \"Sync this Mac\" takes the place of the cloud's only where the person confirmed that", async () => {
      for (const confirmed of [false, true]) {
        const t = await mac([{ ...due('GITHUB'), inCloud: true }]);
        await t.type('of This Mac', 'local');
        await copyKey(t.keys, 'local', P, 'GITHUB', confirmed ? 'typed' : 'moved');
        // Either way the cloud's isn't known to be this one.
        expect(t.has()).toBe(false);
        await t.uploader.upload(P);
        expect([confirmed, t.cloud.took, t.has()]).toEqual([confirmed, confirmed ? ['of This Mac'] : [], confirmed]);
        // The cloud lost its own: nothing is in the way of this one.
        t.snapshot(false);
        await t.uploader.upload(P);
        expect(t.cloud.took.at(-1)).toBe('of This Mac');
      }
    });

    it("an address taken back or allowed changes nothing about it, and a removed one leaves nothing to the next", async () => {
      const t = await mac();
      await t.type('x');
      await t.uploader.upload(P);
      t.keys.allow(P, 'GITHUB', NEW);
      t.keys.takeBack(P, 'GITHUB', NEW);
      expect(t.has()).toBe(true);
      await t.type('y');
      await t.keys.delete(P, 'GITHUB');
      expect(t.keys.changedHere(P, 'GITHUB')).toBeNull();
      await t.type('z');
      await t.keys.removePartition(P);
      await t.keys.adopt(P, 'GITHUB', '{"token":"old version"}', [API], () => true);
      expect(t.keys.changedHere(P, 'GITHUB')).toBe('old');
      await t.keys.adopt(P, 'GITHUB', '{"token":"typed in the old version"}', [API], () => true);
      expect(t.keys.changedHere(P, 'GITHUB')).toBe('typed');
    });

    it("one an earlier version kept goes up where the cloud has none; where it has one, nobody can tell whether it's this one, as that version never sent up a key typed again", async () => {
      const t = await mac([{ ...due('GITHUB'), inCloud: true }]);
      await t.keys.adopt(P, 'GITHUB', '{"token":"old version"}', [API], () => true);
      expect(t.has()).toBeNull();
      await t.uploader.upload(P);
      expect([t.cloud.took, t.has()]).toEqual([[], null]);
      t.snapshot(false);
      expect(t.has()).toBe(false);
      await t.uploader.upload(P);
      expect([t.cloud.took, t.has()]).toEqual([['old version'], true]);
    });

    it('one that waits for "Sync this Mac" to end is not sent, and holds up no other', async () => {
      const t = await mac([due('GITHUB'), due('WIKI')]);
      await t.type('x');
      await t.keys.set(P, 'WIKI', { token: 'wiki' }, [API]);
      t.its.held = ['GITHUB'];
      await t.uploader.upload(P);
      expect(t.cloud.took).toEqual(['wiki']);
      t.its.held = [];
      await t.uploader.upload(P);
      expect(t.cloud.took).toEqual(['wiki', 'x']);
    });

    describe('"Always allow" says that the key goes up exactly when it does', () => {
      const at = (origin: string, more: Partial<KeyedConnector> = {}): KeyedConnector => ({ ...due('GITHUB', [origin]), ...more });
      type Mac = Awaited<ReturnType<typeof mac>>;
      it.each<[string, KeyedConnector[], (t: Mac) => unknown, boolean]>([
        ['the one that asks is the last without leave', [at(API), at(NEW)], () => undefined, true],
        ['another connector that uses it is somewhere else', [at(NEW), at('https://third.example.com')], () => undefined, false],
        ['the cloud has it', [at(NEW)], async (t) => { t.keys.allow(P, 'GITHUB', NEW); await t.uploader.upload(P); t.keys.takeBack(P, 'GITHUB', NEW); }, false],
        ['the cloud has an older one', [at(NEW, { inCloud: true })], () => undefined, true],
        ["it came with \"Sync this Mac\", and the cloud has one nobody was asked about", [at(NEW, { inCloud: true })], async (t) => { await t.keys.delete(P, 'GITHUB'); await t.type('m', 'local'); await copyKey(t.keys, 'local', P, 'GITHUB', 'moved'); }, false],
        ['the cloud refused it', [at(API)], async (t) => { t.cloud.refuse = 400; await t.uploader.upload(P); t.cloud.refuse = null; }, false],
        ['the cloud refused it when it was allowed before', [at(NEW)], async (t) => { t.keys.allow(P, 'GITHUB', NEW); t.cloud.refuse = 400; await t.uploader.upload(P); t.cloud.refuse = null; t.keys.takeBack(P, 'GITHUB', NEW); }, false],
        ['the cloud refused another one by its name', [at(NEW)], async (t) => { t.keys.allow(P, 'GITHUB', NEW); t.cloud.refuse = 400; await t.uploader.upload(P); t.cloud.refuse = null; await t.type('y'); }, true],
        ['there is no such key here', [at(NEW)], (t) => t.keys.delete(P, 'GITHUB'), false],
        ['nobody is signed in', [at(NEW)], (t) => { t.its.account = null; }, false],
        ['another account is signed in', [at(NEW)], (t) => { t.its.account = 'cus_2'; }, false],
      ])('%s', async (_case, connectors, change, goes) => {
        const t = await mac(connectors);
        await t.type('x');
        await change(t);
        t.cloud.took.length = 0;
        expect(t.uploader.followsLeave(P, 'GITHUB', NEW)).toBe(goes);
        t.keys.allow(P, 'GITHUB', NEW);
        await t.uploader.upload(P);
        expect(t.cloud.took).toHaveLength(goes ? 1 : 0);
      });

      it("one that is being added is the account's already; a built-in tool's key, or none, never goes this way", async () => {
        const t = await mac([]);
        await t.type('x');
        expect([t.uploader.followsLeave(P, 'GITHUB', NEW), t.uploader.followsLeave('local', 'GITHUB', NEW), t.uploader.followsLeave(P, 'WEB_SEARCH', NEW), t.uploader.followsLeave(P, '', NEW)]).toEqual([true, false, false, false]);
        t.its.connectors = [due('GITHUB', [NEW])];
        t.keys.allow(P, 'GITHUB', NEW);
        await t.uploader.upload(P);
        expect(t.cloud.took).toEqual(['x']);
      });
    });
  });
});
