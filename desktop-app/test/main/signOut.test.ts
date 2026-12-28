import fs from 'fs';
import os from 'os';
import path from 'path';
import type { HostIdentity } from '../../src/facade/types';
import type { VendorKeysInCloud } from '../../src/engine/partitions';
import { removeAccountKeys } from '../../src/main/devices';
import type { ConfirmRequest } from '../../src/main/jobDialogs';
import { named } from '../../src/main/page';
import { AskedSignOut, type KeyLeaving, keysLeaving, NOT_CONFIRMED, toTypeAgain } from '../../src/main/signOut';
import { MemoryVault } from '../../src/runner/secrets';
import { connectorKeys } from '../helpers/connectorKeys';
import { OldConnectorKeys, oldKeyNames, OldKeysList } from '../../src/connectors/oldKeys';
import type { StoredConnector } from '../../src/store/buildStore';

const ACCOUNT: HostIdentity = { mode: 'signedIn', user: { id: 'cus_1', name: 'Neel K' } };
const LOCAL: HostIdentity = { mode: 'local', user: { id: 'local', name: 'This Mac' } };
const CLOUD_REFS = ['LINEAR'];
const CLOUD_VENDORS = [{ namespace: 'llm' as const, vendor: 'openai' }];

/** This Mac with four keys of the account, two of them in the cloud too, and keys of others. */
async function mac(identity: HostIdentity = ACCOUNT, answer: boolean | Error | Promise<boolean> = true) {
  const vault = new MemoryVault();
  const keys = connectorKeys(vault);
  for (const [partition, ref] of [['cus_1', 'GITHUB'], ['cus_1', 'LINEAR'], ['cus_2', 'STRIPE'], ['local', 'NOTION']]) await keys.set(partition, ref, { token: 'x' });
  for (const vendor of ['openai', 'anthropic']) await vault.set('llm', `cus_1/${vendor}`, 'sk');
  await vault.set('llm', 'cus_2/openai', 'sk');
  const deps = {
    keys: { vault, connectorKeys: keys },
    oldKeys: { waitingFor: (_partition: string): string[] => [] },
    connectorKeysInCloud: jest.fn(async (): Promise<((ref: string) => boolean | null) | null> => (ref) => CLOUD_REFS.includes(ref)),
    vendorKeysInCloud: jest.fn(async (): Promise<VendorKeysInCloud | null> => ({ keys: CLOUD_VENDORS, answered: true })),
  };
  const who = { identity };
  const asked: ConfirmRequest[] = [];
  /** What happens while the first question is open, the second, and so on. */
  const during: (() => Promise<unknown>)[] = [];
  const signOut = jest.fn(async () => ({ keysRemoved: await removeAccountKeys({ vault, connectorKeys: keys }, 'cus_1') }));
  const log = jest.fn();
  /** A "Sync this Mac" that runs, if one does. */
  const attach = { running: Promise.resolve() as Promise<unknown> };
  const waits = jest.fn();
  const sign = new AskedSignOut({
    identity: () => who.identity,
    apart: async (step) => { await attach.running; return step(); },
    waits,
    keysLeaving: (partition) => keysLeaving(deps, partition, 50),
    confirm: async (request) => {
      asked.push(request);
      await during[asked.length - 1]?.();
      if (answer instanceof Error) throw answer;
      return answer;
    },
    signOut,
    log,
  });
  return { vault, keys, deps, who, asked, signOut, attach, waits, during, log, sign };
}

/** Each key by its name, and whether the cloud has it. */
const told = (leaving: KeyLeaving[]) => Object.fromEntries(leaving.map(({ name, inCloud }) => [name, inCloud]));

describe('every sign-out the person starts (UA-663)', () => {
  it('says which keys are only on this Mac, and deletes them only after a yes', async () => {
    const yes = await mac();
    expect(await yes.sign.run()).toEqual({ keysRemoved: 4 });
    expect(yes.asked).toEqual([{
      title: `Sign out of ${named('Neel K')}?`,
      message: "The account's data stays on this Mac, but the 4 keys this Mac keeps for the account are deleted from it. 2 of them are only on this Mac, so you have to type them again.",
      details: ['GITHUB', 'Anthropic'],
      action: 'Sign Out',
    }]);
    // The names are for the person, not for the log.
    expect(JSON.stringify(yes.log.mock.calls)).not.toMatch(/GITHUB|Anthropic/);
    expect(yes.log).toHaveBeenCalledWith('sign-out confirmed', { keys: 4, onlyHere: 2, unclear: 0 });

    for (const answer of [false, new Error('window gone')]) {
      const no = await mac({ ...ACCOUNT, mode: 'cached' } as HostIdentity, answer);
      await expect(no.sign.run()).rejects.toThrow(NOT_CONFIRMED);
      expect(no.signOut).not.toHaveBeenCalled();
      expect([no.keys.own('cus_1'), no.vault.names('llm')]).toEqual([['GITHUB', 'LINEAR'], ['cus_1/openai', 'cus_1/anthropic', 'cus_2/openai']]);
    }
  });

  it('waits for a "Sync this Mac" that runs, so that the keys it brings are in the question', async () => {
    const t = await mac({ mode: 'signedIn', user: { id: 'cus_3', name: 'Bo' } });
    let end!: () => void;
    t.attach.running = new Promise<void>((resolve) => { end = resolve; });
    const out = t.sign.run();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect([t.asked, t.signOut.mock.calls.length]).toEqual([[], 0]);
    // The person hears of it at once, and once.
    void t.sign.run();
    expect(t.waits).toHaveBeenCalledTimes(1);
    await t.keys.set('cus_3', 'WIKI', { token: 'x' });
    end();
    await out;
    expect(t.asked.map((request) => request.details)).toEqual([['WIKI']]);
  });

  it('counts again after the yes: a key that came while the question was open, or that has to be typed again only since, is asked about before any is deleted', async () => {
    const t = await mac();
    t.during.push(() => t.keys.set('cus_1', 'WIKI', { token: 'x' }), async () => {
      expect(t.signOut).not.toHaveBeenCalled();
      // One the cloud had, typed again here: it no longer has this one.
      t.deps.connectorKeysInCloud.mockImplementation(async () => () => false);
    });
    expect(await t.sign.run()).toEqual({ keysRemoved: 5 });
    expect(t.asked.map((request) => request.details)).toEqual([['GITHUB', 'Anthropic'], ['GITHUB', 'WIKI', 'Anthropic'], ['GITHUB', 'LINEAR', 'WIKI', 'Anthropic']]);

    // No to the second question keeps them all; fewer keys than were named, or one of them gone up since, needs none.
    const no = await mac(ACCOUNT, true);
    no.during.push(() => no.keys.set('cus_1', 'WIKI', { token: 'x' }), () => Promise.reject(new Error('window gone')));
    await expect(no.sign.run()).rejects.toThrow(NOT_CONFIRMED);
    expect([no.signOut.mock.calls.length, no.keys.own('cus_1')]).toEqual([0, ['GITHUB', 'LINEAR', 'WIKI']]);
    const fewer = await mac();
    fewer.during.push(async () => { await fewer.keys.delete('cus_1', 'LINEAR'); fewer.deps.connectorKeysInCloud.mockImplementation(async () => () => true); });
    await fewer.sign.run();
    expect([fewer.asked.length, fewer.signOut.mock.calls.length]).toEqual([1, 1]);
  });

  it('signs out nobody else: another account that is in use by the time the keys were counted stays, though nothing was asked', async () => {
    const t = await mac({ mode: 'signedIn', user: { id: 'cus_3', name: 'Bo' } });
    t.deps.oldKeys.waitingFor = () => { t.who.identity = ACCOUNT; return []; };
    await expect(t.sign.run()).rejects.toThrow(NOT_CONFIRMED);
    expect([t.asked, t.signOut.mock.calls.length]).toEqual([[], 0]);
  });

  it('asks nothing where no key goes: an account without one, or This Mac', async () => {
    const none = await mac({ mode: 'signedIn', user: { id: 'cus_3', name: 'Bo' } }, false);
    await none.sign.run();
    const local = await mac(LOCAL, false);
    await local.sign.run();
    expect([none.asked, none.signOut.mock.calls.length, none.deps.vendorKeysInCloud.mock.calls.length, local.asked, local.signOut.mock.calls.length]).toEqual([[], 1, 0, [], 1]);
  });

  it('asks once, however often it is pressed, and the answer holds for the account it was about', async () => {
    let answer!: (yes: boolean) => void;
    const t = await mac(ACCOUNT, new Promise<boolean>((resolve) => { answer = resolve; }));
    const both = [t.sign.run(), t.sign.run()].map((run) => run.catch((error: Error) => error.message));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(t.asked).toHaveLength(1);
    // Another account signed in while the question was open.
    t.who.identity = { mode: 'signedIn', user: { id: 'cus_2', name: 'Bo' } };
    answer(true);
    expect(await Promise.all(both)).toEqual([NOT_CONFIRMED, NOT_CONFIRMED]);
    expect(t.signOut).not.toHaveBeenCalled();
    // The next press asks anew.
    t.who.identity = ACCOUNT;
    await t.sign.run();
    expect([t.asked.length, t.signOut.mock.calls.length]).toEqual([2, 1]);
  });

  it("where this Mac can't tell what the cloud has, or not in time, it says so", async () => {
    const t = await mac();
    t.deps.connectorKeysInCloud.mockResolvedValueOnce(null);
    t.deps.vendorKeysInCloud.mockReturnValueOnce(new Promise(() => undefined));
    expect(told(await keysLeaving(t.deps, 'cus_1', 20))).toEqual({ GITHUB: null, LINEAR: null, OpenAI: null, Anthropic: null });
    t.deps.vendorKeysInCloud.mockRejectedValueOnce(new Error('the engine is gone'));
    expect(told(await keysLeaving(t.deps, 'cus_1', 20))).toEqual({ GITHUB: false, LINEAR: true, OpenAI: null, Anthropic: null });
    // A key the released app kept, where the cloud has one: this may be another one.
    t.deps.connectorKeysInCloud.mockResolvedValueOnce((ref) => (ref === 'LINEAR' ? null : false));
    expect(told(await keysLeaving(t.deps, 'cus_1', 20))).toEqual({ GITHUB: false, LINEAR: null, OpenAI: true, Anthropic: false });
    // The cloud wasn't asked, or didn't answer: a copy this Mac knows of is one, and of the others it can't tell.
    for (const answered of [false, null]) {
      t.deps.vendorKeysInCloud.mockResolvedValueOnce({ keys: CLOUD_VENDORS, answered });
      expect(told(await keysLeaving(t.deps, 'cus_1', 20))).toEqual({ GITHUB: false, LINEAR: true, OpenAI: true, Anthropic: null });
    }
  });

  it("counts an earlier version's keys too: those the account gets while its connectors are read, and those it still waits for", async () => {
    const vault = new MemoryVault();
    for (const ref of ['GITHUB', 'WIKI', 'NOTION']) await vault.set('connector', ref, JSON.stringify({ token: ref }));
    const list = new OldKeysList(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sign-out-')), 'old.json'), oldKeyNames(vault), ['local', 'cus_1']);
    const keys = connectorKeys(vault, list);
    const old = new OldConnectorKeys({ vault, keys, list, local: 'local', allowed: () => [], log: () => undefined });
    const connectors = [{ id: 'github', kind: 'mcp', ref: 'https://api.github.com/mcp', credentialRef: 'GITHUB', operations: [] }, { id: 'wiki', kind: 'mcp', ref: 'https://wiki.example/mcp', credentialRef: 'WIKI', operations: [] }] as unknown as StoredConnector[];
    const deps = (read: () => Promise<((ref: string) => boolean) | null>) => ({ keys: { vault, connectorKeys: keys }, oldKeys: list, connectorKeysInCloud: read, vendorKeysInCloud: async () => ({ keys: [], answered: true }) });
    // The account's connectors can't be read: whether it uses any of the three isn't known.
    expect(told(await keysLeaving(deps(async () => null), 'cus_1', 20))).toEqual({ GITHUB: null, WIKI: null, NOTION: null });
    // They can, but the keys can't yet be handed out: the cloud may have another one by the name of one that waits.
    expect(told(await keysLeaving(deps(async () => (ref) => ref === 'WIKI'), 'cus_1', 1_000))).toEqual({ GITHUB: false, WIKI: null, NOTION: false });
    // They are: two of the keys are the account's now, and one is no key of it.
    const read = async () => {
      await old.take('cus_1', connectors);
      return (ref: string) => ref === 'WIKI';
    };
    expect(told(await keysLeaving(deps(read), 'cus_1', 1_000))).toEqual({ GITHUB: false, WIKI: true });
    expect(await keysLeaving(deps(read), 'cus_2', 1_000)).toEqual([]);
  });

  it.each<[number, number, number, string]>([
    [1, 0, 0, ''],
    [1, 1, 0, ' It is only on this Mac, so you have to type it again.'],
    [2, 2, 0, ' They are only on this Mac, so you have to type them again.'],
    [3, 1, 0, ' 1 of them is only on this Mac, so you have to type it again.'],
    [1, 0, 1, " This Mac can't tell now whether your account has a copy of it. A key it has no copy of has to be typed again."],
    [3, 1, 2, " 1 of them is only on this Mac, so you have to type it again. This Mac can't tell now whether your account has a copy of 2 of them. A key it has no copy of has to be typed again."],
  ])('of %i keys, %i only here and %i unclear', (keys, only, unclear, message) => {
    const leaving = Array.from({ length: keys }, (_, i): KeyLeaving => ({ id: String(i), name: i < only ? 'A' : i < only + unclear ? 'B' : 'C', inCloud: i < only ? false : i < only + unclear ? null : true }));
    expect(toTypeAgain(leaving)).toEqual({ message, ...((only || unclear) && { details: [...Array(only).fill('A'), ...Array(unclear).fill('B')] }) });
  });

  it('main.ts signs out for the menus and the page through it alone', () => {
    const main = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'main.ts'), 'utf8');
    expect(main).toContain('signOut: () => void askedSignOut?.run().catch(() => undefined),');
    expect(main).toMatch(/signIn: \(\) => identityService\.signIn\(\),\s+signOut,\s+\},/);
    // The others: the question's own yes, the removal of an account's data, which asked already (both engines), and the end-to-end tests' stub page.
    const direct = main.split('\n').filter((line) => /\b(identityService|service|identity)\??\.signOut\(\)/.test(line)).map((line) => line.trim());
    expect(direct).toEqual([
      'signOut: async () => void (await identityService.signOut()),',
      'signOut: () => identityService.signOut(),',
      'signOut: () => identityService.signOut(),',
      'signedOut: () => void identityService.signOut(),',
    ]);
    expect(main).toMatch(/const accountKeysLeaving = \(account: string\) => keysLeaving\(\{\s+keys: accountKeys\(\),\s+oldKeys: oldKeysList,/);
    expect(main).toContain('null : (credentialRef) => uploader.cloudHasThis(partition, credentialRef);');
    // Both that delete the keys wait for a Sync, and none begins before they ended.
    expect(main).toContain('const apart = <T>(step: () => Promise<T>): Promise<T> => localAttach()?.apart(step) ?? step();');
    expect(main).toMatch(/keysLeaving: accountKeysLeaving,\s+apart,\s+sync: syncBridge,/);
    expect(main).toMatch(/const signOut = new AskedSignOut\(\{\s+identity: \(\) => identityService\.state,\s+apart,\s+waits: [^\n]+\s+keysLeaving: accountKeysLeaving,\s+confirm: \(request\) => dialogs\.confirm\(request\),\s+signOut: \(\) => identityService\.signOut\(\),/);
  });
});
