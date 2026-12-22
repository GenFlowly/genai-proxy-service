import React from 'react'
import { render, RenderResult } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { SettingsShellContext, SettingsShellValue } from './SettingsShellContext'
import type { MacAgentDataBridge, MacBridge } from '../../utils/macBridge'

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

/** A fake version-2 bridge, with the agent data calls, as a Mac app with the import has it. */
export function installAgentDataBridge(overrides: Partial<MacAgentDataBridge> = {}): MacAgentDataBridge {
    const bridge: MacAgentDataBridge = {
        ...installMacBridge(),
        version: 2,
        agentDataSources: jest.fn().mockResolvedValue([]),
        importAgentData: jest.fn().mockResolvedValue(undefined),
        cancelImport: jest.fn().mockResolvedValue(undefined),
        importStatus: jest.fn().mockResolvedValue({ running: false, vendors: [], progress: [], lastSummaries: [] }),
        agentDataSummary: jest.fn().mockResolvedValue({ root: '/Users/someone/Library/Application Support/Unbiase Code/agent-data', workspaces: [], totals: EMPTY_COUNTS }),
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
        ...overrides,
    }
    ;(window as { unbiaseCode?: MacBridge }).unbiaseCode = bridge
    return bridge
}

export function removeMacBridge(): void {
    delete (window as { unbiaseCode?: MacBridge }).unbiaseCode
}
