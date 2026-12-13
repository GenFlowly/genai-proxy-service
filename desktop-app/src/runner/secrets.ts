import { spawn } from 'child_process';

/**
 * Where a local MCP server's secrets live: the Mac's Keychain. Our app keeps only their names; the
 * values never leave this Mac, and never go into a CLI's MCP setup or a log.
 */
export interface SecretStore {
  /** The value, or null when there is none: a missing secret is never given a default. */
  get(serverId: string, name: string): Promise<string | null>;
  set(serverId: string, name: string, value: string): Promise<void>;
  delete(serverId: string, name: string): Promise<void>;
}

/** The Keychain item's service; the account is "<server id>/<secret name>". */
export const KEYCHAIN_SERVICE = 'Unbiase Code MCP';

/** A value in `security -i`'s command language: quoted, with its quotes and backslashes escaped. */
function quoted(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Runs one `security` command through its interactive mode, so a secret is passed on stdin and
 * never appears in the process list.
 */
function security(command: string, runner = 'security'): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(runner, ['-i'], { stdio: ['pipe', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('error', () => resolve({ code: 1, stdout: '' }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout }));
    child.stdin.end(`${command}\n`);
  });
}

export class KeychainSecrets implements SecretStore {
  constructor(private readonly runner = 'security') {}

  async get(serverId: string, name: string): Promise<string | null> {
    const { stdout } = await security(`find-generic-password -s ${quoted(KEYCHAIN_SERVICE)} -a ${quoted(`${serverId}/${name}`)} -w`, this.runner);
    // Interactive mode echoes a prompt; the password is the line after it, and nothing when missing.
    const value = stdout.split('\n').map((line) => line.replace(/^security> ?/, '')).find((line) => line.length > 0);
    return value && !/could not be found|SecKeychainSearch/.test(value) ? value : null;
  }

  async set(serverId: string, name: string, value: string): Promise<void> {
    const { code } = await security(
      `add-generic-password -U -s ${quoted(KEYCHAIN_SERVICE)} -a ${quoted(`${serverId}/${name}`)} -l ${quoted(`Unbiase Code: ${name}`)} -w ${quoted(value)}`,
      this.runner,
    );
    if (code !== 0) throw new Error(`the Keychain didn't keep ${name}`);
  }

  async delete(serverId: string, name: string): Promise<void> {
    await security(`delete-generic-password -s ${quoted(KEYCHAIN_SERVICE)} -a ${quoted(`${serverId}/${name}`)}`, this.runner);
  }
}

/** For tests: secrets in memory. */
export class MemorySecrets implements SecretStore {
  readonly values = new Map<string, string>();

  async get(serverId: string, name: string): Promise<string | null> {
    return this.values.get(`${serverId}/${name}`) ?? null;
  }

  async set(serverId: string, name: string, value: string): Promise<void> {
    this.values.set(`${serverId}/${name}`, value);
  }

  async delete(serverId: string, name: string): Promise<void> {
    this.values.delete(`${serverId}/${name}`);
  }
}
