import { AgentDataService } from '../agent-data/service';
import { settingsBridge, SettingsBridgeDeps } from './bridge';

/** The bridge over a service double: what reaches the service, and what is refused before it. */
function setup() {
  const agentData = {
    sources: jest.fn(async () => []),
    startImport: jest.fn(() => ['claude-code']),
    cancelImport: jest.fn(async () => undefined),
    status: jest.fn(() => ({ running: false, vendors: [], progress: [], lastSummaries: [] })),
    summary: jest.fn(() => ({ root: '/r', workspaces: [], totals: {} })),
    conversations: jest.fn(() => ({ items: [], total: 0 })),
    conversation: jest.fn(() => null),
    proposals: jest.fn(async () => []),
    folderNotes: jest.fn(() => ({ memory: [], instructions: [], learned: [] })),
    deleteNote: jest.fn(() => true),
    reveal: jest.fn(),
    removeImported: jest.fn(() => ({ files: 1, conversations: 1 })),
    planRemoveOriginals: jest.fn(() => ({ id: 'plan-1', offered: true, goes: [], stays: [] })),
    removalPlan: jest.fn(() => null),
    removeOriginals: jest.fn(async () => ({ trashed: 0, bytes: 0, failed: [] })),
    adoptProposalSecrets: jest.fn(async () => ({ stored: 2 })),
    terminalSwitch: jest.fn(() => ({ on: false, shellFile: '/Users/someone/.zshrc', lines: [] })),
    setTerminalSwitch: jest.fn(async (on: boolean) => ({ on })),
    addTerminalSwitchToShell: jest.fn(() => ({ inShell: true })),
    removeTerminalSwitchFromShell: jest.fn(() => ({ inShell: false })),
    version: jest.fn(() => 3),
    continueInBuild: jest.fn(),
    takeHandoff: jest.fn(() => 'text'),
    reviewRuns: jest.fn(() => false),
    setReviewRuns: jest.fn((on: boolean) => on),
  };
  const log = jest.fn();
  const deps = { agentData: agentData as unknown as AgentDataService, confirm: jest.fn(async () => true), localServers: async () => [], log } as unknown as SettingsBridgeDeps;
  return { bridge: settingsBridge(deps), agentData, log };
}

describe('the agent data bridge calls', () => {
  it('start an import of named vendors only, and refuse anything else', async () => {
    const t = setup();
    await t.bridge.importAgentData(['claude-code', 'codex']);
    expect(t.agentData.startImport).toHaveBeenCalledWith(['claude-code', 'codex']);
    expect(t.log).toHaveBeenCalledWith('import asked', { vendors: 'claude-code' });
    await expect(t.bridge.importAgentData(['vim'])).rejects.toThrow('Not a list of coding tools.');
    await expect(t.bridge.importAgentData([])).rejects.toThrow('Not a list of coding tools.');
    await expect(t.bridge.importAgentData('claude-code')).rejects.toThrow('Not a list of coding tools.');
    await expect(t.bridge.removeImported('cursor-ish')).rejects.toThrow('Not a coding tool.');
    expect(await t.bridge.removeImported('codex')).toEqual({ files: 1, conversations: 1 });
    expect(await t.bridge.planRemoveOriginals('codex')).toMatchObject({ id: 'plan-1' });
    expect(await t.bridge.removeOriginals('codex', 'plan-1')).toEqual({ trashed: 0, bytes: 0, failed: [] });
    expect(t.agentData.removeOriginals).toHaveBeenCalledWith('codex', 'plan-1');
    await expect(t.bridge.removeOriginals('codex', '')).rejects.toThrow('Not a plan.');
    await expect(t.bridge.planRemoveOriginals('emacs')).rejects.toThrow('Not a coding tool.');
    expect(await t.bridge.adoptProposalSecrets('claude-code:grafana', 'lms_1')).toEqual({ stored: 2 });
    await expect(t.bridge.adoptProposalSecrets('', 'lms_1')).rejects.toThrow('Not a proposal.');
    expect(await t.bridge.terminalSwitch()).toEqual({ on: false, shellFile: '/Users/someone/.zshrc', lines: [] });
    expect(await t.bridge.setTerminalSwitch(true)).toEqual({ on: true });
    await expect(t.bridge.setTerminalSwitch('yes')).rejects.toThrow('Not a switch position.');
    expect(await t.bridge.addTerminalSwitchToShell()).toEqual({ inShell: true });
    expect(await t.bridge.removeTerminalSwitchFromShell()).toEqual({ inShell: false });
    expect(await t.bridge.agentDataVersion()).toBe(3);
    await t.bridge.continueInBuild('claude-code:abc');
    expect(t.agentData.continueInBuild).toHaveBeenCalledWith('claude-code:abc');
    expect(await t.bridge.takeHandoff('tok')).toBe('text');
    await expect(t.bridge.takeHandoff('')).rejects.toThrow('Not a handoff.');
  });

  it('pass a conversation query through with its fields checked and its page capped', async () => {
    const t = setup();
    await t.bridge.importedConversations({ folderId: 'f1', vendor: 'codex', query: '  flaky ', offset: 10, limit: 100 });
    expect(t.agentData.conversations).toHaveBeenCalledWith({ folderId: 'f1', vendor: 'codex', query: '  flaky ', offset: 10, limit: 100 });
    await expect(t.bridge.importedConversations({ limit: 1000 })).rejects.toThrow('Not a count.');
    await expect(t.bridge.importedConversations({ offset: -1 })).rejects.toThrow('Not a count.');
    await expect(t.bridge.importedConversations({ vendor: 'x' })).rejects.toThrow('Not a coding tool.');
    await expect(t.bridge.importedConversations({ folderId: 7 })).rejects.toThrow('Not a folder.');
    await t.bridge.importedConversations(undefined);
    expect(t.agentData.conversations).toHaveBeenLastCalledWith({ offset: 0, limit: 50 });
    await t.bridge.importedConversations({ query: '   ' });
    expect(t.agentData.conversations).toHaveBeenLastCalledWith({ offset: 0, limit: 50 });
  });

  it('open one conversation with a window, and refuse an id that is not one', async () => {
    const t = setup();
    await t.bridge.importedConversation('claude-code:abc', { from: 1, to: 50 });
    expect(t.agentData.conversation).toHaveBeenCalledWith('claude-code:abc', { from: 1, to: 50 });
    await t.bridge.importedConversation('codex:x', undefined);
    expect(t.agentData.conversation).toHaveBeenLastCalledWith('codex:x', { from: 1, to: 200 });
    await expect(t.bridge.importedConversation('', {})).rejects.toThrow('Not a conversation.');
    await expect(t.bridge.importedConversation(12, {})).rejects.toThrow('Not a conversation.');
  });

  it("read a folder's notes, delete one by its path, and the rest go straight through", async () => {
    const t = setup();
    expect(await t.bridge.folderNotes('global')).toEqual({ memory: [], instructions: [], learned: [] });
    (t.agentData.folderNotes as jest.Mock).mockReturnValueOnce(null);
    await expect(t.bridge.folderNotes('gone')).rejects.toThrow('Not a folder in the agent data folder.');
    expect(await t.bridge.deleteNote('/r/workspaces/x/memory/a.md')).toBe(true);
    await expect(t.bridge.deleteNote('')).rejects.toThrow('Not a note.');
    await expect(t.bridge.deleteNote('x'.repeat(2000))).rejects.toThrow('Not a note.');
    await t.bridge.cancelImport();
    expect(t.agentData.cancelImport).toHaveBeenCalled();
    await t.bridge.revealAgentData();
    expect(t.agentData.reveal).toHaveBeenCalled();
    expect(await t.bridge.importStatus()).toEqual({ running: false, vendors: [], progress: [], lastSummaries: [] });
    expect(await t.bridge.agentDataSummary()).toEqual({ root: '/r', workspaces: [], totals: {} });
    expect(await t.bridge.agentDataSources()).toEqual([]);
    expect(await t.bridge.mcpProposals()).toEqual([]);
  });

  it('reads and sets the review switch, refusing anything but a boolean (UA-404)', async () => {
    const t = setup();
    expect(await t.bridge.reviewRuns()).toBe(false);
    expect(await t.bridge.setReviewRuns(true)).toBe(true);
    expect(t.agentData.setReviewRuns).toHaveBeenCalledWith(true);
    await expect(t.bridge.setReviewRuns('yes' as unknown as boolean)).rejects.toThrow('Not a switch position.');
  });

  it("lists the app's own runs when asked for the unbiase vendor, and still refuses an unknown one", async () => {
    const t = setup();
    await t.bridge.importedConversations({ vendor: 'unbiase', limit: 20 });
    expect(t.agentData.conversations).toHaveBeenLastCalledWith(expect.objectContaining({ vendor: 'unbiase' }));
    await expect(t.bridge.importedConversations({ vendor: 'cursor-x' })).rejects.toThrow('Not a coding tool.');
  });
});
