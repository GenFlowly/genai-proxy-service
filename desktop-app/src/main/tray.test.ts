import { trayIconName, trayMenuTemplate, trayToolTip } from './tray';
import type { HostIdentity } from '../facade/types';
import { RunnerState } from '../runner/runner';
import type { UpdateState } from './updater';

const actions = () => ({ showWindow: jest.fn(), openPage: jest.fn(), openLogs: jest.fn(), update: jest.fn(), showUpdateRequired: jest.fn() });
const V = { currentVersion: '0.1.0' };

describe('the menu bar item', () => {
  it.each<[RunnerState, string, string]>([
    [{ kind: 'signed-out' }, 'Signed out: sign in to run coding steps', 'trayOffTemplate'],
    [{ kind: 'connecting' }, 'Connecting…', 'trayOffTemplate'],
    [{ kind: 'connected' }, 'Connected: ready for coding steps', 'trayTemplate'],
    [{ kind: 'offline', retryInMs: 4000 }, "Offline: can't reach Unbiase AI, retrying", 'trayOffTemplate'],
    [{ kind: 'running', step: 'Fix it', agent: 'Coder' }, 'Running "Fix it" in Coder', 'trayTemplate'],
    [{ kind: 'update-required', minimumVersion: '0.2.0' }, 'Update required', 'trayOffTemplate'],
  ])('%j reads "%s" with %s', (state, label, icon) => {
    const menu = trayMenuTemplate(state, actions());
    expect(menu[0]).toMatchObject({ id: 'state', label, enabled: false });
    expect(trayIconName(state)).toBe(icon);
  });

  it('opens the window, Settings and the log folder', () => {
    const act = actions();
    const menu = trayMenuTemplate({ kind: 'connected' }, act);
    const item = (label: string) => menu.find((entry) => entry.label === label)!;
    (item('Show Unbiase Code').click as () => void)();
    (item('Settings…').click as () => void)();
    (item('Open Logs Folder').click as () => void)();
    expect(act.showWindow).toHaveBeenCalledTimes(1);
    expect(act.openPage.mock.calls).toEqual([['/settings']]);
    expect(act.openLogs).toHaveBeenCalledTimes(1);
  });

  it('ends with Quit, which quits the app as the app menu does', () => {
    const menu = trayMenuTemplate({ kind: 'running', step: 'Fix it', agent: 'Coder' }, actions());
    expect(menu[menu.length - 1]).toEqual({ label: 'Quit Unbiase Code', role: 'quit' });
  });

  it('opens Build right after Show Unbiase Code', () => {
    const act = actions();
    const menu = trayMenuTemplate({ kind: 'signed-out' }, act);
    expect(menu.map((entry) => entry.label ?? entry.type)).toEqual([
      'Signed out: sign in to run coding steps', 'separator', 'Show Unbiase Code', 'Open Build', 'Settings…', 'Open Logs Folder',
      'separator', 'Quit Unbiase Code',
    ]);
    (menu.find((entry) => entry.label === 'Open Build')!.click as () => void)();
    expect(act.openPage).toHaveBeenCalledWith('/build');
    expect(act.showWindow).not.toHaveBeenCalled();
  });

  it('with no update to show, has no update lines and a one-line tooltip', () => {
    const menu = trayMenuTemplate({ kind: 'connected' }, actions(), { kind: 'idle', ...V });
    expect(menu.some((entry) => entry.id === 'update' || entry.id === 'update-state')).toBe(false);
    expect(trayToolTip('Unbiase Code', { kind: 'connected' }, { kind: 'idle', ...V })).toBe('Unbiase Code: Connected: ready for coding steps');
    expect(trayToolTip('Unbiase Code', { kind: 'connected' })).toBe('Unbiase Code: Connected: ready for coding steps');
  });

  it.each<[UpdateState, string, string, boolean, string | null]>([
    [{ kind: 'available', ...V, version: '0.2.0', notes: 'Faster.', dismissed: true }, 'Update available: 0.2.0', 'Update to 0.2.0…', true, 'update'],
    [{ kind: 'downloading', ...V, version: '0.2.0', progress: { received: 0, total: null, verifying: false } }, 'Downloading the update to 0.2.0…', 'Downloading 0.2.0…', false, null],
    [{ kind: 'downloading', ...V, version: '0.2.0', progress: { received: 999, total: 1000, verifying: false } }, 'Downloading the update to 0.2.0… 99%', 'Downloading 0.2.0… 99%', false, null],
    [{ kind: 'downloading', ...V, version: '0.2.0', progress: { received: 1000, total: 1000, verifying: true } }, 'Preparing the update to 0.2.0…', 'Preparing 0.2.0…', false, null],
    [{ kind: 'ready', ...V, version: '0.2.0', afterJob: false, afterImport: false, onQuit: false }, 'Update 0.2.0 ready: restart to update', 'Restart to Update', true, 'restart'],
    [{ kind: 'ready', ...V, version: '0.2.0', afterJob: true, afterImport: false, onQuit: false }, 'Update 0.2.0 ready: restarts when the coding job ends', 'Restart to Update', true, 'restart'],
    [{ kind: 'ready', ...V, version: '0.2.0', afterJob: false, afterImport: true, onQuit: false }, 'Update 0.2.0 ready: restarts when the import ends', 'Restart to Update', true, 'restart'],
    [{ kind: 'ready', ...V, version: '0.2.0', afterJob: true, afterImport: true, onQuit: false }, 'Update 0.2.0 ready: restarts when the coding job and the import end', 'Restart to Update', true, 'restart'],
    [{ kind: 'ready', ...V, version: '0.2.0', afterJob: false, afterImport: false, onQuit: true }, 'Update 0.2.0 ready: installs when you quit', 'Restart to Update', true, 'restart'],
    [{ kind: 'failed', ...V, version: '0.2.0', dismissed: false }, "The update to 0.2.0 didn't download", 'Retry the update to 0.2.0…', true, 'retry'],
  ])('%j: says "%s", and offers "%s"', (update, line, label, enabled, action) => {
    const act = actions();
    const menu = trayMenuTemplate({ kind: 'connected' }, act, update);
    expect(menu.map((entry) => entry.label ?? entry.type)).toEqual([
      'Connected: ready for coding steps', line, 'separator', label, 'separator', 'Show Unbiase Code', 'Open Build', 'Settings…',
      'Open Logs Folder', 'separator', 'Quit Unbiase Code',
    ]);
    expect(menu[1]).toMatchObject({ id: 'update-state', enabled: false });
    const item = menu.find((entry) => entry.id === 'update')!;
    expect(item.enabled ?? true).toBe(enabled);
    (item.click as (() => void) | undefined)?.();
    expect(act.update.mock.calls).toEqual(action ? [[action]] : []);
    expect(trayToolTip('Unbiase Code', { kind: 'connected' }, update)).toBe(`Unbiase Code: Connected: ready for coding steps\n${line}`);
  });

  it.each<[Extract<UpdateState, { kind: 'update-required' }>, string]>([
    [{ kind: 'update-required', ...V, minimumVersion: '0.2.0', version: '0.2.1', downloading: false, failed: false }, 'Version 0.2.0 or later is needed to run coding agents'],
    [{ kind: 'update-required', ...V, minimumVersion: '0.2.0', version: '0.2.1', downloading: true, failed: false }, 'Downloading the update to 0.2.1…'],
    [{ kind: 'update-required', ...V, minimumVersion: '0.2.0', version: '0.2.1', downloading: true, progress: { received: 1, total: 4, verifying: false }, failed: false }, 'Downloading the update to 0.2.1… 25%'],
    [{ kind: 'update-required', ...V, minimumVersion: '0.2.0', downloading: true, progress: { received: 4, total: 4, verifying: true }, failed: false }, 'Preparing the update to 0.2.0…'],
    [{ kind: 'update-required', ...V, minimumVersion: '0.2.0', downloading: false, failed: true }, "The update to 0.2.0 didn't download"],
  ])('an update required: %j says "%s" under Update required, with the off icon, and Update and Restart… opens the dialog', (update, line) => {
    const act = actions();
    const state: RunnerState = { kind: 'update-required', minimumVersion: '0.2.0' };
    const menu = trayMenuTemplate(state, act, update);
    expect(menu.slice(0, 4).map((entry) => entry.label ?? entry.type)).toEqual(['Update required', line, 'separator', 'Update and Restart…']);
    expect(trayIconName(state)).toBe('trayOffTemplate');
    (menu.find((entry) => entry.id === 'update')!.click as () => void)();
    expect(act.showUpdateRequired).toHaveBeenCalledTimes(1);
    expect(act.update).not.toHaveBeenCalled();
    expect(trayToolTip('Unbiase Code', state, update)).toBe(`Unbiase Code: Update required\n${line}`);
  });
});

describe('who the app is, in the menu bar', () => {
  const menu = (identity: HostIdentity) => {
    const signIn = jest.fn();
    const signOut = jest.fn();
    return { items: trayMenuTemplate({ kind: 'signed-out' }, actions(), undefined, { identity, signIn, signOut }), signIn, signOut };
  };

  it('as This Mac: says so first and offers Sign In…', () => {
    const { items, signIn } = menu({ mode: 'local', user: { id: 'local', name: 'This Mac' } });
    expect(items.slice(0, 3).map((entry) => entry.label ?? entry.type)).toEqual(['This Mac', 'Sign In…', 'separator']);
    expect(items[0]).toMatchObject({ id: 'identity', enabled: false });
    (items[1].click as () => void)();
    expect(signIn).toHaveBeenCalledTimes(1);
  });

  it('signed in: names the account and offers Sign Out', () => {
    const { items, signOut } = menu({ mode: 'signedIn', user: { id: 'cus_1', name: 'Neel', email: 'n@example.com' } });
    expect(items.slice(0, 3).map((entry) => entry.label ?? entry.type)).toEqual(['Signed in as Neel', 'Sign Out', 'separator']);
    (items[1].click as () => void)();
    expect(signOut).toHaveBeenCalledTimes(1);
  });

  it('cached: says the account is offline, still with Sign Out', () => {
    const { items } = menu({ mode: 'cached', user: { id: 'cus_1', name: 'Neel' } });
    expect(items.slice(0, 2).map((entry) => entry.label)).toEqual(['Signed in as Neel (offline)', 'Sign Out']);
  });

  it('before the identity is known: a line and nothing to click', () => {
    const { items } = menu({ mode: 'none' });
    expect(items.slice(0, 2).map((entry) => entry.label ?? entry.type)).toEqual(['Starting…', 'separator']);
  });
});
