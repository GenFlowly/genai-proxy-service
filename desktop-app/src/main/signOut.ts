import type { ConnectorKeys } from '../connectors/keys';
import type { OldKeysList } from '../connectors/oldKeys';
import type { HostIdentity } from '../facade/types';
import type { LogFields } from '../runner/log';
import { type Secrets, type VendorKeyName, vendorKeyLabel } from '../runner/secrets';
import type { Partition } from '../store/buildStore';
import { vendorKeysOf } from './devices';
import type { SignOutEffects } from './identity';
import type { ConfirmRequest } from './jobDialogs';
import { named } from './page';

/** What the page hears when the person said no in the Mac app's own window. */
export const NOT_CONFIRMED = 'Not done: it was cancelled on this Mac.';

/** The account's keys that are deleted from this Mac with a sign-out or with its data. */
export interface KeysLeaving {
  keys: number;
  /** The names of those the cloud has no copy of: they have to be typed again. */
  onlyHere: string[];
  /** Those this Mac can't tell that of now. */
  unclear: string[];
}

export interface KeysLeavingDeps {
  keys: { vault: Pick<Secrets, 'names'>; connectorKeys: Pick<ConnectorKeys, 'own'> };
  /** An earlier version's keys: one that waits for the account is never its own once it is signed out. */
  oldKeys: Pick<OldKeysList, 'waitingFor'>;
  /** Whether the cloud has the partition's connector key, once its connectors were read; null when they can't be. */
  connectorKeysInCloud(partition: Partition): Promise<((credentialRef: string) => boolean) | null>;
  /** The partition's vendor keys the cloud has a copy of; null when that can't be told. */
  vendorKeysInCloud(partition: Partition): Promise<VendorKeyName[] | null>;
}

/** How long the question waits to hear what the cloud has. */
export const KEYS_LEAVING_WAIT_MS = 3_000;

const within = <T>(ms: number, asked: Promise<T | null>): Promise<T | null> => {
  let timer: NodeJS.Timeout;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  return Promise.race([asked.catch(() => null), late]).finally(() => clearTimeout(timer));
};

export async function keysLeaving(deps: KeysLeavingDeps, partition: Partition, waitMs = KEYS_LEAVING_WAIT_MS): Promise<KeysLeaving> {
  const { keys: { vault, connectorKeys }, oldKeys } = deps;
  const refsOf = () => [...new Set([...connectorKeys.own(partition), ...oldKeys.waitingFor(partition)])];
  if (!refsOf().length && !vendorKeysOf(vault, partition).length) return { keys: 0, onlyHere: [], unclear: [] };
  const [connectors, vendors] = await Promise.all([within(waitMs, deps.connectorKeysInCloud(partition)), within(waitMs, deps.vendorKeysInCloud(partition))]);
  // Listed only now: the read gives the account the earlier version's keys that its connectors use.
  const [refs, vendorKeys] = [refsOf(), vendorKeysOf(vault, partition)];
  const known = vendors && new Set(vendors.map(({ namespace, vendor }) => `${namespace}/${vendor}`));
  const onlyHere: string[] = [];
  const unclear: string[] = [];
  for (const ref of refs) {
    if (!connectors) unclear.push(ref);
    else if (!connectors(ref)) onlyHere.push(ref);
  }
  for (const { namespace, vendor } of vendorKeys) {
    if (!known) unclear.push(vendorKeyLabel(namespace, vendor));
    else if (!known.has(`${namespace}/${vendor}`)) onlyHere.push(vendorKeyLabel(namespace, vendor));
  }
  return { keys: refs.length + vendorKeys.length, onlyHere, unclear };
}

/** What a question that deletes the keys ends with: how many have to be typed again, and their names for its `details`. */
export function toTypeAgain({ keys, onlyHere, unclear }: KeysLeaving): { message: string; details?: string[] } {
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
  /** Finishes "Sync this Mac" to the account in use where it stopped: afterwards its keys would stay with This Mac. */
  finishAttach(): Promise<void>;
  keysLeaving(partition: Partition): Promise<KeysLeaving>;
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
    this.open ??= this.ask().finally(() => {
      this.open = null;
    });
    return this.open;
  }

  private async ask(): Promise<SignOutEffects> {
    const { identity, confirm, log } = this.deps;
    const who = identity();
    log('sign-out asked', {});
    if (who.mode === 'signedIn' || who.mode === 'cached') {
      await within(KEYS_LEAVING_WAIT_MS, this.deps.finishAttach().then(() => null));
      const leaving = await this.deps.keysLeaving(who.user.id);
      if (leaving.keys) {
        const { message, details } = toTypeAgain(leaving);
        const yes = await confirm({
          title: `Sign out of ${named(who.user.name)}?`,
          message: `The account's data stays on this Mac, but ${theKeys(leaving.keys)} this Mac keeps for the account ${leaving.keys === 1 ? 'is' : 'are'} deleted from it.${message}`,
          ...(details && { details }),
          action: 'Sign Out',
        }).catch(() => false);
        const now = identity();
        const same = (now.mode === 'signedIn' || now.mode === 'cached') && now.user.id === who.user.id;
        log(yes && same ? 'sign-out confirmed' : 'sign-out not confirmed', { keys: leaving.keys, onlyHere: leaving.onlyHere.length, unclear: leaving.unclear.length });
        if (!yes || !same) throw new Error(NOT_CONFIRMED);
      }
    }
    return this.deps.signOut();
  }
}
