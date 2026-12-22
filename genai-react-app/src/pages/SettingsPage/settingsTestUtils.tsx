import React from 'react'
import { render, RenderResult } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { SettingsShellContext, SettingsShellValue } from './SettingsShellContext'
import type { MacAgentDataBridge, MacBridge, MacTerminalSwitchState } from '../../utils/macBridge'

/** Renders one settings page the way the shell does: in a router, with the shell context. */
export function renderSettingsPage(
    ui: React.ReactElement,
    { narrow = false, path = '/settings', shell = {} }: { narrow?: boolean; path?: string; shell?: Partial<SettingsShellValue> } = {}
): RenderResult {
    const value: SettingsShellValue = {
        narrow,
        infoOpen: false,
        openInfo: jest.fn(),
        closeInfo: jest.fn(),
        setHeader: jest.fn(),
        ...shell,
    }
    return render(
        <MemoryRouter initialEntries={[path]}>
            <SettingsShellContext.Provider value={value}>{ui}</SettingsShellContext.Provider>
        </MemoryRouter>
    )
}

/** Puts a fake Mac app bridge on window, as the Mac app's preload does. Take it off with `removeMacBridge`. */
export function installMacBridge(overrides: Partial<MacBridge> = {}): MacBridge {
    const bridge: MacBridge = {
        version: 1,
        localSecrets: jest.fn().mockResolvedValue({}),
        setLocalSecret: jest.fn().mockResolvedValue(true),
        forgetLocalSecret: jest.fn().mockResolvedValue(undefined),
        testLocalServer: jest.fn().mockResolvedValue({ tools: [], reported: true }),
        folders: jest.fn().mockResolvedValue([]),
        changeFolder: jest.fn().mockResolvedValue(true),
        forgetFolder: jest.fn().mockResolvedValue(undefined),
        ...overrides,
    }
    ;(window as { unbiaseCode?: MacBridge }).unbiaseCode = bridge
    return bridge
}

const EMPTY_COUNTS = { conversations: 0, notes: 0, instructions: 0, skills: 0, mcpServers: 0 }

const AGENT_DATA_ROOT = '/Users/someone/Library/Application Support/Unbiase Code/agent-data'

/** The Terminal switch as a Mac app reports it before it was ever turned on. */
export const TERMINAL_SWITCH_OFF: MacTerminalSwitchState = {
    on: false,
    copiedAt: null,
    claudeCopy: `${AGENT_DATA_ROOT}/vendors/claude-code`,
    codexCopy: `${AGENT_DATA_ROOT}/vendors/codex`,
    lines: [
        `export CLAUDE_CONFIG_DIR="${AGENT_DATA_ROOT}/vendors/claude-code"`,
        `export CODEX_HOME="${AGENT_DATA_ROOT}/vendors/codex"`,
    ],
    shellFile: '/Users/someone/.zshrc',
    inShell: false,
}

/** A fake version-2 bridge, with the agent data calls, as a Mac app with the import has it. */
export function installAgentDataBridge(overrides: Partial<MacAgentDataBridge> = {}): MacAgentDataBridge {
    const bridge: MacAgentDataBridge = {
        ...installMacBridge(),
        version: 2,
        agentDataSources: jest.fn().mockResolvedValue([]),
        importAgentData: jest.fn().mockResolvedValue(undefined),
        cancelImport: jest.fn().mockResolvedValue(undefined),
        importStatus: jest.fn().mockResolvedValue({ running: false, vendors: [], progress: [], lastSummaries: [] }),
        agentDataSummary: jest.fn().mockResolvedValue({ root: AGENT_DATA_ROOT, workspaces: [], totals: EMPTY_COUNTS }),
        importedConversations: jest.fn().mockResolvedValue({ items: [], total: 0 }),
        importedConversation: jest.fn().mockResolvedValue(null),
        mcpProposals: jest.fn().mockResolvedValue([]),
        folderNotes: jest.fn().mockResolvedValue({ memory: [], instructions: [], learned: [] }),
        deleteNote: jest.fn().mockResolvedValue(true),
        revealAgentData: jest.fn().mockResolvedValue(undefined),
        removeImported: jest.fn().mockResolvedValue({ files: 0, conversations: 0 }),
        planRemoveOriginals: jest.fn().mockResolvedValue({ id: 'plan-1', vendor: 'claude-code', madeAt: '2026-12-21T00:00:00.000Z', offered: true, goes: [], stays: [], bytes: 0 }),
        removeOriginals: jest.fn().mockResolvedValue({ trashed: 0, bytes: 0, failed: [] }),
        adoptProposalSecrets: jest.fn().mockResolvedValue({ stored: 0 }),
        continueInBuild: jest.fn().mockResolvedValue(undefined),
        takeHandoff: jest.fn().mockResolvedValue(null),
        terminalSwitch: jest.fn().mockResolvedValue(TERMINAL_SWITCH_OFF),
        setTerminalSwitch: jest.fn().mockImplementation((on: boolean) =>
            Promise.resolve({ ...TERMINAL_SWITCH_OFF, on, copiedAt: on ? '2026-12-21T10:00:00.000Z' : TERMINAL_SWITCH_OFF.copiedAt })),
        addTerminalSwitchToShell: jest.fn().mockResolvedValue({ ...TERMINAL_SWITCH_OFF, inShell: true }),
        removeTerminalSwitchFromShell: jest.fn().mockResolvedValue({ ...TERMINAL_SWITCH_OFF, inShell: false }),
        agentDataVersion: jest.fn().mockResolvedValue(0),
        reviewRuns: jest.fn().mockResolvedValue(false),
        setReviewRuns: jest.fn().mockImplementation((on: boolean) => Promise.resolve(on)),
        ...overrides,
    }
    ;(window as { unbiaseCode?: MacBridge }).unbiaseCode = bridge
    return bridge
}

export function removeMacBridge(): void {
    delete (window as { unbiaseCode?: MacBridge }).unbiaseCode
}
