import { harnessEnv, holdSize, Presence, PresentableApp, PresentableWindow, readHidden, windowOptions } from './hidden';

function fakeWindow(minimized = false): jest.Mocked<PresentableWindow> {
  return {
    isDestroyed: jest.fn(() => false),
    isMinimized: jest.fn(() => minimized),
    restore: jest.fn(),
    show: jest.fn(),
    focus: jest.fn(),
    moveTop: jest.fn(),
    setAlwaysOnTop: jest.fn(),
  };
}

function fakeApp(): PresentableApp & { focus: jest.Mock; dock: { hide: jest.Mock; setIcon: jest.Mock } } {
  return { focus: jest.fn(), dock: { hide: jest.fn(), setIcon: jest.fn() } };
}

describe('the hidden switch', () => {
  it('is GENFLOWLY_HIDDEN=1 or --hidden on the command line, and nothing else', () => {
    expect(readHidden({ GENFLOWLY_HIDDEN: '1' }, [])).toBe(true);
    expect(readHidden({}, ['/app/Electron', '.', '--hidden'])).toBe(true);
    expect(readHidden({ GENFLOWLY_HIDDEN: '0' }, ['--user-data-dir=/tmp/x'])).toBe(false);
    expect(readHidden({}, [])).toBe(false);
  });

  it('is what the harness sets, unless the person asked to watch with GENFLOWLY_VISIBLE=1', () => {
    expect(harnessEnv({})).toEqual({ GENFLOWLY_HIDDEN: '1' });
    expect(harnessEnv({ GENFLOWLY_VISIBLE: '1' })).toEqual({});
    expect(readHidden(harnessEnv({}), [])).toBe(true);
  });
});

describe('window options under the switch', () => {
  const options = { width: 1280, height: 860, show: true, webPreferences: { preload: '/p.js', sandbox: true } };

  it('are untouched when not hidden', () => {
    expect(windowOptions(options, false)).toBe(options);
  });

  it('hide the window, keep it off the window list and keep it painting with no throttling', () => {
    expect(windowOptions(options, true)).toEqual({
      width: 1280,
      height: 860,
      show: false,
      skipTaskbar: true,
      paintWhenInitiallyHidden: true,
      webPreferences: { preload: '/p.js', sandbox: true, backgroundThrottling: false },
    });
  });
});

describe('a hidden window\'s size (UA-602)', () => {
  const sizable = () => ({ setSize: jest.fn(), setContentSize: jest.fn() });

  it('is set again to what it asked for, frame or content, as a small screen fitted it down', () => {
    const frame = sizable();
    holdSize(frame, { width: 1280, height: 860 }, true);
    expect(frame.setSize).toHaveBeenCalledWith(1280, 860);
    expect(frame.setContentSize).not.toHaveBeenCalled();
    const content = sizable();
    holdSize(content, { width: 520, height: 600, useContentSize: true }, true);
    expect(content.setContentSize).toHaveBeenCalledWith(520, 600);
    expect(content.setSize).not.toHaveBeenCalled();
  });

  it('is left to the screen when shown, or when the window asked for none', () => {
    const shown = sizable();
    holdSize(shown, { width: 1280, height: 860 }, false);
    const unsized = sizable();
    holdSize(unsized, {}, true);
    for (const window of [shown, unsized]) {
      expect(window.setSize).not.toHaveBeenCalled();
      expect(window.setContentSize).not.toHaveBeenCalled();
    }
  });
});

describe('presence', () => {
  describe('shown', () => {
    const app = fakeApp();
    const presence = new Presence(false, app);

    it('restores, shows and focuses a window, and takes the focus when asked', () => {
      const window = fakeWindow(true);
      presence.show(window, { steal: true });
      expect(window.restore).toHaveBeenCalledTimes(1);
      expect(window.show).toHaveBeenCalledTimes(1);
      expect(window.focus).toHaveBeenCalledTimes(1);
      expect(app.focus).toHaveBeenCalledWith({ steal: true });
    });

    it('moves a floating question to the top instead of focusing it, and keeps it above the main window', () => {
      const window = fakeWindow();
      presence.show(window, { float: true });
      presence.float(window);
      expect(window.moveTop).toHaveBeenCalledTimes(1);
      expect(window.focus).not.toHaveBeenCalled();
      expect(window.setAlwaysOnTop).toHaveBeenCalledWith(true, 'floating');
    });

    it('puts the icon in the Dock, makes the menu bar item and denies no permission', () => {
      presence.dock('/assets/icon.png');
      expect(app.dock.setIcon).toHaveBeenCalledWith('/assets/icon.png');
      expect(app.dock.hide).not.toHaveBeenCalled();
      expect(presence.tray(() => 'tray')).toBe('tray');
      expect(presence.deniedPermissions).toEqual([]);
      presence.bringForward();
      expect(app.focus).toHaveBeenCalledWith({ steal: true });
    });
  });

  describe('hidden', () => {
    const app = fakeApp();
    const presence = new Presence(true, app);

    it('never shows, focuses, raises or floats a window, and never brings the app forward', () => {
      const window = fakeWindow(true);
      presence.show(window, { steal: true, float: true });
      presence.float(window);
      presence.bringForward();
      expect(window.restore).not.toHaveBeenCalled();
      expect(window.show).not.toHaveBeenCalled();
      expect(window.focus).not.toHaveBeenCalled();
      expect(window.moveTop).not.toHaveBeenCalled();
      expect(window.setAlwaysOnTop).not.toHaveBeenCalled();
      expect(app.focus).not.toHaveBeenCalled();
    });

    it('hides the Dock icon, makes no menu bar item and denies notifications', () => {
      presence.dock('/assets/icon.png');
      expect(app.dock.hide).toHaveBeenCalledTimes(1);
      expect(app.dock.setIcon).not.toHaveBeenCalled();
      const create = jest.fn(() => 'tray');
      expect(presence.tray(create)).toBeNull();
      expect(create).not.toHaveBeenCalled();
      expect(presence.deniedPermissions).toEqual(['notifications']);
    });
  });
});
