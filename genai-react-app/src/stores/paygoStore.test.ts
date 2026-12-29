import {
    clearPaygoRefusal,
    getPaygo,
    recordPaygoRefusal,
    replacePaygoAccount,
    setPaygoCustomer,
    subscribePaygo,
} from './paygoStore'
import { PaygoUsage } from '../models/onboardUser.models'
import { setPageAccount } from '../utils/accountFetch'
import { hostToken } from '../utils/macBridge'

const usage: PaygoUsage = {
    usdToday: 0.42,
    usdMonth: 3.1,
    requestsToday: 37,
    caps: { usdPerDay: 1, usdPerMonth: 10, requestsPerDay: 200 },
    resetsAt: '2026-12-17T00:00:00Z',
    dayResetsAt: '2026-12-17T00:00:00Z',
    monthResetsAt: '2027-01-01T00:00:00Z',
    limitReached: null,
}

describe('paygoStore', () => {
    beforeEach(() => {
        localStorage.clear()
        setPaygoCustomer(null)
    })

    it("holds /onboard's class, tier and usage, and keeps the state when nothing changed", () => {
        replacePaygoAccount('CU-1', { accountClass: 'PAYGO', tier: 'FREE', usage })
        const first = getPaygo()
        expect(first).toMatchObject({ accountClass: 'PAYGO', tier: 'FREE', usage })

        replacePaygoAccount('CU-1', { accountClass: 'PAYGO', tier: 'FREE', usage: { ...usage } })
        expect(getPaygo()).toBe(first)
    })

    it('reads an unknown or missing class as none', () => {
        replacePaygoAccount('CU-1', { accountClass: 'SOMETHING', tier: undefined, usage: undefined })
        expect(getPaygo()).toMatchObject({ accountClass: null, tier: null, usage: null })
    })

    it('remembers the class and tier for the next session, never the usage', () => {
        replacePaygoAccount('CU-1', { accountClass: 'PAYGO', tier: 'PAID', usage })
        setPaygoCustomer(null)
        expect(getPaygo().accountClass).toBeNull()

        setPaygoCustomer('CU-1')
        expect(getPaygo()).toMatchObject({ accountClass: 'PAYGO', tier: 'PAID', usage: null })
        expect(localStorage.getItem('CU-1_account_class')).not.toContain('usd')
    })

    it('records only the PAYGO refusals, and forgets them when a request gets through', () => {
        const listener = jest.fn()
        const unsubscribe = subscribePaygo(listener)

        expect(recordPaygoRefusal({ code: 'TURN_RATE_LIMIT', params: { provider: 'openai' } })).toBe(false)
        expect(recordPaygoRefusal(null)).toBe(false)
        expect(getPaygo().refusal).toBeNull()

        expect(recordPaygoRefusal({ error: 'x', code: 'LIMIT_REACHED', params: { cap: 'daily_usd', resetsAt: usage.resetsAt } })).toBe(true)
        expect(getPaygo().refusal).toEqual({ code: 'LIMIT_REACHED', params: { cap: 'daily_usd', resetsAt: usage.resetsAt } })

        clearPaygoRefusal()
        expect(getPaygo().refusal).toBeNull()
        expect(listener).toHaveBeenCalledTimes(2)
        unsubscribe()
    })

    it("doesn't remember the refusal of an account that has left the page as the next one's (UA-852)", () => {
        setPageAccount(hostToken('CU-2'))
        try {
            replacePaygoAccount('CU-2', { accountClass: 'PAYGO', tier: 'FREE' })
            expect(recordPaygoRefusal({ code: 'LIMIT_REACHED' }, hostToken('CU-1'))).toBe(true)
            expect(getPaygo().refusal).toBeNull()

            expect(recordPaygoRefusal({ code: 'LIMIT_REACHED' }, hostToken('CU-2'))).toBe(true)
            expect(getPaygo().refusal).toEqual({ code: 'LIMIT_REACHED', params: null })
        } finally {
            setPageAccount(undefined)
        }
    })

    it('forgets everything at logout, and a refusal when another customer signs in', () => {
        replacePaygoAccount('CU-1', { accountClass: 'PAYGO', tier: 'FREE', usage })
        recordPaygoRefusal({ code: 'NO_PLATFORM_KEY' })

        replacePaygoAccount('CU-2', { accountClass: 'BYOK' })
        expect(getPaygo()).toEqual({ accountClass: 'BYOK', tier: null, usage: null, refusal: null })

        recordPaygoRefusal({ code: 'NO_PLATFORM_KEY' })
        setPaygoCustomer(null)
        expect(getPaygo()).toEqual({ accountClass: null, tier: null, usage: null, refusal: null })
    })
})
