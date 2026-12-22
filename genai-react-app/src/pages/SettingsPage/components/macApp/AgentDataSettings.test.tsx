import React from 'react'
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AgentDataSettings } from './AgentDataSettings'
import { useAuth } from '../../../../context/AuthContext'
import { useToast } from '../../../../context/ToastContext'
import { addLocalMcpServer, listConnectors } from '../../../../services/connectorsService'
import { TERMINAL_SWITCH_OFF, installAgentDataBridge, installMacBridge, removeMacBridge, renderSettingsPage } from '../../settingsTestUtils'
import type {
    MacAgentDataSource,
    MacDataCounts,
    MacImportStatus,
    MacImportSummary,
    MacMcpProposal,
    MacRemovalPlan,
    MacTerminalSwitchState,
} from '../../../../utils/macBridge'

jest.mock('../../../../context/AuthContext')
jest.mock('../../../../context/ToastContext')
jest.mock('../../../../services/connectorsService', () => ({
    listConnectors: jest.fn(),
    addLocalMcpServer: jest.fn(),
}))
const mockNavigate = jest.fn()
jest.mock('react-router', () => ({
    ...jest.requireActual('react-router'),
    useNavigate: () => mockNavigate,
}))

const mockUseAuth = useAuth as jest.Mock
const mockUseToast = useToast as jest.Mock
const mockListConnectors = listConnectors as jest.Mock
const mockAddLocal = addLocalMcpServer as jest.Mock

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

const GITHUB_PROPOSAL: MacMcpProposal = {
    id: 'p1',
    vendor: 'claude-code',
    name: 'GitHub',
    sourcePath: '/Users/nk/.claude.json',
    command: 'npx',
    args: ['-y', '@github/mcp'],
    envKeys: ['GITHUB_TOKEN'],
    headerKeys: [],
}
const DOCS_PROPOSAL: MacMcpProposal = {
    id: 'p2',
    vendor: 'cursor',
    name: 'Docs',
    sourcePath: '/Users/nk/.cursor/mcp.json',
    url: 'https://docs.example.com/mcp',
    envKeys: [],
    headerKeys: ['Authorization'],
}
const GITHUB_SERVER = {
    id: 'lms_github',
    name: 'GitHub',
    command: 'npx',
    args: ['-y', '@github/mcp'],
    secretNames: ['GITHUB_TOKEN'],
    tools: [],
    toolsReportedAt: null,
}

const MiB = 1024 * 1024
const transcript = (index: number) => ({ path: `/Users/nk/.claude/projects/site/${index}.jsonl`, bytes: 200 * MiB, kind: 'conversations' })
const PLAN: MacRemovalPlan = {
    id: 'plan-7',
    vendor: 'claude-code',
    madeAt: '2026-12-21T10:00:00Z',
    offered: true,
    goes: [...[1, 2, 3, 4, 5, 6].map(transcript), { path: '/Users/nk/.claude/skills/review', bytes: MiB, kind: 'skills' }],
    stays: [1, 2, 3, 4, 5, 6, 7].map(index => ({ path: `/Users/nk/.claude/projects/site/memory/${index}.md`, reason: 'changed since the import' })),
    bytes: 6 * 200 * MiB + MiB,
}

const install = (overrides: Parameters<typeof installAgentDataBridge>[0] = {}) => installAgentDataBridge({
    agentDataSources: jest.fn().mockResolvedValue(SOURCES),
    agentDataSummary: jest.fn().mockResolvedValue(SUMMARY),
    ...overrides,
})

describe('AgentDataSettings', () => {
    const showToast = jest.fn()
    const getAccessTokenSilently = jest.fn()

    beforeEach(() => {
        jest.clearAllMocks()
        getAccessTokenSilently.mockResolvedValue('test-token')
        mockUseAuth.mockReturnValue({ customerId: 'CU-A', isAuthenticated: true, getAccessTokenSilently })
        mockUseToast.mockReturnValue({ showToast })
        mockListConnectors.mockResolvedValue({ connectors: [] })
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

    test('MCP servers found in the agents are listed; the ones already added are marked, the others can be added', async () => {
        install({
            mcpProposals: jest.fn().mockResolvedValue([{ ...GITHUB_PROPOSAL, adoptedAs: 'mcp-github' }, DOCS_PROPOSAL]),
        })
        renderSettingsPage(<AgentDataSettings />)

        const github = await screen.findByTestId('agent-data-proposal-p1')
        expect(github).toHaveTextContent('GitHub')
        expect(github).toHaveTextContent('npx -y @github/mcp')
        expect(github).toHaveTextContent('From Claude Code')
        expect(github).toHaveTextContent('Needs GITHUB_TOKEN')
        expect(within(github).getByTestId('agent-data-adopted-p1')).toHaveTextContent('Already in Unbiase AI')
        expect(within(github).queryByTestId('agent-data-add-p1')).not.toBeInTheDocument()

        const docs = screen.getByTestId('agent-data-proposal-p2')
        expect(docs).toHaveTextContent('https://docs.example.com/mcp')
        expect(docs).toHaveTextContent('Needs Authorization')
        expect(within(docs).queryByTestId('agent-data-adopted-p2')).not.toBeInTheDocument()
        expect(within(docs).getByTestId('agent-data-add-p2')).toHaveTextContent('Add to Unbiase AI')
    })

    test('a proposal with the name of a connector the account already has is marked, with no button', async () => {
        install({ mcpProposals: jest.fn().mockResolvedValue([GITHUB_PROPOSAL]) })
        mockListConnectors.mockResolvedValue({
            connectors: [{ id: 'lms_github', kind: 'local', label: 'github', ref: 'npx -y @github/mcp', toolCount: 0, credentialRef: '' }],
        })
        renderSettingsPage(<AgentDataSettings />)

        const github = await screen.findByTestId('agent-data-proposal-p1')
        expect(within(github).getByTestId('agent-data-adopted-p1')).toBeInTheDocument()
        expect(within(github).queryByTestId('agent-data-add-p1')).not.toBeInTheDocument()
    })

    test('with no MCP servers found the card says so', async () => {
        install()
        renderSettingsPage(<AgentDataSettings />)

        const card = await screen.findByTestId('agent-data-mcp')
        expect(card).toHaveTextContent("No MCP servers found in the coding agents' settings.")
    })

    test('Add to Unbiase AI adds a command server with its secret names only, then copies the values on the Mac', async () => {
        const bridge = install({
            mcpProposals: jest.fn()
                .mockResolvedValueOnce([GITHUB_PROPOSAL])
                .mockResolvedValue([{ ...GITHUB_PROPOSAL, adoptedAs: 'lms_github' }]),
            adoptProposalSecrets: jest.fn().mockResolvedValue({ stored: 1 }),
        })
        mockAddLocal.mockResolvedValue(GITHUB_SERVER)
        renderSettingsPage(<AgentDataSettings />)

        await userEvent.click(await screen.findByTestId('agent-data-add-p1'))

        await waitFor(() => expect(mockAddLocal).toHaveBeenCalledWith('test-token', {
            name: 'GitHub',
            command: 'npx',
            args: ['-y', '@github/mcp'],
            secretNames: ['GITHUB_TOKEN'],
        }))
        expect(Object.keys(mockAddLocal.mock.calls[0][1]).sort()).toEqual(['args', 'command', 'name', 'secretNames'])
        await waitFor(() => expect(bridge.adoptProposalSecrets).toHaveBeenCalledWith('p1', 'lms_github'))
        await waitFor(() => expect(showToast).toHaveBeenCalledWith('GitHub added. 1 secret set on this Mac.'))
        expect(await screen.findByTestId('agent-data-adopted-p1')).toHaveTextContent('Already in Unbiase AI')
        expect(screen.queryByTestId('agent-data-add-p1')).not.toBeInTheDocument()
        expect(mockNavigate).not.toHaveBeenCalled()
    })

    test('Add to Unbiase AI for a server at an address opens Connectors with the form filled in', async () => {
        install({ mcpProposals: jest.fn().mockResolvedValue([DOCS_PROPOSAL]) })
        renderSettingsPage(<AgentDataSettings />)

        await userEvent.click(await screen.findByTestId('agent-data-add-p2'))

        expect(mockNavigate).toHaveBeenCalledWith('/settings/connectors/connectors?addMcp=https%3A%2F%2Fdocs.example.com%2Fmcp&name=Docs')
        expect(mockAddLocal).not.toHaveBeenCalled()
    })

    test("when the server's refusal has a reason, the toast says it", async () => {
        install({ mcpProposals: jest.fn().mockResolvedValue([GITHUB_PROPOSAL]) })
        mockAddLocal.mockRejectedValue(new Error("You already have a local MCP server named 'GitHub'."))
        renderSettingsPage(<AgentDataSettings />)

        await userEvent.click(await screen.findByTestId('agent-data-add-p1'))

        await waitFor(() => expect(showToast).toHaveBeenCalledWith("You already have a local MCP server named 'GitHub'."))
        expect(screen.getByTestId('agent-data-add-p1')).toBeEnabled()
    })

    test('when the Mac app cannot copy the secrets, the server is still added and the toast says where to set them', async () => {
        install({
            mcpProposals: jest.fn().mockResolvedValue([GITHUB_PROPOSAL]),
            adoptProposalSecrets: jest.fn().mockRejectedValue(new Error('keychain locked')),
        })
        mockAddLocal.mockResolvedValue(GITHUB_SERVER)
        renderSettingsPage(<AgentDataSettings />)

        await userEvent.click(await screen.findByTestId('agent-data-add-p1'))

        await waitFor(() => expect(showToast).toHaveBeenCalledWith("GitHub added, but its secrets couldn't be copied. Set them under Connectors."))
    })

    test('Remove the originals shows what goes and what stays, then moves the files to the Trash', async () => {
        const bridge = install({
            planRemoveOriginals: jest.fn().mockResolvedValue(PLAN),
            removeOriginals: jest.fn().mockResolvedValue({ trashed: 7, bytes: PLAN.bytes, failed: [] }),
        })
        renderSettingsPage(<AgentDataSettings />)

        const folder = await screen.findByTestId('agent-data-folder')
        await userEvent.click(within(folder).getByTestId('agent-data-originals-claude-code'))

        const dialog = await screen.findByTestId('agent-data-originals-dialog')
        await waitFor(() => expect(bridge.planRemoveOriginals).toHaveBeenCalledWith('claude-code'))
        expect(await within(dialog).findByTestId('agent-data-originals-total')).toHaveTextContent('7 files, 1.2 GB')

        const conversations = within(dialog).getByTestId('agent-data-originals-kind-conversations')
        expect(conversations).toHaveTextContent('Conversations · 6 files, 1.2 GB')
        expect(within(conversations).getAllByRole('listitem')).toHaveLength(6)
        expect(conversations).toHaveTextContent('/Users/nk/.claude/projects/site/5.jsonl')
        expect(conversations).not.toHaveTextContent('/Users/nk/.claude/projects/site/6.jsonl')
        expect(conversations).toHaveTextContent('and 1 more')
        expect(within(dialog).getByTestId('agent-data-originals-kind-skills')).toHaveTextContent('Skills · 1 file, 1 MB')

        expect(dialog).toHaveTextContent('What stays · 7 files stay')
        const stays = within(dialog).getByTestId('agent-data-originals-stays')
        expect(within(stays).getAllByRole('listitem')).toHaveLength(5)
        expect(stays).toHaveTextContent('/Users/nk/.claude/projects/site/memory/1.md — changed since the import')
        await userEvent.click(within(dialog).getByTestId('agent-data-originals-stays-toggle'))
        expect(within(within(dialog).getByTestId('agent-data-originals-stays')).getAllByRole('listitem')).toHaveLength(7)
        expect(within(dialog).getByTestId('agent-data-originals-stays-toggle')).toHaveTextContent('Show fewer')

        expect(dialog).toHaveTextContent("Files go to the Trash, so you can put them back from Finder. Sign-ins, settings and the tool's own database stay, so Claude Code keeps working. To keep new sessions out of Claude Code's folder, turn on the Terminal switch.")
        expect(bridge.removeOriginals).not.toHaveBeenCalled()

        await userEvent.click(within(dialog).getByTestId('agent-data-originals-confirm'))

        await waitFor(() => expect(bridge.removeOriginals).toHaveBeenCalledWith('claude-code', 'plan-7'))
        await waitFor(() => expect(showToast).toHaveBeenCalledWith('Moved 7 files to the Trash.'))
        await waitFor(() => expect(screen.queryByTestId('agent-data-originals-dialog')).not.toBeInTheDocument())
        expect(bridge.agentDataSources).toHaveBeenCalledTimes(2)
    })

    test('when removing the originals is not offered for a tool, the dialog says why and only closes', async () => {
        const bridge = install({
            planRemoveOriginals: jest.fn().mockResolvedValue({
                ...PLAN,
                offered: false,
                reason: "Cursor keeps its chats in one database, so its files can't be trimmed.",
                goes: [],
                stays: [],
                bytes: 0,
            }),
        })
        renderSettingsPage(<AgentDataSettings />)

        await userEvent.click(await screen.findByTestId('agent-data-originals-claude-code'))

        const dialog = await screen.findByTestId('agent-data-originals-dialog')
        expect(await within(dialog).findByText("Cursor keeps its chats in one database, so its files can't be trimmed.")).toBeInTheDocument()
        expect(within(dialog).queryByTestId('agent-data-originals-confirm')).not.toBeInTheDocument()

        await userEvent.click(within(dialog).getByTestId('agent-data-originals-close'))

        await waitFor(() => expect(screen.queryByTestId('agent-data-originals-dialog')).not.toBeInTheDocument())
        expect(bridge.removeOriginals).not.toHaveBeenCalled()
    })

    test('with nothing left to remove, the dialog says so and only closes', async () => {
        install({ planRemoveOriginals: jest.fn().mockResolvedValue({ ...PLAN, goes: [], bytes: 0 }) })
        renderSettingsPage(<AgentDataSettings />)

        await userEvent.click(await screen.findByTestId('agent-data-originals-claude-code'))

        const dialog = await screen.findByTestId('agent-data-originals-dialog')
        expect(await within(dialog).findByText("Nothing to remove: Claude Code's imported files are already gone, or they changed since the import.")).toBeInTheDocument()
        expect(within(dialog).queryByTestId('agent-data-originals-confirm')).not.toBeInTheDocument()
        expect(within(dialog).getByTestId('agent-data-originals-close')).toBeInTheDocument()
    })

    test('files that could not be moved are listed in the dialog, which stays open', async () => {
        const bridge = install({
            planRemoveOriginals: jest.fn().mockResolvedValue(PLAN),
            removeOriginals: jest.fn().mockResolvedValue({
                trashed: 5,
                bytes: 5 * 200 * MiB,
                failed: [
                    { path: '/Users/nk/.claude/projects/site/6.jsonl', reason: 'changed since the plan' },
                    { path: '/Users/nk/.claude/skills/review', reason: 'EPERM' },
                ],
            }),
        })
        renderSettingsPage(<AgentDataSettings />)

        await userEvent.click(await screen.findByTestId('agent-data-originals-claude-code'))
        await userEvent.click(await screen.findByTestId('agent-data-originals-confirm'))

        await waitFor(() => expect(showToast).toHaveBeenCalledWith("Moved 5 files to the Trash. 2 couldn't be moved."))
        const dialog = screen.getByTestId('agent-data-originals-dialog')
        const failed = within(dialog).getByTestId('agent-data-originals-failed')
        expect(dialog).toHaveTextContent("Couldn't be moved · 2 couldn't be moved")
        expect(failed).toHaveTextContent('/Users/nk/.claude/projects/site/6.jsonl — changed since the plan')
        expect(failed).toHaveTextContent('/Users/nk/.claude/skills/review — EPERM')
        expect(within(dialog).queryByTestId('agent-data-originals-confirm')).not.toBeInTheDocument()
        expect(within(dialog).getByTestId('agent-data-originals-close')).toBeInTheDocument()
        await waitFor(() => expect(bridge.agentDataSources).toHaveBeenCalledTimes(2))
    })

    test('when the Mac app cannot make the plan, the standard toast shows and no dialog stays open', async () => {
        install({ planRemoveOriginals: jest.fn().mockRejectedValue(new Error('ipc closed')) })
        renderSettingsPage(<AgentDataSettings />)

        await userEvent.click(await screen.findByTestId('agent-data-originals-claude-code'))

        await waitFor(() => expect(showToast).toHaveBeenCalledWith("The Mac app couldn't do that. Please try again."))
        await waitFor(() => expect(screen.queryByTestId('agent-data-originals-dialog')).not.toBeInTheDocument())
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

    describe('the Terminal switch', () => {
        const ON: MacTerminalSwitchState = { ...TERMINAL_SWITCH_OFF, on: true, copiedAt: '2026-12-21T10:00:00.000Z' }
        const FIRST_IMPORT: MacImportSummary = {
            vendor: 'claude-code',
            startedAt: '2026-12-21T11:00:00Z',
            finishedAt: '2026-12-21T11:02:00Z',
            counts: counts({ conversations: 12 }),
            skipped: 0,
            errors: [],
            cancelled: false,
        }
        const toggle = () => screen.getByTestId('agent-data-terminal-toggle')

        test('the card shows the switch off, with nothing else, and the dialog asks before turning it on', async () => {
            const bridge = install()
            renderSettingsPage(<AgentDataSettings />)

            const card = await screen.findByTestId('agent-data-terminal')
            expect(card).toHaveTextContent('Claude Code and Codex in Terminal')
            expect(toggle()).toHaveAttribute('aria-checked', 'false')
            expect(within(card).queryByTestId('agent-data-terminal-lines')).not.toBeInTheDocument()
            expect(within(card).queryByTestId('agent-data-terminal-shell-add')).not.toBeInTheDocument()
            expect(screen.queryByTestId('agent-data-next-step')).not.toBeInTheDocument()

            await userEvent.click(toggle())

            const dialog = screen.getByTestId('agent-data-terminal-dialog')
            expect(dialog).toHaveTextContent('This is for the claude and codex commands you run in Terminal.')
            expect(dialog).toHaveTextContent('Runs started from Unbiase Code are unaffected either way.')
            expect(dialog).toHaveTextContent("The Mac app copies each tool's folder into the agent data folder once. It can take a minute for a large one.")
            expect(dialog).toHaveTextContent('Codex stays signed in.')
            expect(dialog).toHaveTextContent('Claude Code keeps its sign-in per folder, so it will ask you to sign in once more.')
            expect(dialog).toHaveTextContent('The original folders are left as they are. Remove the originals can clear them later.')
            expect(bridge.setTerminalSwitch).not.toHaveBeenCalled()

            await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))

            expect(screen.queryByTestId('agent-data-terminal-dialog')).not.toBeInTheDocument()
            expect(bridge.setTerminalSwitch).not.toHaveBeenCalled()
        })

        test('Turn on copies the folders, then shows the lines; the Mac app adds them to the shell file and takes them out again', async () => {
            let finish: (state: MacTerminalSwitchState) => void = () => {}
            const bridge = install({
                setTerminalSwitch: jest.fn().mockReturnValue(new Promise<MacTerminalSwitchState>(resolve => { finish = resolve })),
            })
            renderSettingsPage(<AgentDataSettings />)

            await userEvent.click(await screen.findByTestId('agent-data-terminal-toggle'))
            await userEvent.click(screen.getByTestId('agent-data-terminal-confirm'))
            expect(bridge.setTerminalSwitch).toHaveBeenCalledWith(true)
            await act(async () => finish(ON))

            await waitFor(() => expect(toggle()).toHaveAttribute('aria-checked', 'true'))
            const card = screen.getByTestId('agent-data-terminal')
            expect(screen.queryByTestId('agent-data-terminal-dialog')).not.toBeInTheDocument()
            const lines = within(card).getByTestId('agent-data-terminal-lines')
            expect(within(card).getByTestId('agent-data-terminal-copied')).toHaveTextContent(/^Copied Dec 21, 2026/)
            expect(lines).toHaveTextContent('Add these to your shell, or let the Mac app add them:')
            expect(lines).toHaveTextContent(TERMINAL_SWITCH_OFF.lines[0])
            expect(lines).toHaveTextContent(TERMINAL_SWITCH_OFF.lines[1])
            expect(within(card).getByTestId('agent-data-terminal-live')).toHaveTextContent("New Terminal sessions are indexed as they're saved.")
            expect(within(card).getByTestId('agent-data-terminal-shell-add')).toHaveTextContent('Add to ~/.zshrc')
            expect(within(card).queryByTestId('agent-data-terminal-in-shell')).not.toBeInTheDocument()

            ;(bridge.addTerminalSwitchToShell as jest.Mock).mockResolvedValue({ ...ON, inShell: true })
            await userEvent.click(within(card).getByTestId('agent-data-terminal-shell-add'))

            await waitFor(() => expect(bridge.addTerminalSwitchToShell).toHaveBeenCalled())
            expect(await within(card).findByTestId('agent-data-terminal-in-shell')).toHaveTextContent('In ~/.zshrc')
            expect(within(card).queryByTestId('agent-data-terminal-shell-add')).not.toBeInTheDocument()

            ;(bridge.removeTerminalSwitchFromShell as jest.Mock).mockResolvedValue(ON)
            await userEvent.click(within(card).getByTestId('agent-data-terminal-shell-remove'))

            await waitFor(() => expect(bridge.removeTerminalSwitchFromShell).toHaveBeenCalled())
            expect(await within(card).findByTestId('agent-data-terminal-shell-add')).toBeInTheDocument()
            expect(within(card).queryByTestId('agent-data-terminal-in-shell')).not.toBeInTheDocument()
        })

        test('while the folders are copied the card says so and the switch is held', async () => {
            let finish: (state: MacTerminalSwitchState) => void = () => {}
            const bridge = install({
                setTerminalSwitch: jest.fn().mockReturnValue(new Promise<MacTerminalSwitchState>(resolve => { finish = resolve })),
            })
            renderSettingsPage(<AgentDataSettings />)

            await userEvent.click(await screen.findByTestId('agent-data-terminal-toggle'))
            await userEvent.click(screen.getByTestId('agent-data-terminal-confirm'))

            expect(await screen.findByTestId('agent-data-terminal-copying')).toHaveTextContent('Copying…')
            expect(toggle()).toBeDisabled()
            expect(bridge.setTerminalSwitch).toHaveBeenCalledWith(true)

            await act(async () => finish(ON))

            await waitFor(() => expect(screen.queryByTestId('agent-data-terminal-copying')).not.toBeInTheDocument())
            expect(toggle()).toHaveAttribute('aria-checked', 'true')
            expect(toggle()).toBeEnabled()
        })

        test('turning it off asks nothing, says the copies stay, and still offers to take the lines out of the shell file', async () => {
            const bridge = install({
                terminalSwitch: jest.fn().mockResolvedValue({ ...ON, inShell: true }),
                setTerminalSwitch: jest.fn().mockResolvedValue({ ...TERMINAL_SWITCH_OFF, copiedAt: ON.copiedAt, inShell: true }),
            })
            renderSettingsPage(<AgentDataSettings />)

            const card = await screen.findByTestId('agent-data-terminal')
            expect(toggle()).toHaveAttribute('aria-checked', 'true')

            await userEvent.click(toggle())

            expect(screen.queryByTestId('agent-data-terminal-dialog')).not.toBeInTheDocument()
            await waitFor(() => expect(bridge.setTerminalSwitch).toHaveBeenCalledWith(false))
            await waitFor(() => expect(showToast).toHaveBeenCalledWith('Terminal switch off. The copies stay in the agent data folder.'))
            await waitFor(() => expect(toggle()).toHaveAttribute('aria-checked', 'false'))
            expect(within(card).queryByTestId('agent-data-terminal-lines')).not.toBeInTheDocument()
            expect(within(card).getByTestId('agent-data-terminal-in-shell')).toHaveTextContent('In ~/.zshrc')
            expect(within(card).getByTestId('agent-data-terminal-shell-remove')).toHaveTextContent('Remove from ~/.zshrc')
        })

        test('Copy puts the two lines on the clipboard', async () => {
            const writeText = jest.fn().mockResolvedValue(undefined)
            Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
            install({ terminalSwitch: jest.fn().mockResolvedValue(ON) })
            renderSettingsPage(<AgentDataSettings />)

            await userEvent.click(await screen.findByTestId('agent-data-terminal-copy'))

            await waitFor(() => expect(writeText).toHaveBeenCalledWith(ON.lines.join('\n')))
            await waitFor(() => expect(showToast).toHaveBeenCalledWith('Lines copied.'))
        })

        test('when the Mac app could not turn it on the standard toast shows and the switch stays off', async () => {
            install({ setTerminalSwitch: jest.fn().mockRejectedValue(new Error('ipc closed')) })
            renderSettingsPage(<AgentDataSettings />)

            await userEvent.click(await screen.findByTestId('agent-data-terminal-toggle'))
            await userEvent.click(screen.getByTestId('agent-data-terminal-confirm'))

            expect(await screen.findByTestId('agent-data-terminal-copying')).toBeInTheDocument()
            await waitFor(() => expect(screen.queryByTestId('agent-data-terminal-copying')).not.toBeInTheDocument())
            expect(showToast).toHaveBeenCalledWith("The Mac app couldn't do that. Please try again.")
            expect(toggle()).toHaveAttribute('aria-checked', 'false')
            expect(toggle()).toBeEnabled()
        })

        test('after the first import the page offers the switch as the next step, and the offer opens the dialog', async () => {
            let finish: (state: MacTerminalSwitchState) => void = () => {}
            const bridge = install({
                importStatus: jest.fn().mockResolvedValueOnce(IDLE).mockResolvedValue({ ...IDLE, lastSummaries: [FIRST_IMPORT] }),
                setTerminalSwitch: jest.fn().mockReturnValue(new Promise<MacTerminalSwitchState>(resolve => { finish = resolve })),
            })
            renderSettingsPage(<AgentDataSettings />)

            await screen.findByTestId('agent-data-terminal')
            expect(screen.queryByTestId('agent-data-next-step')).not.toBeInTheDocument()

            await userEvent.click(screen.getByTestId('agent-data-import-claude-code'))

            const callout = await screen.findByTestId('agent-data-next-step')
            expect(callout).toHaveTextContent('Keep new Terminal sessions here too')
            expect(bridge.importAgentData).toHaveBeenCalledWith(['claude-code'])

            await userEvent.click(within(callout).getByTestId('agent-data-next-step-open'))

            expect(screen.getByTestId('agent-data-terminal-dialog')).toBeInTheDocument()
            await userEvent.click(screen.getByTestId('agent-data-terminal-confirm'))
            expect(bridge.setTerminalSwitch).toHaveBeenCalledWith(true)
            await act(async () => finish(ON))

            await waitFor(() => expect(screen.queryByTestId('agent-data-next-step')).not.toBeInTheDocument())
            expect(toggle()).toHaveAttribute('aria-checked', 'true')
        })

        test('the offer can be put away for the page session', async () => {
            install({
                importStatus: jest.fn().mockResolvedValueOnce(IDLE).mockResolvedValue({ ...IDLE, lastSummaries: [FIRST_IMPORT] }),
            })
            renderSettingsPage(<AgentDataSettings />)

            await userEvent.click(await screen.findByTestId('agent-data-import-claude-code'))
            const callout = await screen.findByTestId('agent-data-next-step')

            await userEvent.click(within(callout).getByTestId('agent-data-next-step-dismiss'))

            expect(screen.queryByTestId('agent-data-next-step')).not.toBeInTheDocument()

            await userEvent.click(screen.getByTestId('agent-data-import-opencode'))

            await waitFor(() => expect(screen.getByTestId('agent-data-import-opencode')).toBeEnabled())
            expect(screen.queryByTestId('agent-data-next-step')).not.toBeInTheDocument()
        })

        test('no offer when an import had already been recorded when the page loaded', async () => {
            const bridge = install({ importStatus: jest.fn().mockResolvedValue({ ...IDLE, lastSummaries: [FIRST_IMPORT] }) })
            renderSettingsPage(<AgentDataSettings />)

            await userEvent.click(await screen.findByTestId('agent-data-import-claude-code'))

            await waitFor(() => expect(bridge.agentDataSources).toHaveBeenCalledTimes(2))
            await waitFor(() => expect(screen.getByTestId('agent-data-import-claude-code')).toBeEnabled())
            expect(screen.queryByTestId('agent-data-next-step')).not.toBeInTheDocument()
        })

        test('no offer when the switch is already on', async () => {
            const bridge = install({
                terminalSwitch: jest.fn().mockResolvedValue(ON),
                importStatus: jest.fn().mockResolvedValueOnce(IDLE).mockResolvedValue({ ...IDLE, lastSummaries: [FIRST_IMPORT] }),
            })
            renderSettingsPage(<AgentDataSettings />)

            await userEvent.click(await screen.findByTestId('agent-data-import-claude-code'))

            await waitFor(() => expect(bridge.agentDataSources).toHaveBeenCalledTimes(2))
            await waitFor(() => expect(screen.getByTestId('agent-data-import-claude-code')).toBeEnabled())
            expect(screen.queryByTestId('agent-data-next-step')).not.toBeInTheDocument()
        })

        test('a Mac app without the switch shows no card', async () => {
            install({ terminalSwitch: undefined })
            renderSettingsPage(<AgentDataSettings />)

            await screen.findByTestId('agent-data-sources')
            expect(screen.queryByTestId('agent-data-terminal')).not.toBeInTheDocument()
        })
    })
})
