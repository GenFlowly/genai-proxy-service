import React from 'react'
import { act, render, screen } from '@testing-library/react'
import { AIProvider, useAI } from '../../context/AIContext'

const mockAuth: Record<string, unknown> = {}
jest.mock('../../context/AuthContext', () => ({ useAuth: () => mockAuth }))

let picks: ReturnType<typeof useAI>
const Probe = () => {
    picks = useAI()
    return (
        <div>
            <span data-testid="chat-pick">{picks.selectedAgentId ?? 'none'}</span>
            <span data-testid="build-pick">{picks.selectedCodeAgentId ?? 'none'}</span>
        </div>
    )
}

const renderProvider = () => render(<AIProvider><Probe /></AIProvider>)

describe("AIContext: Chat's and Build's agent picks", () => {
    beforeEach(() => {
        localStorage.clear()
        Object.assign(mockAuth, {
            customerId: 'cust-1',
            customerInstructions: [],
            aiVendorAPIKeyStatusList: [],
            aiConfigPreferences: {},
        })
    })

    test("persist under their own keys and don't overwrite each other", () => {
        renderProvider()

        act(() => picks.setSelectedAgentId('GRP_CHAT'))
        act(() => picks.setSelectedCodeAgentId('GRP_CODER'))

        expect(localStorage.getItem('cust-1_selected_agent_id')).toBe('GRP_CHAT')
        expect(localStorage.getItem('cust-1_selected_code_agent_id')).toBe('GRP_CODER')
        expect(screen.getByTestId('chat-pick')).toHaveTextContent('GRP_CHAT')
        expect(screen.getByTestId('build-pick')).toHaveTextContent('GRP_CODER')

        act(() => picks.setSelectedCodeAgentId(null))
        expect(localStorage.getItem('cust-1_selected_code_agent_id')).toBeNull()
        expect(localStorage.getItem('cust-1_selected_agent_id')).toBe('GRP_CHAT')
    })

    test('come back from this device on the next visit', () => {
        localStorage.setItem('cust-1_selected_agent_id', 'GRP_CHAT')
        localStorage.setItem('cust-1_selected_code_agent_id', 'GRP_CODER')

        renderProvider()

        expect(screen.getByTestId('chat-pick')).toHaveTextContent('GRP_CHAT')
        expect(screen.getByTestId('build-pick')).toHaveTextContent('GRP_CODER')
    })

    test("Build's pick is seeded from the account's preferredCodeAgentId", () => {
        mockAuth.aiConfigPreferences = { preferredAgentId: 'GRP_CHAT', preferredCodeAgentId: 'GRP_CODER' }

        renderProvider()

        expect(screen.getByTestId('chat-pick')).toHaveTextContent('GRP_CHAT')
        expect(screen.getByTestId('build-pick')).toHaveTextContent('GRP_CODER')
        expect(localStorage.getItem('cust-1_selected_code_agent_id')).toBe('GRP_CODER')
    })

    test("this device's own Build pick wins over the account's", () => {
        localStorage.setItem('cust-1_selected_code_agent_id', 'GRP_LOCAL')
        mockAuth.aiConfigPreferences = { preferredCodeAgentId: 'GRP_ACCOUNT' }

        renderProvider()

        expect(screen.getByTestId('build-pick')).toHaveTextContent('GRP_LOCAL')
    })
})
