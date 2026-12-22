import { EventEmitter } from 'events';
import type { AutoUpdaterLike } from './updater';

/** How long the fake takes to find the update, and then to download it. */
export const FAKE_UPDATE_STEP_MS = 400;

/**
 * Squirrel's stand-in for end-to-end tests (GENFLOWLY_TEST_UPDATER, in an unpackaged app only): it
 * records what the app asked of it, "downloads" after short waits, or fails, and records
 * quitAndInstall instead of quitting.
 */
export class FakeAutoUpdater extends EventEmitter implements AutoUpdaterLike {
  readonly calls = { setFeedURL: [] as { url: string; serverType: string }[], checkForUpdates: 0, quitAndInstall: 0 };

  constructor(private readonly fail: boolean, private readonly stepMs = FAKE_UPDATE_STEP_MS) {
    super();
  }

  setFeedURL(options: { url: string; serverType: 'json' }): void {
    this.calls.setFeedURL.push({ url: options.url, serverType: options.serverType });
  }

  checkForUpdates(): void {
    this.calls.checkForUpdates++;
    setTimeout(() => {
      if (this.fail) {
        this.emit('error', new Error('The fake download failed, as asked.'));
        return;
      }
      this.emit('update-available');
      setTimeout(() => this.emit('update-downloaded'), this.stepMs);
    }, this.stepMs);
  }

  quitAndInstall(): void {
    this.calls.quitAndInstall++;
  }
}
