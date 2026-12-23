import React from 'react'
import { render as renderInDom, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { ConnectorsSettings } from './ConnectorsSettings'
import { SettingsShellContext } from '../SettingsShellContext'
import { installMacBridge, removeMacBridge } from '../settingsTestUtils'
import { useAuth } from '../../../context/AuthContext'
import { useToast } from '../../../context/ToastContext'
import { getToolCredentialStatuses, storeToolCredentials } from '../../../services/customerToolsService'
import {
    addLocalMcpServer,
    changeLocalMcpServer,
    connectMcpConnector,
    disconnectConnector,
    discoverMcpConnector,
    importSpecConnector,
    listConnectors,
    previewSpecConnector,
} from '../../../services/connectorsService'

jest.mock('../../../context/AuthContext')
jest.mock('../../../context/ToastContext')
jest.mock('../../../services/customerToolsService', () => ({
    ...jest.requireActual('../../../services/customerToolsService'),
    storeToolCredentials: jest.fn(),
    getToolCredentialStatuses: jest.fn(),
}))
// The network calls are mocked; the pure helpers stay real, because the key
// names a credential is filed under are derived by them.
jest.mock('../../../services/connectorsService', () => ({
    ...jest.requireActual('../../../services/connectorsService'),
    listConnectors: jest.fn(),
    previewSpecConnector: jest.fn(),
    importSpecConnector: jest.fn(),
    discoverMcpConnector: jest.fn(),
    connectMcpConnector: jest.fn(),
    disconnectConnector: jest.fn(),
    addLocalMcpServer: jest.fn(),
    changeLocalMcpServer: jest.fn(),
}))
// Render library inputs/buttons as native elements so the flow is inspectable
jest.mock('@genflowly/component-library', () => ({
    InputTextWithHint: ({ hint, value, onChange, placeholder, disabled, layout }: any) => (
        <label data-layout={layout}>
            {hint}
            <input
                value={value}
                onChange={onChange}
                placeholder={placeholder}
                disabled={disabled}
            />
        </label>
    ),
    PillButton: ({ onClick, label, disabled, 'data-testid': testId }: any) => (
        <button onClick={onClick} disabled={disabled} data-testid={testId}>
            {label}
        </button>
    ),
    StatusPill: ({ children }: any) => <span>{children}</span>,
}))

const mockUseAuth = useAuth as jest.Mock
const mockUseToast = useToast as jest.Mock
const mockList = listConnectors as jest.Mock
const mockPreview = previewSpecConnector as jest.Mock
const mockImport = importSpecConnector as jest.Mock
const mockDiscover = discoverMcpConnector as jest.Mock
const mockConnect = connectMcpConnector as jest.Mock
const mockDisconnect = disconnectConnector as jest.Mock
const mockStoreCredentials = storeToolCredentials as jest.Mock
const mockCredentialStatuses = getToolCredentialStatuses as jest.Mock
const mockAddLocal = addLocalMcpServer as jest.Mock
const mockChangeLocal = changeLocalMcpServer as jest.Mock

const SECRET = 'sk-live-super-secret'

const CONNECTORS_PATH = '/settings/connectors/connectors'

/** The page lives under a route, and reads the address it was opened with. */
const render = (ui: React.ReactElement, path = CONNECTORS_PATH) => renderInDom(
    <MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>
)

const SPEC_URL = 'https://api.example.com/openapi.json'
const SERVER_URL = 'https://mcp.notion.com/mcp'

const EXAMPLE_CONNECTOR = {
    id: 'api-example-com-openapi-json',
    kind: 'openapi',
    label: 'Example API',
    ref: SPEC_URL,
    toolCount: 3,
    credentialRef: 'EXAMPLE',
    connectedAt: '2026-03-01T10:00:00Z',
}

const NOTION_CONNECTOR = {
    id: 'notion',
    kind: 'mcp',
    label: 'Notion',
    ref: SERVER_URL,
    toolCount: 7,
    credentialRef: 'NOTION',
    connectedAt: '2026-03-02T10:00:00Z',
}

const PLAYWRIGHT_SERVER = {
    id: 'lms_playwright',
    name: 'Playwright',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest'],
    secretNames: [],
    tools: [{ name: 'browser_navigate' }, { name: 'browser_click' }],
    toolsReportedAt: '2026-12-13T10:00:00Z',
}

const PLAYWRIGHT_CONNECTOR = {
    id: 'lms_playwright',
    kind: 'local',
    label: 'Playwright',
    ref: 'npx -y @playwright/mcp@latest',
    toolCount: 2,
    credentialRef: '',
    connectedAt: '2026-12-12T10:00:00Z',
    local: PLAYWRIGHT_SERVER,
}

const GITHUB_CONNECTOR = {
    id: 'lms_github',
    kind: 'local',
    label: 'GitHub',
    ref: 'github-mcp-server stdio',
    toolCount: 0,
    credentialRef: '',
    connectedAt: '2026-12-12T11:00:00Z',
    local: {
        id: 'lms_github',
        name: 'GitHub',
        command: 'github-mcp-server',
        args: ['stdio'],
        secretNames: ['GITHUB_TOKEN'],
        tools: [],
        toolsReportedAt: null,
    },
}

/** One ready-to-save operation, as the preview hands them over. */
const operation = (index: number) => ({
    name: `list_issues_${index}`,
    description: `List the issues in project ${index}.`,
    method: 'GET',
    path: `/v1/projects/${index}/issues`,
    parameters: { type: 'object', properties: {}, required: [] },
    request: {
        method: 'GET',
        url: `https://api.example.com/v1/projects/${index}/issues`,
        headers: { Authorization: 'Bearer {{credential.api_key}}' },
        query: {},
        body: null,
        bodyType: 'json',
    },
    responseTransform: { mode: 'json', maxChars: 8000 },
})

const previewOf = (count: number) => ({
    ok: true,
    title: 'Example API',
    server_url: 'https://api.example.com',
    operations: Array.from({ length: count }, (_, index) => operation(index)),
    skipped: [
        { operationId: 'uploadAttachment', reason: 'Sends a file, which a tool cannot describe.' },
        { operationId: 'streamEvents', reason: 'Streams its response.' },
    ],
    error: null,
})

const DISCOVERY = {
    ok: true,
    server_name: 'Notion',
    tool_count: 3,
    tools: [
        { name: 'search', description: 'Search the workspace.', inputSchema: {} },
        { name: 'fetch_page', description: 'Read one page.', inputSchema: {} },
        { name: 'create_page', description: 'Create a page in a database.', inputSchema: {} },
    ],
    error: null,
}

const openSpecFlow = async () => {
    await userEvent.click(screen.getByTestId('add-connector'))
    await userEvent.click(screen.getByTestId('choose-api-spec'))
}

const openServerFlow = async () => {
    await userEvent.click(screen.getByTestId('add-connector'))
    await userEvent.click(screen.getByTestId('choose-mcp-server'))
}

const openLocalFlow = async () => {
    await userEvent.click(screen.getByTestId('add-connector'))
    await userEvent.click(screen.getByTestId('choose-local-server'))
}

/** The add form, filled in: the library inputs are found by their hints. */
const fillLocalForm = async (fields: { name?: string, command?: string, args?: string, secretNames?: string }) => {
    if (fields.name) await userEvent.type(screen.getByLabelText('Name'), fields.name)
    if (fields.command) await userEvent.type(screen.getByLabelText('Command'), fields.command)
    if (fields.args) await userEvent.type(screen.getByTestId('local-args'), fields.args)
    if (fields.secretNames) await userEvent.type(screen.getByTestId('local-secret-names'), fields.secretNames)
}

describe('ConnectorsSettings', () => {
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
        mockList.mockResolvedValue({ connectors: [] })
        mockStoreCredentials.mockResolvedValue({})
        mockCredentialStatuses.mockResolvedValue({ toolCredentialStatuses: [] })
    })

    test('renders the empty state', async () => {
        render(<ConnectorsSettings />)

        await waitFor(() => {
            expect(screen.getByText('Nothing connected yet.')).toBeInTheDocument()
        })
        expect(mockList).toHaveBeenCalledWith('test-token')
    })

    test('lists what is connected with its kind and how many tools it brought', async () => {
        mockList.mockResolvedValue({ connectors: [EXAMPLE_CONNECTOR, NOTION_CONNECTOR] })

        render(<ConnectorsSettings />)

        await waitFor(() => {
            expect(screen.getByTestId('connector-row-notion')).toBeInTheDocument()
        })

        const serverRow = within(screen.getByTestId('connector-row-notion'))
        expect(serverRow.getByText('Notion')).toBeInTheDocument()
        expect(serverRow.getByText('MCP server')).toBeInTheDocument()
        expect(serverRow.getByText('7 tools')).toBeInTheDocument()

        const specRow = within(screen.getByTestId('connector-row-api-example-com-openapi-json'))
        expect(specRow.getByText('Example API')).toBeInTheDocument()
        expect(specRow.getByText('API')).toBeInTheDocument()
        expect(specRow.getByText('3 tools')).toBeInTheDocument()
    })

    test('does not load anything when unauthenticated', () => {
        mockUseAuth.mockReturnValue({
            customerId: null,
            isAuthenticated: false,
            getAccessTokenSilently: mockGetAccessTokenSilently,
        })

        render(<ConnectorsSettings />)

        expect(mockList).not.toHaveBeenCalled()
    })

    test('shows a toast when the list cannot be loaded', async () => {
        mockList.mockRejectedValue(new Error('load failed'))

        render(<ConnectorsSettings />)

        await waitFor(() => {
            expect(mockShowToast).toHaveBeenCalledWith('load failed')
        })
    })

    test('previews a spec without creating anything, then imports only what was ticked', async () => {
        mockPreview.mockResolvedValue(previewOf(2))
        mockImport.mockResolvedValue({
            connector: EXAMPLE_CONNECTOR,
            tools: [{ name: 'list_issues_1' }],
        })

        render(<ConnectorsSettings />)
        await waitFor(() => expect(screen.getByTestId('add-connector')).toBeInTheDocument())

        await openSpecFlow()
        await userEvent.type(screen.getByPlaceholderText('https://api.example.com/openapi.json'), SPEC_URL)
        await userEvent.type(screen.getByTestId('connector-key'), SECRET)
        await userEvent.click(screen.getByTestId('preview-spec'))

        await waitFor(() => expect(screen.getByTestId('spec-preview')).toBeInTheDocument())

        // Every operation, with its method, path and summary
        const firstOperation = within(screen.getByTestId('operation-list_issues_0'))
        expect(firstOperation.getByText('GET')).toBeInTheDocument()
        expect(firstOperation.getByText('/v1/projects/0/issues')).toBeInTheDocument()
        expect(firstOperation.getByText('List the issues in project 0.')).toBeInTheDocument()
        // And what could not be brought in, with the reason
        const skipped = within(screen.getByTestId('skipped-operations'))
        expect(skipped.getByText('2 operations could not be brought in')).toBeInTheDocument()
        expect(skipped.getByText('Sends a file, which a tool cannot describe.')).toBeInTheDocument()
        // The first step writes nothing at all
        expect(mockImport).not.toHaveBeenCalled()
        expect(mockStoreCredentials).not.toHaveBeenCalled()
        // And the address it was read from never leaves with the key attached
        expect(JSON.stringify(mockPreview.mock.calls[0][1])).not.toContain(SECRET)

        await userEvent.click(screen.getByTestId('operation-checkbox-list_issues_1'))
        expect(screen.getByTestId('selection-count')).toHaveTextContent('1 of 20 selected')
        await userEvent.click(screen.getByTestId('import-spec'))

        await waitFor(() => expect(mockImport).toHaveBeenCalled())
        // The key is filed under the name the chosen calls actually look for
        expect(mockStoreCredentials).toHaveBeenCalledWith('test-token', {
            toolType: 'EXAMPLE',
            authType: 'api_key',
            credentials: { api_key: SECRET },
        }, 'cust-123')
        const importPayload = mockImport.mock.calls[0][1]
        expect(importPayload.specUrl).toBe(SPEC_URL)
        expect(importPayload.credentialRef).toBe('EXAMPLE')
        expect(importPayload.operations).toHaveLength(1)
        expect(importPayload.operations[0].name).toBe('list_issues_1')
        expect(JSON.stringify(importPayload)).not.toContain(SECRET)

        await waitFor(() => {
            expect(mockShowToast).toHaveBeenCalledWith('1 tool imported as a draft.')
        })
        expect(screen.getByTestId('open-tools')).toHaveAttribute('href', '/settings/connectors/tools')
        expect(document.body.textContent).not.toContain(SECRET)
    })

    test('lets at most twenty operations be picked, and says so', async () => {
        mockPreview.mockResolvedValue(previewOf(25))

        render(<ConnectorsSettings />)
        await waitFor(() => expect(screen.getByTestId('add-connector')).toBeInTheDocument())

        await openSpecFlow()
        await userEvent.type(screen.getByPlaceholderText('https://api.example.com/openapi.json'), SPEC_URL)
        await userEvent.click(screen.getByTestId('preview-spec'))

        await waitFor(() => expect(screen.getByTestId('spec-preview')).toBeInTheDocument())
        expect(
            screen.getByText(/Pick up to 20\./)
        ).toBeInTheDocument()

        for (let index = 0; index < 20; index++) {
            await userEvent.click(screen.getByTestId(`operation-checkbox-list_issues_${index}`))
        }

        expect(screen.getByTestId('selection-count')).toHaveTextContent('20 of 20 selected')
        expect(screen.getByTestId('selection-full')).toHaveTextContent(
            'That is as many as one import can bring in. Untick one to pick another.'
        )
        // The twenty-first cannot be ticked while twenty are
        expect(screen.getByTestId('operation-checkbox-list_issues_20')).toBeDisabled()
        expect(screen.getByTestId('operation-checkbox-list_issues_0')).not.toBeDisabled()
    })

    test('shows the error the server returns when a spec cannot be read', async () => {
        mockPreview.mockRejectedValue(new Error('Preview failed: 502 Bad Gateway'))

        render(<ConnectorsSettings />)
        await waitFor(() => expect(screen.getByTestId('add-connector')).toBeInTheDocument())

        await openSpecFlow()
        await userEvent.type(screen.getByPlaceholderText('https://api.example.com/openapi.json'), SPEC_URL)
        await userEvent.click(screen.getByTestId('preview-spec'))

        await waitFor(() => {
            expect(screen.getByTestId('preview-error')).toHaveTextContent('Preview failed: 502 Bad Gateway')
        })
        expect(screen.queryByTestId('spec-preview')).not.toBeInTheDocument()
    })

    test('asks a server what it offers, then connects exactly the approved list', async () => {
        mockDiscover.mockResolvedValue(DISCOVERY)
        mockConnect.mockResolvedValue({ connector: NOTION_CONNECTOR, tool: { name: 'notion' } })

        render(<ConnectorsSettings />)
        await waitFor(() => expect(screen.getByTestId('add-connector')).toBeInTheDocument())

        await openServerFlow()
        await userEvent.type(screen.getByPlaceholderText('https://mcp.example.com/mcp'), SERVER_URL)
        await userEvent.type(screen.getByTestId('connector-key'), SECRET)
        await userEvent.click(screen.getByTestId('discover-mcp'))

        await waitFor(() => expect(screen.getByTestId('mcp-approval')).toBeInTheDocument())

        // The key went to the credential store, and the request names it rather
        // than carrying it
        expect(mockStoreCredentials).toHaveBeenCalledWith('test-token', {
            toolType: 'NOTION',
            authType: 'api_key',
            credentials: { token: SECRET },
        }, 'cust-123')
        expect(mockDiscover).toHaveBeenCalledWith('test-token', {
            serverUrl: SERVER_URL,
            credentialRef: 'NOTION',
            headers: { Authorization: 'Bearer {{credential.token}}' },
        })

        // What is being approved, and what approving means
        expect(
            screen.getByText('Approve what your assistants will be told about')
        ).toBeInTheDocument()
        expect(screen.getByTestId('mcp-approval')).toHaveTextContent(
            'Notion offers 3 tools. If you approve, your assistants are told about every one of them'
        )
        expect(screen.getByTestId('approval-pinned')).toHaveTextContent(
            'the new one has to be approved on this page before they are told about it'
        )
        const tool = within(screen.getByTestId('discovered-tool-search'))
        expect(tool.getByText('search')).toBeInTheDocument()
        expect(tool.getByText('Search the workspace.')).toBeInTheDocument()
        // Nothing has been written by the asking
        expect(mockConnect).not.toHaveBeenCalled()

        await userEvent.click(screen.getByTestId('approve-mcp'))

        await waitFor(() => expect(mockConnect).toHaveBeenCalled())
        const connectPayload = mockConnect.mock.calls[0][1]
        expect(connectPayload.serverUrl).toBe(SERVER_URL)
        expect(connectPayload.credentialRef).toBe('NOTION')
        expect(connectPayload.label).toBe('Notion')
        expect(connectPayload.tools).toEqual(DISCOVERY.tools)
        expect(JSON.stringify(connectPayload)).not.toContain(SECRET)

        await waitFor(() => {
            expect(mockShowToast).toHaveBeenCalledWith('Connected. 3 tools approved.')
        })
        expect(screen.queryByTestId('mcp-connector-form')).not.toBeInTheDocument()
        expect(document.body.textContent).not.toContain(SECRET)
    })

    test('opened from another page with a server address, the MCP form is already filled in', async () => {
        mockDiscover.mockResolvedValue({ ...DISCOVERY, server_name: 'Docs MCP' })
        render(<ConnectorsSettings />, `${CONNECTORS_PATH}?addMcp=${encodeURIComponent('https://docs.example.com/mcp')}&name=Docs`)

        expect(await screen.findByTestId('mcp-connector-form')).toBeInTheDocument()
        expect(screen.queryByTestId('connector-chooser')).not.toBeInTheDocument()
        expect(screen.getByPlaceholderText('https://mcp.example.com/mcp')).toHaveValue('https://docs.example.com/mcp')
        expect(screen.getByTestId('connector-key')).toHaveValue('')

        await userEvent.click(screen.getByTestId('discover-mcp'))

        expect(await screen.findByTestId('mcp-approval')).toBeInTheDocument()
        expect(mockDiscover).toHaveBeenCalledWith('test-token', {
            serverUrl: 'https://docs.example.com/mcp',
            credentialRef: '',
            headers: {},
        })
        expect(screen.getByLabelText('What to call this connection')).toHaveValue('Docs')
    })

    test('shows the error a server reports instead of an approval list', async () => {
        mockDiscover.mockResolvedValue({
            ok: false,
            server_name: '',
            tool_count: 0,
            tools: [],
            error: 'The server refused the connection.',
        })

        render(<ConnectorsSettings />)
        await waitFor(() => expect(screen.getByTestId('add-connector')).toBeInTheDocument())

        await openServerFlow()
        await userEvent.type(screen.getByPlaceholderText('https://mcp.example.com/mcp'), SERVER_URL)
        await userEvent.click(screen.getByTestId('discover-mcp'))

        await waitFor(() => {
            expect(screen.getByTestId('discover-error')).toHaveTextContent('The server refused the connection.')
        })
        expect(screen.queryByTestId('mcp-approval')).not.toBeInTheDocument()
    })

    describe('a server that needs no key', () => {
        const DEEPWIKI_URL = 'https://mcp.deepwiki.com/mcp'
        const DEEPWIKI = { ...DISCOVERY, server_name: 'DeepWiki', tool_count: 1, tools: [DISCOVERY.tools[0]] }

        test('with no key typed and none stored, it is asked and connected without one', async () => {
            mockDiscover.mockResolvedValue(DEEPWIKI)
            mockConnect.mockResolvedValue({ connector: NOTION_CONNECTOR, tool: { name: 'deepwiki' } })
            render(<ConnectorsSettings />)
            await waitFor(() => expect(screen.getByTestId('add-connector')).toBeInTheDocument())

            await openServerFlow()
            await userEvent.type(screen.getByPlaceholderText('https://mcp.example.com/mcp'), DEEPWIKI_URL)
            await userEvent.click(screen.getByTestId('discover-mcp'))
            await waitFor(() => expect(screen.getByTestId('mcp-approval')).toBeInTheDocument())

            expect(mockStoreCredentials).not.toHaveBeenCalled()
            expect(mockDiscover).toHaveBeenCalledWith('test-token', { serverUrl: DEEPWIKI_URL, credentialRef: '', headers: {} })

            await userEvent.click(screen.getByTestId('approve-mcp'))
            await waitFor(() => expect(mockConnect).toHaveBeenCalled())
            const connectPayload = mockConnect.mock.calls[0][1]
            expect(connectPayload.credentialRef).toBe('')
            expect(connectPayload.headers).toEqual({})
        })

        test('a server that gives itself no name is shown by its host', async () => {
            mockDiscover.mockResolvedValue({ ...DEEPWIKI, server_name: '' })
            mockConnect.mockResolvedValue({ connector: NOTION_CONNECTOR, tool: { name: 'deepwiki' } })
            render(<ConnectorsSettings />)
            await waitFor(() => expect(screen.getByTestId('add-connector')).toBeInTheDocument())

            await openServerFlow()
            await userEvent.type(screen.getByPlaceholderText('https://mcp.example.com/mcp'), DEEPWIKI_URL)
            await userEvent.click(screen.getByTestId('discover-mcp'))
            await waitFor(() => expect(screen.getByTestId('mcp-approval')).toBeInTheDocument())

            expect(screen.getByTestId('mcp-approval')).toHaveTextContent('mcp.deepwiki.com offers 1 tool.')
            await userEvent.click(screen.getByTestId('approve-mcp'))
            await waitFor(() => expect(mockConnect).toHaveBeenCalled())
            expect(mockConnect.mock.calls[0][1].label).toBe('mcp.deepwiki.com')
        })

        test('with no key typed but one stored under the name, the stored key is used', async () => {
            mockCredentialStatuses.mockResolvedValue({
                toolCredentialStatuses: [{ toolType: 'NOTION', authType: 'api_key', connected: true }],
            })
            mockDiscover.mockResolvedValue(DISCOVERY)
            mockConnect.mockResolvedValue({ connector: NOTION_CONNECTOR, tool: { name: 'notion' } })
            render(<ConnectorsSettings />)
            await waitFor(() => expect(screen.getByTestId('add-connector')).toBeInTheDocument())

            await openServerFlow()
            await userEvent.type(screen.getByPlaceholderText('https://mcp.example.com/mcp'), SERVER_URL)
            await userEvent.click(screen.getByTestId('discover-mcp'))
            await waitFor(() => expect(screen.getByTestId('mcp-approval')).toBeInTheDocument())

            expect(mockStoreCredentials).not.toHaveBeenCalled()
            expect(mockDiscover).toHaveBeenCalledWith('test-token', {
                serverUrl: SERVER_URL,
                credentialRef: 'NOTION',
                headers: { Authorization: 'Bearer {{credential.token}}' },
            })
            await userEvent.click(screen.getByTestId('approve-mcp'))
            await waitFor(() => expect(mockConnect).toHaveBeenCalled())
            expect(mockConnect.mock.calls[0][1].credentialRef).toBe('NOTION')
            expect(mockConnect.mock.calls[0][1].headers).toEqual({ Authorization: 'Bearer {{credential.token}}' })
        })

        test('a server that refuses to be asked without a key says to paste one', async () => {
            mockDiscover.mockResolvedValue({
                ok: false, server_name: '', tool_count: 0, tools: [],
                error: 'Could not reach that MCP server, or it refused the credentials. Check the URL and the key.',
                code: 'CONNECTOR_DISCOVER_UNREACHABLE',
            })
            render(<ConnectorsSettings />)
            await waitFor(() => expect(screen.getByTestId('add-connector')).toBeInTheDocument())

            await openServerFlow()
            await userEvent.type(screen.getByPlaceholderText('https://mcp.example.com/mcp'), SERVER_URL)
            await userEvent.click(screen.getByTestId('discover-mcp'))

            await waitFor(() => expect(screen.getByTestId('discover-error')).toHaveTextContent(
                'Could not reach that MCP server, or it refused the credentials. Check the URL and the key. '
                + 'It was asked without a key. If it needs one, paste it in Key above and ask again.'
            ))
            expect(screen.getByTestId('connector-key')).toBeInTheDocument()
        })

        test('a refusal with a key typed says nothing about asking without one', async () => {
            mockDiscover.mockResolvedValue({ ok: false, server_name: '', tool_count: 0, tools: [], error: 'Refused.' })
            render(<ConnectorsSettings />)
            await waitFor(() => expect(screen.getByTestId('add-connector')).toBeInTheDocument())

            await openServerFlow()
            await userEvent.type(screen.getByPlaceholderText('https://mcp.example.com/mcp'), SERVER_URL)
            await userEvent.type(screen.getByTestId('connector-key'), SECRET)
            await userEvent.click(screen.getByTestId('discover-mcp'))

            await waitFor(() => expect(screen.getByTestId('discover-error')).toHaveTextContent('Refused.'))
            expect(screen.getByTestId('discover-error')).not.toHaveTextContent('without a key')
            expect(mockCredentialStatuses).not.toHaveBeenCalled()
        })
    })

    test('refuses an address that is not https before anything leaves the browser', async () => {
        render(<ConnectorsSettings />)
        await waitFor(() => expect(screen.getByTestId('add-connector')).toBeInTheDocument())

        await openSpecFlow()
        await userEvent.type(
            screen.getByPlaceholderText('https://api.example.com/openapi.json'),
            'http://api.example.com/openapi.json'
        )
        await userEvent.click(screen.getByTestId('preview-spec'))

        await waitFor(() => {
            expect(screen.getByTestId('connector-url-error')).toHaveTextContent(
                'The address has to start with https://.'
            )
        })
        expect(mockPreview).not.toHaveBeenCalled()
    })

    test('says how many tools a disconnect will remove, and removes them', async () => {
        mockList.mockResolvedValue({ connectors: [NOTION_CONNECTOR] })
        mockDisconnect.mockResolvedValue(undefined)
        const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true)

        render(<ConnectorsSettings />)
        await waitFor(() => expect(screen.getByTestId('disconnect-connector-notion')).toBeInTheDocument())

        await userEvent.click(screen.getByTestId('disconnect-connector-notion'))

        expect(confirmSpy).toHaveBeenCalledWith(
            'Disconnect "Notion"? This deletes all 7 tools it added, and assistants using them will stop being able to call them.'
        )
        await waitFor(() => {
            expect(mockDisconnect).toHaveBeenCalledWith('test-token', 'notion')
            expect(mockShowToast).toHaveBeenCalledWith('Disconnected.')
        })
        confirmSpy.mockRestore()
    })

    test('does not disconnect when the confirmation is declined', async () => {
        mockList.mockResolvedValue({ connectors: [NOTION_CONNECTOR] })
        const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(false)

        render(<ConnectorsSettings />)
        await waitFor(() => expect(screen.getByTestId('disconnect-connector-notion')).toBeInTheDocument())

        await userEvent.click(screen.getByTestId('disconnect-connector-notion'))

        expect(mockDisconnect).not.toHaveBeenCalled()
        confirmSpy.mockRestore()
    })

    test('shows a toast when disconnecting fails', async () => {
        mockList.mockResolvedValue({ connectors: [NOTION_CONNECTOR] })
        mockDisconnect.mockRejectedValue(new Error('disconnect failed'))
        const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true)

        render(<ConnectorsSettings />)
        await waitFor(() => expect(screen.getByTestId('disconnect-connector-notion')).toBeInTheDocument())

        await userEvent.click(screen.getByTestId('disconnect-connector-notion'))

        await waitFor(() => {
            expect(mockShowToast).toHaveBeenCalledWith('disconnect failed')
        })
        confirmSpy.mockRestore()
    })

    describe('servers that run on the Mac', () => {
        test('lists one a Mac has started with its tools, and one none has as not started yet', async () => {
            mockList.mockResolvedValue({ connectors: [PLAYWRIGHT_CONNECTOR, GITHUB_CONNECTOR] })

            render(<ConnectorsSettings />)
            await waitFor(() => expect(screen.getByTestId('connector-row-lms_playwright')).toBeInTheDocument())

            const started = within(screen.getByTestId('connector-row-lms_playwright'))
            expect(started.getByText('Runs on your Mac')).toBeInTheDocument()
            expect(started.getByText('npx -y @playwright/mcp@latest')).toBeInTheDocument()
            expect(started.getByTestId('local-tools-lms_playwright')).toHaveTextContent('browser_navigate, browser_click')
            expect(started.getByTestId('connector-tools-lms_playwright')).toHaveTextContent('2 tools')

            const waiting = within(screen.getByTestId('connector-row-lms_github'))
            expect(waiting.getByText('Runs on your Mac')).toBeInTheDocument()
            expect(waiting.getByTestId('connector-tools-lms_github')).toHaveTextContent('Not started on a Mac yet')
            expect(waiting.queryByTestId('local-tools-lms_github')).not.toBeInTheDocument()
        })

        test('the remote kinds keep their tool count and have no edit', async () => {
            mockList.mockResolvedValue({ connectors: [NOTION_CONNECTOR, PLAYWRIGHT_CONNECTOR] })

            render(<ConnectorsSettings />)
            await waitFor(() => expect(screen.getByTestId('connector-row-notion')).toBeInTheDocument())

            expect(screen.getByTestId('connector-tools-notion')).toHaveTextContent('7 tools')
            expect(screen.queryByTestId('edit-connector-notion')).not.toBeInTheDocument()
            expect(screen.getByTestId('disconnect-connector-notion')).toHaveTextContent('Disconnect')
            expect(screen.getByTestId('edit-connector-lms_playwright')).toBeInTheDocument()
            expect(screen.getByTestId('disconnect-connector-lms_playwright')).toHaveTextContent('Remove')
        })

        test('the form says where they run, and has no field for a secret value', async () => {
            render(<ConnectorsSettings />)
            await waitFor(() => expect(screen.getByText('Nothing connected yet.')).toBeInTheDocument())
            await openLocalFlow()

            const form = screen.getByTestId('local-connector-form')
            expect(within(form).getByTestId('local-note')).toHaveTextContent(
                'These servers run only in coding agent steps, started by the Mac app on your Mac.'
            )
            expect(form.querySelectorAll('input[type="password"]')).toHaveLength(0)
            expect(document.querySelectorAll('input[type="password"]')).toHaveLength(0)
        })

        test('name and command are required', async () => {
            render(<ConnectorsSettings />)
            await waitFor(() => expect(screen.getByText('Nothing connected yet.')).toBeInTheDocument())
            await openLocalFlow()

            await userEvent.click(screen.getByTestId('save-local-server'))

            expect(screen.getByTestId('local-name-error')).toHaveTextContent('Give it a name.')
            expect(screen.getByTestId('local-command-error')).toHaveTextContent('Enter the command that starts it.')
            expect(mockAddLocal).not.toHaveBeenCalled()
        })

        test('a secret name listed twice is refused before anything is sent', async () => {
            render(<ConnectorsSettings />)
            await waitFor(() => expect(screen.getByText('Nothing connected yet.')).toBeInTheDocument())
            await openLocalFlow()
            await fillLocalForm({ name: 'GitHub', command: 'github-mcp-server', secretNames: 'GITHUB_TOKEN{enter}GITHUB_TOKEN' })

            await userEvent.click(screen.getByTestId('save-local-server'))

            expect(screen.getByTestId('local-secrets-error')).toHaveTextContent('GITHUB_TOKEN is listed twice.')
            expect(mockAddLocal).not.toHaveBeenCalled()
        })

        test('adding sends the name, command, arguments and secret names, then lists it', async () => {
            mockAddLocal.mockResolvedValue(GITHUB_CONNECTOR.local)
            render(<ConnectorsSettings />)
            await waitFor(() => expect(screen.getByText('Nothing connected yet.')).toBeInTheDocument())
            await openLocalFlow()
            await fillLocalForm({
                name: ' GitHub ',
                command: 'github-mcp-server',
                args: 'stdio{enter}{enter}--read-only',
                secretNames: 'GITHUB_TOKEN{enter}GITHUB_HOST',
            })
            mockList.mockResolvedValue({ connectors: [GITHUB_CONNECTOR] })

            await userEvent.click(screen.getByTestId('save-local-server'))

            await waitFor(() => expect(mockAddLocal).toHaveBeenCalledWith('test-token', {
                name: 'GitHub',
                command: 'github-mcp-server',
                args: ['stdio', '--read-only'],
                secretNames: ['GITHUB_TOKEN', 'GITHUB_HOST'],
            }))
            expect(mockChangeLocal).not.toHaveBeenCalled()
            expect(mockShowToast).toHaveBeenCalledWith('Added.')
            await waitFor(() => expect(screen.getByTestId('connector-row-lms_github')).toBeInTheDocument())
            expect(screen.queryByTestId('local-connector-form')).not.toBeInTheDocument()
        })

        test('editing starts from the saved server and sends its id', async () => {
            mockList.mockResolvedValue({ connectors: [GITHUB_CONNECTOR] })
            mockChangeLocal.mockResolvedValue(GITHUB_CONNECTOR.local)
            render(<ConnectorsSettings />)
            await waitFor(() => expect(screen.getByTestId('edit-connector-lms_github')).toBeInTheDocument())

            await userEvent.click(screen.getByTestId('edit-connector-lms_github'))

            expect(screen.getByText('Change a server that runs on your Mac')).toBeInTheDocument()
            expect(screen.getByLabelText('Name')).toHaveValue('GitHub')
            expect(screen.getByLabelText('Command')).toHaveValue('github-mcp-server')
            expect(screen.getByTestId('local-args')).toHaveValue('stdio')
            expect(screen.getByTestId('local-secret-names')).toHaveValue('GITHUB_TOKEN')

            await userEvent.type(screen.getByTestId('local-args'), '{enter}--read-only')
            await userEvent.click(screen.getByTestId('save-local-server'))

            await waitFor(() => expect(mockChangeLocal).toHaveBeenCalledWith('test-token', 'lms_github', {
                name: 'GitHub',
                command: 'github-mcp-server',
                args: ['stdio', '--read-only'],
                secretNames: ['GITHUB_TOKEN'],
            }))
            expect(mockAddLocal).not.toHaveBeenCalled()
            expect(mockShowToast).toHaveBeenCalledWith('Saved.')
        })

        test("the server's refusal shows in the form, in its own words", async () => {
            mockAddLocal.mockRejectedValue(new Error("You already have a local MCP server named 'GitHub'."))
            render(<ConnectorsSettings />)
            await waitFor(() => expect(screen.getByText('Nothing connected yet.')).toBeInTheDocument())
            await openLocalFlow()
            await fillLocalForm({ name: 'GitHub', command: 'github-mcp-server' })

            await userEvent.click(screen.getByTestId('save-local-server'))

            const error = await screen.findByTestId('local-error')
            expect(error).toHaveTextContent('The server could not be saved')
            expect(error).toHaveTextContent("You already have a local MCP server named 'GitHub'.")
            expect(screen.getByTestId('local-connector-form')).toBeInTheDocument()
        })

        test('removing asks first, then removes it', async () => {
            mockList.mockResolvedValue({ connectors: [GITHUB_CONNECTOR] })
            mockDisconnect.mockResolvedValue(undefined)
            const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true)
            render(<ConnectorsSettings />)
            await waitFor(() => expect(screen.getByTestId('disconnect-connector-lms_github')).toBeInTheDocument())

            await userEvent.click(screen.getByTestId('disconnect-connector-lms_github'))

            expect(confirmSpy).toHaveBeenCalledWith(
                'Remove "GitHub"? Coding agent steps stop using it, and it comes out of every coding preference that allows it.'
            )
            await waitFor(() => {
                expect(mockDisconnect).toHaveBeenCalledWith('test-token', 'lms_github')
                expect(mockShowToast).toHaveBeenCalledWith('Removed.')
            })
            confirmSpy.mockRestore()
        })

        test('declining the question removes nothing', async () => {
            mockList.mockResolvedValue({ connectors: [GITHUB_CONNECTOR] })
            const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(false)
            render(<ConnectorsSettings />)
            await waitFor(() => expect(screen.getByTestId('disconnect-connector-lms_github')).toBeInTheDocument())

            await userEvent.click(screen.getByTestId('disconnect-connector-lms_github'))

            expect(mockDisconnect).not.toHaveBeenCalled()
            confirmSpy.mockRestore()
        })

        test('a Mac app user agent alone changes nothing on the page', async () => {
            mockList.mockResolvedValue({ connectors: [NOTION_CONNECTOR, PLAYWRIGHT_CONNECTOR, GITHUB_CONNECTOR] })
            const renderWith = async (userAgent: string) => {
                const spy = jest.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(userAgent)
                const { container, unmount } = render(<ConnectorsSettings />)
                await waitFor(() => expect(screen.getByTestId('connector-row-lms_github')).toBeInTheDocument())
                await openLocalFlow()
                const html = container.innerHTML
                unmount()
                spy.mockRestore()
                return html
            }

            const browser = await renderWith('Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Safari/605.1.15')
            const macApp = await renderWith('Mozilla/5.0 (Macintosh) GenflowlyDesktop/0.1.0 runner/run_1')

            expect(macApp).toBe(browser)
        })
    })

    describe('in the Mac app', () => {
        const secrets = (set: boolean) => ({ lms_github: [{ name: 'GITHUB_TOKEN', set }], lms_playwright: [] })

        afterEach(() => removeMacBridge())

        const renderLocal = async () => {
            mockList.mockResolvedValue({ connectors: [NOTION_CONNECTOR, PLAYWRIGHT_CONNECTOR, GITHUB_CONNECTOR] })
            render(<ConnectorsSettings />)
            await screen.findByTestId('connector-row-lms_github')
        }

        test('a local server shows its secrets on this Mac, set or not', async () => {
            installMacBridge({ localSecrets: jest.fn().mockResolvedValue(secrets(false)) })
            await renderLocal()

            const secret = await screen.findByTestId('local-secret-lms_github-GITHUB_TOKEN')
            expect(secret).toHaveTextContent('GITHUB_TOKEN')
            expect(secret).toHaveTextContent('Not set')
            expect(screen.getByTestId('set-secret-lms_github-GITHUB_TOKEN')).toHaveTextContent('Set…')
            expect(screen.queryByTestId('remove-secret-lms_github-GITHUB_TOKEN')).not.toBeInTheDocument()
            expect(screen.getByTestId('test-local-lms_github')).toBeInTheDocument()
            expect(screen.getByTestId('test-local-lms_playwright')).toBeInTheDocument()
            expect(screen.queryByTestId('test-local-notion')).not.toBeInTheDocument()
        })

        test('Set… asks the Mac app for the value, then reads the statuses again', async () => {
            const bridge = installMacBridge({
                localSecrets: jest.fn().mockResolvedValueOnce(secrets(false)).mockResolvedValue(secrets(true)),
            })
            await renderLocal()

            await userEvent.click(await screen.findByTestId('set-secret-lms_github-GITHUB_TOKEN'))

            expect(bridge.setLocalSecret).toHaveBeenCalledWith('lms_github', 'GITHUB_TOKEN')
            await waitFor(() => expect(screen.getByTestId('set-secret-lms_github-GITHUB_TOKEN')).toHaveTextContent('Change…'))
            expect(screen.getByTestId('local-secret-lms_github-GITHUB_TOKEN')).not.toHaveTextContent('Not set')
            expect(screen.getByTestId('remove-secret-lms_github-GITHUB_TOKEN')).toBeInTheDocument()
            expect(bridge.localSecrets).toHaveBeenCalledTimes(2)
        })

        test('Remove forgets the value on this Mac, then reads the statuses again', async () => {
            const bridge = installMacBridge({
                localSecrets: jest.fn().mockResolvedValueOnce(secrets(true)).mockResolvedValue(secrets(false)),
            })
            await renderLocal()

            await userEvent.click(await screen.findByTestId('remove-secret-lms_github-GITHUB_TOKEN'))

            expect(bridge.forgetLocalSecret).toHaveBeenCalledWith('lms_github', 'GITHUB_TOKEN')
            await waitFor(() => expect(screen.getByTestId('local-secret-lms_github-GITHUB_TOKEN')).toHaveTextContent('Not set'))
            expect(screen.queryByTestId('remove-secret-lms_github-GITHUB_TOKEN')).not.toBeInTheDocument()
        })

        test('a failed Mac app call says so and still reads the statuses again', async () => {
            const bridge = installMacBridge({
                localSecrets: jest.fn().mockResolvedValue(secrets(false)),
                setLocalSecret: jest.fn().mockRejectedValue(new Error("Error invoking remote method 'unbiase:set-local-secret': Error: Not a secret of a local server.")),
            })
            await renderLocal()

            await userEvent.click(await screen.findByTestId('set-secret-lms_github-GITHUB_TOKEN'))

            await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith("The Mac app couldn't do that. Please try again."))
            await waitFor(() => expect(bridge.localSecrets).toHaveBeenCalledTimes(2))
        })

        test('the Test button shows the tools it found, then reloads the list', async () => {
            const bridge = installMacBridge({
                testLocalServer: jest.fn().mockResolvedValue({ tools: ['get_issue', 'list_issues'], reported: true }),
            })
            await renderLocal()
            expect(mockList).toHaveBeenCalledTimes(1)

            await userEvent.click(screen.getByTestId('test-local-lms_github'))

            expect(bridge.testLocalServer).toHaveBeenCalledWith('lms_github')
            expect(await screen.findByTestId('local-test-result-lms_github'))
                .toHaveTextContent('Found 2 tools: get_issue, list_issues')
            await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2))
        })

        test('the Test button shows why the server did not start', async () => {
            installMacBridge({
                testLocalServer: jest.fn().mockResolvedValue({ error: 'GITHUB_TOKEN is not set.' }),
            })
            await renderLocal()

            await userEvent.click(screen.getByTestId('test-local-lms_github'))

            expect(await screen.findByTestId('local-test-result-lms_github')).toHaveTextContent('GITHUB_TOKEN is not set.')
            expect(screen.queryByTestId('local-test-result-lms_playwright')).not.toBeInTheDocument()
        })

        test('outside the Mac app, a local server shows no secrets and no Test', async () => {
            await renderLocal()

            expect(screen.queryByTestId('local-secret-lms_github-GITHUB_TOKEN')).not.toBeInTheDocument()
            expect(screen.queryByTestId('test-local-lms_github')).not.toBeInTheDocument()
            await openLocalFlow()
            expect(screen.getByTestId('local-note')).toHaveTextContent(
                'These servers run only in coding agent steps, started by the Mac app on your Mac.'
            )
        })
    })

    describe('field layout', () => {
        const renderAt = (narrow: boolean) => render(
            <SettingsShellContext.Provider
                value={{ narrow, infoOpen: false, openInfo: jest.fn(), closeInfo: jest.fn(), setHeader: jest.fn() }}
            >
                <ConnectorsSettings />
            </SettingsShellContext.Provider>
        )

        test('on a phone each field sits under its label, so the address gets the whole row', async () => {
            renderAt(true)
            await waitFor(() => expect(screen.getByTestId('add-connector')).toBeInTheDocument())
            await openServerFlow()

            const fields = screen.getAllByRole('textbox')
                .map(input => input.closest('label'))
                .filter(label => label?.hasAttribute('data-layout'))
            expect(fields.length).toBeGreaterThan(0)
            fields.forEach(field => expect(field).toHaveAttribute('data-layout', 'stacked'))
        })

        test('on a wide screen each field stays beside its label', async () => {
            renderAt(false)
            await waitFor(() => expect(screen.getByTestId('add-connector')).toBeInTheDocument())
            await openLocalFlow()

            const fields = screen.getAllByRole('textbox')
                .map(input => input.closest('label'))
                .filter(label => label?.hasAttribute('data-layout'))
            expect(fields.length).toBeGreaterThan(0)
            fields.forEach(field => expect(field).toHaveAttribute('data-layout', 'inline'))
        })
    })
})
