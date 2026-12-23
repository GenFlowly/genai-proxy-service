import { offlineLine, syncLine } from './menu';
import { TrayActions, trayMenuTemplate, trayToolTip } from './tray';

const actions: TrayActions = { showWindow: jest.fn(), openPage: jest.fn(), openLogs: jest.fn(), update: jest.fn(), showUpdateRequired: jest.fn() };

describe('the menu bar while the account is offline (UA-460)', () => {
  it('shows Offline with what waits to sync, under the runner’s state, in the menu and the tooltip', () => {
    const items = trayMenuTemplate({ kind: 'signed-out' }, actions, undefined, { identity: { mode: 'cached', user: { id: 'cus_1', name: 'Neel K' } }, signIn: jest.fn(), signOut: jest.fn() }, { offline: true, pending: 3 });
    const labels = items.map((item) => item.label ?? item.type);
    expect(labels.slice(0, 5)).toEqual(['Signed in as Neel K (offline)', 'Sign Out', 'separator', 'Signed out: sign in to run coding steps', 'Offline: 3 changes waiting to sync']);
    expect(items.find((item) => item.id === 'sync-offline')).toMatchObject({ enabled: false });
    expect(trayToolTip('Unbiase Code', { kind: 'signed-out' }, undefined, { offline: true, pending: 3 })).toBe('Unbiase Code: Signed out: sign in to run coding steps\nOffline: 3 changes waiting to sync');
  });

  it('shows nothing of the sync while online or signed out as This Mac', () => {
    expect(trayMenuTemplate({ kind: 'connected' }, actions, undefined, undefined, { offline: false, pending: 3 }).some((item) => item.id === 'sync-offline')).toBe(false);
    expect(trayMenuTemplate({ kind: 'connected' }, actions).some((item) => item.id === 'sync-offline')).toBe(false);
    expect(trayToolTip('Unbiase Code', { kind: 'connected' }, undefined, { offline: false, pending: 3 })).toBe('Unbiase Code: Connected: ready for coding steps');
    expect(syncLine(undefined)).toBeNull();
    expect(syncLine({ offline: true, pending: 0 })).toBe(offlineLine(0));
  });
});
