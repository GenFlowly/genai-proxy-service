import { expect, Page, test } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { FakeHome, layClaudeCodeHome } from '../agent-data/fakeHomes';
import { FakeServer } from '../fake-server/fakeServer';
import { NOT_CONFIRMED } from '../../src/main/bridge';
import { closeApp, launchApp, LaunchedApp, LIVE, screenshotOnFailure, windowTitled } from './app';

/** A call of the Settings bridge, made by the page as our web app makes it. */
function bridge(page: Page, call: string, ...args: unknown[]): Promise<unknown> {
  return page.evaluate(([name, values]) => (window as unknown as { unbiaseCode: Record<string, (...a: unknown[]) => Promise<unknown>> })
    .unbiaseCode[name as string](...(values as unknown[])), [call, args] as const);
}

interface Status { running: boolean; progress: { vendor: string; phase: string; done: number; total: number }[]; lastSummaries: { vendor: string; counts: Record<string, number>; errors: unknown[]; cancelled: boolean }[] }

test.describe('the agent data folder, CI mode', () => {
  test.skip(LIVE, 'CI mode only');

  let server: FakeServer;
  let home: FakeHome;
  let launched: LaunchedApp | undefined;

  test.beforeEach(async () => {
    server = await new FakeServer().start();
    home = new FakeHome();
  });

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await closeApp(launched?.app);
    launched = undefined;
    await server.stop();
    home.remove();
  });

  test('imports a fixture home through the bridge in a utility process, lists what came in, and removes it again', async () => {
    const { folderA } = layClaudeCodeHome(home);
    launched = await launchApp({ startUrl: `${server.url}/`, env: { GENFLOWLY_AGENT_SOURCES_HOME: home.root } });
    const page = launched.window;
    // UA-719: the agent data calls are Settings' own; from any other page of our site they are refused.
    await expect(bridge(page, 'agentDataSources')).rejects.toThrow('Refused');
    await expect(bridge(page, 'importedConversations', {})).rejects.toThrow('Refused');
    expect(await bridge(page, 'importStatus')).toMatchObject({ running: false });
    await page.goto(`${server.url}/settings`);

    const sources = (await bridge(page, 'agentDataSources')) as { vendor: string; found: boolean; counts: Record<string, number>; note?: string }[];
    expect(sources.map((s) => [s.vendor, s.found])).toEqual([['claude-code', true], ['codex', false], ['opencode', false], ['cursor', false]]);
    expect(sources[0].counts).toEqual({ conversations: 3, notes: 2, instructions: 1, skills: 1, mcpServers: 2 });
    expect(sources[3].note).toContain('coming soon');

    await bridge(page, 'importAgentData', ['claude-code']);
    await expect.poll(async () => ((await bridge(page, 'importStatus')) as Status).running, { timeout: 30_000 }).toBe(false);
    const status = (await bridge(page, 'importStatus')) as Status;
    expect(status.lastSummaries).toHaveLength(1);
    expect(status.lastSummaries[0]).toMatchObject({ vendor: 'claude-code', counts: { conversations: 3, notes: 2, instructions: 1, skills: 1, mcpServers: 2 }, errors: [], cancelled: false });

    const summary = (await bridge(page, 'agentDataSummary')) as { root: string; workspaces: { id: string; path: string | null; counts: Record<string, number> }[]; totals: Record<string, number> };
    expect(summary.totals.conversations).toBe(3);
    const website = summary.workspaces.find((w) => w.path === fs.realpathSync(folderA))!;
    expect(website.counts).toMatchObject({ conversations: 2, notes: 2 });
    expect(summary.root).toBe(path.join(launched.userDataDir, 'agent-data'));

    const page1 = (await bridge(page, 'importedConversations', { folderId: website.id, query: 'flaky' })) as { items: { id: string; title: string }[]; total: number };
    expect(page1.total).toBe(1);
    expect(page1.items[0].title).toBe('Flaky retrieval test');
    const detail = (await bridge(page, 'importedConversation', page1.items[0].id, { from: 1, to: 50 })) as { turns: { role: string; text: string }[]; events: { event: { type: string } }[] };
    expect(detail.turns[0]).toEqual(expect.objectContaining({ role: 'user', text: 'Fix the flaky test in retrieval' }));
    expect(detail.events.map((e) => e.event.type)).toEqual(['file_read', 'command', 'command', 'file_edit']);

    const proposals = (await bridge(page, 'mcpProposals')) as { name: string; envKeys: string[] }[];
    expect(proposals.map((p) => p.name)).toEqual(['grafana', 'docs']);
    expect(JSON.stringify(proposals)).not.toContain('glsa_FAKE_TOKEN');

    // UA-719: moving the originals to the Trash asks in the Mac app's own window first, naming what goes; Cancel leaves them.
    const plan = (await bridge(page, 'planRemoveOriginals', 'claude-code')) as { id: string; goes: { path: string }[] };
    expect(plan.goes.length).toBeGreaterThan(0);
    const removing = bridge(page, 'removeOriginals', 'claude-code', plan.id);
    const confirm = await windowTitled(launched.app, "Move Claude Code's originals to the Trash?");
    await expect(confirm.getByTestId('confirm-details')).toContainText(plan.goes[0].path);
    if (process.env.E2E_SHOT_DIR) await confirm.screenshot({ path: path.join(process.env.E2E_SHOT_DIR, 'ua719-1-remove-originals-confirm.png') });
    await confirm.getByRole('link', { name: 'Cancel' }).click();
    await expect(removing).rejects.toThrow(NOT_CONFIRMED);
    for (const file of plan.goes) expect(fs.existsSync(file.path)).toBe(true);

    const notes = (await bridge(page, 'folderNotes', website.id)) as { memory: { name: string; path: string }[] };
    expect(notes.memory.map((n) => n.name)).toEqual(['MEMORY', 'dev-ports']);
    const deleting = bridge(page, 'deleteNote', notes.memory[1].path);
    const confirmDelete = await windowTitled(launched.app, `Delete ${path.basename(notes.memory[1].path)}?`);
    if (process.env.E2E_SHOT_DIR) await confirmDelete.screenshot({ path: path.join(process.env.E2E_SHOT_DIR, 'ua719-2-delete-note-confirm.png') });
    await confirmDelete.getByRole('button', { name: 'Delete' }).click();
    expect(await deleting).toBe(true);

    // Nothing the import read was a sign-in, and nothing of it reached the folder.
    const everything = fs.readdirSync(summary.root, { recursive: true }).map(String)
      .filter((p) => fs.statSync(path.join(summary.root, p)).isFile() && !p.endsWith('.sqlite') && !p.endsWith('-wal') && !p.endsWith('-shm'))
      .map((p) => fs.readFileSync(path.join(summary.root, p), 'utf8')).join('\n');
    expect(everything).not.toContain('SECRET-NEVER-READ');

    await bridge(page, 'importAgentData', ['claude-code']);
    await expect.poll(async () => ((await bridge(page, 'importStatus')) as Status).running, { timeout: 30_000 }).toBe(false);
    expect(((await bridge(page, 'importStatus')) as Status).lastSummaries[0].counts.conversations).toBe(0);

    const removing2 = bridge(page, 'removeImported', 'claude-code');
    await (await windowTitled(launched.app, 'Remove what was imported from Claude Code?')).getByRole('button', { name: 'Remove' }).click();
    expect(await removing2).toEqual({ files: 7, conversations: 3 });
    expect(((await bridge(page, 'agentDataSummary')) as { totals: Record<string, number> }).totals.conversations).toBe(0);
    await expect(bridge(page, 'importAgentData', ['vim'])).rejects.toThrow('Not a list of coding tools.');
  });
});
