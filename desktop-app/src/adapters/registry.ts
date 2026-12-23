import { AdapterInfo } from '../runner/api';
import { CliModels } from './models';
import { Adapter, CheckResult } from './types';

/** How long a check stands: each one starts the CLI twice, and heartbeats come every 15 s. */
export const CHECK_TTL_MS = 5 * 60_000;

/** The adapters this app has, and what each found on this Mac, checked at most every 5 minutes. */
export class AdapterRegistry {
  private readonly checks = new Map<string, { at: number; result: Promise<CheckResult> }>();

  constructor(
    private readonly adapters: readonly Adapter[],
    private readonly now: () => number = Date.now,
    private readonly ttlMs = CHECK_TTL_MS,
  ) {}

  get(id: string): Adapter | undefined {
    return this.adapters.find((adapter) => adapter.id === id);
  }

  check(id: string, fresh = false): Promise<CheckResult> {
    const adapter = this.get(id);
    if (!adapter) return Promise.resolve({ installed: false });
    const cached = this.checks.get(id);
    if (!fresh && cached && this.now() - cached.at < this.ttlMs) return cached.result;
    const result = adapter.check().catch((): CheckResult => ({ installed: false }));
    this.checks.set(id, { at: this.now(), result });
    return result;
  }

  /** Each installed CLI's list of models, by adapter id (UA-561); a CLI without one is left out. */
  async models(): Promise<Record<string, CliModels>> {
    const lists = await Promise.all(this.adapters.map(async (adapter): Promise<[string, CliModels] | null> => {
      if (!adapter.models) return null;
      const { installed, version } = await this.check(adapter.id);
      if (!installed) return null;
      const list = await adapter.models(version).catch(() => null);
      return list ? [adapter.id, list] : null;
    }));
    return Object.fromEntries(lists.filter((entry): entry is [string, CliModels] => entry !== null));
  }

  /** What the runner tells the server it has. */
  async infos(): Promise<AdapterInfo[]> {
    return Promise.all(this.adapters.map(async (adapter) => {
      const { installed, version, signedIn } = await this.check(adapter.id);
      return { id: adapter.id, installed, ...(version && { version }), ...(signedIn !== undefined && { signedIn }) };
    }));
  }
}
