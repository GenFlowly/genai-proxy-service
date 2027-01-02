import { expect, test } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { APP_ORIGINS } from '../../src/main/config';
import { launchApp, LaunchedApp, LIVE, LIVE_PROFILE_DIR } from './app';

const WEB = APP_ORIGINS.local[0];
const API = new URL(process.env.E2E_API_ORIGIN ?? 'http://localhost:8083').origin;
const SHOTS = process.env.E2E_SHOT_DIR ?? '';

test.describe('popular connectors, live', () => {
  test.skip(!LIVE, 'set E2E_TARGET=local');
  test.skip(LIVE && !fs.existsSync(LIVE_PROFILE_DIR), 'sign in once with `npm run e2e:profile`');

  let launched: LaunchedApp | undefined;
  test.afterEach(async () => {
    await launched?.app.close();
    launched = undefined;
  });

  test('tiles from the catalog; DeepWiki: discover, connect, remove; and at phone width', async () => {
    test.setTimeout(240_000);
    launched = await launchApp({ userDataDir: LIVE_PROFILE_DIR, env: { GENFLOWLY_API_ORIGIN: API } });
    const { app, window } = launched;
    const shot = async (name: string) => { if (SHOTS) await window.screenshot({ path: path.join(SHOTS, `${name}.png`) }); };
    window.on('dialog', dialog => void dialog.accept());
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1280, 900));

    await expect(window.getByTestId('chat-sidebar').or(window.getByTestId('chat-sidebar-rail'))).toBeVisible({ timeout: 60_000 });
    await window.goto(`${WEB}/settings/connectors/connectors`);
    await window.getByTestId('add-connector').click();
    await expect(window.getByTestId('catalog-tile-deepwiki')).toBeVisible({ timeout: 30_000 });
    await expect(window.getByTestId('catalog-logo-github')).toBeVisible();
    await expect(window.getByTestId('catalog-letter-deepwiki')).toHaveText('D');
    await expect(window.getByText('Something else')).toBeVisible();
    await shot('01-tiles-desktop');

    await window.getByTestId('catalog-tile-deepwiki').click();
    await expect(window.getByTestId('mcp-connector-form')).toBeVisible();
    await expect(window.getByPlaceholder('https://mcp.example.com/mcp')).toHaveValue('https://mcp.deepwiki.com/mcp');
    await shot('02-deepwiki-form-prefilled');

    await window.getByTestId('discover-mcp').click();
    await expect(window.getByTestId('mcp-approval')).toBeVisible({ timeout: 60_000 });
    await expect(window.getByTestId('discovered-tool-ask_wiki_question')).toBeVisible();
    await shot('03-deepwiki-discovered');

    await window.getByTestId('approve-mcp').click();
    const card = window.locator('[data-testid^="connector-row-"]').filter({ hasText: 'mcp.deepwiki.com' });
    await expect(card).toBeVisible({ timeout: 60_000 });
    await shot('04-deepwiki-connected');

    await window.getByTestId('add-connector').click();
    await expect(window.getByTestId('catalog-connected-deepwiki')).toBeVisible({ timeout: 30_000 });
    await shot('05-deepwiki-tile-connected');

    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(390, 844));
    await window.waitForTimeout(800);
    await window.getByTestId('catalog-tile-github').scrollIntoViewIfNeeded();
    await shot('06-tiles-phone-390');
    await window.getByTestId('choose-local-server').scrollIntoViewIfNeeded();
    await shot('07-something-else-phone-390');
    await window.getByTestId('cancel-connector-form').click();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1280, 900));

    const id = (await card.getAttribute('data-testid'))!.replace('connector-row-', '');
    await window.getByTestId(`remove-connector-${id}`).click();
    await expect(window.locator(`[data-testid="connector-row-${id}"]`)).toHaveCount(0, { timeout: 60_000 });
    await shot('08-deepwiki-removed');
  });
});
