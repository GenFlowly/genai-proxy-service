import type { ElectronApplication } from '@playwright/test';
import { expect, test } from '@playwright/test';
import { FakeServer } from '../fake-server/fakeServer';
import { FakeSyncServer } from '../sync/fakeSyncServer';
import { closeApp, launchApp, LaunchedApp, LIVE, refuse, screenshotOnFailure, windowTitled } from './app';
import { ACCOUNT_PAGE, mountApi, syncNow } from './syncApi';
import { engineRows, facadeJson, hasWebBuild, identityOf, pageReady, pastFirstRun, suiteEngineEnv, syncStatus, testSignIn, UNREACHABLE_API, WEB_BUILD, WEB_BUILD_HELP, WITH_ENGINE } from './webBuild';

/*
 * Removing an account's data while the cloud lacks some of it (UA-829, UA-830), CI mode with the
 * sidecar: the Mac app's window says how much exists only on this Mac, and that goes only with its
 * own box ticked, whether our API can't be reached, refused a row, or the sidecar has stopped
 * answering. Hidden throughout.
 */

const USER = { id: '44444444-4444-4444-8444-444444444444', name: 'Ana Ruiz', email: 'ana@example.com' };
const TITLE = "Remove Ana Ruiz's data from this Mac?";
const CHOICE = "Also delete what exists only on this Mac. It can't be brought back.";

interface EngineProbe {
  __unbiaseRunner?: { engine(): { pid: number | null } | null };
}

const enginePid = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as EngineProbe).__unbiaseRunner!.engine()!.pid!);

test.describe("Removing an account's data that isn't all in the cloud (UA-829, UA-830), CI mode", () => {
  test.skip(LIVE || !WITH_ENGINE, 'CI mode with E2E_ENGINE=1 only');
  test.skip(!hasWebBuild(), WEB_BUILD_HELP);

  let launched: LaunchedApp | undefined;
  let server: FakeServer | undefined;
  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await closeApp(launched?.app);
    await server?.stop();
    server = undefined;
  });

  /** Signed in, with two projects of the account's on this Mac, on the Account page. */
  async function withTwoProjects(apiOrigin: string) {
    launched = await launchApp({ env: { ...suiteEngineEnv(), GENFLOWLY_WEB_BUILD_DIR: WEB_BUILD, GENFLOWLY_API_ORIGIN: apiOrigin } });
    const { app, window, userDataDir } = launched;
    await pageReady(window);
    await pastFirstRun(app, window);
    await testSignIn(app, 'token-ana', USER);
    for (const name of ['Garden', 'Kitchen']) expect((await facadeJson(app, 'POST', '/api/v1/project', { name, space: 'build' })).status).toBeLessThan(300);
    const kept = () => engineRows(userDataDir, "select pk from items where account_id = ? and tbl = 'CustomerProjects'", USER.id).length;
    expect(kept()).toBe(2);
    await window.goto(ACCOUNT_PAGE);
    await pageReady(window);
    const ask = async (timeout = 20_000) => {
      await window.getByTestId(`mac-account-remove-${USER.id}`).click();
      await window.getByTestId('mac-account-remove-confirm').click();
      return windowTitled(app, TITLE, timeout);
    };
    return { app, window, kept, ask };
  }

  test('says how many changes exist only here, keeps them on Cancel and without the tick, and deletes them with it', async () => {
    test.setTimeout(300_000);
    const { app, window, kept, ask } = await withTwoProjects(UNREACHABLE_API);
    const first = await ask();
    await expect(first.getByTestId('confirm-loss')).toHaveText("At least 2 changes exist only on this Mac: they never reached Unbiase AI's cloud.");
    await refuse(first, 'Cancel');
    await expect.poll(() => first.isClosed()).toBe(true);
    expect(kept()).toBe(2);

    await window.reload();
    await pageReady(window);
    const second = await ask();
    const remove = second.getByRole('button', { name: 'Remove' });
    await expect(remove).toBeEnabled({ timeout: 20_000 });
    await remove.click();
    expect([second.isClosed(), kept(), (await identityOf(app)).mode]).toEqual([false, 2, 'signedIn']);
    await second.getByRole('checkbox', { name: CHOICE }).check();
    await remove.click();
    await expect.poll(kept, { timeout: 30_000 }).toBe(0);
    await expect.poll(async () => (await identityOf(app)).mode, { timeout: 30_000 }).toBe('local');
  });

  test('a project the cloud refused is still the only copy, though nothing waits any more: the window says so', async () => {
    test.setTimeout(300_000);
    server = await new FakeServer().start();
    const sync = new FakeSyncServer();
    mountApi(server, sync, USER);
    server.route('POST /api/v1/sync/build', (request) => {
      const body = JSON.parse(request.body) as { projects?: { id: string; name: string }[] };
      const refused = (body.projects ?? []).filter((project) => project.name === 'Kitchen');
      const sent = { ...body, projects: (body.projects ?? []).filter((project) => project.name !== 'Kitchen') };
      const answer = sync.respond({ method: request.method, query: new URLSearchParams(request.query), headers: request.headers, body: JSON.stringify(sent) })!;
      const reply = answer.body as { rejected: unknown[] };
      return { status: answer.status, json: { ...reply, rejected: [...reply.rejected, ...refused.map(({ id }) => ({ table: 'projects', id, code: 'SYNC_BAD_ROW' }))] } };
    });
    const { app, window, kept, ask } = await withTwoProjects(server.url);
    await syncNow(app, window);
    await expect.poll(() => syncStatus(app), { timeout: 30_000 }).toMatchObject({ phase: 'idle', pendingCount: 0, lastError: null, lastSyncAt: expect.any(String) });
    expect([...sync.projects.values()].map((project) => project.name)).toEqual(['Garden']);

    const asked = await ask();
    await expect(asked.getByText(/2 projects/)).toBeVisible();
    await expect(asked.getByTestId('confirm-loss')).toHaveText("At least 1 change exists only on this Mac: it never reached Unbiase AI's cloud.");
    await refuse(asked, 'Cancel');
    expect(kept()).toBe(2);
  });

  test("with a sidecar that has stopped answering the window comes within seconds, names no numbers and can't tell", async () => {
    test.setTimeout(300_000);
    const { app, kept, ask } = await withTwoProjects(UNREACHABLE_API);
    const pid = await enginePid(app);
    process.kill(pid, 'SIGSTOP');
    try {
      const asked = await ask(10_000);
      await expect(asked.getByText("All of its data on this Mac is deleted.", { exact: false })).toBeVisible();
      await expect(asked.getByTestId('confirm-loss')).toHaveText("This Mac can't tell whether all of it is in Unbiase AI's cloud.");
      await refuse(asked, 'Cancel');
      expect(kept()).toBe(2);
    } finally {
      process.kill(pid, 'SIGCONT');
    }
  });
});
