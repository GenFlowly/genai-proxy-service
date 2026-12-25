import type { ElectronApplication, Page } from '@playwright/test';
import type { UpdateState } from '../../src/main/updater';

/*
 * The updater as a test reads and drives it: the fake updater's record in the main process
 * (GENFLOWLY_TEST_UPDATER=fake) and the page's bridge, as the web app's toast uses it. Shared by
 * the update suite and the live script.
 */

export interface FakeCalls {
  setFeedURL: { url: string; serverType: string }[];
  checkForUpdates: number;
  quitAndInstall: number;
}

interface UpdateProbe {
  __unbiaseRunner?: {
    updates(): { state: UpdateState; calls: FakeCalls | null };
    tray(): { toolTip: string; items: { id: string | null; label: string | null; enabled: boolean }[] };
    clickTray(id: string): void;
  };
}

/** The updater's state and the fake updater's record, read in the main process. */
export function updates(app: ElectronApplication): Promise<{ state: UpdateState; calls: FakeCalls }> {
  return app.evaluate(() => (globalThis as unknown as UpdateProbe).__unbiaseRunner!.updates()) as Promise<{ state: UpdateState; calls: FakeCalls }>;
}

export async function updateKind(app: ElectronApplication): Promise<string> {
  return (await updates(app)).state.kind;
}

/** The menu bar's menu as it reads now. */
export function trayMenu(app: ElectronApplication): Promise<ReturnType<NonNullable<UpdateProbe['__unbiaseRunner']>['tray']>> {
  return app.evaluate(() => (globalThis as unknown as UpdateProbe).__unbiaseRunner!.tray());
}

export function clickTray(app: ElectronApplication, id: string): Promise<void> {
  return app.evaluate((_electron, itemId) => (globalThis as unknown as UpdateProbe).__unbiaseRunner!.clickTray(itemId), id);
}

export type BridgePage = { __updates: UpdateState[]; __later: UpdateState[]; __stopLater(): void; unbiaseCode: Record<string, (...args: unknown[]) => unknown> };

/** A call of the bridge, made by the page as our web app makes it. */
export function bridge(page: Page, call: string, ...args: unknown[]): Promise<unknown> {
  return page.evaluate(([name, values]) => (window as unknown as BridgePage).unbiaseCode[name as string](...(values as unknown[])), [call, args] as const);
}

/** The page listens for the updater, as the web app's toast does: what it hears collects in window.__updates. */
export function listen(page: Page): Promise<void> {
  return page.evaluate(() => {
    const w = window as unknown as BridgePage;
    w.__updates = [];
    w.unbiaseCode.onUpdate((state: UpdateState) => w.__updates.push(state));
  });
}

export function heard(page: Page): Promise<UpdateState[]> {
  return page.evaluate(() => (window as unknown as BridgePage).__updates);
}
