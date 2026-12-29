import { ElectronApplication, expect, Page, test } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { version as VERSION } from '../../package.json';
import { parseMarker } from '../../src/main/userAgent';
import { FakeServer, STUB_TOKEN } from '../fake-server/fakeServer';
import { clickMenuItem, closeApp, externalOpens, launchApp, LaunchedApp, LIVE, menuLabels, recordExternalOpens, runnerState, screenshotOnFailure, tickedMenuItems, windowPresence, windowTitled } from './app';

/** The page's Node, process, bridge and module globals: all four are always undefined. */
function pageGlobals(window: Page): Promise<string[]> {
  return window.evaluate(() => {
    const page = window as unknown as Record<string, unknown>;
    return [typeof page.require, typeof page.process, typeof page.electron, typeof page.module];
  });
}

/** A page of the web app as the page menus meet it: it notes when it loaded, and its router follows popstate. */
function appPage(title: string): string {
  return `<!doctype html><title>${title}</title><h1>${title}</h1>
<script>
window.__loadedAt = performance.timeOrigin;
addEventListener('popstate', function () { document.title = location.pathname; });
</script>`;
}

function loadedAt(window: Page): Promise<number> {
  return window.evaluate(() => (window as unknown as { __loadedAt: number }).__loadedAt);
}

test.describe('Mac app shell, CI mode', () => {
  test.skip(LIVE, 'CI mode only');

  let server: FakeServer;
  let launched: LaunchedApp | undefined;

  test.beforeEach(async () => {
    server = await new FakeServer().start();
  });

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await closeApp(launched?.app);
    launched = undefined;
    await server.stop();
  });

  test('opens one window on the stub page', async () => {
    launched = await launchApp({ startUrl: `${server.url}/` });
    await expect(launched.window).toHaveTitle('Stub');
    expect(launched.app.windows()).toHaveLength(1);
  });

  test('gives the page no Node and no process; our site gets the Settings bridge and nothing else', async () => {
    launched = await launchApp({ startUrl: `${server.url}/` });
    expect(await pageGlobals(launched.window)).toEqual(['undefined', 'undefined', 'undefined', 'undefined']);
    expect(await launched.window.evaluate(() => typeof (window as unknown as Record<string, unknown>).ipcRenderer)).toBe('undefined');
    const bridge = await launched.window.evaluate(() => {
      const api = (window as unknown as { unbiaseCode: Record<string, unknown> }).unbiaseCode;
      return { version: api.version, calls: Object.keys(api).filter((key) => typeof api[key] === 'function').sort(), frozen: Object.isFrozen(api) };
    });
    expect(bridge).toEqual({
      version: 3,
      calls: [
        'addTerminalSwitchToShell', 'adoptProposalSecrets', 'agentDataSources', 'agentDataSummary', 'agentDataVersion', 'agentDenials', 'askAgain', 'attachLocalData', 'cancelImport', 'cancelModelDownload',
        'changeFolder', 'chooseFolder', 'codingModels', 'connectivity', 'connectorAddressApprovals', 'continueInBuild', 'crashReports', 'deleteNote', 'device', 'dismissAttachOffer', 'downloadModel', 'engineState', 'exportDiagnostics', 'folderNotes', 'folders',
        'forgetConnectorAddressApproval', 'forgetFolder', 'forgetLocalSecret', 'forgetLocalServerApproval', 'getEmbeddingSetting', 'identity', 'importAgentData', 'importStatus', 'importedConversation', 'importedConversations', 'indexNow',
        'localSecrets', 'localServerApprovals', 'mcpProposals', 'models', 'offerAttach', 'oldConnectorKeys', 'onAttachOffer', 'onConnectivity', 'onEngine', 'onIdentityChange', 'onModelDownload', 'onNotice', 'onSearchStatus', 'onSyncStatus',
        'onUpdate', 'partitions', 'pauseIndexing', 'planRemoveOriginals', 'recallSetting', 'removeAccountData', 'removeImported', 'removeModel',
        'removeOldConnectorKeys', 'removeOriginals', 'removeTerminalSwitchFromShell', 'resumeIndexing', 'retryEngine', 'revealAgentData', 'reviewRuns', 'searchStatus', 'sendCrashReport', 'setActiveModel', 'setCrashReports', 'setEmbeddingSetting', 'setLocalSecret',
        'setRecallSetting', 'setReviewRuns', 'setTerminalSwitch', 'signIn', 'signOut', 'syncNow', 'syncStatus', 'takeHandoff',
        'terminalSwitch', 'testLocalServer', 'updateAction', 'updateState',
      ],
      frozen: true,
    });
  });

  test("a page's Open item changes the web app's page in place, without a reload", async () => {
    server.route('GET /chat', () => ({ html: appPage('Chat') }));
    server.route('GET /build', () => ({ html: appPage('Build') }));
    launched = await launchApp({ startUrl: `${server.url}/chat` });
    const { app, window } = launched;
    await expect(window).toHaveTitle('Chat');
    const before = await loadedAt(window);

    await clickMenuItem(app, 'open-build');
    // The page's router heard popstate at the new path.
    await expect(window).toHaveTitle('/build');
    expect(window.url()).toBe(`${server.url}/build`);
    expect(await loadedAt(window)).toBe(before);
    expect(server.requestsTo('/build')).toEqual([]);
    expect(await pageGlobals(window)).toEqual(['undefined', 'undefined', 'undefined', 'undefined']);

    await clickMenuItem(app, 'open-chat');
    await expect(window).toHaveTitle('/chat');
    expect(await loadedAt(window)).toBe(before);
    expect(server.requestsTo('/chat')).toHaveLength(1);
  });

  test("each page is a menu of its own; the open page's Open item is ticked and follows the page's own navigation (UA-521, UA-562)", async () => {
    server.route('GET /chat', () => ({ html: appPage('Chat') }));
    server.route('GET /build', () => ({ html: appPage('Build') }));
    launched = await launchApp({ startUrl: `${server.url}/chat` });
    const { app, window } = launched;
    await expect(window).toHaveTitle('Chat');
    expect(await app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.items.slice(1).map((item) => item.label)))
      .toEqual(['Edit', 'View', 'Chat', 'Build', 'Memory', 'Agents', 'Instructions', 'Window', 'Help']);
    expect(await menuLabels(app, 'Chat')).toEqual(['Open Chat', 'New Chat']);
    expect(await menuLabels(app, 'Build')).toEqual(['Open Build', 'New Chat']);
    expect(await menuLabels(app, 'Memory')).toEqual(['Open Memory', 'New Memory…']);
    expect(await menuLabels(app, 'Agents')).toEqual(['Open Agents', 'New Agent…']);
    expect(await menuLabels(app, 'Instructions')).toEqual(['Open Instructions', 'New Instruction…']);
    const PAGE_ITEMS = ['open-chat', 'open-build', 'open-memory', 'open-agents', 'open-instructions', 'new-chat', 'new-build', 'new-memory', 'new-agents', 'new-instructions'];
    await expect.poll(() => tickedMenuItems(app, PAGE_ITEMS)).toEqual(['open-chat']);

    await clickMenuItem(app, 'open-build');
    await expect(window).toHaveTitle('/build');
    await expect.poll(() => tickedMenuItems(app, PAGE_ITEMS)).toEqual(['open-build']);

    // The page's router moving on its own, as a link in the page does, and a page under Memory.
    await window.evaluate(() => history.pushState({}, '', '/memory'));
    await expect.poll(() => tickedMenuItems(app, PAGE_ITEMS)).toEqual(['open-memory']);
    await window.evaluate(() => history.pushState({}, '', '/memory/M1'));
    await expect.poll(() => tickedMenuItems(app, PAGE_ITEMS)).toEqual(['open-memory']);
    await window.evaluate(() => history.pushState({}, '', '/settings'));
    await expect.poll(() => tickedMenuItems(app, PAGE_ITEMS)).toEqual([]);

    // A full load, as a reload is.
    await window.goto(`${server.url}/build`);
    await expect(window).toHaveTitle('Build');
    await expect.poll(() => tickedMenuItems(app, PAGE_ITEMS)).toEqual(['open-build']);
  });

  test('View › Appearance restyles the page and the window chrome, and keeps the choice across launches (UA-521)', async () => {
    const first = await launchApp({ startUrl: `${server.url}/`, systemColorScheme: true });
    launched = first;
    const CHOICES = ['appearance-light', 'appearance-dark', 'appearance-system'];
    const themeSource = (app: ElectronApplication) => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource);
    const pageDark = (window: Page) => window.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches);
    await expect(first.window).toHaveTitle('Stub');
    expect(await menuLabels(first.app, 'View')).toEqual(['Appearance', 'Reload', 'Force Reload', 'Toggle Developer Tools', 'Actual Size', 'Zoom In', 'Zoom Out', 'Toggle Full Screen']);
    expect(await themeSource(first.app)).toBe('system');
    expect(await tickedMenuItems(first.app, CHOICES)).toEqual(['appearance-system']);
    // System follows this Mac, light or dark; the page agrees with the app either way.
    expect(await pageDark(first.window)).toBe(await first.app.evaluate(({ nativeTheme }) => nativeTheme.shouldUseDarkColors));

    await clickMenuItem(first.app, 'appearance-dark');
    expect(await themeSource(first.app)).toBe('dark');
    await expect.poll(() => pageDark(first.window)).toBe(true);
    await expect.poll(() => tickedMenuItems(first.app, CHOICES)).toEqual(['appearance-dark']);
    expect(JSON.parse(fs.readFileSync(path.join(first.userDataDir, 'appearance.json'), 'utf8'))).toEqual({ appearance: 'dark' });

    await clickMenuItem(first.app, 'appearance-light');
    expect(await themeSource(first.app)).toBe('light');
    await expect.poll(() => pageDark(first.window)).toBe(false);

    // The choice is the app's, not the window's: it is in effect from the next launch's first frame.
    await first.app.close();
    const second = await launchApp({ startUrl: `${server.url}/`, userDataDir: first.userDataDir, systemColorScheme: true });
    launched = second;
    await expect(second.window).toHaveTitle('Stub');
    expect(await themeSource(second.app)).toBe('light');
    expect(await tickedMenuItems(second.app, CHOICES)).toEqual(['appearance-light']);
    expect(await pageDark(second.window)).toBe(false);
    await clickMenuItem(second.app, 'appearance-system');
    expect(await themeSource(second.app)).toBe('system');
  });

  test('Open Chat and Open Build go back to the conversation the page remembers for each (UA-341)', async () => {
    server.route('GET /chat', () => ({ html: appPage('Chat') }));
    launched = await launchApp({ startUrl: `${server.url}/chat` });
    const { app, window } = launched;
    await expect(window).toHaveTitle('Chat');
    const before = await loadedAt(window);
    // As the web app keeps them, per tab; the Build one here is Chat's, so it isn't followed.
    await window.evaluate(() => {
      sessionStorage.setItem('unbiase:lastConversationPath:chat', '/chat/C1');
      sessionStorage.setItem('unbiase:lastConversationPath:build', '/chat/C1');
    });

    await clickMenuItem(app, 'open-build');
    await expect(window).toHaveTitle('/build');
    await clickMenuItem(app, 'open-chat');
    await expect(window).toHaveTitle('/chat/C1');
    expect(window.url()).toBe(`${server.url}/chat/C1`);
    expect(await loadedAt(window)).toBe(before);
    expect(server.requestsTo('/chat/C1')).toEqual([]);

    await window.evaluate(() => sessionStorage.setItem('unbiase:lastConversationPath:build', '/build/B1'));
    await clickMenuItem(app, 'open-build');
    await expect(window).toHaveTitle('/build/B1');
    expect(await loadedAt(window)).toBe(before);
    expect(await pageGlobals(window)).toEqual(['undefined', 'undefined', 'undefined', 'undefined']);
  });

  test('New starts afresh on its page: New Chat skips the conversation the page remembers, the others open their form (UA-562)', async () => {
    server.route('GET /chat', () => ({ html: appPage('Chat') }));
    launched = await launchApp({ startUrl: `${server.url}/chat` });
    const { app, window } = launched;
    await expect(window).toHaveTitle('Chat');
    const before = await loadedAt(window);
    await window.evaluate(() => {
      sessionStorage.setItem('unbiase:lastConversationPath:chat', '/chat/C1');
      sessionStorage.setItem('unbiase:lastConversationPath:build', '/build/B1');
    });

    await clickMenuItem(app, 'new-build');
    await expect(window).toHaveTitle('/build');
    await clickMenuItem(app, 'new-chat');
    await expect(window).toHaveTitle('/chat');
    await clickMenuItem(app, 'open-chat');
    await expect(window).toHaveTitle('/chat/C1');
    await clickMenuItem(app, 'new-chat');
    await expect(window).toHaveTitle('/chat');
    for (const [id, path] of [['new-memory', '/memory/new'], ['new-agents', '/agents/new'], ['new-instructions', '/instructions/new']]) {
      await clickMenuItem(app, id);
      await expect(window).toHaveTitle(path);
    }
    expect(await loadedAt(window)).toBe(before);
    expect(server.requestsTo('/chat')).toHaveLength(1);
  });

  test("Open Build loads the page when the window isn't on the web app, such as the error page", async () => {
    const { url, port } = server;
    await server.stop();
    launched = await launchApp({ startUrl: `${url}/` });
    const { app, window } = launched;
    await expect(window.getByText("Can't reach Unbiase Code")).toBeVisible();
    server.route('GET /build', () => ({ html: appPage('Build') }));
    await server.start(port);

    await clickMenuItem(app, 'open-build');
    await expect(window).toHaveTitle('Build');
    expect(window.url()).toBe(`${url}/build`);
    const [build] = server.requestsTo('/build');
    expect(parseMarker(build.headers['user-agent'])?.runnerId).toMatch(/^[0-9a-f-]{36}$/);
    expect(await pageGlobals(window)).toEqual(['undefined', 'undefined', 'undefined', 'undefined']);
  });

  test('opening a page makes the window again when it was closed', async () => {
    server.route('GET /chat', () => ({ html: appPage('Chat') }));
    launched = await launchApp({ startUrl: `${server.url}/` });
    const { app, window } = launched;
    await expect(window).toHaveTitle('Stub');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'Stub')!.close());
    await expect.poll(() => app.windows().length).toBe(0);

    await app.evaluate(() => (globalThis as unknown as { __unbiaseRunner: { openPage(path: string): void } }).__unbiaseRunner.openPage('/chat'));
    const reopened = await windowTitled(app, 'Chat');
    expect(reopened.url()).toBe(`${server.url}/chat`);
    expect(server.requestsTo('/')).toHaveLength(1);
    // Shown on ready-to-show, which can come after the page has its title; never shown in a hidden run (UA-466).
    const { hidden } = await windowPresence(app);
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'Chat')!.isVisible())).toBe(!hidden);
  });

  test('closing its only window leaves the app in the menu bar, and Open Build opens a new one', async () => {
    server.route('GET /build', () => ({ html: appPage('Build') }));
    launched = await launchApp({ startUrl: `${server.url}/`, env: { GENFLOWLY_TEST_HEARTBEAT_MS: '500' } });
    const { app } = launched;
    await expect.poll(async () => (await runnerState(app)).kind, { timeout: 30_000 }).toBe('connected');
    // Electron's own handling of the last window closing quits the app, which starts with before-quit.
    await app.evaluate(({ app: electronApp }) => {
      electronApp.once('before-quit', () => Object.assign(globalThis, { __quitStarted: true }));
    });
    // As its red button does.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await expect.poll(() => app.windows().length).toBe(0);

    // The runner is still connected and keeps its heartbeat.
    const heartbeats = server.runnerCalls().heartbeats.length;
    await expect.poll(() => server.runnerCalls().heartbeats.length, { timeout: 15_000 }).toBeGreaterThan(heartbeats + 1);
    expect((await runnerState(app)).kind).toBe('connected');
    await clickMenuItem(app, 'open-build');
    const reopened = await windowTitled(app, 'Build');
    expect(reopened.url()).toBe(`${server.url}/build`);
    expect(await app.evaluate(() => (globalThis as { __quitStarted?: boolean }).__quitStarted ?? false)).toBe(false);
    expect(app.process().exitCode).toBeNull();
  });

  test('quits with its window closed', async () => {
    launched = await launchApp({ startUrl: `${server.url}/` });
    const { app, window } = launched;
    await expect(window).toHaveTitle('Stub');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await expect.poll(() => app.windows().length).toBe(0);
    const child = app.process();

    // What Quit in the app menu and the menu bar does: app.quit().
    await app.close();
    expect(child.exitCode).toBe(0);
  });

  test('opens an outside link in the default browser and stays on the page', async () => {
    launched = await launchApp({ startUrl: `${server.url}/` });
    await recordExternalOpens(launched.app);
    // A blocked navigation never finishes, so Playwright's click would wait on it forever.
    await launched.window.evaluate(() => (document.getElementById('external') as HTMLAnchorElement).click());
    await expect.poll(() => externalOpens(launched!.app)).toEqual(['https://example.com/outside']);
    expect(await launched.window.evaluate(() => [location.href, document.title])).toEqual([`${server.url}/`, 'Stub']);
    expect(launched.app.windows()).toHaveLength(1);
  });

  test('follows a link on its own origin', async () => {
    launched = await launchApp({ startUrl: `${server.url}/` });
    await recordExternalOpens(launched.app);
    await launched.window.click('#inside');
    await expect(launched.window).toHaveTitle('Second');
    expect(await externalOpens(launched.app)).toEqual([]);
  });

  test('denies window.open and sends the link to the default browser', async () => {
    launched = await launchApp({ startUrl: `${server.url}/` });
    await recordExternalOpens(launched.app);
    const opened = await launched.window.evaluate(() => window.open('https://example.org/new') !== null);
    expect(opened).toBe(false);
    await expect.poll(() => externalOpens(launched!.app)).toEqual(['https://example.org/new']);
    expect(launched.app.windows()).toHaveLength(1);
  });

  test('blocks a page script that tries to leave for another site', async () => {
    launched = await launchApp({ startUrl: `${server.url}/` });
    await recordExternalOpens(launched.app);
    await launched.window.evaluate(() => {
      window.location.href = 'https://example.net/elsewhere';
    });
    await expect.poll(() => externalOpens(launched!.app)).toEqual(['https://example.net/elsewhere']);
    expect(await launched.window.evaluate(() => [location.href, document.title])).toEqual([`${server.url}/`, 'Stub']);
  });

  test("a server redirect to another site doesn't take the window there", async () => {
    server.route('GET /sign-in', () => ({ redirect: 'https://example.net/not-a-sign-in-page' }));
    launched = await launchApp({ startUrl: `${server.url}/` });
    await recordExternalOpens(launched.app);
    await launched.window.evaluate(() => {
      window.location.href = '/sign-in';
    });
    await expect.poll(() => externalOpens(launched!.app)).toEqual(['https://example.net/not-a-sign-in-page']);
    expect(await launched.window.evaluate(() => [location.href, document.title])).toEqual([`${server.url}/`, 'Stub']);
  });

  test("sends the user-agent marker with the page's API call", async () => {
    launched = await launchApp({ startUrl: `${server.url}/` });
    await expect(launched.window.locator('#status')).toHaveText('pinged 200');
    const ping = server.requestsTo('/api/ping')[0];
    expect(ping.headers.authorization).toBe(`Bearer ${STUB_TOKEN}`);
    const marker = parseMarker(ping.headers['user-agent']);
    expect(marker?.version).toBe(VERSION);
    expect(marker?.runnerId).toMatch(/^[0-9a-f-]{36}$/);
    expect(ping.headers['user-agent']).not.toMatch(/Electron\//);
    expect(ping.headers['user-agent']).not.toMatch(/UnbiaseCode/);
  });

  test("runs under the local build's own name, with the test's profile and logs", async () => {
    launched = await launchApp({ startUrl: `${server.url}/` });
    const paths = await launched.app.evaluate(({ app }) => ({ name: app.getName(), userData: app.getPath('userData'), logs: app.getPath('logs') }));
    expect(paths.name).toBe('Unbiase Code Local');
    expect(paths.userData).toBe(launched.userDataDir);
    expect(fs.realpathSync(paths.logs)).toBe(path.join(fs.realpathSync(launched.userDataDir), 'logs'));
  });

  test('keeps the same runner id across launches', async () => {
    launched = await launchApp({ startUrl: `${server.url}/` });
    await expect(launched.window.locator('#status')).toHaveText('pinged 200');
    const { userDataDir } = launched;
    await launched.app.close();
    launched = await launchApp({ startUrl: `${server.url}/`, userDataDir });
    await expect(launched.window.locator('#status')).toHaveText('pinged 200');
    const [first, second] = server.requestsTo('/api/ping').map((r) => parseMarker(r.headers['user-agent'])?.runnerId);
    expect(first).toBeDefined();
    expect(second).toBe(first);
  });

  test("shows a \"Can't reach\" page with a way back when the web app is down", async () => {
    const down = await new FakeServer().start();
    const url = `${down.url}/`;
    await down.stop();
    launched = await launchApp({ startUrl: url });
    await expect(launched.window.getByText("Can't reach Unbiase Code")).toBeVisible();
    await expect(launched.window.getByRole('link', { name: 'Try again' })).toHaveAttribute('href', url);
    expect(await launched.window.evaluate(() => typeof (window as unknown as { unbiaseCode?: unknown }).unbiaseCode)).toBe('undefined');
  });
});
