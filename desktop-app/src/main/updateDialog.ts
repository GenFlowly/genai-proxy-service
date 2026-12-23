import { APP_NAME } from './config';
import { page } from './jobDialogs';
import { dataPage, escapeText } from './page';
import type { UpdateState } from './updater';

/** Where the Update required dialog's buttons go; the window catches the navigation, nothing loads. */
export const UPDATE_URL = 'https://update.unbiase.invalid/';

export const UPDATE_REQUIRED_TITLE = 'Update required';

/** Update and Restart, Try again after a failed download, or Not now. */
export type UpdateRequiredAnswer = 'update' | 'retry' | 'not-now';

/** What the dialog shows: the updater's state while an update is required, or once it is downloaded. */
export type UpdateRequiredView = Extract<UpdateState, { kind: 'update-required' | 'ready' }>;

/** What the dialog and the web app's toast say of a release this Mac can't run. */
export function unsupportedText(currentVersion: string): string {
  return `This update needs a Mac with Apple silicon. This Mac stays on ${currentVersion}.`;
}

/**
 * The Update required dialog: asking, downloading, failed with Try again, or downloaded, which
 * Update and Restart restarts into. `minimumVersion` is the one the updater last asked for. When
 * the release is for another kind of Mac (`unsupported`: Apple silicon only, on an Intel Mac) it
 * says so and offers nothing to download: the server's gate must be lowered instead.
 */
export function updateRequiredPage(state: UpdateRequiredView, minimumVersion: string): string {
  const version = state.version ?? minimumVersion;
  const unsupported = state.kind === 'update-required' && state.unsupported === true;
  const failed = state.kind === 'update-required' && state.failed;
  const downloading = state.kind === 'update-required' && state.downloading;
  const status = unsupported ? unsupportedText(state.currentVersion)
    : state.kind === 'ready' ? `${APP_NAME} ${version} is downloaded. It installs as the app restarts.`
      : downloading ? `Downloading ${APP_NAME} ${version}…`
        : failed ? "The download didn't finish." : null;
  const button = `<button class="primary" type="submit" autofocus${downloading ? ' disabled' : ''}>${failed ? 'Try again' : 'Update and Restart'}</button>`;
  const choices = unsupported
    ? `<footer><a class="button" href="${UPDATE_URL}not-now" autofocus>OK</a></footer>`
    : `<form method="get" action="${UPDATE_URL}${failed ? 'retry' : 'update'}">
<footer><a class="button" href="${UPDATE_URL}not-now">Not now</a>${button}</footer>
</form>`;
  return dataPage(page(UPDATE_REQUIRED_TITLE, `<h1>${escapeText(UPDATE_REQUIRED_TITLE)}</h1>
<p>${escapeText(`${APP_NAME} ${minimumVersion} or later is needed to run coding agents on this Mac. You have ${state.currentVersion}.`)}</p>
${status ? `<p class="note" role="status">${escapeText(status)}</p>` : ''}
${choices}`, UPDATE_URL));
}

/** The button a dialog page navigated to, or null for anything else. */
export function parseUpdateAnswer(rawUrl: string): UpdateRequiredAnswer | null {
  if (!rawUrl.startsWith(UPDATE_URL)) return null;
  const answer = new URL(rawUrl).pathname.slice(1);
  return answer === 'update' || answer === 'retry' || answer === 'not-now' ? answer : null;
}
