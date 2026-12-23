import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import AgentPickerWidget from '../../../../../components/widgets/SidebarWidgets/AgentPickerWidget/AgentPickerWidget';
import { useSidebarWidget } from '../../../../../hooks/useSidebarWidget';
import { useAuth } from '../../../../../context/AuthContext';
import { useToast } from '../../../../../context/ToastContext';
import { withQueryClient } from '../../../../utils/queryWrapper';
import * as agentsService from '../../../../../services/agentsService';
import * as configService from '../../../../../services/saveAIConfigService';
import '@testing-library/jest-dom';

jest.mock('../../../../../hooks/useSidebarWidget');
jest.mock('../../../../../context/AuthContext');
jest.mock('../../../../../context/ToastContext');
jest.mock('../../../../../services/agentsService');
jest.mock('../../../../../services/saveAIConfigService');

jest.mock('@genflowly/component-library', () => ({
    SidebarWidget: ({ title, children, 'data-testid': testId }: any) => (
        <section data-testid={testId}>
            <h2>{title}</h2>
            {children}
        </section>
    ),
}));

let path = '/chat';
let mockHostIdentity: any = null;
const renderPicker = () =>
    render(withQueryClient(<MemoryRouter initialEntries={[path]}><AgentPickerWidget /></MemoryRouter>));

const CODING_NODE = { nodeId: 'N1', nodeType: 'CODING_AGENT', name: 'Code', config: '{}' };

const agent = (overrides: Record<string, any> = {}) => ({
    graphId: 'GRP1',
    name: 'Agent One',
    isDefault: false,
    entryPoint: 'N1',
    maxIterations: 10,
    edges: '{}',
    nodes: [],
    ...overrides,
});

describe('AgentPickerWidget', () => {
    const mockUseSidebarWidget = useSidebarWidget as jest.Mock;
    const mockUseAuth = useAuth as jest.Mock;
    const mockUseToast = useToast as jest.Mock;
    const mockGetCustomerAgents = agentsService.getCustomerAgents as jest.Mock;
    const mockSavePreferences = configService.saveAIConfigPreferences as jest.Mock;
    const mockSetSelectedAgentId = jest.fn();
    const mockSetSelectedCodeAgentId = jest.fn();
    const mockGetAccessTokenSilently = jest.fn();
    const mockShowToast = jest.fn();

    // customerAgentsCache is module-level state shared across tests, so each
    // test gets its own customerId by default — a stale envelope from an
    // earlier test must never paint into the next one.
    let testSeq = 0;
    const setup = (selectedAgentId: string | null = null, customerId?: string, selectedCodeAgentId: string | null = null) => {
        const effectiveCustomerId = customerId ?? `cust-${testSeq}`;
        mockUseSidebarWidget.mockReturnValue({
            ai: {
                selectedAgentId,
                setSelectedAgentId: mockSetSelectedAgentId,
                selectedCodeAgentId,
                setSelectedCodeAgentId: mockSetSelectedCodeAgentId,
            },
            auth: {
                getAccessTokenSilently: mockGetAccessTokenSilently,
                customerId: effectiveCustomerId,
                isAuthenticated: true,
                hostIdentity: mockHostIdentity,
            },
        });
        mockUseAuth.mockReturnValue({
            isAuthenticated: true,
            isOnboarding: false,
            customerId: effectiveCustomerId,
            cacheVersions: null,
            getAccessTokenSilently: mockGetAccessTokenSilently,
        });
    };

    beforeEach(() => {
        jest.clearAllMocks();
        path = '/chat';
        mockHostIdentity = null;
        testSeq += 1;
        mockUseToast.mockReturnValue({ showToast: mockShowToast });
        mockSavePreferences.mockResolvedValue(undefined);
        mockGetAccessTokenSilently.mockResolvedValue('token');
        setup();
    });

    it('lists agents, hiding the agents behind app features', async () => {
        mockGetCustomerAgents.mockResolvedValue({
            agents: [
                agent({ graphId: 'GRP-SYS', name: 'Default Smart Agent', isSystem: true, isDefault: true }),
                agent({ graphId: 'GRP-OWN', name: 'My Agent' }),
                agent({ graphId: 'GRP-TITLE', name: 'ConversationTitleAgent', isSystem: true, category: 'TITLE_CREATOR' }),
            ],
        });

        renderPicker();

        expect(await screen.findByTestId('agent-option-GRP-SYS')).toBeInTheDocument();
        expect(screen.getByTestId('agent-option-GRP-OWN')).toBeInTheDocument();
        expect(screen.queryByTestId('agent-option-GRP-TITLE')).not.toBeInTheDocument();
    });

    it('lists only CONVERSATION-category agents; a missing category counts as CONVERSATION', async () => {
        mockGetCustomerAgents.mockResolvedValue({
            agents: [
                // No category attribute (pre-category response) → treated as CONVERSATION
                agent({ graphId: 'GRP-LEGACY', name: 'Legacy Agent', isDefault: true }),
                agent({ graphId: 'GRP-CONV', name: 'Chat Agent', category: 'CONVERSATION' }),
                // A memory agent, mapped to a feature or not, is hidden by its category
                agent({ graphId: 'GRP-MEM', name: 'My Memory Agent', category: 'MEMORY' }),
                agent({ graphId: 'GRP-TITLE', name: 'My Title Agent', category: 'TITLE_CREATOR' }),
            ],
        });

        renderPicker();

        expect(await screen.findByTestId('agent-option-GRP-LEGACY')).toBeInTheDocument();
        expect(screen.getByTestId('agent-option-GRP-CONV')).toBeInTheDocument();
        expect(screen.queryByTestId('agent-option-GRP-MEM')).not.toBeInTheDocument();
        expect(screen.queryByTestId('agent-option-GRP-TITLE')).not.toBeInTheDocument();
    });

    it('shows the System default as the dropdown value when no explicit pick', async () => {
        mockGetCustomerAgents.mockResolvedValue({
            agents: [
                agent({ graphId: 'GRP-SYS', name: 'Default Smart Agent', isSystem: true, isDefault: true }),
                agent({ graphId: 'GRP-OWN', name: 'My Agent' }),
            ],
        });

        renderPicker();

        const select = await screen.findByTestId('agent-picker-select');
        expect(select).toHaveValue('GRP-SYS');
    });

    it('prefers the customer-owned default over the System one for the null selection', async () => {
        mockGetCustomerAgents.mockResolvedValue({
            agents: [
                agent({ graphId: 'GRP-SYS', name: 'Default Smart Agent', isSystem: true, isDefault: true }),
                agent({ graphId: 'GRP-FORK', name: 'Personal', isDefault: true }),
            ],
        });

        renderPicker();

        expect(await screen.findByTestId('agent-picker-select')).toHaveValue('GRP-FORK');
    });

    it('a pick becomes the default: stored and saved to the account', async () => {
        mockGetCustomerAgents.mockResolvedValue({
            agents: [
                agent({ graphId: 'GRP-SYS', name: 'Default Smart Agent', isSystem: true, isDefault: true }),
                agent({ graphId: 'GRP-OWN', name: 'My Agent' }),
            ],
        });

        renderPicker();

        const select = await screen.findByTestId('agent-picker-select');
        fireEvent.change(select, { target: { value: 'GRP-OWN' } });
        expect(mockSetSelectedAgentId).toHaveBeenCalledWith('GRP-OWN');
        await waitFor(() =>
            expect(mockSavePreferences).toHaveBeenCalledWith('token', {
                aiConfigPreferences: { preferredAgentId: 'GRP-OWN' },
            })
        );

        fireEvent.change(select, { target: { value: 'GRP-SYS' } });
        expect(mockSetSelectedAgentId).toHaveBeenCalledWith('GRP-SYS');
        await waitFor(() =>
            expect(mockSavePreferences).toHaveBeenCalledWith('token', {
                aiConfigPreferences: { preferredAgentId: 'GRP-SYS' },
            })
        );
    });

    it('marks the picked agent as the one Default, not the isDefault rows', async () => {
        setup('GRP-OTHER');
        mockGetCustomerAgents.mockResolvedValue({
            agents: [
                agent({ graphId: 'GRP-SYS', name: 'Default Smart Agent', isSystem: true, isDefault: true }),
                agent({ graphId: 'GRP-FORK', name: 'Personal', isDefault: true }),
                agent({ graphId: 'GRP-OTHER', name: 'Research Agent' }),
            ],
        });

        renderPicker();

        expect(await screen.findByTestId('agent-picker-select')).toHaveValue('GRP-OTHER');
        expect(screen.getByTestId('agent-option-GRP-OTHER')).toHaveTextContent('Research Agent (Default)');
        expect(screen.getByTestId('agent-option-GRP-SYS')).toHaveTextContent(/^Default Smart Agent \(System\)$/);
        expect(screen.getByTestId('agent-option-GRP-FORK')).toHaveTextContent(/^Personal$/);
    });

    it('shows a toast when saving the preference fails', async () => {
        mockSavePreferences.mockRejectedValue(new Error('boom'));
        mockGetCustomerAgents.mockResolvedValue({
            agents: [
                agent({ graphId: 'GRP-SYS', name: 'Default Smart Agent', isSystem: true, isDefault: true }),
                agent({ graphId: 'GRP-OWN', name: 'My Agent' }),
            ],
        });

        renderPicker();

        fireEvent.change(await screen.findByTestId('agent-picker-select'), { target: { value: 'GRP-OWN' } });
        await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('Could not save agent preference'));
    });

    it('labels options with System and Default badges', async () => {
        mockGetCustomerAgents.mockResolvedValue({
            agents: [
                agent({ graphId: 'GRP-SYS', name: 'Default Smart Agent', isSystem: true, isDefault: true }),
                agent({ graphId: 'GRP-OWN', name: 'My Agent' }),
            ],
        });

        renderPicker();

        expect(await screen.findByTestId('agent-option-GRP-SYS')).toHaveTextContent(
            'Default Smart Agent (System, Default)'
        );
        expect(screen.getByTestId('agent-option-GRP-OWN')).toHaveTextContent(/^My Agent$/);
    });

    it('clears a stale selection that no longer resolves to an agent', async () => {
        setup('GRP-GONE');
        mockGetCustomerAgents.mockResolvedValue({
            agents: [
                agent({ graphId: 'GRP-SYS', name: 'Default Smart Agent', isSystem: true, isDefault: true }),
            ],
        });

        renderPicker();

        await waitFor(() => expect(mockSetSelectedAgentId).toHaveBeenCalledWith(null));
    });

    it('renders as the Agent card', async () => {
        mockGetCustomerAgents.mockResolvedValue({
            agents: [agent({ graphId: 'GRP-SYS', name: 'Default Smart Agent', isSystem: true, isDefault: true })],
        });

        renderPicker();

        await screen.findByTestId('agent-picker-select');
        expect(screen.getByTestId('agent-picker-widget')).toContainElement(screen.getByRole('heading', { name: 'Agent' }));
    });

    it('says when there are no agents', async () => {
        mockGetCustomerAgents.mockResolvedValue({ agents: [] });

        renderPicker();

        expect(await screen.findByText('No agents available')).toBeInTheDocument();
        expect(screen.queryByTestId('agent-picker-select')).not.toBeInTheDocument();
    });

    it('asks a signed-out user to log in instead of saying there are no agents', async () => {
        mockUseSidebarWidget.mockReturnValue({
            ai: { selectedAgentId: null, setSelectedAgentId: mockSetSelectedAgentId },
            auth: { getAccessTokenSilently: mockGetAccessTokenSilently, customerId: null, isAuthenticated: false, isSignedOut: true },
        });
        mockUseAuth.mockReturnValue({
            isAuthenticated: false,
            isOnboarding: false,
            customerId: null,
            cacheVersions: null,
            getAccessTokenSilently: mockGetAccessTokenSilently,
        });

        renderPicker();

        expect(await screen.findByText('Please log in first.')).toBeInTheDocument();
        expect(screen.queryByText('No agents available')).not.toBeInTheDocument();
        expect(mockGetCustomerAgents).not.toHaveBeenCalled();
    });

    it('shows an error message when loading fails with no cached copy', async () => {
        mockGetCustomerAgents.mockRejectedValue(new Error('boom'));

        renderPicker();

        expect(await screen.findByText('Could not load agents')).toBeInTheDocument();
    });

    it('keeps showing the cached agents when the refresh fails', async () => {
        setup(null, 'cust-cached-fail');
        mockGetCustomerAgents.mockResolvedValue({
            agents: [agent({ graphId: 'GRP-SYS', name: 'Default Smart Agent', isSystem: true, isDefault: true })],
        });
        const { unmount } = renderPicker();
        await screen.findByTestId('agent-option-GRP-SYS');
        unmount();

        mockGetCustomerAgents.mockRejectedValue(new Error('boom'));
        renderPicker();

        expect(await screen.findByTestId('agent-option-GRP-SYS')).toBeInTheDocument();
        expect(screen.queryByText('Could not load agents')).not.toBeInTheDocument();
    });

    it('on Chat, lists no Code agent', async () => {
        mockGetCustomerAgents.mockResolvedValue({
            agents: [
                agent({ graphId: 'GRP-CONV', name: 'Chat Agent', isDefault: true }),
                agent({ graphId: 'GRP-CODE', name: 'Coder', nodes: [CODING_NODE] }),
            ],
        });

        renderPicker();

        expect(await screen.findByTestId('agent-option-GRP-CONV')).toBeInTheDocument();
        expect(screen.queryByTestId('agent-option-GRP-CODE')).not.toBeInTheDocument();
    });

    describe('on Build', () => {
        beforeEach(() => {
            path = '/build';
        });

        const agents = {
            agents: [
                agent({ graphId: 'GRP-CONV', name: 'Chat Agent', isDefault: true, isSystem: true }),
                agent({ graphId: 'GRP-CODE-A', name: 'Coder A', nodes: [CODING_NODE] }),
                agent({ graphId: 'GRP-CODE-B', name: 'Coder B', category: 'CODE', nodes: [CODING_NODE] }),
            ],
        };

        describe('as this Mac or a cached account', () => {
            const LLM_NODE = { nodeId: 'N2', nodeType: 'GENERATION', name: 'Plan', config: '{}' };
            const mixed = {
                agents: [
                    agent({ graphId: 'GRP-CODE-A', name: 'Coder A', nodes: [CODING_NODE] }),
                    agent({ graphId: 'GRP-CODE-P', name: 'Planner', nodes: [LLM_NODE, CODING_NODE] }),
                ],
            };

            it('marks the agents with server steps "Sign in" as this Mac, and says so for the one picked', async () => {
                mockHostIdentity = { mode: 'local', user: { id: 'local', name: 'This Mac' } };
                mockGetCustomerAgents.mockResolvedValue(mixed);
                setup(null, undefined, 'GRP-CODE-P');

                renderPicker();

                expect(await screen.findByTestId('agent-option-GRP-CODE-P')).toHaveTextContent('Planner (Default, Sign in)');
                expect(screen.getByTestId('agent-option-GRP-CODE-A')).toHaveTextContent(/^Coder A$/);
                expect(screen.getByTestId('agent-picker-server-hint')).toHaveTextContent('Sign in to use them.');
            });

            it('marks them "Offline" with a cached account', async () => {
                mockHostIdentity = { mode: 'cached', user: { id: 'c-9', name: 'Ada' } };
                mockGetCustomerAgents.mockResolvedValue(mixed);
                setup(null, undefined, 'GRP-CODE-P');

                renderPicker();

                expect(await screen.findByTestId('agent-option-GRP-CODE-P')).toHaveTextContent('Planner (Default, Offline)');
                expect(screen.getByTestId('agent-picker-server-hint')).toHaveTextContent("can't be reached right now");
            });

            it('says nothing under an agent with the Coding agent step alone, and nothing at all when signed in', async () => {
                mockHostIdentity = { mode: 'local', user: { id: 'local', name: 'This Mac' } };
                mockGetCustomerAgents.mockResolvedValue(mixed);
                setup(null, undefined, 'GRP-CODE-A');
                const { unmount } = renderPicker();
                expect(await screen.findByTestId('agent-option-GRP-CODE-A')).toHaveTextContent(/^Coder A \(Default\)$/);
                expect(screen.queryByTestId('agent-picker-server-hint')).not.toBeInTheDocument();
                unmount();

                mockHostIdentity = { mode: 'signedIn', user: { id: 'c-9', name: 'Ada' } };
                setup(null, undefined, 'GRP-CODE-P');
                renderPicker();
                expect(await screen.findByTestId('agent-option-GRP-CODE-P')).toHaveTextContent(/^Planner \(Default\)$/);
                expect(screen.queryByTestId('agent-picker-server-hint')).not.toBeInTheDocument();
            });
        });

        it('lists only Code agents, and runs the first one until one is picked', async () => {
            mockGetCustomerAgents.mockResolvedValue(agents);

            renderPicker();

            expect(await screen.findByTestId('agent-picker-select')).toHaveValue('GRP-CODE-A');
            expect(screen.getByTestId('agent-option-GRP-CODE-B')).toBeInTheDocument();
            expect(screen.queryByTestId('agent-option-GRP-CONV')).not.toBeInTheDocument();
        });

        it("shows Build's own pick, not Chat's", async () => {
            setup('GRP-CONV', undefined, 'GRP-CODE-B');
            mockGetCustomerAgents.mockResolvedValue(agents);

            renderPicker();

            expect(await screen.findByTestId('agent-picker-select')).toHaveValue('GRP-CODE-B');
            expect(screen.getByTestId('agent-option-GRP-CODE-B')).toHaveTextContent('Coder B (Default)');
        });

        it("a pick is Build's: stored apart from Chat's and saved as the Code agent preference", async () => {
            mockGetCustomerAgents.mockResolvedValue(agents);

            renderPicker();

            fireEvent.change(await screen.findByTestId('agent-picker-select'), { target: { value: 'GRP-CODE-B' } });
            expect(mockSetSelectedCodeAgentId).toHaveBeenCalledWith('GRP-CODE-B');
            expect(mockSetSelectedAgentId).not.toHaveBeenCalled();
            await waitFor(() =>
                expect(mockSavePreferences).toHaveBeenCalledWith('token', {
                    aiConfigPreferences: { preferredCodeAgentId: 'GRP-CODE-B' },
                })
            );
        });

        it('drops a remembered Code agent that no longer exists', async () => {
            setup('GRP-CONV', undefined, 'GRP-CODE-GONE');
            mockGetCustomerAgents.mockResolvedValue(agents);

            renderPicker();

            await waitFor(() => expect(mockSetSelectedCodeAgentId).toHaveBeenCalledWith(null));
            expect(mockSetSelectedAgentId).not.toHaveBeenCalled();
        });

        it('with no Code agent on the account, says so and links to the Code category', async () => {
            mockGetCustomerAgents.mockResolvedValue({ agents: [agents.agents[0]] });

            renderPicker();

            expect(await screen.findByTestId('code-agent-needed')).toHaveTextContent(
                'Build chats run a Code agent, an agent with a Coding agent step, and this account has none yet.'
            );
            expect(screen.getByTestId('code-agent-needed-link')).toHaveAttribute('href', '/agents?category=CODE');
            expect(screen.queryByTestId('agent-picker-select')).not.toBeInTheDocument();
            expect(screen.queryByText('No agents available')).not.toBeInTheDocument();
        });
    });
});
