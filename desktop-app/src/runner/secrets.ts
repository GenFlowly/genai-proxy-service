import { spawn } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { JsonFile } from './jsonFile';

/** What locks the secrets: Electron's safeStorage in the app, through its asynchronous calls. */
export interface Encryptor {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(plainText: string): Promise<Buffer>;
  decryptStringAsync(encrypted: Buffer): Promise<{ shouldReEncrypt: boolean; result: string }>;
}

/**
 * The encryptor, or none when its key isn't the Keychain's: Chromium's --use-mock-keychain swaps the
 * key for a fixed, public one. Tests run the app that way (Playwright adds it); a packaged app never
 * locks a secret with it.
 */
export function keychainOnly(encryptor: Encryptor, mockKeychain: boolean): Encryptor {
  if (!mockKeychain) return encryptor;
  const refuse = async (): Promise<never> => { throw new Error('the Keychain key is not in use'); };
  return { isAsyncEncryptionAvailable: async () => false, encryptStringAsync: refuse, decryptStringAsync: refuse };
}

/**
 * Who a secret belongs to (UA-463): `mcp` for local MCP servers' secrets, keyed "<server id>/<NAME>";
 * `app` for the app's own, keyed by name (appSecrets.ts); `connector-key` for remote connectors' keys,
 * keyed "<partition>/<credentialRef>", each the JSON credential map (connectors/keys.ts); `connector`
 * for the same by credentialRef alone, as versions before UA-663 kept them for every account at once,
 * and for a built-in tool's key; `llm`, `embedding`, `vectordb` and `search` for the vendor keys the
 * engine's gateway injects (I-9 rule 2), keyed "<partition>/<vendor>".
 */
export type SecretNamespace = 'mcp' | 'app' | 'connector' | 'connector-key' | VendorKeyNamespace;
export type VendorKeyNamespace = 'llm' | 'embedding' | 'vectordb' | 'search';
export const SECRET_NAMESPACES: readonly SecretNamespace[] = ['mcp', 'app', 'connector', 'connector-key', 'llm', 'embedding', 'vectordb', 'search'];

/** The one file every secret the app keeps lives in, in its profile. */
export const SECRETS_FILE = 'secrets.json';

/**
 * The files earlier versions kept each namespace's secrets in, beside `secrets.json`; moved in on
 * first open. `connector` came after the one file, so it has none.
 */
export const LEGACY_SECRET_FILES = { mcp: 'mcp-secrets.json', app: 'app-secrets.json' } as const satisfies Partial<Record<SecretNamespace, string>>;

/** The namespaces that had a file of their own. */
export type LegacyNamespace = keyof typeof LEGACY_SECRET_FILES;

/**
 * Every secret the app keeps, by namespace. A missing secret is null, never a default. Only the
 * names are listable; a value is read by whoever holds a namespace's view (mcpSecrets, AppSecrets),
 * never by a page or the bridge.
 */
export interface Secrets {
  get(namespace: SecretNamespace, key: string): Promise<string | null>;
  set(namespace: SecretNamespace, key: string, value: string): Promise<void>;
  delete(namespace: SecretNamespace, key: string): Promise<void>;
  names(namespace: SecretNamespace): string[];
  /** Tells a secret from another one kept in its place, without opening either; null without one. */
  stamp(namespace: SecretNamespace, key: string): string | null;
}

const stampOf = (kept: string): string => createHash('sha256').update(kept).digest('hex');

const LAYOUT_VERSION = 1;

interface SecretsFile {
  version: typeof LAYOUT_VERSION;
  namespaces: Partial<Record<SecretNamespace, Record<string, string>>>;
}

const emptyFile = (): SecretsFile => ({ version: LAYOUT_VERSION, namespaces: {} });

/** The flat "<key>": "<ciphertext>" map a legacy file holds, or null when it is missing or damaged. */
function readLegacy(file: string): Record<string, string> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

/**
 * The secrets in `secrets.json` in the app's profile, each value locked with Electron's safeStorage
 * (UA-232, UA-463). Its key is a Keychain item only Unbiase Code may read: the item's access list
 * names the app by its code signature, so any other process asking for it, a command included, gets
 * a macOS prompt instead of the key. The file is the app's alone (mode 0600); commands can't open
 * the profile or the Keychain's files either (commandRules). The layout is versioned:
 * `{ version: 1, namespaces: { mcp: { "<server id>/<NAME>": "<ciphertext>" }, app: { "<name>": "<ciphertext>" } } }`.
 *
 * On first open the files earlier versions kept (`mcp-secrets.json`, `app-secrets.json`) are moved
 * in: their ciphertexts are locked with the same key, so they are copied as they are, read back from
 * the new file, and only then is the old file deleted. One that can't be read stays for the next start.
 */
export class SecretVault implements Secrets {
  private readonly file: JsonFile<SecretsFile>;
  /** How many secrets each legacy file gave up on this open. */
  readonly migrated: Readonly<Record<LegacyNamespace, number>>;

  constructor(filePath: string, private readonly encryptor: Encryptor) {
    this.file = new JsonFile(filePath, emptyFile);
    this.migrated = this.migrate(path.dirname(filePath));
  }

  names(namespace: SecretNamespace): string[] {
    return Object.keys(this.read().namespaces[namespace] ?? {});
  }

  /** Of the ciphertext: it says nothing of the value to someone who has this file. */
  stamp(namespace: SecretNamespace, key: string): string | null {
    const locked = this.read().namespaces[namespace]?.[key];
    return typeof locked === 'string' ? stampOf(locked) : null;
  }

  async get(namespace: SecretNamespace, key: string): Promise<string | null> {
    const locked = this.read().namespaces[namespace]?.[key];
    if (typeof locked !== 'string' || !(await this.encryptor.isAsyncEncryptionAvailable())) return null;
    let opened: { shouldReEncrypt: boolean; result: string };
    try {
      opened = await this.encryptor.decryptStringAsync(Buffer.from(locked, 'base64'));
    } catch {
      // Locked with a key this Mac no longer has: as good as missing, so it is asked for again.
      return null;
    }
    // safeStorage's key changed (rotated, or a stronger one): lock it again with the new one.
    if (opened.shouldReEncrypt) await this.set(namespace, key, opened.result);
    return opened.result;
  }

  async set(namespace: SecretNamespace, key: string, value: string): Promise<void> {
    if (!(await this.encryptor.isAsyncEncryptionAvailable())) throw new Error(`Unbiase Code can't lock ${key} on this Mac`);
    const locked = (await this.encryptor.encryptStringAsync(value)).toString('base64');
    const current = this.read();
    this.file.write({ ...current, namespaces: { ...current.namespaces, [namespace]: { ...current.namespaces[namespace], [key]: locked } } });
  }

  async delete(namespace: SecretNamespace, key: string): Promise<void> {
    const current = this.read();
    const kept = { ...current.namespaces[namespace] };
    delete kept[key];
    this.file.write({ ...current, namespaces: { ...current.namespaces, [namespace]: kept } });
  }

  private read(): SecretsFile {
    const parsed = this.file.read() as Partial<SecretsFile> | null;
    if (!parsed || parsed.version !== LAYOUT_VERSION || !parsed.namespaces || typeof parsed.namespaces !== 'object') return emptyFile();
    return { version: LAYOUT_VERSION, namespaces: parsed.namespaces };
  }

  private migrate(folder: string): Record<LegacyNamespace, number> {
    const moved: Record<LegacyNamespace, number> = { mcp: 0, app: 0 };
    for (const namespace of Object.keys(LEGACY_SECRET_FILES) as LegacyNamespace[]) {
      const legacyPath = path.join(folder, LEGACY_SECRET_FILES[namespace]);
      if (!fs.existsSync(legacyPath)) continue;
      const legacy = readLegacy(legacyPath);
      if (!legacy) continue;
      const current = this.read();
      const merged = { ...legacy, ...current.namespaces[namespace] };
      this.file.write({ ...current, namespaces: { ...current.namespaces, [namespace]: merged } });
      const written = this.read().namespaces[namespace] ?? {};
      if (!Object.keys(legacy).every((key) => key in written)) continue;
      fs.rmSync(legacyPath, { force: true });
      moved[namespace] = Object.keys(legacy).filter((key) => !(key in (current.namespaces[namespace] ?? {}))).length;
    }
    return moved;
  }
}

/** For tests: every namespace's secrets in memory. */
export class MemoryVault implements Secrets {
  readonly values = new Map<string, string>();

  async get(namespace: SecretNamespace, key: string): Promise<string | null> {
    return this.values.get(`${namespace}:${key}`) ?? null;
  }

  async set(namespace: SecretNamespace, key: string, value: string): Promise<void> {
    this.values.set(`${namespace}:${key}`, value);
  }

  async delete(namespace: SecretNamespace, key: string): Promise<void> {
    this.values.delete(`${namespace}:${key}`);
  }

  names(namespace: SecretNamespace): string[] {
    const prefix = `${namespace}:`;
    return [...this.values.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
  }

  stamp(namespace: SecretNamespace, key: string): string | null {
    const value = this.values.get(`${namespace}:${key}`);
    return value === undefined ? null : stampOf(value);
  }
}

/**
 * The `mcp` namespace as the runner's MCP host and the local server test see it: a local MCP
 * server's secrets by server and name. Our app's server keeps only their names; the values never
 * leave this Mac, and never go into a CLI's MCP setup or a log.
 */
export interface SecretStore {
  /** The value, or null when there is none: a missing secret is never given a default. */
  get(serverId: string, name: string): Promise<string | null>;
  /** Whether a value is kept, without reading it. */
  has(serverId: string, name: string): Promise<boolean>;
  set(serverId: string, name: string, value: string): Promise<void>;
  delete(serverId: string, name: string): Promise<void>;
}

/** The bridge's view of the `mcp` namespace: it says which secrets are kept and writes the dialog's answer, but never reads a value. */
export type SecretNames = Pick<SecretStore, 'has' | 'set' | 'delete'>;

const key = (serverId: string, name: string) => `${serverId}/${name}`;

/** The `mcp` namespace of a vault, for the MCP host, the local server test and the proposals' adoption. */
export function mcpSecrets(vault: Secrets): SecretStore {
  return {
    get: (serverId, name) => vault.get('mcp', key(serverId, name)),
    has: async (serverId, name) => vault.names('mcp').includes(key(serverId, name)),
    set: (serverId, name, value) => vault.set('mcp', key(serverId, name), value),
    delete: (serverId, name) => vault.delete('mcp', key(serverId, name)),
  };
}

/** The `mcp` namespace of a vault with no way to read a value, for the bridge. */
export function mcpSecretNames(vault: Secrets): SecretNames {
  const { has, set, delete: remove } = mcpSecrets(vault);
  return { has, set, delete: remove };
}

/** A remote connector's credential map: key name to value, as `{{credential.<key>}}` reads it. */
export type CredentialMap = Record<string, string>;

/**
 * The vendor keys (I-9 rule 2): one per partition and vendor in each namespace. Only the engine's
 * gateway reads a value, to put it on a vendor call; the page and the sidecar never get one.
 */
export interface VendorKeys {
  get(namespace: VendorKeyNamespace, partition: string, vendor: string): Promise<string | null>;
  has(namespace: VendorKeyNamespace, partition: string, vendor: string): boolean;
  set(namespace: VendorKeyNamespace, partition: string, vendor: string, key: string): Promise<void>;
  delete(namespace: VendorKeyNamespace, partition: string, vendor: string): Promise<void>;
}

export function vendorKeys(vault: Secrets): VendorKeys {
  const name = (partition: string, vendor: string) => `${partition}/${vendor}`;
  return {
    get: (namespace, partition, vendor) => vault.get(namespace, name(partition, vendor)),
    has: (namespace, partition, vendor) => vault.names(namespace).includes(name(partition, vendor)),
    set: (namespace, partition, vendor, key) => vault.set(namespace, name(partition, vendor), key),
    delete: (namespace, partition, vendor) => vault.delete(namespace, name(partition, vendor)),
  };
}

/**
 * The Keychain items earlier versions kept MCP secrets in, with Apple's `security` tool: their
 * access list names that tool, so any process run as the person could read one back through it, with
 * no prompt (UA-232). They are moved into the vault once, then deleted.
 */
export const LEGACY_KEYCHAIN_SERVICE = 'Unbiase Code MCP';

/** A value in `security -i`'s command language: quoted, with its quotes and backslashes escaped. */
function quoted(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Runs one `security` command through its interactive mode, so a secret is passed on stdin and
 * never appears in the process list.
 */
function security(command: string, runner: string): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(runner, ['-i'], { stdio: ['pipe', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('error', () => resolve({ code: 1, stdout: '' }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout }));
    child.stdin.end(`${command}\n`);
  });
}

/** The account ("<server id>/<name>") in `security`'s listing of an item, plain or in hex. */
function accountIn(listing: string): string | null {
  const match = /"acct"<blob>=(?:0x([0-9A-Fa-f]+)|"(.*)")/.exec(listing);
  if (!match) return null;
  return match[1] !== undefined ? Buffer.from(match[1], 'hex').toString('utf8') : match[2];
}

export class LegacyKeychainSecrets {
  constructor(private readonly runner = 'security') {}

  /** The account of one item that is still there, or null when none is. */
  async next(): Promise<string | null> {
    return accountIn((await security(`find-generic-password -s ${quoted(LEGACY_KEYCHAIN_SERVICE)}`, this.runner)).stdout);
  }

  async get(account: string): Promise<string | null> {
    const { stdout } = await security(`find-generic-password -s ${quoted(LEGACY_KEYCHAIN_SERVICE)} -a ${quoted(account)} -w`, this.runner);
    // Interactive mode echoes a prompt; the password is the line after it, and nothing when missing.
    const value = stdout.split('\n').map((line) => line.replace(/^security> ?/, '')).find((line) => line.length > 0);
    return value && !/could not be found|SecKeychainSearch/.test(value) ? value : null;
  }

  async delete(account: string): Promise<void> {
    await security(`delete-generic-password -s ${quoted(LEGACY_KEYCHAIN_SERVICE)} -a ${quoted(account)}`, this.runner);
  }
}

/**
 * Moves every legacy Keychain item into the store: a value the store doesn't have yet is kept there,
 * read back, and only then is the item deleted. It stops at the first item it can't move, which stays
 * for the next start (`remaining`), and never goes round the same item twice.
 */
export async function moveLegacySecrets(legacy: LegacyKeychainSecrets, store: Pick<SecretStore, 'get' | 'set'>): Promise<{ moved: number; remaining: boolean }> {
  const seen = new Set<string>();
  let moved = 0;
  for (let account = await legacy.next(); account !== null && !seen.has(account); account = await legacy.next()) {
    seen.add(account);
    const slash = account.lastIndexOf('/');
    if (slash <= 0) break;
    const [serverId, name] = [account.slice(0, slash), account.slice(slash + 1)];
    try {
      if ((await store.get(serverId, name)) === null) {
        const value = await legacy.get(account);
        if (value === null) break;
        await store.set(serverId, name, value);
        if ((await store.get(serverId, name)) !== value) break;
      }
    } catch {
      break;
    }
    await legacy.delete(account);
    moved += 1;
  }
  return { moved, remaining: (await legacy.next()) !== null };
}

/** The store, once `first` has settled: no secret is read or kept before the legacy items are moved. */
export function after(first: Promise<unknown>, store: SecretStore): SecretStore {
  const settled = first.then(() => undefined, () => undefined);
  return {
    get: async (serverId, name) => { await settled; return store.get(serverId, name); },
    has: async (serverId, name) => { await settled; return store.has(serverId, name); },
    set: async (serverId, name, value) => { await settled; return store.set(serverId, name, value); },
    delete: async (serverId, name) => { await settled; return store.delete(serverId, name); },
  };
}

/** For tests: the `mcp` namespace in memory, keyed "<server id>/<NAME>". */
export class MemorySecrets implements SecretStore {
  readonly values = new Map<string, string>();

  async get(serverId: string, name: string): Promise<string | null> {
    return this.values.get(key(serverId, name)) ?? null;
  }

  async has(serverId: string, name: string): Promise<boolean> {
    return this.values.has(key(serverId, name));
  }

  async set(serverId: string, name: string, value: string): Promise<void> {
    this.values.set(key(serverId, name), value);
  }

  async delete(serverId: string, name: string): Promise<void> {
    this.values.delete(key(serverId, name));
  }
}

/** The vendor name a staged key is kept under: `<partition>/<vendor>#staged` beside the one in use. */
export const STAGED_KEY_SUFFIX = '#staged';

/** Which vendor key of a partition one is. */
export interface VendorKeyName {
  namespace: VendorKeyNamespace;
  /** The vault's name of the vendor: openai, anthropic, voyage, zilliz, tavily. */
  vendor: string;
}

/** A vendor key This Mac holds that an attach would move to the account (UA-666). */
export interface AttachableVendorKey extends VendorKeyName {
  /** True when the account already holds a key for that vendor on this Mac, so moving this one replaces it. */
  replaces: boolean;
}

/** A key as "Sync this Mac" finds it when it begins: the stamps of `from`'s and of the one `to` has by the same name, null without one. */
export interface FoundKey {
  from: string;
  to: string | null;
}

/** One it is to move, and whether the person confirmed that it replaces `to`'s. */
export interface NotedKey extends FoundKey {
  replace: boolean;
}

/**
 * The local partition's vendor keys as "Sync this Mac" moves them (I-9 rule 9, UA-666): the sidecar's
 * partition attach moves the `VendorKeys` name rows, this moves the values beside them, else the
 * account's turns find no key and nothing goes up. The account's keys here (set as the account or
 * pulled from the cloud) stand for the cloud's: the offer flags such a vendor and the person
 * confirms the replacement explicitly before the move.
 */
export interface AttachableVendorKeys {
  /** Every key under `from`, flagged where `to` already has that vendor's. */
  list(from: string, to: string): AttachableVendorKey[];
  /** Every key under `from` and its staged twin, by vendorKeyId. */
  present(from: string, to: string): Record<string, FoundKey>;
  /**
   * Moves the `noted` keys to `to`, each only while it is as it was found on both sides (UA-663). One
   * `to` held is replaced when the person confirmed it; otherwise the account's stays and the local
   * one goes. Repeated after a stop, it ends the same.
   */
  move(from: string, to: string, noted: Record<string, NotedKey>): Promise<{ moved: number; dropped: number }>;
}

const VENDOR_KEY_NAMESPACES: readonly VendorKeyNamespace[] = ['llm', 'embedding', 'vectordb', 'search'];

/** A vendor key's one name across the namespaces; its staged twin's ends in STAGED_KEY_SUFFIX. */
export const vendorKeyId = ({ namespace, vendor }: VendorKeyName): string => `${namespace}/${vendor}`;

export function attachableVendorKeys(vault: Secrets): AttachableVendorKeys {
  const entries = (namespace: VendorKeyNamespace, partition: string) => {
    const prefix = `${partition}/`;
    return vault.names(namespace).filter((name) => name.startsWith(prefix) && !name.slice(prefix.length).includes('/')).map((name) => name.slice(prefix.length));
  };
  return {
    list: (from, to) => VENDOR_KEY_NAMESPACES.flatMap((namespace) => {
      const held = new Set(entries(namespace, to));
      return entries(namespace, from).filter((rest) => !rest.endsWith(STAGED_KEY_SUFFIX)).map((vendor) => ({ namespace, vendor, replaces: held.has(vendor) }));
    }),
    present: (from, to) => Object.fromEntries(VENDOR_KEY_NAMESPACES.flatMap((namespace) => entries(namespace, from)
      .map((vendor): [string, FoundKey] => [vendorKeyId({ namespace, vendor }), { from: vault.stamp(namespace, `${from}/${vendor}`)!, to: vault.stamp(namespace, `${to}/${vendor}`) }]))),
    async move(from, to, noted) {
      let moved = 0;
      let dropped = 0;
      for (const namespace of VENDOR_KEY_NAMESPACES) {
        for (const vendor of entries(namespace, from)) {
          const key = noted[vendorKeyId({ namespace, vendor })];
          const [here, there] = [`${from}/${vendor}`, `${to}/${vendor}`];
          if (!key || vault.stamp(namespace, here) !== key.from) continue;
          const asFound = vault.stamp(namespace, there) === key.to;
          const value = await vault.get(namespace, here);
          if (value === null) continue;
          // The same one on both sides is a move that a stop cut off before its last step.
          if (value !== await vault.get(namespace, there)) {
            if (!asFound) continue;
            if (key.to !== null && !key.replace) {
              await vault.delete(namespace, here);
              dropped += 1;
              continue;
            }
            await vault.set(namespace, there, value);
          }
          await vault.delete(namespace, here);
          moved += 1;
        }
      }
      return { moved, dropped };
    },
  };
}

/** The LLM vendors' names to the person, as the sidecar's keys sync labels them (engine/graph/credentials.py). */
const LLM_LABELS: Record<string, string> = {
  openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google', gemini: 'Google', xai: 'xAI', mistral: 'Mistral', groq: 'Groq', deepseek: 'DeepSeek',
  cohere: 'Cohere', perplexity: 'Perplexity', together_ai: 'Together AI', fireworks_ai: 'Fireworks AI', moonshot: 'Moonshot',
};
const EMBEDDING_LABELS: Record<string, string> = { voyage: 'Voyage', huggingface: 'Hugging Face' };

/** How a vendor key is named in the attach offer, mirroring the sidecar's `label` (hosts/mac/sync/keys.py); an unknown vendor is capitalised. */
export function vendorKeyLabel(namespace: VendorKeyNamespace, vendor: string): string {
  const known = namespace === 'llm' ? LLM_LABELS[vendor] : namespace === 'embedding' ? EMBEDDING_LABELS[vendor] : undefined;
  return known ?? (vendor ? vendor[0].toUpperCase() + vendor.slice(1) : vendor);
}
