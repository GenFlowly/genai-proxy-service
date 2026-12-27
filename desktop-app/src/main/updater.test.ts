import { EventEmitter } from 'events';
import {
  AutoUpdaterLike, CHECK_EVERY_MS, FIRST_CHECK_MS, isNewer, isUpdateAction, logMessage, macOSAllows, MAX_NOTES, parseFeed, parseVersion, releaseFor, runsOn,
  UNIVERSAL, UPDATE_ACTIONS, Updater, UpdateState,
} from './updater';
import { DigestMismatch } from './updateFiles';

const FEED_URL = 'https://api.example.com/api/v1/desktop/releases';
const ZIP_URL = 'https://bucket.s3.amazonaws.com/0.2.0/Unbiase%20Code.zip?X-Amz-Signature=abc123';
/** The zip's SHA-256 the feed gives, as the release workflow computed it (UA-711). */
const SHA = 'ab'.repeat(32);
/** The feed the fake files serve to Squirrel from this Mac. */
const LOCAL_FEED = 'http://127.0.0.1:49152/0123456789abcdef0123456789abcdef/feed.json';
const ZIP_FILE = '/Users/someone/Library/Application Support/Unbiase Code/updates/Unbiase Code 0.2.0.zip';
/** The pieces the fake download reports, as [received, total]. */
const PIECES: [number, number | null][] = [[0, 1000], [500, 1000], [1000, 1000]];
const progress = (received: number, total: number | null, verifying = false) => ({ received, total, verifying });

/** The proxy's feed: `arch` on the release's entry and in its updateTo, as the proxy passes it through; none for a release from before the key. */
function feed(currentRelease: string, extra: { minimumVersion?: string; notes?: string; arch?: string } = {}) {
  return {
    currentRelease,
    ...(extra.minimumVersion && { minimumVersion: extra.minimumVersion }),
    releases: [{
      version: currentRelease,
      ...(extra.arch && { arch: extra.arch }),
      updateTo: {
        version: currentRelease, name: `Unbiase Code ${currentRelease}`, notes: extra.notes ?? 'Faster runs.', pub_date: '2026-12-22T10:00:00Z', url: ZIP_URL, sha256: SHA,
        ...(extra.arch && { arch: extra.arch }),
      },
    }],
  };
}

const zipUrl = (version: string) => ZIP_URL.replace('0.2.0', version);

/** A feed listing more than one release, as the proxy does: [version, arch] pairs, the current (newest) first. */
function feedOf(...listed: [string, string][]) {
  return {
    currentRelease: listed[0][0],
    releases: listed.map(([version, arch]) => ({
      version, arch, updateTo: { version, name: `Unbiase Code ${version}`, notes: `Notes of ${version}.`, pub_date: '2026-12-22T10:00:00Z', url: zipUrl(version), sha256: SHA, arch },
    })),
  };
}

/** Squirrel's stand-in: every call recorded, events sent by the test. */
class FakeSquirrel extends EventEmitter implements AutoUpdaterLike {
  setFeedURL = jest.fn();
  checkForUpdates = jest.fn();
  quitAndInstall = jest.fn();
  get touched(): number {
    return this.setFeedURL.mock.calls.length + this.checkForUpdates.mock.calls.length + this.quitAndInstall.mock.calls.length;
  }
}

function setup(options: { reply?: { status: number; body?: unknown } | Error; version?: string; arch?: string; macOS?: string; engine?: { download(version: string, progress: (received: number, total: number | null) => void): Promise<void> }; jobRunning?: boolean; importRunning?: boolean; pieces?: [number, number | null][] } = {}) {
  let reply = options.reply ?? { status: 200, body: feed('0.2.0') };
  let release: (() => void) | null = null;
  let hold = false;
  const files = {
    download: jest.fn(async (_url: string, version: string, onProgress: (received: number, total: number | null) => void) => {
      if (hold) {
        hold = false;
        await new Promise<void>((resolve) => { release = resolve; });
      }
      for (const [received, total] of options.pieces ?? PIECES) onProgress(received, total);
      return ZIP_FILE.replace('0.2.0', version);
    }),
    offer: jest.fn(async () => LOCAL_FEED),
    discard: jest.fn(async () => undefined),
  };
  const fetchImpl = jest.fn(async (_url: string, _init: object) => {
    if (reply instanceof Error) throw reply;
    const { status, body } = reply;
    return { status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body ?? null)) };
  });
  const squirrel = new FakeSquirrel();
  const log = jest.fn();
  let jobRunning = options.jobRunning ?? false;
  let importRunning = options.importRunning ?? false;
  const host = {
    jobRunning: () => jobRunning, holdJobs: jest.fn(), resumeJobs: jest.fn(), endJob: jest.fn(async () => { jobRunning = false; }),
    importRunning: () => importRunning, cancelImport: jest.fn(async () => { importRunning = false; }), leaving: jest.fn(),
  };
  const updater = new Updater({ feedUrl: FEED_URL, currentVersion: options.version ?? '0.1.0', arch: options.arch, macOS: options.macOS, engine: options.engine, autoUpdater: squirrel, host, files, log, fetch: fetchImpl });
  const states: UpdateState[] = [];
  updater.onState((state) => states.push(state));
  return {
    updater, squirrel, log, host, files, fetchImpl, states,
    /** The kinds of the states so far, with a run of downloading states as one. */
    kinds: () => states.map((s) => s.kind).filter((kind, i, all) => kind !== 'downloading' || all[i - 1] !== 'downloading'),
    /** What each downloading state said of the download. */
    progress: () => states.flatMap((s) => (s.kind === 'downloading' ? [s.progress] : s.kind === 'update-required' && s.progress ? [s.progress] : [])),
    /** The next download waits until finishDownload. */
    holdNext: () => { hold = true; },
    finishDownload: () => release?.(),
    answer: (next: typeof reply) => { reply = next; },
    setJob: (running: boolean) => { jobRunning = running; },
    setImport: (running: boolean) => { importRunning = running; },
    logged: () => JSON.stringify(log.mock.calls),
  };
}

describe('versions', () => {
  it('reads major.minor.patch and nothing else', () => {
    expect(parseVersion('0.10.2')).toEqual([0, 10, 2]);
    for (const bad of ['0.2', 'v0.2.0', '0.2.0-beta', '0.2.0.1', '', ' 0.2.0', 42, null]) expect(parseVersion(bad)).toBeNull();
  });

  it('compares numerically, part by part', () => {
    expect(isNewer('0.10.0', '0.9.0')).toBe(true);
    expect(isNewer('0.9.0', '0.10.0')).toBe(false);
    expect(isNewer('1.0.0', '0.99.99')).toBe(true);
    expect(isNewer('0.2.1', '0.2.0')).toBe(true);
    expect(isNewer('0.2.0', '0.2.0')).toBe(false);
    expect(isNewer('0.2.0', 'not one')).toBe(false);
    expect(isNewer('garbage', '0.1.0')).toBe(false);
  });
});

describe('the feed', () => {
  it("reads the current release, its notes, its link and the minimum version from Squirrel's JSON format", () => {
    const fixes = { version: '0.2.1', notes: 'Fixes.', arch: 'universal', url: ZIP_URL, minimumMacOS: null, engine: null, sha256: SHA };
    expect(parseFeed(feed('0.2.1', { minimumVersion: '0.2.0', notes: 'Fixes.' }))).toEqual({ currentRelease: fixes, releases: [fixes], minimumVersion: '0.2.0' });
    const faster = { version: '0.2.1', notes: 'Faster runs.', arch: 'universal', url: ZIP_URL, minimumMacOS: null, engine: null, sha256: SHA };
    expect(parseFeed(feed('0.2.1'))).toEqual({ currentRelease: faster, releases: [faster], minimumVersion: null });
  });

  it('reads every release it lists, each with its own link, and leaves out an entry whose version is not one', () => {
    const listed = feedOf(['0.4.1', 'arm64'], ['0.2.11', 'universal']);
    const parsed = parseFeed({ ...listed, releases: [...listed.releases, { version: 'soon', updateTo: { url: ZIP_URL } }, null, 'x'] });
    expect(parsed!.releases).toEqual([
      { version: '0.4.1', notes: 'Notes of 0.4.1.', arch: 'arm64', url: zipUrl('0.4.1'), minimumMacOS: null, engine: null, sha256: SHA },
      { version: '0.2.11', notes: 'Notes of 0.2.11.', arch: 'universal', url: zipUrl('0.2.11'), minimumMacOS: null, engine: null, sha256: SHA },
    ]);
    expect(parsed!.currentRelease).toEqual(parsed!.releases[0]);
  });

  it("reads the release's arch from its entry, else its updateTo; a release without one is universal", () => {
    expect(parseFeed(feed('0.2.1', { arch: 'arm64' }))!.currentRelease.arch).toBe('arm64');
    expect(parseFeed({ currentRelease: '0.2.1', releases: [{ version: '0.2.1', arch: 'arm64', updateTo: {} }] })!.currentRelease.arch).toBe('arm64');
    expect(parseFeed({ currentRelease: '0.2.1', releases: [{ version: '0.2.1', updateTo: { arch: ' ARM64 ' } }] })!.currentRelease.arch).toBe('arm64');
    expect(parseFeed({ currentRelease: '0.2.1', releases: [{ version: '0.2.1', arch: '', updateTo: { arch: null } }] })!.currentRelease.arch).toBe(UNIVERSAL);
    expect(parseFeed({ currentRelease: '0.2.1', releases: [{ version: '0.2.1', arch: 7, updateTo: {} }] })!.currentRelease.arch).toBe(UNIVERSAL);
  });

  it('a universal release runs on every Mac; another runs on the Mac it was built for', () => {
    expect(runsOn('universal', 'x64')).toBe(true);
    expect(runsOn('universal', 'arm64')).toBe(true);
    expect(runsOn('arm64', 'arm64')).toBe(true);
    expect(runsOn('arm64', 'x64')).toBe(false);
    expect(runsOn('x64', 'arm64')).toBe(false);
  });

  it('reads the download link only as an http(s) URL', () => {
    const withUrl = (url: unknown) => ({ currentRelease: '0.2.1', releases: [{ version: '0.2.1', updateTo: { url } }] });
    expect(parseFeed(withUrl('http://127.0.0.1:8080/Unbiase%20Code.zip'))!.currentRelease.url).toBe('http://127.0.0.1:8080/Unbiase%20Code.zip');
    for (const bad of [undefined, 42, 'file:///tmp/x.zip', 'ftp://x/y.zip', '/relative.zip']) expect(parseFeed(withUrl(bad))!.currentRelease.url).toBeNull();
  });

  it('keeps at most MAX_NOTES of the notes, and reads missing notes as none', () => {
    expect(parseFeed(feed('0.2.1', { notes: 'x'.repeat(MAX_NOTES + 50) }))!.currentRelease.notes).toHaveLength(MAX_NOTES);
    expect(parseFeed({ currentRelease: '0.2.1', releases: [{ version: '0.2.1', updateTo: {} }] })!.currentRelease.notes).toBe('');
  });

  it.each([
    ['no body', null],
    ['text', 'hello'],
    ['no current release', { releases: [] }],
    ['a current release that is not a version', { ...feed('0.2.1'), currentRelease: 'latest' }],
    ['a minimum that is not a version', { ...feed('0.2.1'), minimumVersion: 'soon' }],
    ['the current release not listed', { currentRelease: '0.2.1', releases: [{ version: '0.2.0', updateTo: {} }] }],
    ['no list', { currentRelease: '0.2.1' }],
  ])('is malformed with %s', (_label, body) => {
    expect(parseFeed(body)).toBeNull();
  });
});

describe('the release to update to', () => {
  const listed = parseFeed(feedOf(['0.4.1', 'arm64'], ['0.2.11', 'universal']))!;

  it('is the newest the feed lists that runs on this Mac and is later than this version', () => {
    expect(releaseFor(listed, '0.2.5', 'arm64')).toMatchObject({ version: '0.4.1', url: zipUrl('0.4.1') });
    expect(releaseFor(listed, '0.2.5', 'x64')).toMatchObject({ version: '0.2.11', url: zipUrl('0.2.11') });
  });

  it("is the newest release, which this Mac can't run, when none that runs here is later", () => {
    expect(releaseFor(listed, '0.2.11', 'x64')).toMatchObject({ version: '0.4.1', arch: 'arm64' });
  });

  it('is none when nothing is later', () => {
    expect(releaseFor(listed, '0.4.1', 'arm64')).toBeNull();
    expect(releaseFor(listed, '0.5.0', 'x64')).toBeNull();
  });

  it('is never one listed above the current release', () => {
    const rolledBack = parseFeed({ currentRelease: '0.4.0', releases: [...feedOf(['0.4.0', 'arm64']).releases, ...feedOf(['0.5.0', 'universal']).releases] })!;
    expect(releaseFor(rolledBack, '0.2.0', 'arm64')).toMatchObject({ version: '0.4.0' });
    expect(releaseFor(rolledBack, '0.2.0', 'x64')).toMatchObject({ version: '0.4.0', arch: 'arm64' });
  });
});

describe('the log', () => {
  it("takes URLs out of an error's message", () => {
    expect(logMessage(new Error(`Download failed: ${ZIP_URL} (403)`))).toBe('Download failed: [url] (403)');
    expect(logMessage('x'.repeat(500))).toHaveLength(300);
  });
});

describe('Updater', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('reads the feed 30 s after launch, then every 6 hours', async () => {
    const t = setup();
    t.updater.start();
    await jest.advanceTimersByTimeAsync(FIRST_CHECK_MS - 1);
    expect(t.fetchImpl).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(t.fetchImpl).toHaveBeenCalledTimes(1);
    expect(t.fetchImpl.mock.calls[0][0]).toBe(FEED_URL);
    // As This Mac or signed in alike: the feed is read with no token, no headers at all (UA-464).
    expect(Object.keys(t.fetchImpl.mock.calls[0][1] as object)).toEqual(['signal']);
    await jest.advanceTimersByTimeAsync(CHECK_EVERY_MS);
    expect(t.fetchImpl).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(CHECK_EVERY_MS);
    expect(t.fetchImpl).toHaveBeenCalledTimes(3);
    t.updater.stop();
    await jest.advanceTimersByTimeAsync(CHECK_EVERY_MS * 2);
    expect(t.fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('a later release is available, with its notes; nothing is asked of Squirrel', async () => {
    const t = setup();
    expect(t.updater.state).toEqual({ kind: 'idle', currentVersion: '0.1.0' });
    t.updater.start();
    await jest.advanceTimersByTimeAsync(FIRST_CHECK_MS);
    expect(t.updater.state).toEqual({ kind: 'available', currentVersion: '0.1.0', version: '0.2.0', notes: 'Faster runs.', dismissed: false });
    expect(t.squirrel.touched).toBe(0);
    expect(t.squirrel.listenerCount('update-downloaded')).toBe(0);
    expect(t.log).toHaveBeenCalledWith('update', { state: 'available', version: '0.2.0', dismissed: false });
  });

  it.each([['the same', '0.2.0'], ['an earlier', '0.3.0']])('%s release is nothing new', async (_label, version) => {
    const t = setup({ version });
    t.updater.start();
    await jest.advanceTimersByTimeAsync(FIRST_CHECK_MS);
    expect(t.updater.state.kind).toBe('idle');
    expect(t.states).toEqual([]);
  });

  it.each<[string, { status: number; body?: unknown } | Error, string]>([
    ['unreachable', new TypeError('fetch failed'), 'update feed unreachable'],
    ['no release published (404)', { status: 404, body: { code: 'DESKTOP_RELEASE_NOT_FOUND' } }, 'update feed: no release'],
    ['a server error', { status: 502, body: '<html>' }, 'update feed: 502'],
    ['malformed', { status: 200, body: '{"currentRelease":' }, 'update feed malformed'],
  ])('a feed that is %s leaves it idle, with one log line', async (_label, reply, line) => {
    const t = setup({ reply });
    t.updater.start();
    await jest.advanceTimersByTimeAsync(FIRST_CHECK_MS);
    expect(t.updater.state.kind).toBe('idle');
    expect(t.states).toEqual([]);
    expect(t.log.mock.calls).toEqual([[line, ...(line === 'update feed unreachable' ? [{ message: 'fetch failed' }] : [])]]);
  });

  it('an unreachable feed later keeps what was found', async () => {
    const t = setup();
    t.updater.start();
    await jest.advanceTimersByTimeAsync(FIRST_CHECK_MS);
    t.answer(new TypeError('fetch failed'));
    await jest.advanceTimersByTimeAsync(CHECK_EVERY_MS);
    expect(t.updater.state.kind).toBe('available');
  });

  it('Not now hides it for this launch: later checks keep it hidden, the item stays, and nothing downloads', async () => {
    const t = setup();
    await t.updater.action('check');
    await t.updater.action('later');
    expect(t.updater.state).toMatchObject({ kind: 'available', version: '0.2.0', dismissed: true });
    t.updater.start();
    await jest.advanceTimersByTimeAsync(FIRST_CHECK_MS + CHECK_EVERY_MS);
    expect(t.updater.state).toMatchObject({ kind: 'available', dismissed: true });
    expect(t.squirrel.touched).toBe(0);
    // A later release than the one put off is news again.
    t.answer({ status: 200, body: feed('0.2.1') });
    await jest.advanceTimersByTimeAsync(CHECK_EVERY_MS);
    expect(t.updater.state).toMatchObject({ kind: 'available', version: '0.2.1', dismissed: false });
  });

  it('Check for Updates… shows a put-off release again, and says what there is even when nothing changed', async () => {
    const t = setup();
    await t.updater.action('check');
    await t.updater.action('later');
    await t.updater.action('check');
    expect(t.updater.state).toMatchObject({ kind: 'available', dismissed: false });
    expect(t.kinds()).toEqual(['available', 'available', 'available']);
    await t.updater.action('check');
    expect(t.states.at(-1)).toEqual(t.updater.state);
    expect(t.kinds()).toEqual(['available', 'available', 'available', 'available']);
    // The checks every 6 hours say nothing when nothing changed.
    t.updater.start();
    await jest.advanceTimersByTimeAsync(FIRST_CHECK_MS);
    expect(t.states).toHaveLength(4);
  });

  it('Check for Updates… with nothing new says so once, then reads idle', async () => {
    const t = setup({ reply: { status: 404 } });
    await t.updater.action('check');
    expect(t.states).toEqual([{ kind: 'up-to-date', currentVersion: '0.1.0' }]);
    expect(t.updater.state).toEqual({ kind: 'idle', currentVersion: '0.1.0' });
    t.answer({ status: 200, body: feed('0.1.0') });
    await t.updater.action('check');
    expect(t.kinds()).toEqual(['up-to-date', 'up-to-date']);
    t.answer(new TypeError('fetch failed'));
    await t.updater.action('check');
    expect(t.kinds()).toEqual(['up-to-date', 'up-to-date']);
  });

  it('asks nothing of Squirrel before Update, whatever else is chosen', async () => {
    const t = setup();
    for (const action of ['check', 'later', 'restart', 'install-on-quit', 'retry', 'check'] as const) await t.updater.action(action);
    t.updater.workEnded();
    expect(t.squirrel.touched).toBe(0);
    expect(t.squirrel.eventNames()).toEqual([]);
  });

  it('Update reads the feed again, downloads its zip with progress, and hands it to Squirrel from this Mac: downloading, then ready', async () => {
    const t = setup();
    await t.updater.action('check');
    await t.updater.action('later');
    await t.updater.action('update');
    expect(t.fetchImpl).toHaveBeenCalledTimes(2);
    expect(t.files.download).toHaveBeenCalledWith(ZIP_URL, '0.2.0', expect.any(Function), SHA);
    expect(t.files.offer).toHaveBeenCalledWith({ version: '0.2.0', notes: 'Faster runs.', file: ZIP_FILE });
    expect(t.squirrel.setFeedURL.mock.calls).toEqual([[{ url: LOCAL_FEED, serverType: 'json' }]]);
    expect(t.squirrel.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(t.progress()).toEqual([progress(0, null), progress(0, 1000), progress(500, 1000), progress(1000, 1000), progress(1000, 1000, true)]);
    expect(t.updater.state).toEqual({ kind: 'downloading', currentVersion: '0.1.0', version: '0.2.0', progress: progress(1000, 1000, true) });
    expect(t.files.discard).not.toHaveBeenCalled();
    t.squirrel.emit('update-available');
    t.squirrel.emit('update-downloaded', {}, 'notes', 'Unbiase Code 0.2.0', new Date(), ZIP_URL);
    expect(t.updater.state).toEqual({ kind: 'ready', currentVersion: '0.1.0', version: '0.2.0', afterJob: false, afterImport: false, onQuit: false });
    expect(t.kinds()).toEqual(['available', 'available', 'downloading', 'ready']);
    expect(t.files.discard).toHaveBeenCalledTimes(1);
    expect(t.squirrel.quitAndInstall).not.toHaveBeenCalled();
  });

  it('the state moves at each percent, and at each MiB while the whole is not known', async () => {
    const MiB = 1_048_576;
    const steps = setup({ pieces: [[0, 10_000], [50, 10_000], [99, 10_000], [100, 10_000], [150, 10_000], [10_000, 10_000]] });
    await steps.updater.action('check');
    await steps.updater.action('update');
    expect(steps.progress()).toEqual([progress(0, null), progress(0, 10_000), progress(100, 10_000), progress(10_000, 10_000), progress(10_000, 10_000, true)]);

    const unknown = setup({ pieces: [[0, null], [MiB - 1, null], [MiB, null], [MiB + 5, null], [3 * MiB, null]] });
    await unknown.updater.action('check');
    await unknown.updater.action('update');
    expect(unknown.progress()).toEqual([progress(0, null), progress(MiB, null), progress(3 * MiB, null), progress(3 * MiB, null, true)]);
    expect(unknown.log.mock.calls.filter(([event]) => event === 'update').map(([, fields]) => fields.state)).toEqual(['available', 'downloading']);
  });

  it('downloads the release the feed offers now, even one later than the one shown', async () => {
    const t = setup();
    await t.updater.action('check');
    t.answer({ status: 200, body: feed('0.2.1') });
    await t.updater.action('update');
    expect(t.files.download).toHaveBeenCalledWith(ZIP_URL, '0.2.1', expect.any(Function), SHA);
    expect(t.updater.state).toMatchObject({ kind: 'downloading', version: '0.2.1' });
    t.squirrel.emit('update-downloaded');
    expect(t.updater.state).toMatchObject({ kind: 'ready', version: '0.2.1' });
  });

  it.each<[string, { status: number; body?: unknown } | Error, string]>([
    ['unreachable', new TypeError('fetch failed'), 'The feed could not be read'],
    ['taken down', { status: 404 }, 'The feed offers no release'],
    ['without a link', { status: 200, body: { currentRelease: '0.2.0', releases: [{ version: '0.2.0', updateTo: {} }] } }, 'The feed has no download link'],
    // UA-711: a feed without the zip's SHA-256 (a release from before the key, or one tampered with) isn't installed.
    ['without a SHA-256', { status: 200, body: { currentRelease: '0.2.0', releases: [{ version: '0.2.0', updateTo: { url: ZIP_URL } }] } }, 'The feed gives no SHA-256 for the download'],
    ['with a SHA-256 that is not one', { status: 200, body: { currentRelease: '0.2.0', releases: [{ version: '0.2.0', updateTo: { url: ZIP_URL, sha256: 'not-a-digest' } }] } }, 'The feed gives no SHA-256 for the download'],
    ['back at this version', { status: 200, body: feed('0.1.0') }, 'The feed offers 0.1.0, which is not later than this version'],
  ])('a feed that is %s at Update is a failed download, and asks nothing of Squirrel', async (_label, reply, message) => {
    const t = setup();
    await t.updater.action('check');
    t.answer(reply);
    await t.updater.action('update');
    expect(t.updater.state).toEqual({ kind: 'failed', currentVersion: '0.1.0', version: '0.2.0', dismissed: false });
    expect(t.log).toHaveBeenCalledWith('update failed', { version: '0.2.0', message });
    expect(t.squirrel.touched).toBe(0);
    expect(t.files.download).not.toHaveBeenCalled();
    expect(t.files.discard).toHaveBeenCalledTimes(1);
  });

  it("hands the feed's SHA-256 to the download, and a zip that doesn't match it is a failed update Squirrel never sees (UA-711)", async () => {
    const t = setup();
    t.files.download.mockRejectedValueOnce(new DigestMismatch());
    await t.updater.action('check');
    await t.updater.action('update');
    expect(t.files.download).toHaveBeenCalledWith(ZIP_URL, '0.2.0', expect.any(Function), SHA);
    expect(t.updater.state).toEqual({ kind: 'failed', currentVersion: '0.1.0', version: '0.2.0', dismissed: false });
    expect(t.log).toHaveBeenCalledWith('update failed', { version: '0.2.0', message: "The download's SHA-256 doesn't match the feed's" });
    expect(t.files.offer).not.toHaveBeenCalled();
    expect(t.squirrel.touched).toBe(0);
  });

  it('a download that breaks off, or a zip that cannot be served, is a failed download; Try again downloads afresh', async () => {
    const t = setup();
    t.files.download.mockRejectedValueOnce(new Error(`The download stopped at 10 of 1000 bytes: ${ZIP_URL}`));
    await t.updater.action('check');
    await t.updater.action('update');
    expect(t.updater.state).toEqual({ kind: 'failed', currentVersion: '0.1.0', version: '0.2.0', dismissed: false });
    expect(t.log).toHaveBeenCalledWith('update failed', { version: '0.2.0', message: 'The download stopped at 10 of 1000 bytes: [url]' });
    expect(t.squirrel.touched).toBe(0);
    t.files.offer.mockRejectedValueOnce(new Error('listen EADDRINUSE'));
    await t.updater.action('retry');
    expect(t.updater.state).toMatchObject({ kind: 'failed' });
    expect(t.files.download).toHaveBeenCalledTimes(2);
    await t.updater.action('retry');
    expect(t.updater.state).toMatchObject({ kind: 'downloading', progress: progress(1000, 1000, true) });
    expect(t.squirrel.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it("an error of Squirrel's during a download fails it, and the bytes that come in after change nothing", async () => {
    const t = setup();
    await t.updater.action('check');
    await t.updater.action('update');
    t.squirrel.emit('error', new Error('offline'));
    expect(t.updater.state.kind).toBe('failed');
    t.holdNext();
    const held = t.updater.action('retry');
    expect(t.updater.state).toMatchObject({ kind: 'downloading', progress: progress(0, null) });
    t.squirrel.emit('error', new Error('Squirrel gave up'));
    expect(t.updater.state).toMatchObject({ kind: 'failed', version: '0.2.0' });
    t.finishDownload();
    await held;
    expect(t.updater.state.kind).toBe('failed');
    expect(t.files.offer).toHaveBeenCalledTimes(1);
    expect(t.squirrel.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(t.progress().slice(-1)).toEqual([progress(0, null)]);
  });

  it('downloads one at a time', async () => {
    const t = setup();
    await t.updater.action('check');
    await t.updater.action('update');
    await t.updater.action('update');
    await t.updater.action('update-and-restart');
    await t.updater.action('retry');
    expect(t.squirrel.checkForUpdates).toHaveBeenCalledTimes(1);
    t.squirrel.emit('update-downloaded');
    await t.updater.action('update');
    expect(t.squirrel.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('a failed download can be put off and tried again; the feed is handed over once', async () => {
    const t = setup();
    await t.updater.action('check');
    await t.updater.action('update');
    t.squirrel.emit('error', new Error(`Could not download ${ZIP_URL}`));
    expect(t.updater.state).toEqual({ kind: 'failed', currentVersion: '0.1.0', version: '0.2.0', dismissed: false });
    expect(t.log).toHaveBeenCalledWith('update failed', { version: '0.2.0', message: 'Could not download [url]' });
    await t.updater.action('later');
    expect(t.updater.state).toMatchObject({ kind: 'failed', dismissed: true });
    await t.updater.action('retry');
    expect(t.updater.state.kind).toBe('downloading');
    expect(t.files.discard).toHaveBeenCalledTimes(1);
    expect(t.squirrel.setFeedURL).toHaveBeenCalledTimes(1);
    expect(t.squirrel.checkForUpdates).toHaveBeenCalledTimes(2);
    t.squirrel.emit('update-not-available');
    expect(t.updater.state).toMatchObject({ kind: 'failed', dismissed: false });
    await t.updater.action('update');
    expect(t.squirrel.checkForUpdates).toHaveBeenCalledTimes(3);
  });

  it("an unsigned app's Squirrel refusing the feed is a failure, logged, never a crash", async () => {
    const t = setup();
    t.squirrel.setFeedURL.mockImplementation(() => { throw new Error('Could not get code signature for running application'); });
    await t.updater.action('check');
    await t.updater.action('update');
    expect(t.updater.state.kind).toBe('failed');
    expect(t.log).toHaveBeenCalledWith('update failed', { version: '0.2.0', message: 'Could not get code signature for running application' });
    expect(t.squirrel.checkForUpdates).not.toHaveBeenCalled();
  });

  it('Restart now installs at once when no coding job runs', async () => {
    const t = setup();
    await t.updater.action('check');
    await t.updater.action('update');
    t.squirrel.emit('update-downloaded');
    expect(t.updater.installing).toBe(false);
    expect(t.host.leaving).not.toHaveBeenCalled();
    // Before Squirrel closes the windows: a dialog that opened after that would keep the app from quitting.
    t.squirrel.quitAndInstall.mockImplementationOnce(() => expect(t.host.leaving.mock.calls).toEqual([[true]]));
    await t.updater.action('restart');
    expect(t.squirrel.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(t.updater.installing).toBe(true);
    expect(t.host.leaving.mock.calls).toEqual([[true]]);
    expect(t.updater.holdsJobs).toBe(true);
    expect(t.host.holdJobs).toHaveBeenCalledTimes(1);
    await t.updater.action('restart');
    expect(t.squirrel.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('Restart now during a coding job waits for it, taking no new jobs, then installs', async () => {
    const t = setup({ jobRunning: true });
    await t.updater.action('check');
    await t.updater.action('update');
    t.squirrel.emit('update-downloaded');
    await t.updater.action('restart');
    expect(t.updater.state).toMatchObject({ kind: 'ready', afterJob: true, afterImport: false, onQuit: false });
    expect(t.host.holdJobs).toHaveBeenCalledTimes(1);
    expect(t.updater.holdsJobs).toBe(true);
    expect(t.squirrel.quitAndInstall).not.toHaveBeenCalled();
    await t.updater.action('restart');
    expect(t.host.holdJobs).toHaveBeenCalledTimes(1);
    t.setJob(false);
    t.updater.workEnded();
    expect(t.squirrel.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(t.updater.installing).toBe(true);
    expect(t.host.resumeJobs).not.toHaveBeenCalled();
  });

  it('Restart now during an import waits for it, then installs, and never cancels it', async () => {
    const t = setup({ importRunning: true });
    await t.updater.action('check');
    await t.updater.action('update');
    t.squirrel.emit('update-downloaded');
    await t.updater.action('restart');
    expect(t.updater.state).toMatchObject({ kind: 'ready', afterJob: false, afterImport: true, onQuit: false });
    expect(t.updater.holdsJobs).toBe(true);
    expect(t.squirrel.quitAndInstall).not.toHaveBeenCalled();
    t.setImport(false);
    t.updater.workEnded();
    expect(t.squirrel.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(t.host.cancelImport).not.toHaveBeenCalled();
  });

  it('Restart now waits for both a coding job and an import, whichever ends last', async () => {
    const t = setup({ jobRunning: true, importRunning: true });
    await t.updater.action('check');
    await t.updater.action('update');
    t.squirrel.emit('update-downloaded');
    await t.updater.action('restart');
    expect(t.updater.state).toMatchObject({ kind: 'ready', afterJob: true, afterImport: true });
    t.setJob(false);
    t.updater.workEnded();
    expect(t.squirrel.quitAndInstall).not.toHaveBeenCalled();
    expect(t.updater.state).toMatchObject({ kind: 'ready', afterJob: false, afterImport: true });
    expect(t.updater.holdsJobs).toBe(true);
    t.setImport(false);
    t.updater.workEnded();
    expect(t.squirrel.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(t.host.endJob).not.toHaveBeenCalled();
    expect(t.host.cancelImport).not.toHaveBeenCalled();
  });

  it('an import or job ending with no restart waiting installs nothing', async () => {
    const t = setup({ importRunning: true });
    await t.updater.action('check');
    await t.updater.action('update');
    t.squirrel.emit('update-downloaded');
    t.setImport(false);
    t.updater.workEnded();
    expect(t.squirrel.quitAndInstall).not.toHaveBeenCalled();
    expect(t.updater.state).toMatchObject({ kind: 'ready', afterJob: false, afterImport: false });
  });

  it('When I quit leaves it to the next quit, and calls off a restart that waited for the job', async () => {
    const t = setup({ jobRunning: true });
    await t.updater.action('check');
    await t.updater.action('update');
    t.squirrel.emit('update-downloaded');
    await t.updater.action('restart');
    await t.updater.action('install-on-quit');
    expect(t.updater.state).toMatchObject({ kind: 'ready', afterJob: false, onQuit: true });
    expect(t.host.resumeJobs).toHaveBeenCalledTimes(1);
    expect(t.updater.holdsJobs).toBe(false);
    t.setJob(false);
    t.updater.workEnded();
    expect(t.squirrel.quitAndInstall).not.toHaveBeenCalled();
    // Restart now still works afterwards.
    await t.updater.action('restart');
    expect(t.squirrel.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('Update and Restart restarts as soon as the download is in, waiting for a running job', async () => {
    const t = setup();
    await t.updater.action('check');
    await t.updater.action('update-and-restart');
    expect(t.squirrel.checkForUpdates).toHaveBeenCalledTimes(1);
    t.squirrel.emit('update-downloaded');
    expect(t.squirrel.quitAndInstall).toHaveBeenCalledTimes(1);

    const busy = setup({ jobRunning: true });
    await busy.updater.action('check');
    await busy.updater.action('update-and-restart');
    busy.squirrel.emit('update-downloaded');
    expect(busy.updater.state).toMatchObject({ kind: 'ready', afterJob: true });
    expect(busy.squirrel.quitAndInstall).not.toHaveBeenCalled();
  });

  it("a restart Squirrel can't do is called off: jobs come again and it installs at the next quit", async () => {
    const t = setup();
    await t.updater.action('check');
    await t.updater.action('update');
    t.squirrel.emit('update-downloaded');
    t.squirrel.quitAndInstall.mockImplementationOnce(() => { throw new Error('No update available, can\'t quit and install'); });
    await t.updater.action('restart');
    expect(t.updater.installing).toBe(false);
    expect(t.host.leaving.mock.calls).toEqual([[true], [false]]);
    expect(t.host.resumeJobs).toHaveBeenCalledTimes(1);
    expect(t.updater.state.kind).toBe('ready');
    await t.updater.action('restart');
    t.squirrel.emit('error', new Error('relaunch failed'));
    expect(t.updater.installing).toBe(false);
    expect(t.host.leaving.mock.calls).toEqual([[true], [false], [true], [false]]);
    expect(t.host.resumeJobs).toHaveBeenCalledTimes(2);
  });

  it('logs every change, with no URL and no notes', async () => {
    const t = setup({ reply: { status: 200, body: feed('0.2.0', { notes: 'Secret-ish notes' }) } });
    await t.updater.action('check');
    await t.updater.action('update');
    t.squirrel.emit('update-downloaded');
    await t.updater.action('restart');
    const events = t.log.mock.calls.map(([event, fields]) => (event === 'update' ? `update:${fields.state}` : event));
    expect(events).toEqual([
      'update feed', 'update:available', 'update download started', 'update:downloading', 'update feed', 'update downloaded', 'update:ready',
      // Restart reads the feed first, for a later release.
      'update feed', 'update installing',
    ]);
    expect(t.logged()).not.toContain('progress');
    expect(t.logged()).not.toMatch(/https?:/);
    expect(t.logged()).not.toContain('Secret-ish notes');
  });

  it('never puts an error, a URL or a path in its state', async () => {
    const t = setup();
    await t.updater.action('check');
    await t.updater.action('update');
    t.squirrel.emit('error', new Error(`ENOENT /Users/someone/Library/Caches/com.unbiase.code.ShipIt ${ZIP_URL}`));
    expect(JSON.stringify(t.states)).not.toMatch(/https?:|\/Users\/|ENOENT|\.zip/);
  });

  it('knows its actions', () => {
    expect(UPDATE_ACTIONS).toEqual(['update', 'update-and-restart', 'later', 'restart', 'install-on-quit', 'retry', 'check']);
    expect(UPDATE_ACTIONS.every(isUpdateAction)).toBe(true);
    for (const bad of ['quit', 'UPDATE', '', 1, null, { action: 'update' }]) expect(isUpdateAction(bad)).toBe(false);
  });

  it('a release the feed stops offering is no longer available', async () => {
    const t = setup();
    await t.updater.action('check');
    t.answer({ status: 404 });
    t.updater.start();
    await jest.advanceTimersByTimeAsync(FIRST_CHECK_MS);
    expect(t.updater.state.kind).toBe('idle');
  });

  describe('a later release out while one is downloaded and waiting', () => {
    /** 0.2.0 downloaded and handed to Squirrel, waiting; the feed then offers `next`. */
    async function waiting(options: Parameters<typeof setup>[0] = {}, next = '0.2.2') {
      const t = setup(options);
      await t.updater.action('check');
      await t.updater.action('update');
      t.squirrel.emit('update-downloaded');
      t.answer({ status: 200, body: feed(next) });
      return t;
    }

    it('is downloaded in its place by the next check, and the restart installs it', async () => {
      const t = await waiting();
      t.updater.start();
      await jest.advanceTimersByTimeAsync(FIRST_CHECK_MS);
      expect(t.log).toHaveBeenCalledWith('update overtaken', { version: '0.2.0', by: '0.2.2' });
      expect(t.files.download).toHaveBeenLastCalledWith(ZIP_URL, '0.2.2', expect.any(Function), SHA);
      expect(t.updater.state).toMatchObject({ kind: 'downloading', version: '0.2.2' });
      expect(t.squirrel.checkForUpdates).toHaveBeenCalledTimes(2);
      t.squirrel.emit('update-downloaded');
      expect(t.updater.state).toEqual({ kind: 'ready', currentVersion: '0.1.0', version: '0.2.2', afterJob: false, afterImport: false, onQuit: false });
      expect(t.squirrel.quitAndInstall).not.toHaveBeenCalled();
      await t.updater.action('restart');
      expect(t.squirrel.quitAndInstall).toHaveBeenCalledTimes(1);
      expect(t.log).toHaveBeenCalledWith('update installing', { version: '0.2.2' });
    });

    it('Restart reads the feed first: the later release downloads, and the restart follows it', async () => {
      const t = await waiting();
      await t.updater.action('restart');
      expect(t.squirrel.quitAndInstall).not.toHaveBeenCalled();
      expect(t.updater.state).toMatchObject({ kind: 'downloading', version: '0.2.2' });
      t.squirrel.emit('update-downloaded');
      expect(t.squirrel.quitAndInstall).toHaveBeenCalledTimes(1);
      expect(t.log).toHaveBeenCalledWith('update installing', { version: '0.2.2' });
      expect(t.log).not.toHaveBeenCalledWith('update installing', { version: '0.2.0' });
    });

    it('Update and Restart on the one waiting reads the feed first too', async () => {
      const t = await waiting();
      await t.updater.action('update-and-restart');
      expect(t.updater.state).toMatchObject({ kind: 'downloading', version: '0.2.2' });
      t.squirrel.emit('update-downloaded');
      expect(t.log).toHaveBeenCalledWith('update installing', { version: '0.2.2' });
    });

    it('Restart installs the one waiting when nothing later is out, or when the feed cannot be read', async () => {
      const same = await waiting({}, '0.2.0');
      await same.updater.action('restart');
      expect(same.squirrel.quitAndInstall).toHaveBeenCalledTimes(1);
      expect(same.files.download).toHaveBeenCalledTimes(1);
      const offline = await waiting();
      offline.answer(new TypeError('fetch failed'));
      await offline.updater.action('restart');
      expect(offline.squirrel.quitAndInstall).toHaveBeenCalledTimes(1);
      expect(offline.log).toHaveBeenCalledWith('update installing', { version: '0.2.0' });
    });

    it('When I quit stands through the download in its place', async () => {
      const t = await waiting();
      await t.updater.action('install-on-quit');
      await t.updater.action('check');
      expect(t.updater.state).toMatchObject({ kind: 'downloading', version: '0.2.2' });
      t.squirrel.emit('update-downloaded');
      expect(t.updater.state).toMatchObject({ kind: 'ready', version: '0.2.2', onQuit: true });
      expect(t.squirrel.quitAndInstall).not.toHaveBeenCalled();
    });

    it('a restart waiting for the coding job: jobs come again while the later one downloads, and the restart waits for the job once it is in', async () => {
      const t = await waiting({ jobRunning: true }, '0.2.0');
      await t.updater.action('restart');
      expect(t.updater.state).toMatchObject({ kind: 'ready', version: '0.2.0', afterJob: true });
      t.answer({ status: 200, body: feed('0.2.2') });
      t.updater.start();
      await jest.advanceTimersByTimeAsync(FIRST_CHECK_MS);
      expect(t.host.resumeJobs).toHaveBeenCalledTimes(1);
      expect(t.updater.holdsJobs).toBe(false);
      t.squirrel.emit('update-downloaded');
      expect(t.updater.state).toMatchObject({ kind: 'ready', version: '0.2.2', afterJob: true });
      expect(t.host.holdJobs).toHaveBeenCalledTimes(2);
      expect(t.squirrel.quitAndInstall).not.toHaveBeenCalled();
      t.setJob(false);
      t.updater.workEnded();
      expect(t.squirrel.quitAndInstall).toHaveBeenCalledTimes(1);
      expect(t.log).toHaveBeenCalledWith('update installing', { version: '0.2.2' });
    });

    it('a download in its place that fails leaves the one waiting ready, and a Restart whose download fails installs that one', async () => {
      const t = await waiting();
      t.files.download.mockRejectedValueOnce(new Error('The download stopped at 10 of 1000 bytes'));
      await t.updater.action('check');
      expect(t.updater.state).toEqual({ kind: 'ready', currentVersion: '0.1.0', version: '0.2.0', afterJob: false, afterImport: false, onQuit: false });
      expect(t.log).toHaveBeenCalledWith('update failed', { version: '0.2.2', message: 'The download stopped at 10 of 1000 bytes' });
      expect(t.squirrel.quitAndInstall).not.toHaveBeenCalled();
      await t.updater.action('restart');
      expect(t.updater.state).toMatchObject({ kind: 'downloading', version: '0.2.2' });
      t.squirrel.emit('error', new Error('offline'));
      expect(t.squirrel.quitAndInstall).toHaveBeenCalledTimes(1);
      expect(t.log).toHaveBeenCalledWith('update installing', { version: '0.2.0' });
    });

    it('a feed back below the one waiting, or a later release for another kind of Mac, downloads nothing in its place', async () => {
      const back = await waiting({}, '0.1.5');
      await back.updater.action('check');
      await back.updater.action('restart');
      expect(back.files.download).toHaveBeenCalledTimes(1);
      expect(back.log).toHaveBeenCalledWith('update installing', { version: '0.2.0' });

      const intel = await waiting({ arch: 'x64' });
      intel.answer({ status: 200, body: feed('0.2.2', { arch: 'arm64' }) });
      await intel.updater.action('check');
      expect(intel.updater.state).toMatchObject({ kind: 'ready', version: '0.2.0' });
      await intel.updater.action('restart');
      expect(intel.files.download).toHaveBeenCalledTimes(1);
      expect(intel.squirrel.quitAndInstall).toHaveBeenCalledTimes(1);
    });
  });

  describe('an update required', () => {
    it("by the feed's minimum: required even before any runner call, with the release to update to", async () => {
      const t = setup({ reply: { status: 200, body: feed('0.2.1', { minimumVersion: '0.2.0' }) } });
      t.updater.start();
      await jest.advanceTimersByTimeAsync(FIRST_CHECK_MS);
      expect(t.updater.state).toEqual({ kind: 'update-required', currentVersion: '0.1.0', minimumVersion: '0.2.0', version: '0.2.1', downloading: false, failed: false });
      expect(t.squirrel.touched).toBe(0);
      // Not now has nothing to hide: the dialog and the menus keep it.
      await t.updater.action('later');
      expect(t.updater.state.kind).toBe('update-required');
      // A minimum this version meets is no requirement.
      t.answer({ status: 200, body: feed('0.2.1', { minimumVersion: '0.1.0' }) });
      await jest.advanceTimersByTimeAsync(CHECK_EVERY_MS);
      expect(t.updater.state).toMatchObject({ kind: 'available', version: '0.2.1' });
    });

    it("by the server's 426, until the server takes this version again", async () => {
      const t = setup({ reply: { status: 404 } });
      t.updater.required('0.2.0', '0.2.1');
      expect(t.updater.state).toEqual({ kind: 'update-required', currentVersion: '0.1.0', minimumVersion: '0.2.0', version: '0.2.1', downloading: false, failed: false });
      // The feed, which Squirrel downloads from, has no release: there's no version to name, and no up-to-date either.
      // The 426 reads it once by itself (for the release's arch), then Check for Updates… says what there is again.
      await t.updater.action('check');
      expect(t.updater.state).toEqual({ kind: 'update-required', currentVersion: '0.1.0', minimumVersion: '0.2.0', downloading: false, failed: false });
      expect(t.fetchImpl).toHaveBeenCalledTimes(2);
      t.updater.notRequired();
      expect(t.updater.state.kind).toBe('idle');
      t.updater.notRequired();
      expect(t.kinds()).toEqual(['update-required', 'update-required', 'update-required', 'idle']);
    });

    it('asks for the later of the two minimums, and leaves out a release it does not know', async () => {
      const t = setup({ reply: { status: 200, body: feed('0.3.0', { minimumVersion: '0.2.5' }) } });
      t.updater.required('0.10.0', null);
      expect(t.updater.state).toEqual({ kind: 'update-required', currentVersion: '0.1.0', minimumVersion: '0.10.0', downloading: false, failed: false });
      await t.updater.action('check');
      expect(t.updater.state).toMatchObject({ minimumVersion: '0.10.0', version: '0.3.0' });
      t.updater.notRequired();
      expect(t.updater.state).toMatchObject({ kind: 'update-required', minimumVersion: '0.2.5' });
    });

    it('Update and Restart downloads, shows it with its progress, and restarts once it is in', async () => {
      const t = setup();
      t.updater.required('0.2.0', null);
      await t.updater.action('update-and-restart');
      expect(t.squirrel.setFeedURL.mock.calls).toEqual([[{ url: LOCAL_FEED, serverType: 'json' }]]);
      expect(t.progress()).toEqual([progress(0, null), progress(0, 1000), progress(500, 1000), progress(1000, 1000), progress(1000, 1000, true)]);
      expect(t.updater.state).toEqual({
        kind: 'update-required', currentVersion: '0.1.0', minimumVersion: '0.2.0', version: '0.2.0', downloading: true, progress: progress(1000, 1000, true), failed: false,
      });
      t.squirrel.emit('error', new Error('offline'));
      expect(t.updater.state).toMatchObject({ kind: 'update-required', downloading: false, failed: true });
      expect(t.updater.state).not.toHaveProperty('progress');
      await t.updater.action('retry');
      expect(t.updater.state).toMatchObject({ kind: 'update-required', downloading: true, failed: false });
      t.squirrel.emit('update-downloaded');
      expect(t.squirrel.quitAndInstall).toHaveBeenCalledTimes(1);
      expect(t.updater.state).toMatchObject({ kind: 'ready', version: '0.2.0' });
    });

    it('a running coding job is ended and reported stopped before the restart, never waited for', async () => {
      const t = setup({ jobRunning: true, reply: { status: 200, body: feed('0.2.1') } });
      t.updater.required('0.2.0', '0.2.1');
      await t.updater.action('update-and-restart');
      t.squirrel.emit('update-downloaded');
      expect(t.host.holdJobs).toHaveBeenCalled();
      expect(t.host.endJob).toHaveBeenCalledTimes(1);
      expect(t.updater.installing).toBe(true);
      await jest.advanceTimersByTimeAsync(0);
      expect(t.squirrel.quitAndInstall).toHaveBeenCalledTimes(1);
      expect(t.updater.state).toMatchObject({ kind: 'ready', afterJob: false });
      expect(t.log).toHaveBeenCalledWith('update: ending the coding job to restart');
      expect(t.host.cancelImport).not.toHaveBeenCalled();
    });

    it('a running import is cancelled, and a running job ended, before the restart, never waited for', async () => {
      const t = setup({ jobRunning: true, importRunning: true, reply: { status: 200, body: feed('0.2.1') } });
      let cancelled: () => void = () => undefined;
      t.host.cancelImport.mockImplementationOnce(() => new Promise<void>((resolve) => { cancelled = resolve; }));
      t.updater.required('0.2.0', '0.2.1');
      await t.updater.action('update-and-restart');
      t.squirrel.emit('update-downloaded');
      expect(t.host.endJob).toHaveBeenCalledTimes(1);
      expect(t.host.cancelImport).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(0);
      expect(t.squirrel.quitAndInstall).not.toHaveBeenCalled();
      cancelled();
      await jest.advanceTimersByTimeAsync(0);
      expect(t.squirrel.quitAndInstall).toHaveBeenCalledTimes(1);
      expect(t.log).toHaveBeenCalledWith('update: cancelling the import to restart');
    });

    it('restarts even when cancelling the import fails', async () => {
      const t = setup({ importRunning: true, reply: { status: 200, body: feed('0.2.1') } });
      t.host.cancelImport.mockRejectedValueOnce(new Error('stuck'));
      t.updater.required('0.2.0', '0.2.1');
      await t.updater.action('update-and-restart');
      t.squirrel.emit('update-downloaded');
      await jest.advanceTimersByTimeAsync(0);
      expect(t.squirrel.quitAndInstall).toHaveBeenCalledTimes(1);
      expect(t.host.endJob).not.toHaveBeenCalled();
      expect(t.log).toHaveBeenCalledWith('update: the import did not stop', { message: 'stuck' });
    });

    it('restarts even when ending the job fails', async () => {
      const t = setup({ jobRunning: true, reply: { status: 200, body: feed('0.2.1') } });
      t.host.endJob.mockRejectedValueOnce(new Error('stuck'));
      t.updater.required('0.2.0', '0.2.1');
      await t.updater.action('update-and-restart');
      t.squirrel.emit('update-downloaded');
      await jest.advanceTimersByTimeAsync(0);
      expect(t.squirrel.quitAndInstall).toHaveBeenCalledTimes(1);
      expect(t.log).toHaveBeenCalledWith('update: the job did not end', { message: 'stuck' });
    });

    it('asks nothing of Squirrel before Update and Restart', async () => {
      const t = setup({ reply: { status: 200, body: feed('0.2.1', { minimumVersion: '0.2.0' }) } });
      t.updater.required('0.2.0', '0.2.1');
      for (const action of ['check', 'later', 'restart', 'install-on-quit', 'retry'] as const) await t.updater.action(action);
      expect(t.squirrel.touched).toBe(0);
    });
  });

  describe('a release for a later macOS (UA-603)', () => {
    const later = (version: string, minimumMacOS: string, extra: { minimumVersion?: string } = {}) => {
      const body = feed(version, { ...extra, arch: 'arm64' });
      (body.releases[0] as Record<string, unknown>).minimumMacOS = minimumMacOS;
      return { status: 200, body };
    };

    it('compares macOS versions part by part, and lets a release with no floor or a Mac of unknown version through', () => {
      expect(macOSAllows('14.0', '14.0')).toBe(true);
      expect(macOSAllows('14.0', '15.1.2')).toBe(true);
      expect(macOSAllows('14.0', '13.6.9')).toBe(false);
      expect(macOSAllows('14.4', '14.3.1')).toBe(false);
      expect(macOSAllows(null, '13.0')).toBe(true);
      expect(macOSAllows('14.0', null)).toBe(true);
    });

    it('is declined before anything is downloaded, the state naming the macOS it needs', async () => {
      const t = setup({ arch: 'arm64', macOS: '13.6.1', reply: later('0.2.0', '14.0') });
      t.updater.start();
      await jest.advanceTimersByTimeAsync(FIRST_CHECK_MS);
      expect(t.updater.state).toEqual({ kind: 'unsupported', currentVersion: '0.1.0', version: '0.2.0', arch: 'arm64', minimumMacOS: '14.0' });
      for (const action of ['update', 'update-and-restart', 'retry', 'restart'] as const) await t.updater.action(action);
      expect(t.files.download).not.toHaveBeenCalled();
      expect(t.squirrel.touched).toBe(0);
    });

    it('takes the newest release this macOS runs, when the feed lists one', async () => {
      const listed = feedOf(['0.5.0', 'arm64'], ['0.4.2', 'arm64']);
      (listed.releases[0] as Record<string, unknown>).minimumMacOS = '15.0';
      (listed.releases[1] as Record<string, unknown>).minimumMacOS = '14.0';
      const t = setup({ arch: 'arm64', macOS: '14.5', reply: { status: 200, body: listed } });
      await t.updater.action('check');
      expect(t.updater.state).toMatchObject({ kind: 'available', version: '0.4.2' });
    });

    it('is offered on a Mac at or above the floor', async () => {
      const t = setup({ arch: 'arm64', macOS: '14.0', reply: later('0.2.0', '14.0') });
      await t.updater.action('check');
      expect(t.updater.state.kind).toBe('available');
    });

    it('says so when the server also requires the release', async () => {
      const t = setup({ arch: 'arm64', macOS: '13.7', reply: later('0.2.0', '14.0', { minimumVersion: '0.2.0' }) });
      await t.updater.action('check');
      expect(t.updater.state).toMatchObject({ kind: 'update-required', unsupported: true, minimumMacOS: '14.0' });
    });
  });

  describe('a release paired with an engine (UA-601)', () => {
    const paired = (version: string, engine: string) => {
      const body = feed(version, { arch: 'arm64' });
      (body.releases[0] as Record<string, unknown>).engine = engine;
      return { status: 200, body };
    };

    it('downloads its engine first, with progress, then the release', async () => {
      const order: string[] = [];
      const engine = { download: jest.fn(async (_version: string, progress: (received: number, total: number | null) => void) => { order.push('engine'); progress(50, 100); progress(100, 100); }) };
      const t = setup({ arch: 'arm64', reply: paired('0.2.0', '1.1.0'), engine });
      t.files.download.mockImplementation(async (_url, version) => { order.push('app'); return ZIP_FILE.replace('0.2.0', version); });
      await t.updater.action('check');
      await t.updater.action('update');
      expect(engine.download).toHaveBeenCalledWith('1.1.0', expect.any(Function));
      expect(order).toEqual(['engine', 'app']);
      expect(t.progress()).toEqual(expect.arrayContaining([{ received: 50, total: 100, verifying: false }]));
      expect(t.squirrel.checkForUpdates).toHaveBeenCalled();
    });

    it("fails the update without handing anything to Squirrel when the engine can't be downloaded", async () => {
      const engine = { download: jest.fn(async () => { throw new Error('no engine'); }) };
      const t = setup({ arch: 'arm64', reply: paired('0.2.0', '1.1.0'), engine });
      await t.updater.action('check');
      await t.updater.action('update');
      expect(t.updater.state.kind).toBe('failed');
      expect(t.files.download).not.toHaveBeenCalled();
      expect(t.squirrel.touched).toBe(0);
    });

    it('reads the engine from the entry or its updateTo', () => {
      expect(parseFeed(paired('0.2.0', '1.1.0').body)!.currentRelease.engine).toBe('1.1.0');
      expect(parseFeed({ currentRelease: '0.2.1', releases: [{ version: '0.2.1', updateTo: { engine: '2.0.0', minimumMacOS: '14.0' } }] })!.currentRelease).toMatchObject({ engine: '2.0.0', minimumMacOS: '14.0' });
      expect(parseFeed({ currentRelease: '0.2.1', releases: [{ version: '0.2.1', engine: 'soon', minimumMacOS: 'fourteen', updateTo: {} }] })!.currentRelease).toMatchObject({ engine: null, minimumMacOS: null });
    });
  });

  describe('a release for another kind of Mac (Apple silicon only, read on an Intel Mac)', () => {
    const INTEL = 'x64';
    const arm64 = (version: string, extra: { minimumVersion?: string } = {}) => ({ status: 200, body: feed(version, { ...extra, arch: 'arm64' }) });

    it('is unsupported, named with its version, and never downloaded whatever is chosen', async () => {
      const t = setup({ arch: INTEL, reply: arm64('0.2.0') });
      t.updater.start();
      await jest.advanceTimersByTimeAsync(FIRST_CHECK_MS);
      expect(t.updater.state).toEqual({ kind: 'unsupported', currentVersion: '0.1.0', version: '0.2.0', arch: 'arm64' });
      expect(t.log).toHaveBeenCalledWith('update feed', { currentRelease: '0.2.0', arch: 'arm64', minimumMacOS: null, minimumVersion: null });
      expect(t.log).toHaveBeenCalledWith('update', { state: 'unsupported', version: '0.2.0', arch: 'arm64' });
      for (const action of ['update', 'update-and-restart', 'retry', 'restart', 'install-on-quit', 'later'] as const) await t.updater.action(action);
      expect(t.files.download).not.toHaveBeenCalled();
      expect(t.squirrel.touched).toBe(0);
      expect(t.squirrel.eventNames()).toEqual([]);
      expect(t.updater.state.kind).toBe('unsupported');
    });

    it('is told to the page once per launch: the checks every 6 hours say nothing new, Check for Updates… says it again', async () => {
      const t = setup({ arch: INTEL, reply: arm64('0.2.0') });
      t.updater.start();
      await jest.advanceTimersByTimeAsync(FIRST_CHECK_MS + CHECK_EVERY_MS * 3);
      expect(t.fetchImpl).toHaveBeenCalledTimes(4);
      expect(t.kinds()).toEqual(['unsupported']);
      await t.updater.action('check');
      expect(t.kinds()).toEqual(['unsupported', 'unsupported']);
      expect(t.states.at(-1)).toEqual(t.updater.state);
    });

    it('the newest universal release the feed lists is available while the newest one is for Apple silicon only', async () => {
      const listed = { status: 200, body: feedOf(['0.3.0', 'arm64'], ['0.2.5', 'universal']) };
      const t = setup({ arch: INTEL, reply: listed });
      await t.updater.action('check');
      expect(t.updater.state).toEqual({ kind: 'available', currentVersion: '0.1.0', version: '0.2.5', notes: 'Notes of 0.2.5.', dismissed: false });
      await t.updater.action('update');
      expect(t.files.download).toHaveBeenCalledWith(zipUrl('0.2.5'), '0.2.5', expect.any(Function), SHA);
      expect(t.files.offer).toHaveBeenCalledWith({ version: '0.2.5', notes: 'Notes of 0.2.5.', file: ZIP_FILE.replace('0.2.0', '0.2.5') });
      t.squirrel.emit('update-downloaded');
      expect(t.updater.state).toMatchObject({ kind: 'ready', version: '0.2.5' });

      const silicon = setup({ arch: 'arm64', reply: listed });
      await silicon.updater.action('check');
      expect(silicon.updater.state).toMatchObject({ kind: 'available', version: '0.3.0' });
      await silicon.updater.action('update');
      expect(silicon.files.download).toHaveBeenCalledWith(zipUrl('0.3.0'), '0.3.0', expect.any(Function), SHA);
    });

    it('on the newest universal release already, the Apple silicon one is unsupported', async () => {
      const t = setup({ arch: INTEL, version: '0.2.5', reply: { status: 200, body: feedOf(['0.3.0', 'arm64'], ['0.2.5', 'universal']) } });
      await t.updater.action('check');
      expect(t.updater.state).toEqual({ kind: 'unsupported', currentVersion: '0.2.5', version: '0.3.0', arch: 'arm64' });
    });

    it('is available on Apple silicon, as a universal release is on either', async () => {
      const silicon = setup({ arch: 'arm64', reply: arm64('0.2.0') });
      await silicon.updater.action('check');
      expect(silicon.updater.state).toMatchObject({ kind: 'available', version: '0.2.0' });
      const intel = setup({ arch: INTEL });
      await intel.updater.action('check');
      expect(intel.updater.state).toMatchObject({ kind: 'available', version: '0.2.0' });
    });

    it("is judged against this process's architecture unless told otherwise", async () => {
      const other = process.arch === 'arm64' ? 'x64' : 'arm64';
      const here = setup({ reply: { status: 200, body: feed('0.2.0', { arch: process.arch }) } });
      await here.updater.action('check');
      expect(here.updater.state.kind).toBe('available');
      const elsewhere = setup({ reply: { status: 200, body: feed('0.2.0', { arch: other }) } });
      await elsewhere.updater.action('check');
      expect(elsewhere.updater.state).toMatchObject({ kind: 'unsupported', arch: other });
    });

    it('a later universal release, or none, takes the place of an unsupported one', async () => {
      const t = setup({ arch: INTEL, reply: arm64('0.2.0') });
      await t.updater.action('check');
      t.answer({ status: 200, body: feed('0.2.1') });
      await t.updater.action('check');
      expect(t.updater.state).toMatchObject({ kind: 'available', version: '0.2.1' });
      t.answer({ status: 404 });
      await t.updater.action('check');
      expect(t.updater.state.kind).toBe('idle');
    });

    it("the feed turning to a release for another Mac between the consent and the download fails it, with nothing handed to Squirrel", async () => {
      const t = setup({ arch: INTEL });
      await t.updater.action('check');
      expect(t.updater.state).toMatchObject({ kind: 'available', version: '0.2.0' });
      t.answer(arm64('0.2.1'));
      await t.updater.action('update');
      // The failure names the release that was agreed to: the one that can't run here was never taken on.
      expect(t.updater.state).toMatchObject({ kind: 'failed', version: '0.2.0' });
      expect(t.files.download).not.toHaveBeenCalled();
      expect(t.squirrel.touched).toBe(0);
      expect(t.logged()).toContain("can't run");
    });

    it("required by the feed's minimum: the state says the release can't run here, and Update and Restart downloads nothing", async () => {
      const t = setup({ arch: INTEL, reply: arm64('0.2.1', { minimumVersion: '0.2.0' }) });
      t.updater.start();
      await jest.advanceTimersByTimeAsync(FIRST_CHECK_MS);
      expect(t.updater.state).toEqual({
        kind: 'update-required', currentVersion: '0.1.0', minimumVersion: '0.2.0', version: '0.2.1', downloading: false, failed: false, unsupported: true,
      });
      await t.updater.action('update-and-restart');
      await t.updater.action('retry');
      expect(t.files.download).not.toHaveBeenCalled();
      expect(t.squirrel.touched).toBe(0);
      expect(t.updater.state).toMatchObject({ kind: 'update-required', downloading: false, failed: false, unsupported: true });
    });

    it("required by the server's 426 before the feed was read: the feed is read then, so the dialog knows before anyone can choose", async () => {
      const t = setup({ arch: INTEL, reply: arm64('0.2.1') });
      t.updater.required('0.2.0', '0.2.1');
      expect(t.updater.state).toEqual({ kind: 'update-required', currentVersion: '0.1.0', minimumVersion: '0.2.0', version: '0.2.1', downloading: false, failed: false });
      await jest.advanceTimersByTimeAsync(0);
      expect(t.fetchImpl).toHaveBeenCalledTimes(1);
      expect(t.updater.state).toMatchObject({ kind: 'update-required', version: '0.2.1', unsupported: true });
      await t.updater.action('update-and-restart');
      expect(t.files.download).not.toHaveBeenCalled();
      expect(t.squirrel.touched).toBe(0);
      // Every later 426 reads nothing more: the feed has been read.
      t.updater.required('0.2.0', '0.2.1');
      await jest.advanceTimersByTimeAsync(0);
      expect(t.fetchImpl).toHaveBeenCalledTimes(1);
      // Once the server takes this version again, the release is plain unsupported.
      t.updater.notRequired();
      expect(t.updater.state).toEqual({ kind: 'unsupported', currentVersion: '0.1.0', version: '0.2.1', arch: 'arm64' });
    });

    it('a 426 after the feed was read reads it no more, and an unreachable feed is read again on the next 426', async () => {
      const t = setup({ arch: INTEL, reply: new TypeError('fetch failed') });
      t.updater.required('0.2.0', '0.2.1');
      await jest.advanceTimersByTimeAsync(0);
      expect(t.fetchImpl).toHaveBeenCalledTimes(1);
      t.answer(arm64('0.2.1'));
      t.updater.required('0.2.0', '0.2.1');
      await jest.advanceTimersByTimeAsync(0);
      expect(t.fetchImpl).toHaveBeenCalledTimes(2);
      expect(t.updater.state).toMatchObject({ unsupported: true });
      t.updater.required('0.2.0', '0.2.1');
      await jest.advanceTimersByTimeAsync(0);
      expect(t.fetchImpl).toHaveBeenCalledTimes(2);
    });

    it('never puts the architecture of this Mac in a state it does not need to', async () => {
      const t = setup({ arch: INTEL });
      await t.updater.action('check');
      expect(JSON.stringify(t.updater.state)).not.toContain(INTEL);
    });
  });
});
