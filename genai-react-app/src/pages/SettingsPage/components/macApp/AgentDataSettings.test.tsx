import React from 'react'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AgentDataSettings } from './AgentDataSettings'
import { useToast } from '../../../../context/ToastContext'
import { installAgentDataBridge, installMacBridge, removeMacBridge, renderSettingsPage } from '../../settingsTestUtils'
import type { MacAgentDataSource, MacDataCounts, MacImportStatus } from '../../../../utils/macBridge'

jest.mock('../../../../context/ToastContext')

const mockUseToast = useToast as jest.Mock

const counts = (over: Partial<MacDataCounts> = {}): MacDataCounts =>
    ({ conversations: 0, notes: 0, instructions: 0, skills: 0, mcpServers: 0, ...over })

const CLAUDE: MacAgentDataSource = {
    vendor: 'claude-code',
    name: 'Claude Code',
    found: true,
    path: '/Users/nk/.claude',
    counts: counts({ conversations: 12, notes: 3, instructions: 1, skills: 2, mcpServers: 1 }),
    lastImportAt: '2026-12-20T12:00:00Z',
    imported: counts({ conversations: 12, notes: 3 }),
}
const CODEX: MacAgentDataSource = {
    vendor: 'codex',
    name: 'Codex',
    found: false,
    path: '',
    counts: counts(),
    lastImportAt: null,
    imported: counts(),
}
const OPENCODE: MacAgentDataSource = {
    vendor: 'opencode',
    name: 'OpenCode',
    found: true,
    path: '/Users/nk/.local/share/opencode',
    counts: counts({ conversations: 4 }),
    lastImportAt: null,
    imported: counts(),
}
const CURSOR: MacAgentDataSource = {
    vendor: 'cursor',
    name: 'Cursor',
    found: true,
    path: '/Users/nk/Library/Application Support/Cursor',
    counts: counts({ conversations: 2 }),
    note: "Memories and user rules live on Cursor's servers and can't be imported.",
    lastImportAt: null,
    imported: counts(),
}
const SOURCES = [CURSOR, CODEX, OPENCODE, CLAUDE]

const IDLE: MacImportStatus = { running: false, vendors: [], progress: [], lastSummaries: [] }
const RUNNING: MacImportStatus = {
    running: true,
    vendors: ['claude-code'],
    progress: [{ vendor: 'claude-code', phase: 'transcripts', done: 12, total: 254, bytes: 310 * 1024 * 1024 }],
    lastSummaries: [],
}

const SUMMARY = {
    root: '/Users/nk/Library/Application Support/Unbiase Code/agent-data',
    workspaces: [],
    totals: counts({ conversations: 12 }),
}

const install = (overrides: Parameters<typeof installAgentDataBridge>[0] = {}) => installAgentDataBridge({
    agentDataSources: jest.fn().mockResolvedValue(SOURCES),
    agentDataSummary: jest.fn().mockResolvedValue(SUMMARY),
    ...overrides,
})

describe('AgentDataSettings', () => {
    const showToast = jest.fn()

    beforeEach(() => {
        jest.clearAllMocks()
        mockUseToast.mockReturnValue({ showToast })
    })

    afterEach(() => removeMacBridge())

    test('an older Mac app is asked to update, and nothing else shows', async () => {
        installMacBridge()
        renderSettingsPage(<AgentDataSettings />)

        expect(await screen.findByTestId('mac-update-notice')).toHaveTextContent('Update Unbiase Code to import from other coding agents.')
        expect(screen.getByRole('heading', { level: 1, name: 'Agent data' })).toBeInTheDocument()
        expect(screen.queryByTestId('agent-data-sources')).not.toBeInTheDocument()
    })

    test('lists the coding agents in order, with what each keeps or how to get it', async () => {
        install()
        renderSettingsPage(<AgentDataSettings />)

        const claude = await screen.findByTestId('agent-data-source-claude-code')
        expect(screen.getByRole('heading', { level: 1, name: 'Agent data' })).toBeInTheDocument()
        expect(screen.getAllByText('12 conversations').length).toBeGreaterThan(0)
        expect(screen.getAllByText(SUMMARY.root)).toHaveLength(2)

        const rows = screen.getAllByTestId(/^agent-data-source-/).map(row => row.getAttribute('data-testid'))
        expect(rows).toEqual([
            'agent-data-source-claude-code',
            'agent-data-source-codex',
            'agent-data-source-opencode',
            'agent-data-source-cursor',
        ])

        expect(claude).toHaveTextContent('/Users/nk/.claude')
        for (const pill of ['12 conversations', '3 notes', '1 instruction file', '2 skills', '1 MCP server']) {
            expect(within(claude).getByText(pill)).toBeInTheDocument()
        }
        expect(claude).toHaveTextContent('Imported Dec 20, 2026')
        expect(within(claude).getByTestId('agent-data-import-claude-code')).toBeInTheDocument()

        const codex = screen.getByTestId('agent-data-source-codex')
        expect(within(codex).getByTestId('agent-data-missing-codex')).toHaveTextContent('Not installed')
        expect(codex).toHaveTextContent('Install it with brew install codex')
        expect(within(codex).queryByTestId('agent-data-import-codex')).not.toBeInTheDocument()

        const opencode = screen.getByTestId('agent-data-source-opencode')
        expect(within(opencode).getByText('4 conversations')).toBeInTheDocument()
        expect(within(opencode).queryByText(/notes/)).not.toBeInTheDocument()
        expect(opencode).toHaveTextContent('Not imported yet')

        expect(screen.getByTestId('agent-data-source-cursor')).toHaveTextContent("Memories and user rules live on Cursor's servers and can't be imported.")
    })

    test('Import starts that agent; Import all starts every agent that is installed', async () => {
        const bridge = install()
        renderSettingsPage(<AgentDataSettings />)

        await userEvent.click(await screen.findByTestId('agent-data-import-opencode'))
        await waitFor(() => expect(bridge.importAgentData).toHaveBeenCalledWith(['opencode']))

        await waitFor(() => expect(screen.getByTestId('agent-data-import-all')).toBeEnabled())
        await userEvent.click(screen.getByTestId('agent-data-import-all'))
        await waitFor(() => expect(bridge.importAgentData).toHaveBeenLastCalledWith(['claude-code', 'opencode', 'cursor']))
    })

    test('while an import runs the row shows its progress, then the list is read again when it ends', async () => {
        const bridge = install({
            importStatus: jest.fn().mockResolvedValueOnce(IDLE).mockResolvedValueOnce(RUNNING).mockResolvedValue(IDLE),
        })
        renderSettingsPage(<AgentDataSettings />)

        await userEvent.click(await screen.findByTestId('agent-data-import-claude-code'))

        expect(await screen.findByTestId('agent-data-progress-claude-code')).toHaveTextContent('Transcripts 12 of 254 · 310 MB')
        expect(screen.getByTestId('agent-data-importing')).toHaveTextContent('Importing…')
        expect(screen.getByTestId('agent-data-import-all')).toBeDisabled()
        expect(screen.getByTestId('agent-data-import-opencode')).toBeDisabled()

        await waitFor(() => expect(screen.queryByTestId('agent-data-progress-claude-code')).not.toBeInTheDocument(), { timeout: 3000 })
        expect(bridge.agentDataSources).toHaveBeenCalledTimes(2)
    })

    test('Cancel stops the import', async () => {
        const bridge = install({
            importStatus: jest.fn().mockResolvedValueOnce(IDLE).mockResolvedValueOnce(RUNNING).mockResolvedValue(IDLE),
        })
        renderSettingsPage(<AgentDataSettings />)

        await userEvent.click(await screen.findByTestId('agent-data-import-claude-code'))
        await userEvent.click(await screen.findByTestId('agent-data-cancel-claude-code'))

        await waitFor(() => expect(bridge.cancelImport).toHaveBeenCalled())
        await waitFor(() => expect(screen.queryByTestId('agent-data-progress-claude-code')).not.toBeInTheDocument(), { timeout: 3000 })
    })

    test('the last import says what it brought, what was already there, its errors and whether it was cancelled', async () => {
        install({
            importStatus: jest.fn().mockResolvedValue({
                ...IDLE,
                lastSummaries: [
                    {
                        vendor: 'opencode',
                        startedAt: '2026-12-20T12:00:00Z',
                        finishedAt: '2026-12-20T12:05:00Z',
                        counts: counts({ conversations: 5 }),
                        skipped: 3,
                        errors: [{ path: '/Users/nk/.local/share/opencode/a.json', code: 'EACCES' }],
                        cancelled: true,
                    },
                    {
                        vendor: 'claude-code',
                        startedAt: '2026-12-20T12:00:00Z',
                        finishedAt: '2026-12-20T12:01:00Z',
                        counts: counts(),
                        skipped: 0,
                        errors: [],
                        cancelled: false,
                    },
                ],
            }),
        })
        renderSettingsPage(<AgentDataSettings />)

        const card = await screen.findByTestId('agent-data-last-import')
        const rows = within(card).getAllByTestId(/^agent-data-summary-/).map(row => row.getAttribute('data-testid'))
        expect(rows).toEqual(['agent-data-summary-claude-code', 'agent-data-summary-opencode'])

        const opencode = within(card).getByTestId('agent-data-summary-opencode')
        expect(within(opencode).getByText('5 conversations')).toBeInTheDocument()
        expect(within(opencode).getByText('3 already there')).toBeInTheDocument()
        expect(within(opencode).getByText('1 error')).toBeInTheDocument()
        expect(within(opencode).getByTestId('agent-data-cancelled-opencode')).toHaveTextContent('Cancelled')
        expect(within(opencode).queryByTestId('agent-data-errors-opencode')).not.toBeInTheDocument()

        await userEvent.click(within(opencode).getByTestId('agent-data-errors-toggle-opencode'))

        expect(within(opencode).getByTestId('agent-data-errors-opencode')).toHaveTextContent('/Users/nk/.local/share/opencode/a.json — EACCES')
        expect(within(card).getByTestId('agent-data-summary-claude-code')).toHaveTextContent('Nothing new')
    })

    test('MCP servers found in the agents are listed, with the ones already added marked', async () => {
        install({
            mcpProposals: jest.fn().mockResolvedValue([
                {
                    id: 'p1',
                    vendor: 'claude-code',
                    name: 'GitHub',
                    sourcePath: '/Users/nk/.claude.json',
                    command: 'npx',
                    args: ['-y', '@github/mcp'],
                    envKeys: ['GITHUB_TOKEN'],
                    headerKeys: [],
                    adoptedAs: 'mcp-github',
                },
                {
                    id: 'p2',
                    vendor: 'cursor',
                    name: 'Docs',
                    sourcePath: '/Users/nk/.cursor/mcp.json',
                    url: 'https://docs.example.com/mcp',
                    envKeys: [],
                    headerKeys: ['Authorization'],
                },
            ]),
        })
        renderSettingsPage(<AgentDataSettings />)

        const github = await screen.findByTestId('agent-data-proposal-p1')
        expect(github).toHaveTextContent('GitHub')
        expect(github).toHaveTextContent('npx -y @github/mcp')
        expect(github).toHaveTextContent('From Claude Code')
        expect(github).toHaveTextContent('Needs GITHUB_TOKEN')
        expect(within(github).getByTestId('agent-data-adopted-p1')).toHaveTextContent('Already in Unbiase AI')

        const docs = screen.getByTestId('agent-data-proposal-p2')
        expect(docs).toHaveTextContent('https://docs.example.com/mcp')
        expect(docs).toHaveTextContent('Needs Authorization')
        expect(within(docs).queryByTestId('agent-data-adopted-p2')).not.toBeInTheDocument()

        expect(screen.getByTestId('agent-data-mcp')).toHaveTextContent('Adding these to Unbiase AI is coming soon.')
    })

    test('with no MCP servers found the card says so', async () => {
        install()
        renderSettingsPage(<AgentDataSettings />)

        const card = await screen.findByTestId('agent-data-mcp')
        expect(card).toHaveTextContent("No MCP servers found in the coding agents' settings.")
        expect(card).not.toHaveTextContent('coming soon')
    })

    test('Reveal in Finder opens the agent data folder', async () => {
        const bridge = install()
        renderSettingsPage(<AgentDataSettings />)

        await userEvent.click(await screen.findByTestId('agent-data-reveal'))

        await waitFor(() => expect(bridge.revealAgentData).toHaveBeenCalled())
    })

    test('Remove imported asks first, then removes that agent\'s imports and reads the list again', async () => {
        const bridge = install()
        renderSettingsPage(<AgentDataSettings />)

        const folder = await screen.findByTestId('agent-data-folder')
        expect(within(folder).getByTestId('agent-data-imported-claude-code')).toHaveTextContent('Imported from Claude Code')
        expect(within(folder).queryByTestId('agent-data-remove-opencode')).not.toBeInTheDocument()

        await userEvent.click(within(folder).getByTestId('agent-data-remove-claude-code'))

        expect(screen.getByTestId('agent-data-remove-dialog')).toHaveTextContent("Claude Code's own files aren't touched.")
        expect(bridge.removeImported).not.toHaveBeenCalled()

        await userEvent.click(screen.getByTestId('agent-data-remove-confirm'))

        await waitFor(() => expect(bridge.removeImported).toHaveBeenCalledWith('claude-code'))
        await waitFor(() => expect(showToast).toHaveBeenCalledWith('Claude Code removed.'))
        await waitFor(() => expect(bridge.agentDataSources).toHaveBeenCalledTimes(2))
    })

    test('a failed call says so', async () => {
        install({ importAgentData: jest.fn().mockRejectedValue(new Error('ipc closed')) })
        renderSettingsPage(<AgentDataSettings />)

        await userEvent.click(await screen.findByTestId('agent-data-import-claude-code'))

        await waitFor(() => expect(showToast).toHaveBeenCalledWith("The Mac app couldn't do that. Please try again."))
        expect(screen.getByTestId('agent-data-import-claude-code')).toBeEnabled()
    })

    test('says it is loading, then when the data could not be read, and tries again', async () => {
        const bridge = install({
            agentDataSources: jest.fn().mockRejectedValueOnce(new Error('ipc closed')).mockResolvedValue(SOURCES),
        })
        renderSettingsPage(<AgentDataSettings />)

        expect(screen.getByText('Loading…')).toBeInTheDocument()
        expect(await screen.findByTestId('agent-data-error')).toHaveTextContent("Couldn't read the agent data on this Mac.")

        await userEvent.click(screen.getByTestId('agent-data-retry'))

        expect(await screen.findByTestId('agent-data-source-claude-code')).toBeInTheDocument()
        expect(bridge.agentDataSources).toHaveBeenCalledTimes(2)
    })
})
