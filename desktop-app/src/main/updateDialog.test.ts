import { parseUpdateAnswer, progressScript, sameDownload, unsupportedText, UPDATE_URL, updateRequiredPage, UpdateRequiredView } from './updateDialog';

const html = (url: string) => decodeURIComponent(url.replace('data:text/html;charset=utf-8,', ''));
const REQUIRED: UpdateRequiredView = { kind: 'update-required', currentVersion: '0.1.0', minimumVersion: '0.2.0', version: '0.2.1', downloading: false, failed: false };

describe('the Update required dialog', () => {
  it('says which version is needed and which this Mac has, with Update and Restart and Not now', () => {
    const page = html(updateRequiredPage(REQUIRED, '0.2.0'));
    expect(page).toContain('<title>Update required</title>');
    expect(page).toContain('<h1>Update required</h1>');
    expect(page).toContain('<p>Unbiase Code 0.2.0 or later is needed to run coding agents on this Mac. You have 0.1.0.</p>');
    expect(page).toContain(`<form method="get" action="${UPDATE_URL}update">`);
    expect(page).toContain('<button class="primary" type="submit" autofocus>Update and Restart</button>');
    expect(page).toContain(`<a class="button" href="${UPDATE_URL}not-now">Not now</a>`);
    expect(page).not.toContain('role="status"');
    expect(page).toContain('content="default-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;; form-action https://update.unbiase.invalid/"');
    expect(page).not.toMatch(/<script/i);
  });

  it('while downloading, says so with a moving bar, and keeps Update and Restart from being pressed again', () => {
    const page = html(updateRequiredPage({ ...REQUIRED, downloading: true }, '0.2.0'));
    expect(page).toContain('<p class="note" role="status">Downloading Unbiase Code 0.2.1…</p><progress class="download" max="100"></progress>');
    expect(page).toContain('<button class="primary" type="submit" autofocus disabled>Update and Restart</button>');
    expect(page).toContain('Not now');
  });

  it('shows the percentage and the bar at it once the whole is known, then Preparing while Squirrel checks the file', () => {
    const halfway = html(updateRequiredPage({ ...REQUIRED, downloading: true, progress: { received: 5_200, total: 10_000, verifying: false } }, '0.2.0'));
    expect(halfway).toContain('<p class="note" role="status">Downloading Unbiase Code 0.2.1… 52%</p><progress class="download" max="100" value="52"></progress>');
    const preparing = html(updateRequiredPage({ ...REQUIRED, downloading: true, progress: { received: 10_000, total: 10_000, verifying: true } }, '0.2.0'));
    expect(preparing).toContain('<p class="note" role="status">Preparing Unbiase Code 0.2.1…</p><progress class="download" max="100" value="100"></progress>');
    expect(html(updateRequiredPage({ ...REQUIRED, failed: true }, '0.2.0'))).not.toContain('<progress');
  });

  it('a download moving on is the same page, drawn in place; anything else is a new page', () => {
    const downloading: UpdateRequiredView = { ...REQUIRED, downloading: true, progress: { received: 0, total: null, verifying: false } };
    const further: UpdateRequiredView = { ...downloading, progress: { received: 3, total: 4, verifying: false } };
    expect(sameDownload(downloading, further)).toBe(true);
    expect(sameDownload(further, { ...further, progress: { received: 4, total: 4, verifying: true } })).toBe(true);
    expect(sameDownload(REQUIRED, downloading)).toBe(false);
    expect(sameDownload(downloading, { ...REQUIRED, failed: true })).toBe(false);
    expect(sameDownload(downloading, { ...further, version: '0.2.2' })).toBe(false);
    expect(sameDownload(downloading, { kind: 'ready', currentVersion: '0.1.0', version: '0.2.1', afterJob: false, afterImport: false, onQuit: false })).toBe(false);
    const script = progressScript(further, '0.2.0');
    expect(script).toContain(`status.textContent = "Downloading Unbiase Code 0.2.1… 75%"`);
    expect(script).toContain('bar.value = 75;');
    expect(progressScript(downloading, '0.2.0')).toContain("bar.removeAttribute('value');");
    expect(progressScript({ ...further, version: undefined }, '0.2.0')).toContain('"Downloading Unbiase Code 0.2.0… 75%"');
  });

  it("after a failed download, says it didn't finish and offers Try again", () => {
    const page = html(updateRequiredPage({ ...REQUIRED, failed: true, version: undefined }, '0.2.0'));
    expect(page).toContain(`<p class="note" role="status">The download didn't finish.</p>`);
    expect(page).toContain(`<form method="get" action="${UPDATE_URL}retry">`);
    expect(page).toContain('>Try again</button>');
    expect(page).not.toContain('Update and Restart');
  });

  it('once downloaded, says it installs as the app restarts, under the minimum it was asked for', () => {
    const page = html(updateRequiredPage({ kind: 'ready', currentVersion: '0.1.0', version: '0.2.1', afterJob: false, afterImport: false, onQuit: false }, '0.2.0'));
    expect(page).toContain('Unbiase Code 0.2.0 or later is needed');
    expect(page).toContain('<p class="note" role="status">Unbiase Code 0.2.1 is downloaded. It installs as the app restarts.</p>');
    expect(page).toContain('>Update and Restart</button>');
  });

  it("when the release is for Apple silicon and this Mac isn't, says so and offers nothing to download", () => {
    const page = html(updateRequiredPage({ ...REQUIRED, unsupported: true }, '0.2.0'));
    expect(page).toContain('<p>Unbiase Code 0.2.0 or later is needed to run coding agents on this Mac. You have 0.1.0.</p>');
    expect(page).toContain('<p class="note" role="status">This update needs a Mac with Apple silicon. This Mac stays on 0.1.0.</p>');
    expect(page).toContain(`<footer><a class="button" href="${UPDATE_URL}not-now" autofocus>OK</a></footer>`);
    expect(page).not.toContain('<form');
    expect(page).not.toContain('<progress');
    expect(page).not.toContain('Update and Restart');
    expect(page).not.toContain('Try again');
    expect(page).not.toContain('Not now');
    expect(unsupportedText('0.2.4')).toBe('This update needs a Mac with Apple silicon. This Mac stays on 0.2.4.');
  });

  it('escapes what it is given', () => {
    const page = html(updateRequiredPage({ ...REQUIRED, currentVersion: '<b>0.1.0</b>' }, '0.2.0'));
    expect(page).toContain('You have &lt;b&gt;0.1.0&lt;/b&gt;.');
  });

  it('reads which button was pressed, and nothing else', () => {
    expect(parseUpdateAnswer(`${UPDATE_URL}update?`)).toBe('update');
    expect(parseUpdateAnswer(`${UPDATE_URL}retry?`)).toBe('retry');
    expect(parseUpdateAnswer(`${UPDATE_URL}not-now`)).toBe('not-now');
    expect(parseUpdateAnswer(`${UPDATE_URL}restart`)).toBeNull();
    expect(parseUpdateAnswer(`${UPDATE_URL}`)).toBeNull();
    expect(parseUpdateAnswer('https://update.unbiase.invalid.evil.example/update')).toBeNull();
    expect(parseUpdateAnswer('https://approve.unbiase.invalid/update')).toBeNull();
  });
});
