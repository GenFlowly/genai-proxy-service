import { FakeAutoUpdater } from './fakeAutoUpdater';

describe("the end-to-end tests' updater", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('records the feed, finds the update, downloads it, and records quitAndInstall without quitting', async () => {
    const fake = new FakeAutoUpdater(false, 100);
    const events: string[] = [];
    for (const name of ['update-available', 'update-downloaded', 'error']) fake.on(name, () => events.push(name));
    fake.setFeedURL({ url: 'http://127.0.0.1:1/api/v1/desktop/releases', serverType: 'json' });
    fake.checkForUpdates();
    await jest.advanceTimersByTimeAsync(100);
    expect(events).toEqual(['update-available']);
    await jest.advanceTimersByTimeAsync(100);
    expect(events).toEqual(['update-available', 'update-downloaded']);
    fake.quitAndInstall();
    expect(fake.calls).toEqual({ setFeedURL: [{ url: 'http://127.0.0.1:1/api/v1/desktop/releases', serverType: 'json' }], checkForUpdates: 1, quitAndInstall: 1 });
  });

  it('fails the download when asked to', async () => {
    const fake = new FakeAutoUpdater(true, 100);
    const errors: Error[] = [];
    fake.on('error', (error: Error) => errors.push(error));
    fake.checkForUpdates();
    await jest.advanceTimersByTimeAsync(300);
    expect(errors.map((e) => e.message)).toEqual(['The fake download failed, as asked.']);
  });
});
