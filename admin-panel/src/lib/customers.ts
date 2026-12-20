import type { KnowledgeItem } from '@genflowly/component-library'
import { AccountClass, AccountTier, AdminCustomer, CapName, FreeCaps, PaygoLimitsResponse } from '../models/customers.models'
import { ConfirmOptions } from '../shell/ConfirmContext'
import { plural, usd } from './format'

/** A customer's usage page; the id is encoded, as it ends up in the address bar. */
export const customerPath = (customerId: string): string => `/customers/${encodeURIComponent(customerId)}`

/** How the panel names a customer: their email, else their username, else their id. */
export function customerName(customer: Pick<AdminCustomer, 'email' | 'username' | 'customerId'>): string {
    return customer.email || (customer.username ? `@${customer.username}` : customer.customerId)
}

/** "$1.00 a day, $10.00 a month and 200 requests a day". */
export function capsText(caps: FreeCaps): string {
    return `${usd(caps.usdPerDay)} a day, ${usd(caps.usdPerMonth)} a month and ${plural(caps.requestsPerDay, 'request', 'requests')} a day`
}

export const CAP_NAMES: Record<CapName, string> = {
    daily_usd: 'daily dollar cap',
    monthly_usd: 'monthly dollar cap',
    daily_requests: 'daily request cap',
}

/** The line the Customers page shows in place of the PAYGO cards while PAYGO is off. */
export const PAYGO_OFF_TEXT = 'PAYGO is off: every customer uses their own keys with no limits.'

/** Whether PAYGO is on, as the caps read says; off until that read says otherwise. */
export const isPaygoOn = (limits: PaygoLimitsResponse | undefined): boolean => limits?.enabled === true

/** Whether the FREE caps apply to [customer]'s stored class and tier (only while PAYGO is on). */
export const isCapped = (customer: AdminCustomer): boolean => customer.accountClass === 'PAYGO' && (customer.tier ?? 'FREE') === 'FREE'

/** "PAYGO FREE", "PAYGO PAID", "BYOK", or "No class" before the class migration reaches the account. */
export function classLabel(accountClass?: AccountClass | null, tier?: AccountTier | null): string {
    if (accountClass === 'PAYGO') return `PAYGO ${tier ?? 'FREE'}`
    return accountClass ?? 'No class'
}

export function customersKnowledge(caps: FreeCaps | undefined, paygoOn: boolean): KnowledgeItem[] {
    if (!paygoOn) {
        return [
            { title: 'PAYGO is off', text: 'Every customer uses their own keys with no limits. The class a customer shows is what their profile stores; it changes nothing while PAYGO is off.' },
        ]
    }
    return [
        {
            title: 'Classes',
            text: 'BYOK customers bring every key and never use platform keys. PAYGO customers run on the platform’s keys for their tier; a key of their own still wins for its vendor.',
        },
        {
            title: 'FREE cap',
            text: caps
                ? `${capsText(caps)}, LLM and embeddings together, counted in UTC. At the cap the customer is stopped until the reset.`
                : 'A daily and monthly dollar cap and a daily request cap, LLM and embeddings together, counted in UTC.',
        },
        {
            title: 'Changing a customer',
            text: 'Takes effect on their next request. Moving to BYOK means their own keys are required from then on.',
        },
    ]
}

/** The typed confirm before a class or tier change, saying what the customer will run on. */
export function changeConfirmation(customer: AdminCustomer, accountClass: AccountClass, tier: AccountTier, caps: FreeCaps | undefined): ConfirmOptions {
    const name = customerName(customer)
    if (accountClass === 'BYOK') {
        return {
            title: `Move ${name} to BYOK?`,
            message: 'From their next request they run only on their own keys. A vendor they have no key for stops working for them, and the platform’s keys and the FREE caps no longer apply.',
            confirmWord: 'BYOK',
            confirmLabel: 'Move to BYOK',
        }
    }
    if (tier === 'FREE') {
        return {
            title: `Move ${name} to PAYGO FREE?`,
            message: `From their next request they run on the platform’s FREE keys, capped at ${caps ? capsText(caps) : 'the FREE caps'}. A key they stored still wins for its vendor.`,
            confirmWord: 'FREE',
            confirmLabel: 'Move to PAYGO FREE',
            danger: false,
        }
    }
    return {
        title: `Move ${name} to PAYGO PAID?`,
        message: 'From their next request they run on the platform’s PAID keys with no cap. A key they stored still wins for its vendor.',
        confirmWord: 'PAID',
        confirmLabel: 'Move to PAYGO PAID',
        danger: false,
    }
}
