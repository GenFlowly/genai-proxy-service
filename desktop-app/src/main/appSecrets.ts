import type { Secrets } from '../runner/secrets';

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
  /** The private half of this Mac's device key, PEM (UA-633): one per Mac, whatever the account. */
  deviceKey: 'device.privateKey',
} as const;

/**
 * The `app` namespace of the secret vault (runner/secrets.ts SecretVault, UA-463): the identity
 * service's view, locked with Electron's safeStorage in `secrets.json` the way local MCP servers'
 * secrets are. Built over the one vault main.ts holds.
 */
export class AppSecrets implements AppSecretStore {
  constructor(private readonly vault: Secrets) {}

  get(name: string): Promise<string | null> {
    return this.vault.get('app', name);
  }

  set(name: string, value: string): Promise<void> {
    return this.vault.set('app', name, value);
  }

  delete(name: string): Promise<void> {
    return this.vault.delete('app', name);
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
