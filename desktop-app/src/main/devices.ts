import crypto from 'crypto';
import type { Device } from '../connectors/device';
import type { HostUser } from '../facade/types';
import type { ConnectorKeys } from '../connectors/keys';
import type { LogFields } from '../runner/log';
import { type Secrets, VENDOR_KEY_NAMESPACES } from '../runner/secrets';
import { updateRequired } from '../runner/api';
import { STAGED_KEY_SUFFIX } from '../engine/gateway';
import { APP_SECRET_NAMES, AppSecretStore } from './appSecrets';

/** The server's device registry (UA-633). */
export const DEVICES_PATH = '/api/v1/devices';

/** The curve a device key is made on; the server takes no other. */
export const DEVICE_KEY_ALG = 'P-256';

/** The server's answer to a Mac the account revoked. */
export const DEVICE_REVOKED_CODE = 'DEVICE_REVOKED';

/**
 * The server's refusals of a registration that only the person can clear, by server message code:
 * a device id registered with another key (this Mac made a new pair when its kept one couldn't be
 * read: remove this Mac under the account's Macs, then sign in again), too many Macs, too many
 * registrations. Until then this Mac gets no keys, so the page is told, in the catalog's words.
 */
export const DEVICE_REFUSAL_CODES = ['DEVICE_KEY_CHANGED', 'DEVICE_LIMIT_REACHED', 'DEVICE_REGISTRATIONS_RATE_LIMITED'] as const;
export type DeviceRefusalCode = (typeof DEVICE_REFUSAL_CODES)[number];

function isDeviceRefusal(code: unknown): code is DeviceRefusalCode {
  return typeof code === 'string' && (DEVICE_REFUSAL_CODES as readonly string[]).includes(code);
}

/** The page's notice when the signed-in account no longer exists on the server (UA-636). */
export const ACCOUNT_DELETED_CODE = 'ACCOUNT_DELETED';

/** The device key pair: the private half as PEM for the vault, the public half as SPKI base64 for the server. */
export interface DeviceKeyPair {
  privateKeyPem: string;
  publicKey: string;
}

/** A fresh P-256 pair. */
export function generateDeviceKeyPair(): DeviceKeyPair {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: DEVICE_KEY_ALG,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { privateKeyPem: privateKey, publicKey: publicKey.toString('base64') };
}

/** The public half of a kept private key, or null when the PEM can't be read. */
export function publicKeyOf(privateKeyPem: string): string | null {
  try {
    return crypto.createPublicKey(privateKeyPem).export({ type: 'spki', format: 'der' }).toString('base64');
  } catch {
    return null;
  }
}

/** Where an account's keys are on this Mac: the vault's vendor keys, and its connectors' (UA-663). */
export interface AccountKeys {
  vault: Secrets;
  connectorKeys: Pick<ConnectorKeys, 'own' | 'removePartition'>;
}

/**
 * Deletes every key this Mac holds for the account: its connectors', with the addresses they were
 * allowed to go to, and its vendor keys (`<partition>/<vendor>` and the staged one in each
 * namespace); nothing else of the vault, and nothing of the Build data. How many went.
 */
export async function removeAccountKeys({ vault, connectorKeys }: AccountKeys, partition: string): Promise<number> {
  const prefix = `${partition}/`;
  let removed = await connectorKeys.removePartition(partition);
  for (const namespace of VENDOR_KEY_NAMESPACES) {
    for (const name of vault.names(namespace)) {
      if (!name.startsWith(prefix)) continue;
      const vendor = name.slice(prefix.length).replace(STAGED_KEY_SUFFIX, '');
      if (!vendor || vendor.includes('/')) continue;
      await vault.delete(namespace, name);
      removed += 1;
    }
  }
  return removed;
}

/**
 * The account was deleted on the server (identity.accountGone): its keys leave the vault,
 * its Build data stays on this Mac as a detached partition, and the page is told once. How many keys went.
 */
export async function accountDeleted(
  deps: AccountKeys & { notice(code: string, params: Record<string, string>): void; log(event: string, fields?: LogFields): void },
  user: HostUser,
): Promise<{ keysRemoved: number }> {
  const keysRemoved = await removeAccountKeys(deps, user.id);
  deps.log('account deleted on the server: its keys left this Mac', { account: user.id, keysRemoved });
  deps.notice(ACCOUNT_DELETED_CODE, { account: user.name });
  return { keysRemoved };
}

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal; redirect?: 'manual' }) =>
  Promise<{ status: number; text(): Promise<string> }>;

export interface DeviceRegistrarDeps {
  apiOrigin: string;
  /** This account's access token, refreshed when about to expire; null when the app isn't signed in to it, or there is none to be had. */
  token: (account: string) => Promise<string | null>;
  /** Sent as the User-Agent: the server reads the runner id from it, so this Mac is `current` in its own list. */
  userAgent: string;
  /** The app's own secrets: the device key's private half lives there. */
  secrets: AppSecretStore;
  /** The account's keys on this Mac, for a revoked one. */
  keys: AccountKeys;
  device: Device;
  appVersion: string;
  /** The account revoked this Mac: its keys for the account are gone, and the page is told. */
  revoked(user: HostUser, keysRemoved: number): void;
  /** The server refused the registration for a reason the person must act on (DEVICE_REFUSAL_CODES): the page is told, by the code. */
  refused(user: HostUser, code: DeviceRefusalCode): void;
  log(event: string, fields?: LogFields): void;
  fetch?: Fetch;
  keyPair?: () => DeviceKeyPair;
  timeoutMs?: number;
}

export type RegisterOutcome = 'registered' | 'revoked' | 'refused' | 'unreachable' | 'no-token';

function parseJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

/**
 * This Mac's device key and its registration with the account (UA-633). The key pair is made once
 * per Mac and its private half kept in the vault's `app` namespace; the public half goes up with
 * the Mac's name and version at every interactive sign-in, never on a token refresh, and again when
 * the account turns out not to know this Mac. A 403
 * DEVICE_REVOKED means the account removed this Mac: its vendor keys for the account are deleted
 * here, the Build data stays, and the page hears of it.
 */
export class DeviceRegistrar {
  private readonly fetchImpl: Fetch;
  private readonly timeoutMs: number;
  /** The last registration, and what came of it. */
  private last: { account: string; outcome: Promise<RegisterOutcome> } | null = null;

  constructor(private readonly deps: DeviceRegistrarDeps) {
    this.fetchImpl = deps.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = deps.timeoutMs ?? 20_000;
  }

  /** The public half of this Mac's device key, the pair made and kept the first time (or when the kept one can't be read). */
  async publicKey(): Promise<string> {
    const kept = await this.deps.secrets.get(APP_SECRET_NAMES.deviceKey);
    const fromKept = kept ? publicKeyOf(kept) : null;
    if (fromKept) return fromKept;
    const pair = (this.deps.keyPair ?? generateDeviceKeyPair)();
    await this.deps.secrets.set(APP_SECRET_NAMES.deviceKey, pair.privateKeyPem);
    this.deps.log(kept ? 'device key replaced: the kept one could not be read' : 'device key created');
    return pair.publicKey;
  }

  /** Registers this Mac on the account it just signed in to. Idempotent: a later sign-in refreshes the row. */
  register(user: HostUser): Promise<RegisterOutcome> {
    const outcome = this.send(user);
    this.last = { account: user.id, outcome };
    return outcome;
  }

  /** The account has no row of this Mac: registers it again where the last try got no answer. A refusal stands until the next sign-in. Whether it is registered now. */
  async again(user: HostUser): Promise<boolean> {
    const last = this.last?.account === user.id ? await this.last.outcome.catch(() => null) : null;
    if (last === 'refused' || last === 'revoked') return false;
    return last === 'registered' || (await this.register(user)) === 'registered';
  }

  private async send(user: HostUser): Promise<RegisterOutcome> {
    const publicKey = await this.publicKey();
    const token = await this.deps.token(user.id);
    if (!token) return 'no-token';
    const body = JSON.stringify({ deviceId: this.deps.device.id, name: this.deps.device.name, publicKey, alg: DEVICE_KEY_ALG, appVersion: this.deps.appVersion });
    let response;
    try {
      // The token goes to our API origin and nowhere else: a redirect is never followed, and reads as a refusal.
      response = await this.fetchImpl(`${this.deps.apiOrigin}${DEVICES_PATH}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'user-agent': this.deps.userAgent },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'manual',
      });
    } catch (error) {
      this.deps.log('device registration unreachable', { reason: (error as Error).name === 'TimeoutError' ? 'timed out' : 'no connection' });
      return 'unreachable';
    }
    const reply = { status: response.status, body: parseJson(await response.text().catch(() => '')) };
    if (reply.status >= 200 && reply.status < 300) {
      this.deps.log('device registered', { account: user.id });
      return 'registered';
    }
    const code = (reply.body as { code?: unknown } | null)?.code;
    if (reply.status === 403 && code === DEVICE_REVOKED_CODE) {
      const removed = await removeAccountKeys(this.deps.keys, user.id);
      this.deps.log('device revoked: the account’s keys left this Mac', { account: user.id, keysRemoved: removed });
      this.deps.revoked(user, removed);
      return 'revoked';
    }
    const required = updateRequired(reply);
    this.deps.log('device registration refused', { status: reply.status, ...(typeof code === 'string' && { code }), ...(required && { minimumVersion: required.minimumVersion }) });
    if (reply.status < 500 && isDeviceRefusal(code)) this.deps.refused(user, code);
    return reply.status >= 500 ? 'unreachable' : 'refused';
  }
}
