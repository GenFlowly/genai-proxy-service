import { expect, test } from '@playwright/test';
import { closeApp, launchApp, LaunchedApp, LIVE, refuse, screenshotOnFailure, windowTitled } from './app';
import { ACCOUNT_PAGE } from './syncApi';
import { engineRows, facadeJson, hasWebBuild, identityOf, pageReady, pastFirstRun, suiteEngineEnv, testSignIn, UNREACHABLE_API, WEB_BUILD, WEB_BUILD_HELP, WITH_ENGINE } from './webBuild';

/*
 * Removing an account's data while the cloud lacks some of it (UA-830), CI mode with the sidecar:
 * the Mac app's window says how much exists only on this Mac, and that goes only with its own box
 * ticked. Our API can't be reached here, so everything written stays unsynced. Hidden throughout.
 */

const USER = { id: '44444444-4444-4444-8444-444444444444', name: 'Ana Ruiz', email: 'ana@example.com' };
const TITLE = "Remove Ana Ruiz's data from this Mac?";

test.describe("Removing an account's data that never synced (UA-830), CI mode", () => {
  test.skip(LIVE || !WITH_ENGINE, 'CI mode with E2E_ENGINE=1 only');
  test.skip(!hasWebBuild(), WEB_BUILD_HELP);

  let launched: LaunchedApp | undefined;
  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await closeApp(launched?.app);
  });

  test('says how many changes exist only here, keeps them on Cancel and without the tick, and deletes them with it', async () => {
    test.setTimeout(300_000);
    launched = await launchApp({ env: { ...suiteEngineEnv(), GENFLOWLY_WEB_BUILD_DIR: WEB_BUILD, GENFLOWLY_API_ORIGIN: UNREACHABLE_API } });
    const { app, window, userDataDir } = launched;
    await pageReady(window);
    await pastFirstRun(app, window);
    await testSignIn(app, 'token-ana', USER);
    for (const name of ['Garden', 'Kitchen']) expect((await facadeJson(app, 'POST', '/api/v1/project', { name, space: 'build' })).status).toBeLessThan(300);
    const kept = () => engineRows(userDataDir, "select pk from items where account_id = ? and tbl = 'CustomerProjects'", USER.id).length;
    expect(kept()).toBe(2);

    await window.goto(ACCOUNT_PAGE);
    await pageReady(window);
    const ask = async () => {
      await window.getByTestId(`mac-account-remove-${USER.id}`).click();
      await window.getByTestId('mac-account-remove-confirm').click();
      return windowTitled(app, TITLE, 20_000);
    };
    const first = await ask();
    await expect(first.getByTestId('confirm-loss')).toHaveText("2 changes exist only on this Mac: they never reached Unbiase AI's cloud.");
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
    await second.getByRole('checkbox', { name: "Also delete the 2 changes that exist only on this Mac. They can't be brought back." }).check();
    await remove.click();
    await expect.poll(kept, { timeout: 30_000 }).toBe(0);
    await expect.poll(async () => (await identityOf(app)).mode, { timeout: 30_000 }).toBe('local');
  });
});
