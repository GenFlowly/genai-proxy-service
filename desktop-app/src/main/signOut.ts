import type { ConnectorKeys } from '../connectors/keys';
import type { OldKeysList } from '../connectors/oldKeys';
import type { VendorKeysInCloud } from '../engine/partitions';
import type { HostIdentity } from '../facade/types';
import type { LogFields } from '../runner/log';
import { type Secrets, vendorKeyLabel, vendorKeysOf } from '../runner/secrets';
import type { Partition } from '../store/buildStore';
import type { SignOutEffects } from './identity';
import type { ConfirmRequest } from './jobDialogs';
import { named } from './page';

/** What the page hears when the person said no in the Mac app's own window. */
export const NOT_CONFIRMED = 'Not done: it was cancelled on this Mac.';

/** One of the account's keys that are deleted from this Mac with a sign-out or with its data. */
export interface KeyLeaving {
  id: string;
  name: string;
  /** Whether the cloud has a copy: one without has to be typed again. Null while this Mac can't tell. */
  inCloud: boolean | null;
}

export interface KeysLeavingDeps {
  keys: { vault: Pick<Secrets, 'names'>; connectorKeys: Pick<ConnectorKeys, 'own'> };
  /** An earlier version's keys: one that waits for the account is never its own once it is signed out. */
  oldKeys: Pick<OldKeysList, 'waitingFor'>;
  /** Whether the cloud has the partition's connector key, once its connectors were read; null when that can't be told. */
  connectorKeysInCloud(partition: Partition): Promise<((credentialRef: string) => boolean | null) | null>;
  /** The partition's vendor keys the cloud has a copy of; null when that can't be told. */
  vendorKeysInCloud(partition: Partition): Promise<VendorKeysInCloud | null>;
}

/** How long the question waits to hear what the cloud has. */
export const KEYS_LEAVING_WAIT_MS = 3_000;

const within = <T>(ms: number, asked: Promise<T | null>): Promise<T | null> => {
  let timer: NodeJS.Timeout;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  return Promise.race([asked.catch(() => null), late]).finally(() => clearTimeout(timer));
};

export async function keysLeaving(deps: KeysLeavingDeps, partition: Partition, waitMs = KEYS_LEAVING_WAIT_MS): Promise<KeyLeaving[]> {
  const { keys: { vault, connectorKeys }, oldKeys } = deps;
  const refsOf = () => [...new Set([...connectorKeys.own(partition), ...oldKeys.waitingFor(partition)])];
  if (!refsOf().length && !vendorKeysOf(vault, partition).length) return [];
  const [connectors, vendors] = await Promise.all([within(waitMs, deps.connectorKeysInCloud(partition)), within(waitMs, deps.vendorKeysInCloud(partition))]);
  // Listed only now: the read gives the account the earlier version's keys that its connectors use.
  const own = new Set(connectorKeys.own(partition));
  const known = new Set(vendors?.keys.map(({ namespace, vendor }) => `${namespace}/${vendor}`));
  return [
    ...refsOf().map((ref) => {
      const inCloud = connectors && connectors(ref);
      // Of one that still waits, the cloud may have another one by that name.
      return { id: `connector/${ref}`, name: ref, inCloud: inCloud && !own.has(ref) ? null : inCloud };
    }),
    ...vendorKeysOf(vault, partition).map(({ namespace, vendor }) => ({ id: `${namespace}/${vendor}`, name: vendorKeyLabel(namespace, vendor), inCloud: known.has(`${namespace}/${vendor}`) || (vendors?.answered ? false : null) })),
  ];
}

/** Whether a question that named `named` covers `now`: every key is among them, and each that has to be typed again was said to be. */
export const allNamed = (named: readonly KeyLeaving[], now: readonly KeyLeaving[]): boolean =>
  now.every((key) => named.some(({ id, inCloud }) => id === key.id && (inCloud !== true || key.inCloud === true)));

/**
 * Asks about the account's keys that go, until the question that got a yes named every one that is
 * there by then, and each that has to be typed again as one. `ask` throws when the answer is no.
 */
async function askedAboutKeys(leaving: () => Promise<KeyLeaving[]>, asked: readonly KeyLeaving[] | null, ask: (keys: readonly KeyLeaving[]) => Promise<void>): Promise<void> {
  for (let named = asked; ;) {
    const now = await leaving();
    if (named && allNamed(named, now)) return;
    await ask(now);
    named = now;
  }
}

/** What a question that deletes the keys ends with: how many have to be typed again, and their names for its `details`. */
export function toTypeAgain(leaving: readonly KeyLeaving[]): { message: string; details?: string[] } {
  const keys = leaving.length;
  const onlyHere = leaving.filter(({ inCloud }) => inCloud === false).map(({ name }) => name);
  const unclear = leaving.filter(({ inCloud }) => inCloud === null).map(({ name }) => name);
  const some = (count: number) => (count === keys ? (count === 1 ? 'it' : 'them') : `${count} of them`);
  const only = onlyHere.length;
  const subject = only === keys ? (only === 1 ? 'It' : 'They') : `${only} of them`;
  const lost = only ? ` ${subject} ${only === 1 ? 'is' : 'are'} only on this Mac, so you have to type ${only === 1 ? 'it' : 'them'} again.` : '';
  const maybe = unclear.length ? ` This Mac can't tell now whether your account has a copy of ${some(unclear.length)}. A key it has no copy of has to be typed again.` : '';
  const names = [...onlyHere, ...unclear];
  return { message: `${lost}${maybe}`, ...(names.length && { details: names }) };
}

/** "the key", "the 3 keys": what this Mac keeps for an account. */
export const theKeys = (count: number): string => (count === 1 ? 'the key' : `the ${count} keys`);

export interface AskedSignOutDeps {
  identity(): HostIdentity;
  /** Runs the step while no "Sync this Mac" does (LocalAttach.apart): the keys it brings are asked about too. */
  apart<T>(step: () => Promise<T>): Promise<T>;
  /** Tells the person that the sign-out waits, where a "Sync this Mac" runs. */
  waits(): void;
  keysLeaving(partition: Partition): Promise<KeyLeaving[]>;
  confirm(request: ConfirmRequest): Promise<boolean>;
  signOut(): Promise<SignOutEffects>;
  log(event: string, fields: LogFields): void;
}

/**
 * The person's own sign-out, from the page or a menu. It deletes the account's keys from this Mac, so
 * with any there it goes ahead only after a yes, and only for the account the question was about. One
 * asked while the question is open is answered with it.
 */
export class AskedSignOut {
  private open: Promise<SignOutEffects> | null = null;

  constructor(private readonly deps: AskedSignOutDeps) {}

  run(): Promise<SignOutEffects> {
    if (this.open) return this.open;
    this.deps.waits();
    this.open = this.deps.apart(() => this.ask()).finally(() => {
      this.open = null;
    });
    return this.open;
  }

  private async ask(): Promise<SignOutEffects> {
    const { identity, confirm, log } = this.deps;
    const who = identity();
    log('sign-out asked', {});
    if (who.mode === 'signedIn' || who.mode === 'cached') {
      const same = () => {
        const now = identity();
        return (now.mode === 'signedIn' || now.mode === 'cached') && now.user.id === who.user.id;
      };
      await askedAboutKeys(() => this.deps.keysLeaving(who.user.id), [], async (leaving) => {
        const { message, details } = toTypeAgain(leaving);
        const yes = await confirm({
          title: `Sign out of ${named(who.user.name)}?`,
          message: `The account's data stays on this Mac, but ${theKeys(leaving.length)} this Mac keeps for the account ${leaving.length === 1 ? 'is' : 'are'} deleted from it.${message}`,
          ...(details && { details }),
          action: 'Sign Out',
        }).catch(() => false);
        log(yes && same() ? 'sign-out confirmed' : 'sign-out not confirmed', { keys: leaving.length, onlyHere: leaving.filter(({ inCloud }) => inCloud === false).length, unclear: leaving.filter(({ inCloud }) => inCloud === null).length });
        if (!yes || !same()) throw new Error(NOT_CONFIRMED);
      });
      if (!same()) throw new Error(NOT_CONFIRMED);
    }
    return this.deps.signOut();
  }
}
