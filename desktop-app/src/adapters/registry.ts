import { AdapterInfo } from '../runner/api';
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

  /** What the runner tells the server it has. */
  async infos(): Promise<AdapterInfo[]> {
    return Promise.all(this.adapters.map(async (adapter) => {
      const { installed, version, signedIn } = await this.check(adapter.id);
      return { id: adapter.id, installed, ...(version && { version }), ...(signedIn !== undefined && { signedIn }) };
    }));
  }
}
