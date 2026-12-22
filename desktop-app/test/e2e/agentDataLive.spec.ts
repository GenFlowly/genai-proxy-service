import { expect, Page, test } from '@playwright/test';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { APP_ORIGINS } from '../../src/main/config';
import { launchApp, LaunchedApp, LIVE, LIVE_PROFILE_DIR, screenshotOnFailure } from './app';

const WEB = APP_ORIGINS.local[0];
const API = new URL(process.env.E2E_API_ORIGIN ?? 'http://localhost:8083').origin;

/** Screenshots for the issues, when E2E_SHOT_DIR names a folder. */
async function keepScreenshot(page: Page, name: string): Promise<void> {
  if (process.env.E2E_SHOT_DIR) await page.screenshot({ path: path.join(process.env.E2E_SHOT_DIR, `${name}.png`), fullPage: true });
}

/** The resident memory of the app's import workers, in MB, from ps. */
function workerRssMb(): number {
  const lines = execFileSync('ps', ['-A', '-o', 'rss=,command=']).toString().split('\n')
    .filter((l) => /Unbiase Code import|--type=utility.*node-service|utility-sub-type=node/.test(l) && /gps-agent-data|Unbiase/.test(l));
  return Math.round(lines.reduce((sum, l) => sum + Number(l.trim().split(/\s+/)[0]), 0) / 1024);
}

/**
 * Live mode, on this Mac's real Claude Code, Codex and OpenCode data (the sources home is the real
 * home unless E2E_AGENT_SOURCES_HOME points elsewhere): Settings › Mac app › Agent data imports
 * everything, Imported conversations shows it, and Remove imported takes it out again. Numbers
 * (time, worker memory, counts) are printed for the issue.
 */
test.describe('Agent data pages, live mode', () => {
  test.skip(!LIVE, 'set E2E_TARGET=local');
  test.skip(LIVE && !fs.existsSync(LIVE_PROFILE_DIR), `sign in once with \`npm run e2e:profile\` (${LIVE_PROFILE_DIR})`);

  let launched: LaunchedApp | undefined;

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await launched?.app.close();
    launched = undefined;
  });

  test('imports this Mac\'s coding tools, browses the conversations, and removes an import', async () => {
    test.setTimeout(20 * 60_000);
    const env: Record<string, string> = { GENFLOWLY_API_ORIGIN: API };
    if (process.env.E2E_AGENT_SOURCES_HOME) env.GENFLOWLY_AGENT_SOURCES_HOME = process.env.E2E_AGENT_SOURCES_HOME;
    launched = await launchApp({ userDataDir: LIVE_PROFILE_DIR, env });
    const { window } = launched;
    await expect(window.getByTestId('navbar-menu').getByRole('link', { name: 'Agents', exact: true })).toBeVisible({ timeout: 60_000 });

    await window.goto(`${WEB}/settings/mac-app/agent-data`);
    await expect(window.getByTestId('agent-data-sources')).toBeVisible({ timeout: 60_000 });
    for (const vendor of ['claude-code', 'codex', 'opencode', 'cursor']) await expect(window.getByTestId(`agent-data-source-${vendor}`)).toBeVisible();
    await keepScreenshot(window, '01-agent-data-before');
    const before = await window.getByTestId('agent-data-sources').innerText();
    console.log('SOURCES BEFORE:\n' + before);

    const started = Date.now();
    let peakMb = 0;
    await window.getByTestId('agent-data-import-all').click();
    await expect(window.getByTestId('agent-data-importing')).toBeVisible({ timeout: 30_000 });
    await keepScreenshot(window, '02-agent-data-importing');
    await expect.poll(async () => {
      peakMb = Math.max(peakMb, workerRssMb());
      return window.getByTestId('agent-data-importing').count();
    }, { timeout: 15 * 60_000, intervals: [1_000] }).toBe(0);
    const seconds = Math.round((Date.now() - started) / 1000);
    await expect(window.getByTestId('agent-data-last-import')).toBeVisible({ timeout: 30_000 });
    await keepScreenshot(window, '03-agent-data-after');
    console.log(`IMPORT TOOK ${seconds} s, PEAK WORKER RSS ${peakMb} MB`);
    console.log('LAST IMPORT:\n' + (await window.getByTestId('agent-data-last-import').innerText()));
    console.log('SOURCES AFTER:\n' + (await window.getByTestId('agent-data-sources').innerText()));
    console.log('MCP:\n' + (await window.getByTestId('agent-data-mcp').innerText()));

    await window.goto(`${WEB}/settings/mac-app/conversations`);
    await expect(window.getByTestId('imported-list')).toBeVisible({ timeout: 60_000 });
    await keepScreenshot(window, '04-conversations');
    const folders = await window.getByTestId('imported-folders').innerText();
    console.log('FOLDERS:\n' + folders.split('\n').slice(0, 40).join('\n'));
    const search = window.getByTestId('imported-search');
    const field = (await search.evaluate((e) => e.tagName)) === 'INPUT' ? search : search.locator('input').first();
    await field.fill(process.env.E2E_SEARCH ?? 'memory');
    await expect(window.getByTestId('imported-list').locator('[data-testid^="imported-conversation-"]').first()).toBeVisible({ timeout: 60_000 });
    await keepScreenshot(window, '05-conversations-search');
    await window.getByTestId('imported-list').locator('[data-testid^="imported-open-"]').first().click();
    await expect(window.getByTestId('imported-timeline')).toBeVisible({ timeout: 60_000 });
    await keepScreenshot(window, '06-conversation-detail');
    console.log('DETAIL (first 1500 chars):\n' + (await window.getByTestId('imported-detail').innerText()).slice(0, 1500));
    await window.getByTestId('imported-back').click();
    await expect(window.getByTestId('imported-list')).toBeVisible();

    if (process.env.E2E_REMOVE_IMPORTED) {
      await window.goto(`${WEB}/settings/mac-app/agent-data`);
      await expect(window.getByTestId('agent-data-sources')).toBeVisible({ timeout: 60_000 });
      await window.getByTestId(`agent-data-remove-${process.env.E2E_REMOVE_IMPORTED}`).click();
      await expect(window.getByTestId('agent-data-remove-dialog')).toBeVisible();
      await keepScreenshot(window, '07-remove-dialog');
      await window.getByTestId('agent-data-remove-confirm').click();
      await expect(window.getByTestId(`agent-data-remove-${process.env.E2E_REMOVE_IMPORTED}`)).toHaveCount(0, { timeout: 60_000 });
      await keepScreenshot(window, '08-after-remove');
      console.log('AFTER REMOVE:\n' + (await window.getByTestId('agent-data-sources').innerText()));
    }
  });
});
