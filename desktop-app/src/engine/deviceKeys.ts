import crypto from 'crypto';
import type { LogFields } from '../runner/log';
import type { Secrets, VendorKeyNamespace } from '../runner/secrets';
import { publicKeyOf } from '../main/devices';

/**
 * Keys come down (UA-634): the cloud engine encrypts each of the account's keys for this Mac's
 * device key, the sidecar hands the blobs over on the host socket, and this is where they open:
 * the one place that holds the device's private half and the vault. The sidecar never sees a value.
 *
 *   ECDH(P-256, the blob's ephemeral key, our device key) → HKDF-SHA256 (no salt, info
 *   "gfy-device-key:v1") → AES-256-GCM, with the AAD "gfy-device-key:v1\n{account}\n{runner id}\n{kind}\n{vendor}"
 *
 * so a blob made for another Mac, another account or another key opens nowhere. Newest wins by
 * `updatedAt`: a key this Mac set later than the cloud's stays (it goes up on its own later); a
 * cloud key that replaces one this Mac set itself is told to the page (KEY_REPLACED_ELSEWHERE).
 */
export const DEVICE_KEY_INFO = 'gfy-device-key:v1';
export const KEY_REPLACED_ELSEWHERE_CODE = 'KEY_REPLACED_ELSEWHERE';
const AES_KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** A key as the engine wraps it for one device (graph/device_keys.py). */
export interface WrappedBlob {
  v: 1;
  deviceKeyId: string;
  ephemeralPublicKey: string;
  iv: string;
  ciphertext: string;
  aad: string;
}

/** One key as the sidecar hands it over: where it goes in the vault, the blob, and what the Mac knows of the key it has. */
export interface WrappedKeyItem {
  kind: string;
  /** The vendor as the cloud names it; with `kind`, what the blob is bound to. */
  vendor: string;
  namespace: VendorKeyNamespace;
  /** The vault's vendor name (`<partition>/<name>`). */
  name: string;
  blob: WrappedBlob;
  updatedAt: string;
  setOn: string;
  /** How the vendor is named to the person. */
  label?: string;
  /** When the key this Mac has was set, if the sidecar knows; and whether this Mac set it itself. */
  localUpdatedAt?: string | null;
  setHere?: boolean;
  /** The address the sidecar has beside this Mac's key of a vector DB, which the vault holds without it. */
  localEndpoint?: string | null;
}

export interface AcceptedKey {
  kind: string;
  vendor: string;
  /** A vector DB's endpoint, which travels inside the blob with its token. */
  endpoint?: string;
}

export interface WrappedKeysOutcome {
  accepted: AcceptedKey[];
  /** `same`: the cloud's is the key this Mac has, a vector DB's with its address, so the cloud's time for it is the key's own. */
  kept: { kind: string; vendor: string; same?: true }[];
}

export interface WrappedKeysPort {
  /**
   * `closed`: whether whoever asked has gone; a key may have been set here since, which nothing said of the ones there were counts for.
   * @throws when this Mac has no device key to open anything with, while a "Sync this Mac" runs, and once the account isn't the one in use or the asker has gone.
   */
  apply(partition: string, items: WrappedKeyItem[], closed?: () => boolean): Promise<WrappedKeysOutcome>;
}

/** How a Mac knows a blob is for its current key: the SHA-256 of the SPKI DER, hex. */
export function deviceKeyId(publicKeySpkiBase64: string): string {
  return crypto.createHash('sha256').update(Buffer.from(publicKeySpkiBase64, 'base64')).digest('hex');
}

export function deviceAad(customerId: string, deviceId: string, kind: string, vendor: string): string {
  return [DEVICE_KEY_INFO, customerId, deviceId, kind, vendor].join('\n');
}

function deriveKey(privateKey: crypto.KeyObject, ephemeralSpkiBase64: string): Buffer {
  const ephemeral = crypto.createPublicKey({ key: Buffer.from(ephemeralSpkiBase64, 'base64'), format: 'der', type: 'spki' });
  const shared = crypto.diffieHellman({ privateKey, publicKey: ephemeral });
  return Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.alloc(0), DEVICE_KEY_INFO, AES_KEY_BYTES));
}

/** The plaintext of a blob made for this device key; throws when it was made for anything else or was tampered with. */
export function unwrap(blob: WrappedBlob, privateKeyPem: string, expectedAad: string): string {
  if (blob.aad !== expectedAad) throw new Error('The blob is bound to another key');
  const privateKey = crypto.createPrivateKey(privateKeyPem);
  const aesKey = deriveKey(privateKey, blob.ephemeralPublicKey);
  const data = Buffer.from(blob.ciphertext, 'base64');
  if (data.length < TAG_BYTES) throw new Error('The blob is too short');
  const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, Buffer.from(blob.iv, 'base64'));
  decipher.setAAD(Buffer.from(blob.aad, 'utf8'));
  decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
  return Buffer.concat([decipher.update(data.subarray(0, data.length - TAG_BYTES)), decipher.final()]).toString('utf8');
}

/** The engine's side, for tests: a plaintext wrapped for a device public key. */
export function wrapForDevice(plaintext: string, devicePublicKeySpkiBase64: string, customerId: string, deviceId: string, kind: string, vendor: string): WrappedBlob {
  const device = crypto.createPublicKey({ key: Buffer.from(devicePublicKeySpkiBase64, 'base64'), format: 'der', type: 'spki' });
  const ephemeral = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const shared = crypto.diffieHellman({ privateKey: ephemeral.privateKey, publicKey: device });
  const aesKey = Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.alloc(0), DEVICE_KEY_INFO, AES_KEY_BYTES));
  const iv = crypto.randomBytes(IV_BYTES);
  const aad = deviceAad(customerId, deviceId, kind, vendor);
  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return {
    v: 1,
    deviceKeyId: deviceKeyId(devicePublicKeySpkiBase64),
    ephemeralPublicKey: ephemeral.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    iv: iv.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    aad,
  };
}

const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

export function isWrappedBlob(value: unknown): value is WrappedBlob {
  const blob = value as WrappedBlob | null;
  return !!blob && typeof blob === 'object' && blob.v === 1 && isText(blob.deviceKeyId) && isText(blob.ephemeralPublicKey)
    && isText(blob.iv) && isText(blob.ciphertext) && isText(blob.aad);
}

/** Whether `later` is after `earlier`; an unreadable time is never later. */
function after(later: string | null | undefined, earlier: string): boolean {
  const a = later ? Date.parse(later) : NaN;
  const b = Date.parse(earlier);
  return Number.isFinite(a) && Number.isFinite(b) && a > b;
}

export interface WrappedKeysDeps {
  vault: Secrets;
  /** This Mac's runner id: the device id the cloud bound each blob to. */
  deviceId: string;
  /** The device key's private half, PEM; null when this Mac has none yet. */
  privateKey(): Promise<string | null>;
  /** A "Sync this Mac" runs: what the sidecar said of the keys here may be of before it, so none is taken; it asks again. */
  syncing(): boolean;
  /** Whether the account is the one in use at this moment: the keys of one that signed out were deleted, and none comes after. */
  inUse(partition: string): boolean;
  /** A key the page must hear about: the code and its params, never a value. */
  notice(code: string, params: Record<string, string>): void;
  /** A value kept, for the engine log's scrub list. */
  kept?(value: string): void;
  log(event: string, fields?: LogFields): void;
}

/** The host socket's `POST /host/keys/wrapped` behind the vault (module docstring). */
export function wrappedKeysPort(deps: WrappedKeysDeps): WrappedKeysPort {
  return {
    async apply(partition, items, closed = () => false) {
      if (deps.syncing()) throw new Error('A Sync runs');
      const pem = await deps.privateKey();
      const publicKey = pem ? publicKeyOf(pem) : null;
      if (!pem || !publicKey) throw new Error('This Mac has no device key');
      const myKeyId = deviceKeyId(publicKey);
      const outcome: WrappedKeysOutcome = { accepted: [], kept: [] };
      const mustBeInUse = () => {
        if (!deps.inUse(partition)) throw new Error('The account is not in use');
      };
      for (const item of items) {
        const id = { kind: item.kind, vendor: item.vendor };
        const keep = (reason: string, same = false) => {
          deps.log('pulled key kept', { ...id, reason });
          outcome.kept.push({ ...id, ...(same && { same }) });
        };
        if (item.blob.deviceKeyId !== myKeyId) {
          keep('another device key');
          continue;
        }
        let plaintext: string;
        try {
          plaintext = unwrap(item.blob, pem, deviceAad(partition, deps.deviceId, item.kind, item.vendor));
        } catch {
          keep('did not open');
          continue;
        }
        let value = plaintext;
        let endpoint: string | undefined;
        if (item.kind === 'vectordb') {
          const parsed = parseVectorDb(plaintext);
          if (!parsed) {
            keep('not a vector db config');
            continue;
          }
          ({ token: value, endpoint } = parsed);
        }
        const name = `${partition}/${item.name}`;
        const existing = await deps.vault.get(item.namespace, name);
        if (existing === value && (endpoint === undefined || endpoint === item.localEndpoint)) {
          keep('same key', true);
          continue;
        }
        if (existing !== null && after(item.localUpdatedAt, item.updatedAt)) {
          keep('this Mac has a newer one');
          continue;
        }
        mustBeInUse();
        if (closed()) throw new Error('Nobody waits for the answer');
        deps.kept?.(value);
        await deps.vault.set(item.namespace, name, value);
        // The account signed out while the vault was at it: the keys it deleted were without this one.
        if (!deps.inUse(partition)) await deps.vault.delete(item.namespace, name);
        mustBeInUse();
        outcome.accepted.push({ ...id, ...(endpoint !== undefined && { endpoint }) });
        deps.log('pulled key stored', { ...id, namespace: item.namespace, replaced: existing !== null, setOn: item.setOn });
        if (existing !== null && item.setHere === true) {
          deps.notice(KEY_REPLACED_ELSEWHERE_CODE, { vendor: item.label || item.vendor, setOn: item.setOn, replacedAt: item.updatedAt });
        }
      }
      return outcome;
    },
  };
}

function parseVectorDb(plaintext: string): { token: string; endpoint: string } | null {
  try {
    const parsed = JSON.parse(plaintext) as { token?: unknown; endpoint?: unknown } | null;
    return parsed && isText(parsed.token) && isText(parsed.endpoint) ? { token: parsed.token, endpoint: parsed.endpoint } : null;
  } catch {
    return null;
  }
}
