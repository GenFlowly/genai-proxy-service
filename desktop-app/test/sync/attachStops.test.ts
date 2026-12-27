import fs from 'fs';
import os from 'os';
import path from 'path';
import { ConnectorKeys } from '../../src/connectors/keys';
import { OldConnectorKeys, oldKeyNames, OldKeysList } from '../../src/connectors/oldKeys';
import type { HostIdentity } from '../../src/facade/types';
import { accountGone, accountSignedOut, attachConnectors, handOut } from '../../src/main/forgetting';
import { ConnectorAddressApprovals } from '../../src/runner/mcp-bridge/addressApproval';
import { attachableVendorKeys, MemoryVault } from '../../src/runner/secrets';
import type { BuildStore, StoredConnector } from '../../src/store/buildStore';
import { ATTACH_NOTE_FILE, type AttachKey, type AttachNote, AttachNotes, LocalAttach } from '../../src/sync/attach';
import { SyncError, UnsureError } from '../../src/sync/syncError';

/*
 * "Sync this Mac" over one profile: `launch` is the app starting, and what a launch leaves is on the
 * disk (the files and the vault), in the sidecar and in the Build store.
 */
const TO = 'cus_1';
const OTHER = 'cus_2';
const API = 'https://api.github.com';
const NAS = 'https://nas.local';
/** What the person was shown before they pressed Sync: they confirmed the two that replace the account's. */
const CONFIRMED: AttachKey[] = [
  { name: 'OpenAI', replaces: true, vendorKey: { namespace: 'llm', vendor: 'openai' } }, { name: 'Wiki', replaces: true, connectorKey: 'WIKI' }, { name: 'GitHub', replaces: false, connectorKey: 'GITHUB' },
];
const signedIn = (id: string): HostIdentity => ({ mode: 'signedIn', user: { id, name: 'Ana' } });
const LOCAL: HostIdentity = { mode: 'local', user: { id: 'local', name: 'This Mac' } };
const connector = (credentialRef: string): StoredConnector => ({ id: credentialRef.toLowerCase(), kind: 'mcp', ref: `${API}/mcp`, credentialRef, operations: [] }) as unknown as StoredConnector;

async function profile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-stops-'));
  const file = (name: string) => path.join(dir, name);
  const vault = new MemoryVault();
  vault.values.set('connector:NOTION', JSON.stringify({ token: 'old-notion' }));
  /** Whose the rows are: the sidecar's with their connectors, and the Build store's. */
  const rows = { sidecar: 'local', store: 'local' };
  const sidecar = {
    attach: jest.fn(async (from: string, to: string) => {
      const moved = rows.sidecar === from;
      if (moved) rows.sidecar = to;
      return { rows: moved ? 5 : 0 };
    }),
  };
  const store = {
    upsertAccount: () => undefined,
    attachPartition: (from: string, to: string) => {
      const moved = rows.store === from;
      if (moved) rows.store = to;
      return { rows: moved ? 2 : 0 };
    },
  };
  /** Who the app is, and whether the server said that the account is gone. */
  const who = { identity: signedIn(TO), detached: false };
  const launch = (known = ['local', TO]) => {
    const list = new OldKeysList(file('old.json'), oldKeyNames(vault), known);
    const keys = new ConnectorKeys({ vault, addresses: file('addresses.json'), old: list });
    const approvals = new ConnectorAddressApprovals(file('approvals.json'));
    const notes = new AttachNotes(file(ATTACH_NOTE_FILE));
    const attach = new LocalAttach({
      notes, engine: () => sidecar, store: store as unknown as BuildStore, vendorKeys: attachableVendorKeys(vault),
      attachConnectors: attachConnectors(keys, approvals), identity: () => who.identity, detached: () => who.detached, log: () => undefined,
    });
    const taken = handOut(new OldConnectorKeys({ vault, keys, list, local: 'local', allowed: () => [], log: () => undefined }), notes);
    /** Each partition's connectors were read of the sidecar. */
    const loaded = async () => {
      for (const partition of ['local', TO]) await taken(partition, rows.sidecar === partition ? ['GITHUB', 'WIKI', 'STRIPE', 'NOTION'].map(connector) : []);
    };
    return { list, keys, approvals, notes, attach, loaded };
  };
  const app = launch();
  await app.keys.set('local', 'GITHUB', { token: 'gh' }, [API]);
  await app.keys.set('local', 'WIKI', { token: 'new' }, [API, NAS]);
  await app.keys.set('local', 'STRIPE', { token: 'mine' }, [API]);
  await app.keys.set(TO, 'WIKI', { token: 'older' }, ['https://elsewhere.example']);
  await app.keys.set(TO, 'STRIPE', { token: 'theirs' }, []);
  app.approvals.approve('local', 'nas', { origin: NAS, credentialRef: 'WIKI' }, false);
  for (const [namespace, name, value] of [['llm', 'local/openai', 'sk-new'], ['llm', `${TO}/openai`, 'sk-older'], ['embedding', 'local/voyage', 'pa'], ['vectordb', 'local/zilliz', 'zi-mine'], ['vectordb', `${TO}/zilliz`, 'zi-theirs']] as const) await vault.set(namespace, name, value);
  /** What is kept, and where the connector keys go. */
  const kept = () => {
    const { keys, approvals, notes } = launch();
    return {
      vault: Object.fromEntries([...vault.values].map(([name, value]): [string, string] => [name, value.startsWith('{') ? (JSON.parse(value) as { token: string }).token : value]).sort()),
      addresses: Object.fromEntries(['local', TO].map((p) => [p, Object.fromEntries(keys.own(p).sort().map((ref) => [ref, keys.addressesOf(p, ref)]))])),
      approvals: ['local', TO].map((p) => approvals.list(p).map((a) => a.connectorId)),
      rows: { ...rows },
      noted: notes.read() !== null,
    };
  };
  return { file, vault, rows, sidecar, store, who, launch, kept, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const ATTACHED = {
  vault: {
    'connector-key:cus_1/GITHUB': 'gh', 'connector-key:cus_1/WIKI': 'new', 'connector-key:cus_1/STRIPE': 'theirs', 'connector-key:cus_1/NOTION': 'old-notion', 'connector-key:local/STRIPE': 'mine',
    'llm:cus_1/openai': 'sk-new', 'embedding:cus_1/voyage': 'pa', 'vectordb:cus_1/zilliz': 'zi-theirs',
  },
  addresses: { local: { STRIPE: [API] }, cus_1: { GITHUB: [API], NOTION: [], STRIPE: [], WIKI: [API, NAS] } },
  approvals: [[], ['nas']],
  rows: { sidecar: TO, store: TO },
  noted: false,
};

const NOTE: AttachNote = { version: 1, from: 'local', to: TO, rowsMoved: true, connectorKeys: { WIKI: { from: 'a', to: 'b', replace: true } }, vendorKeys: {}, addresses: {} };

describe('"Sync this Mac" that stops halfway (UA-663, UA-666)', () => {
  let t: Awaited<ReturnType<typeof profile>>;
  beforeEach(async () => { t = await profile(); });
  afterEach(() => t.cleanup());

  it('moves the rows, the keys with what they were allowed, and the confirmed replacements; nothing is noted afterwards', async () => {
    const app = t.launch();
    expect(await app.attach.run(TO, CONFIRMED)).toEqual({ rows: 7 });
    await app.loaded();
    expect(t.kept()).toEqual(ATTACHED);
  });

  it('at any step it loses nothing, and the next launch ends the same', async () => {
    let steps = 0;
    for (let stopAt = 0; ; stopAt++) {
      if (stopAt) t = await profile();
      let step = 0;
      let stopped = false;
      // From the step it stops at, nothing more of this launch reaches the disk, the sidecar or the store.
      const stops = <A extends unknown[], R>(does: (...args: A) => R) => (...args: A): R => {
        if (stopped || step++ === stopAt) {
          stopped = true;
          throw new Error('stopped');
        }
        return does(...args);
      };
      const { set, delete: remove } = t.vault;
      const { attach } = t.sidecar;
      const { attachPartition } = t.store;
      const answered = stops(() => undefined);
      t.vault.set = stops(set.bind(t.vault)) as typeof t.vault.set;
      t.vault.delete = stops(remove.bind(t.vault)) as typeof t.vault.delete;
      t.sidecar.attach = jest.fn(async (from: string, to: string) => {
        const reply = await stops(attach)(from, to);
        // It did it, and the app never heard.
        answered();
        return reply;
      });
      t.store.attachPartition = stops(attachPartition);
      const app = t.launch();
      const { renameSync, rmSync } = fs;
      const files = [jest.spyOn(fs, 'renameSync').mockImplementation(stops(renameSync)), jest.spyOn(fs, 'rmSync').mockImplementation(stops(rmSync))];
      try {
        await app.attach.run(TO, CONFIRMED);
      } catch {
        // The launch that stopped.
      } finally {
        files.forEach((spy) => spy.mockRestore());
        Object.assign(t.vault, { set, delete: remove });
        t.sidecar.attach = attach;
        t.store.attachPartition = attachPartition;
      }
      const values = [...t.vault.values.values()].join('\n');
      for (const value of ['gh', 'mine', 'theirs', 'old-notion']) expect(values).toContain(JSON.stringify({ token: value }));
      const next = t.launch();
      const noted = next.notes.read();
      // What the sidecar still has to do waits for it; the rest doesn't.
      expect(await next.attach.finish(false)).toBe(noted?.rowsMoved ?? false);
      expect(await next.attach.finish(true)).toBe(!!noted && !noted.rowsMoved);
      // Stopped before it was noted, it never began.
      if (stopAt === 0) expect(t.rows.sidecar).toBe('local');
      if (stopAt === 0) await next.attach.run(TO, CONFIRMED);
      await next.loaded();
      expect([stopAt, t.kept()]).toEqual([stopAt, ATTACHED]);
      t.cleanup();
      if (!stopped) break;
      steps = stopAt + 1;
    }
    expect(steps).toBeGreaterThan(20);
  });

  it("the connectors of This Mac aren't read as gone while they are on their way: an earlier version's key still follows them", async () => {
    // The account is new on this Mac, so only This Mac could have used that key.
    fs.rmSync(t.file('old.json'));
    const app = t.launch(['local']);
    const { set } = t.vault;
    t.vault.set = async () => { throw new Error('disk full'); };
    await expect(app.attach.run(TO, CONFIRMED)).rejects.toThrow('disk full');
    t.vault.set = set;
    const next = t.launch();
    await next.loaded();
    expect([t.rows.sidecar, next.list.waitingFor('local'), next.list.waitingFor(TO)]).toEqual([TO, ['NOTION'], []]);
    expect(await next.attach.finish(false)).toBe(true);
    await next.loaded();
    expect(t.kept()).toEqual(ATTACHED);
  });

  it("a refusal leaves everything as it was, with nothing noted; no answer, or a failure, is finished later", async () => {
    const before = t.kept();
    const { attach } = t.sidecar;
    const app = t.launch();
    t.sidecar.attach = jest.fn(async (_from: string, _to: string): Promise<{ rows: number }> => { throw new SyncError('PARTITION_BUSY'); });
    await expect(app.attach.run(TO, CONFIRMED)).rejects.toMatchObject({ code: 'PARTITION_BUSY' });
    expect([t.kept(), app.attach.pending]).toEqual([before, false]);
    t.sidecar.attach = jest.fn(async (from: string, to: string) => {
      await attach(from, to);
      throw new UnsureError('ENGINE_STARTING');
    });
    await expect(app.attach.run(TO, CONFIRMED)).rejects.toMatchObject({ code: 'ENGINE_STARTING' });
    expect(app.attach.pending).toBe(true);
    // Refused while it is finished, it still waits.
    t.sidecar.attach = jest.fn(async (_from: string, _to: string): Promise<{ rows: number }> => { throw new SyncError('PARTITION_BUSY'); });
    expect([await app.attach.finish(true), app.attach.pending]).toEqual([false, true]);
    t.sidecar.attach = attach;
    expect([await app.attach.finish(true), app.attach.pending]).toEqual([true, false]);
    await app.loaded();
    expect(t.kept()).toEqual(ATTACHED);
  });

  describe('finished later, it moves what was there when the person pressed Sync, for the account they pressed it for', () => {
    const LATER = { rows: { sidecar: 'local', store: 'local' } };
    /** Sync was pressed, the rows moved, and no key could be kept: the Keychain was locked. */
    async function stopped() {
      const app = t.launch();
      const { set } = t.vault;
      t.vault.set = async () => { throw new Error('the Keychain is locked'); };
      await expect(app.attach.run(TO, CONFIRMED)).rejects.toThrow('the Keychain is locked');
      t.vault.set = set;
      expect(app.notes.read()).toMatchObject({ to: TO, rowsMoved: true });
      return app;
    }
    const all = () => ({ ...t.kept().vault });
    /** The account signs out, and its keys leave this Mac. */
    async function signOut(app: Awaited<ReturnType<typeof stopped>>) {
      const account = t.who.identity.mode === 'signedIn' ? t.who.identity.user.id : '';
      t.who.identity = LOCAL;
      expect(await app.attach.finish(false)).toBe(false);
      await accountSignedOut(account, { vault: t.vault, connectorKeys: app.keys }, app.attach);
    }
    /** The person goes on as This Mac: new rows, keys typed for it, one that changed, one removed. */
    async function asThisMac(app: Awaited<ReturnType<typeof stopped>>) {
      Object.assign(t.rows, LATER.rows);
      await app.keys.set('local', 'LATER', { token: 'typed later' }, [API]);
      await app.keys.set('local', 'GITHUB', { token: 'another gh' }, [NAS]);
      await t.vault.set('llm', 'local/mistral', 'typed later');
      await t.vault.set('embedding', 'local/voyage', 'another pa');
      app.approvals.approve('local', 'later', { origin: NAS, credentialRef: 'LATER' }, false);
    }

    it("after a sign-out a key typed as This Mac, or changed since, is not the earlier account's, nor are rows and addresses that came since", async () => {
      const app = await stopped();
      await signOut(app);
      await asThisMac(app);
      const waiting = all();
      expect([await app.attach.finish(true), all(), t.rows]).toEqual([false, waiting, LATER.rows]);
      t.who.identity = signedIn(TO);
      expect(await app.attach.finish(true)).toBe(true);
      const left = t.kept();
      expect(left.vault).toEqual({
        'connector:NOTION': 'old-notion', 'connector-key:local/LATER': 'typed later', 'connector-key:local/GITHUB': 'another gh', 'llm:local/mistral': 'typed later', 'embedding:local/voyage': 'another pa',
        // The account's were deleted with the sign-out: what stands there is no longer what the person confirmed to replace.
        'connector-key:local/WIKI': 'new', 'connector-key:local/STRIPE': 'mine', 'llm:local/openai': 'sk-new', 'vectordb:local/zilliz': 'zi-mine',
      });
      expect([left.approvals, left.rows, left.noted]).toEqual([[['later'], ['nas']], LATER.rows, false]);
      expect([app.keys.addressesOf('local', 'GITHUB'), app.keys.addressesOf('local', 'LATER')]).toEqual([[NAS], [API]]);
    });

    it('one that is as it was goes to the account when it comes back', async () => {
      const app = await stopped();
      await signOut(app);
      await app.keys.set('local', 'LATER', { token: 'typed later' }, [API]);
      t.who.identity = signedIn(TO);
      expect(await t.launch().attach.finish(false)).toBe(true);
      expect(all()).toMatchObject({ 'connector-key:cus_1/GITHUB': 'gh', 'embedding:cus_1/voyage': 'pa', 'connector-key:local/LATER': 'typed later' });
      expect(app.keys.addressesOf(TO, 'GITHUB')).toEqual([API]);
    });

    it("a second account's Sync ends it: the first gets nothing more, the second what came since and what it was shown, and the rest stays with This Mac", async () => {
      const app = await stopped();
      await signOut(app);
      await asThisMac(app);
      t.who.identity = signedIn(OTHER);
      const waiting = all();
      expect([await app.attach.finish(true), all(), app.attach.pending]).toEqual([false, waiting, true]);
      await app.attach.run(OTHER, [{ name: 'Zilliz', replaces: false, vendorKey: { namespace: 'vectordb', vendor: 'zilliz' } }, { name: 'Later', replaces: false, connectorKey: 'LATER' }]);
      const after = t.kept();
      expect(after.vault).toEqual({
        'connector:NOTION': 'old-notion', 'connector-key:cus_2/LATER': 'typed later', 'connector-key:cus_2/GITHUB': 'another gh', 'llm:cus_2/mistral': 'typed later', 'embedding:cus_2/voyage': 'another pa', 'vectordb:cus_2/zilliz': 'zi-mine',
        'connector-key:local/WIKI': 'new', 'connector-key:local/STRIPE': 'mine', 'llm:local/openai': 'sk-new',
      });
      expect([after.rows, after.noted, app.approvals.list(OTHER).map((a) => a.connectorId), app.approvals.list('local').map((a) => a.connectorId)]).toEqual([{ sidecar: OTHER, store: OTHER }, false, ['later'], ['nas']]);
      // The first one back: nothing waits for it.
      t.who.identity = signedIn(TO);
      expect([await app.attach.finish(true), all()]).toEqual([false, after.vault]);
    });

    it("a key of the account that changed since stays, and so does This Mac's of that name", async () => {
      const app = await stopped();
      await app.keys.set(TO, 'WIKI', { token: 'typed for the account' }, [API]);
      await app.keys.set(TO, 'GITHUB', { token: 'typed for the account too' }, [API]);
      await t.vault.set('llm', `${TO}/openai`, 'sk-typed-for-the-account');
      expect(await app.attach.finish(false)).toBe(true);
      expect(all()).toMatchObject({
        'connector-key:cus_1/WIKI': 'typed for the account', 'connector-key:local/WIKI': 'new', 'connector-key:cus_1/GITHUB': 'typed for the account too', 'connector-key:local/GITHUB': 'gh',
        'llm:cus_1/openai': 'sk-typed-for-the-account', 'llm:local/openai': 'sk-new', 'embedding:cus_1/voyage': 'pa',
      });
      expect(app.keys.addressesOf(TO, 'WIKI')).toEqual([API]);
    });

    it.each([['with the sign-out', LOCAL], ['with another account in use', signedIn(OTHER)]])("rows don't say when they came: one that stopped before they moved is over %s, and not before anybody is known", async (_when, next) => {
      const app = t.launch();
      const { attach } = t.sidecar;
      t.sidecar.attach = jest.fn(async (_from: string, _to: string): Promise<{ rows: number }> => { throw new UnsureError('ENGINE_STARTING'); });
      await expect(app.attach.run(TO, CONFIRMED)).rejects.toMatchObject({ code: 'ENGINE_STARTING' });
      t.sidecar.attach = attach;
      t.who.identity = { mode: 'none' };
      expect([await app.attach.finish(true), app.attach.pending]).toEqual([false, true]);
      const before = all();
      t.who.identity = next;
      expect([await app.attach.finish(true), app.attach.pending, t.rows, all()]).toEqual([false, false, LATER.rows, before]);
      t.who.identity = signedIn(TO);
      expect([await app.attach.finish(true), t.rows, all()]).toEqual([false, LATER.rows, before]);
    });

    it('signed out while the sidecar is at it, no key follows; the keys wait for the account', async () => {
      const app = t.launch();
      const { attach } = t.sidecar;
      t.sidecar.attach = jest.fn(async (from: string, to: string) => {
        const reply = await attach(from, to);
        t.who.identity = LOCAL;
        return reply;
      });
      const before = all();
      await expect(app.attach.run(TO, CONFIRMED)).rejects.toThrow('Not signed in.');
      expect([all(), t.rows, app.notes.read()?.rowsMoved]).toEqual([before, { sidecar: TO, store: TO }, true]);
      t.who.identity = signedIn(TO);
      expect(await app.attach.finish(false)).toBe(true);
      await app.loaded();
      expect(t.kept()).toEqual(ATTACHED);
    });

    it('signed out while its keys are on their way, none is left with the account afterwards', async () => {
      const app = t.launch();
      const { set } = t.vault;
      t.vault.set = async (...args) => {
        t.who.identity = LOCAL;
        await new Promise((resolve) => setImmediate(resolve));
        return set.apply(t.vault, args);
      };
      const run = app.attach.run(TO, CONFIRMED);
      while (t.who.identity !== LOCAL) await new Promise((resolve) => setImmediate(resolve));
      await accountSignedOut(TO, { vault: t.vault, connectorKeys: app.keys }, app.attach);
      await run;
      expect(Object.keys(all()).filter((name) => name.includes(`${TO}/`))).toEqual([]);
    });

    it('the account deleted on the server, or its data removed here, nothing waits for it any more', async () => {
      const app = await stopped();
      t.who.detached = true;
      const before = all();
      // Even before the note is gone: a deleted account gets nothing.
      expect([await app.attach.finish(true), all(), app.attach.pending]).toEqual([false, before, true]);
      await expect(app.attach.run(TO, CONFIRMED)).rejects.toThrow('Not signed in.');
      await accountGone(TO, app.attach, async () => undefined);
      expect(app.attach.pending).toBe(false);
      const { notes, attach } = app;
      notes.write(NOTE);
      attach.forget(OTHER);
      expect(attach.pending).toBe(true);
      attach.forget(TO);
      expect(attach.pending).toBe(false);
    });

    it("pressed again for the same account, what was left goes first, then what came since", async () => {
      const app = await stopped();
      await app.keys.set('local', 'LATER', { token: 'typed later' }, [API]);
      await app.attach.run(TO, []);
      await app.loaded();
      expect(t.kept()).toEqual({ ...ATTACHED, vault: { ...ATTACHED.vault, 'connector-key:cus_1/LATER': 'typed later' }, addresses: { ...ATTACHED.addresses, cus_1: { ...ATTACHED.addresses.cus_1, LATER: [API] } } });
    });
  });

  it('the note names keys and holds none, and one that is damaged is none', async () => {
    const { notes, attach } = t.launch();
    const { set } = t.vault;
    t.vault.set = async () => { throw new Error('the Keychain is locked'); };
    await attach.run(TO, CONFIRMED).catch(() => undefined);
    t.vault.set = set;
    const file = t.file(ATTACH_NOTE_FILE);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const text = fs.readFileSync(file, 'utf8');
    expect(Object.keys(notes.read()!.connectorKeys).sort()).toEqual(['GITHUB', 'STRIPE', 'WIKI']);
    for (const value of t.vault.values.values()) expect(text).not.toContain(value.startsWith('{') ? (JSON.parse(value) as { token: string }).token : value);
    const whole = JSON.stringify(NOTE);
    for (const damaged of ['', '{', '[]', '{"version":2}', whole.replace('"rowsMoved":true,', ''), whole.replace('"cus_1"', '7'), whole.replace('"from":"a"', '"from":null'), whole.replace('"replace":true', '"replace":1'), whole.replace(',"addresses":{}', '')]) {
      expect(damaged).not.toBe(whole);
      fs.writeFileSync(file, damaged);
      expect([damaged, attach.pending]).toEqual([damaged, false]);
    }
    fs.writeFileSync(file, whole);
    expect(attach.pending).toBe(true);
  });
});
