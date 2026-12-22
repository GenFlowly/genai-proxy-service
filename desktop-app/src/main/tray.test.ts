import { trayIconName, trayMenuTemplate } from './tray';
import { RunnerState } from '../runner/runner';

const actions = () => ({ showWindow: jest.fn(), openPage: jest.fn(), openPreferences: jest.fn(), openLogs: jest.fn() });

describe('the menu bar item', () => {
  it.each<[RunnerState, string, string]>([
    [{ kind: 'signed-out' }, 'Signed out: sign in to run coding steps', 'trayOffTemplate'],
    [{ kind: 'connecting' }, 'Connecting…', 'trayOffTemplate'],
    [{ kind: 'connected' }, 'Connected: ready for coding steps', 'trayTemplate'],
    [{ kind: 'offline', retryInMs: 4000 }, "Offline: can't reach Unbiase AI, retrying", 'trayOffTemplate'],
    [{ kind: 'running', step: 'Fix it', agent: 'Coder' }, 'Running "Fix it" in Coder', 'trayTemplate'],
  ])('%j reads "%s" with %s', (state, label, icon) => {
    const menu = trayMenuTemplate(state, actions());
    expect(menu[0]).toMatchObject({ id: 'state', label, enabled: false });
    expect(trayIconName(state)).toBe(icon);
  });

  it('opens the window, Preferences and the log folder', () => {
    const act = actions();
    const menu = trayMenuTemplate({ kind: 'connected' }, act);
    const item = (label: string) => menu.find((entry) => entry.label === label)!;
    (item('Show Unbiase Code').click as () => void)();
    (item('Preferences…').click as () => void)();
    (item('Open Logs Folder').click as () => void)();
    expect(act.showWindow).toHaveBeenCalledTimes(1);
    expect(act.openPreferences).toHaveBeenCalledTimes(1);
    expect(act.openLogs).toHaveBeenCalledTimes(1);
    expect(act.openPage).not.toHaveBeenCalled();
  });

  it('ends with Quit, which quits the app as the app menu does', () => {
    const menu = trayMenuTemplate({ kind: 'running', step: 'Fix it', agent: 'Coder' }, actions());
    expect(menu[menu.length - 1]).toEqual({ label: 'Quit Unbiase Code', role: 'quit' });
  });

  it('opens Build right after Show Unbiase Code', () => {
    const act = actions();
    const menu = trayMenuTemplate({ kind: 'signed-out' }, act);
    expect(menu.map((entry) => entry.label ?? entry.type)).toEqual([
      'Signed out: sign in to run coding steps', 'separator', 'Show Unbiase Code', 'Open Build', 'Preferences…', 'Open Logs Folder',
      'separator', 'Quit Unbiase Code',
    ]);
    (menu.find((entry) => entry.label === 'Open Build')!.click as () => void)();
    expect(act.openPage).toHaveBeenCalledWith('/build');
    expect(act.showWindow).not.toHaveBeenCalled();
  });
});
