import crypto from 'crypto';
import { SEALING_ALGORITHM, type Sealed } from '../../src/connectors/sealing';
import type { ApiReply } from '../../src/runner/api';
import { KeyUploader, type KeyedConnector } from '../../src/sync/keyUpload';
import { SyncError } from '../../src/sync/syncError';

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
const due = (credentialRef: string, origins: string[] | null = [API]): KeyedConnector => ({ credentialRef, origins, due: true });

/** `vault` is the account's own keys, each allowed at API; another account's of the same names are beside them. */
function harness(connectors: KeyedConnector[], vault: Record<string, Record<string, string>>) {
  const allowed = new Map(Object.keys(vault).map((ref) => [ref, [API]]));
  let changes = 0;
  const stored: { toolType: string; sealed: Sealed }[] = [];
  const calls: string[] = [];
  const log = jest.fn();
  const tokenRejected = jest.fn(async () => undefined);
  let keyId = 'kms-key-1';
  const replies: { sealing?: ApiReply[]; store?: ApiReply[] } = {};
  const client = {
    sealingKey: async (): Promise<ApiReply> => {
      calls.push('sealing-key');
      return replies.sealing?.shift() ?? { status: 200, body: { keyId, algorithm: SEALING_ALGORITHM, publicKey: PUBLIC_KEY } };
    },
    storeSealed: async (body: { toolType: string; authType: string; sealed: Sealed }): Promise<ApiReply> => {
      calls.push(`store ${body.toolType}`);
      const next = replies.store?.shift();
      if (next) return next;
      if (body.sealed.keyId !== keyId) return { status: 409, body: { code: 'KEY_SEALING_KEY_CHANGED' } };
      stored.push({ toolType: body.toolType, sealed: body.sealed });
      return { status: 200, body: {} };
    },
  };
  const uploaded: string[] = [];
  const looked = { now: (): void => undefined };
  const uploader = new KeyUploader({
    client,
    keys: {
      read: async (partition, ref) => {
        const now = changes;
        const credentials = partition === P ? vault[ref] : { token: 'of-another-account' };
        return credentials ? { credentials, unchanged: () => changes === now } : null;
      },
      has: (partition, ref) => partition !== P || ref in vault,
      goesTo: (partition, ref, origin) => partition === P && !!allowed.get(ref)?.includes(origin),
    },
    connectors: async () => {
      looked.now();
      return connectors;
    },
    uploaded: (_partition, ref) => void uploaded.push(ref),
    tokenRejected,
    log,
  });
  return { uploader, stored, calls, log, tokenRejected, uploaded, replies, looked, allowed, change: () => { changes++; }, client, rotate: (id: string) => { keyId = id; } };
}

describe('the connector keys sealed to the cloud (I-9 rule 9)', () => {
  it("uploads this Mac's keys of the connectors the cloud holds without one, sealed and bound to the account, once; never a built-in tool's or one the cloud has", async () => {
    const h = harness([
      due('GITHUB'), due('GITHUB'), { ...due('LINEAR'), due: false },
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
    expect(refused.tokenRejected).toHaveBeenCalledTimes(1);
  });

  describe('a key only leaves for addresses the person allowed it to go to on this Mac (UA-663)', () => {
    it.each([
      ['none was allowed', [due('GITHUB', ['https://elsewhere.example'])]],
      ['only some of an API connector\'s were', [due('GITHUB', [API, 'https://elsewhere.example'])]],
      ['an address can\'t be told', [due('GITHUB', null)]],
      ['it has none', [due('GITHUB', [])]],
      ['another connector of the account that names it leads elsewhere', [due('GITHUB'), { ...due('GITHUB', ['https://elsewhere.example']), due: false }]],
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

    it("never another partition's of the same name", async () => {
      const h = harness([due('GITHUB')], { GITHUB: { token: 'gh-key' } });
      await h.uploader.upload('cus_2');
      await h.uploader.upload('local');
      expect(h.calls).toEqual([]);
    });

    it('nor when an address was taken back, or the key changed, while the cloud was asked', async () => {
      const h = harness([due('GITHUB')], { GITHUB: { token: 'gh-key' } });
      const sealingKey = h.client.sealingKey;
      h.client.sealingKey = async () => {
        h.allowed.set('GITHUB', []);
        return sealingKey();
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
      changed.client.storeSealed = async (body) => {
        const reply = await store(body);
        changed.change();
        return reply;
      };
      await changed.uploader.upload(P);
      expect(changed.calls).toEqual(['sealing-key', 'store GITHUB', 'sealing-key']);
      expect(changed.stored).toEqual([]);
    });
  });
});
