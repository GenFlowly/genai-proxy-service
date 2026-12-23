import React from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '@testing-library/jest-dom';
import AgentsPage from '../../pages/AgentsPage/AgentsPage';
import { useAuth } from '../../context/AuthContext';
import { useWindowSize } from '../../hooks/useWindowSize';
import * as agentsService from '../../services/agentsService';
import { saveAIConfigPreferences } from '../../services/saveAIConfigService';
import * as agentSpecService from '../../services/agentSpecService';
import * as requestAgentsService from '../../services/requestAgentsService';
import { CUSTOMER_AGENTS_QUERY_KEY } from '../../hooks/queries/queryKeys';
import { createTestQueryClient } from '../utils/queryWrapper';
import { customerAgentsCache } from '../../services/defaultsCacheService';
import { chainAgent, ownAgent, systemAgent, templateAgent } from './AgentsPage/agentFixtures';
import type { Agent } from '../../models/agents.models';
import { HostIdentity, LOCAL_IDENTITY } from '../../utils/macBridge';

// ── Static mocks ──────────────────────────────────────────────────────────────

jest.mock('../../components/navbar/Navbar', () => () => <div data-testid="navbar">Navbar</div>);

jest.mock('../../context/AuthContext', () => ({
    useAuth: jest.fn(),
}));

const mockSetLeftSidebarExpanded = jest.fn();
const mockSetRightSidebarExpanded = jest.fn();
jest.mock('../../context/LayoutContext', () => ({
    useLayout: () => ({
        setLeftSidebarExpanded: mockSetLeftSidebarExpanded,
        setRightSidebarExpanded: mockSetRightSidebarExpanded,
    }),
}));

jest.mock('../../hooks/useWindowSize', () => ({
    useWindowSize: jest.fn(),
}));

// Lightweight stand-in for the app's MobileHeader: exposes the pieces this
// suite cares about (menuTitle, menuContent) without the real component's
// overlay/open-close chrome, which has its own dedicated tests
jest.mock('../../components/widgets/MobileHeader/MobileHeader', () => ({
    __esModule: true,
    default: ({ title, menuItems, menuTitle, menuAction, menuContent }: any) => (
        <div data-testid="mobile-header">
            <span>{title}</span>
            <span data-testid="mobile-menu-title">{menuTitle}</span>
            {menuAction && (
                <button data-testid={menuAction['data-testid']} onClick={menuAction.onClick}>
                    {menuAction.label}
                </button>
            )}
            {menuItems?.map((item: any) => (
                <button key={item['data-testid']} data-testid={item['data-testid']} onClick={item.onClick}>
                    {item.label}
                </button>
            ))}
            <div data-testid="mobile-menu-content">{menuContent}</div>
        </div>
    ),
}));

const mockShowToast = jest.fn();
let mockSelectedAgentId: string | null = null;
let mockAiPreferences: { preferredAgentId?: string } | undefined;
const mockSetSelectedAgentId = jest.fn();
jest.mock('../../context/AIContext', () => ({
    useAI: () => ({ selectedAgentId: mockSelectedAgentId, setSelectedAgentId: mockSetSelectedAgentId }),
}));

jest.mock('../../services/saveAIConfigService', () => ({
    saveAIConfigPreferences: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../context/ToastContext', () => ({
    useToast: () => ({ showToast: mockShowToast }),
}));

const mockNavigate = jest.fn();
jest.mock('react-router', () => ({
    ...jest.requireActual('react-router'),
    useNavigate: () => mockNavigate,
}));

jest.mock('../../services/agentsService', () => ({
    getCustomerAgents: jest.fn(),
    forkAgent: jest.fn(),
    deleteAgent: jest.fn(),
}));

jest.mock('../../services/requestAgentsService', () => ({
    ...jest.requireActual('../../services/requestAgentsService'),
    getRequestAgents: jest.fn(),
}));

jest.mock('../../services/agentSpecService', () => ({
    exportAgentSpec: jest.fn(),
    importAgentSpec: jest.fn(),
    downloadSpec: jest.fn(),
}));

// ── Fixtures ──────────────────────────────────────────────────────────────────

const mockToken = 'mock-token';
const mockGetAccessTokenSilently = jest.fn().mockResolvedValue(mockToken);

const NODE_TYPE_CODES = /\b(GENERATION|QUERY_ANALYZER|QUERY_REWRITER|RESULT_RANKER|RESPONSE_GENERATOR|TOOL_EXECUTOR|HUMAN_INPUT|FOR_EACH|PARALLEL|MEMORY|RETRIEVAL|WEB_SEARCH|REFLECTION)\b/;

function withAgents(agents: unknown[]) {
    (agentsService.getCustomerAgents as jest.Mock).mockResolvedValueOnce({ agents });
}

let client: QueryClient;
// The cached lists are kept per customer: each test is its own customer.
let customerSeq = 0;
let customerId = '';

// The page's own navigate is mocked; this one really moves the router, as a link does.
let goTo: (path: string, options?: { state?: unknown }) => void = () => {};
function GoTo() {
    goTo = jest.requireActual('react-router').useNavigate();
    return null;
}

function renderPage(path = '/agents') {
    return render(
        <QueryClientProvider client={client}>
            <MemoryRouter initialEntries={[path]}>
                <GoTo />
                <AgentsPage />
            </MemoryRouter>
        </QueryClientProvider>
    );
}

/** An agent with a Coding agent step, from a response that still says Conversation. */
const codeAgent = (over: Partial<Agent> = {}) => ownAgent({
    graphId: 'GRPCODE000001',
    name: 'Fix the build',
    entryPoint: 'code',
    edges: JSON.stringify({ edges: [{ from: 'code', to: '__end__' }] }),
    nodes: [{ nodeId: 'code', nodeType: 'CODING_AGENT', name: 'Coding agent', config: '{}' }],
    category: 'CONVERSATION',
    ...over,
});

/** The mask-painted icon inside a category row. */
const iconOf = (row: HTMLElement) => row.querySelector<HTMLElement>('[aria-hidden="true"][style]');

/** What the real deleteAgent does to the shared list. */
function deleteDropsFromCache() {
    (agentsService.deleteAgent as jest.Mock).mockImplementation(async (_token: string, graphId: string) => {
        client.setQueriesData<{ agents: { graphId: string }[] }>({ queryKey: [CUSTOMER_AGENTS_QUERY_KEY] }, old =>
            old ? { ...old, agents: old.agents.filter(a => a.graphId !== graphId) } : old
        );
    });
}

const tile = (graphId: string) => within(screen.getByTestId(`agent-tile-${graphId}`));
const dock = () => within(screen.getByTestId('agent-dock'));

async function renderWithBoardAgents() {
    withAgents([systemAgent(), templateAgent(), ownAgent()]);
    renderPage();
    await waitFor(() => expect(screen.getByTestId('agent-tile-GRPOWN0000001')).toBeInTheDocument());
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('AgentsPage', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        window.localStorage.clear();
        mockGetAccessTokenSilently.mockResolvedValue(mockToken);
        client = createTestQueryClient();
        customerSeq += 1;
        customerId = `CU-TEST-${customerSeq}`;
        (requestAgentsService.getRequestAgents as jest.Mock).mockResolvedValue({ entries: [] });
        (useAuth as jest.Mock).mockImplementation(() => ({
            getAccessTokenSilently: mockGetAccessTokenSilently,
            customerName: 'nkrt',
            aiConfigPreferences: mockAiPreferences,
            isAuthenticated: true,
            isOnboarding: false,
            customerId,
            cacheVersions: { agents: 1, requestAgents: 1, projects: 0 },
        }));
        (useWindowSize as jest.Mock).mockReturnValue({ width: 1440 });
    });

    // ── Loading, empty and error states ───────────────────────────────────────

    test('renders the navbar and loads with the bearer token', async () => {
        withAgents([]);
        renderPage();
        expect(screen.getByTestId('navbar')).toBeInTheDocument();
        expect(document.title).toBe('Agents | Unbiase AI');
        await waitFor(() => expect(agentsService.getCustomerAgents).toHaveBeenCalledWith(mockToken));
    });

    test('shows a spinner, then the empty state', async () => {
        withAgents([]);
        renderPage();
        expect(screen.getByLabelText(/loading agents/i)).toBeInTheDocument();
        await waitFor(() => expect(screen.getByText(/no agents found/i)).toBeInTheDocument());
    });

    test('a cached list shows at once, and the visit still refreshes it', async () => {
        customerAgentsCache.save(customerId, { agents: [ownAgent()] }, 1);
        let answer: (value: unknown) => void = () => undefined;
        (agentsService.getCustomerAgents as jest.Mock).mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
        renderPage();
        expect(screen.getByTestId('agent-tile-GRPOWN0000001')).toBeInTheDocument();
        expect(screen.queryByLabelText(/loading agents/i)).not.toBeInTheDocument();
        await waitFor(() => expect(agentsService.getCustomerAgents).toHaveBeenCalledTimes(1));
        answer({ agents: [ownAgent(), systemAgent()] });
        expect(await screen.findByTestId(`agent-tile-${systemAgent().graphId}`)).toBeInTheDocument();
        expect(agentsService.getCustomerAgents).toHaveBeenCalledTimes(1);
    });

    test('collapses the app sidebars on mount', async () => {
        withAgents([]);
        renderPage();
        await waitFor(() => expect(mockSetLeftSidebarExpanded).toHaveBeenCalledWith(false));
        expect(mockSetRightSidebarExpanded).toHaveBeenCalledWith(false);
    });

    test('shows the error with Retry, and Retry loads again', async () => {
        (agentsService.getCustomerAgents as jest.Mock)
            .mockRejectedValueOnce(new Error('Network error'))
            .mockResolvedValueOnce({ agents: [ownAgent()] });
        renderPage();
        await waitFor(() => expect(screen.getByText('Network error')).toBeInTheDocument());
        await userEvent.click(screen.getByRole('button', { name: /retry/i }));
        await waitFor(() => expect(screen.getByText('Deep research')).toBeInTheDocument());
    });

    // ── Tiles ────────────────────────────────────────────────────────────────

    test('no node-type code appears anywhere on the page', async () => {
        await renderWithBoardAgents();
        expect(document.body.textContent).not.toMatch(NODE_TYPE_CODES);
        await userEvent.click(screen.getByTestId('agent-tile-GRPTEMPLATE01'));
        await userEvent.click(tile('GRPSYSTEM0001').getByTestId('agent-tile-more-tools'));
        expect(document.body.textContent).not.toMatch(NODE_TYPE_CODES);
    });

    test('badges, creator and usage line follow the agent', async () => {
        await renderWithBoardAgents();
        const system = tile('GRPSYSTEM0001');
        expect(system.getByText('System')).toBeInTheDocument();
        expect(system.getByText('Default')).toBeInTheDocument();
        expect(system.getByText('Created by: System')).toBeInTheDocument();
        expect(system.getByTestId('agent-tile-usage')).toHaveTextContent('2 steps · Used 1,284 times');
        expect(system.getByTestId('agent-tile-last-used')).toHaveTextContent(/^last Nov 2[89]$/);

        const template = tile('GRPTEMPLATE01');
        expect(template.getByTestId('agent-tile-template-badge')).toHaveTextContent('Template');
        expect(template.queryByText('System')).not.toBeInTheDocument();
        expect(template.getByTestId('agent-tile-usage')).toHaveTextContent('9 steps · Never used');
        expect(template.queryByTestId('agent-tile-last-used')).not.toBeInTheDocument();

        expect(tile('GRPOWN0000001').getByText('Created by: nkrt')).toBeInTheDocument();
    });

    test('a step with tools carries ↻ and its count, the answering step and any other', async () => {
        await renderWithBoardAgents();
        const steps = (id: string) => tile(id).getAllByTestId('agent-tile-step').map(s => s.textContent);
        expect(steps('GRPSYSTEM0001')).toEqual(['MemoryMemory', 'Agent8 tools']);
        expect(steps('GRPOWN0000001')).toEqual(['Classify6 tools', 'DraftingLoop · ≤ 3', 'ReviewHuman check']);
        expect(tile('GRPSYSTEM0001').getByTestId('agent-tile-loop-line'))
            .toHaveTextContent('calls tools in a loop until it answers · up to 40 rounds');
    });

    test('For each and Loop get their chips; +N steps counts inner and branch steps with its ↻ count', async () => {
        await renderWithBoardAgents();
        const template = tile('GRPTEMPLATE01');
        expect(template.getAllByTestId('agent-tile-step').map(s => s.textContent))
            .toEqual(['3 vendorsFor each', 'ReportAnswers', 'ReviewerLLM Loop']);
        expect(template.getByTestId('agent-tile-folded')).toHaveTextContent('+5 steps2');
        expect(tile('GRPOWN0000001').getByTestId('agent-tile-folded')).toHaveTextContent('+3 stepshidden');
    });

    test('+N opens the hidden tools and how many tools run on how many steps', async () => {
        await renderWithBoardAgents();
        const system = tile('GRPSYSTEM0001');
        expect(system.getAllByTestId('agent-tile-tool').map(c => c.textContent)).toEqual(['Knowledge', 'Web search', 'PDF', 'Todos']);
        const more = system.getByTestId('agent-tile-more-tools');
        expect(more).toHaveTextContent('+2');
        await userEvent.click(more);
        const menu = within(system.getByTestId('agent-tile-tools-menu'));
        expect(menu.getByText('Files')).toBeInTheDocument();
        expect(menu.getByText('fs_write, fs_read, fs_list')).toBeInTheDocument();
        expect(menu.getByText('Helpers')).toBeInTheDocument();
        expect(menu.getByText('spawn_agent')).toBeInTheDocument();
        expect(system.getByTestId('agent-tile-tools-summary')).toHaveTextContent('8 tools on 1 step');
        // The menu doesn't select the tile.
        expect(screen.getByTestId('agent-tile-GRPSYSTEM0001')).toHaveAttribute('data-selected', 'false');
        // Own agent: four tool chips, nothing hidden.
        expect(tile('GRPOWN0000001').queryByTestId('agent-tile-more-tools')).not.toBeInTheDocument();
        expect(tile('GRPOWN0000001').getAllByTestId('agent-tile-tool').map(c => c.textContent))
            .toEqual(['Web search', 'PDF', 'Todos', 'Files ×3']);
    });

    test('tiles keep one shape for 1, 5 and 100 steps', async () => {
        withAgents([chainAgent(1), chainAgent(5), chainAgent(100)]);
        renderPage();
        await waitFor(() => expect(screen.getByTestId('agent-tile-GRPCHAIN100')).toBeInTheDocument());
        const tiles = [1, 5, 100].map(n => screen.getByTestId(`agent-tile-GRPCHAIN${n}`));
        expect(new Set(tiles.map(el => el.className)).size).toBe(1);
        expect(tile('GRPCHAIN1').queryByTestId('agent-tile-folded')).not.toBeInTheDocument();
        expect(tile('GRPCHAIN5').getByTestId('agent-tile-folded')).toHaveTextContent('+3 steps');
        expect(tile('GRPCHAIN100').getByTestId('agent-tile-folded')).toHaveTextContent('+98 steps3');
        tiles.forEach(el => expect(within(el).getAllByTestId('agent-tile-step').length).toBeLessThanOrEqual(3));
        expect(tile('GRPCHAIN1').getByText('None · one model call')).toBeInTheDocument();
    });

    test('a step chip opens the editor at that step', async () => {
        await renderWithBoardAgents();
        await userEvent.click(tile('GRPOWN0000001').getByRole('button', { name: 'Open Deep research in the editor at Drafting' }));
        expect(mockNavigate).toHaveBeenCalledWith('/agents/GRPOWN0000001?step=drafting');
        expect(screen.getByTestId('agent-dock-empty')).toBeInTheDocument();
    });

    test('the tile action: Edit opens yours, Fork and Use template copy and open the copy', async () => {
        (agentsService.forkAgent as jest.Mock).mockResolvedValue({ graphId: 'GRPFORK00001' });
        await renderWithBoardAgents();
        await userEvent.click(tile('GRPOWN0000001').getByTestId('agent-tile-action-edit'));
        expect(mockNavigate).toHaveBeenLastCalledWith('/agents/GRPOWN0000001');

        await userEvent.click(tile('GRPSYSTEM0001').getByTestId('agent-tile-action-fork'));
        await waitFor(() => expect(agentsService.forkAgent).toHaveBeenCalledWith(mockToken, 'GRPSYSTEM0001'));
        await waitFor(() => expect(mockNavigate).toHaveBeenLastCalledWith('/agents/GRPFORK00001'));

        await userEvent.click(tile('GRPTEMPLATE01').getByTestId('agent-tile-action-useTemplate'));
        await waitFor(() => expect(agentsService.forkAgent).toHaveBeenCalledWith(mockToken, 'GRPTEMPLATE01'));
    });

    test('a failed fork shows a toast and stays', async () => {
        (agentsService.forkAgent as jest.Mock).mockRejectedValue(new Error('boom'));
        await renderWithBoardAgents();
        await userEvent.click(tile('GRPSYSTEM0001').getByTestId('agent-tile-action-fork'));
        await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('Could not fork the agent'));
        expect(mockNavigate).not.toHaveBeenCalled();
    });

    // ── Dock ─────────────────────────────────────────────────────────────────

    test('the dock is empty on load and fills with the clicked agent', async () => {
        await renderWithBoardAgents();
        expect(dock().getByTestId('agent-dock-empty')).toHaveTextContent('Select an agent to see its details and actions');
        expect(screen.queryByTestId('agent-dock-actions')).not.toBeInTheDocument();

        await userEvent.click(screen.getByTestId('agent-tile-GRPSYSTEM0001'));
        expect(screen.getByTestId('agent-tile-GRPSYSTEM0001')).toHaveAttribute('data-selected', 'true');
        expect(dock().getByTestId('agent-dock-graph-id')).toHaveTextContent('GRPSYSTEM0001');
        expect(dock().getByTestId('agent-dock-times-used')).toHaveTextContent('1,284');
        expect(dock().getByTestId('agent-dock-steps')).toHaveTextContent('2');
        expect(dock().getByTestId('agent-dock-helpers')).toHaveTextContent('3');
        expect(dock().getByText('40')).toBeInTheDocument();
        expect(dock().getByText('Test runs from the editor aren’t counted.')).toBeInTheDocument();

        await userEvent.click(screen.getByTestId('agent-tile-GRPTEMPLATE01'));
        expect(dock().getByTestId('agent-dock-last-used')).toHaveTextContent('Never');
    });

    test('the dock actions match the agent kind', async () => {
        await renderWithBoardAgents();
        const actions = () => within(screen.getByTestId('agent-dock-actions')).getAllByRole('button').map(b => b.textContent);

        await userEvent.click(screen.getByTestId('agent-tile-GRPSYSTEM0001'));
        expect(actions()).toEqual(['Open in editor', 'Try it', 'Fork', 'Export YAML or JSON']);
        expect(dock().getByText('System agents are read-only.')).toBeInTheDocument();

        await userEvent.click(screen.getByTestId('agent-tile-GRPTEMPLATE01'));
        expect(actions()).toEqual(['Use template', 'Open in editor', 'Try it', 'Export YAML or JSON']);
        expect(dock().getByText(/Templates are read-only/)).toBeInTheDocument();

        await userEvent.click(screen.getByTestId('agent-tile-GRPOWN0000001'));
        expect(actions()).toEqual(['Open in editor', 'Try it', 'Export YAML or JSON', 'Delete agent']);
        expect(dock().queryByText(/read-only/)).not.toBeInTheDocument();

        await userEvent.click(dock().getByTestId('agent-dock-try-it'));
        expect(mockNavigate).toHaveBeenLastCalledWith('/agents/GRPOWN0000001?tryIt=1');
        await userEvent.click(dock().getByTestId('agent-dock-open'));
        expect(mockNavigate).toHaveBeenLastCalledWith('/agents/GRPOWN0000001');
    });

    test('Export downloads the export endpoint’s text as it is', async () => {
        (agentSpecService.exportAgentSpec as jest.Mock).mockResolvedValue('specVersion: 1\nname: "Deep research"\n');
        await renderWithBoardAgents();
        await userEvent.click(screen.getByTestId('agent-tile-GRPOWN0000001'));
        await userEvent.click(dock().getByTestId('agent-dock-export'));
        await userEvent.click(dock().getByTestId('agent-dock-export-yaml'));
        await waitFor(() => expect(agentSpecService.downloadSpec).toHaveBeenCalledWith(
            'specVersion: 1\nname: "Deep research"\n', 'Deep research', 'yaml'
        ));
        expect(agentSpecService.exportAgentSpec).toHaveBeenCalledWith(mockToken, 'GRPOWN0000001', 'yaml');
    });

    test('Delete agent asks first, then removes the tile', async () => {
        deleteDropsFromCache();
        await renderWithBoardAgents();
        await userEvent.click(screen.getByTestId('agent-tile-GRPOWN0000001'));
        await userEvent.click(dock().getByTestId('agent-dock-delete'));
        expect(screen.getByText('Delete Deep research?')).toBeInTheDocument();
        expect(agentsService.deleteAgent).not.toHaveBeenCalled();

        await userEvent.click(screen.getByTestId('agents-delete-confirm-button'));
        await waitFor(() => expect(agentsService.deleteAgent).toHaveBeenCalledWith(mockToken, 'GRPOWN0000001'));
        await waitFor(() => expect(screen.queryByTestId('agent-tile-GRPOWN0000001')).not.toBeInTheDocument());
        expect(dock().getByTestId('agent-dock-empty')).toBeInTheDocument();
        expect(mockSetSelectedAgentId).not.toHaveBeenCalled();
    });

    test("deleting the account's picked agent clears it on the account when this browser picked another", async () => {
        mockAiPreferences = { preferredAgentId: 'GRPOWN0000001' };
        mockSelectedAgentId = 'GRPSYS0000001';
        deleteDropsFromCache();
        await renderWithBoardAgents();
        await userEvent.click(screen.getByTestId('agent-tile-GRPOWN0000001'));
        await userEvent.click(dock().getByTestId('agent-dock-delete'));
        await userEvent.click(screen.getByTestId('agents-delete-confirm-button'));

        await waitFor(() =>
            expect(saveAIConfigPreferences).toHaveBeenCalledWith(mockToken, { aiConfigPreferences: { preferredAgentId: '' } })
        );
        expect(mockSetSelectedAgentId).not.toHaveBeenCalled();
        mockAiPreferences = undefined;
        mockSelectedAgentId = null;
    });

    test('deleting the agent picked for chat clears the pick, here and on the account', async () => {
        mockSelectedAgentId = 'GRPOWN0000001';
        deleteDropsFromCache();
        await renderWithBoardAgents();
        await userEvent.click(screen.getByTestId('agent-tile-GRPOWN0000001'));
        await userEvent.click(dock().getByTestId('agent-dock-delete'));
        await userEvent.click(screen.getByTestId('agents-delete-confirm-button'));

        await waitFor(() => expect(mockSetSelectedAgentId).toHaveBeenCalledWith(null));
        expect(saveAIConfigPreferences).toHaveBeenCalledWith(mockToken, { aiConfigPreferences: { preferredAgentId: '' } });
        mockSelectedAgentId = null;
    });

    test('the dock collapses to a rail and opens again', async () => {
        await renderWithBoardAgents();
        await userEvent.click(screen.getByTestId('agent-dock-collapse'));
        expect(screen.queryByTestId('agent-dock')).not.toBeInTheDocument();
        await userEvent.click(screen.getByTestId('agent-dock-expand'));
        expect(screen.getByTestId('agent-dock')).toBeInTheDocument();
    });

    // ── Import ───────────────────────────────────────────────────────────────

    test('importing an invalid file lists its issues and opens nothing', async () => {
        (agentSpecService.importAgentSpec as jest.Mock).mockResolvedValue({
            issues: [
                { line: 15, stepId: 'report', message: "Step 'report' reads 'verdicts', which no step before it writes." },
                { message: 'The spec has no steps.' },
            ],
        });
        await renderWithBoardAgents();
        const file = new File(['name: broken\n'], 'broken.agent.yaml', { type: 'application/yaml' });
        await userEvent.upload(screen.getByTestId('agents-import-input'), file);

        const issues = await screen.findByTestId('agents-import-issues');
        expect(screen.getByText('broken.agent.yaml wasn’t imported')).toBeInTheDocument();
        expect(within(issues).getByText('Line 15 · report')).toBeInTheDocument();
        expect(within(issues).getByText(/reads 'verdicts'/)).toBeInTheDocument();
        expect(within(issues).getByText('The spec has no steps.')).toBeInTheDocument();
        expect(agentSpecService.importAgentSpec).toHaveBeenCalledWith(mockToken, 'name: broken\n', 'yaml');
        expect(mockNavigate).not.toHaveBeenCalled();
    });

    test('importing a valid file opens the new agent', async () => {
        (agentSpecService.importAgentSpec as jest.Mock).mockResolvedValue({ agent: { graphId: 'GRPIMPORTED1' } });
        await renderWithBoardAgents();
        const file = new File(['{"specVersion":1}'], 'copy.agent.json', { type: 'application/json' });
        await userEvent.upload(screen.getByTestId('agents-import-input'), file);
        await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/agents/GRPIMPORTED1'));
        expect(agentSpecService.importAgentSpec).toHaveBeenCalledWith(mockToken, '{"specVersion":1}', 'json');
    });

    // ── Filters ──────────────────────────────────────────────────────────────

    test('Show filters: Created by me, System agents and Templates, with the count in the sub-bar', async () => {
        await renderWithBoardAgents();
        const shown = () => screen.getAllByTestId(/^agent-tile-GRP/).map(el => el.getAttribute('data-testid'));
        expect(screen.getByTestId('agents-count')).toHaveTextContent('3 of 3');

        await userEvent.click(screen.getByTestId('agents-show-templates'));
        expect(shown()).toEqual(['agent-tile-GRPTEMPLATE01']);
        expect(screen.getByTestId('agents-count')).toHaveTextContent('1 of 3');

        await userEvent.click(screen.getByTestId('agents-show-system'));
        expect(shown()).toEqual(['agent-tile-GRPSYSTEM0001']);

        await userEvent.click(screen.getByTestId('agents-filter-mine'));
        expect(shown()).toEqual(['agent-tile-GRPOWN0000001']);

        await userEvent.click(screen.getByTestId('agents-filter-all'));
        expect(shown()).toHaveLength(3);
    });

    test('search filters tiles by name', async () => {
        await renderWithBoardAgents();
        await userEvent.type(screen.getByTestId('agents-search'), 'claim');
        expect(screen.getAllByTestId(/^agent-tile-GRP/).map(el => el.getAttribute('data-testid'))).toEqual(['agent-tile-GRPTEMPLATE01']);
        await userEvent.clear(screen.getByTestId('agents-search'));
        await userEvent.type(screen.getByTestId('agents-search'), 'nothing like it');
        expect(screen.getByText('No agents match “nothing like it”')).toBeInTheDocument();
    });

    test('categories filter the grid; Conversation is the default', async () => {
        withAgents([ownAgent(), ownAgent({ graphId: 'GRPMEMORY0001', name: 'Memory Agent', category: 'MEMORY' })]);
        renderPage();
        await waitFor(() => expect(screen.getByText('Deep research')).toBeInTheDocument());
        expect(screen.queryByText('Memory Agent')).not.toBeInTheDocument();

        await userEvent.click(screen.getByTestId('agents-category-memory'));
        expect(screen.getByText('Memory Agent')).toBeInTheDocument();
        expect(screen.queryByText('Deep research')).not.toBeInTheDocument();
        expect(screen.getByTestId('agents-sub-bar')).toHaveTextContent('Memory');
    });

    test('Code lists the agents with a Coding agent step, with its icon and count, and filters to them', async () => {
        withAgents([ownAgent(), codeAgent()]);
        renderPage();
        await waitFor(() => expect(screen.getByText('Deep research')).toBeInTheDocument());

        const code = screen.getByTestId('agents-category-code');
        expect(code).toHaveTextContent(/^Code1$/);
        expect(iconOf(code)?.getAttribute('style')).toContain('code-bracket.svg');
        expect(screen.getByTestId('agents-category-conversation')).toHaveTextContent(/^Conversation1$/);
        const order = screen.getAllByTestId(/^agents-category-(conversation|code|memory|title_creator|instructions)$/)
            .map(el => el.getAttribute('data-testid'));
        expect(order.slice(0, 2)).toEqual(['agents-category-conversation', 'agents-category-code']);
        expect(screen.queryByTestId('agent-tile-GRPCODE000001')).not.toBeInTheDocument();

        await userEvent.click(code);
        expect(tile('GRPCODE000001').getByText('code')).toBeInTheDocument();
        expect(screen.queryByText('Deep research')).not.toBeInTheDocument();
        expect(screen.getByTestId('agents-sub-bar')).toHaveTextContent('Code');
    });

    test('a link to /agents?category=CODE opens on Code', async () => {
        withAgents([ownAgent(), codeAgent()]);
        renderPage('/agents?category=CODE');
        expect(await screen.findByTestId('agent-tile-GRPCODE000001')).toBeInTheDocument();
        expect(screen.queryByText('Deep research')).not.toBeInTheDocument();
        expect(screen.getByTestId('agents-category-code')).toHaveAttribute('aria-current', 'true');
    });

    test('a Code agent is never badged Default, even as the own default or the pick: chats run the System default (UA-336)', async () => {
        mockSelectedAgentId = 'GRPCODE000001';
        withAgents([systemAgent(), ownAgent(), codeAgent({ isDefault: true })]);
        renderPage('/agents?category=CODE');
        expect(await screen.findByTestId('agent-tile-GRPCODE000001')).toBeInTheDocument();
        expect(tile('GRPCODE000001').queryByText('Default')).not.toBeInTheDocument();
        // Its stored default flag no longer keeps it from being deleted.
        await userEvent.click(screen.getByTestId('agent-tile-GRPCODE000001'));
        expect(dock().getByTestId('agent-dock-delete')).toBeInTheDocument();

        await userEvent.click(screen.getByTestId('agents-category-conversation'));
        expect(tile('GRPSYSTEM0001').getByText('Default')).toBeInTheDocument();
        expect(tile('GRPOWN0000001').queryByText('Default')).not.toBeInTheDocument();
        mockSelectedAgentId = null;
    });

    test('the own default chat agent offers no Delete', async () => {
        withAgents([systemAgent(), ownAgent({ isDefault: true })]);
        renderPage('/agents');
        await userEvent.click(await screen.findByTestId('agent-tile-GRPOWN0000001'));
        expect(dock().queryByTestId('agent-dock-delete')).not.toBeInTheDocument();
    });

    test('an unknown ?category falls back to Conversation', async () => {
        withAgents([ownAgent(), codeAgent()]);
        renderPage('/agents?category=NOPE');
        expect(await screen.findByText('Deep research')).toBeInTheDocument();
        expect(screen.queryByTestId('agent-tile-GRPCODE000001')).not.toBeInTheDocument();
    });

    test('a link to another category while the page is open switches to it', async () => {
        withAgents([ownAgent(), codeAgent()]);
        renderPage('/agents');
        expect(await screen.findByText('Deep research')).toBeInTheDocument();

        act(() => goTo('/agents?category=CODE'));
        expect(screen.getByTestId('agent-tile-GRPCODE000001')).toBeInTheDocument();
        expect(screen.queryByText('Deep research')).not.toBeInTheDocument();
    });

    test('a same-URL navigation with menu state (opening the app menu) keeps the picked category', async () => {
        withAgents([ownAgent(), codeAgent(), ownAgent({ graphId: 'GRPMEMORY0001', name: 'Memory Agent', category: 'MEMORY' })]);
        renderPage('/agents?category=CODE');
        expect(await screen.findByTestId('agent-tile-GRPCODE000001')).toBeInTheDocument();
        await userEvent.click(screen.getByTestId('agents-category-memory'));
        expect(screen.getByText('Memory Agent')).toBeInTheDocument();

        // What useOpenAppMenu does: the same location again, with the menu in its state; Back closes it.
        act(() => goTo('/agents?category=CODE', { state: { appMenu: true } }));
        expect(screen.getByText('Memory Agent')).toBeInTheDocument();
        act(() => goTo('/agents?category=CODE', { state: null }));
        expect(screen.getByText('Memory Agent')).toBeInTheDocument();
        expect(screen.queryByTestId('agent-tile-GRPCODE000001')).not.toBeInTheDocument();

        act(() => goTo('/agents?category=CONVERSATION'));
        expect(screen.getByText('Deep research')).toBeInTheDocument();
        expect(screen.queryByText('Memory Agent')).not.toBeInTheDocument();
    });

    test('Used for lists the agents behind app features and picks one', async () => {
        const titleAgent = ownAgent({ graphId: 'GRPTITLE00001', name: 'Title Creator', isSystem: true, category: 'TITLE_CREATOR' });
        withAgents([ownAgent(), titleAgent]);
        (requestAgentsService.getRequestAgents as jest.Mock).mockResolvedValue({
            entries: [
                { requestType: 'CONVERSATION_TITLE', displayName: 'Conversation title', templateVariables: [], platformGraphId: 'GRPTITLE00001' },
                { requestType: 'MEMORY_EXTRACTION', displayName: 'Memory', templateVariables: [], platformGraphId: null },
            ],
        });
        renderPage();
        await waitFor(() => expect(screen.getByText('Deep research')).toBeInTheDocument());
        const usedFor = within(screen.getByTestId('agents-used-for-panel'));
        expect(usedFor.getByText('Conversation title')).toBeInTheDocument();
        await userEvent.click(usedFor.getByTestId('agents-used-for-GRPTITLE00001'));
        expect(screen.getByTestId('agent-tile-GRPTITLE00001')).toHaveAttribute('data-selected', 'true');
        expect(dock().getByTestId('agent-dock-graph-id')).toHaveTextContent('GRPTITLE00001');
    });

    test('Create agent opens a new agent; the sidebar collapses to a rail', async () => {
        await renderWithBoardAgents();
        await userEvent.click(screen.getByTestId('create-agent-button'));
        expect(mockNavigate).toHaveBeenCalledWith('/agents/new');
        await userEvent.click(screen.getByTestId('agents-sidebar-collapse'));
        expect(screen.getByTestId('agents-sidebar-rail')).toBeInTheDocument();
        await userEvent.click(screen.getByTestId('agents-sidebar-expand'));
        expect(screen.getByTestId('agents-category-sidebar')).toBeInTheDocument();
    });

    // ── Mobile ─────────────────────────────────────────────────────────────────

    describe('on mobile', () => {
        beforeEach(() => {
            (useWindowSize as jest.Mock).mockReturnValue({ width: 500 });
        });

        const memoryAgent = () => ownAgent({ graphId: 'GRPMEMORY0001', name: 'Memory Agent', category: 'MEMORY' });
        const mobileMenu = () => within(screen.getByTestId('mobile-menu-content'));
        const agentsGrid = () => within(screen.getByTestId('agents-grid'));

        test('picking a category in the menu filters both lists and leaves the menu open', async () => {
            withAgents([ownAgent(), memoryAgent()]);
            renderPage();
            await waitFor(() => expect(agentsGrid().getByText('Deep research')).toBeInTheDocument());

            expect(screen.getByTestId('mobile-menu-title')).toHaveTextContent('Categories');
            mockSetLeftSidebarExpanded.mockClear();
            await userEvent.click(mobileMenu().getByTestId('agents-menu-category-memory'));

            expect(agentsGrid().getByText('Memory Agent')).toBeInTheDocument();
            expect(mobileMenu().getByTestId('agents-menu-agent-GRPMEMORY0001')).toBeInTheDocument();
            expect(mockSetLeftSidebarExpanded).not.toHaveBeenCalledWith(false);
        });

        test('the menu lists Code with its icon and count, and picking it filters to Code agents', async () => {
            withAgents([ownAgent(), codeAgent()]);
            renderPage();
            await waitFor(() => expect(agentsGrid().getByText('Deep research')).toBeInTheDocument());

            const code = mobileMenu().getByTestId('agents-menu-category-code');
            expect(code).toHaveTextContent(/^Code1$/);
            expect(iconOf(code)?.getAttribute('style')).toContain('code-bracket.svg');
            await userEvent.click(code);

            expect(agentsGrid().getByText('Fix the build')).toBeInTheDocument();
            expect(agentsGrid().queryByText('Deep research')).not.toBeInTheDocument();
            expect(mobileMenu().getByTestId('agents-menu-agent-GRPCODE000001')).toBeInTheDocument();
            expect(mobileMenu().queryByTestId('agents-menu-agent-GRPOWN0000001')).not.toBeInTheDocument();
        });

        test('tapping an agent in the menu closes it and scrolls to its tile', async () => {
            const scrollIntoView = jest.fn();
            window.HTMLElement.prototype.scrollIntoView = scrollIntoView;
            withAgents([ownAgent(), memoryAgent()]);
            renderPage();
            await waitFor(() => expect(agentsGrid().getByText('Deep research')).toBeInTheDocument());

            await userEvent.type(mobileMenu().getByTestId('mobile-menu-search'), 'memory');
            await userEvent.click(mobileMenu().getByTestId('agents-menu-agent-GRPMEMORY0001'));

            expect(mockSetLeftSidebarExpanded).toHaveBeenCalledWith(false);
            await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
            expect(agentsGrid().getByText('Memory Agent')).toBeInTheDocument();
            expect(mockNavigate).not.toHaveBeenCalled();
        });

        test('tiles only: no Create agent, tile action, step links or dock', async () => {
            withAgents([ownAgent(), systemAgent()]);
            renderPage();
            await waitFor(() => expect(screen.getByTestId('agent-tile-GRPSYSTEM0001')).toBeInTheDocument());

            expect(screen.queryByTestId('create-agent-button')).not.toBeInTheDocument();
            expect(screen.queryByTestId('menu-create-agent-button')).not.toBeInTheDocument();
            expect(screen.queryByTestId('agent-tile-action-fork')).not.toBeInTheDocument();
            expect(screen.queryByRole('button', { name: /in the editor at/ })).not.toBeInTheDocument();
            expect(screen.queryByTestId('agent-dock')).not.toBeInTheDocument();
        });

        test('tapping a tile opens the agent page', async () => {
            withAgents([ownAgent()]);
            renderPage();
            await waitFor(() => expect(agentsGrid().getByText('Deep research')).toBeInTheDocument());
            await userEvent.click(screen.getByTestId('agent-tile-GRPOWN0000001'));
            expect(mockNavigate).toHaveBeenCalledWith('/agents/GRPOWN0000001');
        });

        test('at tablet width (menu header, editor available) Create agent and the tile action stay', async () => {
            (useWindowSize as jest.Mock).mockReturnValue({ width: 950 });
            withAgents([ownAgent(), systemAgent()]);
            renderPage();
            await waitFor(() => expect(screen.getByTestId('agent-tile-GRPSYSTEM0001')).toBeInTheDocument());

            expect(screen.getByTestId('create-agent-button')).toBeInTheDocument();
            expect(tile('GRPSYSTEM0001').getByTestId('agent-tile-action-fork')).toBeInTheDocument();
            await userEvent.click(screen.getByTestId('menu-create-agent-button'));
            expect(mockNavigate).toHaveBeenCalledWith('/agents/new');
        });
    });
});

// ── Under a host identity (the Mac app) ───────────────────────────────────────

describe('AgentsPage under a host identity', () => {
    const mockLogin = jest.fn();
    const ADA = { id: 'cust-1', name: 'Ada' };
    const CACHED: HostIdentity = { mode: 'cached', user: ADA };
    const SIGNED_IN: HostIdentity = { mode: 'signedIn', user: ADA };
    const bundledAgent = codeAgent({ graphId: 'bundled:codex', name: 'Codex', isSystem: true, category: 'CODE' });
    const mintedAgent = codeAgent({ graphId: '6f1d2c3b-4a5e-4f60-8a9b-0c1d2e3f4a5b', name: 'Fix my site' });
    const serverCodeAgent = codeAgent({ graphId: 'GRPCODE000002', name: 'Server fixer' });

    const authAs = (hostIdentity: HostIdentity | null) => (useAuth as jest.Mock).mockImplementation(() => ({
        getAccessTokenSilently: mockGetAccessTokenSilently,
        loginWithRedirect: mockLogin,
        customerName: 'nkrt',
        aiConfigPreferences: mockAiPreferences,
        isAuthenticated: true,
        isOnboarding: false,
        customerId,
        cacheVersions: { agents: 1, requestAgents: 1, projects: 0 },
        hostIdentity,
    }));

    beforeEach(() => {
        jest.clearAllMocks();
        window.localStorage.clear();
        mockGetAccessTokenSilently.mockResolvedValue(mockToken);
        client = createTestQueryClient();
        customerSeq += 1;
        customerId = `CU-HOST-${customerSeq}`;
        (requestAgentsService.getRequestAgents as jest.Mock).mockResolvedValue({ entries: [] });
        (useWindowSize as jest.Mock).mockReturnValue({ width: 1440 });
    });

    test('on the website nothing changes: Conversation first, every category lists its agents, no pills about where agents live', async () => {
        authAs(null);
        withAgents([systemAgent(), ownAgent(), mintedAgent]);
        renderPage();
        await waitFor(() => expect(screen.getByTestId('agent-tile-GRPSYSTEM0001')).toBeInTheDocument());
        expect(screen.getByTestId('agents-category-conversation')).toHaveAttribute('aria-current', 'true');
        expect(screen.queryByTestId('agents-needs-account')).not.toBeInTheDocument();
        await userEvent.click(screen.getByTestId('agents-category-code'));
        expect(screen.getByTestId(`agent-tile-${mintedAgent.graphId}`)).toBeInTheDocument();
        expect(screen.queryByTestId('agent-tile-home-badge')).not.toBeInTheDocument();
    });

    test('as this Mac: Code opens first, bundled defaults say Built in and fork, your agents say On this Mac', async () => {
        authAs(LOCAL_IDENTITY);
        withAgents([bundledAgent, mintedAgent, systemAgent()]);
        renderPage();
        await waitFor(() => expect(screen.getByTestId('agent-tile-bundled:codex')).toBeInTheDocument());
        expect(screen.getByTestId('agents-category-code')).toHaveAttribute('aria-current', 'true');
        expect(screen.queryByTestId('agents-needs-account')).not.toBeInTheDocument();
        const bundled = tile('bundled:codex');
        expect(bundled.getByTestId('agent-tile-system-badge')).toHaveTextContent('Built in');
        expect(bundled.queryByText('System')).not.toBeInTheDocument();
        expect(bundled.queryByTestId('agent-tile-home-badge')).not.toBeInTheDocument();
        expect(bundled.getByTestId('agent-tile-action-fork')).toBeInTheDocument();
        const minted = tile(mintedAgent.graphId);
        expect(minted.getByTestId('agent-tile-home-badge')).toHaveTextContent('On this Mac');
        expect(minted.getByTestId('agent-tile-action-edit')).toBeInTheDocument();
        expect(screen.queryByTestId('agent-tile-GRPSYSTEM0001')).not.toBeInTheDocument();
        await userEvent.click(screen.getByTestId('create-agent-button'));
        expect(mockNavigate).toHaveBeenCalledWith('/agents/new');
    });

    test('as this Mac, every other category asks for the account, and Sign in starts the host sign-in', async () => {
        authAs(LOCAL_IDENTITY);
        withAgents([bundledAgent, mintedAgent, systemAgent()]);
        renderPage();
        await waitFor(() => expect(screen.getByTestId('agent-tile-bundled:codex')).toBeInTheDocument());
        await userEvent.click(screen.getByTestId('agents-category-conversation'));
        const panel = within(screen.getByTestId('agents-needs-account'));
        expect(panel.getByText('Agents with LLM steps need your Unbiase AI account')).toBeInTheDocument();
        expect(screen.queryByTestId('agent-tile-GRPSYSTEM0001')).not.toBeInTheDocument();
        expect(screen.queryByTestId('agents-grid')).not.toBeInTheDocument();
        await userEvent.click(panel.getByTestId('agents-needs-account-sign-in'));
        expect(mockLogin).toHaveBeenCalledTimes(1);
        await userEvent.click(screen.getByTestId('agents-category-memory'));
        expect(screen.getByTestId('agents-needs-account')).toBeInTheDocument();
        await userEvent.click(screen.getByTestId('agents-category-code'));
        expect(screen.queryByTestId('agents-needs-account')).not.toBeInTheDocument();
        expect(screen.getByTestId('agent-tile-bundled:codex')).toBeInTheDocument();
    });

    test('a link to another category as this Mac lands on the panel; a link to Code on the agents', async () => {
        authAs(LOCAL_IDENTITY);
        withAgents([bundledAgent]);
        renderPage('/agents?category=INSTRUCTIONS');
        expect(await screen.findByTestId('agents-needs-account')).toBeInTheDocument();
        expect(screen.getByTestId('agents-category-instructions')).toHaveAttribute('aria-current', 'true');
    });

    test('as a cached account: the same panel, and only the agents this Mac minted say On this Mac', async () => {
        authAs(CACHED);
        withAgents([bundledAgent, mintedAgent, serverCodeAgent, ownAgent()]);
        renderPage();
        await waitFor(() => expect(screen.getByTestId('agent-tile-bundled:codex')).toBeInTheDocument());
        expect(screen.getByTestId('agents-category-code')).toHaveAttribute('aria-current', 'true');
        expect(tile('bundled:codex').getByTestId('agent-tile-system-badge')).toHaveTextContent('Built in');
        expect(tile(mintedAgent.graphId).getByTestId('agent-tile-home-badge')).toHaveTextContent('On this Mac');
        expect(tile(serverCodeAgent.graphId).queryByTestId('agent-tile-home-badge')).not.toBeInTheDocument();
        await userEvent.click(screen.getByTestId('agents-category-conversation'));
        expect(screen.getByTestId('agents-needs-account')).toBeInTheDocument();
    });

    test('signed in through the host: Conversation first and every category open, as on the website', async () => {
        authAs(SIGNED_IN);
        withAgents([systemAgent(), ownAgent(), mintedAgent, serverCodeAgent]);
        renderPage();
        await waitFor(() => expect(screen.getByTestId('agent-tile-GRPSYSTEM0001')).toBeInTheDocument());
        expect(screen.getByTestId('agents-category-conversation')).toHaveAttribute('aria-current', 'true');
        expect(screen.queryByTestId('agents-needs-account')).not.toBeInTheDocument();
        expect(tile('GRPSYSTEM0001').getByTestId('agent-tile-system-badge')).toHaveTextContent('System');
        await userEvent.click(screen.getByTestId('agents-category-code'));
        expect(tile(mintedAgent.graphId).getByTestId('agent-tile-home-badge')).toHaveTextContent('On this Mac');
        expect(tile(serverCodeAgent.graphId).queryByTestId('agent-tile-home-badge')).not.toBeInTheDocument();
    });
});
