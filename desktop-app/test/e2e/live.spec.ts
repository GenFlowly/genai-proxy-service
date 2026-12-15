import type { Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
import fs from 'fs';
import { APP_ORIGINS } from '../../src/main/config';
import { launchApp, LaunchedApp, LIVE, LIVE_PROFILE_DIR, runnerState, screenshotOnFailure, windowTitled } from './app';

const WEB = APP_ORIGINS.local[0];

/**
 * Live mode: the app shows the local web app (APP_ORIGINS.local) against the local stack, with the profile signed in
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
    await window.goto(`${WEB}/chat`);
    await expect(window.getByRole('button', { name: 'Generate' })).toBeVisible({ timeout: 30_000 });
    await expect(window.getByRole('textbox')).toBeVisible();
    await window.goto(`${WEB}/agents`);
    await expect(window.getByTestId('agents-grid')).toBeVisible({ timeout: 30_000 });
    await expect(window.getByTestId('agent-tile-step').first()).toBeVisible();
  });

  test('the Coding agent step: add it, set it up and save; it reloads with the same settings', async () => {
    test.setTimeout(120_000);
    launched = await launchApp({ userDataDir: LIVE_PROFILE_DIR });
    const { window } = launched;
    await expectSignedIn(window);
    // Calls our API from the page, with its own sign-in.
    const api = (method: string, path: string, body?: object) =>
      window.evaluate(async ({ method, path, body }) => {
        let token = '';
        for (const [key, value] of Object.entries(localStorage)) {
          if (key.includes('auth0spajs') && !key.includes('@@user@@')) token = JSON.parse(value).body?.access_token ?? token;
        }
        const reply = await fetch(`http://localhost:8083/api/v1${path}`, {
          method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
        });
        const text = await reply.text();
        return { status: reply.status, body: text ? JSON.parse(text) : null };
      }, { method, path, body });
    const spec = `specVersion: 1
name: "Coding agent step (e2e)"
category: conversation
steps:
  - { id: plan, type: QUERY_ANALYZER, name: Plan the fix, config: { output_key: plan, input_template: "{original_query}" } }
  - { id: answer, type: RESPONSE_GENERATOR, name: Answer, config: { output_key: generated_response, input_template: "{plan}" } }
routes:
  - { from: START, to: plan }
  - { from: plan, to: answer }
  - { from: answer, to: END }
`;
    // The page keeps its token a moment after it shows signed in.
    await expect.poll(async () => (await api('GET', '/agents')).status, { timeout: 15_000 }).toBe(200);
    const imported = await api('POST', '/agents/import', { spec });
    expect(imported, JSON.stringify(imported)).toMatchObject({ status: 200 });
    const agentId: string = imported.body.agent.graphId;
    try {
      const nodes = async () => (await api('GET', `/agents/${agentId}`)).body.nodes as { nodeId: string; nodeType: string; name: string; config: string }[];
      const planId = (await nodes()).find((n) => n.name === 'Plan the fix')!.nodeId;
      const steps = 'agent-editor-steps';
      await window.goto(`${WEB}/agents/${agentId}`);
      await window.getByTestId(`${steps}-add-${planId}`).click();
      await window.getByTestId(`${steps}-add-${planId}-CODING_AGENT`).click();
      const field = (key: string) => window.getByTestId(`${steps}-settings-field-${key}`);
      await field('agent').selectOption('codex');
      await field('model').fill('gpt-5.4-codex');
      await field('workspace').fill('e2e-demo');
      await field('max_level').selectOption('read');
      await field('time_limit_minutes').fill('15');
      const added = window.locator(`[data-testid^="${steps}-reply-name-"]`).first();
      await added.fill('Code report');
      await added.press('Enter');
      await expect(window.locator(`[data-testid^="${steps}-summary-"]`).filter({ hasText: 'Codex (gpt-5.4-codex) in e2e-demo' })).toBeVisible();
      // A draft saves itself; Save shows only for an agent without drafts.
      const save = window.getByTestId('agent-editor-save');
      if ((await save.isVisible()) && (await save.isEnabled())) await save.click();
      const version = async () => (await api('GET', `/agents/${agentId}`)).body.version as number;
      const before = await version();
      await window.getByTestId('agent-editor-commit').click();
      await window.getByTestId('agent-editor-commit-confirm').click();
      await expect.poll(version, { timeout: 20_000 }).toBeGreaterThan(before);
      await expect(window.getByTestId('agent-editor-commit-panel')).toHaveCount(0);
      const coding = (await nodes()).find((n) => n.nodeType === 'CODING_AGENT')!;
      expect(JSON.parse(coding.config)).toMatchObject({
        agent: 'codex', model: 'gpt-5.4-codex', workspace: 'e2e-demo', max_level: 'read', time_limit_minutes: 15, output_key: 'code_report',
      });
      // The editor drops its "Leave site?" guard a moment after a commit returns.
      await window.waitForTimeout(5000);
      await window.reload();
      await window.getByTestId(`${steps}-toggle-${coding.nodeId}`).click();
      await expect(field('agent')).toHaveValue('codex');
      await expect(field('model')).toHaveValue('gpt-5.4-codex');
      await expect(field('workspace')).toHaveValue('e2e-demo');
      await expect(field('max_level')).toHaveValue('read');
      await expect(field('time_limit_minutes')).toHaveValue('15');
      await expect(window.getByTestId(`${steps}-reply-name-${coding.nodeId}`)).toHaveValue('Code report');
    } finally {
      await api('DELETE', `/agents/${agentId}`);
    }
  });

  test('a server added in Settings → Connectors is in the Preferences window, waiting for its secret', async () => {
    test.setTimeout(90_000);
    // The runner signs in from the window's calls to our API, which this web app makes to :8083 directly.
    launched = await launchApp({ userDataDir: LIVE_PROFILE_DIR, env: { GENFLOWLY_API_ORIGIN: 'http://localhost:8083' } });
    const { app, window } = launched;
    await expectSignedIn(window);
    await expect.poll(async () => (await runnerState(app)).kind, { timeout: 30_000 }).toBe('connected');
    const name = `E2E local ${Date.now()}`;
    await window.goto(`${WEB}/settings/connectors`);
    await window.getByTestId('add-connector').click();
    await window.getByTestId('choose-local-server').click();
    const form = window.getByTestId('local-connector-form');
    await expect(form.locator('input[type="password"]')).toHaveCount(0);
    // The web's text fields are named by their placeholders.
    await form.getByPlaceholder('e.g. Playwright').fill(name);
    await form.getByPlaceholder('npx').fill('node');
    await form.getByTestId('local-args').fill('server.js');
    await form.getByTestId('local-secret-names').fill('E2E_TOKEN');
    await form.getByTestId('save-local-server').click();
    const row = window.locator('[data-testid^="connector-row-"]', { hasText: name });
    await expect(row).toContainText('Not started on a Mac yet', { timeout: 15_000 });
    const serverId = (await row.getAttribute('data-testid'))!.replace('connector-row-', '');
    window.on('dialog', (dialog) => void dialog.accept());
    try {
      await app.evaluate(() => (globalThis as unknown as { __unbiaseRunner: { openPreferences(): void } }).__unbiaseRunner.openPreferences());
      const preferences = await windowTitled(app, 'Preferences');
      const listed = preferences.getByTestId('local-servers').locator(`tr[data-server="${serverId}"]`);
      await expect(listed).toContainText(name, { timeout: 15_000 });
      await expect(listed.locator('[data-secret="E2E_TOKEN"]')).toContainText('E2E_TOKEN: not set');
    } finally {
      await window.bringToFront();
      await window.getByTestId(`disconnect-connector-${serverId}`).click();
      await expect(row).toHaveCount(0, { timeout: 15_000 });
    }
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
