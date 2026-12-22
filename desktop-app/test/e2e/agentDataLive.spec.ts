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

/**
 * Live mode, the P-UA-31 pages: Continue in Build lands a handoff in the Build composer; the
 * Terminal switch's dialog, lines and shell block; Remove the originals' plan dialog (Cancel only).
 * Set E2E_SWITCH=1 to turn the switch on and off for real (it copies ~/.claude and ~/.codex into
 * the test profile's agent data folder).
 */
test.describe('Portable context pages, live mode', () => {
  test.skip(!LIVE, 'set E2E_TARGET=local');
  test.skip(LIVE && !fs.existsSync(LIVE_PROFILE_DIR), `sign in once with \`npm run e2e:profile\` (${LIVE_PROFILE_DIR})`);

  let launched: LaunchedApp | undefined;

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await launched?.app.close();
    launched = undefined;
  });

  test('Continue in Build, the Terminal switch dialog, and the Remove the originals plan', async () => {
    test.setTimeout(10 * 60_000);
    launched = await launchApp({ userDataDir: LIVE_PROFILE_DIR, env: { GENFLOWLY_API_ORIGIN: API } });
    const { window } = launched;
    await expect(window.getByTestId('navbar-menu').getByRole('link', { name: 'Agents', exact: true })).toBeVisible({ timeout: 60_000 });

    await window.goto(`${WEB}/settings/mac-app/conversations`);
    await expect(window.getByTestId('imported-list')).toBeVisible({ timeout: 60_000 });
    await window.getByTestId('imported-list').locator('[data-testid^="imported-open-"]').first().click();
    await expect(window.getByTestId('imported-timeline')).toBeVisible({ timeout: 60_000 });
    const title = (await window.getByTestId('imported-detail').locator('h2, h3').first().innerText().catch(() => '')).slice(0, 80);
    await window.getByTestId('imported-continue').click();
    await expect(window).toHaveURL(/\/build/, { timeout: 60_000 });
    const composer = window.getByRole('textbox').first();
    await expect(composer).toContainText(/Continuing a .* conversation/, { timeout: 60_000 });
    // The composer is a CodeMirror editor, which renders only the lines in view, so the DOM holds a
    // part of the draft. The whole draft is the editor's value prop, found on the React tree.
    const read = (await composer.evaluate((e) => {
      type Fiber = { memoizedProps?: Record<string, unknown>; return: Fiber | null };
      const content = (e.classList.contains('cm-content') ? e : e.querySelector('.cm-content')) as HTMLElement | null;
      // CodeMirror makes its own elements; the nearest React-made ancestor carries the fiber
      let host: HTMLElement | null = content;
      let fiberKey: string | undefined;
      while (host && !fiberKey) {
        fiberKey = Object.keys(host).find((k) => k.startsWith('__reactFiber$'));
        if (!fiberKey) host = host.parentElement;
      }
      let fiber = host && fiberKey ? ((host as unknown as Record<string, Fiber>)[fiberKey] ?? null) : null;
      let value: string | null = null;
      while (fiber) {
        const candidate = fiber.memoizedProps?.value;
        if (typeof candidate === 'string' && candidate.length > 50) { value = candidate; break; }
        fiber = fiber.return;
      }
      return { editors: document.querySelectorAll('.cm-editor').length, rendered: (content?.innerText ?? '').length, value };
    })) as { editors: number; rendered: number; value: string | null };
    console.log(`HANDOFF for "${title}": editors=${read.editors} rendered=${read.rendered} value=${read.value?.length ?? 'n/a'}`);
    const draft = read.value ?? '';
    console.log(`${draft.slice(0, 200)}\n…\n${draft.slice(-200)}`);
    expect(draft).toContain('Pick up from here.');
    expect(draft.length).toBeGreaterThan(500);
    expect(window.url()).not.toContain('handoff=');
    await keepScreenshot(window, '10-build-handoff');

    await window.goto(`${WEB}/settings/mac-app/agent-data`);
    await expect(window.getByTestId('agent-data-terminal')).toBeVisible({ timeout: 60_000 });
    await window.getByTestId('agent-data-terminal-toggle').click();
    await expect(window.getByTestId('agent-data-terminal-dialog')).toBeVisible();
    console.log('SWITCH DIALOG:\n' + (await window.getByTestId('agent-data-terminal-dialog').innerText()));
    await keepScreenshot(window, '11-terminal-dialog');
    if (process.env.E2E_SWITCH === '1') {
      await window.getByTestId('agent-data-terminal-confirm').click();
      await expect(window.getByTestId('agent-data-terminal-shell-add')).toBeVisible({ timeout: 10 * 60_000 });
      console.log('SWITCH ON:\n' + (await window.getByTestId('agent-data-terminal').innerText()));
      await keepScreenshot(window, '12-terminal-on');
      await window.getByTestId('agent-data-terminal-toggle').click();
      await expect(window.getByTestId('agent-data-terminal-shell-add')).toHaveCount(0, { timeout: 60_000 });
    } else {
      await window.getByRole('button', { name: /cancel/i }).click();
    }

    const originals = window.locator('[data-testid^="agent-data-originals-"]:not([data-testid*="dialog"]):not([data-testid*="confirm"]):not([data-testid*="close"])').first();
    await originals.click();
    await expect(window.getByTestId('agent-data-originals-dialog')).toBeVisible();
    await expect(window.getByTestId('agent-data-originals-total')).toBeVisible({ timeout: 5 * 60_000 });
    console.log('ORIGINALS PLAN:\n' + (await window.getByTestId('agent-data-originals-dialog').innerText()).slice(0, 1500));
    await keepScreenshot(window, '13-originals-plan');
    await window.getByRole('button', { name: /cancel/i }).click();
    await expect(window.getByTestId('agent-data-originals-dialog')).toHaveCount(0);
  });
});
