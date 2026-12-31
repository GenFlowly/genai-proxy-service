import { describeError, RunnerLog } from '../runner/log';
import type { JsonFile } from '../runner/jsonFile';

type Fetch<Init> = (url: string, init: Init) => Promise<Response>;

/** The app's own calls, none of whose answers Chromium keeps in the profile: an account's chats and keys are among them (UA-841). */
export function uncached<Init extends object>(fetch: Fetch<Init & { cache: 'no-store' }>): Fetch<Init> {
  return (url, init) => fetch(url, { ...init, cache: 'no-store' });
}

export interface NetCacheDeps {
  /** Electron's session.clearCache. */
  clear(): Promise<void>;
  /** Whether the cache was emptied since it was last owed. A profile without the file is one of a version whose calls were cached. */
  done: Pick<JsonFile<{ cleared?: boolean }>, 'read' | 'write'>;
  log: RunnerLog['write'];
}

/** Chromium's cache in the profile, which holds what the page and earlier versions of the app were answered. */
export class NetCache {
  constructor(private readonly deps: NetCacheDeps) {}

  /** An account's data leaves this Mac: the cache is emptied, at the next start if it can't be now. */
  async clear(): Promise<void> {
    const { clear, done, log } = this.deps;
    try {
      done.write({ cleared: false });
      await clear();
      done.write({ cleared: true });
    } catch (error) {
      log('network cache not cleared', { error: describeError(error) });
    }
  }

  /** At a start: once after the update that brought this, and after a `clear` that didn't get to its end. */
  async clearOwed(): Promise<void> {
    if (this.deps.done.read().cleared !== true) await this.clear();
  }
}
