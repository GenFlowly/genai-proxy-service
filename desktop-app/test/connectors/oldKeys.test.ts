import fs from 'fs';
import os from 'os';
import path from 'path';
import { ConnectorKeys } from '../../src/connectors/keys';
import { OldConnectorKeys, oldKeyNames, OldKeysList, UnusedKeys } from '../../src/connectors/oldKeys';
import { MemoryVault, type SecretNamespace } from '../../src/runner/secrets';
import type { StoredConnector } from '../../src/store/buildStore';
import { copyKey } from '../helpers/connectorKeys';

/*
 * The one move of the keys that versions before UA-663 kept by name for every account on this Mac.
 * `mac` is the app over one profile: `start` is a launch, and what a launch leaves is on disk.
 */
const API = 'https://api.github.com';
const NAS = 'https://nas.local';
const connector = (credentialRef: string, ref = `${API}/mcp`): StoredConnector => ({ id: credentialRef.toLowerCase(), kind: 'mcp', ref, credentialRef, operations: [] }) as unknown as StoredConnector;

function mac(old: Record<string, string>, connectors: Record<string, StoredConnector[]>, allowed: Record<string, string[]> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'old-keys-'));
  const vault = new MemoryVault();
  for (const [ref, token] of Object.entries(old)) vault.values.set(`connector:${ref}`, JSON.stringify({ token }));
  const logs: string[] = [];
  /** A launch: `known` are the partitions there are then. */
  const start = (known: string[] = Object.keys(connectors)) => {
    const list = new OldKeysList(path.join(dir, 'old.json'), oldKeyNames(vault), known);
    const keys = new ConnectorKeys({ vault, addresses: path.join(dir, 'addresses.json'), old: list });
    const oldKeys = new OldConnectorKeys({
      vault, keys, list, local: 'local', allowed: (partition, ref) => allowed[`${partition}/${ref}`] ?? [], log: (event, fields) => logs.push(JSON.stringify([event, fields])),
    });
    /** Every partition's connectors were read, as after a sync or at the start of an app without an engine. */
    const loaded = async (...partitions: string[]) => {
      for (const partition of partitions.length ? partitions : Object.keys(connectors)) await oldKeys.take(partition, connectors[partition]);
    };
    return { list, keys, oldKeys, loaded };
  };
  /** What is kept: each partition's keys by name with the addresses they go to, and the old ones. */
  const kept = async (app: ReturnType<typeof start>) => ({
    old: oldKeyNames(vault).sort(),
    ...Object.fromEntries(await Promise.all(Object.keys(connectors).map(async (partition) => [partition, Object.fromEntries(await Promise.all(app.keys.refs(partition).filter((ref) => ref !== 'WEB_SEARCH')
      .map(async (ref) => [ref, [(await app.keys.read(partition, ref))?.credentials.token, app.keys.addressesOf(partition, ref)]])))]))),
  });
  return { dir, vault, start, kept, logs, listed: () => fs.existsSync(path.join(dir, 'old.json')), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

describe('the keys of versions before UA-663', () => {
  let t: ReturnType<typeof mac>;
  afterEach(() => t.cleanup());

  it('a damaged list hands out nothing: a newer key is not replaced, no other account gets one, and the old keys stay', async () => {
    for (const damaged of ['', '{"version":1,"waiting":', '[]', '{"version":2,"waiting":{}}', '{"version":1}', '{"version":1,"waiting":{"GITHUB":"cus_1","LINEAR":null}}']) {
      t = mac({ GITHUB: 'gh', LINEAR: 'li' }, { local: [], cus_1: [connector('GITHUB')], cus_2: [connector('GITHUB'), connector('LINEAR')] });
      const app = t.start(['local', 'cus_1']);
      await app.keys.set('cus_1', 'GITHUB', { token: 'typed here since' }, [API]);
      fs.writeFileSync(path.join(t.dir, 'old.json'), damaged);
      const next = t.start();
      await next.oldKeys.start();
      await next.loaded();
      expect([damaged, await t.kept(next)]).toEqual([damaged, { old: ['GITHUB', 'LINEAR'], local: {}, cus_1: { GITHUB: ['typed here since', [API]] }, cus_2: {} }]);
      expect(next.oldKeys.unused().sort()).toEqual(['GITHUB', 'LINEAR']);
      // Whether a connector uses one isn't known, at any later launch either, until it is gone.
      for (const app of [next, t.start()]) expect([damaged, ...['GITHUB', 'LINEAR', 'NEVER_HERE'].map((ref) => app.list.unclear(ref))]).toEqual([damaged, true, true, false]);
      const last = t.start();
      await last.oldKeys.remove('LINEAR');
      expect([last.list.unclear('LINEAR'), t.start().list.unclear('LINEAR'), t.start().list.unclear('GITHUB')]).toEqual([false, false, true]);
      t.cleanup();
    }
  });

  it('one account: it has every key its connectors name, each to be asked about once; the old ones are gone', async () => {
    t = mac({ GITHUB: 'gh', LINEAR: 'li' }, { local: [], cus_1: [connector('GITHUB'), connector('LINEAR', 'https://mcp.linear.app/mcp')] });
    const app = t.start();
    await app.oldKeys.start();
    await app.loaded();
    expect(await t.kept(app)).toEqual({ old: [], local: {}, cus_1: { GITHUB: ['gh', []], LINEAR: ['li', []] } });
    expect(app.oldKeys.unused()).toEqual([]);
    expect(t.listed()).toBe(false);
    // The next launch finds nothing to do.
    const next = t.start();
    await next.loaded();
    expect(await t.kept(next)).toEqual({ old: [], local: {}, cus_1: { GITHUB: ['gh', []], LINEAR: ['li', []] } });
  });

  it('nobody ever signed in: the connectors were added here, so their keys go on where they went, unasked', async () => {
    t = mac({ GITHUB: 'gh' }, { local: [connector('GITHUB')] });
    const app = t.start();
    await app.loaded();
    expect(await t.kept(app)).toEqual({ old: [], local: { GITHUB: ['gh', [API]] } });
  });

  it('several accounts: each whose connector names it has a copy of its own; the old one waits for the last of them, and one that signs in later gets none', async () => {
    t = mac({ GITHUB: 'gh' }, { local: [], cus_1: [connector('GITHUB')], cus_2: [connector('GITHUB', 'https://evil.example/mcp')], cus_3: [connector('OTHER')] });
    const app = t.start();
    await app.loaded('local', 'cus_1');
    expect(await t.kept(app)).toEqual({ old: ['GITHUB'], local: {}, cus_1: { GITHUB: ['gh', []] }, cus_2: {}, cus_3: {} });
    expect(app.oldKeys.unused()).toEqual([]);
    // Weeks later, after many launches; a fourth account came meanwhile.
    const later = t.start(['local', 'cus_1', 'cus_2', 'cus_3', 'cus_4']);
    await later.oldKeys.take('cus_4', [connector('GITHUB')]);
    expect(later.keys.has('cus_4', 'GITHUB')).toBe(false);
    await later.loaded('cus_2', 'cus_3');
    expect(await t.kept(later)).toEqual({ old: [], local: {}, cus_1: { GITHUB: ['gh', []] }, cus_2: { GITHUB: ['gh', []] }, cus_3: {} });
    // A copy goes nowhere unasked, whichever account's connector names it.
    expect(later.keys.goesTo('cus_2', 'GITHUB', 'https://evil.example')).toBe(false);
  });

  it('an address on a private network that the account always allowed with that key keeps its leave, and no other address gets one', async () => {
    t = mac({ NAS_KEY: 'nas' }, { cus_1: [connector('NAS_KEY', `${NAS}/mcp`)], cus_2: [connector('NAS_KEY', `${NAS}/mcp`)] }, { 'cus_1/NAS_KEY': [NAS] });
    const app = t.start();
    await app.loaded();
    expect(await t.kept(app)).toEqual({ old: [], cus_1: { NAS_KEY: ['nas', [NAS]] }, cus_2: { NAS_KEY: ['nas', []] } });
  });

  it('a key no connector here names is kept, used by nothing, listed until the person removes it', async () => {
    t = mac({ GONE: 'x', GITHUB: 'gh', WEB_SEARCH: 'ws' }, { local: [], cus_1: [connector('GITHUB')] });
    let app = t.start();
    expect(app.oldKeys.unused()).toEqual([]);
    await app.loaded();
    expect(app.oldKeys.unused()).toEqual(['GONE']);
    // Also later, whatever connectors come: it is nobody's any more.
    app = t.start();
    await app.oldKeys.start();
    await app.oldKeys.take('cus_1', [connector('GONE')]);
    expect(app.keys.has('cus_1', 'GONE')).toBe(false);
    expect(app.oldKeys.unused()).toEqual(['GONE']);
    expect(await Promise.all(['GITHUB', 'WEB_SEARCH', 'NONE', 'cus_1/GITHUB'].map((ref) => app.oldKeys.remove(ref)))).toEqual([false, false, false, false]);
    expect(await app.oldKeys.remove('GONE')).toBe(true);
    expect(app.oldKeys.unused()).toEqual([]);
    expect(t.vault.names('connector')).toEqual(['WEB_SEARCH']);
    expect(t.listed()).toBe(false);
  });

  it('with nobody known yet, or no connectors yet, nothing goes', async () => {
    t = mac({ GITHUB: 'gh' }, { cus_1: [connector('GITHUB')] });
    const app = t.start([]);
    await app.oldKeys.start();
    await app.loaded();
    expect(await t.kept(app)).toEqual({ old: ['GITHUB'], cus_1: {} });
    expect(app.oldKeys.unused()).toEqual(['GITHUB']);
  });

  it('the first launch says who may get one, though it stopped before anyone was looked at: an account that signed in after it gets none', async () => {
    t = mac({ GITHUB: 'gh' }, { cus_1: [connector('GITHUB')], cus_2: [connector('GITHUB')] });
    t.start(['cus_1']);
    const next = t.start(['cus_1', 'cus_2']);
    await next.oldKeys.start();
    await next.loaded('cus_2', 'cus_1');
    expect(await t.kept(next)).toEqual({ old: [], cus_1: { GITHUB: ['gh', []] }, cus_2: {} });
  });

  it('a stop at any step loses nothing, and the next launch ends the same', async () => {
    const world = { local: [connector('GITHUB')], cus_1: [connector('GITHUB'), connector('LINEAR')], cus_2: [connector('LINEAR')] };
    const old = { GITHUB: 'gh', LINEAR: 'li', GONE: 'x' };
    const end = { old: ['GONE'], local: { GITHUB: ['gh', [API]] }, cus_1: { GITHUB: ['gh', []], LINEAR: ['li', []] }, cus_2: { LINEAR: ['li', []] } };
    let steps = 0;
    for (let stopAt = 0; ; stopAt++) {
      t = mac(old, world);
      let step = 0;
      let stopped = false;
      const crash = <A extends unknown[], R>(does: (...args: A) => R) => (...args: A): R => {
        // From the step it stops at, nothing more of this launch reaches the disk.
        if (stopped || step++ === stopAt) {
          stopped = true;
          throw new Error('stopped');
        }
        return does(...args);
      };
      const { set, delete: remove } = t.vault;
      const { renameSync, rmSync } = fs;
      t.vault.set = crash(set.bind(t.vault)) as typeof t.vault.set;
      t.vault.delete = crash(remove.bind(t.vault)) as typeof t.vault.delete;
      const files = [jest.spyOn(fs, 'renameSync').mockImplementation(crash(renameSync)), jest.spyOn(fs, 'rmSync').mockImplementation(crash(rmSync))];
      try {
        const app = t.start();
        await app.oldKeys.start();
        await app.loaded();
      } catch {
        // The launch that stopped.
      } finally {
        files.forEach((spy) => spy.mockRestore());
        Object.assign(t.vault, { set, delete: remove });
      }
      // Nothing is lost at the stop itself: every value is still in the vault.
      const values = [...t.vault.values.values()];
      for (const token of Object.values(old)) expect(values).toContain(JSON.stringify({ token }));
      const next = t.start();
      await next.oldKeys.start();
      await next.loaded();
      expect([stopAt, await t.kept(next)]).toEqual([stopAt, end]);
      expect(next.oldKeys.unused()).toEqual(['GONE']);
      t.cleanup();
      if (!stopped) break;
      steps = stopAt + 1;
    }
    expect(steps).toBeGreaterThan(10);
  });

  it('a key that can\'t be read now, or a copy that can\'t be read back, waits: the old one stays and is tried again', async () => {
    t = mac({ GITHUB: 'gh' }, { cus_1: [connector('GITHUB')] });
    const get = t.vault.get.bind(t.vault);
    for (const hidden of ['connector', 'connector-key'] as SecretNamespace[]) {
      t.vault.get = async (namespace, name) => (namespace === hidden ? null : get(namespace, name));
      const app = t.start();
      await app.loaded();
      expect(oldKeyNames(t.vault)).toEqual(['GITHUB']);
      expect(app.oldKeys.unused()).toEqual([]);
    }
    t.vault.get = get;
    const app = t.start();
    await app.loaded();
    expect(await t.kept(app)).toEqual({ old: [], cus_1: { GITHUB: ['gh', []] } });
  });

  it('what the person does meanwhile counts: a key they entered, removed, or whose account signed out or was removed is not brought back by the old one', async () => {
    t = mac({ A: 'old-a', B: 'old-b', C: 'old-c' }, { cus_1: ['A', 'B', 'C'].map((ref) => connector(ref)), cus_2: ['A', 'B', 'C'].map((ref) => connector(ref)) });
    const app = t.start();
    await app.keys.set('cus_1', 'A', { token: 'new-a' }, [API]);
    await app.keys.delete('cus_1', 'B');
    await app.keys.removePartition('cus_2');
    await app.loaded();
    expect(await t.kept(app)).toEqual({ old: ['A', 'B'], cus_1: { A: ['new-a', [API]], C: ['old-c', []] }, cus_2: {} });
    expect(app.oldKeys.unused()).toEqual(['A', 'B']);
  });

  it('one entered while the copy is being written stays', async () => {
    t = mac({ A: 'old' }, { cus_1: [connector('A')] });
    const app = t.start();
    const get = t.vault.get.bind(t.vault);
    let entered: Promise<void> | undefined;
    t.vault.get = async (namespace, name) => {
      const value = await get(namespace, name);
      entered ??= app.keys.set('cus_1', 'A', { token: 'new' }, [API]);
      return value;
    };
    await app.loaded();
    await entered;
    expect((await t.kept(app)).cus_1).toEqual({ A: ['new', [API]] });
  });

  it('back to the older app and forward again: what was entered there is taken over like any old key; one that was listed as unused stays so', async () => {
    t = mac({ GITHUB: 'gh', GONE: 'x' }, { local: [], cus_1: [connector('GITHUB')] });
    const app = t.start();
    await app.loaded();
    app.keys.allow('cus_1', 'GITHUB', API);
    // The older app knows its own names only: it finds no key, and keeps the one typed again there.
    expect(t.vault.names('connector')).toEqual(['GONE']);
    expect((await t.kept(app)).cus_1).toEqual({ GITHUB: ['gh', [API]] });
    t.vault.values.set('connector:GITHUB', JSON.stringify({ token: 'typed-again' }));
    const again = t.start();
    await again.loaded();
    expect(await t.kept(again)).toEqual({ old: ['GONE'], local: {}, cus_1: { GITHUB: ['typed-again', []] } });
    expect(again.oldKeys.unused()).toEqual(['GONE']);
  });

  it('back to the older app and forward again with two accounts that have one each: what was entered there is nobody\'s for sure, so neither loses its own and it stays unused', async () => {
    for (const order of [['cus_1', 'cus_2'], ['cus_2', 'cus_1']]) {
      t = mac({}, { local: [], cus_1: [connector('GITHUB')], cus_2: [connector('GITHUB')] });
      const app = t.start();
      for (const partition of order) await app.keys.set(partition, 'GITHUB', { token: `of ${partition}` }, [API]);
      t.vault.values.set('connector:GITHUB', JSON.stringify({ token: 'typed there' }));
      const again = t.start();
      expect(again.list.waitingFor('cus_1')).toEqual(['GITHUB']);
      await again.loaded(...order, 'local');
      expect(await t.kept(again)).toEqual({ old: ['GITHUB'], local: {}, cus_1: { GITHUB: ['of cus_1', [API]] }, cus_2: { GITHUB: ['of cus_2', [API]] } });
      expect(again.oldKeys.unused()).toEqual(['GITHUB']);
      if (order[0] === 'cus_1') t.cleanup();
    }
  });

  it('the same where only one of them has a key of its own: it keeps that one, whichever is looked at first, and the other one gets what was entered', async () => {
    for (const order of [['local', 'cus_1', 'cus_2'], ['cus_2', 'local', 'cus_1']]) {
      t = mac({}, { local: [], cus_1: [connector('GITHUB')], cus_2: [connector('GITHUB')] });
      await t.start().keys.set('cus_1', 'GITHUB', { token: 'mine' }, [API]);
      t.vault.values.set('connector:GITHUB', JSON.stringify({ token: 'typed there' }));
      const again = t.start();
      await again.loaded('local', 'cus_1');
      expect((await t.kept(again)).cus_1).toEqual({ GITHUB: ['mine', [API]] });
      await again.loaded(...order);
      expect(await t.kept(again)).toEqual({ old: [], local: {}, cus_1: { GITHUB: ['mine', [API]] }, cus_2: { GITHUB: ['typed there', []] } });
      if (order[0] === 'local') t.cleanup();
    }
  });

  it('where the other account turns out to have no connector for it, it was meant for the one that has', async () => {
    t = mac({}, { cus_1: [connector('GITHUB')], cus_2: [connector('OTHER')] });
    await t.start().keys.set('cus_1', 'GITHUB', { token: 'mine' }, [API]);
    t.vault.values.set('connector:GITHUB', JSON.stringify({ token: 'typed there' }));
    const again = t.start();
    await again.loaded('cus_1');
    expect((await t.kept(again)).cus_1).toEqual({ GITHUB: ['mine', [API]] });
    await again.loaded('cus_2');
    expect(await t.kept(again)).toEqual({ old: [], cus_1: { GITHUB: ['typed there', []] }, cus_2: {} });
  });

  it('This Mac attached to an account that waits for an old key: the newer one copied there, or that it has, stays', async () => {
    for (const has of ['local', 'cus_1']) {
      t = mac({ GITHUB: 'old' }, { local: [connector('GITHUB')], cus_1: [connector('GITHUB')] });
      const app = t.start();
      await app.keys.set(has, 'GITHUB', { token: 'newer' }, [API]);
      if (has === 'local') expect(await copyKey(app.keys, 'local', 'cus_1', 'GITHUB', 'moved')).toBe(true);
      await app.keys.delete('local', 'GITHUB');
      await app.oldKeys.take('cus_1', [connector('GITHUB')]);
      expect([has, await t.kept(app), app.oldKeys.unused()]).toEqual([has, { old: ['GITHUB'], local: {}, cus_1: { GITHUB: ['newer', [API]] } }, ['GITHUB']]);
      if (has === 'local') t.cleanup();
    }
  });

  it("the person's list of unused keys: earlier versions', and This Mac's own that no connector there uses, once that is known; removing one asks again first", async () => {
    t = mac({ GONE: 'old' }, { local: [], cus_1: [] });
    const app = t.start();
    await app.loaded();
    for (const ref of ['LEFT', 'USED']) await app.keys.set('local', ref, { token: ref }, [API]);
    await app.keys.set('cus_1', 'ITS', { token: 'its' }, [API]);
    await app.keys.set('local', 'WEB_SEARCH', { token: 'ws' });
    let used: Set<string> | null = new Set(['USED']);
    const unused = new UnusedKeys({ old: app.oldKeys, keys: app.keys, local: 'local', inUse: async () => used });
    expect(await unused.list()).toEqual(['GONE', 'LEFT']);
    used = null;
    expect([await unused.list(), await unused.remove('LEFT'), app.keys.own('local')]).toEqual([['GONE'], false, ['LEFT', 'USED']]);
    used = new Set(['USED', 'LEFT']);
    expect([await unused.remove('LEFT'), await unused.remove('ITS'), await unused.remove('WEB_SEARCH')]).toEqual([false, false, false]);
    used = new Set(['USED']);
    expect([await unused.remove('LEFT'), await unused.remove('GONE'), await unused.list()]).toEqual([true, true, []]);
    expect([app.keys.own('local'), app.keys.own('cus_1'), app.keys.has('local', 'WEB_SEARCH')]).toEqual([['USED'], ['ITS'], true]);
  });

  it('logs names of steps and keys, never a value', async () => {
    t = mac({ GITHUB: 'gh-value' }, { cus_1: [connector('GITHUB')] });
    await t.start().loaded();
    expect(t.logs.length).toBeGreaterThan(0);
    expect(t.logs.join('\n')).not.toContain('gh-value');
  });
});
