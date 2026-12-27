import fs from 'fs';
import os from 'os';
import path from 'path';
import type { HostIdentity } from '../../src/facade/types';
import { removeAccountKeys } from '../../src/main/devices';
import type { ConfirmRequest } from '../../src/main/jobDialogs';
import { named } from '../../src/main/page';
import { AskedSignOut, KEYS_LEAVING_WAIT_MS, type KeysLeaving, keysLeaving, NOT_CONFIRMED, toTypeAgain } from '../../src/main/signOut';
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
    connectorKeysInCloud: jest.fn(async (): Promise<((ref: string) => boolean) | null> => (ref) => CLOUD_REFS.includes(ref)),
    vendorKeysInCloud: jest.fn(async (): Promise<typeof CLOUD_VENDORS | null> => CLOUD_VENDORS),
  };
  const who = { identity };
  const asked: ConfirmRequest[] = [];
  const signOut = jest.fn(async () => ({ keysRemoved: await removeAccountKeys({ vault, connectorKeys: keys }, 'cus_1') }));
  const log = jest.fn();
  const finishAttach = jest.fn(async () => undefined);
  const sign = new AskedSignOut({
    identity: () => who.identity,
    finishAttach,
    keysLeaving: (partition) => keysLeaving(deps, partition, 50),
    confirm: async (request) => {
      asked.push(request);
      if (answer instanceof Error) throw answer;
      return answer;
    },
    signOut,
    log,
  });
  return { vault, keys, deps, who, asked, signOut, finishAttach, log, sign };
}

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

  it('finishes a "Sync this Mac" that stopped before it asks, so that the keys it moves are in the question; one that can\'t be finished holds up nothing', async () => {
    const t = await mac({ mode: 'signedIn', user: { id: 'cus_3', name: 'Bo' } });
    t.finishAttach.mockImplementationOnce(async () => void (await t.keys.set('cus_3', 'WIKI', { token: 'x' })));
    await t.sign.run();
    expect(t.asked.map((request) => request.details)).toEqual([['WIKI']]);
    for (const finish of [() => Promise.reject(new Error('the Keychain is locked')), () => new Promise<undefined>(() => undefined)]) {
      const stuck = await mac();
      stuck.finishAttach.mockImplementationOnce(finish);
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      try {
        const run = stuck.sign.run();
        await jest.advanceTimersByTimeAsync(KEYS_LEAVING_WAIT_MS);
        await run;
      } finally {
        jest.useRealTimers();
      }
      expect(stuck.signOut).toHaveBeenCalledTimes(1);
    }
    const local = await mac(LOCAL);
    await local.sign.run();
    expect(local.finishAttach).not.toHaveBeenCalled();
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
    expect(await keysLeaving(t.deps, 'cus_1', 20)).toEqual({ keys: 4, onlyHere: [], unclear: ['GITHUB', 'LINEAR', 'OpenAI', 'Anthropic'] });
    t.deps.vendorKeysInCloud.mockRejectedValueOnce(new Error('the engine is gone'));
    expect(await keysLeaving(t.deps, 'cus_1', 20)).toEqual({ keys: 4, onlyHere: ['GITHUB'], unclear: ['OpenAI', 'Anthropic'] });
  });

  it("counts an earlier version's keys too: those the account gets while its connectors are read, and those it still waits for", async () => {
    const vault = new MemoryVault();
    for (const ref of ['GITHUB', 'WIKI', 'NOTION']) await vault.set('connector', ref, JSON.stringify({ token: ref }));
    const list = new OldKeysList(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sign-out-')), 'old.json'), oldKeyNames(vault), ['local', 'cus_1']);
    const keys = connectorKeys(vault, list);
    const old = new OldConnectorKeys({ vault, keys, list, local: 'local', allowed: () => [], log: () => undefined });
    const connectors = [{ id: 'github', kind: 'mcp', ref: 'https://api.github.com/mcp', credentialRef: 'GITHUB', operations: [] }, { id: 'wiki', kind: 'mcp', ref: 'https://wiki.example/mcp', credentialRef: 'WIKI', operations: [] }] as unknown as StoredConnector[];
    const deps = (read: () => Promise<((ref: string) => boolean) | null>) => ({ keys: { vault, connectorKeys: keys }, oldKeys: list, connectorKeysInCloud: read, vendorKeysInCloud: async () => [] });
    // The account's connectors can't be read: whether it uses any of the three isn't known.
    expect(await keysLeaving(deps(async () => null), 'cus_1', 20)).toEqual({ keys: 3, onlyHere: [], unclear: ['GITHUB', 'WIKI', 'NOTION'] });
    // They can: two of the keys are the account's now, and one is no key of it.
    const read = async () => {
      await old.take('cus_1', connectors);
      return (ref: string) => ref === 'WIKI';
    };
    expect(await keysLeaving(deps(read), 'cus_1', 1_000)).toEqual({ keys: 2, onlyHere: ['GITHUB'], unclear: [] });
    expect(await keysLeaving(deps(read), 'cus_2', 1_000)).toEqual({ keys: 0, onlyHere: [], unclear: [] });
  });

  it.each<[number, number, number, string]>([
    [1, 0, 0, ''],
    [1, 1, 0, ' It is only on this Mac, so you have to type it again.'],
    [2, 2, 0, ' They are only on this Mac, so you have to type them again.'],
    [3, 1, 0, ' 1 of them is only on this Mac, so you have to type it again.'],
    [1, 0, 1, " This Mac can't tell now whether your account has a copy of it. A key it has no copy of has to be typed again."],
    [3, 1, 2, " 1 of them is only on this Mac, so you have to type it again. This Mac can't tell now whether your account has a copy of 2 of them. A key it has no copy of has to be typed again."],
  ])('of %i keys, %i only here and %i unclear', (keys, only, unclear, message) => {
    const leaving: KeysLeaving = { keys, onlyHere: Array(only).fill('A'), unclear: Array(unclear).fill('B') };
    expect(toTypeAgain(leaving)).toEqual({ message, ...((only || unclear) && { details: [...leaving.onlyHere, ...leaving.unclear] }) });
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
    expect(main).toContain('(credentialRef) => keyUploader()?.cloudHasThis(partition, credentialRef) ?? false;');
    expect(main).toMatch(/const signOut = new AskedSignOut\(\{[^}]*confirm: \(request\) => dialogs\.confirm\(request\),\s+signOut: \(\) => identityService\.signOut\(\),/);
  });
});
