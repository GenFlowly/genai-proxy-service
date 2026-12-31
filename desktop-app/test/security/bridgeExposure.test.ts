import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  BRIDGE_CHANNELS, BridgeCall, bridgeCallAllowed, BridgeEvent, CALL_ROUTES, NOT_CONFIRMED, onCallRoute, registerSettingsBridge, settingsBridge, SettingsBridgeDeps,
} from '../../src/main/bridge';
import { APP_SCHEME_ORIGIN, resolveConfig } from '../../src/main/config';
import type { HostIdentity } from '../../src/facade/types';
import type { ConfirmRequest } from '../../src/main/jobDialogs';
import { named } from '../../src/main/page';
import { AskedSignOut } from '../../src/main/signOut';
import { ConnectorAddressApprovals } from '../../src/runner/mcp-bridge/addressApproval';
import { definitionHash, LocalServerApprovals } from '../../src/runner/mcp-bridge/localApproval';
import { MemoryVault, mcpSecretNames, mcpSecrets } from '../../src/runner/secrets';
import { Workspaces } from '../../src/runner/workspaces';

/*
 * BridgeExposureTest (UA-719): which pages of our origin may make which bridge calls, and the Mac
 * app's own confirmation before every destructive one. A script on any page of our site can call
 * window.unbiaseCode; these calls must stay out of its reach.
 */

const LIVE = resolveConfig({ target: 'production', isPackaged: true, env: {} });
const BUNDLED = resolveConfig({ target: 'production', isPackaged: true, env: {}, webBuildDir: '/Applications/Unbiase Code.app/Contents/Resources/web' });

/** The calls that must stay behind a route: reading imported data, secrets, deleting files, shell files, account data, starting programs, folders. */
const GUARDED: BridgeCall[] = [
  'setLocalSecret', 'forgetLocalSecret', 'testLocalServer', 'changeFolder', 'forgetFolder', 'chooseFolder',
  'agentDataSources', 'importAgentData', 'agentDataSummary', 'importedConversations', 'importedConversation', 'mcpProposals', 'folderNotes',
  'deleteNote', 'revealAgentData', 'removeImported', 'planRemoveOriginals', 'removeOriginals', 'adoptProposalSecrets', 'setTerminalSwitch',
  'addTerminalSwitchToShell', 'removeTerminalSwitchFromShell', 'continueInBuild', 'offerAttach', 'attachLocalData', 'removeAccountData', 'removeModel', 'forgetLocalServerApproval',
  'localServerApprovals', 'forgetConnectorAddressApproval', 'connectorAddressApprovals', 'agentDenials', 'askAgain',
  'oldConnectorKeys', 'removeOldConnectorKeys',
];
/** Calls every page of our site makes or may make: who the app is, the update toast, the sync status, read-only listings. */
const OPEN: BridgeCall[] = ['identity', 'signIn', 'signOut', 'updateState', 'updateAction', 'syncStatus', 'engineState', 'connectivity', 'codingModels', 'device', 'takeHandoff', 'exportDiagnostics', 'sendCrashReport', 'localSecrets', 'folders'];

const main = { id: 'main window' };
const top = (url: string): BridgeEvent => ({ sender: main, senderFrame: { url, parent: null } });

describe('the bridge route gate (UA-719)', () => {
  it('guards every call that reads imported data, changes a secret, deletes, edits a shell file, removes data, starts a program or picks a folder', () => {
    for (const call of GUARDED) expect(CALL_ROUTES[call]).toBeDefined();
    for (const call of Object.keys(CALL_ROUTES)) expect(BRIDGE_CHANNELS).toHaveProperty(call);
    for (const call of OPEN) expect(CALL_ROUTES[call]).toBeUndefined();
  });

  it.each([['the live site', LIVE.appOrigins, 'https://genflowly.com'], ['the bundled build', BUNDLED.appOrigins, APP_SCHEME_ORIGIN]] as const)(
    'on %s, refuses a guarded call from any page but the one that makes it', (_mode, origins, origin) => {
      for (const call of GUARDED) {
        const home = call === 'chooseFolder' ? '/agents/new' : '/settings/mac-app/agent-data';
        expect(bridgeCallAllowed(top(`${origin}${home}`), call, main, origins)).toBe(true);
        for (const elsewhere of ['/', '/chat', '/chat/c_123', '/build', '/memory', '/support', '/settingsx', '/settings-evil', '/agents-new', '/Settings', '/%73ettings', '//settings', '/x/settings']) {
          expect(bridgeCallAllowed(top(`${origin}${elsewhere}`), call, main, origins)).toBe(false);
        }
      }
      // A step's folder is picked in the agent editor alone; Settings' calls are made in Settings alone.
      expect(bridgeCallAllowed(top(`${origin}/agents/g_1`), 'chooseFolder', main, origins)).toBe(true);
      expect(bridgeCallAllowed(top(`${origin}/settings`), 'chooseFolder', main, origins)).toBe(false);
      expect(bridgeCallAllowed(top(`${origin}/agents/g_1`), 'importedConversation', main, origins)).toBe(false);
      expect(bridgeCallAllowed(top(`${origin}/settings?tab=1#x`), 'removeAccountData', main, origins)).toBe(true);
      // The open calls answer every page of ours.
      for (const call of OPEN) expect(bridgeCallAllowed(top(`${origin}/chat/c_123`), call, main, origins)).toBe(true);
    });

  it('still refuses another origin, a sub-frame, another window and a page with no address, on any route', () => {
    const origins = LIVE.appOrigins;
    for (const call of [...GUARDED, ...OPEN]) {
      expect(bridgeCallAllowed(top('https://evil.example/settings'), call, main, origins)).toBe(false);
      expect(bridgeCallAllowed(top('https://accounts.google.com/settings'), call, main, origins)).toBe(false);
      expect(bridgeCallAllowed({ sender: main, senderFrame: { url: 'https://genflowly.com/settings', parent: {} } }, call, main, origins)).toBe(false);
      expect(bridgeCallAllowed({ sender: { id: 'other' }, senderFrame: { url: 'https://genflowly.com/settings', parent: null } }, call, main, origins)).toBe(false);
      expect(bridgeCallAllowed({ sender: main, senderFrame: null }, call, main, origins)).toBe(false);
    }
    expect(onCallRoute('removeAccountData', 'not a url')).toBe(false);
  });

  it('a refused call never reaches its handler', async () => {
    const listeners = new Map<string, (event: BridgeEvent, ...args: unknown[]) => unknown>();
    const handlers = Object.fromEntries((Object.keys(BRIDGE_CHANNELS) as BridgeCall[]).map((call) => [call, jest.fn(async () => call)])) as unknown as Record<BridgeCall, jest.Mock>;
    registerSettingsBridge({ handle: (channel, listener) => listeners.set(channel, listener) }, handlers, (event, call) => bridgeCallAllowed(event, call, main, LIVE.appOrigins));
    const call = (name: BridgeCall, url: string) => Promise.resolve().then(() => listeners.get(BRIDGE_CHANNELS[name])!(top(url), 'cus_1'));
    await expect(call('importedConversation', 'https://genflowly.com/chat/c_1')).rejects.toThrow('Refused');
    await expect(call('removeOriginals', 'https://genflowly.com/')).rejects.toThrow('Refused');
    await expect(call('addTerminalSwitchToShell', 'https://genflowly.com/build')).rejects.toThrow('Refused');
    expect(handlers.importedConversation).not.toHaveBeenCalled();
    expect(handlers.removeOriginals).not.toHaveBeenCalled();
    expect(handlers.addTerminalSwitchToShell).not.toHaveBeenCalled();
    expect(await call('importedConversation', 'https://genflowly.com/settings/mac-app/conversations/c_1')).toBe('importedConversation');
    expect(await call('identity', 'https://genflowly.com/chat/c_1')).toBe('identity');
  });
});

describe('the Mac app asks before every destructive bridge call (UA-719)', () => {
  const SERVER = { kind: 'local' as const, id: 'lms_1', name: 'GitHub tools', command: 'npx', args: [], secretNames: ['GITHUB_TOKEN'] };
  const PLAN = {
    id: 'plan-1', vendor: 'claude-code' as const, madeAt: new Date().toISOString(), offered: true, bytes: 2_500_000, stays: [],
    goes: Array.from({ length: 20 }, (_, i) => ({ path: `/Users/someone/.claude/projects/p/${i}.jsonl`, bytes: 125_000, kind: 'conversation' as const })),
  };
  const SWITCH = { on: true, copiedAt: null, claudeCopy: '/c', codexCopy: '/x', lines: ['export CLAUDE_CONFIG_DIR="/c"', 'export CODEX_HOME="/x"'], shellFile: '/Users/someone/.zshrc', inShell: false };

  function setup(answer: boolean | Error) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-confirm-'));
    const vault = new MemoryVault();
    const asked: ConfirmRequest[] = [];
    const agentData = {
      removalPlan: jest.fn((id: string) => (id === PLAN.id ? PLAN : null)),
      removeOriginals: jest.fn(async () => ({ trashed: 20, bytes: 2_500_000, failed: [] })),
      proposals: jest.fn(async () => [{ id: 'claude-code:grafana', vendor: 'claude-code', name: 'grafana', sourcePath: '/Users/someone/.claude.json', envKeys: ['GRAFANA_TOKEN', 'GRAFANA_URL'], headerKeys: [] }]),
      adoptProposalSecrets: jest.fn(async () => ({ stored: 2 })),
      terminalSwitch: jest.fn(() => SWITCH),
      addTerminalSwitchToShell: jest.fn(() => ({ ...SWITCH, inShell: true })),
      removeTerminalSwitchFromShell: jest.fn(() => SWITCH),
    };
    const sync = {
      partitions: jest.fn(async () => [{ id: 'cus_1', displayName: 'Neel K', attachedAt: null, current: true, counts: { conversations: 12, projects: 7, messages: 80, agents: 2, localAgents: 1, jobs: 4, instructions: 3, parts: 0, connectors: 5 }, unsynced: 0 }]),
      removeAccountData: jest.fn(async (): Promise<{ later: boolean } | undefined> => undefined),
    };
    const deps = {
      localServers: async () => [SERVER],
      secrets: mcpSecretNames(vault),
      workspaces: new Workspaces(path.join(dir, 'workspaces.json')),
      agentData,
      sync,
      keysLeaving: jest.fn(async () => ['GITHUB', 'LINEAR', 'OpenAI'].map((name) => ({ id: name, name, inCloud: name !== 'GITHUB' }))),
      confirm: jest.fn(async (request: ConfirmRequest) => {
        asked.push(request);
        if (answer instanceof Error) throw answer;
        return answer;
      }),
      log: jest.fn(),
    } as unknown as SettingsBridgeDeps;
    return { bridge: settingsBridge(deps), agentData, sync, vault, asked, deps, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
  }

  const destructive = async (bridge: ReturnType<typeof settingsBridge>) => [
    () => bridge.removeOriginals('claude-code', 'plan-1'),
    () => bridge.forgetLocalSecret('lms_1', 'GITHUB_TOKEN'),
    () => bridge.addTerminalSwitchToShell(),
    () => bridge.removeTerminalSwitchFromShell(),
    () => bridge.adoptProposalSecrets('claude-code:grafana', 'lms_1'),
    () => bridge.removeAccountData('cus_1'),
  ];

  it('says what will happen: the files, the secret, the shell file and its lines, the variables, the account', async () => {
    const t = setup(true);
    try {
      await mcpSecrets(t.vault).set('lms_1', 'GITHUB_TOKEN', 'ghp_kept');
      for (const run of await destructive(t.bridge)) await run();
      expect(t.asked.map((r) => r.action)).toEqual(['Move to Trash', 'Remove', 'Add', 'Remove', 'Keep them', 'Remove']);
      expect(t.asked[0]).toMatchObject({ title: "Move Claude Code's originals to the Trash?", details: PLAN.goes.map((g) => g.path) });
      expect(t.asked[0].message).toContain('20 files (2.5 MB)');
      expect(t.asked[1].message).toContain(`${named('GITHUB_TOKEN')}, a secret of the local MCP server ${named('GitHub tools')}`);
      expect(t.asked[2]).toMatchObject({ title: 'Add the Terminal switch to .zshrc?', details: SWITCH.lines });
      expect(t.asked[2].message).toContain('/Users/someone/.zshrc');
      expect(t.asked[4]).toMatchObject({ details: ['GRAFANA_TOKEN', 'GRAFANA_URL'] });
      expect(t.asked[4].message).toContain('/Users/someone/.claude.json');
      expect(t.asked[4].message).toContain('GitHub tools');
      expect(t.asked[5].title).toBe(`Remove ${named('Neel K')}'s data from this Mac?`);
      expect(t.asked[5].message).toContain('12 conversations, 7 projects, 2 agents, 4 coding jobs, 3 instructions and 5 connectors');
      expect(t.asked[5].message).toContain("are deleted, and the 3 keys this Mac keeps for the account too. 1 of them is only on this Mac, so you have to type it again. What is in Unbiase AI's cloud stays.");
      expect(t.asked[5].message).toContain('You are signed out.');
      expect(t.asked[5].details).toEqual(['GITHUB']);
      expect(t.agentData.removeOriginals).toHaveBeenCalledWith('claude-code', 'plan-1');
      expect(await mcpSecrets(t.vault).get('lms_1', 'GITHUB_TOKEN')).toBeNull();
      expect(t.sync.removeAccountData).toHaveBeenCalledWith('cus_1');
    } finally {
      t.cleanup();
    }
  });

  it("says that the engine's part goes later while the engine can't start, and tells the page (UA-833)", async () => {
    const t = setup(true);
    try {
      let kind = 'ready';
      Object.assign(t.deps, { engine: { state: () => ({ kind }) } });
      const bridge = settingsBridge(t.deps);
      const LATER = "The engine can't start right now, so what it keeps is deleted as soon as it starts again.";
      await bridge.removeAccountData('cus_1');
      expect(t.asked[0].message).not.toContain(LATER);
      kind = 'failed';
      t.sync.removeAccountData.mockResolvedValue({ later: true });
      expect(await bridge.removeAccountData('cus_1')).toEqual({ later: true });
      expect(t.asked[1].message).toContain(`stays. ${LATER} You are signed out.`);
    } finally {
      t.cleanup();
    }
  });

  it('removing an account counts its keys again after the yes, with no "Sync this Mac" in between, and asks about one that came since', async () => {
    const t = setup(true);
    try {
      const order: string[] = [];
      const leaving = [{ id: 'a', name: 'GITHUB', inCloud: false }];
      Object.assign(t.deps, {
        keysLeaving: jest.fn(async () => [...leaving]),
        confirm: jest.fn(async (request: ConfirmRequest) => { t.asked.push(request); if (t.asked.length === 1) leaving.push({ id: 'b', name: 'LINEAR', inCloud: false }); return true; }),
        apart: async (step: () => Promise<unknown>) => { order.push('apart'); await step(); order.push('over'); },
      });
      t.sync.removeAccountData.mockImplementation(async () => { order.push('removed'); return undefined; });
      await t.bridge.removeAccountData('cus_1');
      expect([t.asked.map((request) => request.details), order]).toEqual([[['GITHUB'], ['GITHUB', 'LINEAR']], ['apart', 'removed', 'over']]);
    } finally {
      t.cleanup();
    }
  });

  it('a yes is asked for again while either changed under the question: data that exists only here now, or a key; the box for the only copy is not taken as read (UA-829, UA-663)', async () => {
    const t = setup(true);
    try {
      let [unsynced, onlyHere] = [0, false];
      const [account] = await t.sync.partitions();
      t.sync.partitions.mockImplementation(async () => [{ ...account, unsynced }]);
      Object.assign(t.deps, {
        keysLeaving: async () => [{ id: 'a', name: 'GITHUB', inCloud: !onlyHere }],
        confirm: async (request: ConfirmRequest) => {
          t.asked.push(request);
          if (t.asked.length === 1) unsynced = 2;
          if (t.asked.length === 2) onlyHere = true;
          return true;
        },
      });
      await t.bridge.removeAccountData('cus_1');
      expect(t.asked.map(({ loss, details }) => [loss?.warning.slice(0, 18), details])).toEqual([[undefined, undefined], ['At least 2 changes', undefined], ['At least 2 changes', ['GITHUB']]]);
      expect(t.sync.removeAccountData).toHaveBeenCalledTimes(1);
    } finally {
      t.cleanup();
    }
  });

  it.each([['the person says no', false], ['the window fails', new Error('window gone')]] as const)('when %s, nothing happens and the page hears it was cancelled', async (_case, answer) => {
    const t = setup(answer);
    try {
      await mcpSecrets(t.vault).set('lms_1', 'GITHUB_TOKEN', 'ghp_kept');
      for (const run of await destructive(t.bridge)) await expect(run()).rejects.toThrow(NOT_CONFIRMED);
      expect(t.asked).toHaveLength(6);
      expect(t.agentData.removeOriginals).not.toHaveBeenCalled();
      expect(t.agentData.addTerminalSwitchToShell).not.toHaveBeenCalled();
      expect(t.agentData.removeTerminalSwitchFromShell).not.toHaveBeenCalled();
      expect(t.agentData.adoptProposalSecrets).not.toHaveBeenCalled();
      expect(t.sync.removeAccountData).not.toHaveBeenCalled();
      expect(await mcpSecrets(t.vault).get('lms_1', 'GITHUB_TOKEN')).toBe('ghp_kept');
    } finally {
      t.cleanup();
    }
  });

  it("a plan, proposal or account that isn't there is refused by the call itself, with nothing asked", async () => {
    const t = setup(true);
    try {
      await t.bridge.removeOriginals('claude-code', 'plan-gone');
      expect(t.agentData.removeOriginals).toHaveBeenCalledWith('claude-code', 'plan-gone');
      await t.bridge.removeOriginals('codex', 'plan-1');
      await t.bridge.adoptProposalSecrets('codex:none', 'lms_1');
      await t.bridge.removeAccountData('cus_other');
      expect(t.asked).toEqual([]);
    } finally {
      t.cleanup();
    }
  });
});

describe('more destructive calls ask on this Mac first (UA-719)', () => {
  function setup(answer: boolean, identity: { mode: string; user?: { id: string; name: string } } = { mode: 'signedIn', user: { id: 'cus_1', name: 'Neel K' } }, keys = 3) {
    const asked: ConfirmRequest[] = [];
    const confirm = jest.fn(async (request: ConfirmRequest) => { asked.push(request); return answer; });
    const signedOut = jest.fn(async () => ({ keysRemoved: keys }));
    const signOut = new AskedSignOut({
      identity: () => identity as HostIdentity, apart: (step) => step(), waits: () => undefined, keysLeaving: async () => ['GITHUB', 'OpenAI', 'LINEAR'].slice(0, keys).map((name) => ({ id: name, name, inCloud: name === 'LINEAR' })), confirm, signOut: signedOut, log: jest.fn(),
    });
    const deps = {
      agentData: { deleteNote: jest.fn(() => true), removeImported: jest.fn(() => ({ files: 7, conversations: 3 })) },
      models: { remove: jest.fn(async () => undefined) },
      identity: { current: () => identity, signIn: jest.fn(), signOut },
      confirm,
      log: jest.fn(),
    } as unknown as SettingsBridgeDeps;
    return { bridge: settingsBridge(deps), deps: deps as unknown as { agentData: Record<string, jest.Mock>; models: Record<string, jest.Mock> }, signedOut, asked };
  }

  it("a sign-out that would delete the account's keys from this Mac says so and waits for yes; No keeps them and the session", async () => {
    const yes = setup(true);
    await yes.bridge.signOut();
    expect(yes.asked).toEqual([expect.objectContaining({ title: `Sign out of ${named('Neel K')}?`, action: 'Sign Out' })]);
    expect(yes.asked[0].message).toBe("The account's data stays on this Mac, but the 3 keys this Mac keeps for the account are deleted from it. 2 of them are only on this Mac, so you have to type them again.");
    expect(yes.asked[0].details).toEqual(['GITHUB', 'OpenAI']);
    expect(yes.signedOut).toHaveBeenCalledTimes(1);
    const no = setup(false);
    await expect(no.bridge.signOut()).rejects.toThrow(NOT_CONFIRMED);
    expect(no.signedOut).not.toHaveBeenCalled();
    // Nothing to delete, or no account (This Mac): no question.
    const none = setup(false, undefined, 0);
    await none.bridge.signOut();
    expect(none.asked).toEqual([]);
    const local = setup(false, { mode: 'local', user: { id: 'local', name: 'This Mac' } });
    await local.bridge.signOut();
    expect(local.asked).toEqual([]);
  });

  it('deleting a note, removing what was imported and removing a model ask first, naming what goes; No changes nothing', async () => {
    const yes = setup(true);
    await yes.bridge.deleteNote('/Users/someone/agent-data/workspaces/w/memory/dev-ports.md');
    await yes.bridge.removeImported('claude-code');
    await yes.bridge.removeModel('bge-small-en-v1.5');
    expect(yes.asked.map((request) => request.title)).toEqual([`Delete ${named('dev-ports.md')}?`, 'Remove what was imported from Claude Code?', `Remove the model ${named('bge-small-en-v1.5')}?`]);
    expect(yes.asked[0].details).toEqual(['/Users/someone/agent-data/workspaces/w/memory/dev-ports.md']);
    const no = setup(false);
    await expect(no.bridge.deleteNote('/x/note.md')).rejects.toThrow(NOT_CONFIRMED);
    await expect(no.bridge.removeImported('codex')).rejects.toThrow(NOT_CONFIRMED);
    await expect(no.bridge.removeModel('bge-small-en-v1.5')).rejects.toThrow(NOT_CONFIRMED);
    expect(no.deps.agentData.deleteNote).not.toHaveBeenCalled();
    expect(no.deps.agentData.removeImported).not.toHaveBeenCalled();
    expect(no.deps.models.remove).not.toHaveBeenCalled();
  });
});

describe("Settings lists and takes back the local servers allowed always on this Mac (UA-681)", () => {
  it('lists them, forgetting first any the account no longer has, and removes one by its id', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'approvals-bridge-'));
    try {
      const approvals = new LocalServerApprovals(path.join(dir, 'a.json'), () => new Date('2026-12-24T10:00:00Z'));
      const kept = { kind: 'local' as const, id: 'lms_1', name: 'Jira', command: 'npx', args: ['-y', 'jira-mcp'], secretNames: [] };
      approvals.approve('lms_1', definitionHash(kept), kept);
      approvals.approve('lms_gone', definitionHash(kept), kept);
      const log = jest.fn();
      const bridge = settingsBridge({ localServers: async () => [kept], approvals, log } as unknown as SettingsBridgeDeps);
      expect(await bridge.localServerApprovals()).toEqual([{ serverId: 'lms_1', name: 'Jira', command: 'npx', args: ['-y', 'jira-mcp'], approvedAt: '2026-12-24T10:00:00.000Z' }]);
      expect(approvals.has('lms_gone')).toBe(false);
      expect(await bridge.forgetLocalServerApproval('lms_1')).toBe(true);
      expect(approvals.has('lms_1')).toBe(false);
      expect(await bridge.forgetLocalServerApproval('lms_1')).toBe(false);
      await expect(bridge.forgetLocalServerApproval('')).rejects.toThrow('Not a local server.');
      expect(log).toHaveBeenCalledWith('local server approval removed', { server: 'lms_1', forgotten: true });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Settings lists and takes back the private addresses connectors may reach from this Mac (UA-801)', () => {
  it("lists the app's own partition, removes one by its connector, and an account's go with its data", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'addresses-bridge-'));
    try {
      const approvals = new ConnectorAddressApprovals(path.join(dir, 'a.json'), () => new Date('2026-12-26T10:00:00Z'));
      approvals.approve('local', 'nas', { origin: 'https://nas.local:8443', credentialRef: '' }, false);
      approvals.approve('cus_1', 'nas', { origin: 'https://10.0.0.5', credentialRef: 'K' }, false);
      const log = jest.fn();
      const prune = jest.fn();
      const bridge = settingsBridge({
        log, confirm: async () => true, sync: { partitions: async () => [], removeAccountData: async () => undefined },
        localServers: async () => [{ id: 'lms_1' }], approvals: { list: () => [], forget: () => true, prune },
        addresses: { list: () => approvals.list('local'), forget: (id: string) => approvals.forget('local', id), forgetPartition: (partition: string) => approvals.forgetPartition(partition) },
      } as unknown as SettingsBridgeDeps);
      expect(await bridge.connectorAddressApprovals()).toEqual([{ connectorId: 'nas', address: 'https://nas.local:8443', approvedAt: '2026-12-26T10:00:00.000Z' }]);
      expect(await bridge.forgetConnectorAddressApproval('nas')).toBe(true);
      expect(await bridge.forgetConnectorAddressApproval('nas')).toBe(false);
      await expect(bridge.forgetConnectorAddressApproval({ id: 'nas' })).rejects.toThrow('Not a connector');
      expect(log).toHaveBeenCalledWith('connector address approval removed', { connector: 'nas', forgotten: true });
      expect(approvals.list('cus_1')).toHaveLength(1);
      await bridge.removeAccountData('cus_1');
      expect(approvals.list('cus_1')).toEqual([]);
      // Its local servers' too: what is left is what the app still has.
      expect(prune.mock.calls).toEqual([[new Set(['lms_1'])]]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Settings says what no agent may use since a Deny, and takes it back (UA-803)', () => {
  it('lists each with when it ends, and asks again only about one it names', async () => {
    const until = new Date('2026-12-27T10:42:00Z');
    const askAgain = jest.fn((kind: string, id: string) => kind === 'mcp' && id === 'nas');
    const log = jest.fn();
    const bridge = settingsBridge({
      log, denials: { list: () => [{ kind: 'local', id: 'lms_1', until }, { kind: 'mcp', id: 'nas', until }], askAgain },
    } as unknown as SettingsBridgeDeps);
    expect(await bridge.agentDenials()).toEqual([{ kind: 'local', id: 'lms_1', until: '2026-12-27T10:42:00.000Z' }, { kind: 'mcp', id: 'nas', until: '2026-12-27T10:42:00.000Z' }]);
    // An API connector's key can be denied too (UA-663).
    expect([await bridge.askAgain('mcp', 'nas'), await bridge.askAgain('local', 'nas'), await bridge.askAgain('openapi', 'pets')]).toEqual([true, false, false]);
    expect(log).toHaveBeenCalledWith('denial taken back', { kind: 'mcp', connector: 'nas', dropped: true });
    await expect(bridge.askAgain('vendor', 'nas')).rejects.toThrow('Not a kind of connector');
    await expect(bridge.askAgain('mcp', { id: 'nas' })).rejects.toThrow('Not a connector');
    expect(askAgain).toHaveBeenCalledTimes(3);
    expect(await settingsBridge({ log } as unknown as SettingsBridgeDeps).agentDenials()).toEqual([]);
  });
});

describe('the connector keys on this Mac that no connector uses (UA-663)', () => {
  function setup(answer: boolean, unclear: string[] = []) {
    const kept = ['LINEAR', 'STRIPE', 'since\u202Ethen'];
    const asked: ConfirmRequest[] = [];
    const log = jest.fn();
    const remove = jest.fn(async (name: string) => kept.includes(name) && kept.splice(kept.indexOf(name), 1).length > 0);
    const bridge = settingsBridge({ log, oldKeys: { list: async () => [...kept], unclear: (name: string) => unclear.includes(name), remove }, confirm: async (request: ConfirmRequest) => { asked.push(request); return answer; } } as unknown as SettingsBridgeDeps);
    return { bridge, kept, asked, log, remove };
  }

  it('lists their names, and removes the ones the page showed, once the person said yes to each by name', async () => {
    const t = setup(true);
    expect(await t.bridge.oldConnectorKeys()).toEqual(['LINEAR', 'STRIPE', 'since\u202Ethen']);
    expect(await t.bridge.removeOldConnectorKeys(['LINEAR', 'STRIPE', 'LINEAR', 'NEVER_HERE'])).toBe(2);
    expect(t.asked).toEqual([expect.objectContaining({ title: 'Remove the old connector keys from this Mac?', details: ['LINEAR', 'STRIPE'], action: 'Remove' })]);
    expect(t.asked[0].message).toBe("No connector on this Mac uses them. They are deleted from this Mac's Keychain and can't be brought back.");
    // One that came up since the page was drawn stays.
    expect(await t.bridge.oldConnectorKeys()).toEqual(['since\u202Ethen']);
    expect(JSON.stringify(t.log.mock.calls)).not.toMatch(/LINEAR|STRIPE/);
  });

  it("where the list of them was damaged, it doesn't claim that no connector uses one", async () => {
    const t = setup(true, ['LINEAR']);
    await t.bridge.removeOldConnectorKeys(['LINEAR']);
    await t.bridge.removeOldConnectorKeys(['STRIPE']);
    expect(t.asked.map(({ title, message }) => [title, message])).toEqual([
      ['Remove the old connector key from this Mac?', "This Mac can't tell whether a connector uses it. It is deleted from this Mac's Keychain and can't be brought back."],
      ['Remove the old connector key from this Mac?', "No connector on this Mac uses it. It is deleted from this Mac's Keychain and can't be brought back."],
    ]);
  });

  it('removes nothing without a yes, for a name that is none of them, or for anything but a list of names', async () => {
    const t = setup(false);
    await expect(t.bridge.removeOldConnectorKeys(['LINEAR'])).rejects.toThrow(NOT_CONFIRMED);
    expect(await t.bridge.removeOldConnectorKeys(['WEB_SEARCH'])).toBe(0);
    for (const given of [undefined, [], 'LINEAR', [7], ['LINEAR', null]]) await expect(t.bridge.removeOldConnectorKeys(given)).rejects.toThrow('Not a list of keys.');
    expect([t.asked.length, t.remove.mock.calls, t.kept.length]).toEqual([1, [], 3]);
    expect(await settingsBridge({} as unknown as SettingsBridgeDeps).oldConnectorKeys()).toEqual([]);
  });
});
