import { spawn } from 'child_process';
import { JsonFile } from './jsonFile';

/**
 * Where a local MCP server's secrets live. Our app's server keeps only their names; the values never
 * leave this Mac, and never go into a CLI's MCP setup or a log.
 */
export interface SecretStore {
  /** The value, or null when there is none: a missing secret is never given a default. */
  get(serverId: string, name: string): Promise<string | null>;
  set(serverId: string, name: string, value: string): Promise<void>;
  delete(serverId: string, name: string): Promise<void>;
}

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

const key = (serverId: string, name: string) => `${serverId}/${name}`;

/**
 * The secrets in a file in the app's profile, each locked with Electron's safeStorage (UA-232). Its
 * key is a Keychain item only Unbiase Code may read: the item's access list names the app by its code
 * signature, so any other process asking for it, a command included, gets a macOS prompt instead of
 * the key. Commands can't open the profile or the Keychain's files either (commandRules).
 */
export class EncryptedSecrets implements SecretStore {
  private readonly file: JsonFile<Record<string, string>>;

  constructor(filePath: string, private readonly encryptor: Encryptor) {
    this.file = new JsonFile(filePath, () => ({}));
  }

  async get(serverId: string, name: string): Promise<string | null> {
    const locked = this.file.read()[key(serverId, name)];
    if (typeof locked !== 'string' || !(await this.encryptor.isAsyncEncryptionAvailable())) return null;
    let opened: { shouldReEncrypt: boolean; result: string };
    try {
      opened = await this.encryptor.decryptStringAsync(Buffer.from(locked, 'base64'));
    } catch {
      // Locked with a key this Mac no longer has: as good as missing, so it is asked for again.
      return null;
    }
    // safeStorage's key changed (rotated, or a stronger one): lock it again with the new one.
    if (opened.shouldReEncrypt) await this.set(serverId, name, opened.result);
    return opened.result;
  }

  async set(serverId: string, name: string, value: string): Promise<void> {
    if (!(await this.encryptor.isAsyncEncryptionAvailable())) throw new Error(`Unbiase Code can't lock ${name} on this Mac`);
    const locked = (await this.encryptor.encryptStringAsync(value)).toString('base64');
    this.file.write({ ...this.file.read(), [key(serverId, name)]: locked });
  }

  async delete(serverId: string, name: string): Promise<void> {
    const kept = this.file.read();
    delete kept[key(serverId, name)];
    this.file.write(kept);
  }
}

/**
 * The Keychain items earlier versions kept MCP secrets in, with Apple's `security` tool: their
 * access list names that tool, so any process run as the person could read one back through it, with
 * no prompt (UA-232). They are moved into EncryptedSecrets once, then deleted.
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
export async function moveLegacySecrets(legacy: LegacyKeychainSecrets, store: SecretStore): Promise<{ moved: number; remaining: boolean }> {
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
    set: async (serverId, name, value) => { await settled; return store.set(serverId, name, value); },
    delete: async (serverId, name) => { await settled; return store.delete(serverId, name); },
  };
}

/** For tests: secrets in memory. */
export class MemorySecrets implements SecretStore {
  readonly values = new Map<string, string>();

  async get(serverId: string, name: string): Promise<string | null> {
    return this.values.get(key(serverId, name)) ?? null;
  }

  async set(serverId: string, name: string, value: string): Promise<void> {
    this.values.set(key(serverId, name), value);
  }

  async delete(serverId: string, name: string): Promise<void> {
    this.values.delete(key(serverId, name));
  }
}
