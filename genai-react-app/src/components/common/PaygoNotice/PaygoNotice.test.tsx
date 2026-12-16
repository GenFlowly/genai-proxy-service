import React from 'react'
import { act, render, screen } from '@testing-library/react'
import { PaygoNotice } from './PaygoNotice'
import { recordPaygoRefusal, replacePaygoAccount, setPaygoCustomer } from '../../../stores/paygoStore'
import { localTime } from '../../../utils/serverMessage'

const RESET = '2099-12-17T00:00:00Z'

const freeUsage = (limitReached: string | null) => ({
    usdToday: limitReached ? 1 : 0.1,
    usdMonth: 1,
    requestsToday: 5,
    caps: { usdPerDay: 1, usdPerMonth: 10, requestsPerDay: 200 },
    resetsAt: RESET,
    dayResetsAt: RESET,
    monthResetsAt: '2100-01-01T00:00:00Z',
    limitReached,
})

describe('PaygoNotice', () => {
    beforeEach(() => {
        localStorage.clear()
        setPaygoCustomer(null)
    })

    test('shows nothing for a BYOK customer, or a FREE one under every limit', () => {
        replacePaygoAccount('CU-1', { accountClass: 'BYOK' })
        const { rerender } = render(<PaygoNotice />)
        expect(screen.queryByTestId('paygo-notice')).not.toBeInTheDocument()

        replacePaygoAccount('CU-1', { accountClass: 'PAYGO', tier: 'FREE', usage: freeUsage(null) })
        rerender(<PaygoNotice />)
        expect(screen.queryByTestId('paygo-notice')).not.toBeInTheDocument()
    })

    test("shows LIMIT_REACHED with the local reset time when /onboard's usage is at a cap", () => {
        replacePaygoAccount('CU-1', { accountClass: 'PAYGO', tier: 'FREE', usage: freeUsage('daily_requests') })
        render(<PaygoNotice />)

        expect(screen.getByTestId('paygo-notice'))
            .toHaveTextContent(`You've reached the free plan's usage limit. It resets at ${localTime(RESET)}.`)
    })

    test('shows the last refusal: LIMIT_REACHED, then NO_PLATFORM_KEY', () => {
        replacePaygoAccount('CU-1', { accountClass: 'PAYGO', tier: 'FREE', usage: freeUsage(null) })
        render(<PaygoNotice />)

        act(() => {
            recordPaygoRefusal({ code: 'LIMIT_REACHED', params: { cap: 'monthly_usd', resetsAt: RESET } })
        })
        expect(screen.getByTestId('paygo-notice')).toHaveTextContent(`It resets at ${localTime(RESET)}.`)

        act(() => {
            recordPaygoRefusal({ code: 'NO_PLATFORM_KEY' })
        })
        expect(screen.getByTestId('paygo-notice'))
            .toHaveTextContent('No AI provider is available for this request right now. Try again later.')
    })
})
