import React from 'react'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { CodingPermissionsSettings } from './CodingPermissionsSettings'
import { useAuth } from '../../../../context/AuthContext'
import { useToast } from '../../../../context/ToastContext'
import {
    clearCodingPreference,
    listCodingPreferences,
    saveCodingPreference,
} from '../../../../services/codingPreferencesService'
import { listConnectors } from '../../../../services/connectorsService'
import { installAgentDataBridge, removeMacBridge, renderSettingsPage } from '../../settingsTestUtils'

jest.mock('../../../../context/AuthContext')
jest.mock('../../../../context/ToastContext')
jest.mock('../../../../services/codingPreferencesService', () => ({
    ...jest.requireActual('../../../../services/codingPreferencesService'),
    listCodingPreferences: jest.fn(),
    saveCodingPreference: jest.fn(),
    clearCodingPreference: jest.fn(),
}))
jest.mock('../../../../services/connectorsService', () => ({
    listConnectors: jest.fn(),
}))

const mockUseAuth = useAuth as jest.Mock
const mockUseToast = useToast as jest.Mock
const mockList = listCodingPreferences as jest.Mock
const mockSave = saveCodingPreference as jest.Mock
const mockClear = clearCodingPreference as jest.Mock
const mockConnectors = listConnectors as jest.Mock

const FIX_THE_BUILD = {
    scope: 'chat',
    id: 'C1',
    level: 'edit',
    setBy: 'CU-A',
    setAt: '2026-12-12T10:00:00Z',
    name: 'Fix the build',
    mcpServers: [{ kind: 'connector', id: 'mcp-github' }, { kind: 'local', id: 'lms_3f2a9c' }],
}
const UNTITLED_CHAT = {
    scope: 'chat',
    id: '1a2b3c4d5e6f',
    level: 'edit_and_run',
    setBy: 'CU-A',
    setAt: '2026-12-13T08:00:00Z',
    name: null,
    mcpServers: [],
}
const WEBSITE = {
    scope: 'project',
    id: 'P1',
    level: 'read',
    setBy: 'CU-A',
    setAt: '2026-12-11T09:00:00Z',
    name: 'Website',
    mcpServers: [],
}
const REVIEWER = {
    scope: 'agent',
    id: 'G1',
    level: 'read',
    setBy: 'CU-A',
    setAt: '2026-12-10T09:00:00Z',
    name: 'Reviewer',
    mcpServers: [],
}

const CONNECTORS = [
    { id: 'mcp-github', kind: 'mcp', label: 'GitHub', ref: 'https://api.githubcopilot.com/mcp/', toolCount: 4, credentialRef: 'GITHUB' },
    { id: 'api-example', kind: 'openapi', label: 'Example API', ref: 'https://api.example.com/openapi.json', toolCount: 2, credentialRef: '' },
    { id: 'lms_3f2a9c', kind: 'local', label: 'Playwright', ref: 'npx -y @playwright/mcp@latest', toolCount: 2, credentialRef: '' },
    { id: 'lms_9d8e7f', kind: 'local', label: 'Files', ref: 'files-mcp', toolCount: 0, credentialRef: '' },
]

const row = (scope: string, id: string) => screen.getByTestId(`coding-preference-${scope}-${id}`)

describe('CodingPermissionsSettings', () => {
    const getAccessTokenSilently = jest.fn()
    const showToast = jest.fn()

    beforeEach(() => {
        jest.clearAllMocks()
        getAccessTokenSilently.mockResolvedValue('test-token')
        mockUseAuth.mockReturnValue({ customerId: 'CU-A', isAuthenticated: true, getAccessTokenSilently })
        mockUseToast.mockReturnValue({ showToast })
        mockList.mockResolvedValue({ preferences: [WEBSITE, FIX_THE_BUILD, REVIEWER, UNTITLED_CHAT] })
        mockConnectors.mockResolvedValue({ connectors: CONNECTORS })
        mockSave.mockImplementation(async (_token: string, scope: string, id: string, body: any) => ({
            scope,
            id,
            setBy: 'CU-A',
            setAt: '2026-12-21T10:00:00Z',
            name: null,
            mcpServers: body.mcpServers ?? [],
            level: body.level,
        }))
        mockClear.mockResolvedValue(undefined)
    })

    test('lists them by Projects, Chats and Agents, newest first, with a name for an untitled one', async () => {
        renderSettingsPage(<CodingPermissionsSettings />)

        await screen.findByTestId('coding-group-project')
        expect(screen.getByRole('heading', { level: 1, name: 'Coding permissions' })).toBeInTheDocument()
        expect(screen.getAllByText('4 saved').length).toBeGreaterThan(0)

        const cards = ['project', 'chat', 'agent'].map(scope => screen.getByTestId(`coding-group-${scope}`))
        expect(cards.map(card => within(card).getByRole('heading').textContent)).toEqual(['Projects', 'Chats', 'Agents'])

        const chats = within(screen.getByTestId('coding-group-chat')).getAllByTestId(/^coding-preference-/)
        expect(chats.map(chat => chat.getAttribute('data-testid'))).toEqual([
            'coding-preference-chat-1a2b3c4d5e6f',
            'coding-preference-chat-C1',
        ])
        expect(row('chat', '1a2b3c4d5e6f')).toHaveTextContent('Untitled chat 1a2b3c4d')
        expect(row('chat', 'C1')).toHaveTextContent('Fix the build')
        expect(row('chat', 'C1')).toHaveTextContent('Set Dec 12, 2026')
    })

    test('shows each level with the Mac app\'s words, and the servers it allows', async () => {
        renderSettingsPage(<CodingPermissionsSettings />)
        await screen.findByTestId('coding-group-chat')

        const level = screen.getByTestId('coding-level-chat-C1') as HTMLSelectElement
        expect(Array.from(level.options).map(option => option.textContent)).toEqual(
            expect.arrayContaining(['Read only', 'Edit files', 'Edit files and run commands'])
        )
        expect(level).toHaveValue('edit')
        expect(screen.getByTestId('coding-servers-chat-C1')).toHaveTextContent('MCP servers: GitHub, Playwright')
        expect(screen.getByTestId('coding-servers-project-P1')).toHaveTextContent('No MCP servers')
    })

    test('changing the level saves it alone, so the servers are kept', async () => {
        renderSettingsPage(<CodingPermissionsSettings />)
        await screen.findByTestId('coding-group-chat')

        await userEvent.selectOptions(screen.getByTestId('coding-level-chat-C1'), 'edit_and_run')

        await waitFor(() => expect(mockSave).toHaveBeenCalledWith('test-token', 'chat', 'C1', { level: 'edit_and_run', mcpServers: undefined }))
        expect(JSON.stringify(mockSave.mock.calls[0][3])).toBe('{"level":"edit_and_run"}')
        await waitFor(() => expect(showToast).toHaveBeenCalledWith('Saved.'))
        expect(screen.getByTestId('coding-level-chat-C1')).toHaveValue('edit_and_run')
        expect(row('chat', 'C1')).toHaveTextContent('Fix the build')
    })

    test('changing the servers: none allowed by default, MCP connectors and local servers offered', async () => {
        renderSettingsPage(<CodingPermissionsSettings />)
        await screen.findByTestId('coding-group-project')

        await userEvent.click(screen.getByTestId('coding-change-servers-project-P1'))

        const dialog = within(screen.getByTestId('coding-servers-dialog'))
        expect(screen.getByText('MCP servers for Website')).toBeInTheDocument()
        expect(dialog.queryByText('Example API')).not.toBeInTheDocument()
        for (const id of ['coding-server-connector-mcp-github', 'coding-server-local-lms_3f2a9c', 'coding-server-local-lms_9d8e7f']) {
            expect(dialog.getByTestId(id)).toHaveAttribute('aria-checked', 'false')
        }

        await userEvent.click(dialog.getByTestId('coding-server-local-lms_9d8e7f'))
        await userEvent.click(dialog.getByTestId('coding-server-connector-mcp-github'))
        await userEvent.click(screen.getByTestId('coding-servers-save'))

        await waitFor(() => expect(mockSave).toHaveBeenCalledWith('test-token', 'project', 'P1', {
            level: 'read',
            mcpServers: [{ kind: 'connector', id: 'mcp-github' }, { kind: 'local', id: 'lms_9d8e7f' }],
        }))
        await waitFor(() => expect(screen.queryByTestId('coding-servers-dialog')).not.toBeInTheDocument())
        expect(screen.getByTestId('coding-servers-project-P1')).toHaveTextContent('MCP servers: GitHub, Files')
    })

    test('the dialog ticks the allowed servers, and unticking one saves the rest', async () => {
        renderSettingsPage(<CodingPermissionsSettings />)
        await screen.findByTestId('coding-group-chat')

        await userEvent.click(screen.getByTestId('coding-change-servers-chat-C1'))
        const dialog = within(screen.getByTestId('coding-servers-dialog'))
        expect(dialog.getByTestId('coding-server-connector-mcp-github')).toHaveAttribute('aria-checked', 'true')
        expect(dialog.getByTestId('coding-server-local-lms_3f2a9c')).toHaveAttribute('aria-checked', 'true')

        await userEvent.click(dialog.getByTestId('coding-server-connector-mcp-github'))
        await userEvent.click(screen.getByTestId('coding-servers-save'))

        await waitFor(() => expect(mockSave).toHaveBeenCalledWith('test-token', 'chat', 'C1', {
            level: 'edit',
            mcpServers: [{ kind: 'local', id: 'lms_3f2a9c' }],
        }))
    })

    test('a server removed since is neither shown nor sent back', async () => {
        mockList.mockResolvedValue({
            preferences: [{ ...WEBSITE, mcpServers: [{ kind: 'local', id: 'lms_gone' }, { kind: 'connector', id: 'mcp-github' }] }],
        })
        renderSettingsPage(<CodingPermissionsSettings />)
        await screen.findByTestId('coding-group-project')

        expect(screen.getByTestId('coding-servers-project-P1')).toHaveTextContent('MCP servers: GitHub')
        await userEvent.click(screen.getByTestId('coding-change-servers-project-P1'))
        await userEvent.click(screen.getByTestId('coding-servers-save'))

        await waitFor(() => expect(mockSave).toHaveBeenCalledWith('test-token', 'project', 'P1', {
            level: 'read',
            mcpServers: [{ kind: 'connector', id: 'mcp-github' }],
        }))
    })

    test('with no MCP servers the dialog points to Connectors', async () => {
        mockConnectors.mockResolvedValue({ connectors: [CONNECTORS[1]] })
        renderSettingsPage(<CodingPermissionsSettings />)
        await screen.findByTestId('coding-group-project')

        await userEvent.click(screen.getByTestId('coding-change-servers-project-P1'))

        expect(screen.getByText('You have no MCP servers yet.')).toBeInTheDocument()
        expect(screen.getByRole('link', { name: 'Open Connectors' })).toHaveAttribute('href', '/settings/connectors/connectors')
        expect(screen.getByTestId('coding-servers-save')).toBeDisabled()
    })

    test('clearing one removes it from the list', async () => {
        renderSettingsPage(<CodingPermissionsSettings />)
        await screen.findByTestId('coding-group-agent')

        await userEvent.click(screen.getByTestId('coding-clear-agent-G1'))

        await waitFor(() => expect(mockClear).toHaveBeenCalledWith('test-token', 'agent', 'G1'))
        await waitFor(() => expect(screen.queryByTestId('coding-group-agent')).not.toBeInTheDocument())
        expect(showToast).toHaveBeenCalledWith('Cleared.')
        expect(screen.getAllByText('3 saved').length).toBeGreaterThan(0)
    })

    test('a failed save or clear says so and keeps the row', async () => {
        mockSave.mockRejectedValue(new Error("There's no MCP server 'lms_x' in your account."))
        mockClear.mockRejectedValue(new Error(''))
        renderSettingsPage(<CodingPermissionsSettings />)
        await screen.findByTestId('coding-group-project')

        await userEvent.selectOptions(screen.getByTestId('coding-level-project-P1'), 'edit')
        await waitFor(() => expect(showToast).toHaveBeenCalledWith("There's no MCP server 'lms_x' in your account."))

        await userEvent.click(screen.getByTestId('coding-clear-project-P1'))
        await waitFor(() => expect(showToast).toHaveBeenCalledWith("Couldn't clear it. Please try again."))
        expect(row('project', 'P1')).toBeInTheDocument()
    })

    test('says when nothing is saved yet', async () => {
        mockList.mockResolvedValue({ preferences: [] })
        renderSettingsPage(<CodingPermissionsSettings />)

        expect(await screen.findByTestId('coding-permissions-empty')).toHaveTextContent(
            'Nothing saved yet. The Mac app asks before a run.'
        )
        expect(screen.queryByTestId(/^coding-group-/)).not.toBeInTheDocument()
    })

    test('says when they could not be loaded, and tries again', async () => {
        mockList.mockRejectedValueOnce(new Error('Get coding preferences failed: 500'))
        renderSettingsPage(<CodingPermissionsSettings />)

        expect(await screen.findByTestId('coding-permissions-error')).toHaveTextContent("Couldn't load your coding permissions.")

        await userEvent.click(screen.getByTestId('coding-permissions-retry'))

        expect(await screen.findByTestId('coding-group-project')).toBeInTheDocument()
        expect(mockList).toHaveBeenCalledTimes(2)
    })

    test('the knowledge strip explains the page', async () => {
        renderSettingsPage(<CodingPermissionsSettings />)
        await screen.findByTestId('coding-group-project')

        expect(screen.getByText('Which one counts')).toBeInTheDocument()
        expect(screen.getByText(/A chat's choice comes before its project's/)).toBeInTheDocument()
    })

    describe('the recall switch (UA-477)', () => {
        afterEach(() => removeMacBridge())
        const SITE = { name: 'site', folder: '/Users/someone/site', exists: true }
        const DOCS = { name: 'docs', folder: '/Users/someone/docs', exists: true }
        const setting = (on: boolean, override: boolean | null = null) => ({ on, default: on, override })

        test('is not shown in a Mac app without it', async () => {
            installAgentDataBridge()
            renderSettingsPage(<CodingPermissionsSettings />)
            await screen.findByTestId('coding-group-chat')
            expect(screen.queryByTestId('coding-recall')).not.toBeInTheDocument()
        })

        test('shows the default and each folder, and sets either through the Mac app', async () => {
            const recallSetting = jest.fn(async (folder?: string | null) => (folder === DOCS.folder ? { on: false, default: true, override: false } : setting(true)))
            const setRecallSetting = jest.fn(async (folder: string | null, on: boolean | null) => ({ on: on ?? true, default: folder === null ? on ?? true : true, override: folder === null ? null : on }))
            const bridge = installAgentDataBridge({
                folders: jest.fn().mockResolvedValue([SITE, DOCS]),
                recallSetting: recallSetting as never,
                setRecallSetting: setRecallSetting as never,
            })
            renderSettingsPage(<CodingPermissionsSettings />)
            const card = await screen.findByTestId('coding-recall')
            expect(card).toHaveTextContent('Let runs search past work')
            expect(card).toHaveTextContent('context only')
            await waitFor(() => expect(within(card).getByTestId('coding-recall-folder-docs')).toBeInTheDocument())
            expect(within(card).getByTestId('coding-recall-toggle')).toBeChecked()
            expect(within(card).getByTestId('coding-recall-folder-site')).toBeChecked()
            expect(within(card).getByTestId('coding-recall-folder-docs')).not.toBeChecked()
            expect(card).toHaveTextContent('/Users/someone/docs')
            expect(bridge.recallSetting).toHaveBeenCalledWith(null)
            expect(bridge.recallSetting).toHaveBeenCalledWith('/Users/someone/site')

            await userEvent.click(within(card).getByTestId('coding-recall-toggle'))
            await waitFor(() => expect(setRecallSetting).toHaveBeenCalledWith(null, false))
            await waitFor(() => expect(within(card).getByTestId('coding-recall-toggle')).not.toBeChecked())
            // The folder without a switch of its own follows the default; the one switched off stays off
            expect(within(card).getByTestId('coding-recall-folder-site')).not.toBeChecked()
            expect(within(card).getByTestId('coding-recall-folder-docs')).not.toBeChecked()
            expect(showToast).toHaveBeenCalledWith('Runs no longer search past work')

            await userEvent.click(within(card).getByTestId('coding-recall-folder-docs'))
            await waitFor(() => expect(setRecallSetting).toHaveBeenLastCalledWith('/Users/someone/docs', true))
            await waitFor(() => expect(within(card).getByTestId('coding-recall-folder-docs')).toBeChecked())
            expect(showToast).toHaveBeenLastCalledWith('Runs can now search past work')
        })

        test('a failed change says so', async () => {
            installAgentDataBridge({
                folders: jest.fn().mockResolvedValue([]),
                recallSetting: jest.fn().mockResolvedValue(setting(true)) as never,
                setRecallSetting: jest.fn().mockRejectedValue(new Error('Not a folder on this Mac.')) as never,
            })
            renderSettingsPage(<CodingPermissionsSettings />)
            const card = await screen.findByTestId('coding-recall')
            await userEvent.click(within(card).getByTestId('coding-recall-toggle'))
            await waitFor(() => expect(showToast).toHaveBeenCalledWith('Not a folder on this Mac.'))
            expect(within(card).getByTestId('coding-recall-toggle')).toBeChecked()
        })
    })

    describe('the review switch (UA-404)', () => {
        afterEach(() => removeMacBridge())

        test('is not shown outside the Mac app', async () => {
            renderSettingsPage(<CodingPermissionsSettings />)
            await screen.findByTestId('coding-group-chat')
            expect(screen.queryByTestId('coding-review')).not.toBeInTheDocument()
        })

        test('shows the Mac app\'s setting with where the usage happens, and turns it on and off', async () => {
            const bridge = installAgentDataBridge({ reviewRuns: jest.fn().mockResolvedValue(false) })
            renderSettingsPage(<CodingPermissionsSettings />)
            const card = await screen.findByTestId('coding-review')
            expect(card).toHaveTextContent('Review each run for learnings')
            expect(screen.getByTestId('coding-review-usage')).toHaveTextContent("on its subscription or API key. Nothing is billed through Unbiase AI.")
            const toggle = within(card).getByRole('switch')
            expect(toggle).not.toBeChecked()

            await userEvent.click(toggle)
            await waitFor(() => expect(bridge.setReviewRuns).toHaveBeenCalledWith(true))
            await waitFor(() => expect(within(card).getByRole('switch')).toBeChecked())
            expect(showToast).toHaveBeenCalledWith('Each run is now reviewed for learnings')

            await userEvent.click(within(card).getByRole('switch'))
            await waitFor(() => expect(bridge.setReviewRuns).toHaveBeenLastCalledWith(false))
            expect(showToast).toHaveBeenLastCalledWith('Runs are no longer reviewed')
        })
    })
})
