import { isSealingKey, seal, sealText, type Sealed, type SealingKey, vectorDbAad, vendorKeyAad } from '../connectors/sealing';
import { FACADE_CODES } from '../facade/types';
import type { ApiReply } from '../runner/api';
import type { LogFields } from '../runner/log';
import type { VendorKeyName, VendorKeyNamespace, VendorKeys } from '../runner/secrets';
import { refusedByAnOlderServer } from './keyUpload';
import type { SyncClient } from './syncClient';
import { SYNC_CODES, SyncError } from './syncError';

/** The kinds the cloud names a vendor key by, as the sidecar's keys sync does (hosts/mac/sync/keys.py). */
export const VENDOR_KEY_KINDS = ['llm', 'embedding', 'vectordb', 'search'] as const;
export type VendorKeyKind = typeof VENDOR_KEY_KINDS[number];

/** One key the sidecar asks this Mac to upload (`POST /host/keys/upload`): named, never valued. */
export interface VendorKeyUploadItem {
  kind: VendorKeyKind;
  /** The cloud's name of the vendor: OPENAI, CLAUDE, xai, VOYAGE, Zilliz, WEB_SEARCH. */
  vendor: string;
  /** Where the vault keeps the value. */
  namespace: VendorKeyNamespace;
  name: string;
  aiVendor?: string;
  /** A web-search key's settings (the search limit), saved beside it. */
  settings?: Record<string, string>;
  /** Only the settings changed here: they go without the key, which may be older than the cloud's. */
  settingsOnly?: true;
  /** The `savedAt` of the cloud's key this one may take the place of, or `none`. */
  knownSavedAt?: string;
}

export interface VendorKeyUploadOutcome {
  uploaded: { kind: VendorKeyKind; vendor: string }[];
  /** `permanent`: the cloud refused the key itself; the sidecar waits for a change here before trying again. */
  failed: { kind: VendorKeyKind; vendor: string; code: string; permanent: boolean }[];
}

export interface VendorKeyUploaderDeps {
  client: Pick<SyncClient, 'sealingKey' | 'post'>;
  keys: Pick<VendorKeys, 'get'>;
  /** The address the vector DB token in the vault was saved with, which the sidecar keeps; it answers once no save of the two is under way. */
  addressOf(partition: string, vendor: string): Promise<string | null>;
  /** Whether the key waits for a "Sync this Mac" to end (LocalAttach.holds). */
  held?(partition: string, key: VendorKeyName): Promise<boolean>;
  /** Our API refused the account's token. */
  tokenRejected(account: string): Promise<void>;
  log(event: string, fields?: LogFields): void;
}

/** The proxy's save routes (UA-635), each taking `{<vendor field>, sealed}`. */
const STORE_API_KEY_PATH = '/api/v1/store-api-key';
const STORE_EMBEDDING_KEY_PATH = '/api/v1/store-embedding-key';
const STORE_VECTOR_DB_PATH = '/api/v1/store-vector-db-config';
const TOOL_CREDENTIALS_PATH = '/api/v1/tool-credentials';
/** The auth type a web-search key goes up as, the one the pages save it with. */
const KEY_AUTH_TYPE = 'api_key';
const KEY_SEALING_KEY_CHANGED = 'KEY_SEALING_KEY_CHANGED';
/** A refusal the cloud may take back later: the vendor couldn't be asked. */
const KEY_VALIDATION_UNAVAILABLE = 'KEY_VALIDATION_UNAVAILABLE';
/** The cloud has another key by now than the one this Mac knew of: the sidecar asks for it and sees which is the later. */
const { KEY_CHANGED_MEANWHILE } = FACADE_CODES;
/** No time the cloud writes is as long. */
const MAX_SAVED_AT = 64;

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const codeOf = (body: unknown): string | null => (isRecord(body) && typeof body.code === 'string' ? body.code : null);

/** Whether the save says which of the cloud's keys it may take the place of. */
const saysWhichKey = (item: VendorKeyUploadItem, key: SealingKey): boolean => key.takesKnownSavedAt === true && !item.settingsOnly && item.knownSavedAt !== undefined;

/** A save route's verdict: the proxy answers 200 with `updateSuccessful` false and a code when the vendor refused the key. */
function verdict(reply: ApiReply, statusField: string | null, saidWhichKey: boolean): { ok: true } | { ok: false; code: string; permanent: boolean } {
  const status = statusField && isRecord(reply.body) && isRecord(reply.body[statusField]) ? reply.body[statusField] as Record<string, unknown> : null;
  if (reply.status === 200 && (!status || status.updateSuccessful !== false)) return { ok: true };
  const code = (status && typeof status.code === 'string' ? status.code : null) ?? codeOf(reply.body) ?? `HTTP_${reply.status}`;
  const permanent = reply.status === 200 ? code !== KEY_VALIDATION_UNAVAILABLE : reply.status >= 400 && reply.status < 500 && code !== KEY_CHANGED_MEANWHILE
    && !refusedByAnOlderServer(reply, codeOf(reply.body), saidWhichKey);
  return { ok: false, code, permanent };
}

/**
 * Keys set on this Mac go up (UA-634, keys UP): the sidecar names the keys the cloud lacks or has an
 * older copy of; this Mac reads each value from the vault, seals it with the cloud's sealing key under
 * the row's own additional data (an LLM or embedding key bound to the account and the cloud's vendor
 * name, a vector DB connection as one `{endpoint, token}` document, a web-search key as a tool
 * credential) and posts it to the proxy's save route with the desktop marker, so the cloud knows
 * which Mac set it. The value never leaves this process in the clear and is never logged.
 */
export class VendorKeyUploader {
  constructor(private readonly deps: VendorKeyUploaderDeps) {}

  async upload(partition: string, items: VendorKeyUploadItem[]): Promise<VendorKeyUploadOutcome> {
    const outcome: VendorKeyUploadOutcome = { uploaded: [], failed: [] };
    if (!items.length) return outcome;
    let sealing = await this.sealingKey(partition);
    for (const item of items) {
      const id = { kind: item.kind, vendor: item.vendor };
      const fail = (code: string, permanent: boolean) => {
        this.deps.log('vendor key not uploaded', { ...id, code });
        outcome.failed.push({ ...id, code, permanent });
      };
      if (!sealing) {
        fail('KEY_SEALING_KEY_UNAVAILABLE', false);
        continue;
      }
      const value = item.settingsOnly ? null : await this.deps.keys.get(item.namespace, partition, item.name);
      // Asked once the value is read: a Sync that began since wrote none of it.
      if (await this.deps.held?.(partition, { namespace: item.namespace, vendor: item.name })) {
        fail('ATTACH_RUNNING', false);
        continue;
      }
      if (!value && !item.settingsOnly) {
        fail('KEY_NOT_HELD', true);
        continue;
      }
      const endpoint = item.kind === 'vectordb' ? await this.deps.addressOf(partition, item.name).catch(() => null) : null;
      // A token never goes with the address of another save: one that was saved since goes with the next ask.
      if (item.kind === 'vectordb' && (!endpoint || await this.deps.keys.get(item.namespace, partition, item.name) !== value)) {
        fail('KEY_SET_MEANWHILE', false);
        continue;
      }
      const send = (key: SealingKey) => this.post(item, partition, { value: value ?? '', endpoint }, key);
      let { reply, statusField } = await send(sealing);
      if (reply.status === 409 && codeOf(reply.body) === KEY_SEALING_KEY_CHANGED) {
        const fresh = await this.sealingKey(partition);
        if (!fresh) {
          fail('KEY_SEALING_KEY_UNAVAILABLE', false);
          continue;
        }
        sealing = fresh;
        ({ reply, statusField } = await send(sealing));
      }
      if (reply.status === 401) {
        await this.deps.tokenRejected(partition);
        throw new SyncError(SYNC_CODES.UNAUTHORIZED);
      }
      const result = verdict(reply, statusField, saysWhichKey(item, sealing));
      if (!result.ok) {
        fail(result.code, result.permanent);
        continue;
      }
      outcome.uploaded.push(id);
      this.deps.log('vendor key sealed to the cloud', id);
    }
    return outcome;
  }

  private post(item: VendorKeyUploadItem, partition: string, { value, endpoint }: { value: string; endpoint: string | null }, key: SealingKey): Promise<{ reply: ApiReply; statusField: string | null }> {
    const over = saysWhichKey(item, key) ? { knownSavedAt: item.knownSavedAt } : {};
    const posted = async (path: string, body: Record<string, unknown>, statusField: string | null) => ({ reply: await this.deps.client.post(path, { ...body, ...over }, partition), statusField });
    switch (item.kind) {
      case 'llm': {
        const aiVendor = item.aiVendor ?? item.vendor;
        return posted(STORE_API_KEY_PATH, { aiVendor, sealed: sealText(value, key, vendorKeyAad(partition, aiVendor)) }, 'apiKeyStatus');
      }
      case 'embedding':
        return posted(STORE_EMBEDDING_KEY_PATH, { vendor: item.vendor, sealed: sealText(value, key, vendorKeyAad(partition, item.vendor)) }, 'keyStatus');
      case 'vectordb':
        return posted(STORE_VECTOR_DB_PATH, {
          vendor: item.vendor,
          sealed: sealText(JSON.stringify({ endpoint, token: value }), key, vectorDbAad(partition, item.vendor)),
        }, 'configStatus');
      case 'search': {
        const sealed: Sealed | null = item.settingsOnly ? null : seal({ api_key: value }, key, partition, item.vendor);
        return posted(TOOL_CREDENTIALS_PATH, { toolType: item.vendor, authType: KEY_AUTH_TYPE, ...(sealed && { sealed }), ...(item.settings && { settings: item.settings }) }, null);
      }
    }
  }

  /** The cloud's sealing key, or null (logged) when the cloud can't give one now. */
  private async sealingKey(account: string): Promise<SealingKey | null> {
    const reply = await this.deps.client.sealingKey(account);
    if (reply.status === 200 && isSealingKey(reply.body)) return reply.body;
    if (reply.status === 401) {
      await this.deps.tokenRejected(account);
      throw new SyncError(SYNC_CODES.UNAUTHORIZED);
    }
    this.deps.log('vendor keys wait: no sealing key', { status: reply.status, code: codeOf(reply.body) ?? '' });
    return null;
  }
}

export function isVendorKeyUploadItem(value: unknown, vendorShape: RegExp, nameShape: RegExp, namespaces: ReadonlySet<string>): value is VendorKeyUploadItem {
  if (!isRecord(value)) return false;
  const strings = (v: unknown) => isRecord(v) && Object.values(v).every((s) => typeof s === 'string');
  return (VENDOR_KEY_KINDS as readonly string[]).includes(value.kind as string)
    && typeof value.vendor === 'string' && vendorShape.test(value.vendor)
    && typeof value.namespace === 'string' && namespaces.has(value.namespace)
    && typeof value.name === 'string' && nameShape.test(value.name)
    && (value.aiVendor === undefined || (typeof value.aiVendor === 'string' && vendorShape.test(value.aiVendor)))
    && (value.settings === undefined || strings(value.settings))
    && (value.knownSavedAt === undefined || (typeof value.knownSavedAt === 'string' && value.knownSavedAt.length <= MAX_SAVED_AT))
    && (value.settingsOnly === undefined || (value.settingsOnly === true && value.kind === 'search' && strings(value.settings)));
}
