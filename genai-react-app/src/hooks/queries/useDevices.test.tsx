import React from 'react'
import { act, renderHook } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import { clearHostRefusal, getHostRefusal } from '../../stores/hostRefusalStore'
import { queryClient } from '../../queryClient'
import { setPageAccount } from '../../utils/accountFetch'
import { hostToken } from '../../utils/macBridge'
import { useDevices, useRevokeDevice } from './useDevices'

const mockAuth = { isAuthenticated: true, customerId: 'cust-a', getAccessTokenSilently: jest.fn() }
jest.mock('../../context/AuthContext', () => ({ useAuth: () => mockAuth }))

const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>

describe("an account's Macs, whose call is refused (UA-852)", () => {
    const originalFetch = global.fetch
    let refuse: () => void

    beforeEach(() => {
        queryClient.clear()
        clearHostRefusal()
        setPageAccount(hostToken('cust-a'))
        mockAuth.getAccessTokenSilently.mockResolvedValue(hostToken('cust-a'))
        const offline = { ok: false, status: 503, statusText: '', json: async () => ({ code: 'OFFLINE', params: { feature: 'account' } }), clone: () => offline }
        global.fetch = jest.fn(() => new Promise(resolve => { refuse = () => resolve(offline) })) as any
    })
    afterEach(() => {
        setPageAccount(undefined)
        global.fetch = originalFetch
    })

    /** Refuses the call that is under way, once [first] is done. */
    const refused = (first: () => void) => act(async () => {
        first()
        refuse()
        await new Promise(resolve => setTimeout(resolve, 20))
    })
    const switchAccounts = () => {
        setPageAccount(hostToken('cust-b'))
        queryClient.clear()
    }

    test('the person who revoked one is told why it was refused; the next account only that a change may not have been done', async () => {
        for (const [first, told] of [[() => undefined, 'OFFLINE'], [switchAccounts, 'LEFT_CHANGE_UNKNOWN']] as const) {
            clearHostRefusal()
            const { result, unmount } = renderHook(() => useRevokeDevice(), { wrapper })
            await act(async () => { result.current.mutate('mac-1') })
            expect(global.fetch).toHaveBeenLastCalledWith(expect.stringContaining('mac-1'), expect.objectContaining({ method: 'POST' }))
            await refused(first)
            expect(getHostRefusal()?.code).toBe(told)
            unmount()
        }
    })

    test('the list that was asked for is nothing to the next account', async () => {
        for (const [first, told] of [[() => undefined, 'OFFLINE'], [switchAccounts, undefined]] as const) {
            queryClient.clear()
            clearHostRefusal()
            setPageAccount(hostToken('cust-a'))
            const { unmount } = renderHook(() => useDevices(), { wrapper })
            await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
            await refused(() => { if (told) return first(); unmount(); first() })
            expect(getHostRefusal()?.code).toBe(told)
            unmount()
        }
    })
})
