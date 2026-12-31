import { generateKeyPairSync } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ConnectorKeys, keyUser } from '../../src/connectors/keys';
import { OldConnectorKeys, oldKeyNames, OldKeysList, UnusedKeys } from '../../src/connectors/oldKeys';
import { deviceAad, wrapForDevice, wrappedKeysPort, type WrappedKeysPort } from '../../src/engine/deviceKeys';
import type { EnginePartitions } from '../../src/engine/partitions';
import { EngineSync } from '../../src/engine/sync';
import type { HostIdentity } from '../../src/facade/types';
import { accountSignedOut, attachableAddresses } from '../../src/main/forgetting';
import { AskedSignOut, keysLeaving } from '../../src/main/signOut';
import { ConnectorAddressApprovals, ConnectorAddressGate } from '../../src/runner/mcp-bridge/addressApproval';
import { JsonFile } from '../../src/runner/jsonFile';
import { MemoryVault, vendorKeys, vendorKeysOf } from '../../src/runner/secrets';
import type { BuildStore, StoredConnector } from '../../src/store/buildStore';
import { attachableConnectorKeys, attachableVendorKeys } from '../../src/sync/attachKeys';
import { KeyUploader } from '../../src/sync/keyUpload';
import { SyncError, UnsureError } from '../../src/sync/syncError';
import { VendorKeyUploader } from '../../src/sync/vendorKeyUpload';

/*
 * One Mac and its cloud, as people use them: This Mac's connectors and keys, account A that syncs it
 * and account B that signs in later. `launch` is the app starting: what a launch leaves is on the
 * disk, in the vault, in the sidecar and in the Build store. A key's value says who typed it.
 */
const [A, B, L] = ['cus_a', 'cus_b', 'local'] as const;
const LOCAL: HostIdentity = { mode: 'local', user: { id: L, name: 'This Mac' } };
const signedIn = (id: string): HostIdentity => ({ mode: 'signedIn', user: { id, name: id } });
const origin = (ref: string) => `https://${ref.toLowerCase()}.local`;
const connector = (ref: string): StoredConnector => ({ id: ref.toLowerCase(), kind: 'mcp', label: ref, ref: `${origin(ref)}/mcp`, credentialRef: ref, operations: [] }) as unknown as StoredConnector;
const publicKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64');

const device = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const DEVICE_KEY = device.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
const DEVICE_PUBLIC = device.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const OPENAI = { namespace: 'llm', vendor: 'openai' } as const;
const at = (tick: number) => new Date(Date.UTC(2026, 11, 24, 12, tick)).toISOString();

/** The sidecar's row of a partition's OpenAI key: which key its settings are for, when that was set, whether on this Mac, and what the cloud had then. */
interface VendorRow { of: string; set: number; here: boolean; cloud?: number }

class Stopped extends Error {}

interface App {
  keys: ConnectorKeys;
  approvals: ConnectorAddressApprovals;
  client: EngineSync;
  uploader: KeyUploader;
  vendorUp: VendorKeyUploader;
  vendorDown: WrappedKeysPort;
  unused: UnusedKeys;
  signOut: AskedSignOut;
}

/** The Mac whose app writes its files now. */
let running: Mac | null = null;
const nowRuns = (mac: Mac): void => { running = mac; };
const { write, remove } = JsonFile.prototype;
JsonFile.prototype.write = function written(this: JsonFile<unknown>, value: unknown) { running!.write(() => write.call(this, value)); };
JsonFile.prototype.remove = function removed(this: JsonFile<unknown>) { running!.write(() => remove.call(this)); };

class Mac {
  private readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-stops-'));
  readonly vault = new MemoryVault();
  /** The sidecar's connectors by partition, and whose the Build store's rows are. */
  readonly rows = new Map<string, string[]>([[L, []], [A, []], [B, []]]);
  storeRows: string = L;
  /** The keys each account's cloud took, by name. */
  readonly cloud = new Map<string, Map<string, string>>([[A, new Map()], [B, new Map()]]);
  /** The OpenAI key's rows in the sidecar, and each account's key in the cloud. */
  readonly vendorRows = new Map<string, VendorRow>();
  readonly vendorCloud = new Map<string, { value: string; set: number }>();
  /** What went up as a key with another one's settings. */
  readonly mixed: string[] = [];
  private asked = 0;
  private tick = 0;
  /** How often a sign-out said that it waits. */
  waited = 0;
  /** What happens while the sidecar moves the rows, before it does; and after. */
  during: { before?(): Promise<unknown> | void; after?(): Promise<unknown> | void } = {};
  /** What the sidecar answers instead of moving the rows, once; `did` when it moved them all the same. */
  answer: { error: Error; did: boolean } | null = null;
  /** The sidecar can't write a vendor key's row now. */
  refuseRow = false;
  identity: HostIdentity = LOCAL;
  /** The names a sign-out said it deletes. */
  named: string[] = [];
  app!: App;
  /** Writes left before the app stops; null for one that doesn't. */
  private left: number | null = null;
  /** What was written until then, or since. */
  writes = 0;

  /** A write of the launch that runs: none gets through once it stopped. */
  write<T>(does: () => T): T {
    if (this.left === 0) throw new Stopped('stopped');
    if (this.left !== null) this.left -= 1;
    this.writes += 1;
    return does();
  }

  stopAfter(writes: number): void {
    this.left = writes;
    this.writes = 0;
  }

  get stopped(): boolean {
    return this.left === 0;
  }

  launch(known: string[] = [L, A, B]): void {
    nowRuns(this);
    const { vault, rows } = this;
    this.left = null;
    const file = (name: string) => path.join(this.dir, name);
    const written = Object.assign(Object.create(vault) as MemoryVault, {
      set: async (...args: Parameters<MemoryVault['set']>) => this.write(() => vault.set(...args)),
      delete: async (...args: Parameters<MemoryVault['delete']>) => this.write(() => vault.delete(...args)),
    });
    const list = new OldKeysList(file('old.json'), oldKeyNames(vault), known);
    const keys = new ConnectorKeys({ vault: written, addresses: file('addresses.json'), old: list });
    const approvals = new ConnectorAddressApprovals(file('approvals.json'));
    const gate = new ConnectorAddressGate({ approvals, keys, ask: async () => 'deny', goesUp: () => false, log: () => undefined });
    const old = new OldConnectorKeys({ vault: written, keys, list, local: L, allowed: () => [], log: () => undefined });
    const connectors = (partition: string) => (rows.get(partition) ?? []).map(connector);
    const now = async (partition: string) => {
      await old.take(partition, connectors(partition));
      return connectors(partition);
    };
    const account = () => (this.identity.mode === 'signedIn' ? this.identity.user.id : null);
    const uploader: KeyUploader = new KeyUploader({
      client: {
        sealingKey: async () => ({ status: 200, body: { keyId: 'k', algorithm: 'RSAES_OAEP_SHA_256', publicKey } }),
        storeSealed: async ({ toolType }: { toolType: string }) => {
          this.cloud.get(account()!)!.set(toolType, vault.values.get(`connector-key:${account()}/${toolType}`)!);
          return { status: 200, body: {} };
        },
      } as never,
      keys, account, load: async (partition) => void (await now(partition)),
      connectors: (partition) => connectors(partition).map((c) => ({ ...keyUser(c), synced: true, inCloud: this.cloud.get(partition)?.has(c.credentialRef) ?? false })),
      held: (partition, ref) => client.attach!.holds(partition, { connectorKey: ref }),
      tokenRejected: async () => undefined, log: () => undefined,
    });
    const vendorUp = new VendorKeyUploader({
      client: {
        sealingKey: async () => ({ status: 200, body: { keyId: 'k', algorithm: 'RSAES_OAEP_SHA_256', publicKey } }),
        post: async () => {
          const value = vault.values.get(`llm:${account()}/openai`)!;
          const { of } = this.vendorRows.get(account()!)!;
          if (of !== value) this.mixed.push(`${value} as ${of}`);
          this.vendorCloud.set(account()!, { value, set: this.next() });
          return { status: 200, body: {} };
        },
      } as never,
      keys: vendorKeys(vault), addressOf: async () => null, held: (partition, vendorKey) => client.attach!.holds(partition, { vendorKey }), tokenRejected: async () => undefined, log: () => undefined,
    });
    const vendorDown = wrappedKeysPort({ vault, deviceId: 'r', privateKey: async () => DEVICE_KEY, syncing: () => client.attach!.syncing, inUse: (partition) => account() === partition, notice: () => undefined, log: () => undefined });
    const vendorKind = attachableVendorKeys(written, {
      inCloud: async (partition) => ({ keys: this.vendorInCloud(partition), answered: true }),
      quiet: async () => undefined,
      setHere: async (partition) => this.write(() => {
        if (this.refuseRow) throw new SyncError('ENGINE_STARTING');
        const [its, theirs] = [this.vendorRows.get(L), this.vendorRows.get(partition)];
        this.vendorRows.set(partition, { ...theirs, of: its?.of ?? 'nothing', set: this.next(), here: true });
      }),
    });
    const kind = attachableConnectorKeys(keys, now, (partition, ref) => uploader.cloudHasOne(partition, ref));
    const client: EngineSync = new EngineSync({
      request: async () => ({ status: 200, headers: {}, body: Buffer.from('null') }), identity: () => this.identity, runnerId: 'r', deviceName: 'Mac', log: () => undefined,
      partitions: {
        counts: async (partition: string) => ({ conversations: 0, projects: 0, agents: 0, jobs: 0, instructions: 0, parts: 0, connectors: rows.get(partition)!.length, onlyHere: null }),
        attach: async (from: string, to: string) => {
          const { answer } = this;
          this.answer = null;
          await this.during.before?.();
          const moved = rows.get(from)!;
          if (!answer || answer.did) {
            this.write(() => rows.set(to, [...rows.get(to)!, ...moved]).set(from, []));
          }
          // It did it, and the app stopped before it heard.
          this.write(() => undefined);
          await this.during.after?.();
          if (answer) throw answer.error;
          return { rows: moved.length };
        },
      } as unknown as EnginePartitions,
      store: { upsertAccount: () => undefined, accounts: () => [], attachPartition: (_from: string, to: string) => this.write(() => { this.storeRows = to; return { rows: 0 }; }) } as unknown as BuildStore,
      attachable: { keys: [kind, vendorKind], addresses: attachableAddresses(approvals, gate, now, { connector: (partition, id) => connectors(partition).find((c) => c.id === id) ?? null }) },
      attachEnded: (partition) => { if (!this.stopped) void uploader.upload(partition); },
      vendorKeysHere: () => vendorKeysOf(vault, L).length,
    });
    const unused = new UnusedKeys({ old, keys, local: L, inUse: () => kind.inUse(L) });
    const signOut = new AskedSignOut({
      identity: () => this.identity,
      apart: (step) => client.attach!.apart(step),
      waits: () => { if (client.attach!.syncing) this.waited += 1; },
      keysLeaving: (partition) => keysLeaving({
        keys: { vault, connectorKeys: keys }, oldKeys: list, vendorKeysInCloud: async (its) => ({ keys: this.vendorInCloud(its), answered: true }),
        connectorKeysInCloud: async (its) => { await now(its); return (ref) => uploader.cloudHasThis(its, ref); },
      }, partition),
      confirm: async ({ details }) => { this.named.push(...details ?? []); return true; },
      signOut: async () => {
        const gone = account()!;
        this.identity = LOCAL;
        const removed = await accountSignedOut(gone, { vault, connectorKeys: keys }, client.attach);
        await client.identityChanged();
        return removed;
      },
      log: () => undefined,
    });
    this.app = { keys, approvals, client, uploader, vendorUp, vendorDown, unused, signOut };
  }

  private next(): number {
    this.tick += 1;
    return this.tick;
  }

  /** hosts/mac/sync/keys.py in_cloud. */
  vendorInCloud(partition: string): (typeof OPENAI)[] {
    const row = this.vendorRows.get(partition);
    return row?.cloud !== undefined && row.set <= row.cloud ? [OPENAI] : [];
  }

  /** The person saves an OpenAI key on this Mac, as whoever the app is. */
  typeOpenAi(partition: string, value: string): void {
    this.vendorRows.set(partition, { ...this.vendorRows.get(partition), of: value, set: this.next(), here: true });
    this.vault.values.set(`llm:${partition}/openai`, value);
  }

  /** The person saves the account's OpenAI key on the website. */
  openAiOnWebsite(account: string, value: string): void {
    this.vendorCloud.set(account, { value, set: this.next() });
  }

  /** One ask of the sidecar's for the account's keys, as hosts/mac/sync/keys.py: what changed in the cloud comes down, then what was set here goes up. */
  async vendorRun(account: string): Promise<void> {
    const cloud = this.vendorCloud.get(account);
    const row = () => this.vendorRows.get(account);
    const now = this.next();
    if (cloud && cloud.set > this.asked) {
      const blob = wrapForDevice(cloud.value, DEVICE_PUBLIC, account, 'r', 'llm', 'OPENAI');
      expect(blob.aad).toBe(deviceAad(account, 'r', 'llm', 'OPENAI'));
      const its = row();
      const outcome = await this.app.vendorDown.apply(account, [{
        kind: 'llm', vendor: 'OPENAI', namespace: 'llm', name: 'openai', blob, updatedAt: at(cloud.set), setOn: 'website', localUpdatedAt: its ? at(its.set) : null, setHere: its?.here,
      }]).catch(() => null);
      if (!outcome) return;
      this.vendorRows.set(account, outcome.accepted.length ? { of: cloud.value, set: cloud.set, here: false, cloud: cloud.set } : { ...row()!, cloud: cloud.set });
    }
    this.asked = now;
    const its = row();
    if (!its?.here || (its.cloud !== undefined && its.set <= its.cloud) || !this.vault.values.has(`llm:${account}/openai`)) return;
    const { uploaded } = await this.app.vendorUp.upload(account, [{ kind: 'llm', vendor: 'OPENAI', aiVendor: 'OPENAI', namespace: 'llm', name: 'openai' }]);
    if (uploaded.length) this.vendorRows.set(account, { ...row()!, cloud: this.vendorCloud.get(account)!.set });
  }

  /** The person adds a connector with its key, as whoever the app is. */
  async add(partition: string, ref: string, token: string): Promise<void> {
    this.rows.get(partition)!.push(ref);
    await this.type(partition, ref, token);
    this.app.approvals.approve(partition, ref.toLowerCase(), { origin: origin(ref), credentialRef: ref }, false);
  }

  type(partition: string, ref: string, token: string): Promise<void> {
    return this.app.keys.set(partition, ref, { token }, [origin(ref)]);
  }

  /** Signs in: the names the "Sync this Mac?" question shows. */
  async signIn(account: string): Promise<string[]> {
    this.identity = signedIn(account);
    await this.app.client.identityChanged();
    return this.offered();
  }

  offered(): string[] {
    return (this.app.client.status().offer?.keys ?? []).map((key) => `${key.name}${key.replaces ? ' (replaces)' : ''}`);
  }

  /** Presses Sync, with every replacement confirmed. */
  async sync(): Promise<void> {
    await this.app.client.attachLocalData();
    await this.app.uploader.upload((this.identity as { user: { id: string } }).user.id);
  }

  /** What is kept on this Mac, by place; a connector's key as its token. */
  kept(): Record<string, string> {
    return Object.fromEntries([...this.vault.values].map(([place, value]): [string, string] => [place.replace('connector-key:', ''), value.startsWith('{') ? (JSON.parse(value) as { token: string }).token : value]).sort());
  }

  /** Where the value is, among this Mac's places. */
  places(value: string): string[] {
    return Object.entries(this.kept()).filter(([, its]) => its === value).map(([place]) => place);
  }

  sentTo(account: string): string[] {
    return [...this.cloud.get(account)!.values()].map((value) => (JSON.parse(value) as { token: string }).token).sort();
  }

  cleanup(): void {
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

/** This Mac before A presses Sync: two new keys, one that replaces A's, and one under both. */
async function before(): Promise<Mac> {
  const mac = new Mac();
  mac.launch();
  await mac.add(A, 'WIKI', 'a wiki');
  await mac.add(L, 'GITHUB', 'mac github');
  await mac.add(L, 'NAS', 'mac nas');
  await mac.add(L, 'WIKI', 'mac wiki');
  mac.typeOpenAi(L, 'mac openai');
  expect(await mac.signIn(A)).toEqual(['GITHUB', 'NAS', 'WIKI (replaces)', 'OpenAI']);
  return mac;
}
const MAC_KEYS = ['mac github', 'mac nas', 'mac wiki', 'mac openai'];
const SYNCED = { [`${A}/GITHUB`]: 'mac github', [`${A}/NAS`]: 'mac nas', [`${A}/WIKI`]: 'mac wiki', [`llm:${A}/openai`]: 'mac openai' };

describe('"Sync this Mac" (UA-663, UA-666)', () => {
  let mac: Mac;
  beforeEach(async () => { mac = await before(); });
  afterEach(() => mac.cleanup());

  it('copies the keys, moves the rows, and deletes the copies of This Mac; what was allowed goes along', async () => {
    await mac.sync();
    expect(mac.kept()).toEqual(SYNCED);
    expect([mac.rows.get(L), mac.rows.get(A), mac.storeRows]).toEqual([[], ['WIKI', 'GITHUB', 'NAS', 'WIKI'], A]);
    expect(mac.app.keys.addressesOf(A, 'GITHUB')).toEqual([origin('GITHUB')]);
    expect([mac.app.approvals.list(L), mac.app.approvals.list(A).map((each) => each.connectorId).sort()]).toEqual([[], ['github', 'nas', 'wiki']]);
    expect(mac.sentTo(A)).toEqual(['mac github', 'mac nas', 'mac wiki']);
    expect([mac.app.client.status().offer, await mac.app.unused.list()]).toEqual([null, []]);
  });

  /** Runs `then` after a Sync that stopped after each number of writes, in the launch after it: A signed in, the rows A's or still This Mac's. */
  const atEveryStop = async (then: (its: Mac, movedRows: boolean) => Promise<void>) => {
    const seen = new Set<boolean>();
    for (let writes = 0; ; writes += 1) {
      const its = await before();
      try {
        its.stopAfter(writes);
        const ended = await its.app.client.attachLocalData().then(() => true, () => false);
        if (ended) {
          expect(writes).toBeGreaterThan(8);
          expect([...seen].sort()).toEqual([false, true]);
          return;
        }
        const moved = its.rows.get(L)!.length === 0;
        seen.add(moved);
        its.launch();
        await its.app.client.engineReady();
        expect(its.sentTo(A)).toEqual([]);
        try {
          await then(its, moved);
        } catch (error) {
          (error as Error).message = `stopped after ${writes} writes: ${(error as Error).message}`;
          throw error;
        }
      } finally {
        its.cleanup();
      }
    }
  };

  /** Every value the person typed on this Mac is on it still, or in the cloud of the account it became, or a sign-out named it. */
  const noneLost = (its: Mac, values = MAC_KEYS) => {
    for (const value of values) {
      const named = its.named.some((name) => value.toLowerCase().endsWith(name.toLowerCase()));
      expect([value, its.places(value).length > 0 || its.sentTo(A).includes(value) || named]).toEqual([value, true]);
    }
  };

  it("stopped at any step, This Mac is as it was or the rows are the account's with their keys; the same account syncs again and it ends the same", async () => {
    await atEveryStop(async (its, moved) => {
      const left = its.kept();
      // Until the rows moved nothing under This Mac changed; afterwards only A's own key may still be the one it was.
      if (!moved) for (const value of MAC_KEYS) expect(its.places(value).some((place) => place.includes(`${L}/`))).toBe(true);
      else expect([left[`${A}/GITHUB`], left[`${A}/NAS`]]).toEqual(['mac github', 'mac nas']);
      expect(['a wiki', 'mac wiki']).toContain(left[`${A}/WIKI`]);
      noneLost(its);
      await its.app.client.offerAttach();
      if (moved) {
        // Of This Mac's a vendor's key may be left to sync, which the button on the Account page is for.
        const vendorLeft = `llm:${L}/openai` in left;
        expect([its.app.client.status().local.vendorKeys, its.offered().map((name) => name.split(' ')[0])]).toEqual([vendorLeft ? 1 : 0, vendorLeft ? ['OpenAI'] : []]);
        if (vendorLeft) await its.sync();
        expect([its.kept()[`llm:${A}/openai`], its.app.client.status().local.vendorKeys, its.app.client.status().offer]).toEqual(['mac openai', 0, null]);
        // A copy of a connector's that stayed is listed for the person, and removing it touches none of A's.
        const listed = await its.app.unused.list();
        expect(listed.sort()).toEqual(its.app.keys.own(L).sort());
        const accounts = Object.entries(its.kept()).filter(([place]) => place.includes(A));
        for (const ref of listed) expect(await its.app.unused.remove(ref)).toBe(true);
        expect(its.app.keys.own(L)).toEqual([]);
        expect(Object.entries(its.kept()).filter(([place]) => place.includes(A))).toEqual(accounts);
        return;
      }
      expect((await its.app.unused.list())).toEqual([]);
      await its.sync();
      expect(its.kept()).toEqual(SYNCED);
    });
  });

  /** B signs in twice after A left, each time with a connector typed as This Mac, and syncs both times. */
  const syncsAs = async (its: Mac, times: number, moved: boolean) => {
    await its.app.signOut.run();
    expect(Object.keys(its.kept()).filter((place) => place.includes(A))).toEqual([]);
    noneLost(its);
    // B has connectors by those names of its own, without a key: a stray one would be used, and go up.
    its.rows.get(B)!.push('GITHUB', 'NAS');
    const vendorLeft = its.places('mac openai').length > 0;
    for (const ref of ['JIRA', 'LINEAR'].slice(0, times)) {
      await its.add(L, ref, `mac ${ref.toLowerCase()} later`);
      const offered = await its.signIn(B);
      if (moved) expect(offered.filter((name) => name !== 'OpenAI')).toEqual([ref]);
      if (ref === 'LINEAR') expect(offered).toEqual([ref]);
      else expect(offered.includes('OpenAI')).toBe(vendorLeft);
      await its.sync();
      const names = Object.keys(its.kept()).filter((place) => place.startsWith(`${B}/`)).map((place) => place.slice(B.length + 1));
      if (moved) {
        for (const value of ['mac github', 'mac nas', 'mac wiki', 'a wiki']) expect([value, its.places(value).filter((place) => place.includes(B))]).toEqual([value, []]);
        expect(its.sentTo(B).filter((value) => !value.endsWith('later'))).toEqual([]);
        expect(names.sort()).toEqual(['JIRA', 'LINEAR'].slice(0, ref === 'JIRA' ? 1 : 2));
      }
      expect(its.kept()[`${B}/${ref}`]).toBe(`mac ${ref.toLowerCase()} later`);
      expect([its.app.approvals.list(B).map((each) => each.connectorId).filter((id) => moved && !['jira', 'linear'].includes(id)), its.app.approvals.list(L).filter((each) => !moved || !['github', 'nas', 'wiki'].includes(each.connectorId))]).toEqual([[], []]);
      its.identity = LOCAL;
      await its.app.client.identityChanged();
    }
  };

  it("another account that syncs afterwards, once or twice, gets no key of the first one's connectors, on this Mac or in its cloud", async () => {
    await atEveryStop((its, moved) => syncsAs(its, 1, moved));
    await atEveryStop((its, moved) => syncsAs(its, 2, moved));
  });

  it('a sign-out afterwards names every key it deletes for good, and leaves no key of the account', async () => {
    await atEveryStop(async (its) => {
      const under = Object.keys(its.kept()).filter((place) => place.includes(A)).length;
      expect(await its.app.signOut.run()).toEqual({ keysRemoved: under });
      expect(Object.keys(its.kept()).filter((place) => place.includes(A))).toEqual([]);
      noneLost(its);
      expect(its.sentTo(A)).toEqual([]);
    });
  });

  it('a key typed or changed afterwards stays what the person typed, for whom they typed it', async () => {
    await atEveryStop(async (its, moved) => {
      await its.type(A, 'GITHUB', 'a github later');
      await its.app.client.offerAttach();
      if (moved) expect(its.offered().filter((name) => !name.startsWith('OpenAI'))).toEqual([]);
      else {
        // This Mac's connector takes its key along, in the place of the one they typed: the question says so.
        expect(its.offered()).toContain('GITHUB (replaces)');
        await its.sync();
        expect(its.kept()).toEqual(SYNCED);
      }
      await its.app.uploader.upload(A);
      expect(its.sentTo(A)).toContain(moved ? 'a github later' : 'mac github');
      if (!moved) return;
      // The copy that stayed under This Mac goes in the place of nothing, and a new one typed there is a new one.
      await its.app.signOut.run();
      await its.add(L, 'GITHUB', 'mac github later');
      expect(await its.signIn(B)).toContain('GITHUB');
      await its.sync();
      expect([its.kept()[`${B}/GITHUB`], its.places('mac github')]).toEqual(['mac github later', []]);
    });
  });

  describe('without a stop', () => {
    const answers = (error: Error, did = false) => { mac.answer = { error, did }; };

    it("refused, This Mac and the account are as they were, the question stays, and pressing again ends it", async () => {
      const [was, allowed] = [mac.kept(), mac.app.approvals.list(A)];
      answers(new SyncError('PARTITION_BUSY'));
      await expect(mac.sync()).rejects.toMatchObject({ code: 'PARTITION_BUSY' });
      expect([mac.kept(), mac.app.approvals.list(A), mac.sentTo(A)]).toEqual([was, allowed, []]);
      expect(mac.offered()).toHaveLength(4);
      await mac.sync();
      expect(mac.kept()).toEqual(SYNCED);
    });

    it.each([['moved the rows', true], ["didn't move them", false]])('no answer, and the sidecar %s: no copy goes up before the rows are the account\'s, and pressing again ends it', async (_what, did) => {
      // The account has a connector by the name of one of This Mac's, without a key: only the copy could go up for it.
      mac.rows.get(A)!.push('NAS');
      const copiesSent = () => mac.sentTo(A).filter((value) => value !== 'a wiki');
      answers(new UnsureError('ENGINE_STARTING'), did);
      await expect(mac.app.client.attachLocalData()).rejects.toMatchObject({ code: 'ATTACH_UNFINISHED' });
      await mac.app.uploader.upload(A);
      expect(copiesSent()).toEqual(did ? ['mac github', 'mac nas'] : []);
      // A refusal now says nothing of what the one before did: the copies stay, and so does what holds them back.
      answers(new SyncError('PARTITION_BUSY'));
      await expect(mac.app.client.attachLocalData()).rejects.toMatchObject({ code: 'PARTITION_BUSY' });
      await mac.app.uploader.upload(A);
      expect([mac.kept()[`${A}/NAS`], copiesSent().includes('mac nas')]).toEqual(['mac nas', did]);
      await mac.sync();
      expect(mac.kept()).toEqual(SYNCED);
      expect(mac.sentTo(A)).toEqual(['mac github', 'mac nas', 'mac wiki']);
    });

    it("no answer, and a refusal never sent: This Mac's second account doesn't get what the first one's Sync left", async () => {
      answers(new UnsureError('ENGINE_STARTING'), true);
      await expect(mac.sync()).rejects.toMatchObject({ code: 'ATTACH_UNFINISHED' });
      await syncsAs(mac, 2, true);
    });

    it('a key that cannot be read refuses it before anything changes, by its name', async () => {
      const get = mac.vault.get.bind(mac.vault);
      const was = mac.kept();
      mac.vault.get = async (namespace, key) => (key === `${L}/NAS` ? null : get(namespace, key));
      await expect(mac.sync()).rejects.toMatchObject({ code: 'ATTACH_KEYS_UNREADABLE', message: '{"keys":"NAS"} ATTACH_KEYS_UNREADABLE' });
      mac.vault.get = get;
      expect([mac.kept(), mac.rows.get(L)]).toEqual([was, ['GITHUB', 'NAS', 'WIKI']]);
      await mac.sync();
      expect(mac.kept()).toEqual(SYNCED);
    });

    it("a key the account got since the question isn't replaced: it is asked about again, with that said", async () => {
      await mac.type(A, 'GITHUB', 'a github later');
      await expect(mac.sync()).rejects.toMatchObject({ code: 'ATTACH_KEYS_CHANGED', message: '{"keys":"GITHUB"} ATTACH_KEYS_CHANGED' });
      expect([mac.kept()[`${A}/GITHUB`], mac.rows.get(A)]).toEqual(['a github later', ['WIKI']]);
      expect(mac.offered()).toEqual(['GITHUB (replaces)', 'NAS', 'WIKI (replaces)', 'OpenAI']);
      await mac.sync();
      expect(mac.kept()).toEqual(SYNCED);
    });

    it.each([['said so', true, 'mac github'], ["couldn't tell", false, 'cloud github']])("a key goes up in the place of the cloud's where the question %s, and only after the rows moved", async (_what, said, sent) => {
      mac.rows.get(A)!.push('GITHUB');
      mac.cloud.get(A)!.set('GITHUB', '{"token":"cloud github"}');
      if (said) await mac.app.client.offerAttach();
      expect(mac.offered()[0]).toBe(said ? 'GITHUB (replaces)' : 'GITHUB');
      let meanwhile: string[] = [];
      mac.during.before = () => { meanwhile = mac.app.keys.own(A); };
      await mac.sync();
      expect([meanwhile.includes('GITHUB'), mac.kept(), mac.sentTo(A)]).toEqual([!said, SYNCED, [sent, 'mac nas', 'mac wiki'].sort()]);
      // The one that is only here is named as that when it goes.
      await mac.app.signOut.run();
      expect(mac.named.includes('GITHUB')).toBe(!said);
    });

    it('a Keychain that fails halfway is no success: the keys are where they were, and pressing again ends it', async () => {
      for (const what of ['set', 'delete'] as const) {
        const its = await before();
        const does = its.vault[what].bind(its.vault) as (...args: unknown[]) => Promise<void>;
        let calls = 0;
        // The second write that fails is one after the rows moved.
        its.vault[what] = (async (...args: unknown[]) => {
          if (calls++ === (what === 'set' ? 3 : 0)) throw new Error('the Keychain is locked');
          return does(...args);
        }) as never;
        await expect(its.sync()).rejects.toThrow('ATTACH_UNFINISHED');
        noneLost(its);
        expect(its.app.client.status().offer).not.toBeNull();
        await its.sync();
        expect(its.kept()).toEqual(SYNCED);
        its.cleanup();
      }
    });

    it("what the account's own sync deleted meanwhile is written again only for a connector of the account; any other stays with This Mac", async () => {
      mac.during.after = async () => {
        await mac.app.keys.delete(A, 'GITHUB');
        await mac.app.keys.delete(A, 'NAS');
        mac.rows.set(A, ['WIKI', 'GITHUB', 'WIKI']);
      };
      await mac.sync();
      expect([mac.kept()[`${A}/GITHUB`], mac.kept()[`${A}/NAS`], mac.kept()[`${L}/NAS`]]).toEqual(['mac github', undefined, 'mac nas']);
      expect(await mac.app.unused.list()).toEqual(['NAS']);
    });

    it('signed out while the sidecar moves the rows: no key of the account is left, and none of This Mac\'s is gone', async () => {
      let out: Promise<unknown> = Promise.resolve();
      mac.during.before = () => {
        mac.identity = LOCAL;
        out = accountSignedOut(A, { vault: mac.vault, connectorKeys: mac.app.keys }, mac.app.client.attach);
      };
      await expect(mac.sync()).rejects.toThrow('Not signed in.');
      await out;
      expect(Object.keys(mac.kept()).filter((place) => place.includes(A))).toEqual([]);
      noneLost(mac);
      expect(mac.sentTo(A)).toEqual([]);
    });

    it.each([['a new one', false], ["one that replaces the account's", true]])('signed out while a key is being copied, %s: the copy goes too', async (_what, replaces) => {
      if (replaces) {
        mac.typeOpenAi(A, 'a openai');
        await mac.app.client.offerAttach();
      }
      const set = mac.vault.set.bind(mac.vault);
      let out: Promise<unknown> = Promise.resolve();
      mac.vault.set = async (namespace, key, value) => {
        if (key === `${A}/openai`) {
          mac.identity = LOCAL;
          out = accountSignedOut(A, { vault: mac.vault, connectorKeys: mac.app.keys }, mac.app.client.attach);
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        return set(namespace, key, value);
      };
      await expect(mac.sync()).rejects.toThrow('Not signed in.');
      await out;
      // The rows had moved: the keys before it were the account's by then, and went with its sign-out.
      expect(mac.kept()).toEqual({ [`llm:${L}/openai`]: 'mac openai' });
    });

    it('a sign-out asked for while it runs waits for it, and names the keys it brought', async () => {
      let out: Promise<unknown> = Promise.resolve();
      mac.during.before = async () => {
        out = mac.app.signOut.run();
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect([mac.named, mac.identity.mode]).toEqual([[], 'signedIn']);
      };
      await mac.app.client.attachLocalData();
      await out;
      expect(mac.named).toEqual(expect.arrayContaining(['GITHUB', 'NAS', 'WIKI', 'OpenAI']));
      expect([mac.kept(), mac.waited]).toEqual([{}, 1]);
    });

    it('no copy goes up while it runs, though the account has a connector by that name', async () => {
      mac.rows.get(A)!.push('NAS');
      let meanwhile: string[] | null = null;
      mac.during.before = async () => {
        await mac.app.uploader.upload(A);
        meanwhile = mac.sentTo(A);
      };
      await mac.sync();
      expect([meanwhile, mac.sentTo(A)]).toEqual([[], ['mac github', 'mac nas', 'mac wiki']]);
    });

    it('a connector that is still, or again, under This Mac keeps its key there; a key typed there meanwhile stays, and goes nowhere else', async () => {
      mac.during.after = async () => {
        mac.rows.set(L, ['GITHUB']);
        await mac.app.keys.set(L, 'NAS', { token: 'mac nas later' }, ['https://elsewhere.example']);
      };
      await mac.sync();
      expect(mac.kept()).toEqual({ ...SYNCED, [`${L}/GITHUB`]: 'mac github', [`${L}/NAS`]: 'mac nas later' });
      expect(mac.app.keys.addressesOf(A, 'NAS')).toEqual([origin('NAS')]);
      expect(await mac.app.unused.list()).toEqual(['NAS']);
    });

    it('a key that can\'t be read any more once the rows moved is no success, and pressing again ends it', async () => {
      const get = mac.vault.get.bind(mac.vault);
      mac.during.after = () => { mac.vault.get = async (namespace, key) => (key === `${L}/NAS` ? null : get(namespace, key)); };
      await expect(mac.sync()).rejects.toThrow('ATTACH_UNFINISHED');
      expect(mac.app.client.status().offer).not.toBeNull();
      [mac.vault.get, mac.during] = [get, {}];
      await mac.sync();
      expect(mac.kept()).toEqual(SYNCED);
    });
  });
});

describe("a vendor's key that \"Sync this Mac\" puts in the place of the account's (UA-663)", () => {
  /** A's key is in the cloud and here; This Mac's was typed later, or before it. */
  const withBoth = async ({ here = true, typedFirst = false } = {}): Promise<Mac> => {
    const mac = new Mac();
    mac.launch();
    await mac.add(L, 'GITHUB', 'mac github');
    if (typedFirst) mac.typeOpenAi(L, 'mac openai');
    mac.openAiOnWebsite(A, 'a openai');
    mac.identity = signedIn(A);
    await mac.vendorRun(A);
    mac.identity = LOCAL;
    if (!typedFirst) mac.typeOpenAi(L, 'mac openai');
    // The account's row stays where its key left this Mac.
    if (!here) mac.vault.values.delete(`llm:${A}/openai`);
    expect(await mac.signIn(A)).toEqual(['GITHUB', 'OpenAI (replaces)']);
    return mac;
  };
  const openAi = (mac: Mac) => ({ here: mac.kept()[`llm:${A}/openai`], thisMac: mac.kept()[`llm:${L}/openai`], cloud: mac.vendorCloud.get(A)?.value });
  const REPLACED = { here: 'mac openai', thisMac: undefined, cloud: 'mac openai' };
  /** The sidecar's next runs: what comes down after what went up. */
  const runs = async (mac: Mac) => {
    for (let n = 0; n < 3; n += 1) await mac.vendorRun(A);
    // A connection's address and its token, a key and its model: one Mac's with the other's reaches no other device.
    expect(mac.mixed).toEqual([]);
  };

  it.each([['typed after it', {}], ['typed before it', { typedFirst: true }], ["which isn't on this Mac now", { here: false }], ["which isn't on this Mac now, typed before it", { here: false, typedFirst: true }]])('%s: whenever the sidecar runs, the new one ends here and in the cloud, and the older never goes up', async (_what, how) => {
    for (const when of ['before', 'after'] as const) {
      const mac = await withBoth(how);
      const sent: (string | undefined)[] = [];
      mac.during[when] = async () => {
        await runs(mac);
        sent.push(mac.vendorCloud.get(A)?.value, String(mac.vendorCloud.get(A)?.set));
      };
      const was = mac.vendorCloud.get(A)!.set;
      await mac.app.client.attachLocalData();
      expect(sent).toEqual(['a openai', String(was)]);
      await runs(mac);
      expect(openAi(mac)).toEqual(REPLACED);
      expect(mac.vendorInCloud(A)).toEqual([OPENAI]);
      mac.cleanup();
    }
  });

  it('one that was on its way down when Sync was pressed is asked for again, and loses', async () => {
    const mac = await withBoth();
    mac.openAiOnWebsite(A, 'a openai later');
    mac.during.after = () => runs(mac);
    await mac.app.client.attachLocalData();
    await runs(mac);
    expect(openAi(mac)).toEqual(REPLACED);
    mac.cleanup();
  });

  it.each([['moved', true], ["didn't move", false]])("without an answer about the rows, which the sidecar %s, the vendor's key is This Mac's alone, and pressing again ends it", async (_what, did) => {
    const mac = new Mac();
    mac.launch();
    await mac.add(L, 'GITHUB', 'mac github');
    mac.typeOpenAi(L, 'mac openai');
    // A's own row, whose key never went up and is not here.
    mac.typeOpenAi(A, 'gone');
    mac.vault.values.delete(`llm:${A}/openai`);
    expect(await mac.signIn(A)).toEqual(['GITHUB', 'OpenAI']);
    mac.answer = { error: new UnsureError('ENGINE_STARTING'), did };
    await expect(mac.app.client.attachLocalData()).rejects.toMatchObject({ code: 'ATTACH_UNFINISHED' });
    await runs(mac);
    expect(openAi(mac)).toEqual({ here: undefined, thisMac: 'mac openai', cloud: undefined });
    await mac.app.client.attachLocalData();
    await runs(mac);
    expect(openAi(mac)).toEqual(REPLACED);
    mac.cleanup();
  });

  it("an error once the rows moved leaves the account its own key with its own settings, here and in the cloud, and pressing again ends it", async () => {
    const mac = await withBoth();
    const get = mac.vault.get.bind(mac.vault);
    mac.during.after = () => { mac.vault.get = async () => { throw new Error('the Keychain is locked'); }; };
    await expect(mac.app.client.attachLocalData()).rejects.toThrow('ATTACH_UNFINISHED');
    [mac.vault.get, mac.during] = [get, {}];
    await runs(mac);
    expect([openAi(mac), mac.vendorRows.get(A)!.of, mac.vendorRows.get(L)!.of]).toEqual([{ here: 'a openai', thisMac: 'mac openai', cloud: 'a openai' }, 'a openai', 'mac openai']);
    await mac.app.client.attachLocalData();
    await runs(mac);
    expect(openAi(mac)).toEqual(REPLACED);
    mac.cleanup();
  });

  it("a key typed as This Mac's after the question goes nowhere, nor do its settings", async () => {
    const mac = await withBoth();
    mac.vault.values.delete(`llm:${L}/openai`);
    mac.vendorRows.delete(L);
    await mac.app.client.offerAttach();
    expect(mac.offered()).toEqual(['GITHUB']);
    mac.typeOpenAi(L, 'mac openai');
    await mac.app.client.attachLocalData();
    await runs(mac);
    expect([openAi(mac), mac.vendorRows.get(A)!.of]).toEqual([{ here: 'a openai', thisMac: 'mac openai', cloud: 'a openai' }, 'a openai']);
    mac.cleanup();
  });

  /** The account's key: in the cloud and here; typed on this Mac and never sent; and none. */
  const ACCOUNTS: [string, () => Promise<Mac>][] = [
    ['has one in the cloud, older', () => withBoth()],
    ['has one in the cloud, newer', () => withBoth({ typedFirst: true })],
    ['has one that never went up', async () => {
      const mac = new Mac();
      mac.launch();
      await mac.add(L, 'GITHUB', 'mac github');
      mac.typeOpenAi(L, 'mac openai');
      mac.typeOpenAi(A, 'a openai');
      expect(await mac.signIn(A)).toEqual(['GITHUB', 'OpenAI (replaces)']);
      return mac;
    }],
    ['has none', async () => {
      const mac = new Mac();
      mac.launch();
      await mac.add(L, 'GITHUB', 'mac github');
      mac.typeOpenAi(L, 'mac openai');
      expect(await mac.signIn(A)).toEqual(['GITHUB', 'OpenAI']);
      return mac;
    }],
  ];
  it.each(ACCOUNTS)("stopped at any step, whatever happens then, no key goes up with another's settings, This Mac's is kept, and the next Sync ends it: an account that %s", async (_what, begin) => {
    /** What happens before the next Sync: nothing, or the account's key changes on the website, before the sidecar's next run or after it. */
    for (const website of ['no', 'before', 'after'] as const) {
      for (let writes = 0; ; writes += 1) {
        const mac = await begin();
        mac.stopAfter(writes);
        const ended = await mac.app.client.attachLocalData().then(() => true, () => false);
        if (ended) {
          expect(writes).toBeGreaterThan(5);
          mac.cleanup();
          break;
        }
        mac.launch();
        await mac.app.client.engineReady();
        if (website !== 'before') await runs(mac);
        if (website !== 'no') mac.openAiOnWebsite(A, 'a openai later');
        await runs(mac);
        const was = openAi(mac);
        expect([writes, was.thisMac ?? was.here]).toEqual([writes, website !== 'no' && !was.thisMac ? 'a openai later' : 'mac openai']);
        if (was.thisMac) {
          expect(mac.app.client.status().local.vendorKeys).toBe(1);
          await mac.app.client.offerAttach();
          expect(mac.offered().filter((name) => name.startsWith('OpenAI'))).toHaveLength(1);
          await mac.app.client.attachLocalData();
          await runs(mac);
          expect([writes, openAi(mac)]).toEqual([writes, REPLACED]);
        }
        mac.cleanup();
      }
    }
  });

  it('a sidecar that refuses the row leaves no key with the settings of another, and pressing again ends it', async () => {
    for (const [, begin] of ACCOUNTS) {
      const mac = await begin();
      mac.refuseRow = true;
      await expect(mac.app.client.attachLocalData()).rejects.toMatchObject({ code: 'ATTACH_UNFINISHED' });
      await runs(mac);
      expect(openAi(mac)).toMatchObject({ thisMac: 'mac openai' });
      mac.refuseRow = false;
      await mac.app.client.attachLocalData();
      await runs(mac);
      expect(openAi(mac)).toEqual(REPLACED);
      mac.cleanup();
    }
  });
});
