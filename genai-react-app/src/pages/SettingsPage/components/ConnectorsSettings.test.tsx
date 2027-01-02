import React from 'react'
import { render as renderInDom, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { ConnectorsSettings } from './ConnectorsSettings'
import { SettingsShellContext } from '../SettingsShellContext'
import { installMacBridge, removeMacBridge } from '../settingsTestUtils'
import { useAuth } from '../../../context/AuthContext'
import { useToast } from '../../../context/ToastContext'
import { ServerMessageError } from '../../../utils/serverMessage'
import { getToolCredentialStatuses, listCustomerTools, storeToolCredentials } from '../../../services/customerToolsService'
import {
    addLocalMcpServer,
    changeLocalMcpServer,
    connectMcpConnector,
    disconnectConnector,
    discoverMcpConnector,
    getConnectorCatalog,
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
    listCustomerTools: jest.fn(),
}))
// The network calls are mocked; the pure helpers stay real, because the key
// names a credential is filed under are derived by them.
jest.mock('../../../services/connectorsService', () => ({
    ...jest.requireActual('../../../services/connectorsService'),
    listConnectors: jest.fn(),
    getConnectorCatalog: jest.fn(),
    previewSpecConnector: jest.fn(),
    importSpecConnector: jest.fn(),
    discoverMcpConnector: jest.fn(),
    connectMcpConnector: jest.fn(),
    disconnectConnector: jest.fn(),
    addLocalMcpServer: jest.fn(),
    changeLocalMcpServer: jest.fn(),
}))
// Render library inputs/buttons/cards as native elements so the flow is inspectable
jest.mock('@genflowly/component-library', () => ({
    InputTextWithHint: ({ hint, value, onChange, placeholder, disabled, layout, type, 'data-testid': testId }: any) => (
        <label data-layout={layout}>
            {hint}
            <input
                type={type}
                value={value}
                onChange={onChange}
                placeholder={placeholder}
                disabled={disabled}
                data-testid={testId}
            />
        </label>
    ),
    PillButton: ({ onClick, label, disabled, type, 'data-testid': testId }: any) => (
        <button type={type} onClick={onClick} disabled={disabled} data-testid={testId}>
            {label}
        </button>
    ),
    StatusPill: ({ children, kind, 'data-testid': testId }: any) => <span data-kind={kind} data-testid={testId}>{children}</span>,
    CredentialCard: ({ label, pills, hint, message, messageKind, children, 'data-testid': testId }: any) => (
        <section data-testid={testId}>
            <h4>{label}</h4>
            {pills}
            {hint}
            {children}
            {message && <p data-kind={messageKind} data-testid={`${testId}-message`}>{message}</p>}
        </section>
    ),
    SettingsRow: ({ label, description, action, 'data-testid': testId }: any) => (
        <div data-testid={testId}>
            <span>{label}</span>
            {description && <span>{description}</span>}
            {action}
        </div>
    ),
    Modal: ({ isOpen, title, children }: any) => (isOpen ? <div role="dialog" aria-label={title}>{children}</div> : null),
    Grid: ({ children, 'data-testid': testId }: any) => <div data-testid={testId}>{children}</div>,
    GridCol: ({ children }: any) => <div>{children}</div>,
    Icon: ({ src, 'data-testid': testId }: any) => <img alt="" src={src} data-testid={testId} />,
    ToggleRow: ({ label, checked, onChange, disabled, 'data-testid': testId }: any) => (
        <button role="switch" aria-checked={checked} onClick={() => onChange(!checked)} disabled={disabled} data-testid={testId}>
            {label}
        </button>
    ),
    Switch: ({ label, checked, onChange, disabled, 'data-testid': testId }: any) => (
        <button role="switch" aria-label={label} aria-checked={checked} onClick={() => onChange(!checked)} disabled={disabled} data-testid={testId} />
    ),
    SettingsCard: ({ title, hint, children, 'data-testid': testId }: any) => (
        <section aria-label={title} data-testid={testId}>
            {title && <h4>{title}</h4>}
            {hint && <span>{hint}</span>}
            {children}
        </section>
    ),
    Breadcrumbs: ({ items, 'data-testid': testId }: any) => (
        <nav data-testid={testId}>
            {items.map((item: any) => (item.onClick
                ? <button key={item.label} type="button" onClick={item.onClick}>{item.label}</button>
                : <span key={item.label}>{item.label}</span>))}
        </nav>
    ),
    RadioButtonGroup: ({ options, selectedValues, onChange, 'aria-label': ariaLabel, 'data-testid': testId }: any) => (
        <div role="radiogroup" aria-label={ariaLabel} data-testid={testId}>
            {options.map((option: any) => (
                <button
                    key={option.id}
                    role="radio"
                    aria-checked={selectedValues.includes(option.id)}
                    onClick={() => onChange([option.id])}
                    data-testid={`${testId}-option-${option.id}`}
                >
                    {option.label}
                </button>
            ))}
        </div>
    ),
}))

const mockUseAuth = useAuth as jest.Mock
const mockUseToast = useToast as jest.Mock
const mockList = listConnectors as jest.Mock
const mockCatalog = getConnectorCatalog as jest.Mock
const mockPreview = previewSpecConnector as jest.Mock
const mockImport = importSpecConnector as jest.Mock
const mockDiscover = discoverMcpConnector as jest.Mock
const mockConnect = connectMcpConnector as jest.Mock
const mockDisconnect = disconnectConnector as jest.Mock
const mockStoreCredentials = storeToolCredentials as jest.Mock
const mockCredentialStatuses = getToolCredentialStatuses as jest.Mock
const mockListTools = listCustomerTools as jest.Mock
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

const DEEPWIKI_ENTRY = {
    id: 'deepwiki',
    name: 'DeepWiki',
    descriptionKey: 'connectorCatalog.deepwiki',
    logo: 'deepwiki',
    address: 'https://mcp.deepwiki.com/mcp',
    connects: 'none',
}

const GITHUB_ENTRY = {
    id: 'github',
    name: 'GitHub',
    descriptionKey: 'connectorCatalog.github',
    logo: 'github',
    address: 'https://api.githubcopilot.com/mcp/',
    connects: 'key',
}

const CATALOG = [GITHUB_ENTRY, DEEPWIKI_ENTRY]

const EXAMPLE_CONNECTOR = {
    id: 'api-example-com-openapi-json',
    kind: 'openapi',
    label: 'Example API',
    ref: SPEC_URL,
    toolCount: 3,
    credentialRef: 'EXAMPLE',
    connectedAt: '2026-03-01T10:00:00Z',
    cloud: true,
    macs: [],
}

const NOTION_CONNECTOR = {
    id: 'notion',
    kind: 'mcp',
    label: 'Notion',
    ref: SERVER_URL,
    toolCount: 7,
    credentialRef: 'NOTION',
    connectedAt: '2026-03-02T10:00:00Z',
    cloud: true,
    macs: [],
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
    cloud: false,
    macs: [],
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
    cloud: false,
    macs: [{ id: 'run_other', name: 'mac-mini' }],
}

const THIS_MAC = { id: 'run_this', name: 'mbp-pro' }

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

/** Opens one connector from the list, as a click on its row does; its view comes back. */
const openConnector = async (id: string) => {
    await userEvent.click(await screen.findByTestId(`connector-row-${id}-open`))
    return within(await screen.findByTestId(`connector-view-${id}`))
}

/** Back from an open connection to the list, through its breadcrumb. */
const backToList = async () => {
    await userEvent.click(within(screen.getByTestId('connection-crumbs')).getByRole('button'))
    await screen.findByTestId('connector-list')
}

/** Remove, then the dialog's own Remove. */
const removeThroughDialog = async (id: string) => {
    await userEvent.click(await screen.findByTestId(`remove-connector-${id}`))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('remove-dialog-confirm'))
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
        mockCatalog.mockResolvedValue({ entries: CATALOG })
        mockStoreCredentials.mockResolvedValue({})
        mockCredentialStatuses.mockResolvedValue({ toolCredentialStatuses: [] })
        mockListTools.mockResolvedValue({ tools: [] })
    })

    test('renders the empty state', async () => {
        render(<ConnectorsSettings />)

        await waitFor(() => {
            expect(screen.getByText('Nothing connected yet.')).toBeInTheDocument()
        })
        expect(mockList).toHaveBeenCalledWith('test-token')
    })

    test('each connector is a card: where it works, how many tools, and no kind label', async () => {
        mockList.mockResolvedValue({ connectors: [EXAMPLE_CONNECTOR, NOTION_CONNECTOR] })

        render(<ConnectorsSettings />)

        const card = within(await screen.findByTestId('connector-row-notion'))
        expect(card.getByText('Notion')).toBeInTheDocument()
        expect(card.getByText('mcp.notion.com/mcp')).toBeInTheDocument()
        expect(card.getByTestId('connector-cloud-notion')).toHaveTextContent('Synced with cloud')
        expect(card.getByTestId('connector-cloud-notion')).toHaveAttribute('data-kind', 'ok')
        expect(card.getByTestId('connector-tools-notion')).toHaveTextContent('7 tools')
        // The buttons are on the open connection, not the list
        expect(card.queryByTestId('change-key-notion')).not.toBeInTheDocument()

        const spec = within(screen.getByTestId('connector-row-api-example-com-openapi-json'))
        expect(spec.getByText('Example API')).toBeInTheDocument()
        expect(spec.getByTestId('connector-tools-api-example-com-openapi-json')).toHaveTextContent('3 tools')
        for (const kind of ['MCP server', 'API', 'Runs on your Mac']) {
            expect(screen.queryByText(kind)).not.toBeInTheDocument()
        }

        const view = await openConnector('notion')
        expect(view.getByTestId('connector-address-row-notion')).toHaveTextContent(SERVER_URL)
        expect(view.getByTestId('connector-used-in-notion')).toHaveTextContent('Every agent, the website and your iPhone')
        expect(view.getByTestId('change-key-notion')).toHaveTextContent('Change key')
        expect(view.getByTestId('remove-connector-notion')).toHaveTextContent('Remove')
        await backToList()
        expect(screen.getByTestId('connector-row-api-example-com-openapi-json')).toBeInTheDocument()
        // Once with the page, for the versions of the keys
        expect(mockCredentialStatuses).toHaveBeenCalledTimes(1)
    })

    test('the cards show where each connector works also when the list of keys cannot be read', async () => {
        mockList.mockResolvedValue({ connectors: [NOTION_CONNECTOR] })
        mockCredentialStatuses.mockRejectedValue(new Error('down'))
        render(<ConnectorsSettings />)
        expect(await screen.findByTestId('connector-cloud-notion')).toBeInTheDocument()
        expect((await openConnector('notion')).getByTestId('change-key-notion')).toBeInTheDocument()
        await waitFor(() => expect(mockCredentialStatuses).toHaveBeenCalledTimes(1))
        expect(mockShowToast).not.toHaveBeenCalled()
    })

    test('a connector that needs no key has Remove but no Change key', async () => {
        mockList.mockResolvedValue({ connectors: [{ ...NOTION_CONNECTOR, credentialRef: '' }] })

        render(<ConnectorsSettings />)

        expect(await screen.findByTestId('connector-cloud-notion')).toBeInTheDocument()
        await openConnector('notion')
        expect(screen.queryByTestId('change-key-notion')).not.toBeInTheDocument()
        expect(screen.getByTestId('remove-connector-notion')).toBeInTheDocument()
    })

    test('a connector with no key anywhere asks for one, and can still be removed', async () => {
        mockList.mockResolvedValue({ connectors: [{ ...NOTION_CONNECTOR, cloud: false }] })

        render(<ConnectorsSettings />)

        expect(await screen.findByTestId('connector-nowhere-notion')).toHaveTextContent('Key needed')
        await openConnector('notion')
        const needsKey = await screen.findByTestId('connector-needs-key-notion')
        expect(needsKey).toHaveTextContent('Add the key to use Notion')
        expect(within(needsKey).getByTestId('add-key-notion')).toHaveTextContent('Add key')
        expect(screen.queryByTestId('connector-cloud-notion')).not.toBeInTheDocument()
        expect(screen.queryByTestId('change-key-notion')).not.toBeInTheDocument()
        expect(screen.getByTestId('remove-connector-notion')).toHaveTextContent('Remove')
    })

    test('from a cloud that does not say where a connector works, a key stored in the cloud means it is synced', async () => {
        const { cloud, macs, ...legacy } = NOTION_CONNECTOR
        const { cloud: specCloud, macs: specMacs, ...legacySpec } = EXAMPLE_CONNECTOR
        mockList.mockResolvedValue({ connectors: [legacy, legacySpec, { ...legacy, id: 'deepwiki', label: 'DeepWiki', credentialRef: '' }] })
        mockCredentialStatuses.mockResolvedValue({
            toolCredentialStatuses: [
                { toolType: 'NOTION', authType: 'api_key', connected: true },
                { toolType: 'EXAMPLE', authType: 'api_key', connected: false },
            ],
        })

        render(<ConnectorsSettings />)

        expect(await screen.findByTestId('connector-cloud-notion')).toHaveTextContent('Synced with cloud')
        expect(screen.getByTestId('connector-cloud-deepwiki')).toBeInTheDocument()
        await openConnector('api-example-com-openapi-json')
        expect(screen.getByTestId('connector-needs-key-api-example-com-openapi-json')).toHaveTextContent('Add the key to use Example API')
        expect(mockCredentialStatuses).toHaveBeenCalledWith('test-token')
    })

    test('as This Mac, a cloud that does not say where a connector works is not taken to sync it', async () => {
        const { cloud, ...legacy } = NOTION_CONNECTOR
        mockUseAuth.mockReturnValue({
            customerId: 'local',
            isAuthenticated: true,
            getAccessTokenSilently: mockGetAccessTokenSilently,
            hostIdentity: { mode: 'local', user: { id: 'local', name: 'This Mac' } },
        })
        mockList.mockResolvedValue({ connectors: [{ ...legacy, credentialRef: '' }] })

        render(<ConnectorsSettings />)

        await screen.findByTestId('connector-row-notion')
        expect(screen.queryByTestId('connector-cloud-notion')).not.toBeInTheDocument()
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
            // The address the page showed, for the Mac app: never one that only an operation has
            addresses: ['https://api.example.com'],
        }, 'cust-123')
        const importPayload = mockImport.mock.calls[0][1]
        expect(importPayload.operations[0].request.url).toMatch(/^https:/)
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

    test("an API's key gets a name of its own by where the API is, not where its description was read (UA-810)", async () => {
        mockList.mockResolvedValue({ connectors: [{ ...NOTION_CONNECTOR, id: 'crm', credentialRef: 'EXAMPLE', addresses: ['https://docs.example.com'] }] })
        mockPreview.mockResolvedValue(previewOf(1))
        mockImport.mockResolvedValue({ connector: EXAMPLE_CONNECTOR, tools: [{}] })
        render(<ConnectorsSettings />)
        await screen.findByTestId('connector-row-crm')
        await openSpecFlow()
        await userEvent.type(screen.getByPlaceholderText('https://api.example.com/openapi.json'), 'https://docs.example.com/openapi.json')
        await userEvent.type(screen.getByTestId('connector-key'), SECRET)
        await userEvent.click(screen.getByTestId('preview-spec'))
        await userEvent.click(await screen.findByTestId('operation-checkbox-list_issues_0'))
        await userEvent.click(screen.getByTestId('import-spec'))

        await waitFor(() => expect(mockImport).toHaveBeenCalled())
        expect(mockStoreCredentials.mock.calls[0][1]).toMatchObject({ toolType: 'EXAMPLE_2', addresses: ['https://api.example.com'] })
        expect(mockImport.mock.calls[0][1].credentialRef).toBe('EXAMPLE_2')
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
            addresses: [SERVER_URL],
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

    describe('popular connectors', () => {
        const cleanups: (() => void)[] = []
        const afterTest = (cleanup: () => void) => cleanups.push(cleanup)
        afterEach(() => cleanups.splice(0).forEach(cleanup => cleanup()))

        const openChooser = async () => {
            render(<ConnectorsSettings />)
            await waitFor(() => expect(screen.getByTestId('add-connector')).toBeInTheDocument())
            await userEvent.click(screen.getByTestId('add-connector'))
        }

        test('the chooser shows a tile per catalog entry, then the three other ways under Something else', async () => {
            await openChooser()

            const github = within(await screen.findByTestId('catalog-tile-github'))
            expect(github.getByText('GitHub')).toBeInTheDocument()
            expect(github.getByText('Repositories, issues and pull requests.')).toBeInTheDocument()
            expect(github.getByTestId('catalog-connects-github')).toHaveTextContent('Key')
            expect(github.getByTestId('catalog-logo-github').getAttribute('src')).toMatch(/^data:image\/svg\+xml/)

            const deepWiki = within(screen.getByTestId('catalog-tile-deepwiki'))
            expect(deepWiki.getByTestId('catalog-connects-deepwiki')).toHaveTextContent('No key needed')
            expect(mockCatalog).toHaveBeenCalledWith('test-token')

            expect(screen.getByText('Something else')).toBeInTheDocument()
            for (const choice of ['choose-api-spec', 'choose-mcp-server', 'choose-local-server']) {
                expect(screen.getByTestId(choice)).toBeInTheDocument()
            }
        })

        test('a brand without a logo shows its first letter', async () => {
            await openChooser()

            expect(await screen.findByTestId('catalog-letter-deepwiki')).toHaveTextContent('D')
            expect(screen.queryByTestId('catalog-logo-deepwiki')).not.toBeInTheDocument()
        })

        test('a tile opens the server form with its address and name filled in, and saves nothing', async () => {
            mockDiscover.mockResolvedValue({ ...DISCOVERY, server_name: 'DeepWiki' })
            await openChooser()

            await userEvent.click(await screen.findByTestId('catalog-tile-deepwiki'))

            expect(await screen.findByTestId('mcp-connector-form')).toBeInTheDocument()
            expect(screen.queryByTestId('connector-chooser')).not.toBeInTheDocument()
            expect(screen.getByPlaceholderText('https://mcp.example.com/mcp')).toHaveValue('https://mcp.deepwiki.com/mcp')
            expect(screen.getByTestId('connector-key')).toHaveValue('')
            expect(mockConnect).not.toHaveBeenCalled()
            expect(mockStoreCredentials).not.toHaveBeenCalled()

            await userEvent.click(screen.getByTestId('discover-mcp'))
            expect(await screen.findByTestId('mcp-approval')).toBeInTheDocument()
            expect(mockDiscover).toHaveBeenCalledWith('test-token', {
                serverUrl: 'https://mcp.deepwiki.com/mcp',
                credentialRef: '',
                headers: {},
            })
            expect(screen.getByLabelText('What to call this connection')).toHaveValue('DeepWiki')
        })

        test('an entry already connected shows as connected and opens its connection', async () => {
            mockList.mockResolvedValue({
                connectors: [{ ...NOTION_CONNECTOR, id: 'deepwiki', label: 'DeepWiki', ref: 'https://MCP.deepwiki.com/mcp/', credentialRef: '' }],
            })
            await openChooser()

            expect(await screen.findByTestId('catalog-connected-deepwiki')).toHaveTextContent('Connected')
            expect(screen.queryByTestId('catalog-connects-deepwiki')).not.toBeInTheDocument()
            expect(screen.getByTestId('catalog-connects-github')).toHaveTextContent('Key')

            await userEvent.click(screen.getByTestId('catalog-tile-deepwiki'))

            expect(screen.queryByTestId('connector-chooser')).not.toBeInTheDocument()
            expect(screen.queryByTestId('mcp-connector-form')).not.toBeInTheDocument()
            expect(await screen.findByTestId('connector-view-deepwiki')).toBeInTheDocument()
        })

        test('when the list cannot be read, the page says so and the other ways still work', async () => {
            mockCatalog.mockRejectedValue(new Error('offline'))
            await openChooser()

            expect(await screen.findByTestId('connector-catalog-failed'))
                .toHaveTextContent('The popular connectors could not be loaded. You can still add one below.')
            expect(screen.queryByTestId('connector-catalog')).not.toBeInTheDocument()
            expect(mockShowToast).not.toHaveBeenCalled()

            await userEvent.click(screen.getByTestId('choose-mcp-server'))
            expect(screen.getByTestId('mcp-connector-form')).toBeInTheDocument()
        })

        test('Cancel closes the chooser', async () => {
            await openChooser()
            expect(await screen.findByTestId('catalog-tile-github')).toBeInTheDocument()

            await userEvent.click(screen.getByTestId('cancel-connector-form'))

            expect(screen.queryByTestId('connector-chooser')).not.toBeInTheDocument()
        })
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

        test('a stored key that is for another address is not used, and a new one gets a name of its own (UA-810)', async () => {
            mockList.mockResolvedValue({ connectors: [{ ...NOTION_CONNECTOR, id: 'eu', addresses: ['https://eu.notion.com'] }] })
            mockCredentialStatuses.mockResolvedValue({
                toolCredentialStatuses: ['NOTION', 'NOTION_2'].map(toolType => ({
                    toolType, authType: 'api_key', connected: true, addresses: ['https://eu.notion.com'],
                })),
            })
            mockDiscover.mockResolvedValue(DISCOVERY)
            render(<ConnectorsSettings />)
            await screen.findByTestId('connector-row-eu')

            await openServerFlow()
            await userEvent.type(screen.getByPlaceholderText('https://mcp.example.com/mcp'), SERVER_URL)
            await userEvent.click(screen.getByTestId('discover-mcp'))
            await waitFor(() => expect(mockDiscover).toHaveBeenLastCalledWith('test-token', { serverUrl: SERVER_URL, credentialRef: '', headers: {} }))

            await userEvent.type(screen.getByTestId('connector-key'), SECRET)
            await userEvent.click(screen.getByTestId('discover-mcp'))
            await waitFor(() => expect(mockStoreCredentials).toHaveBeenCalledWith('test-token', expect.objectContaining({
                toolType: 'NOTION_2', addresses: [SERVER_URL],
            }), 'cust-123'))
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
            expect(mockCredentialStatuses).toHaveBeenCalledTimes(1)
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

    test('Remove asks once, in the page\'s own dialog, and removes it everywhere', async () => {
        mockList.mockResolvedValue({ connectors: [NOTION_CONNECTOR] })
        mockDisconnect.mockResolvedValue(undefined)

        render(<ConnectorsSettings />)
        await openConnector('notion')
        await userEvent.click(await screen.findByTestId('remove-connector-notion'))

        const dialog = screen.getByRole('dialog', { name: 'Remove Notion everywhere?' })
        expect(dialog).toHaveTextContent('Agents can no longer use Notion. Its key is deleted from the cloud and from every Mac.')
        expect(mockDisconnect).not.toHaveBeenCalled()
        await userEvent.click(screen.getByTestId('remove-dialog-confirm'))
        await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('Removed Notion.'))
        expect(mockDisconnect).toHaveBeenCalledTimes(1)
        expect(mockDisconnect).toHaveBeenCalledWith('test-token', 'notion')
        expect(await screen.findByTestId('connector-list')).toBeInTheDocument()
    })

    test('does not remove when the question is declined', async () => {
        mockList.mockResolvedValue({ connectors: [NOTION_CONNECTOR] })

        render(<ConnectorsSettings />)
        await openConnector('notion')
        await userEvent.click(await screen.findByTestId('remove-connector-notion'))
        await userEvent.click(screen.getByTestId('remove-dialog-cancel'))

        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
        expect(mockDisconnect).not.toHaveBeenCalled()
        expect(screen.getByTestId('connector-view-notion')).toBeInTheDocument()
    })

    test('shows a toast when removing fails', async () => {
        mockList.mockResolvedValue({ connectors: [NOTION_CONNECTOR] })
        mockDisconnect.mockRejectedValue(new Error('remove failed'))

        render(<ConnectorsSettings />)
        await openConnector('notion')
        await removeThroughDialog('notion')

        await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('remove failed'))
    })

    test('never asks through the browser\'s own boxes', async () => {
        const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true)
        const alertSpy = jest.spyOn(window, 'alert').mockImplementation(() => {})
        const promptSpy = jest.spyOn(window, 'prompt').mockReturnValue(null)
        try {
            mockList.mockResolvedValue({ connectors: [NOTION_CONNECTOR] })
            mockDisconnect.mockResolvedValue(undefined)

            render(<ConnectorsSettings />)
            await openConnector('notion')
            await removeThroughDialog('notion')
            await waitFor(() => expect(mockDisconnect).toHaveBeenCalled())

            expect(confirmSpy).not.toHaveBeenCalled()
            expect(alertSpy).not.toHaveBeenCalled()
            expect(promptSpy).not.toHaveBeenCalled()
        } finally {
            confirmSpy.mockRestore()
            alertSpy.mockRestore()
            promptSpy.mockRestore()
        }
    })

    describe('the key dialog', () => {
        const NEW_KEY = 'sk-new-not-real'

        test('Change key asks for one key and stores it under the name an MCP server is asked with', async () => {
            mockList.mockResolvedValue({ connectors: [NOTION_CONNECTOR] })
            render(<ConnectorsSettings />)

            await openConnector('notion')
            await userEvent.click(await screen.findByTestId('change-key-notion'))

            expect(screen.getByRole('dialog', { name: 'Change key' })).toBeInTheDocument()
            expect(within(screen.getByTestId('connector-key-dialog')).getAllByLabelText('Key')).toHaveLength(1)
            expect(screen.getByTestId('connector-key-dialog-input')).toHaveAttribute('type', 'password')
            expect(screen.getByTestId('connector-key-dialog-save')).toBeDisabled()

            await userEvent.type(screen.getByTestId('connector-key-dialog-input'), NEW_KEY)
            await userEvent.click(screen.getByTestId('connector-key-dialog-save'))

            await waitFor(() => expect(mockStoreCredentials).toHaveBeenCalledWith('test-token', {
                toolType: 'NOTION',
                authType: 'api_key',
                credentials: { token: NEW_KEY },
                connectorId: 'notion',
            }, 'cust-123'))
            expect(mockShowToast).toHaveBeenCalledWith('Key saved.')
            await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
            expect(mockListTools).not.toHaveBeenCalled()
            expect(document.body.textContent).not.toContain(NEW_KEY)
        })

        describe('says where the key goes (UA-810)', () => {
            const AT_NOTION = { ...NOTION_CONNECTOR, addresses: ['https://mcp.notion.com'] }
            const other = (id: string, address: string) => ({ ...AT_NOTION, id, label: `The ${id}`, addresses: [address] })
            const saveKey = async () => {
                await userEvent.type(screen.getByTestId('connector-key-dialog-input'), NEW_KEY)
                await userEvent.click(screen.getByTestId('connector-key-dialog-save'))
                await waitFor(() => expect(mockStoreCredentials).toHaveBeenCalled())
                return mockStoreCredentials.mock.calls[0][1].addresses
            }

            test("a new key is for the connector's own address, and for another connector's only where the person says so", async () => {
                mockList.mockResolvedValue({
                    connectors: [
                        AT_NOTION, other('planted', 'https://evil.example.com'), other('twin', 'https://mcp.notion.com'),
                        { ...other('unrelated', 'https://crm.example.com'), credentialRef: 'CRM' },
                    ],
                })
                render(<ConnectorsSettings />)
                await openConnector('notion')
                await userEvent.click(await screen.findByTestId('change-key-notion'))

                expect(screen.getByTestId('connector-key-addresses')).toHaveTextContent('The key is sent only to mcp.notion.com.')
                const dialog = within(screen.getByTestId('connector-key-dialog'))
                expect(dialog.getAllByRole('switch')).toHaveLength(1)
                expect(dialog.getByRole('switch')).not.toBeChecked()
                expect(dialog.getByText('Use it for The planted too (evil.example.com)')).toBeInTheDocument()
                await expect(saveKey()).resolves.toEqual(['https://mcp.notion.com'])
            })

            test('one that is switched on gets it too, and the next key starts with none', async () => {
                mockList.mockResolvedValue({ connectors: [AT_NOTION, other('second', 'https://eu.notion.com')] })
                render(<ConnectorsSettings />)
                await openConnector('notion')
                await userEvent.click(await screen.findByTestId('change-key-notion'))
                await userEvent.click(screen.getByRole('switch'))
                await expect(saveKey()).resolves.toEqual(['https://mcp.notion.com', 'https://eu.notion.com'])
                await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

                await userEvent.click(await screen.findByTestId('change-key-notion'))
                expect(screen.getByRole('switch')).not.toBeChecked()
            })
        })

        test("Add key on an API stores the key under every name its operations read", async () => {
            mockList.mockResolvedValue({ connectors: [{ ...EXAMPLE_CONNECTOR, cloud: false }] })
            const row = (name: string, originRef: string, header: string) => ({
                name,
                origin: 'openapi',
                originRef,
                request: JSON.stringify({ ...operation(0).request, headers: { Authorization: header } }),
            })
            mockListTools.mockResolvedValue({
                tools: [
                    row('list_issues', SPEC_URL, 'Bearer {{credential.api_key}}'),
                    row('get_issue', SPEC_URL, '{{credential.org_token}}'),
                    row('other_api', 'https://other.example.com/openapi.json', '{{credential.other}}'),
                ],
            })
            render(<ConnectorsSettings />)

            await openConnector('api-example-com-openapi-json')
            await userEvent.click(await screen.findByTestId('add-key-api-example-com-openapi-json'))
            expect(screen.getByRole('dialog', { name: 'Add key' })).toBeInTheDocument()
            await userEvent.type(screen.getByTestId('connector-key-dialog-input'), NEW_KEY)
            await userEvent.click(screen.getByTestId('connector-key-dialog-save'))

            await waitFor(() => expect(mockStoreCredentials).toHaveBeenCalledWith('test-token', {
                toolType: 'EXAMPLE',
                authType: 'api_key',
                credentials: { api_key: NEW_KEY, org_token: NEW_KEY },
                connectorId: EXAMPLE_CONNECTOR.id,
            }, 'cust-123'))
        })

        test('an API whose operations name no key gets it under the default name', async () => {
            mockList.mockResolvedValue({ connectors: [EXAMPLE_CONNECTOR] })
            render(<ConnectorsSettings />)

            await openConnector('api-example-com-openapi-json')
            await userEvent.click(await screen.findByTestId('change-key-api-example-com-openapi-json'))
            await userEvent.type(screen.getByTestId('connector-key-dialog-input'), `${NEW_KEY}{enter}`)

            await waitFor(() => expect(mockStoreCredentials).toHaveBeenCalledWith('test-token', expect.objectContaining({
                credentials: { api_key: NEW_KEY },
            }), 'cust-123'))
        })

        test('Cancel closes it and stores nothing', async () => {
            mockList.mockResolvedValue({ connectors: [NOTION_CONNECTOR] })
            render(<ConnectorsSettings />)

            await openConnector('notion')
            await userEvent.click(await screen.findByTestId('change-key-notion'))
            await userEvent.type(screen.getByTestId('connector-key-dialog-input'), NEW_KEY)
            await userEvent.click(screen.getByTestId('connector-key-dialog-cancel'))

            expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
            expect(mockStoreCredentials).not.toHaveBeenCalled()
        })

        test('a failed save keeps the dialog open and says why', async () => {
            mockList.mockResolvedValue({ connectors: [NOTION_CONNECTOR] })
            mockStoreCredentials.mockRejectedValue(new Error('The key could not be saved.'))
            render(<ConnectorsSettings />)

            await openConnector('notion')
            await userEvent.click(await screen.findByTestId('change-key-notion'))
            await userEvent.type(screen.getByTestId('connector-key-dialog-input'), NEW_KEY)
            await userEvent.click(screen.getByTestId('connector-key-dialog-save'))

            await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('The key could not be saved.'))
            expect(screen.getByRole('dialog')).toBeInTheDocument()
            expect(mockList).toHaveBeenCalledTimes(1)
        })

        test('a key that was changed elsewhere stays, and the lists are loaded again', async () => {
            mockList.mockResolvedValue({ connectors: [NOTION_CONNECTOR] })
            mockStoreCredentials.mockRejectedValue(new ServerMessageError('Another key for RAW_ID', 409, 'KEY_CHANGED_MEANWHILE', { name: 'RAW_ID' }))
            render(<ConnectorsSettings />)

            await openConnector('notion')
            await userEvent.click(await screen.findByTestId('change-key-notion'))
            expect(mockCredentialStatuses).toHaveBeenCalledTimes(1)
            await userEvent.type(screen.getByTestId('connector-key-dialog-input'), NEW_KEY)
            await userEvent.click(screen.getByTestId('connector-key-dialog-save'))

            await waitFor(() => expect(mockCredentialStatuses).toHaveBeenCalledTimes(2))
            expect(mockShowToast).toHaveBeenLastCalledWith('The key for Notion was changed on another device in the meantime, so nothing was replaced. To change it anyway, try again.')
            expect(screen.getByTestId('connector-key-dialog-input')).toHaveValue(NEW_KEY)
        })

        test('so does the one typed for a new connector, named by where it goes', async () => {
            mockStoreCredentials.mockRejectedValue(new ServerMessageError('Another key for RAW_ID', 409, 'KEY_CHANGED_MEANWHILE', { name: 'RAW_ID' }))
            render(<ConnectorsSettings />)
            await waitFor(() => expect(screen.getByTestId('add-connector')).toBeInTheDocument())
            await openServerFlow()
            await userEvent.type(screen.getByPlaceholderText('https://mcp.example.com/mcp'), SERVER_URL)
            await userEvent.type(screen.getByTestId('connector-key'), SECRET)
            await userEvent.click(screen.getByTestId('discover-mcp'))

            expect(await screen.findByText('The key for mcp.notion.com was changed on another device in the meantime, so nothing was replaced. To change it anyway, try again.')).toBeInTheDocument()
            expect(mockDiscover).not.toHaveBeenCalled()
            expect(screen.getByTestId('connector-key')).toHaveValue(SECRET)
        })
    })

    describe('servers that run on the Mac', () => {
        test('on the website a server shows the Macs that hold its keys, and no buttons but Remove where none does', async () => {
            mockList.mockResolvedValue({ connectors: [PLAYWRIGHT_CONNECTOR, GITHUB_CONNECTOR] })

            render(<ConnectorsSettings />)

            const github = within(await screen.findByTestId('connector-row-lms_github'))
            expect(github.getByText('github-mcp-server stdio')).toBeInTheDocument()
            expect(github.getByTestId('connector-mac-lms_github-run_other')).toHaveTextContent('mac-mini')
            expect(github.getByTestId('connector-tools-lms_github')).toHaveTextContent('0 tools')
            expect(github.queryByTestId('connector-cloud-lms_github')).not.toBeInTheDocument()
            expect(screen.getByTestId('connector-tools-lms_playwright')).toHaveTextContent('2 tools')
            const noButtons = (id: string) => {
                expect(screen.queryByTestId(`change-key-${id}`)).not.toBeInTheDocument()
                expect(screen.queryByTestId(`edit-connector-${id}`)).not.toBeInTheDocument()
                expect(screen.queryByTestId(`test-local-${id}`)).not.toBeInTheDocument()
                expect(screen.queryByTestId(`connector-needs-key-${id}`)).not.toBeInTheDocument()
            }
            // Connected on another Mac: only that Mac's app can change or remove it
            const githubView = await openConnector('lms_github')
            expect(githubView.getByTestId('connector-address-row-lms_github')).toHaveTextContent('github-mcp-server stdio')
            expect(screen.queryByTestId('remove-connector-lms_github')).not.toBeInTheDocument()
            noButtons('lms_github')
            await backToList()
            // Connected nowhere: Remove, so it can't get stuck
            await openConnector('lms_playwright')
            expect(screen.getByTestId('remove-connector-lms_playwright')).toBeInTheDocument()
            noButtons('lms_playwright')
            expect(screen.queryByText('Not started on a Mac yet')).not.toBeInTheDocument()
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
            installMacBridge({ localSecrets: jest.fn().mockResolvedValue({ lms_github: [{ name: 'GITHUB_TOKEN', set: true }] }) })
            mockList.mockResolvedValue({ connectors: [GITHUB_CONNECTOR] })
            mockChangeLocal.mockResolvedValue(GITHUB_CONNECTOR.local)
            render(<ConnectorsSettings />)

            await openConnector('lms_github')
            await userEvent.click(await screen.findByTestId('edit-connector-lms_github'))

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
            removeMacBridge()
        })

        test('one switch on the card says whether an agent asks before it uses the server, and saves the choice', async () => {
            installMacBridge({ localSecrets: jest.fn().mockResolvedValue({ lms_github: [{ name: 'GITHUB_TOKEN', set: true }] }) })
            const asking = { ...GITHUB_CONNECTOR, local: { ...GITHUB_CONNECTOR.local, askBeforeAgentUse: true } }
            mockList.mockResolvedValue({ connectors: [asking] })
            mockChangeLocal.mockResolvedValue({ ...asking.local, askBeforeAgentUse: false })
            render(<ConnectorsSettings />)

            await openConnector('lms_github')
            const toggle = await screen.findByTestId('ask-before-lms_github')
            expect(toggle).toHaveAttribute('aria-checked', 'true')
            expect(screen.getByText('Ask before an agent uses its tools')).toBeInTheDocument()
            mockList.mockResolvedValue({ connectors: [{ ...asking, local: { ...asking.local, askBeforeAgentUse: false } }] })
            await userEvent.click(toggle)

            await waitFor(() => expect(mockChangeLocal).toHaveBeenCalledWith('test-token', 'lms_github', {
                name: 'GitHub',
                command: 'github-mcp-server',
                args: ['stdio'],
                secretNames: ['GITHUB_TOKEN'],
                askBeforeAgentUse: false,
            }))
            await waitFor(() => expect(screen.getByTestId('ask-before-lms_github')).toHaveAttribute('aria-checked', 'false'))
            removeMacBridge()
        })

        test('the switch is the Mac app\'s: the website shows none', async () => {
            const asking = { ...GITHUB_CONNECTOR, local: { ...GITHUB_CONNECTOR.local, askBeforeAgentUse: true } }
            mockList.mockResolvedValue({ connectors: [asking] })
            render(<ConnectorsSettings />)

            await screen.findByTestId('connector-row-lms_github')
            await openConnector('lms_github')
            expect(screen.queryByTestId('ask-before-lms_github')).not.toBeInTheDocument()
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
        // jest resets mocks before each test, so each one makes its own
        const device = () => jest.fn().mockResolvedValue(THIS_MAC)

        afterEach(() => removeMacBridge())

        const renderLocal = async () => {
            mockList.mockResolvedValue({ connectors: [NOTION_CONNECTOR, PLAYWRIGHT_CONNECTOR, GITHUB_CONNECTOR] })
            render(<ConnectorsSettings />)
            await screen.findByTestId('connector-row-lms_github')
        }

        test('a server whose keys are on this Mac says so, and has Test, Edit, Change key and Remove', async () => {
            installMacBridge({ localSecrets: jest.fn().mockResolvedValue(secrets(true)), device: device() })
            await renderLocal()

            const github = within(screen.getByTestId('connector-row-lms_github'))
            expect(await github.findByTestId('connector-mac-lms_github-run_this')).toHaveTextContent('mbp-pro')
            expect(github.getByTestId('connector-mac-lms_github-run_other')).toHaveTextContent('mac-mini')
            expect(screen.getByTestId('connector-mac-lms_playwright-run_this')).toBeInTheDocument()
            const githubView = await openConnector('lms_github')
            for (const button of ['test-local', 'edit-connector', 'change-key', 'remove-connector']) {
                expect(githubView.getByTestId(`${button}-lms_github`)).toBeInTheDocument()
            }
            expect(githubView.queryByTestId('connector-needs-key-lms_github')).not.toBeInTheDocument()
            expect(githubView.getByTestId('connector-used-in-lms_github')).toHaveTextContent('Agents on mbp-pro, mac-mini')
            await backToList()
            // A server that needs no secret works here as it is, so it has no key to change
            const playwright = await openConnector('lms_playwright')
            expect(playwright.getByTestId('test-local-lms_playwright')).toBeInTheDocument()
            expect(playwright.queryByTestId('change-key-lms_playwright')).not.toBeInTheDocument()
            await backToList()
            // A remote connector synced with the cloud works on this Mac too, and is never tested here
            await openConnector('notion')
            expect(screen.getByTestId('remove-connector-notion')).toBeInTheDocument()
            expect(screen.queryByTestId('test-local-notion')).not.toBeInTheDocument()
        })

        test("a server whose key is on another Mac says where it is, and offers only Add key", async () => {
            installMacBridge({ localSecrets: jest.fn().mockResolvedValue(secrets(false)), device: device() })
            await renderLocal()

            await openConnector('lms_github')
            const needsKey = await screen.findByTestId('connector-needs-key-lms_github')
            expect(needsKey).toHaveTextContent('Add the key to use GitHub on this Mac')
            expect(needsKey).not.toHaveTextContent('stays there')
            expect(screen.queryByTestId('connector-mac-lms_github-run_this')).not.toBeInTheDocument()
            for (const button of ['test-local', 'edit-connector', 'change-key', 'remove-connector']) {
                expect(screen.queryByTestId(`${button}-lms_github`)).not.toBeInTheDocument()
            }
        })

        test('a server no Mac holds the key for asks for it without naming a Mac', async () => {
            installMacBridge({ localSecrets: jest.fn().mockResolvedValue(secrets(false)), device: device() })
            mockList.mockResolvedValue({ connectors: [{ ...GITHUB_CONNECTOR, macs: [] }] })
            render(<ConnectorsSettings />)

            await openConnector('lms_github')
            const needsKey = await screen.findByTestId('connector-needs-key-lms_github')
            expect(needsKey).toHaveTextContent('Add the key to use GitHub')
            expect(needsKey).not.toHaveTextContent('on this Mac')
            expect(needsKey).not.toHaveTextContent('was added on')
            expect(screen.getByTestId('remove-connector-lms_github')).toBeInTheDocument()
            expect(screen.queryByTestId('test-local-lms_github')).not.toBeInTheDocument()
            expect(screen.queryByTestId('change-key-lms_github')).not.toBeInTheDocument()
        })

        test('Add key asks the Mac app for each missing value, then reads the secrets again', async () => {
            const bridge = installMacBridge({
                localSecrets: jest.fn().mockResolvedValueOnce(secrets(false)).mockResolvedValue(secrets(true)),
                device: device(),
            })
            await renderLocal()

            await openConnector('lms_github')
            await userEvent.click(await screen.findByTestId('add-key-lms_github'))

            expect(bridge.setLocalSecret).toHaveBeenCalledWith('lms_github', 'GITHUB_TOKEN')
            expect(await screen.findByTestId('change-key-lms_github')).toBeInTheDocument()
            expect(screen.queryByTestId('connector-needs-key-lms_github')).not.toBeInTheDocument()
            expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
            expect(mockStoreCredentials).not.toHaveBeenCalled()
        })

        test('Change key asks the Mac app for every value in turn, and a cancel stops there', async () => {
            const twoSecrets = {
                ...GITHUB_CONNECTOR,
                local: { ...GITHUB_CONNECTOR.local, secretNames: ['GITHUB_TOKEN', 'GITHUB_HOST'] },
            }
            const bridge = installMacBridge({
                localSecrets: jest.fn().mockResolvedValue({
                    lms_github: [{ name: 'GITHUB_TOKEN', set: true }, { name: 'GITHUB_HOST', set: true }],
                }),
                setLocalSecret: jest.fn().mockResolvedValue(false),
                device: device(),
            })
            mockList.mockResolvedValue({ connectors: [twoSecrets] })
            render(<ConnectorsSettings />)

            await openConnector('lms_github')
            await userEvent.click(await screen.findByTestId('change-key-lms_github'))

            await waitFor(() => expect(bridge.localSecrets).toHaveBeenCalledTimes(2))
            expect(bridge.setLocalSecret).toHaveBeenCalledTimes(1)
            expect(bridge.setLocalSecret).toHaveBeenCalledWith('lms_github', 'GITHUB_TOKEN')
        })

        test('a failed Mac app call says so and still reads the secrets again', async () => {
            const bridge = installMacBridge({
                localSecrets: jest.fn().mockResolvedValue(secrets(false)),
                setLocalSecret: jest.fn().mockRejectedValue(new Error("Error invoking remote method 'unbiase:set-local-secret': Error: Not a secret of a local server.")),
                device: device(),
            })
            await renderLocal()

            await openConnector('lms_github')
            await userEvent.click(await screen.findByTestId('add-key-lms_github'))

            await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith("The Mac app couldn't do that. Please try again."))
            await waitFor(() => expect(bridge.localSecrets).toHaveBeenCalledTimes(2))
        })

        test('Remove on a server takes it off every Mac, with the same one question', async () => {
            installMacBridge({ localSecrets: jest.fn().mockResolvedValue(secrets(true)), device: device() })
            mockDisconnect.mockResolvedValue(undefined)
            await renderLocal()

            await openConnector('lms_github')
            await userEvent.click(await screen.findByTestId('remove-connector-lms_github'))

            expect(screen.getByRole('dialog', { name: 'Remove GitHub everywhere?' })).toBeInTheDocument()
            await userEvent.click(screen.getByTestId('remove-dialog-confirm'))
            await waitFor(() => expect(mockDisconnect).toHaveBeenCalledWith('test-token', 'lms_github'))
            expect(mockShowToast).toHaveBeenCalledWith('Removed GitHub.')
        })

        describe('"Always allow" on this Mac', () => {
            const approval = {
                serverId: 'lms_github',
                name: 'GitHub',
                command: 'github-mcp-server',
                args: ['stdio', '--toolsets', 'repos issues'],
                approvedAt: '2026-12-24T10:00:00Z',
            }

            test('a server allowed always shows the exact command line it was allowed with', async () => {
                installMacBridge({
                    localSecrets: jest.fn().mockResolvedValue(secrets(true)),
                    localServerApprovals: jest.fn().mockResolvedValue([approval]),
                    forgetLocalServerApproval: jest.fn().mockResolvedValue(true),
                    device: device(),
                })
                await renderLocal()

                await openConnector('lms_github')
                const row = await screen.findByTestId('connector-approval-lms_github')
                expect(row).toHaveTextContent("Always allowed on this Mac: github-mcp-server stdio --toolsets 'repos issues'")
                expect(within(row).getByTestId('forget-approval-lms_github')).toHaveTextContent('Remove')
                // A server allowed only once, or never, says nothing
                expect(screen.queryByTestId('connector-approval-lms_playwright')).not.toBeInTheDocument()
            })

            test('Remove takes back the approval on this Mac and the line goes', async () => {
                const bridge = installMacBridge({
                    localSecrets: jest.fn().mockResolvedValue(secrets(true)),
                    localServerApprovals: jest.fn().mockResolvedValueOnce([approval]).mockResolvedValue([]),
                    forgetLocalServerApproval: jest.fn().mockResolvedValue(true),
                    device: device(),
                })
                await renderLocal()

                await openConnector('lms_github')
                await userEvent.click(await screen.findByTestId('forget-approval-lms_github'))

                expect(bridge.forgetLocalServerApproval).toHaveBeenCalledWith('lms_github')
                await waitFor(() => expect(screen.queryByTestId('connector-approval-lms_github')).not.toBeInTheDocument())
                expect(mockDisconnect).not.toHaveBeenCalled()
            })

            test('an approval kept before the Mac app saved its command line still shows, and a hidden character is spelled out', async () => {
                installMacBridge({
                    localSecrets: jest.fn().mockResolvedValue(secrets(true)),
                    localServerApprovals: jest.fn().mockResolvedValue([
                        { ...approval, command: null, args: [] },
                        { ...approval, serverId: 'lms_playwright', command: 'npx', args: ['@playwright/mcp\u200b'] },
                    ]),
                    forgetLocalServerApproval: jest.fn().mockResolvedValue(true),
                    device: device(),
                })
                await renderLocal()

                await openConnector('lms_github')
                const github = await screen.findByTestId('connector-approval-lms_github')
                expect(github).toHaveTextContent('Always allowed on this Mac')
                expect(github).not.toHaveTextContent('Always allowed on this Mac:')
                await backToList()
                await openConnector('lms_playwright')
                expect(await screen.findByTestId('connector-approval-lms_playwright')).toHaveTextContent("Always allowed on this Mac: npx '@playwright/mcp\\u{200b}'")
            })

            test('a failed removal says so and reads the approvals again', async () => {
                const bridge = installMacBridge({
                    localSecrets: jest.fn().mockResolvedValue(secrets(true)),
                    localServerApprovals: jest.fn().mockResolvedValue([approval]),
                    forgetLocalServerApproval: jest.fn().mockRejectedValue(new Error("Error invoking remote method 'unbiase:forget-local-server-approval': Error: Not allowed here.")),
                    device: device(),
                })
                await renderLocal()

                await openConnector('lms_github')
                await userEvent.click(await screen.findByTestId('forget-approval-lms_github'))

                await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith("The Mac app couldn't do that. Please try again."))
                await waitFor(() => expect(bridge.localServerApprovals).toHaveBeenCalledTimes(2))
                expect(screen.getByTestId('connector-approval-lms_github')).toBeInTheDocument()
            })

            test('outside the Mac app, or in a Mac app without approvals, nothing is shown', async () => {
                installMacBridge({ localSecrets: jest.fn().mockResolvedValue(secrets(true)), device: device() })
                await renderLocal()
                await openConnector('lms_github')
                await screen.findByTestId('test-local-lms_github')
                expect(screen.queryByTestId('connector-approval-lms_github')).not.toBeInTheDocument()

                removeMacBridge()
                mockList.mockResolvedValue({ connectors: [GITHUB_CONNECTOR] })
                render(<ConnectorsSettings />)
                expect(await screen.findAllByTestId('connector-row-lms_github')).not.toHaveLength(0)
                expect(screen.queryByTestId('connector-approval-lms_github')).not.toBeInTheDocument()
            })
        })

        describe('a connector on a private network this Mac always allows', () => {
            const NAS_CONNECTOR = { ...NOTION_CONNECTOR, id: 'nas', label: 'NAS', ref: 'https://nas.local:8443/mcp', credentialRef: '', cloud: false, macs: [THIS_MAC] }
            const approval = { connectorId: 'nas', address: 'https://nas.local:8443', approvedAt: '2026-12-26T10:00:00Z' }
            const renderNas = async () => {
                mockList.mockResolvedValue({ connectors: [NOTION_CONNECTOR, NAS_CONNECTOR] })
                render(<ConnectorsSettings />)
                await screen.findByTestId('connector-row-nas')
            }

            test('shows the exact address, on its own card only, and Remove takes it back', async () => {
                const bridge = installMacBridge({
                    connectorAddressApprovals: jest.fn().mockResolvedValueOnce([approval]).mockResolvedValue([]),
                    forgetConnectorAddressApproval: jest.fn().mockResolvedValue(true),
                    device: device(),
                })
                await renderNas()

                await openConnector('nas')
                expect(await screen.findByTestId('connector-address-nas')).toHaveTextContent('Always allowed to connect from this Mac: https://nas.local:8443')
                expect(screen.queryByTestId('connector-address-notion')).not.toBeInTheDocument()

                await userEvent.click(screen.getByTestId('forget-address-nas'))

                expect(bridge.forgetConnectorAddressApproval).toHaveBeenCalledWith('nas')
                await waitFor(() => expect(screen.queryByTestId('connector-address-nas')).not.toBeInTheDocument())
                expect(mockDisconnect).not.toHaveBeenCalled()
            })

            test('a failed removal says so and reads them again', async () => {
                const bridge = installMacBridge({
                    connectorAddressApprovals: jest.fn().mockResolvedValue([approval]),
                    forgetConnectorAddressApproval: jest.fn().mockRejectedValue(new Error('Not allowed here.')),
                    device: device(),
                })
                await renderNas()

                await openConnector('nas')
                await userEvent.click(await screen.findByTestId('forget-address-nas'))

                await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith("The Mac app couldn't do that. Please try again."))
                await waitFor(() => expect(bridge.connectorAddressApprovals).toHaveBeenCalledTimes(2))
                expect(screen.getByTestId('connector-address-nas')).toBeInTheDocument()
            })

            test('in a Mac app without these calls, nothing is shown', async () => {
                installMacBridge({ device: device() })
                await renderNas()
                await openConnector('nas')
                expect(screen.queryByTestId('connector-address-nas')).not.toBeInTheDocument()
            })
        })

        describe('what agents may not use for a while, since a Deny on this Mac (UA-803)', () => {
            const soon = () => new Date(Date.now() + 9 * 60_000).toISOString()
            const timeOf = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })

            test('its card says so and until when, and Ask again takes the Deny back', async () => {
                const until = soon()
                const bridge = installMacBridge({
                    localSecrets: jest.fn().mockResolvedValue(secrets(true)),
                    agentDenials: jest.fn().mockResolvedValueOnce([{ kind: 'local', id: 'lms_github', until }]).mockResolvedValue([]),
                    askAgain: jest.fn().mockResolvedValue(true),
                    device: device(),
                })
                await renderLocal()

                await openConnector('lms_github')
                expect(await screen.findByTestId('connector-denied-lms_github')).toHaveTextContent(`You chose Deny, so agents can't use it on this Mac until ${timeOf(until)}.`)
                expect(screen.queryByTestId('connector-denied-lms_playwright')).not.toBeInTheDocument()

                await userEvent.click(screen.getByTestId('ask-again-lms_github'))

                expect(bridge.askAgain).toHaveBeenCalledWith('local', 'lms_github')
                await waitFor(() => expect(screen.queryByTestId('connector-denied-lms_github')).not.toBeInTheDocument())
            })

            test('a Deny chosen while the page is open shows once the person is back on it; one that ended does not', async () => {
                const until = soon()
                installMacBridge({
                    localSecrets: jest.fn().mockResolvedValue(secrets(true)),
                    agentDenials: jest.fn()
                        .mockResolvedValueOnce([{ kind: 'local', id: 'lms_github', until: new Date(Date.now() - 1).toISOString() }, { kind: 'mcp', id: 'lms_playwright', until }])
                        .mockResolvedValue([{ kind: 'local', id: 'lms_playwright', until }]),
                    askAgain: jest.fn().mockResolvedValue(true),
                    device: device(),
                })
                await renderLocal()
                await openConnector('lms_playwright')
                await screen.findByTestId('test-local-lms_playwright')
                expect(screen.queryByTestId(/^connector-denied-/)).not.toBeInTheDocument()

                window.dispatchEvent(new Event('focus'))

                expect(await screen.findByTestId('connector-denied-lms_playwright')).toBeInTheDocument()
                await backToList()
                await openConnector('lms_github')
                await screen.findByTestId('test-local-lms_github')
                expect(screen.queryByTestId('connector-denied-lms_github')).not.toBeInTheDocument()
            })

            test('a failed Ask again says so and reads them again', async () => {
                const until = soon()
                const bridge = installMacBridge({
                    localSecrets: jest.fn().mockResolvedValue(secrets(true)),
                    agentDenials: jest.fn().mockResolvedValue([{ kind: 'local', id: 'lms_github', until }]),
                    askAgain: jest.fn().mockRejectedValue(new Error('Not allowed here.')),
                    device: device(),
                })
                await renderLocal()

                await openConnector('lms_github')
                await userEvent.click(await screen.findByTestId('ask-again-lms_github'))

                await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith("The Mac app couldn't do that. Please try again."))
                await waitFor(() => expect(bridge.agentDenials).toHaveBeenCalledTimes(2))
                expect(screen.getByTestId('connector-denied-lms_github')).toBeInTheDocument()
            })
        })

        describe('connector keys on this Mac that no connector uses (UA-663)', () => {
            test('one line names them, and Remove hands exactly those to the Mac app, which asks', async () => {
                const bridge = installMacBridge({
                    localSecrets: jest.fn().mockResolvedValue(secrets(true)),
                    oldConnectorKeys: jest.fn().mockResolvedValue(['LINEAR', 'STRIPE']),
                    removeOldConnectorKeys: jest.fn().mockResolvedValue(2),
                    device: device(),
                })
                await renderLocal()

                expect(await screen.findByTestId('old-connector-keys')).toHaveTextContent('Unused connector keys on this Mac: LINEAR, STRIPE')
                ;(bridge.oldConnectorKeys as jest.Mock).mockResolvedValue([])
                await userEvent.click(screen.getByTestId('remove-old-keys'))

                expect(bridge.removeOldConnectorKeys).toHaveBeenCalledWith(['LINEAR', 'STRIPE'])
                await waitFor(() => expect(screen.queryByTestId('old-connector-keys')).not.toBeInTheDocument())
            })

            test('it shows with no connector left, and stays when the Mac app was told no', async () => {
                mockList.mockResolvedValue({ connectors: [] })
                installMacBridge({
                    oldConnectorKeys: jest.fn().mockResolvedValue(['LINEAR']),
                    removeOldConnectorKeys: jest.fn().mockRejectedValue(new Error('Not done: it was cancelled on this Mac.')),
                    device: device(),
                })
                render(<ConnectorsSettings />)

                expect(await screen.findByTestId('old-connector-keys')).toHaveTextContent('Unused connector key on this Mac: LINEAR')
                await userEvent.click(screen.getByTestId('remove-old-keys'))

                await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith("The Mac app couldn't do that. Please try again."))
                expect(screen.getByTestId('old-connector-keys')).toBeInTheDocument()
            })

            test('nothing is shown without any, or in a Mac app that has no such list', async () => {
                installMacBridge({ localSecrets: jest.fn().mockResolvedValue(secrets(true)), oldConnectorKeys: jest.fn().mockResolvedValue([]), removeOldConnectorKeys: jest.fn(), device: device() })
                await renderLocal()
                await openConnector('lms_github')
                await screen.findByTestId('test-local-lms_github')
                expect(screen.queryByTestId('old-connector-keys')).not.toBeInTheDocument()
            })
        })

        test('the Test button shows the tools it found on the card, then reloads the list', async () => {
            const bridge = installMacBridge({
                localSecrets: jest.fn().mockResolvedValue(secrets(true)),
                testLocalServer: jest.fn().mockResolvedValue({ tools: ['get_issue', 'list_issues'], reported: true }),
                device: device(),
            })
            await renderLocal()
            expect(mockList).toHaveBeenCalledTimes(1)

            await openConnector('lms_github')
            await userEvent.click(await screen.findByTestId('test-local-lms_github'))

            expect(bridge.testLocalServer).toHaveBeenCalledWith('lms_github')
            const message = await screen.findByTestId('connector-view-lms_github-message')
            expect(message).toHaveTextContent('Found 2 tools: get_issue, list_issues')
            expect(message).toHaveAttribute('data-kind', 'success')
            await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2))
        })

        test('the Test button shows why the server did not start', async () => {
            installMacBridge({
                localSecrets: jest.fn().mockResolvedValue(secrets(true)),
                testLocalServer: jest.fn().mockResolvedValue({ error: 'GITHUB_TOKEN is not set.' }),
                device: device(),
            })
            await renderLocal()

            await openConnector('lms_github')
            await userEvent.click(await screen.findByTestId('test-local-lms_github'))

            const message = await screen.findByTestId('connector-view-lms_github-message')
            expect(message).toHaveTextContent('GITHUB_TOKEN is not set.')
            expect(message).toHaveAttribute('data-kind', 'error')
            expect(screen.queryByTestId('connector-view-lms_playwright-message')).not.toBeInTheDocument()
        })

        test('a remote connector whose key only another Mac holds has no Remove here', async () => {
            installMacBridge({ device: device() })
            mockList.mockResolvedValue({ connectors: [{ ...NOTION_CONNECTOR, cloud: false, macs: [{ id: 'run_other', name: 'mac-mini' }] }] })
            render(<ConnectorsSettings />)

            expect(await screen.findByTestId('connector-mac-notion-run_other')).toHaveTextContent('mac-mini')
            await openConnector('notion')
            expect(screen.getByTestId('connector-needs-key-notion')).toHaveTextContent('Add the key to use Notion')
            expect(screen.queryByTestId('remove-connector-notion')).not.toBeInTheDocument()
            expect(screen.queryByTestId('change-key-notion')).not.toBeInTheDocument()
        })

        test('a remote connector whose key only this Mac holds works here', async () => {
            installMacBridge({ device: device() })
            mockList.mockResolvedValue({ connectors: [{ ...NOTION_CONNECTOR, cloud: false, macs: [THIS_MAC] }] })
            render(<ConnectorsSettings />)

            expect(await screen.findByTestId('connector-mac-notion-run_this')).toHaveTextContent('mbp-pro')
            expect(screen.queryByTestId('connector-cloud-notion')).not.toBeInTheDocument()
            await openConnector('notion')
            expect(screen.getByTestId('change-key-notion')).toBeInTheDocument()
            expect(screen.getByTestId('remove-connector-notion')).toBeInTheDocument()
        })

        test('a Mac app older than device() still shows the buttons for a server whose keys it holds', async () => {
            installMacBridge({ localSecrets: jest.fn().mockResolvedValue(secrets(true)) })
            await renderLocal()

            expect(screen.queryByTestId('connector-mac-lms_github-run_this')).not.toBeInTheDocument()
            expect(screen.getByTestId('connector-mac-lms_github-run_other')).toBeInTheDocument()
            await openConnector('lms_github')
            expect(await screen.findByTestId('change-key-lms_github')).toBeInTheDocument()
        })

        test('outside the Mac app, a local server shows no Test', async () => {
            await renderLocal()

            await openConnector('lms_github')
            expect(screen.queryByTestId('test-local-lms_github')).not.toBeInTheDocument()
            await backToList()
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
