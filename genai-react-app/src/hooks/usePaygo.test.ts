import { act, renderHook } from '@testing-library/react'
import { paygoNotice, usePaygoNotice } from './usePaygo'
import { PaygoState, recordPaygoRefusal, replacePaygoAccount, setPaygoCustomer } from '../stores/paygoStore'
import { PaygoUsage } from '../models/onboardUser.models'

const NOW = Date.parse('2026-12-16T18:00:00Z')
const RESET = '2026-12-17T00:00:00Z'

const usage = (limitReached: string | null): PaygoUsage => ({
    usdToday: 1,
    usdMonth: 3,
    requestsToday: 40,
    caps: { usdPerDay: 1, usdPerMonth: 10, requestsPerDay: 200 },
    resetsAt: RESET,
    dayResetsAt: RESET,
    monthResetsAt: '2027-01-01T00:00:00Z',
    limitReached,
})

const state = (partial: Partial<PaygoState>): PaygoState => ({ accountClass: 'PAYGO', tier: 'FREE', usage: null, refusal: null, ...partial })

describe('paygoNotice', () => {
    it('is nothing while no limit is reached and nothing was refused', () => {
        expect(paygoNotice(state({ usage: usage(null) }), NOW)).toBeNull()
        expect(paygoNotice(state({ accountClass: 'BYOK', tier: null }), NOW)).toBeNull()
    })

    it("is LIMIT_REACHED from /onboard's usage until the cap resets", () => {
        const atCap = state({ usage: usage('daily_usd') })
        expect(paygoNotice(atCap, NOW)).toEqual({ code: 'LIMIT_REACHED', params: { cap: 'daily_usd', resetsAt: RESET } })
        expect(paygoNotice(atCap, Date.parse(RESET) + 1)).toBeNull()
    })

    it('is the last LIMIT_REACHED until its reset, and the last NO_PLATFORM_KEY', () => {
        const limit = { code: 'LIMIT_REACHED', params: { cap: 'daily_requests', resetsAt: RESET } }
        expect(paygoNotice(state({ refusal: limit }), NOW)).toBe(limit)
        expect(paygoNotice(state({ refusal: limit }), Date.parse(RESET) + 1)).toBeNull()

        const noKey = { code: 'NO_PLATFORM_KEY', params: null }
        expect(paygoNotice(state({ refusal: noKey, usage: usage('daily_usd') }), NOW)).toBe(noKey)
    })
})

describe('usePaygoNotice', () => {
    beforeEach(() => {
        jest.useFakeTimers()
        jest.setSystemTime(NOW)
        setPaygoCustomer(null)
    })

    afterEach(() => {
        jest.useRealTimers()
    })

    it('shows a refusal as it is recorded and drops it when the limit resets', () => {
        replacePaygoAccount('CU-1', { accountClass: 'PAYGO', tier: 'FREE', usage: usage(null) })
        const { result } = renderHook(() => usePaygoNotice())
        expect(result.current).toBeNull()

        act(() => {
            recordPaygoRefusal({ code: 'LIMIT_REACHED', params: { cap: 'daily_usd', resetsAt: RESET } })
        })
        expect(result.current?.code).toBe('LIMIT_REACHED')

        act(() => {
            jest.setSystemTime(Date.parse(RESET) + 2000)
            jest.advanceTimersByTime(Date.parse(RESET) - NOW + 2000)
        })
        expect(result.current).toBeNull()
    })
})
