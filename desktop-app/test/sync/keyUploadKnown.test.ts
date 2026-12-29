import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { type CloudKey, ConnectorKeys, NONE_STORED } from '../../src/connectors/keys';
import { type Sealed, SEALING_ALGORITHM, sealingAad } from '../../src/connectors/sealing';
import { message } from '../../src/facade/respond';
import { MemoryVault } from '../../src/runner/secrets';
import { type KeyedConnector, KeyUploader } from '../../src/sync/keyUpload';
import type { SealedCredentialBody } from '../../src/sync/syncClient';
import { copyKey } from '../helpers/connectorKeys';

/*
 * A connector key of this Mac's never takes the place of one in the cloud that this Mac didn't know of
 * when it was typed (UA-890): against a cloud that keeps the server's contract, with real keys.
 */
const P = 'cus_1';
const REF = 'GITHUB';
const API = 'https://api.example.com';
const ELSEWHERE = 'https://mcp.example.com';
const TOLD = { code: 'KEY_CHANGED_MEANWHILE', params: { name: REF } };
const PAIR = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PUBLIC_KEY = PAIR.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

/** The key in a sealed one, as the cloud opens it. */
function opened(sealed: Sealed): string {
  const aes = crypto.privateDecrypt({ key: PAIR.privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(sealed.wrappedKey, 'base64'));
  const data = Buffer.from(sealed.ciphertext, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', aes, Buffer.from(sealed.iv, 'base64'));
  decipher.setAAD(sealingAad(P, REF));
  decipher.setAuthTag(data.subarray(data.length - 16));
  return (JSON.parse(Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]).toString('utf8')) as { token: string }).token;
}

/** POST and GET of /tool-credentials as the server answers them, and the website beside this Mac. */
class Cloud {
  readonly stored = new Map<string, { token: string; sealed: string; savedAt: CloudKey }>();
  readonly posts: SealedCredentialBody[] = [];
  takesKnown = true;
  /** What happens before the next key is looked at, and before its answer arrives. */
  before: (() => Promise<void> | void) | null = null;
  after: (() => Promise<void> | void) | null = null;
  loses = false;
  refuses = false;
  /** The address no key goes to from this cloud; with one it takes the addresses of a key. */
  unreachable: string | null = null;
  private saves = 0;

  readonly client = {
    sealingKey: async () => ({ status: 200, body: { keyId: 'k', algorithm: SEALING_ALGORITHM, publicKey: PUBLIC_KEY, ...(this.takesKnown && { takesKnownSavedAt: true }), ...(this.unreachable && { takesAddresses: true }) } }),
    storeSealed: async (body: SealedCredentialBody) => {
      this.posts.push(body);
      const { before, after } = this;
      Object.assign(this, { before: null, after: null });
      await before?.();
      const reply = this.refuses ? { status: 400, body: { code: 'KEY_SEALED_INVALID' } } : this.store(body);
      await after?.();
      if (this.loses) {
        this.loses = false;
        throw new Error('the answer was lost');
      }
      return reply;
    },
  };

  private store({ toolType, sealed, knownSavedAt, addresses }: SealedCredentialBody) {
    const now = this.stored.get(toolType);
    if (this.unreachable && addresses?.includes(this.unreachable)) return { status: 400, body: { code: 'KEY_ADDRESS_INVALID', params: { address: this.unreachable } } };
    if (knownSavedAt !== undefined && !this.takesKnown) return { status: 400, body: { code: 'INVALID_REQUEST' } };
    const its = JSON.stringify(sealed);
    if (now?.sealed !== its) {
      if (now && knownSavedAt !== undefined && knownSavedAt !== now.savedAt) return { status: 409, body: { code: 'KEY_CHANGED_MEANWHILE', params: { name: toolType } } };
      this.stored.set(toolType, { token: opened(sealed), sealed: its, savedAt: this.now() });
    }
    return { status: 200, body: { toolCredentialStatus: { toolType, ...(this.takesKnown && { savedAt: this.stored.get(toolType)!.savedAt }) } } };
  }

  website(): void {
    this.stored.set(REF, { token: 'typed on the website', sealed: '', savedAt: this.now() });
  }

  get holds(): string | undefined {
    return this.stored.get(REF)?.token;
  }

  /** An instant as the server writes it, without its last zeros: later ones don't sort after earlier ones as text. */
  private now(): CloudKey {
    this.saves += 1;
    return `2026-12-28T09:15:0${Math.floor(this.saves / 2)}${this.saves % 2 ? '.5' : ''}Z`;
  }
}

function mac(cloud: Cloud) {
  const vault = new MemoryVault();
  const addresses = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'key-known-')), 'addresses.json');
  const its = { connectors: [{ credentialRef: REF, origins: [API], synced: true, inCloud: false }] as KeyedConnector[], list: null as Map<string, CloudKey> | null, page: true, account: P as string | null };
  const told: unknown[] = [];
  const launch = () => {
    const keys: ConnectorKeys = new ConnectorKeys({ vault, addresses, inCloud: (partition, ref) => uploader.known(partition, ref) });
    const uploader: KeyUploader = new KeyUploader({
      client: cloud.client, keys, account: () => its.account, tokenRejected: async () => undefined, log: () => undefined,
      connectors: (partition) => (partition === P ? its.connectors : []),
      cloudKeys: (partition) => (partition === P ? its.list : null),
      notice: (code, params) => its.page && told.push({ code, params }) > 0,
    });
    return { keys, uploader };
  };
  const t = {
    its, told, ...launch(),
    file: () => fs.readFileSync(addresses, 'utf8'),
    /** What an earlier version kept beside a key: where it goes. */
    asBefore: () => fs.writeFileSync(addresses, JSON.stringify({ version: 1, partitions: { [P]: { [REF]: [API] } } })),
    restart: () => void Object.assign(t, launch()),
    type: (token: string, partition = P) => t.keys.set(partition, REF, { token }, [API]),
    token: async () => (await t.keys.read(P, REF))?.credentials.token,
    /** A sync run ended: the snapshot's list, and what it says of the connectors. */
    synced: (inCloud = cloud.stored.has(REF)) => {
      its.list = new Map([...cloud.stored].map(([ref, { savedAt }]) => [ref, savedAt]));
      its.connectors = its.connectors.map((c) => ({ ...c, inCloud }));
      t.uploader.forget(P);
    },
    upload: () => t.uploader.upload(P),
  };
  return t;
}

const known = (cloud: Cloud) => cloud.posts.map((post) => post.knownSavedAt);

describe('a connector key typed here and one stored in the cloud since (UA-890)', () => {
  it.each([
    ['the cloud had none', false, false], ['the cloud had an older one', true, false], ['the app was restarted in between', true, true],
  ])("the website's stays, this Mac keeps its own, doesn't send it again and says so: %s", async (_case, had, restarted) => {
    const cloud = new Cloud();
    const t = mac(cloud);
    if (had) cloud.website();
    t.synced();
    const then = cloud.stored.get(REF)?.savedAt ?? NONE_STORED;
    await t.type('mine');
    cloud.website();
    const website = cloud.stored.get(REF);
    if (restarted) t.restart();
    // The run before the upload brings the website's word; what counts is what was known when the key was typed.
    t.synced();
    for (let i = 0; i < 3; i++) {
      await t.upload();
      t.synced();
    }
    t.restart();
    await t.upload();
    expect([known(cloud), t.told]).toEqual([[then], [TOLD]]);
    expect([cloud.stored.get(REF), await t.token(), t.uploader.cloudHasThis(P, REF)]).toEqual([website, 'mine', false]);
  });

  it.each([['at once', false], ['after the next sync', true]])('typed again, as the person is told to, it takes the place of the one in the cloud: %s', async (_case, synced) => {
    const cloud = new Cloud();
    const t = mac(cloud);
    t.synced();
    await t.type('mine');
    cloud.website();
    await t.upload();
    expect([cloud.holds, t.told]).toEqual(['typed on the website', [TOLD]]);
    if (synced) t.synced();
    await t.type('mine again');
    await t.upload();
    expect([cloud.holds, t.told, t.uploader.cloudHasThis(P, REF)]).toEqual(['mine again', [TOLD], true]);
  });

  it("typed again after a sync that knew of the website's key before the upload was refused, it replaces that one and none saved since", async () => {
    const cloud = new Cloud();
    const t = mac(cloud);
    t.synced();
    await t.type('mine');
    cloud.website();
    const website = cloud.stored.get(REF)!.savedAt;
    t.synced();
    await t.upload();
    t.synced();
    expect(t.uploader.known(P, REF)).toBe(website);
    await t.type('mine again');
    cloud.website();
    await t.upload();
    expect([cloud.holds, known(cloud)]).toEqual(['typed on the website', [NONE_STORED, website]]);
  });

  it('what an upload learnt counts only until a sync says more, also where the list then comes to say the same again', async () => {
    const cloud = new Cloud();
    const t = mac(cloud);
    t.synced();
    await t.type('mine');
    cloud.website();
    await t.upload();
    expect(t.uploader.known(P, REF)).toBeNull();
    t.synced();
    expect(t.uploader.known(P, REF)).toBe(cloud.stored.get(REF)!.savedAt);
    cloud.stored.clear();
    t.synced();
    await t.type('mine again');
    cloud.website();
    await t.upload();
    expect([cloud.holds, known(cloud)]).toEqual(['typed on the website', [NONE_STORED, NONE_STORED]]);
  });

  it('typed again and again it is never taken for a stranger to itself: before the next sync, while the one before is on its way, or once a sync knows', async () => {
    const cloud = new Cloud();
    const t = mac(cloud);
    t.synced();
    for (const between of ['nothing', 'sync', 'nothing']) {
      await t.type(`first, then ${between}`);
      let second: Promise<void> | null = null;
      cloud.before = async () => {
        await t.type('typed on its way');
        second = t.upload();
      };
      await t.upload();
      await second;
      expect(cloud.holds).toBe('typed on its way');
      await t.type('and once more');
      await t.upload();
      if (between === 'sync') t.synced();
      expect([cloud.holds, t.uploader.cloudHasThis(P, REF)]).toEqual(['and once more', true]);
    }
    expect([cloud.posts.length, t.told]).toEqual([9, []]);
    expect(known(cloud)).not.toContain(undefined);
  });

  it('one typed on the way that knows of the other key is the one that goes, without a word of the one before it', async () => {
    const cloud = new Cloud();
    const t = mac(cloud);
    t.synced();
    await t.type('mine');
    cloud.website();
    cloud.before = async () => {
      t.synced();
      await t.type('mine, knowing');
    };
    await t.upload();
    await t.upload();
    expect([cloud.holds, t.told, t.uploader.cloudHasThis(P, REF)]).toEqual(['mine, knowing', [], true]);

    // The same while the one before it was taken, and replaced on the website before this Mac heard that.
    await t.type('mine, once more');
    cloud.after = async () => {
      cloud.website();
      t.synced();
      await t.type('mine, knowing that too');
    };
    await t.upload();
    await t.upload();
    expect([cloud.holds, t.told, t.uploader.cloudHasThis(P, REF)]).toEqual(['mine, knowing that too', [], true]);
  });

  it('one that goes again is no other one: after an answer that was lost, and after an address was taken back on the way and a restart', async () => {
    const cloud = new Cloud();
    const t = mac(cloud);
    t.synced();
    await t.type('mine');
    cloud.loses = true;
    await expect(t.upload()).rejects.toThrow('the answer was lost');
    await t.upload();
    expect([cloud.posts.length, cloud.posts[0].sealed === cloud.posts[1].sealed, t.told, t.uploader.cloudHasThis(P, REF)]).toEqual([2, true, [], true]);

    cloud.website();
    t.synced();
    await t.type('mine, new');
    // The one it may replace is gone from the cloud by the time it is sent.
    cloud.stored.clear();
    t.synced();
    t.keys.allow(P, REF, ELSEWHERE);
    cloud.before = () => t.keys.takeBack(P, REF, ELSEWHERE);
    await t.upload();
    expect(t.keys.changedHere(P, REF)).toBe('typed');
    t.restart();
    t.synced();
    await t.upload();
    expect([cloud.posts.length, cloud.holds, t.told, t.uploader.cloudHasThis(P, REF)]).toEqual([4, 'mine, new', [], true]);
  });

  it('one that was sent when the app was killed goes again as it was, so the cloud knows it for its own; nothing of that is kept once it answered', async () => {
    const cloud = new Cloud();
    const t = mac(cloud);
    t.synced();
    await t.type('mine');
    cloud.loses = true;
    await expect(t.upload()).rejects.toThrow('the answer was lost');
    expect([t.file().includes(cloud.posts[0].sealed.ciphertext), t.file().includes('mine')]).toEqual([true, false]);
    t.restart();
    t.synced();
    await t.upload();
    expect([cloud.posts[1].sealed, known(cloud), t.told, t.uploader.cloudHasThis(P, REF)]).toEqual([cloud.posts[0].sealed, ['none', 'none'], [], true]);
    expect(t.file()).not.toContain(cloud.posts[0].sealed.ciphertext);

    // Another key since, or one the cloud can't store, is sealed anew.
    await t.type('mine, new');
    cloud.loses = true;
    await expect(t.upload()).rejects.toThrow('the answer was lost');
    await t.type('mine, newest');
    t.restart();
    cloud.refuses = true;
    await t.upload();
    t.restart();
    cloud.refuses = false;
    t.synced();
    await t.upload();
    expect(new Set(cloud.posts.map((post) => post.sealed.ciphertext)).size).toBe(4);
  });

  it('goes with its addresses and with the key it may replace, as the very same key at each try (UA-810)', async () => {
    const cloud = new Cloud();
    const t = mac(cloud);
    cloud.unreachable = ELSEWHERE;
    cloud.website();
    t.synced();
    const then = cloud.stored.get(REF)!.savedAt;
    t.its.connectors = [{ ...t.its.connectors[0], origins: [API, ELSEWHERE] }];
    await t.keys.set(P, REF, { token: 'mine' }, [API, ELSEWHERE]);
    cloud.loses = true;
    cloud.after = () => { cloud.loses = false; cloud.after = () => { cloud.loses = true; }; };
    await expect(t.upload()).rejects.toThrow('the answer was lost');
    t.restart();
    t.synced();
    await t.upload();
    expect(cloud.posts.map((post) => post.addresses)).toEqual([[API, ELSEWHERE], [API], [API, ELSEWHERE], [API]]);
    expect([new Set(cloud.posts.map((post) => post.sealed.ciphertext)).size, new Set(known(cloud))]).toEqual([1, new Set([then])]);
    expect([cloud.holds, t.told, t.uploader.cloudHasThis(P, REF)]).toEqual(['mine', [], true]);

    // One stored there since keeps its place, addresses or not.
    await t.keys.set(P, REF, { token: 'mine, new' }, [API]);
    t.its.connectors = [{ ...t.its.connectors[0], origins: [API] }];
    cloud.website();
    await t.upload();
    expect([cloud.holds, t.told]).toEqual(['typed on the website', [TOLD]]);
  });

  it('one an earlier version sent up, which kept no time of it, never takes the place of a newer one in the cloud', async () => {
    for (const synced of [true, false]) {
      const cloud = new Cloud();
      const t = mac(cloud);
      await t.type('mine');
      t.asBefore();
      expect([t.keys.changedHere(P, REF), t.keys.replaces(P, REF)]).toEqual([null, null]);
      cloud.website();
      if (synced) t.synced(false);
      await t.upload();
      expect([known(cloud), cloud.holds, t.told]).toEqual([['none'], 'typed on the website', [TOLD]]);
    }
  });

  it("the person is told after a restart too, also of a vendor's key, by its label; not of a key that is another one by then, or an account's that left", async () => {
    const cloud = new Cloud();
    const t = mac(cloud);
    const later = async () => {
      t.synced();
      await t.type('mine');
      cloud.website();
      t.its.page = false;
      await t.upload();
      t.keys.tellOf(P, 'OpenAI', true);
      t.uploader.tell();
      t.restart();
      t.its.page = true;
    };
    await later();
    t.uploader.tell();
    t.uploader.tell();
    expect(t.told.splice(0)).toEqual([TOLD, { ...TOLD, params: { name: 'OpenAI' } }]);

    await later();
    await t.type('mine, new');
    expect(t.keys.untold(P)).toEqual(['OpenAI']);
    await t.keys.removePartition(P);
    t.uploader.tell();
    expect(t.told).toEqual([]);
  });

  it("the page of another account isn't told of a key of the one before it, which is told once it is back", () => {
    const t = mac(new Cloud());
    t.keys.tellOf(P, 'OpenAI', true);
    for (const account of ['cus_2', null]) {
      t.its.account = account;
      t.uploader.tell();
    }
    expect(t.told).toEqual([]);
    t.its.account = P;
    t.uploader.tell();
    expect(t.told).toEqual([{ ...TOLD, params: { name: 'OpenAI' } }]);
  });

  it('one a server from before `knownSavedAt` refused, during a rollout, goes up with the next run; one that was refused for itself does not', async () => {
    const cloud = new Cloud();
    const t = mac(cloud);
    t.synced();
    await t.type('mine');
    cloud.before = () => { cloud.takesKnown = false; };
    await t.upload();
    expect([known(cloud), cloud.holds]).toEqual([['none'], undefined]);
    cloud.takesKnown = true;
    await t.upload();
    expect([known(cloud), cloud.holds]).toEqual([['none', 'none'], 'mine']);

    await t.type('another');
    cloud.refuses = true;
    await t.upload();
    cloud.refuses = false;
    await t.upload();
    expect(cloud.holds).toBe('mine');
  });

  it('while no page is open the person is told later, and nothing is sent for that', async () => {
    const cloud = new Cloud();
    const t = mac(cloud);
    t.synced();
    await t.type('mine');
    cloud.website();
    t.its.page = false;
    await t.upload();
    await t.upload();
    expect(t.told).toEqual([]);
    t.its.page = true;
    t.its.account = 'cus_2';
    await t.uploader.upload('cus_2');
    expect(t.told).toEqual([]);
    t.its.account = P;
    await t.upload();
    await t.upload();
    expect([t.told, cloud.posts.length]).toEqual([[TOLD], 1]);
    expect(await message(409, TOLD.code, TOLD.params).json()).toMatchObject({ error: expect.stringContaining('Another key for GITHUB was saved in the cloud') });
  });

  it('a key that was not typed for the cloud goes only where the cloud has none', async () => {
    for (const how of ['moved', 'old'] as const) {
      const cloud = new Cloud();
      const t = mac(cloud);
      if (how === 'old') await t.keys.adopt(P, REF, '{"token":"mine"}', [API], () => true);
      else {
        await t.type('mine', 'local');
        await copyKey(t.keys, 'local', P, REF, 'moved');
      }
      // The list says that the cloud has one, which no connector of the account goes to.
      cloud.website();
      t.synced(false);
      await t.upload();
      expect([how, cloud.posts.length]).toEqual([how, 0]);
      cloud.stored.clear();
      t.synced();
      cloud.before = () => cloud.website();
      await t.upload();
      expect([known(cloud), cloud.holds, t.told]).toEqual([[NONE_STORED], 'typed on the website', [TOLD]]);
    }
  });

  it("the cloud's own copy goes again for a connector at another address, but not over one that was stored since", async () => {
    const cloud = new Cloud();
    const t = mac(cloud);
    t.synced();
    await t.type('mine');
    await t.upload();
    const own = cloud.stored.get(REF)!.savedAt;
    t.synced(false);
    await t.upload();
    expect([known(cloud), cloud.stored.get(REF)!.savedAt, t.told]).toEqual([[NONE_STORED, own], own, []]);
    cloud.website();
    t.synced(false);
    await t.upload();
    t.synced(false);
    await t.upload();
    expect([known(cloud), cloud.holds, t.told]).toEqual([[NONE_STORED, own, own], 'typed on the website', [TOLD]]);
  });

  it("where this Mac doesn't know, or the cloud doesn't compare, a typed key goes up as before", async () => {
    const cloud = new Cloud();
    const t = mac(cloud);
    cloud.website();
    await t.type('mine');
    await t.upload();
    expect([known(cloud), cloud.holds]).toEqual([[undefined], 'mine']);

    const earlier = new Cloud();
    earlier.takesKnown = false;
    const u = mac(earlier);
    u.synced();
    await u.type('mine');
    earlier.website();
    await u.upload();
    await u.type('mine again');
    await u.upload();
    expect([known(earlier), earlier.holds, u.told]).toEqual([[undefined, undefined], 'mine again', []]);
  });

  it('nothing of it is left with a key that is removed, or of an account that leaves', async () => {
    const cloud = new Cloud();
    const t = mac(cloud);
    cloud.website();
    t.synced();
    await t.type('mine');
    expect(t.keys.replaces(P, REF)).toBe(cloud.stored.get(REF)!.savedAt);
    await t.keys.delete(P, REF);
    await t.keys.adopt(P, REF, '{"token":"old version"}', [API], () => true);
    expect(t.keys.replaces(P, REF)).toBeNull();
    await t.type('mine');
    await t.keys.removePartition(P);
    await t.keys.adopt(P, REF, '{"token":"old version"}', [API], () => true);
    expect(t.keys.replaces(P, REF)).toBeNull();
  });
});
