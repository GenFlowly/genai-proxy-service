import React from 'react'
import { renderHook } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { codingCliOf, localCodeAgentConfig, localCodeKeyStatus, useLocalCodeAgent } from '../../hooks/useLocalCodeAgent'
import { useCustomerAgents } from '../../hooks/queries/useCustomerAgents'
import { useAI } from '../../context/AIContext'
import { useAuth } from '../../context/AuthContext'
import { Agent } from '../../models/agents.models'
import { APIKeyStatus } from '../../models/storeCustomerVendorAPIKeys.models'
import { HostIdentity, LOCAL_IDENTITY } from '../../utils/macBridge'

jest.mock('../../hooks/queries/useCustomerAgents')
jest.mock('../../context/AIContext')
jest.mock('../../context/AuthContext')

const CACHED: HostIdentity = { mode: 'cached', user: { id: 'c-9', name: 'Ada' } }
const SIGNED_IN: HostIdentity = { mode: 'signedIn', user: { id: 'c-9', name: 'Ada' } }

const agent = (graphId: string, nodes: { nodeType: string; config: string }[], overrides: Partial<Agent> = {}): Agent => ({
    graphId,
    name: graphId,
    isDefault: false,
    entryPoint: 'n1',
    maxIterations: 5,
    edges: '[]',
    nodes: nodes.map((n, i) => ({ nodeId: `n${i + 1}`, name: n.nodeType, ...n })),
    ...overrides,
} as Agent)

const codex = agent('GRP_CODEX', [{ nodeType: 'CODING_AGENT', config: '{"agent":"codex"}' }])
const claude = agent('GRP_CLAUDE', [{ nodeType: 'CODING_AGENT', config: '{"agent":"claude-code","model":"claude-opus-4-5"}' }])
const chat = agent('GRP_CHAT', [{ nodeType: 'GENERATION', config: '{}' }], { isDefault: true })

const at = (path: string) => ({ children }: { children: React.ReactNode }) =>
    <MemoryRouter initialEntries={[path]}>{children}</MemoryRouter>

describe('codingCliOf', () => {
    test("the first Coding agent step's CLI and model", () => {
        expect(codingCliOf(codex)).toEqual({ cli: 'codex', model: null })
        expect(codingCliOf(claude)).toEqual({ cli: 'claude-code', model: 'claude-opus-4-5' })
    })

    test("a step that names no CLI runs the step editor's default; a step with broken config too", () => {
        expect(codingCliOf(agent('A', [{ nodeType: 'CODING_AGENT', config: '{}' }]))).toEqual({ cli: 'claude-code', model: null })
        expect(codingCliOf(agent('B', [{ nodeType: 'CODING_AGENT', config: 'not json' }]))).toEqual({ cli: 'claude-code', model: null })
        expect(codingCliOf(agent('C', [{ nodeType: 'CODING_AGENT', config: '{"agent":"  ","model":" "}' }]))).toEqual({ cli: 'claude-code', model: null })
    })

    test('null for an agent without a Coding agent step', () => {
        expect(codingCliOf(chat)).toBeNull()
        expect(codingCliOf({ nodes: [] })).toBeNull()
    })
})

describe('localCodeAgentConfig', () => {
    test('as this Mac on Build, the CLI is the vendor and the model, when the step names none', () => {
        expect(localCodeAgentConfig(codex, LOCAL_IDENTITY, 'build')).toEqual({ aiVendor: 'codex', model: 'codex' })
    })

    test("the step's model when it names one", () => {
        expect(localCodeAgentConfig(claude, LOCAL_IDENTITY, 'build')).toEqual({ aiVendor: 'claude-code', model: 'claude-opus-4-5' })
    })

    test('a cached account counts as no account too', () => {
        expect(localCodeAgentConfig(codex, CACHED, 'build')).toEqual({ aiVendor: 'codex', model: 'codex' })
    })

    test('nothing signed in, in a browser, on Chat, or for an agent without a coding step', () => {
        expect(localCodeAgentConfig(codex, SIGNED_IN, 'build')).toBeNull()
        expect(localCodeAgentConfig(codex, { mode: 'none' }, 'build')).toBeNull()
        expect(localCodeAgentConfig(codex, null, 'build')).toBeNull()
        expect(localCodeAgentConfig(codex, undefined, 'build')).toBeNull()
        expect(localCodeAgentConfig(codex, LOCAL_IDENTITY, 'chat')).toBeNull()
        expect(localCodeAgentConfig(chat, LOCAL_IDENTITY, 'build')).toBeNull()
        expect(localCodeAgentConfig(null, LOCAL_IDENTITY, 'build')).toBeNull()
    })
})

describe('localCodeKeyStatus', () => {
    test('the CLI as a vendor with a valid key', () => {
        expect(localCodeKeyStatus('codex')).toEqual({ aiVendor: 'codex', isAPIKeyValid: true, status: APIKeyStatus.VALID, updateSuccessful: true })
    })
})

describe('useLocalCodeAgent', () => {
    beforeEach(() => {
        ;(useCustomerAgents as jest.Mock).mockReturnValue({ data: { agents: [chat, codex, claude] } })
        ;(useAI as jest.Mock).mockReturnValue({ selectedAgentId: 'GRP_CHAT', selectedCodeAgentId: 'GRP_CODEX' })
        ;(useAuth as jest.Mock).mockReturnValue({ hostIdentity: LOCAL_IDENTITY })
    })

    test("on Build as this Mac, the page's Code agent with its CLI and the turn's vendor and model", () => {
        const { result } = renderHook(() => useLocalCodeAgent(), { wrapper: at('/build') })
        expect(result.current).toEqual({ agent: codex, cli: 'codex', model: null, aiConfig: { aiVendor: 'codex', model: 'codex' } })
    })

    test("the pick's step model rides along", () => {
        ;(useAI as jest.Mock).mockReturnValue({ selectedAgentId: 'GRP_CHAT', selectedCodeAgentId: 'GRP_CLAUDE' })
        const { result } = renderHook(() => useLocalCodeAgent(), { wrapper: at('/build/c-1') })
        expect(result.current).toMatchObject({ cli: 'claude-code', model: 'claude-opus-4-5', aiConfig: { aiVendor: 'claude-code', model: 'claude-opus-4-5' } })
    })

    test('without a pick, the first Code agent, as the picker shows', () => {
        ;(useAI as jest.Mock).mockReturnValue({ selectedAgentId: 'GRP_CHAT', selectedCodeAgentId: null })
        const { result } = renderHook(() => useLocalCodeAgent(), { wrapper: at('/build') })
        expect(result.current?.agent.graphId).toBe('GRP_CODEX')
    })

    test('a cached account too', () => {
        ;(useAuth as jest.Mock).mockReturnValue({ hostIdentity: CACHED })
        const { result } = renderHook(() => useLocalCodeAgent(), { wrapper: at('/build') })
        expect(result.current?.cli).toBe('codex')
    })

    test('null signed in through the host, in a browser, on Chat, and before the agents are in', () => {
        ;(useAuth as jest.Mock).mockReturnValue({ hostIdentity: SIGNED_IN })
        expect(renderHook(() => useLocalCodeAgent(), { wrapper: at('/build') }).result.current).toBeNull()
        ;(useAuth as jest.Mock).mockReturnValue({ hostIdentity: null })
        expect(renderHook(() => useLocalCodeAgent(), { wrapper: at('/build') }).result.current).toBeNull()
        ;(useAuth as jest.Mock).mockReturnValue({ hostIdentity: LOCAL_IDENTITY })
        expect(renderHook(() => useLocalCodeAgent(), { wrapper: at('/chat') }).result.current).toBeNull()
        ;(useCustomerAgents as jest.Mock).mockReturnValue({ data: undefined })
        expect(renderHook(() => useLocalCodeAgent(), { wrapper: at('/build') }).result.current).toBeNull()
    })
})
