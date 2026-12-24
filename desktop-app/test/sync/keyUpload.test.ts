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

function harness(connectors: KeyedConnector[], vault: Record<string, Record<string, string>>) {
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
  const uploader = new KeyUploader({
    client,
    keys: { get: async (ref) => vault[ref] ?? null, has: (ref) => ref in vault },
    connectors: async () => connectors,
    uploaded: (_partition, ref) => void uploaded.push(ref),
    tokenRejected,
    log,
  });
  return { uploader, stored, calls, log, tokenRejected, uploaded, replies, rotate: (id: string) => { keyId = id; } };
}

describe('the connector keys sealed to the cloud (I-9 rule 9)', () => {
  it("uploads this Mac's keys of the connectors the cloud holds without one, sealed and bound to the account, once; never a built-in tool's or one the cloud has", async () => {
    const h = harness([
      { credentialRef: 'GITHUB', inCloud: false }, { credentialRef: 'GITHUB', inCloud: false }, { credentialRef: 'LINEAR', inCloud: true },
      { credentialRef: 'WEB_SEARCH', inCloud: false }, { credentialRef: 'NOT_HERE', inCloud: false }, { credentialRef: '', inCloud: false },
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
    const h = harness([{ credentialRef: 'GITHUB', inCloud: false }, { credentialRef: 'GHE', inCloud: false }], { GITHUB: { token: 'a' }, GHE: { token: 'b' } });
    h.replies.sealing = [{ status: 200, body: { keyId: 'kms-key-0', algorithm: SEALING_ALGORITHM, publicKey: PUBLIC_KEY } }];
    await h.uploader.upload(P);
    expect(h.stored.map((s) => [s.toolType, s.sealed.keyId])).toEqual([['GITHUB', 'kms-key-1'], ['GHE', 'kms-key-1']]);
    expect(h.calls).toEqual(['sealing-key', 'store GITHUB', 'sealing-key', 'store GITHUB', 'store GHE']);

    const later = harness([{ credentialRef: 'GHE', inCloud: false }], { GHE: { token: 'b' } });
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
    const h = harness([{ credentialRef: 'BAD', inCloud: false }, { credentialRef: 'GOOD', inCloud: false }], { BAD: { token: 'x' }, GOOD: { token: 'y' } });
    h.replies.store = [{ status: 400, body: { code: 'KEY_SEALED_INVALID' } }];
    await h.uploader.upload(P);
    expect(h.stored.map((s) => s.toolType)).toEqual(['GOOD']);
    await h.uploader.upload(P);
    expect(h.calls.filter((c) => c === 'store BAD')).toHaveLength(1);

    const refused = harness([{ credentialRef: 'GOOD', inCloud: false }], { GOOD: { token: 'y' } });
    refused.replies.store = [{ status: 401, body: null }];
    await expect(refused.uploader.upload(P)).rejects.toBeInstanceOf(SyncError);
    expect(refused.tokenRejected).toHaveBeenCalledTimes(1);
  });
});
