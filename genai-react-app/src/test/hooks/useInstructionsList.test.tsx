import React from 'react'
import { render, waitFor } from '@testing-library/react'
import { useAuth } from '../../context/AuthContext'
import { getCustomerInstructions } from '../../services/instructionService'
import { instructionsCacheVersion, useInstructionsList } from '../../hooks/queries/useInstructionsList'
import { getInstructions, getInstructionsStamp, replaceInstructions, setInstructionsCustomer } from '../../stores/instructionsStore'
import { InstructionResponse } from '../../models/instruction.models'
import { withQueryClient } from '../utils/queryWrapper'

jest.mock('../../context/AuthContext', () => ({ useAuth: jest.fn() }))
jest.mock('../../services/instructionService', () => ({ getCustomerInstructions: jest.fn() }))

const item = (id: string, version: number) => ({ id, version, name: id, instruction: 'x' }) as InstructionResponse

function Probe() {
    useInstructionsList()
    return null
}

function auth(cacheVersions: Record<string, number> | null, overrides: Record<string, unknown> = {}) {
    ;(useAuth as jest.Mock).mockReturnValue({
        isAuthenticated: true,
        isOnboarding: false,
        customerId: 'C1',
        cacheVersions,
        getAccessTokenSilently: jest.fn().mockResolvedValue('tok'),
        ...overrides,
    })
}

beforeEach(() => {
    jest.clearAllMocks()
    localStorage.clear()
    setInstructionsCustomer(null)
    setInstructionsCustomer('C1')
    ;(getCustomerInstructions as jest.Mock).mockResolvedValue({ instructions: [item('I1', 4), item('I2', 1)] })
})

test('the key joins the instructions and parts counters; an older server has none', () => {
    expect(instructionsCacheVersion({ agents: 1, requestAgents: 1, projects: 1, instructions: 7, parts: 2 })).toBe('7.2')
    expect(instructionsCacheVersion({ agents: 1, requestAgents: 1, projects: 1, instructions: 7 })).toBe('7.0')
    expect(instructionsCacheVersion({ agents: 1, requestAgents: 1, projects: 1 })).toBeNull()
    expect(instructionsCacheVersion(null)).toBeNull()
})

test('a list stamped with the current counters is used as it is', async () => {
    replaceInstructions('C1', [item('I1', 3)], '7.2')
    auth({ agents: 1, requestAgents: 1, projects: 1, instructions: 7, parts: 2 })
    render(withQueryClient(<Probe />))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(getCustomerInstructions).not.toHaveBeenCalled()
    expect(getInstructions().map(i => i.version)).toEqual([3])
})

test('a part commit elsewhere moves the parts counter: the list is fetched and stamped', async () => {
    replaceInstructions('C1', [item('I1', 3)], '7.2')
    auth({ agents: 1, requestAgents: 1, projects: 1, instructions: 7, parts: 3 })
    render(withQueryClient(<Probe />))
    await waitFor(() => expect(getInstructionsStamp().version).toBe('7.3'))
    expect(getCustomerInstructions).toHaveBeenCalledWith('tok')
    expect(getInstructions().map(i => [i.id, i.version])).toEqual([['I1', 4], ['I2', 1]])
})

test('without counters the list is fetched once; nothing is asked before /onboard or signed out', async () => {
    auth(null, { isOnboarding: true })
    const { unmount } = render(withQueryClient(<Probe />))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(getCustomerInstructions).not.toHaveBeenCalled()
    unmount()

    auth(null, { isAuthenticated: false })
    const second = render(withQueryClient(<Probe />))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(getCustomerInstructions).not.toHaveBeenCalled()
    second.unmount()

    auth({ agents: 1, requestAgents: 1, projects: 1 })
    render(withQueryClient(<Probe />))
    await waitFor(() => expect(getCustomerInstructions).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(getInstructions()).toHaveLength(2))
    expect(getInstructionsStamp().version).toBeNull()
})
