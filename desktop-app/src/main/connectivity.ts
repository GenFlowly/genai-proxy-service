/**
 * Whether this Mac reaches the internet and our cloud (I-9 rule 38), for the page over the bridge:
 * `navigator.onLine` in the window says online on many networks that reach nothing. The probe asks
 * our release feed (public, cheap, the URL the updater already calls) with a HEAD; any answer at
 * all is the internet and the cloud. No answer: the internet is still up when the feed's host
 * resolves (our cloud alone is out of reach, which only pauses sync), and down when it doesn't or
 * when the OS says the network is gone. The OS's flag is looked at every second, so a network
 * pulled or switched off shows within 5 s with no request at all; while up the feed is asked only
 * every ONLINE_PROBE_MS (a network that is up but reaches nothing), so an open app never keeps our
 * cloud awake; while down it is asked again within seconds, so the return shows within 5 s.
 */

export interface ConnectivityState {
  internet: boolean;
  cloud: boolean;
}

export interface ConnectivityDeps {
  /** The URL asked: the release feed, or a test's own. */
  probeUrl: string;
  /** The OS's view of the network (Electron's net.isOnline): false means no network at all. */
  isOnline(): boolean;
  /** One HEAD to the probe URL; resolves on any answer, rejects on none. */
  head(url: string, timeoutMs: number): Promise<unknown>;
  /** Resolves when the host name resolves over DNS; rejects otherwise. */
  resolve(host: string, timeoutMs: number): Promise<unknown>;
  log?(event: string, fields: { internet: boolean; cloud: boolean }): void;
  /** How often a Mac that reaches everything asks; ONLINE_PROBE_MS unless a test says. */
  onlineProbeMs?: number;
  setTimer?(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimer?(timer: ReturnType<typeof setTimeout>): void;
}

/** How often the OS's network is looked at: no request, just its flag. */
export const WATCH_MS = 1000;
/** How often a Mac that reaches everything asks again. */
export const ONLINE_PROBE_MS = 60_000;
/** How soon a Mac that reaches nothing asks again: its return shows within 5 s. */
export const OFFLINE_PROBE_MS = [1000, 2000, 3000] as const;
/** A failure elsewhere asks again only this long after the last probe: one vendor that is down doesn't have our feed asked each time. */
export const SUSPECT_MS = 5000;
/** How long one probe may take. */
export const PROBE_TIMEOUT_MS = 3000;
/** A failed probe is asked again this soon before the Mac counts as offline, so one lost packet isn't an outage. */
export const CONFIRM_MS = 500;

const IP_LITERAL = /^(\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:]+\])$/i;

export class Connectivity {
  private current: ConnectivityState = { internet: true, cloud: true };
  private readonly listeners = new Set<(state: ConnectivityState) => void>();
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private watchTimer: ReturnType<typeof setTimeout> | null = null;
  private wasOnline = true;
  private failures = 0;
  private probing: Promise<void> | null = null;
  private probedAt = -Infinity;
  private stopped = true;

  constructor(private readonly deps: ConnectivityDeps) {}

  get state(): ConnectivityState {
    return this.current;
  }

  /** Hears every change of the state; returns the unsubscribe. */
  onChange(listener: (state: ConnectivityState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.wasOnline = this.deps.isOnline();
    this.watch();
    void this.probe();
  }

  stop(): void {
    this.stopped = true;
    this.clear(this.probeTimer);
    this.clear(this.watchTimer);
    this.probeTimer = null;
    this.watchTimer = null;
  }

  /** Asks now: after a wake from sleep, or when something suggests the network changed. */
  probeNow(): void {
    if (!this.stopped) void this.probe();
  }

  /** A call elsewhere got no answer: the network may be up and reach nothing, which only a probe tells. */
  suspect(): void {
    if (this.current.internet && Date.now() - this.probedAt >= SUSPECT_MS) this.probeNow();
  }

  /**
   * Whether a call to our cloud can get through, for one that would else wait on a network that answers nothing.
   * Without internet it is no at once: that is asked again within seconds anyway. With our cloud alone out of
   * reach the feed is asked now, as its own next turn may be a minute away.
   */
  async reachesCloud(): Promise<boolean> {
    if (this.current.internet && !this.current.cloud) await this.probe();
    return this.current.cloud;
  }

  /** One probe at a time: asked while one runs, this is that one. */
  private probe(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.probing ??= this.ask().finally(() => { this.probing = null; });
    return this.probing;
  }

  private async ask(): Promise<void> {
    this.probedAt = Date.now();
    this.clear(this.probeTimer);
    this.probeTimer = null;
    const next = await this.check();
    if (this.stopped) return;
    if (next.internet && next.cloud) {
      this.failures = 0;
      this.set(next);
      this.schedule(this.onlineMs);
      return;
    }
    this.failures += 1;
    // One miss from a Mac that reached everything is asked again at once before it counts.
    if (this.failures === 1 && this.current.internet && this.current.cloud && this.deps.isOnline()) {
      this.schedule(CONFIRM_MS);
      return;
    }
    this.set(next);
    const step = Math.min(this.failures - 1, OFFLINE_PROBE_MS.length - 1);
    this.schedule(next.internet ? this.onlineMs : OFFLINE_PROBE_MS[Math.max(step, 0)]);
  }

  private get onlineMs(): number {
    return this.deps.onlineProbeMs ?? ONLINE_PROBE_MS;
  }

  private async check(): Promise<ConnectivityState> {
    if (!this.deps.isOnline()) return { internet: false, cloud: false };
    try {
      await this.deps.head(this.deps.probeUrl, PROBE_TIMEOUT_MS);
      return { internet: true, cloud: true };
    } catch {
      // No answer from our feed: is it the internet, or our cloud alone?
    }
    const host = hostOf(this.deps.probeUrl);
    if (!host || IP_LITERAL.test(host) || host === 'localhost') return { internet: false, cloud: false };
    try {
      await this.deps.resolve(host, PROBE_TIMEOUT_MS);
      return { internet: true, cloud: false };
    } catch {
      return { internet: false, cloud: false };
    }
  }

  /** Looks at the OS's flag every WATCH_MS: gone is offline at once; back is asked about at once. */
  private watch(): void {
    if (this.stopped) return;
    const online = this.deps.isOnline();
    if (online !== this.wasOnline) {
      this.wasOnline = online;
      if (!online) {
        this.failures = Math.max(this.failures, 1);
        this.set({ internet: false, cloud: false });
      }
      void this.probe();
    }
    this.watchTimer = this.timer(() => this.watch(), WATCH_MS);
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    this.clear(this.probeTimer);
    this.probeTimer = this.timer(() => void this.probe(), ms);
  }

  private set(next: ConnectivityState): void {
    if (next.internet === this.current.internet && next.cloud === this.current.cloud) return;
    this.current = { internet: next.internet, cloud: next.cloud };
    this.deps.log?.('connectivity', { internet: next.internet, cloud: next.cloud });
    for (const listener of this.listeners) listener(this.current);
  }

  private timer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const timer = (this.deps.setTimer ?? setTimeout)(fn, ms);
    (timer as { unref?: () => void }).unref?.();
    return timer;
  }

  private clear(timer: ReturnType<typeof setTimeout> | null): void {
    if (timer) (this.deps.clearTimer ?? clearTimeout)(timer);
  }
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}
