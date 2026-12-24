import type { NativeImage } from 'electron';
import type { BrowserWindowConstructorOptions } from 'electron';

/**
 * The hidden test mode (UA-466): the app runs with nothing on screen. Every window is made hidden
 * and never shown, the Dock icon and the menu bar item are left out, no dialog opens, no
 * notification is allowed and nothing takes the focus, so a test run on a Mac someone is working
 * at is never seen. The windows still paint, so a test can take a picture of one (capturePage).
 */
export const HIDDEN_ENV = 'GENFLOWLY_HIDDEN';
export const HIDDEN_FLAG = '--hidden';
/** The harness's opt-out: a person watching a run sets it, and the app shows its window as usual. */
export const VISIBLE_ENV = 'GENFLOWLY_VISIBLE';

/** Whether this run is hidden: the environment's switch, or the flag on the command line; either works packaged or not. */
export function readHidden(env: Record<string, string | undefined>, argv: readonly string[]): boolean {
  return env[HIDDEN_ENV] === '1' || argv.includes(HIDDEN_FLAG);
}

/** What a test harness puts in the app's environment: hidden, unless the person asked to watch. */
export function harnessEnv(env: Record<string, string | undefined>): Record<string, string> {
  return env[VISIBLE_ENV] === '1' ? {} : { [HIDDEN_ENV]: '1' };
}

/**
 * A window's options under the switch: made hidden, kept out of the window list, and painting
 * while hidden (the default, said outright) with no throttling, so capturePage has a picture.
 */
export function windowOptions<T extends BrowserWindowConstructorOptions>(options: T, hidden: boolean): T {
  if (!hidden) return options;
  return {
    ...options,
    show: false,
    skipTaskbar: true,
    paintWhenInitiallyHidden: true,
    webPreferences: { ...options.webPreferences, backgroundThrottling: false },
  };
}

/** The parts of a BrowserWindow that set its size. */
export interface SizableWindow {
  setSize(width: number, height: number): void;
  setContentSize(width: number, height: number): void;
}

/**
 * A hidden window at the size it asked for, whatever the display. macOS fits a new window into the
 * screen's work area, so on a small display (GitHub's Apple silicon runners have 1024x768) the main
 * window's 1280 wide came out 1024 and the page laid out narrow, with its side panel behind the
 * Menu button (UA-602). A hidden window is never on screen, so it keeps the size a larger Mac gives
 * it; a shown window is still fitted to its screen.
 */
export function holdSize(window: SizableWindow, options: Pick<BrowserWindowConstructorOptions, 'width' | 'height' | 'useContentSize'>, hidden: boolean): void {
  if (!hidden || options.width === undefined || options.height === undefined) return;
  if (options.useContentSize) window.setContentSize(options.width, options.height);
  else window.setSize(options.width, options.height);
}

/** The parts of a BrowserWindow that put it on screen. */
export interface PresentableWindow {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
  moveTop(): void;
  setAlwaysOnTop(flag: boolean, level?: 'floating'): void;
}

/** The parts of Electron's app that bring it forward or put it in the Dock. */
export interface PresentableApp {
  focus(options?: { steal: boolean }): void;
  dock?: { hide(): void; setIcon(icon: string | NativeImage): void };
}

/**
 * Every call that puts the app on screen goes through here, so hidden mode has one place to say
 * no. Shown, a window is restored from the Dock, shown and focused; `steal` brings the app forward
 * over whatever the person is doing; `float` keeps a question above the main window (UA-478).
 */
export class Presence {
  constructor(readonly hidden: boolean, private readonly app: PresentableApp) {}

  show(window: PresentableWindow, options: { steal?: boolean; float?: boolean } = {}): void {
    if (this.hidden || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    if (options.float) window.moveTop();
    else window.focus();
    if (options.steal) this.app.focus({ steal: true });
  }

  /** A question's window above the main one; never in hidden mode. */
  float(window: PresentableWindow): void {
    if (!this.hidden) window.setAlwaysOnTop(true, 'floating');
  }

  /** The app forward, for a native panel about to open; never in hidden mode. */
  bringForward(): void {
    if (!this.hidden) this.app.focus({ steal: true });
  }

  /** The Dock: the app's own icon in an unpackaged run, or no icon at all in hidden mode. */
  dock(icon: string | NativeImage | null): void {
    if (this.hidden) this.app.dock?.hide();
    else if (icon) this.app.dock?.setIcon(icon);
  }

  /** The menu bar item, made by `create` unless hidden, where there is none. */
  tray<T>(create: () => T): T | null {
    return this.hidden ? null : create();
  }

  /** The permissions a page may not have in hidden mode: a notification would show. */
  get deniedPermissions(): readonly string[] {
    return this.hidden ? ['notifications'] : [];
  }
}
