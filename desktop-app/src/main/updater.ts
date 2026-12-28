import type { LogFields } from '../runner/log';
import type { Timers } from '../runner/runner';
import type { UpdateFiles } from './updateFiles';

/**
 * How far a download is: the bytes so far, the whole when the server said, and whether Squirrel
 * is now checking the downloaded file (the bytes are all in).
 */
export interface DownloadProgress {
  received: number;
  total: number | null;
  verifying: boolean;
}

/** The whole number of percent downloaded, or null while the whole isn't known. */
export function percentDownloaded(progress: DownloadProgress | undefined): number | null {
  if (!progress) return null;
  if (progress.verifying) return 100;
  if (progress.total === null) return null;
  return Math.min(100, Math.floor((progress.received / progress.total) * 100));
}

/**
 * What the menus, the menu bar and the page show of the updater. It never holds an error, a URL or
 * a path: the log has what went wrong.
 */
export type UpdateState =
  | { kind: 'idle'; currentVersion: string }
  /** Sent once after Check for Updates… found nothing; the state then reads idle. */
  | { kind: 'up-to-date'; currentVersion: string }
  | { kind: 'available'; currentVersion: string; version: string; notes: string; dismissed: boolean }
  /**
   * The feed's release doesn't run on this Mac: built for another kind (`arch`, an arm64 release on
   * an Intel Mac), or for a later macOS (`minimumMacOS`, set only then). It is never downloaded.
   */
  | { kind: 'unsupported'; currentVersion: string; version: string; arch: string; minimumMacOS?: string }
  | { kind: 'downloading'; currentVersion: string; version: string; progress: DownloadProgress }
  /** `afterJob` and `afterImport`: a restart is waiting for the running coding job, or import, to end. */
  | { kind: 'ready'; currentVersion: string; version: string; afterJob: boolean; afterImport: boolean; onQuit: boolean }
  | { kind: 'failed'; currentVersion: string; version: string; dismissed: boolean }
  /**
   * This version may no longer run coding jobs. `version` is the release to update to, when known;
   * `unsupported` when that release is for another kind of Mac, so there is nothing to download.
   */
  | { kind: 'update-required'; currentVersion: string; minimumVersion: string; version?: string; downloading: boolean; progress?: DownloadProgress; failed: boolean; unsupported?: true; minimumMacOS?: string };

/**
 * What the person can choose. `update` is the consent to download; `later` hides the toast until
 * the next launch; `restart` installs now, or once the running coding job and import end; `install-on-quit`
 * leaves it to the next quit; `retry` downloads again; `check` is Check for Updates….
 * `update-and-restart` is the consent and the restart in one.
 */
export const UPDATE_ACTIONS = ['update', 'update-and-restart', 'later', 'restart', 'install-on-quit', 'retry', 'check'] as const;
export type UpdateAction = (typeof UPDATE_ACTIONS)[number];

export function isUpdateAction(value: unknown): value is UpdateAction {
  return typeof value === 'string' && (UPDATE_ACTIONS as readonly string[]).includes(value);
}

/** The first check comes 30 s after launch, then one every 6 hours. */
export const FIRST_CHECK_MS = 30_000;
export const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const FEED_TIMEOUT_MS = 20_000;
/** The most of a release's notes the page gets. */
export const MAX_NOTES = 2_000;

/** A version as major.minor.patch numbers, or null when it isn't one. */
export function parseVersion(version: unknown): [number, number, number] | null {
  const match = typeof version === 'string' ? /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})$/.exec(version) : null;
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** Whether `a` is a later version than `b`, part by part as numbers (0.10.0 is later than 0.9.0). */
export function isNewer(a: string, b: string): boolean {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

/** The Macs a release runs on: `universal` (every Mac), else Node's name for the CPU it was built for (`arm64`). */
export const UNIVERSAL = 'universal';

export interface Release {
  version: string;
  notes: string;
  arch: string;
  /** The oldest macOS it runs on (`14.0`); null for a release from before the key, which runs on any. */
  minimumMacOS: string | null;
  /** The engine version it is paired with: downloaded before the release is installed (UA-601). */
  engine: string | null;
}

/** Whether a release built for `arch` runs on a Mac whose CPU Node calls `hostArch`. */
export function runsOn(arch: string, hostArch: string): boolean {
  return arch === UNIVERSAL || arch === hostArch;
}

/** A macOS version's numbers: 14.4.1 is [14, 4, 1]; null when it isn't one. */
function macOSParts(version: string): number[] | null {
  return /^\d+(\.\d+){0,2}$/.test(version) ? version.split('.').map(Number) : null;
}

/** Whether a Mac on `hostMacOS` meets `minimum`; a release with none, or a Mac whose version isn't known, does. */
export function macOSAllows(minimum: string | null, hostMacOS: string | null): boolean {
  const need = minimum ? macOSParts(minimum) : null;
  const have = hostMacOS ? macOSParts(hostMacOS) : null;
  if (!need || !have) return true;
  for (let i = 0; i < 3; i++) {
    const [a, b] = [have[i] ?? 0, need[i] ?? 0];
    if (a !== b) return a > b;
  }
  return true;
}

/** A release the feed lists, with the link to its zip (signed, so it never reaches the state or the log). */
export interface ListedRelease extends Release {
  url: string | null;
  /** The zip's SHA-256, lowercase hex, as the release workflow computed it; null when the feed gives none (UA-711). */
  sha256: string | null;
}

const SHA256 = /^[0-9a-f]{64}$/;

/**
 * Our feed, `GET /api/v1/desktop/releases`: the newest release, every release it lists to update
 * to (the newest, then for each kind of Mac that one doesn't run on the newest that does), and the
 * oldest version that may still run jobs.
 */
export interface Feed {
  currentRelease: ListedRelease;
  releases: ListedRelease[];
  minimumVersion: string | null;
}

/** A `releases` entry of the feed; null when its version isn't one. */
function listedRelease(entry: unknown): ListedRelease | null {
  type Fields = { notes?: unknown; url?: unknown; arch?: unknown; minimumMacOS?: unknown; engine?: unknown; sha256?: unknown };
  const { version, updateTo, ...own } = (entry && typeof entry === 'object' ? entry : {}) as Fields & { version?: unknown; updateTo?: Fields | null };
  if (typeof version !== 'string' || !parseVersion(version)) return null;
  const notes = typeof updateTo?.notes === 'string' ? updateTo.notes.slice(0, MAX_NOTES) : '';
  const url = typeof updateTo?.url === 'string' && /^https?:\/\//.test(updateTo.url) ? updateTo.url : null;
  const text = (key: keyof Fields) => [own[key], updateTo?.[key]].find((value) => typeof value === 'string' && value.trim() !== '') as string | undefined;
  const arch = text('arch');
  const minimumMacOS = text('minimumMacOS')?.trim() ?? null;
  const engine = text('engine')?.trim() ?? null;
  const sha256 = text('sha256')?.trim().toLowerCase() ?? null;
  return {
    version, notes, arch: arch ? arch.trim().toLowerCase() : UNIVERSAL, url,
    minimumMacOS: minimumMacOS && macOSParts(minimumMacOS) ? minimumMacOS : null, engine: engine && parseVersion(engine) ? engine : null,
    sha256: sha256 && SHA256.test(sha256) ? sha256 : null,
  };
}

/**
 * The feed's body, in Squirrel.Mac's JSON format: `currentRelease`, an optional `minimumVersion`,
 * and `releases`, which must list the current release (Squirrel downloads its `updateTo.url`) and
 * may list earlier ones. A listed release's `arch` (ours, on the entry or in `updateTo`) says which
 * Macs it runs on; a release without one is universal. Null when the body isn't a feed.
 */
export function parseFeed(body: unknown): Feed | null {
  if (!body || typeof body !== 'object') return null;
  const { currentRelease, minimumVersion, releases } = body as Record<string, unknown>;
  if (typeof currentRelease !== 'string' || !parseVersion(currentRelease)) return null;
  if (minimumVersion !== undefined && minimumVersion !== null && !parseVersion(minimumVersion)) return null;
  const listed = Array.isArray(releases) ? releases.map(listedRelease).filter((release): release is ListedRelease => release !== null) : [];
  const current = listed.find((release) => release.version === currentRelease);
  if (!current) return null;
  return { currentRelease: current, releases: listed, minimumVersion: (minimumVersion as string | undefined) ?? null };
}

/** Whether a release runs on this Mac: its CPU (`arch`) and its macOS (`minimumMacOS`). */
export function runsHere(release: Pick<Release, 'arch' | 'minimumMacOS'>, hostArch: string, hostMacOS: string | null = null): boolean {
  return runsOn(release.arch, hostArch) && macOSAllows(release.minimumMacOS, hostMacOS);
}

/**
 * The release a Mac on `currentVersion`, whose CPU Node calls `hostArch`, on `hostMacOS`, updates to:
 * the newest the feed lists, up to its current release, that runs on this Mac and is later than this
 * version. When none does but the current release is later, that one, which this Mac can't run. Null
 * when nothing is later.
 */
export function releaseFor(feed: Feed, currentVersion: string, hostArch: string, hostMacOS: string | null = null): ListedRelease | null {
  const newest = feed.currentRelease;
  let best: ListedRelease | null = null;
  for (const release of feed.releases) {
    if (!runsHere(release, hostArch, hostMacOS) || !isNewer(release.version, currentVersion) || isNewer(release.version, newest.version)) continue;
    if (!best || isNewer(release.version, best.version)) best = release;
  }
  return best ?? (isNewer(newest.version, currentVersion) ? newest : null);
}

/** An error's message for the log, with any URL taken out: a download's address is signed. */
export function logMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]').slice(0, 300);
}

/**
 * The parts of Electron's autoUpdater (Squirrel.Mac) the updater uses. Squirrel reports no progress,
 * so the updater downloads the zip itself and hands Squirrel a feed on this Mac that points at the
 * file: Squirrel's own download is then a local copy, before its signature check. Once Squirrel has
 * the update it installs it at the next quit, whatever happens after, so the updater calls none of
 * this before the person has said yes.
 */
export interface AutoUpdaterLike {
  setFeedURL(options: { url: string; serverType: 'json' }): void;
  checkForUpdates(): void;
  quitAndInstall(): void;
  on(event: 'update-available' | 'update-not-available' | 'update-downloaded', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

export type FeedFetch = (url: string, init: { signal?: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;

/** What the updater needs of the app's coding jobs and agent data imports. */
export interface UpdaterHost {
  jobRunning(): boolean;
  /** A restart is waiting for the running job: take no new ones. */
  holdJobs(): void;
  /** The restart was called off: take jobs again. */
  resumeJobs(): void;
  /** Squirrel is about to close every window: no question may open one again. False when it couldn't restart after all. */
  leaving(is: boolean): void;
  /** Ends the running job and reports it as stopped. */
  endJob(): Promise<void>;
  importRunning(): boolean;
  /** Cancels the running import, which is recorded as cancelled. */
  cancelImport(): Promise<void>;
}

export interface UpdaterOptions {
  /** `<apiOrigin>/api/v1/desktop/releases`. */
  feedUrl: string;
  /** app.getVersion(). */
  currentVersion: string;
  /** This Mac's CPU as Node names it (`arm64`, `x64`); process.arch unless given. */
  arch?: string;
  /** This Mac's macOS version (`14.4.1`, process.getSystemVersion()); a release for a later one is declined. */
  macOS?: string | null;
  /**
   * The engine packages (UA-601): a release paired with an engine version has it downloaded and
   * checked before the release itself, so the new app finds it in place. Left out, nothing is.
   */
  engine?: { download(version: string, progress: (received: number, total: number | null) => void): Promise<void> };
  autoUpdater: AutoUpdaterLike;
  host: UpdaterHost;
  files: UpdateFiles;
  log: (event: string, fields?: LogFields) => void;
  fetch?: FeedFetch;
  timers?: Timers;
  firstCheckMs?: number;
  checkEveryMs?: number;
}

/** Where the download stands once the person has said yes. */
type Phase = 'none' | 'downloading' | 'ready' | 'failed';

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Finds a new version of the app on its own and installs it only with the person's consent. It
 * reads our feed itself, 30 s after launch, every 6 hours and on Check for Updates…; the newest
 * release this Mac can run, when later than this version, is `available`. Only Update downloads it,
 * with progress, and then hands it to Squirrel from this Mac (`downloading`, then `ready`, or
 * `failed`). Restart installs it now, or once the running coding job and agent data import have
 * ended; a quit installs it anyway. A later release found while one waits (by a check, or by the
 * feed read that Restart starts with) is downloaded in its place, the person's choice of when to
 * install standing, so no one installs a release that was already out of date. A feed or a server
 * that needs a later version makes it `update-required`, whose restart ends a running job and
 * cancels an import rather than wait: the server refuses the job's events anyway. When no later
 * release runs here, the newest, built for another kind of Mac (an arm64 release read on an Intel
 * Mac), is `unsupported`: the page is told once, and nothing is downloaded whatever is chosen, so
 * this Mac stays on the version it has. Every change is a line in the runner's log.
 */
export class Updater {
  /** The feed's release, when it is later than this version. */
  private release: Release | null = null;
  /** The oldest version the feed and the server still take, when later than this one. */
  private requiredByFeed: string | null = null;
  private requiredByServer: string | null = null;
  private phase: Phase = 'none';
  /** The version being downloaded, downloaded, or that failed to. */
  private target: string | null = null;
  /** The version Squirrel has downloaded: the next quit installs it, whatever else happens. */
  private staged: string | null = null;
  /** The version the person said Not now to, for this launch. */
  private dismissed: string | null = null;
  /** A restart is waiting for the running coding job or import to end. */
  private waiting = false;
  private onQuit = false;
  private restartWhenReady = false;
  private restarting = false;
  private listening = false;
  /** The local feed URL Squirrel was last given. */
  private feedUrl: string | null = null;
  private progress: DownloadProgress = { received: 0, total: null, verifying: false };
  /** Counts the downloads, so a download that was given up on changes nothing when it ends. */
  private attempt = 0;
  /** The feed has been read at least once (a release, or none): the arch of what it offers is known. */
  private feedRead = false;
  private readonly arch: string;
  private readonly macOS: string | null;
  private timer: unknown = null;
  private current: UpdateState;
  private readonly listeners: ((state: UpdateState) => void)[] = [];
  private readonly timers: Timers;
  private readonly fetchImpl: FeedFetch;

  constructor(private readonly options: UpdaterOptions) {
    this.timers = options.timers ?? { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) };
    this.fetchImpl = options.fetch ?? fetch;
    this.arch = options.arch ?? process.arch;
    this.macOS = options.macOS ?? null;
    this.current = this.derive();
  }

  get state(): UpdateState {
    return this.current;
  }

  /** Set just before Squirrel is asked to quit and install: the app lets its windows close and quits. */
  get installing(): boolean {
    return this.restarting;
  }

  /** Whether new coding jobs wait: a restart is waiting for running work, or is under way. */
  get holdsJobs(): boolean {
    return this.waiting || this.restarting;
  }

  onState(listener: (state: UpdateState) => void): void {
    this.listeners.push(listener);
  }

  /** Checks the feed after the first wait, then on every interval. */
  start(): void {
    this.schedule(this.options.firstCheckMs ?? FIRST_CHECK_MS);
  }

  stop(): void {
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
  }

  async action(action: UpdateAction): Promise<void> {
    switch (action) {
      case 'check':
        return this.check(true);
      case 'update':
        if (this.canDownload()) await this.download();
        return;
      case 'update-and-restart':
        if (this.phase === 'ready') return this.restartLatest();
        this.restartWhenReady = true;
        if (this.canDownload()) await this.download();
        return;
      case 'retry':
        if (this.phase === 'failed') await this.download();
        return;
      case 'later': {
        const state = this.current;
        if (state.kind === 'available' || state.kind === 'failed') {
          this.dismissed = state.version;
          this.emit();
        }
        return;
      }
      case 'restart':
        return this.restartLatest();
      case 'install-on-quit':
        if (this.phase !== 'ready') return;
        this.onQuit = true;
        this.restartWhenReady = false;
        if (this.waiting) {
          this.waiting = false;
          this.options.host.resumeJobs();
        }
        this.emit();
        return;
    }
  }

  /**
   * The server refused this version (a runner call's 426): it needs `minimumVersion`, and offers
   * `currentRelease` when it says. The 426 doesn't say which Macs that release runs on, so the
   * feed is read now if it hasn't been: an Intel Mac must learn of an arm64 release before anyone
   * can choose Update and Restart.
   */
  required(minimumVersion: string, currentRelease: string | null): void {
    this.requiredByServer = minimumVersion;
    if (!this.release && currentRelease && isNewer(currentRelease, this.options.currentVersion)) this.release = { version: currentRelease, notes: '', arch: UNIVERSAL, minimumMacOS: null, engine: null };
    this.emit();
    if (!this.feedRead) void this.check(false);
  }

  /** The server takes this version again. */
  notRequired(): void {
    if (this.requiredByServer === null) return;
    this.requiredByServer = null;
    this.emit();
  }

  /** A coding job or an import ended: a restart that waited happens now, unless the other still runs. */
  workEnded(): void {
    if (!this.waiting || this.phase !== 'ready' || this.restarting) return;
    if (this.busy()) this.emit();
    else this.install();
  }

  private busy(): boolean {
    return this.options.host.jobRunning() || this.options.host.importRunning();
  }

  private schedule(ms: number): void {
    this.stop();
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      void this.check(false).finally(() => this.schedule(this.options.checkEveryMs ?? CHECK_EVERY_MS));
    }, ms);
  }

  private async check(manual: boolean): Promise<void> {
    const feed = await this.readFeed();
    if (feed === undefined) return;
    this.feedRead = true;
    const { currentVersion } = this.options;
    this.release = feed ? releaseFor(feed, currentVersion, this.arch, this.macOS) : null;
    this.requiredByFeed = feed?.minimumVersion && isNewer(feed.minimumVersion, currentVersion) ? feed.minimumVersion : null;
    if (manual && this.release) this.dismissed = null;
    const changed = this.emit();
    if (this.overtaken()) return this.replace();
    if (!manual) return;
    // Check for Updates… always gets an answer: nothing new, or what there is, again if need be.
    if (this.current.kind === 'idle') this.upToDate();
    else if (!changed) this.notify(this.current);
  }

  /** The feed; null when no release is published (404); undefined when it couldn't be read, which is logged. */
  private async readFeed(): Promise<Feed | null | undefined> {
    let response;
    try {
      response = await this.fetchImpl(this.options.feedUrl, { signal: AbortSignal.timeout(FEED_TIMEOUT_MS) });
    } catch (error) {
      this.options.log('update feed unreachable', { message: logMessage(error) });
      return undefined;
    }
    if (response.status === 404) {
      this.options.log('update feed: no release');
      return null;
    }
    if (response.status !== 200) {
      this.options.log(`update feed: ${response.status}`);
      return undefined;
    }
    const feed = parseFeed(parseJson(await response.text().catch(() => '')));
    if (!feed) {
      this.options.log('update feed malformed');
      return undefined;
    }
    this.options.log('update feed', { currentRelease: feed.currentRelease.version, arch: feed.currentRelease.arch, minimumMacOS: feed.currentRelease.minimumMacOS, minimumVersion: feed.minimumVersion });
    return feed;
  }

  /** The later of the feed's and the server's minimum, while this version is below it. */
  private minimum(): string | null {
    const [feed, server] = [this.requiredByFeed, this.requiredByServer];
    if (feed && server) return isNewer(feed, server) ? feed : server;
    return feed ?? server;
  }

  /** A release this Mac can run is out that is later than the one downloaded and waiting. */
  private overtaken(): boolean {
    const { release, target } = this;
    return this.phase === 'ready' && !this.restarting && !!release && !!target && runsHere(release, this.arch, this.macOS) && isNewer(release.version, target);
  }

  /**
   * Downloads the later release in place of the one waiting: Squirrel installs the one it was handed
   * last. A restart that waited for work happens once the new one is in, and When I quit stands.
   * Should the download fail, the one waiting is still there (see failed).
   */
  private async replace(): Promise<void> {
    this.options.log('update overtaken', { version: this.target, by: this.release?.version ?? null });
    if (this.waiting) {
      this.waiting = false;
      this.restartWhenReady = true;
      this.options.host.resumeJobs();
    }
    this.phase = 'none';
    await this.download();
  }

  /**
   * Restart, and Update and Restart once the download is in: the feed is read first, so a later
   * release this Mac can run is downloaded in place of the one waiting and the restart follows it;
   * else the one waiting installs now, as it does when the feed can't be read.
   */
  private async restartLatest(): Promise<void> {
    if (this.phase !== 'ready' || this.restarting) return;
    this.restartWhenReady = true;
    await this.check(false);
    if (this.phase === 'ready') this.restart();
  }

  /** The feed's release is for another kind of Mac or a later macOS: Squirrel must never be handed the feed. */
  private unsupported(): boolean {
    return this.release !== null && !runsHere(this.release, this.arch, this.macOS);
  }

  /** The macOS the feed's release needs, when it is above this Mac's and its CPU is right: what the toast names. */
  private needsMacOS(): string | null {
    const release = this.release;
    if (!release || !runsOn(release.arch, this.arch) || macOSAllows(release.minimumMacOS, this.macOS)) return null;
    return release.minimumMacOS;
  }

  private canDownload(): boolean {
    return !this.unsupported() && (!!this.release || this.phase === 'failed' || !!this.minimum());
  }

  /**
   * The person said yes: the feed is read again for a fresh link, the zip downloads with progress,
   * and Squirrel gets it from this Mac. One download at a time.
   */
  private async download(): Promise<void> {
    if (this.phase === 'downloading' || this.phase === 'ready' || this.unsupported()) return;
    const version = this.release?.version ?? this.target ?? this.minimum();
    if (!version) return;
    const attempt = ++this.attempt;
    this.target = version;
    this.phase = 'downloading';
    this.dismissed = null;
    this.progress = { received: 0, total: null, verifying: false };
    this.options.log('update download started', { version });
    this.emit();
    try {
      const feed = await this.readFeed();
      if (feed === undefined) throw new Error('The feed could not be read');
      if (feed === null) throw new Error('The feed offers no release');
      const release = releaseFor(feed, this.options.currentVersion, this.arch, this.macOS);
      if (!release) throw new Error(`The feed offers ${feed.currentRelease.version}, which is not later than this version`);
      if (!runsOn(release.arch, this.arch)) throw new Error(`The feed offers a release for ${release.arch}, which this Mac (${this.arch}) can't run`);
      if (!macOSAllows(release.minimumMacOS, this.macOS)) throw new Error(`The feed offers a release for macOS ${release.minimumMacOS}, above this Mac's ${this.macOS}`);
      if (this.staged && !isNewer(release.version, this.staged)) throw new Error(`The feed offers ${release.version}, which is not later than the one downloaded`);
      if (!release.url) throw new Error('The feed has no download link');
      // The zip is checked against the feed's digest before Squirrel sees it (UA-711): a release without one isn't installed.
      if (!release.sha256) throw new Error('The feed gives no SHA-256 for the download');
      if (attempt !== this.attempt) return;
      if (release.version !== this.target) {
        this.target = release.version;
        this.emit();
      }
      if (release.engine && this.options.engine) {
        this.options.log('update engine download', { version: release.version, engine: release.engine });
        await this.options.engine.download(release.engine, (received, total) => {
          if (attempt === this.attempt) this.progressed(received, total);
        });
        if (attempt !== this.attempt) return;
        this.progress = { received: 0, total: null, verifying: false };
      }
      const file = await this.options.files.download(release.url, release.version, (received, total) => {
        if (attempt === this.attempt) this.progressed(received, total);
      }, release.sha256);
      if (attempt !== this.attempt) return;
      this.progress = { received: this.progress.total ?? this.progress.received, total: this.progress.total, verifying: true };
      this.options.log('update downloaded', { version: release.version });
      this.emit(true);
      const feedUrl = await this.options.files.offer({ version: release.version, notes: release.notes, file });
      if (attempt !== this.attempt) return;
      const updater = this.options.autoUpdater;
      this.listen();
      if (this.feedUrl !== feedUrl) {
        updater.setFeedURL({ url: feedUrl, serverType: 'json' });
        this.feedUrl = feedUrl;
      }
      updater.checkForUpdates();
    } catch (error) {
      if (attempt === this.attempt) this.failed(error);
    }
  }

  /** A piece of the download landed: the state moves at each percent, or each MiB while the whole isn't known. */
  private progressed(received: number, total: number | null): void {
    const before = this.progress;
    const next = { received, total, verifying: false };
    const moved = total === null
      ? before.total !== null || Math.floor(received / 1_048_576) !== Math.floor(before.received / 1_048_576)
      : percentDownloaded(next) !== percentDownloaded(before);
    if (!moved) return;
    this.progress = next;
    this.emit(true);
  }

  private listen(): void {
    if (this.listening) return;
    this.listening = true;
    const updater = this.options.autoUpdater;
    updater.on('update-available', () => this.options.log('update handed to Squirrel', { version: this.target }));
    updater.on('update-not-available', () => {
      if (this.phase === 'downloading') this.failed(new Error('Squirrel found no update in the feed'));
    });
    updater.on('update-downloaded', () => {
      if (this.phase !== 'downloading') return;
      this.phase = 'ready';
      this.staged = this.target;
      this.waiting = false;
      void this.options.files.discard();
      this.emit();
      if (this.restartWhenReady) this.restart();
    });
    updater.on('error', (error) => {
      if (this.phase === 'downloading') return this.failed(error);
      this.options.log('update error', { message: logMessage(error) });
      if (this.restarting) this.callOffRestart();
    });
  }

  /** A download failed; when it was to replace one Squirrel has, that one is still ready to install. */
  private failed(error: unknown): void {
    this.attempt++;
    void this.options.files.discard();
    this.options.log('update failed', { version: this.target, message: logMessage(error) });
    if (this.staged) {
      this.phase = 'ready';
      this.target = this.staged;
      this.emit();
      if (this.restartWhenReady) this.restart();
      return;
    }
    this.phase = 'failed';
    this.emit();
  }

  /**
   * Installs now, or once the running coding job and import have ended; a required update ends the
   * job and cancels the import first.
   */
  private restart(): void {
    if (this.phase !== 'ready' || this.restarting) return;
    if (this.busy() && this.minimum()) {
      void this.endWorkAndInstall();
      return;
    }
    if (this.busy()) {
      if (this.waiting) return;
      this.waiting = true;
      this.onQuit = false;
      this.options.host.holdJobs();
      this.emit();
      return;
    }
    this.install();
  }

  private async endWorkAndInstall(): Promise<void> {
    const { host, log } = this.options;
    this.restarting = true;
    host.holdJobs();
    const ending: Promise<void>[] = [];
    if (host.jobRunning()) {
      log('update: ending the coding job to restart');
      ending.push(host.endJob().catch((error: unknown) => log('update: the job did not end', { message: logMessage(error) })));
    }
    if (host.importRunning()) {
      log('update: cancelling the import to restart');
      ending.push(host.cancelImport().catch((error: unknown) => log('update: the import did not stop', { message: logMessage(error) })));
    }
    await Promise.all(ending);
    this.install();
  }

  /** Squirrel closes the windows, quits, installs and opens the new version. No job is taken meanwhile. */
  private install(): void {
    this.restarting = true;
    this.options.host.holdJobs();
    this.options.log('update installing', { version: this.target });
    this.options.host.leaving(true);
    try {
      this.options.autoUpdater.quitAndInstall();
    } catch (error) {
      this.options.log('update error', { message: logMessage(error) });
      this.callOffRestart();
    }
  }

  /** Squirrel couldn't restart: the update still installs at the next quit. */
  private callOffRestart(): void {
    this.restarting = false;
    this.waiting = false;
    this.restartWhenReady = false;
    this.options.host.leaving(false);
    this.options.host.resumeJobs();
    this.emit();
  }

  private derive(): UpdateState {
    const currentVersion = this.options.currentVersion;
    const target = this.target ?? '';
    const minimumVersion = this.minimum();
    const unsupported = this.unsupported();
    const needsMacOS = this.needsMacOS();
    if (minimumVersion && this.phase !== 'ready') {
      const version = this.phase === 'none' ? this.release?.version : target;
      return {
        kind: 'update-required', currentVersion, minimumVersion, ...(version && { version }),
        downloading: this.phase === 'downloading', ...(this.phase === 'downloading' && { progress: this.progress }), failed: this.phase === 'failed',
        ...(unsupported && { unsupported: true }),
        ...(unsupported && needsMacOS && { minimumMacOS: needsMacOS }),
      };
    }
    switch (this.phase) {
      case 'ready':
        return {
          kind: 'ready', currentVersion, version: target,
          afterJob: this.waiting && this.options.host.jobRunning(), afterImport: this.waiting && this.options.host.importRunning(), onQuit: this.onQuit,
        };
      case 'downloading':
        return { kind: 'downloading', currentVersion, version: target, progress: this.progress };
      case 'failed':
        return { kind: 'failed', currentVersion, version: target, dismissed: this.dismissed === target };
      case 'none':
        if (!this.release) return { kind: 'idle', currentVersion };
        if (unsupported) return { kind: 'unsupported', currentVersion, version: this.release.version, arch: this.release.arch, ...(needsMacOS && { minimumMacOS: needsMacOS }) };
        return { kind: 'available', currentVersion, version: this.release.version, notes: this.release.notes, dismissed: this.dismissed === this.release.version };
    }
  }

  /** Tells the listeners of a change of state; whether there was one. A quiet change (progress) isn't logged. */
  private emit(quiet = false): boolean {
    const next = this.derive();
    if (JSON.stringify(next) === JSON.stringify(this.current)) return false;
    this.current = next;
    this.notify(next, quiet);
    return true;
  }

  private upToDate(): void {
    this.notify({ kind: 'up-to-date', currentVersion: this.options.currentVersion });
  }

  private notify(state: UpdateState, quiet = false): void {
    if (!quiet) {
      const { kind, ...rest } = state;
      const fields: LogFields = { state: kind };
      for (const [key, value] of Object.entries(rest)) if (key !== 'notes' && key !== 'currentVersion' && key !== 'progress') fields[key] = value as LogFields[string];
      this.options.log('update', fields);
    }
    for (const listener of this.listeners) listener(state);
  }
}
