import React from 'react'
import { act, render, screen, within } from '@testing-library/react'
import { PlanCard } from './PlanCard'
import { recordPaygoRefusal, replacePaygoAccount, setPaygoCustomer } from '../../../../stores/paygoStore'
import { PaygoUsage } from '../../../../models/onboardUser.models'
import { localTime } from '../../../../utils/serverMessage'

const DAY_RESET = '2099-12-17T00:00:00Z'
const MONTH_RESET = '2100-01-01T00:00:00Z'

const usage = (overrides: Partial<PaygoUsage> = {}): PaygoUsage => ({
    usdToday: 0.42,
    usdMonth: 3.1,
    requestsToday: 37,
    caps: { usdPerDay: 1, usdPerMonth: 10, requestsPerDay: 200 },
    resetsAt: DAY_RESET,
    dayResetsAt: DAY_RESET,
    monthResetsAt: MONTH_RESET,
    limitReached: null,
    ...overrides,
})

describe('PlanCard', () => {
    beforeEach(() => {
        localStorage.clear()
        setPaygoCustomer(null)
    })

    test('shows nothing until /onboard gives the account a class', () => {
        render(<PlanCard />)
        expect(screen.queryByTestId('plan-card')).not.toBeInTheDocument()
    })

    test('a BYOK customer sees that they run on their own keys, and no usage', () => {
        replacePaygoAccount('CU-1', { accountClass: 'BYOK' })
        render(<PlanCard />)

        const card = screen.getByTestId('plan-card')
        expect(within(card).getByText('Your own keys')).toBeInTheDocument()
        expect(within(card).queryByRole('meter')).not.toBeInTheDocument()
        expect(within(card).queryByTestId('plan-tier')).not.toBeInTheDocument()
    })

    test('a PAYGO FREE customer sees today, the month and requests against the limits, with local reset times', () => {
        replacePaygoAccount('CU-1', { accountClass: 'PAYGO', tier: 'FREE', usage: usage() })
        render(<PlanCard />)

        expect(screen.getByText('Pay as you go')).toBeInTheDocument()
        expect(screen.getByTestId('plan-tier')).toHaveTextContent('Free')

        const today = screen.getByTestId('plan-meter-today')
        expect(today).toHaveTextContent('$0.42 of $1.00')
        expect(today).toHaveTextContent(`Resets ${localTime(DAY_RESET)}`)
        expect(within(today).getByRole('meter')).toHaveAttribute('aria-valuenow', '42')

        const month = screen.getByTestId('plan-meter-month')
        expect(month).toHaveTextContent('$3.10 of $10.00')
        expect(month).toHaveTextContent(`Resets ${localTime(MONTH_RESET)}`)

        expect(screen.getByTestId('plan-meter-requests')).toHaveTextContent('37 of 200')
        expect(screen.queryByTestId('plan-notice')).not.toBeInTheDocument()
    })

    test('at a FREE cap the card says so, with when it resets, and the bar is full', () => {
        replacePaygoAccount('CU-1', {
            accountClass: 'PAYGO',
            tier: 'FREE',
            usage: usage({ usdToday: 1.2, limitReached: 'daily_usd' }),
        })
        render(<PlanCard />)

        expect(screen.getByTestId('plan-notice'))
            .toHaveTextContent(`You've reached the free plan's usage limit. It resets at ${localTime(DAY_RESET)}.`)
        expect(within(screen.getByTestId('plan-meter-today')).getByRole('meter')).toHaveAttribute('aria-valuenow', '100')
    })

    test('a refused chat shows on the card as it happens', () => {
        replacePaygoAccount('CU-1', { accountClass: 'PAYGO', tier: 'FREE', usage: usage() })
        render(<PlanCard />)

        act(() => {
            recordPaygoRefusal({ code: 'NO_PLATFORM_KEY' })
        })

        expect(screen.getByTestId('plan-notice'))
            .toHaveTextContent('No AI provider is available for this request right now. Try again later.')
    })

    test('a PAYGO PAID customer sees the plan with no limits', () => {
        replacePaygoAccount('CU-1', { accountClass: 'PAYGO', tier: 'PAID' })
        render(<PlanCard />)

        expect(screen.getByTestId('plan-tier')).toHaveTextContent('Paid')
        expect(screen.getByText('Chats, memories and search are included, with no usage limits.')).toBeInTheDocument()
        expect(screen.queryByRole('meter')).not.toBeInTheDocument()
    })
})
