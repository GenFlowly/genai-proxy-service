import type { Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
import fs from 'fs';
import { launchApp, LaunchedApp, LIVE, LIVE_PROFILE_DIR, screenshotOnFailure } from './app';

/**
 * Live mode: the app shows localhost:3000 against the local stack, with the profile signed in
 * once by hand (`npm run e2e:profile`). Run before merging; not in CI.
 */
test.describe('Mac app shell, live mode', () => {
  test.skip(!LIVE, 'set E2E_TARGET=local');
  test.skip(LIVE && !fs.existsSync(LIVE_PROFILE_DIR), `sign in once with \`npm run e2e:profile\` (${LIVE_PROFILE_DIR})`);

  let launched: LaunchedApp | undefined;

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await launched?.app.close();
    launched = undefined;
  });

  /** Signed in: the app's menu, and no way to log in. */
  const expectSignedIn = async (window: Page) => {
    await expect(window.getByRole('navigation', { name: 'Menu' }).getByRole('link', { name: 'Agents' })).toBeVisible({ timeout: 30_000 });
    await expect(window.getByRole('button', { name: /log ?in|sign ?in/i })).toHaveCount(0);
  };

  test('shows the signed-in web app: the chat page and the agents list', async () => {
    launched = await launchApp({ userDataDir: LIVE_PROFILE_DIR });
    const { window } = launched;
    await expectSignedIn(window);
    await window.goto('http://localhost:3000/chat');
    await expect(window.getByRole('button', { name: 'Generate' })).toBeVisible({ timeout: 30_000 });
    await expect(window.getByRole('textbox')).toBeVisible();
    await window.goto('http://localhost:3000/agents');
    await expect(window.getByTestId('agents-grid')).toBeVisible({ timeout: 30_000 });
    await expect(window.getByTestId('agent-tile-step').first()).toBeVisible();
  });

  test('sends the user-agent marker with its API calls', async () => {
    launched = await launchApp({ userDataDir: LIVE_PROFILE_DIR });
    const { window } = launched;
    const apiCall = window.waitForRequest((request) => new URL(request.url()).pathname.startsWith('/api/'));
    await expectSignedIn(window);
    const userAgent = (await apiCall).headers()['user-agent'];
    expect(userAgent).toMatch(/GenflowlyDesktop\/0\.1\.0 runner\/[0-9a-f-]{36}$/);
  });
});
