import React from 'react'
import { renderHook } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { useCodingAgentSelected } from '../../hooks/useCodingAgentSelected'
import { effectiveSpaceAgentId, spaceAgents, useCodeAgentNeeded } from '../../hooks/useSpaceAgents'
import { useCustomerAgents } from '../../hooks/queries/useCustomerAgents'
import { useAI } from '../../context/AIContext'
import { Agent } from '../../models/agents.models'

jest.mock('../../hooks/queries/useCustomerAgents')
jest.mock('../../context/AIContext')

const CODING_NODE = { nodeId: 'n1', nodeType: 'CODING_AGENT', name: 'Code', config: '{}' }
const agent = (graphId: string, overrides: Partial<Agent> = {}): Agent => ({
    graphId,
    name: graphId,
    isDefault: false,
    entryPoint: 'n1',
    maxIterations: 5,
    edges: '[]',
    nodes: [],
    ...overrides,
} as Agent)

const chat = agent('GRP_CHAT', { isDefault: true })
const coderA = agent('GRP_A', { nodes: [CODING_NODE] as Agent['nodes'] })
const coderB = agent('GRP_B', { nodes: [CODING_NODE] as Agent['nodes'] })
const memory = agent('GRP_MEM', { category: 'MEMORY' })

const at = (path: string) => ({ children }: { children: React.ReactNode }) =>
    <MemoryRouter initialEntries={[path]}>{children}</MemoryRouter>

describe('spaceAgents', () => {
    test('Chat offers Conversation agents, Build Code agents', () => {
        const all = [chat, coderA, memory, coderB]
        expect(spaceAgents(all, 'chat')).toEqual([chat])
        expect(spaceAgents(all, 'build')).toEqual([coderA, coderB])
    })
})

describe('effectiveSpaceAgentId', () => {
    test('the pick while it is still offered', () => {
        expect(effectiveSpaceAgentId([coderA, coderB], 'build', 'GRP_B')).toBe('GRP_B')
        expect(effectiveSpaceAgentId([chat], 'chat', 'GRP_CHAT')).toBe('GRP_CHAT')
    })

    test('Build falls back to its first Code agent; Chat to the server default', () => {
        expect(effectiveSpaceAgentId([coderA, coderB], 'build', 'GRP_GONE')).toBe('GRP_A')
        expect(effectiveSpaceAgentId([agent('GRP_X')], 'chat', null)).toBeNull()
        expect(effectiveSpaceAgentId([], 'build', null)).toBeNull()
    })
})

describe('useCodingAgentSelected', () => {
    beforeEach(() => {
        ;(useCustomerAgents as jest.Mock).mockReturnValue({ data: { agents: [chat, coderA, coderB] } })
        ;(useAI as jest.Mock).mockReturnValue({ selectedAgentId: 'GRP_CHAT', selectedCodeAgentId: 'GRP_B' })
    })

    test("fires on Build, whose pick is a Code agent", () => {
        const { result } = renderHook(() => useCodingAgentSelected(), { wrapper: at('/build/abc') })
        expect(result.current).toBe(true)
    })

    test('never on Chat, which runs no Code agent', () => {
        ;(useAI as jest.Mock).mockReturnValue({ selectedAgentId: 'GRP_A', selectedCodeAgentId: 'GRP_B' })
        const { result } = renderHook(() => useCodingAgentSelected(), { wrapper: at('/chat') })
        expect(result.current).toBe(false)
    })

    test('not before the agents are in', () => {
        ;(useCustomerAgents as jest.Mock).mockReturnValue({ data: undefined })
        const { result } = renderHook(() => useCodingAgentSelected(), { wrapper: at('/build') })
        expect(result.current).toBe(false)
    })
})

describe('useCodeAgentNeeded', () => {
    test('on Build with no Code agent on the account', () => {
        ;(useCustomerAgents as jest.Mock).mockReturnValue({ data: { agents: [chat] } })
        const { result } = renderHook(() => useCodeAgentNeeded(), { wrapper: at('/build') })
        expect(result.current).toBe(true)
    })

    test('not with one, not on Chat, not before the agents are in', () => {
        ;(useCustomerAgents as jest.Mock).mockReturnValue({ data: { agents: [chat, coderA] } })
        expect(renderHook(() => useCodeAgentNeeded(), { wrapper: at('/build') }).result.current).toBe(false)

        ;(useCustomerAgents as jest.Mock).mockReturnValue({ data: { agents: [chat] } })
        expect(renderHook(() => useCodeAgentNeeded(), { wrapper: at('/chat') }).result.current).toBe(false)

        ;(useCustomerAgents as jest.Mock).mockReturnValue({ data: undefined })
        expect(renderHook(() => useCodeAgentNeeded(), { wrapper: at('/build') }).result.current).toBe(false)
    })
})
