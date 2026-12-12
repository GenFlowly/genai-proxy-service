import { trayIconName, trayMenuTemplate } from './tray';
import { RunnerState } from '../runner/runner';

const actions = () => ({ showWindow: jest.fn(), openWorkspaces: jest.fn(), openLogs: jest.fn() });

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

  it('opens the window, the Workspaces window and the log folder', () => {
    const act = actions();
    const menu = trayMenuTemplate({ kind: 'connected' }, act);
    const item = (label: string) => menu.find((entry) => entry.label === label)!;
    (item('Show Unbiase Code').click as () => void)();
    (item('Workspaces…').click as () => void)();
    (item('Open Logs Folder').click as () => void)();
    expect(act.showWindow).toHaveBeenCalledTimes(1);
    expect(act.openWorkspaces).toHaveBeenCalledTimes(1);
    expect(act.openLogs).toHaveBeenCalledTimes(1);
  });
});
