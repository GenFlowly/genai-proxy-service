import { AccountClass, PaygoTier, PaygoUsage } from '../models/onboardUser.models'
import { hasLeftPage } from '../utils/accountFetch'
import type { ServerMessage } from '../utils/serverMessage'
import { customerKey, StorageSuffix } from '../utils/storageKeys'

/** The codes a PAYGO request is refused with: a FREE cap reached, or no provider available. */
export const PAYGO_REFUSAL_CODES: readonly string[] = ['LIMIT_REACHED', 'NO_PLATFORM_KEY']

export function isPaygoRefusal(message: ServerMessage | null | undefined): boolean {
    return !!message?.code && PAYGO_REFUSAL_CODES.includes(message.code)
}

export interface PaygoState {
    /** BYOK, PAYGO, or null until /onboard says (treated like BYOK). */
    accountClass: AccountClass | null
    tier: PaygoTier | null
    /** Usage against the FREE caps from the last /onboard, PAYGO FREE only. */
    usage: PaygoUsage | null
    /** The last LIMIT_REACHED or NO_PLATFORM_KEY a request was refused with this session. */
    refusal: ServerMessage | null
}

const EMPTY: PaygoState = { accountClass: null, tier: null, usage: null, refusal: null }

/**
 * Module-level store for the customer's class, plan and FREE usage (from
 * /onboard) and the last PAYGO refusal the app saw. It lives outside React so
 * the request services can record a refusal where they read it.
 *
 * Only the class and tier are persisted (`${customerId}_account_class`), so a
 * reload hides the BYOK pages before /onboard answers; usage and refusals are
 * for this session only.
 */
let activeCustomerId: string | null = null
let state: PaygoState = EMPTY
const listeners = new Set<() => void>()

function set(next: PaygoState): void {
    if (next === state) return
    state = next
    listeners.forEach(listener => listener())
}

function persist(): void {
    if (!activeCustomerId) return
    try {
        localStorage.setItem(
            customerKey(activeCustomerId, StorageSuffix.accountClass),
            JSON.stringify({ accountClass: state.accountClass, tier: state.tier })
        )
    } catch {
        // Best-effort: the next /onboard says it again
    }
}

const ACCOUNT_CLASSES: readonly string[] = ['BYOK', 'PAYGO']
const TIERS: readonly string[] = ['FREE', 'PAID']

const accountClassOf = (value: unknown): AccountClass | null =>
    typeof value === 'string' && ACCOUNT_CLASSES.includes(value) ? value as AccountClass : null
const tierOf = (value: unknown): PaygoTier | null =>
    typeof value === 'string' && TIERS.includes(value) ? value as PaygoTier : null

export function subscribePaygo(listener: () => void): () => void {
    listeners.add(listener)
    return () => listeners.delete(listener)
}

export function getPaygo(): PaygoState {
    return state
}

/** Switch the active customer and paint their cached class (null = logout, which forgets everything). */
export function setPaygoCustomer(customerId: string | null): void {
    if (customerId !== null && customerId === activeCustomerId) return
    activeCustomerId = customerId
    let next = EMPTY
    if (customerId) {
        try {
            const raw = localStorage.getItem(customerKey(customerId, StorageSuffix.accountClass))
            if (raw) {
                const cached = JSON.parse(raw)
                next = { ...EMPTY, accountClass: accountClassOf(cached?.accountClass), tier: tierOf(cached?.tier) }
            }
        } catch {
            // Corrupt cache: /onboard refills it
        }
    }
    set(next)
}

/** The class, tier and usage from an /onboard response; unchanged values keep the previous state. */
export function replacePaygoAccount(
    customerId: string,
    account: { accountClass?: string | null; tier?: string | null; usage?: PaygoUsage | null }
): void {
    const base = customerId === activeCustomerId ? state : EMPTY
    activeCustomerId = customerId
    const accountClass = accountClassOf(account.accountClass)
    const tier = tierOf(account.tier)
    const usage = account.usage ?? null
    const same = base === state
        && state.accountClass === accountClass
        && state.tier === tier
        && JSON.stringify(state.usage) === JSON.stringify(usage)
    if (!same) set({ ...base, accountClass, tier, usage })
    persist()
}

/**
 * Remembers [message] when it is a PAYGO refusal; returns whether it was one. That of a call whose account, by its
 * [token], has left the page isn't remembered: it says nothing of the one on the page.
 */
export function recordPaygoRefusal(message: ServerMessage | null | undefined, token = ''): boolean {
    if (!message || !isPaygoRefusal(message)) return false
    if (hasLeftPage(token)) return true
    set({ ...state, refusal: { code: message.code, params: message.params ?? null } })
    return true
}

/** A request got through, so the last refusal no longer holds. */
export function clearPaygoRefusal(): void {
    if (state.refusal) set({ ...state, refusal: null })
}
