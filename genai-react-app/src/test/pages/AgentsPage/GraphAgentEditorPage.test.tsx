import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import '@testing-library/jest-dom';
import GraphAgentEditorPage, { AgentSnapshot, sameAgent } from '../../../pages/AgentsPage/GraphAgentEditorPage/GraphAgentEditorPage';
import { useAuth } from '../../../context/AuthContext';
import * as agentsService from '../../../services/agentsService';
import * as versioningService from '../../../services/versioningService';
import * as instructionService from '../../../services/instructionService';
import * as helpersService from '../../../services/helpersService';
import * as agentSpecService from '../../../services/agentSpecService';
import { generateTextStream } from '../../../services/generateTextStreamService';
import * as testRunsService from '../../../services/agentTestRunsService';
import { cancelGeneration } from '../../../services/cancelGenerationService';
import { resumeRun } from '../../../services/resumeRunService';
import type { Agent } from '../../../models/agents.models';
import { LOCAL_IDENTITY } from '../../../utils/macBridge';
import { installAgentDataBridge, removeMacBridge } from '../../../pages/SettingsPage/settingsTestUtils';

// ── Static mocks ──────────────────────────────────────────────────────────────

// CRA's jsdom can't render React Flow — mock the whole library and capture the
// props the page passes to AgentEditor so tests can inspect them and drive
// onSave / onDirtyChange directly.
let mockEditorProps: any = null;
let mockTryItProps: any = null;
let mockEditorMounts = 0;
jest.mock('@genflowly/component-library', () => ({
    AgentEditor: (props: any) => {
        mockEditorProps = props;
        require('react').useEffect(() => {
            mockEditorMounts += 1;
        }, []);
        return <div data-testid="agent-editor">{props.banner}{props.tryIt}</div>;
    },
    PillButton: ({ label, onClick, 'data-testid': testId }: any) => <button type="button" data-testid={testId} onClick={onClick}>{label}</button>,
    DEFAULT_STEP_CHOICES: [
        { nodeType: 'GENERATION', label: 'LLM Loop', description: 'Calls the model.', group: 'steps' },
        { nodeType: 'MEMORY', label: 'Memory', description: 'Adds what the system knows.', group: 'steps' },
        { nodeType: 'CODING_AGENT', label: 'Coding agent', description: 'Runs a coding CLI on your Mac.', group: 'steps', desktopOnly: true },
        { nodeType: 'FOR_EACH', label: 'For each', description: 'Runs the steps inside once per item.', group: 'flow' },
    ],
    AgentTryIt: (props: any) => {
        mockTryItProps = props;
        return <div data-testid="try-it">{props.replyBox}</div>;
    },
    RunRequestDock: jest.requireActual('@genflowly/component-library').RunRequestDock,
    runRequestOf: jest.requireActual('@genflowly/component-library').runRequestOf,
    TextContainer: ({ content }: { content: string }) => <div data-testid="answer">{content}</div>,
    appendActivity: (list: unknown[] | null, event: unknown) => [...(list ?? []), event],
    formatUsd: (usd: number) => `$${usd.toFixed(4)}`,
    formatServerDateTime: (iso: string) => iso,
    formatDuration: (ms: number | null) => (ms == null ? '' : `${(ms / 1000).toFixed(1)}s`),
    Icon: ({ src }: { src: string }) => <span data-testid="icon" data-src={src} />,
    codingAgentNodeTypes: (models: unknown) => (models ? [{ nodeType: 'CODING_AGENT', models }] : []),
    catalogIdFor: (id: string) => ({ OPENAI: 'openai', CLAUDE: 'anthropic', GEMINI: 'gemini' } as Record<string, string>)[id] ?? id,
    // Trimmed stand-in for the library's primitive metadata (hasPrompt derivation)
    DEFAULT_NODE_TYPE_INFOS: [
        { nodeType: 'GENERATION', label: 'LLM', hasPrompt: true },
        { nodeType: 'MEMORY', label: 'Memory', hasPrompt: false },
        { nodeType: 'RETRIEVAL', label: 'Retrieval', hasPrompt: false },
        { nodeType: 'QUERY_ANALYZER', label: 'LLM', hasPrompt: true },
    ],
}));

jest.mock('../../../components/navbar/Navbar', () => () => <div data-testid="navbar" />);
jest.mock('../../../components/widgets/MobileHeader/MobileHeader', () => ({ swipeBack }: { swipeBack?: { to: string } }) => (
    <div data-testid="mobile-header" data-swipe-back={swipeBack?.to} />
));

jest.mock('../../../context/AuthContext', () => ({ useAuth: jest.fn() }));

const mockDefaultAIConfigs = [{ aiVendor: 'OPENAI', model: 'gpt-5.4-nano' }];
let mockAIConfigs: { aiVendor: string; model: string }[] = mockDefaultAIConfigs;
jest.mock('../../../context/AIContext', () => ({
    useAI: () => ({ config: mockAIConfigs }),
}));

jest.mock('../../../services/generateTextStreamService', () => ({
    generateTextStream: jest.fn(),
    STOP_REASON_CANCELLED: 'cancelled',
}));
jest.mock('../../../services/cancelGenerationService', () => ({ cancelGeneration: jest.fn() }));
jest.mock('../../../services/resumeRunService', () => ({ resumeRun: jest.fn() }));

jest.mock('../../../context/LayoutContext', () => ({
    useLayout: () => ({
        setLeftSidebarExpanded: jest.fn(),
        setRightSidebarExpanded: jest.fn(),
    }),
}));


// Vendor display names come from the provider catalog; mocked with
// catalog-shaped names so labels are deterministic.
jest.mock('../../../hooks/useVendorDisplayNames', () => ({
    useVendorDisplayNames: () => (vendorId: string) =>
        ({ OPENAI: 'OpenAI', CLAUDE: 'Anthropic', GEMINI: 'Google Gemini' } as Record<string, string>)[vendorId] ?? vendorId,
}));

const mockNavigate = jest.fn();
jest.mock('react-router', () => ({
    ...jest.requireActual('react-router'),
    useNavigate: () => mockNavigate,
}));

jest.mock('../../../services/agentsService', () => ({
    getAgent: jest.fn(),
    getAgentValidation: jest.fn(),
    checkAgentDraft: jest.fn(),
    getCachedAgent: jest.fn(() => null),
    applyAgentToCaches: jest.fn(),
    createGraphAgent: jest.fn(),
    updateAgent: jest.fn(),
    forkAgent: jest.fn(),
}));

jest.mock('../../../services/versioningService', () => ({
    ...jest.requireActual('../../../services/versioningService'),
    getDraft: jest.fn(() => Promise.resolve({ publishedVersion: 1, draft: null })),
    saveDraft: jest.fn(),
    discardDraft: jest.fn(),
    commitDraft: jest.fn(),
}));
jest.mock('../../../services/instructionService', () => ({
    getCustomerInstructions: jest.fn(),
    getInstructionVersion: jest.fn(),
}));
jest.mock('../../../services/agentTestRunsService', () => ({
    listTestRuns: jest.fn(),
    getTestRun: jest.fn(),
    deleteTestRun: jest.fn(),
    deleteAllTestRuns: jest.fn(),
}));

jest.mock('../../../services/agentSpecService', () => ({
    renderAgentSpec: jest.fn(),
    checkAgentSpec: jest.fn(),
    exportAgentSpec: jest.fn(),
    importAgentSpec: jest.fn(),
    downloadSpec: jest.fn(),
}));

jest.mock('../../../services/helpersService', () => ({
    listHelpers: jest.fn(),
    saveHelper: jest.fn(),
    deleteHelper: jest.fn(),
}));

const mockOwnTools = [
    { name: 'weather_lookup', label: 'weather_lookup', source: { kind: 'http', name: 'weather_lookup' } },
    { name: 'linear_create_issue', label: 'create_issue', source: { kind: 'mcp', name: 'Linear' } },
];
jest.mock('../../../hooks/queries/useOwnTools', () => ({
    useOwnTools: () => ({ data: mockOwnTools }),
}));

const mockRequestAgents = {
    entries: [{ entry: { graphId: 'graph-001', missingModel: { aiVendor: 'OPENAI', model: 'gpt-4', runsOn: 'gpt-5.4-nano' } } }],
};
jest.mock('../../../hooks/queries/useRequestAgents', () => ({
    useRequestAgents: () => ({ data: mockRequestAgents }),
}));

jest.mock('../../../hooks/queries/useProviderCatalog', () => ({
    useProviderCatalog: () => ({
        data: {
            providers: [
                { id: 'openai', displayName: 'OpenAI', native: true, models: [{ name: 'gpt-5.4-nano', supportsTools: true }] },
                { id: 'anthropic', displayName: 'Anthropic', native: true, models: [{ name: 'claude-x', supportsTools: true }] },
                { id: 'xai', displayName: 'xAI', native: false, models: [{ name: 'grok-4.3', supportsTools: true }] },
                { id: 'groq', displayName: 'Groq', native: false, models: [] },
            ],
        },
    }),
}));

// ── Fixtures ──────────────────────────────────────────────────────────────────

const mockToken = 'mock-token';

const baseAgent: Agent = {
    graphId: 'graph-001',
    name: 'Default Graph',
    isDefault: true,
    entryPoint: 'node-001',
    maxIterations: 10,
    edges: '{"edges":[{"from":"node-001","to":"node-002"},{"from":"node-002","to":"__end__"}],"conditional_edges":[]}',
    layout: '{"positions":{"node-001":{"x":0,"y":0},"node-002":{"x":0,"y":160}}}',
    nodes: [
        {
            nodeId: 'node-001',
            nodeType: 'QUERY_ANALYZER',
            name: 'Query Analyzer',
            config: '{"input_template":"{query}"}',
        },
        {
            nodeId: 'node-002',
            nodeType: 'RESPONSE_GENERATOR',
            name: 'Response Generator',
            config: '{}',
        },
    ],
};

/** AgentGraph as the editor would emit it, unchanged, from the loaded agent. */
function emittedFrom(agent: Agent) {
    return {
        graphId: agent.graphId,
        name: agent.name,
        isDefault: agent.isDefault,
        entryPoint: agent.entryPoint,
        maxIterations: agent.maxIterations,
        edges: agent.edges,
        layout: agent.layout,
        nodes: agent.nodes.map(n => ({
            nodeId: n.nodeId,
            nodeType: n.nodeType,
            name: n.name,
            config: n.config,
        })),
    };
}

const mockInstructions = [
    { id: 'inst-1', name: 'Analyzer Prompt', version: 2, instruction: 'Old analyzer text' },
    { id: 'inst-1', name: 'Analyzer Prompt', version: 3, instruction: 'A'.repeat(300) },
    { id: 'inst-2', name: 'Rewriter Prompt', version: 1, instruction: 'Rewriter text' },
];

// ── Helpers ───────────────────────────────────────────────────────────────────

function setViewport(desktop: boolean) {
    window.matchMedia = ((query: string) => ({
        matches: desktop,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => true,
    })) as any;
}

// The page's own navigate is mocked; this one really moves the router, as an
// Import or a Fork landing on another agent does.
let mockGoTo: (path: string) => void = () => {};
function GoTo() {
    mockGoTo = jest.requireActual('react-router').useNavigate();
    return null;
}

function renderAt(path: string) {
    return render(
        <MemoryRouter initialEntries={[path]}>
            <GoTo />
            <Routes>
                <Route path="/agents/new" element={<GraphAgentEditorPage />} />
                <Route path="/agents/:graphId" element={<GraphAgentEditorPage />} />
            </Routes>
        </MemoryRouter>
    );
}

async function renderLoadedEditor(agent: Agent = baseAgent, path = `/agents/${agent.graphId}`) {
    (agentsService.getAgent as jest.Mock).mockResolvedValue(agent);
    renderAt(path);
    await waitFor(() => expect(screen.getByTestId('agent-editor')).toBeInTheDocument());
}

/** [graph] with one more step, a Coding agent step. */
function withCodingStep<G extends { nodes: { nodeId: string; nodeType: string; name: string; config: string }[] }>(graph: G, nodeId = 'node-code'): G {
    return { ...graph, nodes: [...graph.nodes, { nodeId, nodeType: 'CODING_AGENT', name: 'Coding agent', config: '{}' }] };
}

/** Renames the agent in the editor and commits it as v2 with the message "Rename". */
async function commitRename() {
    (versioningService.saveDraft as jest.Mock).mockResolvedValue({
        publishedVersion: 1, draft: { baseVersion: 1, rev: 1, updatedAt: 'now' }, snapshot: null,
    });
    (versioningService.commitDraft as jest.Mock).mockResolvedValue({ version: 2 });
    (agentsService.getAgent as jest.Mock).mockResolvedValue({ ...baseAgent, name: 'Renamed', version: 2 });
    const renamed = { ...emittedFrom(baseAgent), name: 'Renamed' };
    act(() => mockEditorProps.onDirtyChange(true));
    act(() => mockEditorProps.onDraftChange(renamed));
    await act(async () => mockEditorProps.onCommit(renamed, 'Rename'));
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('GraphAgentEditorPage', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockEditorProps = null;
        mockTryItProps = null;
        mockAIConfigs = mockDefaultAIConfigs;
        (testRunsService.listTestRuns as jest.Mock).mockResolvedValue([]);
        setViewport(true);
        (useAuth as jest.Mock).mockReturnValue({
            getAccessTokenSilently: jest.fn().mockResolvedValue(mockToken),
        });
        (instructionService.getCustomerInstructions as jest.Mock).mockResolvedValue({
            instructions: mockInstructions,
        });
        (agentsService.getAgentValidation as jest.Mock).mockResolvedValue({
            valid: true,
            issues: [],
            readableKeys: {},
        });
        (helpersService.listHelpers as jest.Mock).mockResolvedValue([]);
        (versioningService.getDraft as jest.Mock).mockResolvedValue({ publishedVersion: 1, draft: null });
    });

    // ── Desktop: loading + props ──────────────────────────────────────────────

    test('loads the agent and passes the graph to the editor', async () => {
        await renderLoadedEditor();

        expect(agentsService.getAgent).toHaveBeenCalledWith(mockToken, 'graph-001');
        expect(mockEditorProps.graph).toEqual(emittedFrom(baseAgent));
    });

    test("the browser tab names the agent, and follows a rename before it's saved", async () => {
        await renderLoadedEditor();
        await waitFor(() => expect(document.title).toBe('Default Graph | Agents | Unbiase AI'));

        act(() => mockEditorProps.onDraftChange({ ...emittedFrom(baseAgent), name: 'Claim checker' }));
        expect(document.title).toBe('Claim checker | Agents | Unbiase AI');
    });

    test('from the agents list: opens at the step it names, and puts the cursor in Try it', async () => {
        await renderLoadedEditor(baseAgent, `/agents/${baseAgent.graphId}?step=node-002`);
        expect(mockEditorProps.initialStepId).toBe('node-002');
        expect(mockTryItProps.autoFocus).toBe(false);
    });

    test('Try it from the agents list focuses the question; a plain open does neither', async () => {
        await renderLoadedEditor(baseAgent, `/agents/${baseAgent.graphId}?tryIt=1`);
        expect(mockTryItProps.autoFocus).toBe(true);
        expect(mockEditorProps.initialStepId).toBeNull();
    });

    test("passes the saved agent's check (the values each step can read) to the editor, and checks again after a commit", async () => {
        const readableKeys = {
            'node-001': [{ key: 'original_query', label: 'Question', sourceType: 'BUILTIN' }],
        };
        (agentsService.getAgentValidation as jest.Mock).mockResolvedValue({ valid: true, issues: [], readableKeys });
        await renderLoadedEditor();

        await waitFor(() => expect(mockEditorProps.readableKeys).toEqual(readableKeys));
        expect(agentsService.getAgentValidation).toHaveBeenCalledWith(mockToken, 'graph-001');

        await commitRename();
        await waitFor(() => expect(agentsService.getAgentValidation).toHaveBeenCalledTimes(2));
    });

    test("checks the draft a moment after each edit, so a new agent's steps list earlier values before a save", async () => {
        const readableKeys = {
            'new-2': [{ key: 'results', label: 'Results', sourceStepId: 'new-1', sourceType: 'FOR_EACH' }],
        };
        (agentsService.checkAgentDraft as jest.Mock).mockResolvedValue({ valid: true, issues: [], readableKeys });
        renderAt('/agents/new');
        await waitFor(() => expect(screen.getByTestId('agent-editor')).toBeInTheDocument());

        const draft = { ...emittedFrom(baseAgent), graphId: undefined, nodes: [] };
        act(() => mockEditorProps.onDraftChange(draft));

        await waitFor(() => expect(agentsService.checkAgentDraft).toHaveBeenCalledWith(mockToken, draft, 'CONVERSATION'));
        await waitFor(() => expect(mockEditorProps.readableKeys).toEqual(readableKeys));
        expect(agentsService.getAgentValidation).not.toHaveBeenCalled();
    });

    test('only the latest check counts: a slow earlier one never replaces a newer draft check', async () => {
        let finishSaved: (value: unknown) => void = () => {};
        (agentsService.getAgentValidation as jest.Mock).mockReturnValue(new Promise(resolve => { finishSaved = resolve }));
        const draftKeys = { 'node-001': [{ key: 'from_draft', label: 'From draft', sourceType: 'BUILTIN' }] };
        (agentsService.checkAgentDraft as jest.Mock).mockResolvedValue({ valid: true, issues: [], readableKeys: draftKeys });
        await renderLoadedEditor();

        act(() => mockEditorProps.onDraftChange(emittedFrom(baseAgent)));
        await waitFor(() => expect(mockEditorProps.readableKeys).toEqual(draftKeys));

        await act(async () => finishSaved({ valid: true, issues: [], readableKeys: { 'node-001': [] } }));
        expect(mockEditorProps.readableKeys).toEqual(draftKeys);
    });

    test('a read-only System agent is checked as saved, never as a draft', async () => {
        await renderLoadedEditor({ ...baseAgent, isSystem: true });
        act(() => mockEditorProps.onDraftChange(emittedFrom(baseAgent)));
        await new Promise(resolve => setTimeout(resolve, 600));
        expect(agentsService.checkAgentDraft).not.toHaveBeenCalled();
        expect(agentsService.getAgentValidation).toHaveBeenCalled();
    });

    test('passes the helper library: its helpers, every keyed vendor and the built-in ones without a key', async () => {
        const helper = { id: 'HLP1', name: 'checker', description: 'Checks.', tools: [], builtIn: false, usedBy: [] };
        (helpersService.listHelpers as jest.Mock).mockResolvedValue([helper]);
        (useAuth as jest.Mock).mockReturnValue({
            getAccessTokenSilently: jest.fn().mockResolvedValue(mockToken),
            aiVendorAPIKeyStatusList: [
                { aiVendor: 'OPENAI', status: 'API key is valid', isAPIKeyValid: true },
                { aiVendor: 'CLAUDE', status: 'API Key is not set', isAPIKeyValid: false },
                { aiVendor: 'xai', status: 'API key is valid', isAPIKeyValid: true },
            ],
        });
        await renderLoadedEditor();

        await waitFor(() => expect(mockEditorProps.helperLibrary.helpers).toEqual([helper]));
        expect(helpersService.listHelpers).toHaveBeenCalledWith(mockToken);
        expect(mockEditorProps.helperLibrary.vendors).toEqual([
            { id: 'openai', label: 'OpenAI', hasKey: true },
            { id: 'anthropic', label: 'Anthropic', hasKey: false },
            { id: 'xai', label: 'xAI', hasKey: true },
        ]);
        expect(await mockEditorProps.helperLibrary.getModelsForVendor('xai')).toEqual(['grok-4.3']);
    });

    test('passes the account’s own tools to the Tools tab', async () => {
        await renderLoadedEditor();
        expect(mockEditorProps.ownTools).toEqual(mockOwnTools);
    });

    test('a step that names a retired model says so, and which model runs, until it names another', async () => {
        await renderLoadedEditor();
        expect(mockEditorProps.stepNotes).toEqual({});
        const graph = emittedFrom(baseAgent);
        const naming = (model: string) => ({
            ...graph,
            nodes: graph.nodes.map((n: { config: string }, i: number) => (i === 0
                ? { ...n, config: JSON.stringify({ model_preference: { vendor: 'OPENAI', model } }) } : n)),
        });
        act(() => mockEditorProps.onDraftChange(naming('gpt-4')));
        expect(Object.keys(mockEditorProps.stepNotes)).toEqual([graph.nodes[0].nodeId]);
        expect(mockEditorProps.stepNotes[graph.nodes[0].nodeId]).toContain('this step runs on gpt-5.4-nano');
        act(() => mockEditorProps.onDraftChange(naming('gpt-5.4-nano')));
        expect(mockEditorProps.stepNotes).toEqual({});
    });

    test('saving a helper calls the helpers API and reloads the library; a helper in use comes back with its agents', async () => {
        const saved = { id: 'HLP1', name: 'checker', description: 'Checks.', tools: [], builtIn: false, usedBy: [] };
        (helpersService.saveHelper as jest.Mock).mockResolvedValue(saved);
        const usedBy = [{ agentId: 'G1', name: 'Agent-1-forked' }];
        (helpersService.deleteHelper as jest.Mock).mockResolvedValue({ deleted: false, usedBy });
        await renderLoadedEditor();
        await waitFor(() => expect(helpersService.listHelpers).toHaveBeenCalled());
        const loads = (helpersService.listHelpers as jest.Mock).mock.calls.length;

        const draft = { name: 'checker', description: 'Checks.', tools: [] };
        await act(async () => {
            await expect(mockEditorProps.helperLibrary.onSave(draft, 'HLP1')).resolves.toEqual(saved);
        });
        expect(helpersService.saveHelper).toHaveBeenCalledWith(mockToken, draft, 'HLP1');
        expect((helpersService.listHelpers as jest.Mock).mock.calls.length).toBe(loads + 1);

        await act(async () => {
            await expect(mockEditorProps.helperLibrary.onDelete('HLP1')).resolves.toEqual({ deleted: false, usedBy });
        });
        expect((helpersService.listHelpers as jest.Mock).mock.calls.length).toBe(loads + 1);
    });

    test('Code view: the spec API renders and checks through the spec endpoints', async () => {
        (agentSpecService.renderAgentSpec as jest.Mock).mockResolvedValue({ spec: 'specVersion: 1', stepIds: { agent: 'node-001' } });
        (agentSpecService.checkAgentSpec as jest.Mock).mockResolvedValue({ valid: true, issues: [] });
        await renderLoadedEditor();
        const graph = mockEditorProps.graph;
        await expect(mockEditorProps.specApi.render(graph, 'CONVERSATION', 'yaml')).resolves.toEqual({
            spec: 'specVersion: 1',
            stepIds: { agent: 'node-001' },
        });
        expect(agentSpecService.renderAgentSpec).toHaveBeenCalledWith(mockToken, graph, 'CONVERSATION', 'yaml');
        await mockEditorProps.specApi.check('specVersion: 1', 'yaml', { agent: 'node-001' });
        expect(agentSpecService.checkAgentSpec).toHaveBeenCalledWith(mockToken, 'specVersion: 1', 'yaml', { agent: 'node-001' });
    });

    test('Export downloads the export endpoint’s text as it is, named after the agent', async () => {
        (agentSpecService.exportAgentSpec as jest.Mock).mockResolvedValue('specVersion: 1\nname: Agent\n');
        await renderLoadedEditor();
        await act(async () => {
            mockEditorProps.specApi.exportFile('json');
        });
        await waitFor(() => expect(agentSpecService.downloadSpec).toHaveBeenCalled());
        expect(agentSpecService.exportAgentSpec).toHaveBeenCalledWith(mockToken, 'graph-001', 'json');
        expect(agentSpecService.downloadSpec).toHaveBeenCalledWith('specVersion: 1\nname: Agent\n', baseAgent.name, 'json');
    });

    test('Import opens the new agent, or hands back every issue and stays', async () => {
        await renderLoadedEditor();
        const file = new File(['specVersion: 1'], 'claims.YAML');
        const issues = [{ stepId: 'report', message: 'Reads verdicts.', line: 32 }];
        (agentSpecService.importAgentSpec as jest.Mock).mockResolvedValueOnce({ issues });
        await expect(mockEditorProps.specApi.importFile(file)).resolves.toEqual({ issues });
        expect(agentSpecService.importAgentSpec).toHaveBeenCalledWith(mockToken, 'specVersion: 1', 'yaml');
        expect(mockNavigate).not.toHaveBeenCalledWith('/agents/graph-new');

        (agentSpecService.importAgentSpec as jest.Mock).mockResolvedValueOnce({ agent: { ...baseAgent, graphId: 'graph-new' } });
        await act(async () => {
            await mockEditorProps.specApi.importFile(file);
        });
        expect(mockNavigate).toHaveBeenCalledWith('/agents/graph-new');
    });

    test('with unsaved steps, Import from a new agent asks before the agent is created', async () => {
        renderAt('/agents/new');
        await screen.findByTestId('agent-editor');
        act(() => mockEditorProps.onDirtyChange(true));
        const confirm = jest.spyOn(window, 'confirm').mockReturnValueOnce(false);

        await expect(mockEditorProps.specApi.importFile(new File(['x'], 'a.yaml'))).resolves.toBeUndefined();

        expect(confirm).toHaveBeenCalledTimes(1);
        expect(agentSpecService.importAgentSpec).not.toHaveBeenCalled();
        confirm.mockRestore();
    });

    test('another agent landing here (an Import, a Fork) gets a fresh editor and fresh instructions', async () => {
        await renderLoadedEditor();
        const mounts = mockEditorMounts;
        const loads = (instructionService.getCustomerInstructions as jest.Mock).mock.calls.length;
        (agentsService.getAgent as jest.Mock).mockResolvedValue({ ...baseAgent, graphId: 'graph-new', name: 'Imported' });

        await act(async () => mockGoTo('/agents/graph-new'));

        await waitFor(() => expect(mockEditorProps.graph.graphId).toBe('graph-new'));
        expect(mockEditorMounts).toBe(mounts + 1);
        expect((instructionService.getCustomerInstructions as jest.Mock).mock.calls.length).toBeGreaterThan(loads);
    });

    test('a failed Import says why where its issues show, and stays', async () => {
        await renderLoadedEditor();
        (agentSpecService.importAgentSpec as jest.Mock).mockRejectedValueOnce(new Error('Importing the agent failed: 500'));
        await expect(mockEditorProps.specApi.importFile(new File(['x'], 'a.yaml'))).resolves.toEqual({
            issues: [{ message: 'Importing the agent failed: 500' }],
        });
        expect(mockNavigate).not.toHaveBeenCalled();
    });

    test('a new agent has no Export until it is saved', async () => {
        renderAt('/agents/new');
        await waitFor(() => expect(screen.getByTestId('agent-editor')).toBeInTheDocument());
        expect(mockEditorProps.specApi.exportFile).toBeUndefined();
    });

    test('a failed check leaves the editor without variable names', async () => {
        (agentsService.getAgentValidation as jest.Mock).mockRejectedValue(new Error('Agent check failed: 500'));
        await renderLoadedEditor();
        await waitFor(() => expect(agentsService.getAgentValidation).toHaveBeenCalled());
        expect(mockEditorProps.readableKeys).toBeUndefined();
    });

    test('shows the load error with a back link when getAgent fails', async () => {
        (agentsService.getAgent as jest.Mock).mockRejectedValue(new Error('Get Agent failed: 404 Not Found'));
        renderAt('/agents/missing');
        await waitFor(() =>
            expect(screen.getByText('Get Agent failed: 404 Not Found')).toBeInTheDocument()
        );
        expect(screen.getByRole('link', { name: 'Back to Agents' })).toHaveAttribute('href', '/agents');
        expect(screen.queryByTestId('agent-editor')).not.toBeInTheDocument();
    });

    test('passes instructions (deduped to latest version, with preview, full text and every version’s text) to the editor', async () => {
        await renderLoadedEditor();

        await waitFor(() => expect(mockEditorProps.instructions).toHaveLength(2));
        const analyzer = mockEditorProps.instructions.find((i: any) => i.instructionId === 'inst-1');
        expect(analyzer.latestVersion).toBe(3);
        expect(analyzer.preview).toHaveLength(200);
        expect(analyzer.text).toBe('A'.repeat(300));
        expect(analyzer.versionTexts).toEqual({ 2: 'Old analyzer text', 3: 'A'.repeat(300) });
        expect(mockEditorProps.instructions[1]).toEqual(
            expect.objectContaining({ instructionId: 'inst-2', name: 'Rewriter Prompt', latestVersion: 1 })
        );
    });

    test('a step pinned to a version the latest-only list lacks gets that version\'s text', async () => {
        (instructionService.getCustomerInstructions as jest.Mock).mockResolvedValue({
            instructions: [mockInstructions[1], mockInstructions[2]],
        });
        (instructionService.getInstructionVersion as jest.Mock).mockResolvedValue({ ...mockInstructions[0] });
        const pinned: Agent = {
            ...baseAgent,
            nodes: [{ ...baseAgent.nodes[0], config: '{"input_template":"{query}","instruction_id":"inst-1","instruction_version":2}' }, baseAgent.nodes[1]],
        };
        await renderLoadedEditor(pinned);

        await waitFor(() => {
            const analyzer = mockEditorProps.instructions.find((i: any) => i.instructionId === 'inst-1');
            expect(analyzer.versionTexts).toEqual({ 2: 'Old analyzer text', 3: 'A'.repeat(300) });
        });
        expect(instructionService.getInstructionVersion).toHaveBeenCalledTimes(1);
        expect(instructionService.getInstructionVersion).toHaveBeenCalledWith(mockToken, 'inst-1', 2);
    });

    test('passes only valid-key vendors to the editor for the node model preference', async () => {
        (useAuth as jest.Mock).mockReturnValue({
            getAccessTokenSilently: jest.fn().mockResolvedValue(mockToken),
            customerId: 'cust-1',
            aiVendorAPIKeyStatusList: [
                { aiVendor: 'OPENAI', status: 'API key is valid', isAPIKeyValid: true },
                { aiVendor: 'CLAUDE', status: 'API Key is not set', isAPIKeyValid: false },
                { aiVendor: 'GEMINI', status: 'API key is valid', isAPIKeyValid: true },
            ],
        });
        await renderLoadedEditor();

        await waitFor(() => expect(mockEditorProps.vendors).toHaveLength(2));
        expect(mockEditorProps.vendors).toEqual([
            { id: 'OPENAI', label: 'OpenAI' },
            { id: 'GEMINI', label: 'Google Gemini' },
        ]);
        expect(typeof mockEditorProps.getModelsForVendor).toBe('function');
    });

    test('passes the condition options to the editor', async () => {
        await renderLoadedEditor();

        expect(mockEditorProps.conditionOptions).toEqual([
            { key: 'needs_rewrite', type: 'bool', label: 'Needs rewrite' },
            { key: 'needs_more_context', type: 'bool', label: 'Needs more context' },
            { key: 'retrieval_results', type: 'list_empty', label: 'Retrieval results empty' },
            { key: 'error', type: 'bool', label: 'Error occurred' },
        ]);
    });

    test('renders a system agent read-only with the fork banner', async () => {
        await renderLoadedEditor({ ...baseAgent, isSystem: true });
        expect(
            screen.getByText('This is a shared system agent — it is read-only. Fork it to make an editable copy.')
        ).toBeInTheDocument();
        expect(screen.getByTestId('graph-editor-fork')).toBeInTheDocument();
        expect(mockEditorProps.readOnly).toBe(true);
        // No category choice for read-only agents
        expect(mockEditorProps.categoryOptions).toBeUndefined();
    });

    test('own agents render editable with the category choice', async () => {
        await renderLoadedEditor({ ...baseAgent, category: 'MEMORY' } as Agent);
        expect(mockEditorProps.readOnly).toBe(false);
        expect(screen.queryByTestId('graph-editor-fork')).not.toBeInTheDocument();
        expect(mockEditorProps.category).toBe('MEMORY');
        expect(mockEditorProps.categoryOptions).toEqual([
            { value: 'CONVERSATION', label: 'Conversation' },
            { value: 'MEMORY', label: 'Memory' },
            { value: 'TITLE_CREATOR', label: 'Title Creator' },
            { value: 'INSTRUCTIONS', label: 'Instructions' },
        ]);
    });

    test('the breadcrumb leads back to Agents through the agent category', async () => {
        await renderLoadedEditor({ ...baseAgent, category: 'MEMORY' } as Agent);
        expect(mockEditorProps.breadcrumbs.map((c: any) => c.label)).toEqual(['Agents', 'Memory']);
        act(() => mockEditorProps.breadcrumbs[0].onClick());
        await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/agents'));
        act(() => mockEditorProps.breadcrumbs[1].onClick());
        await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/agents?category=MEMORY'));
    });

    test('a new agent with unsaved steps asks before the breadcrumb leaves; an own agent keeps its draft and leaves', async () => {
        renderAt('/agents/new');
        await screen.findByTestId('agent-editor');
        act(() => mockEditorProps.onDirtyChange(true));
        const confirm = jest.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);

        act(() => mockEditorProps.breadcrumbs[0].onClick());
        expect(confirm).toHaveBeenCalledTimes(1);
        expect(mockNavigate).not.toHaveBeenCalledWith('/agents');

        act(() => mockEditorProps.breadcrumbs[1].onClick());
        expect(mockNavigate).toHaveBeenCalledWith('/agents?category=CONVERSATION');
        confirm.mockRestore();
    });

    test('an own agent leaves without asking, its draft saved first', async () => {
        (versioningService.saveDraft as jest.Mock).mockResolvedValue({
            publishedVersion: 1, draft: { baseVersion: 1, rev: 1, updatedAt: 'now' },
        });
        await renderLoadedEditor();
        const confirm = jest.spyOn(window, 'confirm');
        act(() => mockEditorProps.onDirtyChange(true));
        act(() => mockEditorProps.onDraftChange({ ...emittedFrom(baseAgent), name: 'Renamed' }));

        act(() => mockEditorProps.breadcrumbs[0].onClick());

        await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/agents'));
        expect(versioningService.saveDraft).toHaveBeenCalledTimes(1);
        expect(confirm).not.toHaveBeenCalled();
        confirm.mockRestore();
    });

    test('changing the category on an existing agent goes into its draft', async () => {
        (versioningService.saveDraft as jest.Mock).mockResolvedValue({
            publishedVersion: 1, draft: { baseVersion: 1, rev: 1, updatedAt: 'now' },
        });
        await renderLoadedEditor();
        act(() => mockEditorProps.onDraftChange(emittedFrom(baseAgent)));

        await act(async () => mockEditorProps.onCategoryChange('MEMORY'));

        expect(mockEditorProps.category).toBe('MEMORY');
        expect(mockEditorProps.otherChanges).toBe(true);
        await waitFor(() => expect(versioningService.saveDraft).toHaveBeenCalledWith(
            mockToken, 'agents', 'graph-001',
            expect.objectContaining({ baseVersion: 1, rev: null, snapshot: expect.objectContaining({ category: 'MEMORY' }) }),
        ), { timeout: 3000 });
        expect(agentsService.updateAgent).not.toHaveBeenCalled();
    });

    test('a category change leaves the graph and the spec api as they were, so unsaved edits stay', async () => {
        (agentsService.updateAgent as jest.Mock).mockResolvedValue({ ...baseAgent, category: 'MEMORY', updatedAt: 'later' });
        await renderLoadedEditor();
        const { graph, specApi } = mockEditorProps;

        await act(async () => mockEditorProps.onCategoryChange('MEMORY'));

        await waitFor(() => expect(mockEditorProps.category).toBe('MEMORY'));
        expect(mockEditorProps.graph).toBe(graph);
        expect(mockEditorProps.specApi).toBe(specApi);
    });

    // ── The Code category ────────────────────────────────────────────────────

    test('adding a Coding agent step locks the category on Code; removing it brings the pick back', async () => {
        (versioningService.saveDraft as jest.Mock).mockResolvedValue({
            publishedVersion: 1, draft: { baseVersion: 1, rev: 1, updatedAt: 'now' },
        });
        await renderLoadedEditor({ ...baseAgent, category: 'MEMORY' } as Agent);
        act(() => mockEditorProps.onDraftChange(emittedFrom(baseAgent)));
        expect(mockEditorProps.category).toBe('MEMORY');
        expect(mockEditorProps.categoryOptions.map((o: any) => o.value)).not.toContain('CODE');

        act(() => mockEditorProps.onDirtyChange(true));
        act(() => mockEditorProps.onDraftChange(withCodingStep(emittedFrom(baseAgent))));
        expect(mockEditorProps.category).toBe('CODE');
        expect(mockEditorProps.categoryOptions).toEqual([{ value: 'CODE', label: 'Code' }]);
        expect(mockEditorProps.otherChanges).toBe(true);
        // Listed under its published category until a commit.
        expect(mockEditorProps.breadcrumbs[1].label).toBe('Memory');
        await waitFor(() => expect(versioningService.saveDraft).toHaveBeenCalledWith(
            mockToken, 'agents', 'graph-001',
            expect.objectContaining({ snapshot: expect.objectContaining({ category: 'CODE' }) }),
        ), { timeout: 3000 });

        // The one-option select can only say Code, and Code is never a pick.
        act(() => mockEditorProps.onCategoryChange('CODE'));
        expect(mockEditorProps.category).toBe('CODE');

        act(() => mockEditorProps.onDraftChange(emittedFrom(baseAgent)));
        expect(mockEditorProps.category).toBe('MEMORY');
        expect(mockEditorProps.categoryOptions.map((o: any) => o.value)).toEqual(['CONVERSATION', 'MEMORY', 'TITLE_CREATOR', 'INSTRUCTIONS']);
    });

    test('a Code agent opens locked on Code; without its step it falls back to Conversation', async () => {
        const coder = { ...baseAgent, ...withCodingStep(emittedFrom(baseAgent)), category: 'CODE' } as Agent;
        await renderLoadedEditor(coder);
        expect(mockEditorProps.category).toBe('CODE');
        expect(mockEditorProps.categoryOptions).toEqual([{ value: 'CODE', label: 'Code' }]);
        expect(mockEditorProps.breadcrumbs.map((c: any) => c.label)).toEqual(['Agents', 'Code']);
        act(() => mockEditorProps.breadcrumbs[1].onClick());
        await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/agents?category=CODE'));

        act(() => mockEditorProps.onDraftChange(emittedFrom(baseAgent)));
        expect(mockEditorProps.category).toBe('CONVERSATION');
        expect(mockEditorProps.otherChanges).toBe(true);
    });

    test('a saved draft with a Coding agent step opens on Code before the editor reports it', async () => {
        (versioningService.getDraft as jest.Mock).mockResolvedValue({
            publishedVersion: 1,
            draft: { baseVersion: 1, rev: 2, updatedAt: 'now' },
            snapshot: { ...withCodingStep(emittedFrom(baseAgent)), category: 'CODE' },
        });
        await renderLoadedEditor();
        await waitFor(() => expect(mockEditorProps.draft).not.toBeNull());
        expect(mockEditorProps.category).toBe('CODE');

        // The draft's CODE isn't a pick: without the step it's Conversation again.
        act(() => mockEditorProps.onDraftChange(emittedFrom(baseAgent)));
        expect(mockEditorProps.category).toBe('CONVERSATION');
    });

    test('Commit sends Code only while the agent has a Coding agent step', async () => {
        (versioningService.saveDraft as jest.Mock).mockResolvedValue({
            publishedVersion: 1, draft: { baseVersion: 1, rev: 1, updatedAt: 'now' },
        });
        (versioningService.commitDraft as jest.Mock).mockResolvedValue({ version: 2 });
        await renderLoadedEditor({ ...baseAgent, category: 'MEMORY' } as Agent);
        const coding = withCodingStep(emittedFrom(baseAgent));
        (agentsService.getAgent as jest.Mock).mockResolvedValue({ ...baseAgent, ...coding, category: 'CODE', version: 2 });
        act(() => mockEditorProps.onDirtyChange(true));
        act(() => mockEditorProps.onDraftChange(coding));

        await act(async () => mockEditorProps.onCommit(coding, ''));

        expect(versioningService.saveDraft).toHaveBeenLastCalledWith(
            mockToken, 'agents', 'graph-001',
            expect.objectContaining({ snapshot: expect.objectContaining({ category: 'CODE' }) }),
        );
        await waitFor(() => expect(mockEditorProps.breadcrumbs[1].label).toBe('Code'));
    });

    test('a new agent: the first Coding agent step switches to Code and it saves as CODE; without one, the pick', async () => {
        (agentsService.createGraphAgent as jest.Mock)
            .mockRejectedValueOnce(new Error('try again'))
            .mockResolvedValueOnce({ ...baseAgent, graphId: 'graph-code-1' });
        renderAt('/agents/new');
        await screen.findByTestId('agent-editor');
        const plain = { ...emittedFrom(baseAgent), graphId: undefined };
        act(() => mockEditorProps.onDraftChange(plain));
        act(() => mockEditorProps.onCategoryChange('MEMORY'));
        expect(mockEditorProps.category).toBe('MEMORY');

        await act(async () => mockEditorProps.onSave(plain));
        expect(agentsService.createGraphAgent).toHaveBeenLastCalledWith(mockToken, expect.objectContaining({ category: 'MEMORY' }));

        const coding = withCodingStep(plain);
        act(() => mockEditorProps.onDraftChange(coding));
        expect(mockEditorProps.category).toBe('CODE');
        expect(mockEditorProps.categoryOptions).toEqual([{ value: 'CODE', label: 'Code' }]);
        expect(mockEditorProps.breadcrumbs[1].label).toBe('Code');

        await act(async () => mockEditorProps.onSave(coding));
        expect(agentsService.createGraphAgent).toHaveBeenLastCalledWith(mockToken, expect.objectContaining({ category: 'CODE' }));
    });

    test('a new agent: removing the last Coding agent step restores the category picked before it', async () => {
        renderAt('/agents/new');
        await screen.findByTestId('agent-editor');
        const plain = { ...emittedFrom(baseAgent), graphId: undefined };
        act(() => mockEditorProps.onCategoryChange('INSTRUCTIONS'));
        act(() => mockEditorProps.onDraftChange(withCodingStep(withCodingStep(plain, 'code-1'), 'code-2')));
        expect(mockEditorProps.category).toBe('CODE');

        act(() => mockEditorProps.onDraftChange(withCodingStep(plain, 'code-2')));
        expect(mockEditorProps.category).toBe('CODE');

        act(() => mockEditorProps.onDraftChange(plain));
        expect(mockEditorProps.category).toBe('INSTRUCTIONS');
        expect(mockEditorProps.breadcrumbs[1].label).toBe('Instructions');
    });

    test('opens /instructions in a new tab on onRequestCreateInstruction', async () => {
        const openSpy = jest.spyOn(window, 'open').mockImplementation(() => null);
        await renderLoadedEditor();

        act(() => mockEditorProps.onRequestCreateInstruction());
        expect(openSpy).toHaveBeenCalledWith('/instructions', '_blank');
        openSpy.mockRestore();
    });

    test('links each instruction to its edit page; Refresh reloads the instructions', async () => {
        await renderLoadedEditor();
        expect(mockEditorProps.instructionEditHref('inst-1')).toBe('/instructions/inst-1');

        (instructionService.getCustomerInstructions as jest.Mock).mockResolvedValueOnce({
            instructions: [...mockInstructions, { id: 'inst-1', name: 'Analyzer Prompt', version: 4, instruction: 'Edited analyzer text' }],
        });
        await act(async () => mockEditorProps.onRefreshInstructions());

        const analyzer = mockEditorProps.instructions.find((i: any) => i.instructionId === 'inst-1');
        expect(analyzer.latestVersion).toBe(4);
        expect(analyzer.text).toBe('Edited analyzer text');
    });

    test('a failed Refresh rejects and keeps the instructions shown', async () => {
        await renderLoadedEditor();
        const shown = mockEditorProps.instructions;
        (instructionService.getCustomerInstructions as jest.Mock).mockRejectedValueOnce(new Error('Get Instructions failed: 503'));

        await expect(mockEditorProps.onRefreshInstructions()).rejects.toThrow('Get Instructions failed: 503');
        expect(mockEditorProps.instructions).toBe(shown);
    });

    // ── Drafts and Commit (existing agent) ───────────────────────────────────

    test('an own agent opens with Commit and its version; a System agent only reads', async () => {
        await renderLoadedEditor({ ...baseAgent, version: 4 });
        expect(mockEditorProps.version).toBe(4);
        expect(mockEditorProps.onCommit).toEqual(expect.any(Function));
        expect(mockEditorProps.draft).toBeNull();
        expect(versioningService.getDraft).toHaveBeenCalledWith(mockToken, 'agents', 'graph-001');
    });

    test('an edit saves a draft a moment later, with its steps and category', async () => {
        (versioningService.saveDraft as jest.Mock).mockResolvedValue({
            publishedVersion: 1, draft: { baseVersion: 1, rev: 1, updatedAt: 'now' },
        });
        await renderLoadedEditor({ ...baseAgent, inputName: 'User question' });
        expect(mockEditorProps.graph.inputName).toBe('User question');
        const emitted = { ...emittedFrom(baseAgent), inputName: 'Request' };
        emitted.nodes = [{ ...emitted.nodes[0], config: '{"input_template":"{query} extra"}' }, emitted.nodes[1]];

        act(() => mockEditorProps.onDirtyChange(true));
        act(() => mockEditorProps.onDraftChange(emitted));
        expect(versioningService.saveDraft).not.toHaveBeenCalled();

        await waitFor(() => expect(versioningService.saveDraft).toHaveBeenCalledTimes(1), { timeout: 3000 });
        expect(versioningService.saveDraft).toHaveBeenCalledWith(mockToken, 'agents', 'graph-001', {
            baseVersion: 1,
            rev: null,
            snapshot: {
                name: 'Default Graph',
                category: 'CONVERSATION',
                maxIterations: 10,
                inputName: 'Request',
                entryPoint: 'node-001',
                edges: baseAgent.edges,
                layout: baseAgent.layout,
                nodes: emitted.nodes,
            },
        });
        await waitFor(() => expect(mockEditorProps.draftStatus).toBe('saved'));
    });

    test('a save refused for the revision goes on from the draft its own lost save left, in the form the server keeps it (UA-851)', async () => {
        const refusal = Object.assign(new Error('Your draft was saved somewhere else since you opened it. Reload to see it.'), { code: 'VERSION_DRAFT_CHANGED', status: 409 });
        (versioningService.saveDraft as jest.Mock).mockClear();
        (versioningService.saveDraft as jest.Mock)
            .mockRejectedValueOnce(refusal)
            .mockResolvedValueOnce({ publishedVersion: 1, draft: { baseVersion: 1, rev: 5, updatedAt: 'now' } });
        await renderLoadedEditor();
        const renamed = { ...emittedFrom(baseAgent), name: 'Renamed' };
        (versioningService.getDraft as jest.Mock).mockResolvedValue({
            publishedVersion: 1, draft: { baseVersion: 1, rev: 4, updatedAt: 'now' },
            snapshot: {
                nodes: renamed.nodes.map(n => ({ config: n.config, name: n.name, nodeType: n.nodeType, nodeId: n.nodeId })),
                edges: renamed.edges, entryPoint: renamed.entryPoint, layout: baseAgent.layout ?? null, maxIterations: renamed.maxIterations,
                category: 'CONVERSATION', name: 'Renamed',
            },
        });
        act(() => mockEditorProps.onDirtyChange(true));
        act(() => mockEditorProps.onDraftChange(renamed));
        await waitFor(() => expect(mockEditorProps.draftStatus).toBe('saved'), { timeout: 3000 });
        expect(mockEditorProps.errorMessage).toBeNull();

        act(() => mockEditorProps.onDraftChange({ ...renamed, name: 'Renamed twice' }));
        await waitFor(() => expect(versioningService.saveDraft).toHaveBeenCalledTimes(2), { timeout: 3000 });
        expect((versioningService.saveDraft as jest.Mock).mock.calls[1][3]).toMatchObject({ rev: 4, snapshot: { name: 'Renamed twice' } });
    });

    test('two agents are the same when every part of them is', () => {
        const agent: AgentSnapshot = { name: 'A', category: 'MEMORY', maxIterations: 3, inputName: 'Ask', entryPoint: 'n', edges: '[]', layout: '{}', nodes: [{ nodeId: 'n', nodeType: 'llm', name: 'Step', config: '{}' }] };
        expect(sameAgent(agent, { ...agent, nodes: [{ ...agent.nodes[0] }] })).toBe(true);
        expect(sameAgent({ ...agent, inputName: undefined, layout: undefined }, { ...agent, inputName: null, layout: null })).toBe(true);
        const others: Partial<AgentSnapshot>[] = [
            { name: 'B' }, { category: 'CODE' }, { maxIterations: 4 }, { inputName: null }, { entryPoint: 'm' }, { edges: '[1]' }, { layout: null }, { nodes: [] },
            ...(['nodeId', 'nodeType', 'name', 'config'] as const).map(key => ({ nodes: [{ ...agent.nodes[0], [key]: 'other' }] })),
        ];
        others.forEach(other => expect(sameAgent(agent, { ...agent, ...other })).toBe(false));
    });

    test('an edit back to the published agent drops the draft', async () => {
        (versioningService.getDraft as jest.Mock).mockResolvedValue({
            publishedVersion: 1,
            draft: { baseVersion: 1, rev: 5, updatedAt: 'now' },
            snapshot: { ...emittedFrom(baseAgent), name: 'Draft', category: 'CONVERSATION' },
        });
        (versioningService.discardDraft as jest.Mock).mockResolvedValue({ publishedVersion: 1, draft: null });
        await renderLoadedEditor();
        await waitFor(() => expect(mockEditorProps.draft?.name).toBe('Draft'));

        act(() => mockEditorProps.onDirtyChange(false));
        act(() => mockEditorProps.onDraftChange(emittedFrom(baseAgent)));

        await waitFor(() => expect(versioningService.discardDraft).toHaveBeenCalledWith(mockToken, 'agents', 'graph-001', 5), { timeout: 3000 });
        expect(versioningService.saveDraft).not.toHaveBeenCalled();
    });

    test('a saved draft opens in the editor with its category, counted against the published agent', async () => {
        (versioningService.getDraft as jest.Mock).mockResolvedValue({
            publishedVersion: 3,
            draft: { baseVersion: 3, rev: 4, updatedAt: 'now' },
            snapshot: { ...emittedFrom(baseAgent), name: 'From my draft', category: 'MEMORY', inputName: null, layout: null },
        });
        await renderLoadedEditor({ ...baseAgent, version: 3 });

        await waitFor(() => expect(mockEditorProps.draft?.name).toBe('From my draft'));
        expect(mockEditorProps.graph.name).toBe('Default Graph');
        expect(mockEditorProps.category).toBe('MEMORY');
        expect(mockEditorProps.otherChanges).toBe(true);
    });

    test('a draft from before the latest commit says so on opening, and which version it started from', async () => {
        (versioningService.getDraft as jest.Mock).mockResolvedValue({
            publishedVersion: 3,
            draft: { baseVersion: 2, rev: 4, updatedAt: 'now' },
            snapshot: { ...emittedFrom(baseAgent), name: 'Old draft', category: 'CONVERSATION' },
        });
        await renderLoadedEditor({ ...baseAgent, version: 3 });

        await waitFor(() => expect(mockEditorProps.draftFrom).toBe(2));
        expect(mockEditorProps.version).toBe(3);
        expect(mockEditorProps.errorMessage).toBe('v3 was committed after your draft started from v2. Restore v3 or discard your draft to continue.');
    });

    test('Commit saves what is waiting, commits it with the message and opens the new version', async () => {
        await renderLoadedEditor();

        await commitRename();

        expect(versioningService.saveDraft).toHaveBeenCalledTimes(1);
        expect(versioningService.commitDraft).toHaveBeenCalledWith(mockToken, 'agents', 'graph-001', { rev: 1, message: 'Rename' });
        await waitFor(() => expect(mockEditorProps.graph.name).toBe('Renamed'));
        expect(mockEditorProps.version).toBe(2);
        expect(mockEditorProps.draft).toBeNull();
        expect(mockEditorProps.committing).toBe(false);
        expect(agentsService.applyAgentToCaches).toHaveBeenCalledWith(expect.objectContaining({ name: 'Renamed', version: 2 }));
        expect(agentsService.updateAgent).not.toHaveBeenCalled();
    });

    test('History saves the draft, then opens the agent\'s history', async () => {
        await renderLoadedEditor();

        act(() => mockEditorProps.onShowHistory());

        await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/agents/graph-001/history'));
    });

    test('the Fork button forks the system agent and navigates (replace) to the fork', async () => {
        (agentsService.forkAgent as jest.Mock).mockResolvedValue({
            ...baseAgent,
            graphId: 'graph-fork-001',
            name: 'Default Graph-1-forked',
            isSystem: false,
        });
        await renderLoadedEditor({ ...baseAgent, isSystem: true });

        const userEvent = (await import('@testing-library/user-event')).default;
        await userEvent.click(screen.getByTestId('graph-editor-fork'));

        await waitFor(() =>
            expect(mockNavigate).toHaveBeenCalledWith('/agents/graph-fork-001', { replace: true })
        );
        expect(agentsService.forkAgent).toHaveBeenCalledWith(mockToken, 'graph-001');
        expect(agentsService.updateAgent).not.toHaveBeenCalled();
    });

    test('a refused commit shows the server\'s message and keeps the draft', async () => {
        (versioningService.saveDraft as jest.Mock).mockResolvedValue({
            publishedVersion: 1, draft: { baseVersion: 1, rev: 1, updatedAt: 'now' },
        });
        (versioningService.commitDraft as jest.Mock).mockRejectedValue(
            new Error('v2 was committed after your draft started from v1. Restore v2 or discard your draft to continue.')
        );
        await renderLoadedEditor();
        const emitted = { ...emittedFrom(baseAgent), name: 'Broken' };
        act(() => mockEditorProps.onDirtyChange(true));

        await act(async () => mockEditorProps.onCommit(emitted, ''));

        expect(versioningService.commitDraft).toHaveBeenCalledWith(mockToken, 'agents', 'graph-001', { rev: 1 });
        expect(mockEditorProps.errorMessage).toBe('v2 was committed after your draft started from v1. Restore v2 or discard your draft to continue.');
        expect(mockEditorProps.committing).toBe(false);
        expect(mockNavigate).not.toHaveBeenCalled();
    });

    // ── Create flow (/agents/new) ─────────────────────────────────────────────

    test('renders the editor with a null graph on /agents/new without fetching', async () => {
        renderAt('/agents/new');
        await waitFor(() => expect(screen.getByTestId('agent-editor')).toBeInTheDocument());
        expect(mockEditorProps.graph).toBeNull();
        expect(agentsService.getAgent).not.toHaveBeenCalled();
    });

    test('create flow posts CreateGraphAgentRequest with tempIds and navigates to the new graph', async () => {
        (agentsService.createGraphAgent as jest.Mock).mockResolvedValue({
            ...baseAgent,
            graphId: 'graph-created-1',
            name: 'Fresh Agent',
        });
        renderAt('/agents/new');
        await waitFor(() => expect(screen.getByTestId('agent-editor')).toBeInTheDocument());

        const edges = '{"edges":[{"from":"new-1","to":"new-2"},{"from":"new-2","to":"__end__"}],"conditional_edges":[]}';
        const layout = '{"positions":{"new-1":{"x":0,"y":0},"new-2":{"x":0,"y":160}}}';
        await act(async () =>
            mockEditorProps.onSave({
                name: 'Fresh Agent',
                entryPoint: 'new-1',
                maxIterations: 10,
                edges,
                layout,
                nodes: [
                    { nodeId: 'new-1', nodeType: 'RETRIEVAL', name: 'Retrieval', config: '{}' },
                    { nodeId: 'new-2', nodeType: 'RESPONSE_GENERATOR', name: 'Responder', config: '{"is_streaming":true}' },
                ],
            })
        );

        await waitFor(() => expect(agentsService.createGraphAgent).toHaveBeenCalledTimes(1));
        expect(agentsService.createGraphAgent).toHaveBeenCalledWith(mockToken, {
            name: 'Fresh Agent',
            maxIterations: 10,
            entryPoint: 'new-1',
            edges,
            layout,
            category: 'CONVERSATION',
            nodes: [
                { tempId: 'new-1', nodeType: 'RETRIEVAL', name: 'Retrieval', config: '{}' },
                { tempId: 'new-2', nodeType: 'RESPONSE_GENERATOR', name: 'Responder', config: '{"is_streaming":true}' },
            ],
        });
        expect(mockNavigate).toHaveBeenCalledWith('/agents/graph-created-1', { replace: true });
    });

    test('passes the server error message to the editor when createGraphAgent fails', async () => {
        (agentsService.createGraphAgent as jest.Mock).mockRejectedValue(new Error('edges JSON invalid'));
        renderAt('/agents/new');
        await waitFor(() => expect(screen.getByTestId('agent-editor')).toBeInTheDocument());

        await act(async () =>
            mockEditorProps.onSave({
                name: 'Bad Agent',
                entryPoint: 'new-1',
                maxIterations: 10,
                edges: 'not json',
                nodes: [{ nodeId: 'new-1', nodeType: 'RETRIEVAL', name: 'Retrieval', config: '{}' }],
            })
        );

        await waitFor(() => expect(mockEditorProps.errorMessage).toBe('edges JSON invalid'));
        expect(mockNavigate).not.toHaveBeenCalled();
    });

    // ── Small screens ─────────────────────────────────────────────────────────

    test('small screen /agents/:graphId shows the desktop notice with the agent link', () => {
        setViewport(false);
        renderAt('/agents/graph-001');

        expect(screen.getByText('Desktop screen needed')).toBeInTheDocument();
        expect(screen.getByText(/This agent can only be viewed or edited on a desktop screen/)).toBeInTheDocument();
        expect(screen.getByTestId('agent-desktop-url')).toHaveTextContent(`${window.location.origin}/agents/graph-001`);
        expect(screen.getByRole('link', { name: 'Back to Agents' })).toHaveAttribute('href', '/agents');
        expect(screen.getByTestId('mobile-header')).toHaveAttribute('data-swipe-back', '/agents');
        expect(screen.queryByTestId('agent-editor')).not.toBeInTheDocument();
        expect(agentsService.getAgent).not.toHaveBeenCalled();
    });

    test('small screen /agents/new shows the desktop notice with the create link', () => {
        setViewport(false);
        renderAt('/agents/new');

        expect(screen.getByText(/Agents can only be created on a desktop screen/)).toBeInTheDocument();
        expect(screen.getByTestId('agent-desktop-url')).toHaveTextContent(`${window.location.origin}/agents/new`);
        expect(screen.queryByTestId('agent-editor')).not.toBeInTheDocument();
    });

    test('Copy puts the link on the clipboard and confirms it', async () => {
        const writeText = jest.fn().mockResolvedValue(undefined);
        Object.assign(navigator, { clipboard: { writeText } });
        setViewport(false);
        renderAt('/agents/graph-001');

        await act(async () => {
            screen.getByRole('button', { name: 'Copy' }).click();
        });

        expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/agents/graph-001`);
        expect(screen.getByRole('button', { name: '✓ Copied' })).toBeInTheDocument();
    });

    test('a failed copy leaves the button as it was', async () => {
        const writeText = jest.fn().mockRejectedValue(new Error('denied'));
        Object.assign(navigator, { clipboard: { writeText } });
        const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
        setViewport(false);
        renderAt('/agents/graph-001');

        await act(async () => {
            screen.getByRole('button', { name: 'Copy' }).click();
        });

        expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument();
        consoleError.mockRestore();
    });

    // ── Try it ────────────────────────────────────────────────────────────────

    /**
     * Types the prompt into Try it and presses Run. Resolves once the run has
     * started, with a promise that settles when its stream ends.
     */
    async function tryIt(prompt: string): Promise<{ finished: Promise<void> }> {
        await act(async () => {
            mockTryItProps.onPromptChange(prompt);
        });
        let finished: Promise<void> = Promise.resolve();
        await act(async () => {
            finished = mockTryItProps.onRun();
        });
        return { finished };
    }

    const settle = (finished: Promise<void>) => act(async () => {
        await finished;
    });

    const turnStart = { v: 2, at: 0, type: 'turn.start' };
    const turnEnd = { v: 2, at: 9600, type: 'turn.end', outcome: 'completed', duration_ms: 9600 };

    const kept = (n: number, over: Partial<testRunsService.SavedTestRun> = {}): testRunsService.SavedTestRun => ({
        id: `2026-12-0${n}T09:00:00Z#test_CU1_${n}`, graphId: 'graph-001', question: `Question ${n}?`, version: 1, draft: false,
        vendor: 'OPENAI', model: 'gpt-5.4-nano', startedAt: `2026-12-0${n}T09:00:00Z`, durationMs: 4900, status: 'done',
        inputTokens: 300, outputTokens: 174, costUsd: 0.0002, ...over,
    });

    test('kept runs load with the agent, newest first, numbered from the oldest, with what ran them', async () => {
        (testRunsService.listTestRuns as jest.Mock).mockResolvedValue([kept(2, { draft: true, version: 1 }), kept(1, { version: 0 })]);
        await renderLoadedEditor();

        await waitFor(() => expect(mockTryItProps.runs).toHaveLength(2));
        expect(testRunsService.listTestRuns).toHaveBeenCalledWith(mockToken, 'graph-001');
        const [newer, older] = mockTryItProps.runs;
        expect(newer).toMatchObject({ number: 2, question: 'Question 2?', detail: 'Draft from v1 · gpt-5.4-nano · $0.0002', editedSince: false });
        expect(older).toMatchObject({ number: 1, detail: 'v0 · gpt-5.4-nano · $0.0002', editedSince: true });
    });

    test('a kept run shows on the steps once its log loads', async () => {
        (testRunsService.listTestRuns as jest.Mock).mockResolvedValue([kept(1)]);
        (testRunsService.getTestRun as jest.Mock).mockResolvedValue({
            run: kept(1), response: 'About 330 m.', activity: [turnStart, turnEnd], error: null, stopReason: null,
        });
        await renderLoadedEditor();
        await waitFor(() => expect(mockTryItProps.runs).toHaveLength(1));

        act(() => mockTryItProps.onShowRun(kept(1).id));

        await waitFor(() => expect(mockEditorProps.run?.events).toEqual([turnStart, turnEnd]));
        expect(testRunsService.getTestRun).toHaveBeenCalledWith(mockToken, 'graph-001', kept(1).id);
        expect(mockEditorProps.runName).toBe('Run 1');
        render(mockEditorProps.run.answer);
        expect(screen.getByTestId('answer')).toHaveTextContent('About 330 m.');
    });

    test('a finished run becomes the kept one, still shown', async () => {
        (testRunsService.listTestRuns as jest.Mock)
            .mockResolvedValueOnce([kept(1)])
            .mockResolvedValueOnce([kept(2, { id: '2026-12-02T09:00:00Z#test_CU1_new' }), kept(1)]);
        (generateTextStream as jest.Mock).mockImplementation(
            async (_token, _request, onDelta, _onMetadata, onActivity, _signal, _onSources, _u, _onAwait, _onReset, _onStop, handlers) => {
                handlers.onRun('test_CU1_new');
                onActivity(turnStart);
                onDelta('About 330 m.');
                onActivity(turnEnd);
            }
        );
        await renderLoadedEditor();
        await waitFor(() => expect(mockTryItProps.runs).toHaveLength(1));

        await settle((await tryIt('How tall is the Eiffel Tower?')).finished);

        const fresh = mockTryItProps.runs.find((r: any) => r.number === 2);
        expect(fresh).toMatchObject({ id: '2026-12-02T09:00:00Z#test_CU1_new', answer: 'About 330 m.', detail: 'v1 · gpt-5.4-nano · $0.0002' });
        expect(mockTryItProps.shownRunId).toBe('2026-12-02T09:00:00Z#test_CU1_new');
        expect(mockEditorProps.run.events).toEqual([turnStart, turnEnd]);
    });

    test('a kept run deletes, and so do all of them', async () => {
        (testRunsService.listTestRuns as jest.Mock).mockResolvedValue([kept(2), kept(1)]);
        (testRunsService.deleteTestRun as jest.Mock).mockResolvedValue(undefined);
        (testRunsService.deleteAllTestRuns as jest.Mock).mockResolvedValue(1);
        await renderLoadedEditor();
        await waitFor(() => expect(mockTryItProps.runs).toHaveLength(2));

        await act(async () => mockTryItProps.onDeleteRun(kept(2).id));
        expect(testRunsService.deleteTestRun).toHaveBeenCalledWith(mockToken, 'graph-001', kept(2).id);
        expect(mockTryItProps.runs.map((r: any) => r.number)).toEqual([1]);

        await act(async () => mockTryItProps.onDeleteAll());
        expect(testRunsService.deleteAllTestRuns).toHaveBeenCalledWith(mockToken, 'graph-001');
        expect(mockTryItProps.runs).toEqual([]);
    });

    test('Compare shows two kept runs side by side in place of the steps', async () => {
        (testRunsService.listTestRuns as jest.Mock).mockResolvedValue([kept(2, { model: 'grok-4.3' }), kept(1)]);
        (testRunsService.getTestRun as jest.Mock).mockImplementation(async (_t, _g, id: string) => ({
            run: id === kept(2).id ? kept(2) : kept(1), response: `Answer of ${id}`, activity: [turnStart, turnEnd],
        }));
        await renderLoadedEditor();
        await waitFor(() => expect(mockTryItProps.runs).toHaveLength(2));

        act(() => mockTryItProps.onShowRun(kept(2).id));
        act(() => mockTryItProps.onCompare([kept(2).id, kept(1).id]));
        expect(mockTryItProps.shownRunId).toBeNull();

        await waitFor(() => expect(testRunsService.getTestRun).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(mockEditorProps.compare?.runs[0].run.answer).toBeTruthy());
        const [a, b] = mockEditorProps.compare.runs;
        expect([a.name, b.name]).toEqual(['Run 2', 'Run 1']);
        expect(a).toMatchObject({ statusText: 'Answered', question: 'Question 2?', facts: ['v1 of the agent', 'grok-4.3', '4.9s', '474 tokens', '$0.0002'] });

        act(() => mockEditorProps.compare.onClose());
        expect(mockEditorProps.compare).toBeNull();
    });

    test('Try it runs the saved agent as a test run, with no conversation', async () => {
        (generateTextStream as jest.Mock).mockImplementation(
            async (_token, _request, onDelta, _onMetadata, onActivity) => {
                onActivity(turnStart);
                onDelta('About 330 m.');
                onActivity(turnEnd);
            }
        );
        await renderLoadedEditor();
        await settle((await tryIt('How tall is the Eiffel Tower?')).finished);

        expect(generateTextStream).toHaveBeenCalledWith(
            mockToken,
            expect.objectContaining({
                agentId: 'graph-001',
                testRun: true,
                conversationId: '',
                aiConfig: { aiVendor: 'OPENAI', model: 'gpt-5.4-nano' },
                prompt: expect.objectContaining({ prompt: 'How tall is the Eiffel Tower?' }),
                generationId: expect.any(String),
            }),
            expect.any(Function),
            undefined,
            expect.any(Function),
            expect.any(AbortSignal),
            expect.any(Function),
            undefined,
            expect.any(Function),
            expect.any(Function),
            expect.any(Function),
            expect.objectContaining({ onRun: expect.any(Function) }),
        );
        const [run] = mockTryItProps.runs;
        expect(run).toMatchObject({ number: 1, status: 'done', durationMs: 9600, answer: 'About 330 m.' });
        expect(mockTryItProps.shownRunId).toBe(run.id);
        expect(mockEditorProps.run.events).toEqual([turnStart, turnEnd]);
        expect(mockEditorProps.run.isLive).toBe(false);
        expect(mockEditorProps.runName).toBe('Run 1');
        render(mockEditorProps.run.answer);
        expect(screen.getByTestId('answer')).toHaveTextContent('About 330 m.');

        act(() => mockEditorProps.onHideRun());
        expect(mockEditorProps.run).toBeNull();
        expect(mockTryItProps.shownRunId).toBeNull();
    });

    test('Stop cancels the run and its chip says stopped', async () => {
        (generateTextStream as jest.Mock).mockImplementation(
            (_token, _request, _onDelta, _onMetadata, onActivity, signal: AbortSignal) =>
                new Promise((_resolve, reject) => {
                    onActivity(turnStart);
                    signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
                })
        );
        (cancelGeneration as jest.Mock).mockResolvedValue(true);
        await renderLoadedEditor();
        const { finished } = await tryIt('A long question');
        expect(mockTryItProps.runs[0].status).toBe('running');
        expect(mockEditorProps.run.isLive).toBe(true);

        await act(() => mockTryItProps.onStop());
        await settle(finished);

        const generationId = (generateTextStream as jest.Mock).mock.calls[0][1].generationId;
        expect(cancelGeneration).toHaveBeenCalledWith(mockToken, generationId);
        expect(mockTryItProps.runs[0]).toMatchObject({ status: 'stopped', stopReason: 'cancelled' });
    });

    test('leaving the editor cancels a running test run, not just its stream', async () => {
        (generateTextStream as jest.Mock).mockImplementation(
            (_token, _request, _onDelta, _onMetadata, onActivity, signal: AbortSignal) =>
                new Promise((_resolve, reject) => {
                    onActivity(turnStart);
                    signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
                })
        );
        (cancelGeneration as jest.Mock).mockResolvedValue(true);
        (agentsService.getAgent as jest.Mock).mockResolvedValue(baseAgent);
        const { unmount } = renderAt(`/agents/${baseAgent.graphId}`);
        await waitFor(() => expect(screen.getByTestId('agent-editor')).toBeInTheDocument());
        await tryIt('A long question');
        const generationId = (generateTextStream as jest.Mock).mock.calls[0][1].generationId;

        await act(async () => unmount());

        expect(cancelGeneration).toHaveBeenCalledWith(mockToken, generationId);
    });

    test('a reply that goes through clears the earlier failure', async () => {
        (generateTextStream as jest.Mock).mockImplementation(
            (_token, _request, _onDelta, _onMetadata, _onActivity, _signal, _onWebSources, _onAttachments, onAwaitingInput, _onReset, _onStop, resume) =>
                new Promise<void>(() => {
                    resume.onRun('test_CU1_abc');
                    onAwaitingInput({ type: 'human_input', prompt: 'Which city?', run_id: 'test_CU1_abc' });
                })
        );
        (resumeRun as jest.Mock).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        await renderLoadedEditor();
        await tryIt('Weather?');

        const send = async (text: string) => {
            fireEvent.change(screen.getByTestId('run-request-text'), { target: { value: text } });
            await act(async () => {
                fireEvent.click(screen.getByTestId('run-request-send'));
            });
        };
        await send('Paris');
        await waitFor(() => expect(mockTryItProps.runs[0].error).toBeTruthy());
        await send('Paris, France');
        await waitFor(() => expect(resumeRun).toHaveBeenCalledTimes(2));
        expect(mockTryItProps.runs[0].error).toBeUndefined();
    });

    test('a failed reply is cleared when the run ends without a retry', async () => {
        let finish: () => void = () => {};
        (generateTextStream as jest.Mock).mockImplementation(
            (_token, _request, _onDelta, _onMetadata, _onActivity, _signal, _onWebSources, _onAttachments, onAwaitingInput, _onReset, _onStop, resume) =>
                new Promise<void>(resolve => {
                    resume.onRun('test_CU1_abc');
                    onAwaitingInput({ type: 'human_input', prompt: 'Which city?', run_id: 'test_CU1_abc' });
                    finish = resolve;
                })
        );
        (resumeRun as jest.Mock).mockResolvedValueOnce(false);
        await renderLoadedEditor();
        const { finished } = await tryIt('Weather?');
        fireEvent.change(screen.getByTestId('run-request-text'), { target: { value: 'Paris' } });
        await act(async () => {
            fireEvent.click(screen.getByTestId('run-request-send'));
        });
        await waitFor(() => expect(mockTryItProps.runs[0].error).toBeTruthy());

        finish();
        await settle(finished);
        expect(mockTryItProps.runs[0].error).toBeUndefined();
    });

    test('a run that waits for a reply asks in the question box\'s place, and the reply resumes it', async () => {
        let finish: () => void = () => {};
        (generateTextStream as jest.Mock).mockImplementation(
            (_token, _request, _onDelta, _onMetadata, _onActivity, _signal, _onWebSources, _onAttachments, onAwaitingInput, _onReset, _onStop, resume) =>
                new Promise<void>(resolve => {
                    resume.onRun('test_CU1_abc');
                    onAwaitingInput({ type: 'human_input', prompt: 'Which city do you mean?', run_id: 'test_CU1_abc' });
                    finish = resolve;
                })
        );
        (resumeRun as jest.Mock).mockResolvedValue(true);
        await renderLoadedEditor();
        const { finished } = await tryIt('Weather tomorrow?');

        expect(screen.getByText('Which city do you mean?')).toBeInTheDocument();
        fireEvent.change(screen.getByTestId('run-request-text'), { target: { value: 'Paris' } });
        fireEvent.click(screen.getByTestId('run-request-send'));

        await waitFor(() => expect(resumeRun).toHaveBeenCalledWith(mockToken, 'test_CU1_abc', '', { reply: 'Paris' }));
        await waitFor(() => expect(screen.queryByText('Which city do you mean?')).not.toBeInTheDocument());
        finish();
        await settle(finished);
        expect(mockTryItProps.runs[0].status).toBe('done');
    });

    test('an Approval step in Try it asks Approve, Ask for changes or Reject, and the decision names its round', async () => {
        (generateTextStream as jest.Mock).mockImplementation(
            (_token, _request, _onDelta, _onMetadata, _onActivity, _signal, _onWebSources, _onAttachments, onAwaitingInput, _onReset, _onStop, resume) =>
                new Promise<void>(() => {
                    resume.onRun('test_CU1_abc');
                    onAwaitingInput({
                        type: 'approval', request_id: 'NODA:1', run_id: 'test_CU1_abc', question: 'Send this email?',
                        round: 1, max_rounds: 3, can_change: true, content: 'Hi Sam', shown_name: 'Draft',
                    });
                })
        );
        (resumeRun as jest.Mock).mockResolvedValue(true);
        await renderLoadedEditor();
        await tryIt('Draft an email');

        expect(screen.getByTestId('run-request')).toHaveTextContent('Send this email?Round 1 of 3');
        expect(screen.getByTestId('run-request-changes')).toBeInTheDocument();
        await act(async () => {
            fireEvent.click(screen.getByTestId('run-request-approve'));
        });
        await waitFor(() =>
            expect(resumeRun).toHaveBeenCalledWith(mockToken, 'test_CU1_abc', '', { request_id: 'NODA:1', decision: 'approve' })
        );
        await waitFor(() => expect(screen.queryByTestId('run-request')).not.toBeInTheDocument());
    });

    test('a failed run says why on its run', async () => {
        (generateTextStream as jest.Mock).mockRejectedValue(new Error('Step needs a key'));
        await renderLoadedEditor();
        await settle((await tryIt('Hi')).finished);
        expect(mockTryItProps.runs[0]).toMatchObject({ status: 'failed', error: 'Step needs a key' });
    });

    test('Try it skips a vendor switched off in the Models card, as the chat does', async () => {
        mockAIConfigs = [{ aiVendor: 'OPENAI', model: '' }, { aiVendor: 'XAI', model: 'grok-4.3' }];
        (generateTextStream as jest.Mock).mockResolvedValue(undefined);
        await renderLoadedEditor();
        expect(mockTryItProps.disabledReason).toBeNull();
        await settle((await tryIt('Hi')).finished);
        expect((generateTextStream as jest.Mock).mock.calls[0][1].aiConfig).toEqual({ aiVendor: 'XAI', model: 'grok-4.3' });
    });

    test('with every vendor switched off, Try it asks for a model', async () => {
        mockAIConfigs = [{ aiVendor: 'OPENAI', model: ' ' }];
        await renderLoadedEditor();
        expect(mockTryItProps.disabledReason).toBe('Pick a model in the chat to try the agent.');
    });

    test('a new agent can be tried once it is saved', async () => {
        renderAt('/agents/new');
        expect(await screen.findByTestId('agent-editor')).toBeInTheDocument();
        expect(mockTryItProps.disabledReason).toBe('Save the agent to try it.');
    });
});

// ── Under a host identity (the Mac app) ───────────────────────────────────────

describe('GraphAgentEditorPage under a host identity', () => {
    const ADA = { id: 'cust-1', name: 'Ada' };
    const authAs = (hostIdentity: unknown) => (useAuth as jest.Mock).mockReturnValue({
        getAccessTokenSilently: jest.fn().mockResolvedValue(mockToken),
        hostIdentity,
    });
    const codingOnly = { ...emittedFrom(baseAgent), entryPoint: 'code', edges: '{"edges":[{"from":"code","to":"__end__"}]}', nodes: [] as Agent['nodes'] };

    beforeEach(() => {
        jest.clearAllMocks();
        mockEditorProps = null;
        mockTryItProps = null;
        mockAIConfigs = mockDefaultAIConfigs;
        (testRunsService.listTestRuns as jest.Mock).mockResolvedValue([]);
        setViewport(true);
        authAs(undefined);
        (instructionService.getCustomerInstructions as jest.Mock).mockResolvedValue({ instructions: mockInstructions });
        (agentsService.getAgentValidation as jest.Mock).mockResolvedValue({ valid: true, issues: [], readableKeys: {} });
        (helpersService.listHelpers as jest.Mock).mockResolvedValue([]);
        (versioningService.getDraft as jest.Mock).mockResolvedValue({ publishedVersion: 1, draft: null });
    });
    afterEach(() => removeMacBridge());

    test('on the website and for a signed-in account the palette and the categories are the library\'s own', async () => {
        renderAt('/agents/new');
        expect(await screen.findByTestId('agent-editor')).toBeInTheDocument();
        expect(mockEditorProps.stepChoices).toBeUndefined();
        expect(mockEditorProps.category).toBe('CONVERSATION');
        expect(mockEditorProps.categoryOptions.map((o: any) => o.value)).toEqual(['CONVERSATION', 'MEMORY', 'TITLE_CREATOR', 'INSTRUCTIONS']);
        expect(mockEditorProps.banner).toBeUndefined();
    });

    test('signed in through the host, nothing is held back either', async () => {
        authAs({ mode: 'signedIn', user: ADA });
        renderAt('/agents/new');
        expect(await screen.findByTestId('agent-editor')).toBeInTheDocument();
        expect(mockEditorProps.stepChoices).toBeUndefined();
        expect(mockEditorProps.category).toBe('CONVERSATION');
    });

    test('as this Mac or a cached account, the palette offers every step kind and the categories are the website\'s (UA-618)', async () => {
        for (const identity of [LOCAL_IDENTITY, { mode: 'cached', user: ADA }]) {
            authAs(identity);
            const view = renderAt('/agents/new');
            expect(await screen.findByTestId('agent-editor')).toBeInTheDocument();
            expect(mockEditorProps.stepChoices).toBeUndefined();
            expect(mockEditorProps.category).toBe('CONVERSATION');
            expect(mockEditorProps.categoryOptions.map((o: any) => o.value)).toEqual(['CONVERSATION', 'MEMORY', 'TITLE_CREATOR', 'INSTRUCTIONS']);
            view.unmount();
        }
    });

    test('a saved Code agent opened as this Mac keeps Code locked too', async () => {
        authAs(LOCAL_IDENTITY);
        await renderLoadedEditor({ ...baseAgent, graphId: '6f1d2c3b-4a5e-4f60-8a9b-0c1d2e3f4a5b', category: 'CODE', ...withCodingStep(codingOnly, 'code') } as Agent);
        expect(mockEditorProps.category).toBe('CODE');
        expect(mockEditorProps.categoryOptions).toEqual([{ value: 'CODE', label: 'Code' }]);
        expect(mockEditorProps.readOnly).toBe(false);
    });

    test('a save the Mac refuses for the account shows the translated text in the editor', async () => {
        authAs(LOCAL_IDENTITY);
        (agentsService.createGraphAgent as jest.Mock).mockRejectedValue(new Error('Sign in to use agents with LLM steps.'));
        renderAt('/agents/new');
        expect(await screen.findByTestId('agent-editor')).toBeInTheDocument();
        await act(async () => mockEditorProps.onSave(emittedFrom(baseAgent)));
        expect(mockEditorProps.errorMessage).toBe('Sign in to use agents with LLM steps.');
        expect(mockEditorProps.saving).toBe(false);
    });

    test("without the Mac's folder picker a Coding agent step's workspace stays a text field", async () => {
        authAs(LOCAL_IDENTITY);
        renderAt('/agents/new');
        expect(await screen.findByTestId('agent-editor')).toBeInTheDocument();
        act(() => mockEditorProps.onDraftChange(withCodingStep(codingOnly, 'code')));
        expect(screen.queryByTestId('graph-editor-choose-folder')).not.toBeInTheDocument();
        expect(mockEditorProps.banner).toBeUndefined();
    });

    test('with the picker, Choose folder… shows for the Coding agent step without a workspace and the pick fills its name', async () => {
        const chooseFolder = jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ name: 'website', folder: '/Users/ada/website' });
        installAgentDataBridge({ chooseFolder });
        authAs(LOCAL_IDENTITY);
        renderAt('/agents/new');
        expect(await screen.findByTestId('agent-editor')).toBeInTheDocument();
        expect(screen.queryByTestId('graph-editor-choose-folder')).not.toBeInTheDocument();
        act(() => mockEditorProps.onDraftChange(withCodingStep(codingOnly, 'code')));
        expect(screen.getByTestId('graph-editor-folder-bar')).toHaveTextContent('Workspace folder');
        expect(screen.getByTestId('graph-editor-workspace')).toHaveTextContent('No folder chosen yet');

        await act(async () => { fireEvent.click(screen.getByTestId('graph-editor-choose-folder')); });
        expect(chooseFolder).toHaveBeenCalledTimes(1);
        expect(mockEditorProps.draft).toBeNull();

        await act(async () => { fireEvent.click(screen.getByTestId('graph-editor-choose-folder')); });
        expect(chooseFolder).toHaveBeenCalledTimes(2);
        await waitFor(() => expect(mockEditorProps.draft).not.toBeNull());
        const code = mockEditorProps.draft.nodes.find((n: any) => n.nodeId === 'code');
        expect(JSON.parse(code.config)).toEqual({ workspace: 'website' });
        expect(screen.getByTestId('graph-editor-workspace')).toHaveTextContent('website');
        expect(mockEditorProps.readOnly).toBe(false);
    });

    test("the Coding agent step's Model lists what each CLI on this Mac lists", async () => {
        const lists = { 'claude-code': { models: [{ id: 'claude-fable-5-2', name: 'Fable 5.2', family: 'Fable' }] } };
        const codingModels = jest.fn().mockResolvedValue(lists);
        installAgentDataBridge({ codingModels });
        authAs(LOCAL_IDENTITY);
        renderAt('/agents/new');
        expect(await screen.findByTestId('agent-editor')).toBeInTheDocument();
        await waitFor(() => expect(mockEditorProps.nodeTypes).toEqual([{ nodeType: 'CODING_AGENT', models: lists }]));
        expect(codingModels).toHaveBeenCalledTimes(1);
    });

    test('a reopened editor starts from the lists read last, while it reads them again', async () => {
        const lists = { codex: { models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', family: 'Sol' }] } };
        installAgentDataBridge({ codingModels: jest.fn().mockResolvedValue(lists) });
        authAs(LOCAL_IDENTITY);
        const view = renderAt('/agents/new');
        expect(await screen.findByTestId('agent-editor')).toBeInTheDocument();
        await waitFor(() => expect(mockEditorProps.nodeTypes).toEqual([{ nodeType: 'CODING_AGENT', models: lists }]));
        view.unmount();

        const reading = jest.fn(() => new Promise(() => undefined));
        installAgentDataBridge({ codingModels: reading });
        renderAt('/agents/new');
        expect(await screen.findByTestId('agent-editor')).toBeInTheDocument();
        expect(mockEditorProps.nodeTypes).toEqual([{ nodeType: 'CODING_AGENT', models: lists }]);
        expect(reading).toHaveBeenCalledTimes(1);
    });

    test('without the lists, in a browser or an older Mac app, the step keeps its built-in ones', async () => {
        installAgentDataBridge();
        authAs(LOCAL_IDENTITY);
        renderAt('/agents/new');
        expect(await screen.findByTestId('agent-editor')).toBeInTheDocument();
        expect(mockEditorProps.nodeTypes).toEqual([]);
    });

    test('a bundled default opens read-only with Fork, and no folder bar', async () => {
        const chooseFolder = jest.fn();
        installAgentDataBridge({ chooseFolder });
        authAs(LOCAL_IDENTITY);
        await renderLoadedEditor({ ...baseAgent, graphId: 'bundled:codex', name: 'Codex', isSystem: true, category: 'CODE', ...withCodingStep(codingOnly, 'code') } as Agent, '/agents/bundled:codex');
        expect(mockEditorProps.readOnly).toBe(true);
        expect(mockEditorProps.categoryOptions).toBeUndefined();
        expect(screen.getByTestId('graph-editor-fork')).toBeInTheDocument();
        expect(screen.queryByTestId('graph-editor-choose-folder')).not.toBeInTheDocument();
    });
});
