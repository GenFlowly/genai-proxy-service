import React from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ToolsSettings } from './ToolsSettings'
import { useAuth } from '../../../context/AuthContext'
import { useToast } from '../../../context/ToastContext'
import {
    deleteCustomerTool,
    dryRunCustomerTool,
    getCustomerTool,
    getToolCredentialStatuses,
    listCustomerTools,
    saveCustomerTool,
    storeToolCredentials,
} from '../../../services/customerToolsService'
import { ServerMessageError } from '../../../utils/serverMessage'

jest.mock('../../../context/AuthContext')
jest.mock('../../../context/ToastContext')
// The network calls are mocked, but the pure helpers — masking above all —
// stay real: they are the thing the panel's safety rests on.
jest.mock('../../../services/customerToolsService', () => ({
    ...jest.requireActual('../../../services/customerToolsService'),
    listCustomerTools: jest.fn(),
    getCustomerTool: jest.fn(),
    saveCustomerTool: jest.fn(),
    deleteCustomerTool: jest.fn(),
    dryRunCustomerTool: jest.fn(),
    getToolCredentialStatuses: jest.fn(),
    storeToolCredentials: jest.fn(),
    deleteToolCredentials: jest.fn(),
}))
// Render library inputs/buttons as native elements so the form is inspectable
jest.mock('@genflowly/component-library', () => ({
    InputTextWithHint: ({ hint, value, onChange, placeholder, disabled }: any) => (
        <label>
            {hint}
            <input
                value={value}
                onChange={onChange}
                placeholder={placeholder}
                disabled={disabled}
            />
        </label>
    ),
    InputSelectWithHint: ({ hint, value, onChange, options, 'data-testid': testId }: any) => (
        <select
            aria-label={hint}
            data-testid={testId}
            value={value}
            onChange={(e) => onChange(e.target.value)}
        >
            {options.map((option: any) => (
                <option key={option.value} value={option.value}>
                    {option.label}
                </option>
            ))}
        </select>
    ),
    PillButton: ({ onClick, label, disabled, 'data-testid': testId }: any) => (
        <button onClick={onClick} disabled={disabled} data-testid={testId}>
            {label}
        </button>
    ),
    CredentialCard: ({ label, pills, message, children, 'data-testid': testId }: any) => (
        <div data-testid={testId}>
            <span>{label}</span>
            {pills}
            {children}
            {message && <span>{message}</span>}
        </div>
    ),
    CredentialStatusPill: ({ children, 'data-testid': testId }: any) => (
        <span data-testid={testId}>{children}</span>
    ),
}))

const mockUseAuth = useAuth as jest.Mock
const mockUseToast = useToast as jest.Mock
const mockList = listCustomerTools as jest.Mock
const mockGet = getCustomerTool as jest.Mock
const mockSave = saveCustomerTool as jest.Mock
const mockDelete = deleteCustomerTool as jest.Mock
const mockDryRun = dryRunCustomerTool as jest.Mock
const mockCredentialStatuses = getToolCredentialStatuses as jest.Mock
const mockStoreCredentials = storeToolCredentials as jest.Mock

const SECRET = 'sk-live-super-secret'

const CREATE_ISSUE = {
    name: 'create_issue',
    description: 'Create an issue in our tracker and return its identifier.',
    parameters: JSON.stringify({
        type: 'object',
        properties: { title: { type: 'string', description: 'Issue title' } },
        required: ['title'],
    }),
    provider: 'http',
    request: JSON.stringify({
        method: 'POST',
        url: 'https://api.example.com/v1/issues',
        headers: {
            Authorization: 'Bearer {{credential.api_key}}',
            'Content-Type': 'application/json',
        },
        query: {},
        body: { title: '{{args.title}}' },
        bodyType: 'json',
    }),
    credentialRef: 'create_issue',
    responseTransform: JSON.stringify({ mode: 'json_path', path: 'identifier', maxChars: 8000 }),
    status: 'active',
    version: 3,
    origin: 'manual',
    originRef: '',
    lastDryRunAt: '2026-03-01T10:00:00Z',
    createdAt: '2026-02-01T10:00:00Z',
    updatedAt: '2026-03-01T10:00:00Z',
}

const LOOKUP_ORDER = {
    ...CREATE_ISSUE,
    name: 'lookup_order',
    description: 'Look up an order by its number.',
    credentialRef: '',
    status: 'draft',
    lastDryRunAt: '',
}

const DRY_RUN_OK = {
    ok: true,
    request: {
        method: 'POST',
        url: 'https://api.example.com/v1/issues',
        headers: {
            // As actually sent: the resolved secret must never reach the panel
            Authorization: `Bearer ${SECRET}`,
            'Content-Type': 'application/json',
        },
        query: {},
        body: { title: 'Printer on fire' },
    },
    response: {
        status_code: 201,
        body: '{"identifier":"ISS-42","title":"Printer on fire"}',
        truncated: false,
    },
    model_sees: 'ISS-42',
}

describe('ToolsSettings', () => {
    const mockShowToast = jest.fn()
    const mockGetAccessTokenSilently = jest.fn()

    beforeEach(() => {
        jest.clearAllMocks()
        mockGetAccessTokenSilently.mockResolvedValue('test-token')
        mockUseToast.mockReturnValue({ showToast: mockShowToast })
        mockUseAuth.mockReturnValue({
            customerId: 'cust-123',
            isAuthenticated: true,
            getAccessTokenSilently: mockGetAccessTokenSilently,
        })
        mockList.mockResolvedValue({ tools: [] })
        mockCredentialStatuses.mockResolvedValue({ toolCredentialStatuses: [] })
    })

    test('renders the empty state', async () => {
        render(<ToolsSettings />)

        await waitFor(() => {
            expect(screen.getByText('No tools yet.')).toBeInTheDocument()
        })
        expect(mockList).toHaveBeenCalledWith('test-token')
    })

    test('lists tools with their status and whether a secret is connected', async () => {
        mockList.mockResolvedValue({ tools: [CREATE_ISSUE, LOOKUP_ORDER] })
        mockCredentialStatuses.mockResolvedValue({
            toolCredentialStatuses: [
                { toolType: 'create_issue', authType: 'api_key', connected: true },
            ],
        })

        render(<ToolsSettings />)

        await waitFor(() => {
            expect(screen.getByTestId('tool-row-create_issue')).toBeInTheDocument()
        })

        const activeRow = within(screen.getByTestId('tool-row-create_issue'))
        expect(activeRow.getByText('On')).toBeInTheDocument()
        expect(activeRow.getByText('Secret saved')).toBeInTheDocument()

        const draftRow = within(screen.getByTestId('tool-row-lookup_order'))
        expect(draftRow.getByText('Draft')).toBeInTheDocument()
        expect(draftRow.getByText('No secret')).toBeInTheDocument()
    })

    test('a row says whether its key is saved, is for another address, or goes nowhere', async () => {
        mockList.mockResolvedValue({ tools: [CREATE_ISSUE] })
        // `connected` is about every tool that uses the key, the addresses about this one
        for (const [addresses, connected, shown] of [
            [['https://api.example.com'], true, 'Secret saved'],
            [['https://api.example.com'], false, 'Secret saved'],
            [['https://other.example.com'], true, 'Its key is for another address'],
            [['https://other.example.com'], false, 'Its key is for another address'],
            [[], false, 'No secret'],
            [null, true, 'Secret saved'],
            [null, false, 'No secret'],
        ] as const) {
            mockCredentialStatuses.mockResolvedValue({
                toolCredentialStatuses: [{ toolType: 'create_issue', authType: 'api_key', connected, addresses }],
            })
            const { unmount } = render(<ToolsSettings />)
            const row = within(await screen.findByTestId('tool-row-create_issue'))
            expect(row.getByText(shown)).toBeInTheDocument()
            unmount()
        }
    })

    test('does not load anything when unauthenticated', () => {
        mockUseAuth.mockReturnValue({
            customerId: null,
            isAuthenticated: false,
            getAccessTokenSilently: mockGetAccessTokenSilently,
        })

        render(<ToolsSettings />)

        expect(mockList).not.toHaveBeenCalled()
    })

    test('shows a toast when the list cannot be loaded', async () => {
        mockList.mockRejectedValue(new Error('load failed'))

        render(<ToolsSettings />)

        await waitFor(() => {
            expect(mockShowToast).toHaveBeenCalledWith('load failed')
        })
    })

    test('rejects a bad tool name before saving', async () => {
        render(<ToolsSettings />)
        await waitFor(() => expect(screen.getByTestId('add-tool')).toBeInTheDocument())

        await userEvent.click(screen.getByTestId('add-tool'))
        await userEvent.type(screen.getByPlaceholderText('e.g. create_issue'), 'Create Issue!')
        await userEvent.click(screen.getByTestId('save-tool'))

        await waitFor(() => {
            expect(screen.getByTestId('tool-name-error')).toHaveTextContent(
                'Use 3 to 64 characters: lowercase letters, numbers and underscores, starting with a letter.'
            )
        })
        expect(mockSave).not.toHaveBeenCalled()
        expect(mockShowToast).toHaveBeenCalledWith('Some fields still need fixing.')
    })

    test('rejects a name the platform already owns', async () => {
        render(<ToolsSettings />)
        await waitFor(() => expect(screen.getByTestId('add-tool')).toBeInTheDocument())

        await userEvent.click(screen.getByTestId('add-tool'))
        await userEvent.type(screen.getByPlaceholderText('e.g. create_issue'), 'web_search')
        await userEvent.click(screen.getByTestId('save-tool'))

        await waitFor(() => {
            expect(screen.getByTestId('tool-name-error')).toHaveTextContent('built-in tool')
        })
        expect(mockSave).not.toHaveBeenCalled()
    })

    test("a tool's key is saved for the address of its call (UA-810)", async () => {
        mockList.mockResolvedValue({ tools: [CREATE_ISSUE] })
        mockStoreCredentials.mockResolvedValue({})
        render(<ToolsSettings />)
        await userEvent.click(await screen.findByTestId('edit-tool-create_issue'))
        // The address stands beside the field the key is typed into
        expect(screen.getByTestId('credential-address')).toHaveTextContent('What you type here is sent only to api.example.com.')
        await userEvent.type(screen.getByTestId('credential-value-api_key'), SECRET)
        await userEvent.click(screen.getByTestId('save-credential'))

        await waitFor(() => expect(mockStoreCredentials).toHaveBeenCalledWith('test-token', {
            toolType: 'create_issue', authType: 'api_key', credentials: { api_key: SECRET }, addresses: ['https://api.example.com/v1/issues'],
        }, 'cust-123'))
    })

    test("a tool's key that was changed elsewhere stays, and the list is loaded again", async () => {
        mockList.mockResolvedValue({ tools: [CREATE_ISSUE] })
        mockStoreCredentials.mockRejectedValue(new ServerMessageError('Another key for RAW_ID', 409, 'KEY_CHANGED_MEANWHILE', { name: 'RAW_ID' }))
        render(<ToolsSettings />)
        await userEvent.click(await screen.findByTestId('edit-tool-create_issue'))
        await userEvent.type(screen.getByTestId('credential-value-api_key'), SECRET)
        await userEvent.click(screen.getByTestId('save-credential'))

        await waitFor(() => expect(mockCredentialStatuses).toHaveBeenCalledTimes(2))
        expect(mockShowToast).toHaveBeenLastCalledWith('The key for create_issue was changed on another device in the meantime, so nothing was replaced. To change it anyway, try again.')
        expect(screen.getByTestId('credential-value-api_key')).toHaveValue(SECRET)
    })

    test('the address beside the key follows the call as it is typed, and is none for one no key goes to', async () => {
        mockList.mockResolvedValue({ tools: [CREATE_ISSUE] })
        render(<ToolsSettings />)
        await userEvent.click(await screen.findByTestId('edit-tool-create_issue'))
        const url = screen.getByDisplayValue('https://api.example.com/v1/issues')
        fireEvent.change(url, { target: { value: ' https://API.other.example.com:8443/v2 ' } })
        expect(screen.getByTestId('credential-address')).toHaveTextContent('sent only to api.other.example.com:8443.')
        fireEvent.change(url, { target: { value: 'http://api.example.com' } })
        expect(screen.queryByTestId('credential-address')).not.toBeInTheDocument()
    })

    test('masks the secret value in the dry-run panel', async () => {
        mockList.mockResolvedValue({ tools: [CREATE_ISSUE] })
        mockSave.mockResolvedValue(CREATE_ISSUE)
        mockGet.mockResolvedValue(CREATE_ISSUE)
        mockDryRun.mockResolvedValue(DRY_RUN_OK)

        render(<ToolsSettings />)
        await waitFor(() => expect(screen.getByTestId('edit-tool-create_issue')).toBeInTheDocument())

        await userEvent.click(screen.getByTestId('edit-tool-create_issue'))
        await userEvent.type(screen.getByTestId('test-value-title'), 'Printer on fire')
        await userEvent.click(screen.getByTestId('dry-run'))

        await waitFor(() => {
            expect(screen.getByTestId('dry-run-panel')).toBeInTheDocument()
        })

        // 1. the outbound request, with the credential blanked out
        const outbound = screen.getByTestId('dry-run-request')
        expect(outbound).toHaveTextContent('Bearer ••••••••')
        expect(outbound.textContent).not.toContain(SECRET)
        expect(outbound).toHaveTextContent('POST https://api.example.com/v1/issues')
        // 2. the raw response
        expect(screen.getByTestId('dry-run-response')).toHaveTextContent('"identifier":"ISS-42"')
        // 3. the exact string the model is handed
        expect(screen.getByTestId('dry-run-model-text')).toHaveTextContent('ISS-42')
        // Nothing anywhere on the page leaks the secret
        expect(document.body.textContent).not.toContain(SECRET)
    })

    test('shows the error the server returns when the dry run cannot be made', async () => {
        mockList.mockResolvedValue({ tools: [CREATE_ISSUE] })
        mockSave.mockResolvedValue(CREATE_ISSUE)
        mockDryRun.mockRejectedValue(new Error('Dry run failed: 404 Not Found'))

        render(<ToolsSettings />)
        await waitFor(() => expect(screen.getByTestId('edit-tool-create_issue')).toBeInTheDocument())

        await userEvent.click(screen.getByTestId('edit-tool-create_issue'))
        await userEvent.click(screen.getByTestId('dry-run'))

        await waitFor(() => {
            expect(screen.getByTestId('dry-run-error')).toHaveTextContent('Dry run failed: 404 Not Found')
        })
        expect(screen.queryByTestId('dry-run-panel')).not.toBeInTheDocument()
        expect(mockSave).not.toHaveBeenCalled()
    })

    describe('a dry run', () => {
        const editedUrl = 'https://api.example.com/v2/issues'

        const editCreateIssueUrl = async () => {
            render(<ToolsSettings />)
            await waitFor(() => expect(screen.getByTestId('edit-tool-create_issue')).toBeInTheDocument())
            await userEvent.click(screen.getByTestId('edit-tool-create_issue'))
            const url = screen.getByPlaceholderText('https://api.example.com/v1/issues')
            await userEvent.clear(url)
            await userEvent.type(url, editedUrl)
        }

        test("of an edit to a tool that's on tests the edit first, then saves it as it was tested, still on", async () => {
            mockList.mockResolvedValue({ tools: [CREATE_ISSUE] })
            mockDryRun.mockResolvedValue(DRY_RUN_OK)
            mockSave.mockImplementation(async (_token: string, payload: any) => ({ ...CREATE_ISSUE, ...payload, version: 4 }))

            await editCreateIssueUrl()
            await userEvent.click(screen.getByTestId('dry-run'))

            await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1))
            const [, name, { tool: tested }] = mockDryRun.mock.calls[0]
            const [, saved] = mockSave.mock.calls[0]
            expect(name).toBe('create_issue')
            expect(JSON.parse(tested.request).url).toBe(editedUrl)
            expect(tested.status).toBe('active')
            expect(saved).toEqual(tested)
            expect(mockDryRun.mock.invocationCallOrder[0]).toBeLessThan(mockSave.mock.invocationCallOrder[0])
            expect(screen.getByTestId('dry-run-panel')).toBeInTheDocument()
            expect(screen.getByTestId('disable-tool')).toBeInTheDocument()
        })

        test("that doesn't pass leaves a saved tool's edit unsaved", async () => {
            mockList.mockResolvedValue({ tools: [CREATE_ISSUE] })
            mockDryRun.mockResolvedValue({ ...DRY_RUN_OK, ok: false, response: { status_code: 500, body: 'boom', truncated: false } })

            await editCreateIssueUrl()
            await userEvent.click(screen.getByTestId('dry-run'))

            await waitFor(() => expect(screen.getByTestId('dry-run-panel')).toBeInTheDocument())
            expect(mockDryRun).toHaveBeenCalledTimes(1)
            expect(mockSave).not.toHaveBeenCalled()
        })

        test('that passes but whose edit then fails to save says so', async () => {
            mockList.mockResolvedValue({ tools: [CREATE_ISSUE] })
            mockDryRun.mockResolvedValue(DRY_RUN_OK)
            mockSave.mockRejectedValue(new Error('save failed'))

            await editCreateIssueUrl()
            await userEvent.click(screen.getByTestId('dry-run'))

            await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('save failed'))
            expect(screen.getByTestId('dry-run-panel')).toBeInTheDocument()
            expect(screen.queryByTestId('dry-run-error')).not.toBeInTheDocument()
        })

        test('of a new tool saves it as a draft first, so the server has a tool to record the run on', async () => {
            const created = { ...LOOKUP_ORDER, name: 'lookup_order', version: 1 }
            mockSave.mockResolvedValue(created)
            mockDryRun.mockResolvedValue(DRY_RUN_OK)
            mockGet.mockResolvedValue({ ...created, lastDryRunAt: '2026-03-02T10:00:00Z' })

            render(<ToolsSettings />)
            await waitFor(() => expect(screen.getByTestId('add-tool')).toBeInTheDocument())
            await userEvent.click(screen.getByTestId('add-tool'))
            await userEvent.type(screen.getByPlaceholderText('e.g. create_issue'), 'lookup_order')
            await userEvent.type(
                screen.getByPlaceholderText('e.g. Create an issue in our tracker and return its identifier.'),
                'Look up an order by its number.'
            )
            await userEvent.type(screen.getByPlaceholderText('https://api.example.com/v1/issues'), 'https://api.example.com/v1/orders')
            await userEvent.click(screen.getByTestId('dry-run'))

            await waitFor(() => expect(mockGet).toHaveBeenCalledWith('test-token', 'lookup_order'))
            const [, saved] = mockSave.mock.calls[0]
            const [, , { tool: tested }] = mockDryRun.mock.calls[0]
            expect(mockSave).toHaveBeenCalledTimes(1)
            expect(saved.status).toBe('draft')
            expect(tested).toEqual(saved)
            expect(mockSave.mock.invocationCallOrder[0]).toBeLessThan(mockDryRun.mock.invocationCallOrder[0])
            await waitFor(() => expect(screen.getByTestId('activate-tool')).toBeEnabled())
        })
    })

    test('deletes a tool after confirmation', async () => {
        mockList.mockResolvedValue({ tools: [CREATE_ISSUE] })
        mockDelete.mockResolvedValue(undefined)
        const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true)

        render(<ToolsSettings />)
        await waitFor(() => expect(screen.getByTestId('delete-tool-create_issue')).toBeInTheDocument())

        await userEvent.click(screen.getByTestId('delete-tool-create_issue'))

        expect(confirmSpy).toHaveBeenCalledWith(
            'Delete the tool "create_issue"? Assistants using it will stop being able to call it.'
        )
        await waitFor(() => {
            expect(mockDelete).toHaveBeenCalledWith('test-token', 'create_issue')
            expect(mockShowToast).toHaveBeenCalledWith('Tool deleted.')
        })
        confirmSpy.mockRestore()
    })

    test('does not delete when the confirmation is declined', async () => {
        mockList.mockResolvedValue({ tools: [CREATE_ISSUE] })
        const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(false)

        render(<ToolsSettings />)
        await waitFor(() => expect(screen.getByTestId('delete-tool-create_issue')).toBeInTheDocument())

        await userEvent.click(screen.getByTestId('delete-tool-create_issue'))

        expect(mockDelete).not.toHaveBeenCalled()
        confirmSpy.mockRestore()
    })

    test('shows a toast when deleting fails', async () => {
        mockList.mockResolvedValue({ tools: [CREATE_ISSUE] })
        mockDelete.mockRejectedValue(new Error('delete failed'))
        const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true)

        render(<ToolsSettings />)
        await waitFor(() => expect(screen.getByTestId('delete-tool-create_issue')).toBeInTheDocument())

        await userEvent.click(screen.getByTestId('delete-tool-create_issue'))

        await waitFor(() => {
            expect(mockShowToast).toHaveBeenCalledWith('delete failed')
        })
        confirmSpy.mockRestore()
    })

    test('a new tool cannot be turned on before a dry run has succeeded', async () => {
        render(<ToolsSettings />)
        await waitFor(() => expect(screen.getByTestId('add-tool')).toBeInTheDocument())

        await userEvent.click(screen.getByTestId('add-tool'))

        expect(screen.getByTestId('activate-tool')).toBeDisabled()
        expect(
            screen.getByText('A tool can be turned on once a dry run has succeeded.')
        ).toBeInTheDocument()
    })

    describe('an MCP connector', () => {
        const DEEPWIKI = {
            ...LOOKUP_ORDER,
            name: 'deepwiki',
            description: 'The DeepWiki tools, from the MCP server at mcp.deepwiki.com.',
            parameters: '',
            provider: 'mcp',
            request: JSON.stringify({ url: 'https://mcp.deepwiki.com/mcp', headers: {} }),
            credentialRef: '',
            responseTransform: '',
            discoveredTools: JSON.stringify([
                { name: 'read_wiki_structure', description: 'List the pages of a repo.' },
                { name: 'ask_question', description: 'Ask about a repo.' },
            ]),
            status: 'draft',
            lastDryRunAt: '',
            origin: 'manual',
            originRef: 'https://mcp.deepwiki.com/mcp',
        }
        const MCP_DRY_RUN_OK = { ok: true, model_sees: 'The agent would be offered 2 tool(s) from DeepWiki' }

        beforeEach(() => {
            mockList.mockResolvedValue({ tools: [DEEPWIKI] })
        })

        test('opens in its own panel, with its server and approved tools, never in the HTTP editor', async () => {
            render(<ToolsSettings />)
            fireEvent.click(await screen.findByTestId('edit-tool-deepwiki'))

            expect(screen.getByTestId('mcp-tool-panel')).toBeInTheDocument()
            expect(screen.queryByTestId('tool-form')).not.toBeInTheDocument()
            expect(screen.getByTestId('mcp-server-address')).toHaveTextContent('https://mcp.deepwiki.com/mcp')
            expect(screen.getByTestId('mcp-approved-tools')).toHaveTextContent('read_wiki_structure')
            expect(screen.getByTestId('mcp-approved-tools')).toHaveTextContent('ask_question')
            expect(screen.getByText('2 tools approved when it was connected')).toBeInTheDocument()
            expect(screen.getByTestId('mcp-activate')).toBeDisabled()
        })

        test('Test is the MCP dry run of the stored connector, and saves nothing', async () => {
            mockDryRun.mockResolvedValue(MCP_DRY_RUN_OK)
            mockGet.mockResolvedValue({ ...DEEPWIKI, lastDryRunAt: '2026-12-13T22:00:00Z' })
            render(<ToolsSettings />)
            fireEvent.click(await screen.findByTestId('edit-tool-deepwiki'))
            fireEvent.click(screen.getByTestId('mcp-test'))

            await waitFor(() => expect(screen.getByTestId('mcp-test-result')).toHaveTextContent('The server answered, and it offers the approved tools.'))
            expect(mockDryRun).toHaveBeenCalledWith('test-token', 'deepwiki', { args: {} })
            expect(mockSave).not.toHaveBeenCalled()
            expect(screen.getByTestId('mcp-activate')).not.toBeDisabled()
        })

        test('Turn on saves the connector as it is, as an MCP server with its approved tools', async () => {
            const tested = { ...DEEPWIKI, lastDryRunAt: '2026-12-13T22:00:00Z' }
            mockList.mockResolvedValue({ tools: [tested] })
            mockSave.mockResolvedValue({ ...tested, status: 'active' })
            render(<ToolsSettings />)
            fireEvent.click(await screen.findByTestId('edit-tool-deepwiki'))
            fireEvent.click(screen.getByTestId('mcp-activate'))

            await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1))
            expect(mockSave).toHaveBeenCalledWith('test-token', expect.objectContaining({
                name: 'deepwiki',
                provider: 'mcp',
                status: 'active',
                request: tested.request,
                discoveredTools: tested.discoveredTools,
                lastDryRunAt: tested.lastDryRunAt,
            }))
            expect(mockShowToast).toHaveBeenCalledWith('Tool turned on.')
            await waitFor(() => expect(screen.getByTestId('mcp-disable')).toBeInTheDocument())
        })

        test("a test that doesn't pass says why, and the connector stays off", async () => {
            mockDryRun.mockResolvedValue({ ok: false, error: 'The MCP server could not be reached.', code: 'DRY_RUN_MCP_UNREACHABLE' })
            mockGet.mockResolvedValue(DEEPWIKI)
            render(<ToolsSettings />)
            fireEvent.click(await screen.findByTestId('edit-tool-deepwiki'))
            fireEvent.click(screen.getByTestId('mcp-test'))

            await waitFor(() => expect(screen.getByTestId('mcp-test-result')).toHaveTextContent("The test didn't pass."))
            expect(screen.getByTestId('mcp-activate')).toBeDisabled()
            expect(mockSave).not.toHaveBeenCalled()
        })
    })
})

