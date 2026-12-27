import fs from 'fs';
import os from 'os';
import path from 'path';
import { ConnectorKeys } from '../../src/connectors/keys';
import { OldConnectorKeys, oldKeyNames, OldKeysList } from '../../src/connectors/oldKeys';
import { attachConnectors, handOut } from '../../src/main/forgetting';
import { ConnectorAddressApprovals } from '../../src/runner/mcp-bridge/addressApproval';
import { attachableVendorKeys, MemoryVault } from '../../src/runner/secrets';
import type { BuildStore, StoredConnector } from '../../src/store/buildStore';
import { ATTACH_NOTE_FILE, AttachNotes, LocalAttach, type Replacing } from '../../src/sync/attach';
import { SyncError, UnsureError } from '../../src/sync/syncError';

/*
 * "Sync this Mac" over one profile: `launch` is the app starting, and what a launch leaves is on the
 * disk (the files and the vault), in the sidecar and in the Build store.
 */
const TO = 'cus_1';
const API = 'https://api.github.com';
const NAS = 'https://nas.local';
const CONFIRMED: Replacing = { vendorKeys: [{ namespace: 'llm', vendor: 'openai' }], connectorKeys: ['WIKI'] };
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
  const launch = (known = ['local', TO]) => {
    const list = new OldKeysList(file('old.json'), oldKeyNames(vault), known);
    const keys = new ConnectorKeys({ vault, addresses: file('addresses.json'), old: list });
    const approvals = new ConnectorAddressApprovals(file('approvals.json'));
    const notes = new AttachNotes(file(ATTACH_NOTE_FILE));
    const attach = new LocalAttach({
      notes, engine: () => sidecar, store: store as unknown as BuildStore, vendorKeys: attachableVendorKeys(vault),
      attachConnectors: attachConnectors(keys, { movePartition: (from, to) => approvals.movePartition(from, to) }), log: () => undefined,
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
  return { file, vault, rows, sidecar, store, launch, kept, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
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

  it('one that stopped is finished before the next begins, and is dropped with the data of the account it was for', async () => {
    const app = t.launch();
    app.notes.write({ version: 1, from: 'local', to: TO, rowsMoved: false, replacing: CONFIRMED });
    await app.attach.run('cus_2', { vendorKeys: [], connectorKeys: [] });
    expect([t.sidecar.attach.mock.calls, t.rows]).toEqual([[['local', TO], ['local', 'cus_2']], { sidecar: TO, store: TO }]);
    app.notes.write({ version: 1, from: 'local', to: TO, rowsMoved: true, replacing: CONFIRMED });
    app.attach.forget('cus_2');
    expect(app.attach.pending).toBe(true);
    app.attach.forget(TO);
    expect(app.attach.pending).toBe(false);
  });

  it('the note names keys and holds none, and one that is damaged is none', () => {
    const { notes, attach } = t.launch();
    notes.write({ version: 1, from: 'local', to: TO, rowsMoved: true, replacing: CONFIRMED });
    expect(fs.statSync(t.file(ATTACH_NOTE_FILE)).mode & 0o777).toBe(0o600);
    expect(notes.read()).toMatchObject({ to: TO, replacing: CONFIRMED });
    for (const damaged of ['', '{', '[]', '{"version":2}', '{"version":1,"from":"local","to":"cus_1","rowsMoved":true}', '{"version":1,"from":"local","to":7,"rowsMoved":true,"replacing":{"vendorKeys":[],"connectorKeys":[]}}']) {
      fs.writeFileSync(t.file(ATTACH_NOTE_FILE), damaged);
      expect([damaged, attach.pending]).toEqual([damaged, false]);
    }
  });
});
