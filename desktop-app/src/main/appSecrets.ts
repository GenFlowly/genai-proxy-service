import type { Encryptor } from '../runner/secrets';
import { JsonFile } from '../runner/jsonFile';

/** The app's own secrets: a name each. Values never reach a page, a CLI or a log. */
export interface AppSecretStore {
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<void>;
}

/** The names the app keeps. */
export const APP_SECRET_NAMES = {
  /** The Auth0 refresh token of the signed-in account (UA-446). */
  refreshToken: 'auth0.refreshToken',
} as const;

/**
 * The app's secrets in `app-secrets.json` in its profile, each locked with Electron's safeStorage
 * the way local MCP servers' secrets are (runner/secrets.ts EncryptedSecrets): the key is a
 * Keychain item only this app may read, and the file is the app's alone (mode 0600).
 */
export class AppSecrets implements AppSecretStore {
  private readonly file: JsonFile<Record<string, string>>;

  constructor(filePath: string, private readonly encryptor: Encryptor) {
    this.file = new JsonFile(filePath, () => ({}));
  }

  async get(name: string): Promise<string | null> {
    const locked = this.file.read()[name];
    if (typeof locked !== 'string' || !(await this.encryptor.isAsyncEncryptionAvailable())) return null;
    let opened: { shouldReEncrypt: boolean; result: string };
    try {
      opened = await this.encryptor.decryptStringAsync(Buffer.from(locked, 'base64'));
    } catch {
      return null;
    }
    if (opened.shouldReEncrypt) await this.set(name, opened.result);
    return opened.result;
  }

  async set(name: string, value: string): Promise<void> {
    if (!(await this.encryptor.isAsyncEncryptionAvailable())) throw new Error(`Unbiase Code can't lock ${name} on this Mac`);
    const locked = (await this.encryptor.encryptStringAsync(value)).toString('base64');
    this.file.write({ ...this.file.read(), [name]: locked });
  }

  async delete(name: string): Promise<void> {
    const kept = this.file.read();
    delete kept[name];
    this.file.write(kept);
  }
}

/** For tests: the app's secrets in memory. */
export class MemoryAppSecrets implements AppSecretStore {
  readonly values = new Map<string, string>();

  async get(name: string): Promise<string | null> {
    return this.values.get(name) ?? null;
  }

  async set(name: string, value: string): Promise<void> {
    this.values.set(name, value);
  }

  async delete(name: string): Promise<void> {
    this.values.delete(name);
  }
}
