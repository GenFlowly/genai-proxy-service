import { AIVendorAPIKeyStatus, APIKeyStatus } from '../models/storeCustomerVendorAPIKeys.models'
import type { StoreCustomerVectorDBConfigResponse } from '../models/storeCustomerVectorDBConfig.models'
import i18n from '../i18n'
import { leftThePage, onLeave, sameStay } from '../utils/accountFetch'
import { Change, ChangeReplacedError, isReplaced, startChange } from '../utils/changeOrder'
import { macBridge } from '../utils/macBridge'
import { outcomeOf } from '../utils/repeatRule'
import { ServerMessageError } from '../utils/serverMessage'
import { sealingKey } from './keySealing'

/**
 * The changes of the account's keys. The server gives each stored key a version, `savedAt`. A change names the one that
 * the page's list showed (`knownSavedAt`), so it leaves alone a key that was saved elsewhere since: the server refuses it
 * with KEY_CHANGED_MEANWHILE, or KEY_CHANGED_NOT_REMOVED. The changes of one key go out one after another, each naming what the one before it left.
 */

/** What the server calls the version of a key that isn't stored: what a removal leaves. */
export const NO_KEY = 'none'

/** The longest that a change waits for the one before it. The server compares versions, so neither undoes the other then. */
const MOST_WAIT_MS = 30_000

type Kind = 'provider' | 'embedding' | 'vector-db' | 'tool'

/** The providers whose key only the list of embedding keys shows. */
const EMBEDDING_ONLY = ['VOYAGE', 'HUGGINGFACE']

const rowOf = (kind: Kind, name = '') => `${kind}:${name}`

/** A provider's key: one row, whichever page saves it. */
export const vendorKey = (vendor: string) => rowOf(EMBEDDING_ONLY.includes(vendor) ? 'embedding' : 'provider', vendor)
/** Both lists show it. */
const OPENAI = vendorKey('OPENAI')
/** A tool's or connector's key, with its settings. */
export const toolKey = (toolType: string) => rowOf('tool', toolType)
/** The account has one connection. */
export const VECTOR_DB = rowOf('vector-db')

interface Keys {
    /** The version of each key; null for one that nobody knows. */
    known: Map<string, string | null>
    /** The kinds whose list is here and names every key that is stored: one that isn't in it isn't stored. */
    listed: Set<Kind>
    /** The newest change of each key that hasn't ended. */
    out: Map<string, Promise<void>>
    /** The place, among all, of the change that each key is as it left it. */
    made: Map<string, number>
    isTheirs: () => boolean
}

const noKeys = (): Keys => ({ known: new Map(), listed: new Set(), out: new Map(), made: new Map(), isTheirs: sameStay() })

let keys = noKeys()
/** Grows with each change that has ended: a list that was asked for before may not show it. */
let ended = 0
let begun = 0

/** The keys of the account on the page. */
function ofAccount(): Keys {
    if (!keys.isTheirs()) keys = noKeys()
    return keys
}

/** Nobody knows any more which keys are stored: all of them were removed. */
export function forgetKeys(): void {
    ended += 1
    keys = { ...ofAccount(), known: new Map(), listed: new Set() }
}

/** The lists that say NOT_SET of a provider without a key. One that they leave out may have a key: it isn't offered any more. */
const LEAVES_OUT: Kind[] = ['provider', 'embedding']

function learn(kind: Kind, stored: [row: string, version: string | null][]): void {
    const { known, listed } = ofAccount()
    Array.from(known.keys()).filter(row => row.startsWith(rowOf(kind))).forEach(row => known.delete(row))
    if (!LEAVES_OUT.includes(kind)) listed.add(kind)
    stored.forEach(([row, version]) => known.set(row, version))
}

/** Null for a key that is stored without a version: a server from before them. */
const versionOf = (savedAt: string | null | undefined, isStored: boolean) => savedAt ?? (isStored ? null : NO_KEY)

const vendorVersion = (vendor: string, { savedAt, status }: { savedAt?: string | null; status: APIKeyStatus }): [string, string | null] => (
    [vendorKey(vendor), versionOf(savedAt, status !== APIKeyStatus.NOT_SET)]
)

/** The keys that the sign-in lists. */
export function learnAccountKeys(account: {
    aiVendorAPIKeyStatusList?: AIVendorAPIKeyStatus[]
    vectorDBConfigStatusList?: StoreCustomerVectorDBConfigResponse['configStatus'][]
} | null | undefined): void {
    const { aiVendorAPIKeyStatusList: vendors, vectorDBConfigStatusList: databases } = account ?? {}
    if (vendors) {
        const openAi = ofAccount().known.get(OPENAI)
        learn('provider', vendors.filter(({ aiVendor }) => !EMBEDDING_ONLY.includes(aiVendor)).map(status => vendorVersion(status.aiVendor, status)))
        // The list of embedding keys always has it
        if (openAi !== undefined && !vendors.some(({ aiVendor }) => vendorKey(aiVendor) === OPENAI)) ofAccount().known.set(OPENAI, openAi)
    }
    if (databases) learn('vector-db', databases.slice(0, 1).map(status => [VECTOR_DB, versionOf(status.savedAt, status.status === 'PRESENT')]))
}

export function learnEmbeddingKeys(statuses: { vendor: string; savedAt?: string | null; status: APIKeyStatus }[]): void {
    learn('embedding', statuses.map(status => vendorVersion(status.vendor, status)))
}

export function learnToolKeys(statuses: { toolType: string; savedAt?: string | null; connected: boolean }[]): void {
    learn('tool', statuses.map(status => [toolKey(status.toolType), versionOf(status.savedAt, status.connected)]))
}

/** A list of keys as [ask] gets it, asked for again when a key has changed meanwhile: it may be from before that. */
export async function listKeys<List>(ask: () => Promise<List>, learnFrom: (list: List) => void): Promise<List> {
    const stays = sameStay()
    for (;;) {
        const before = ended
        const list = await ask()
        if (!stays()) return list
        if (before === ended) {
            learnFrom(list)
            return list
        }
    }
}

export interface KeyChange {
    changes: Change
    /** The field that names the key which this change may replace; none for a server that doesn't take it. Asked for right before the call. */
    replaces(): Promise<{ knownSavedAt?: string }>
    /** The same for a removal. Every server takes it, as a part of the address. */
    removes(): { knownSavedAt?: string }
}

/** For the change of what is kept beside a key: it names none, leaves it as it is, and waits for no change of it. */
export const KEEPS_KEY = undefined

/**
 * Makes one change of the key [row], once the one before it has ended. [things] are what it sets, as startChange takes
 * them. [versionLeft] says from the answer which version is stored now: null when it doesn't say, [KEEPS_KEY] when it is
 * the one from before.
 */
export async function changeKey<Answer>(
    token: string,
    row: string,
    things: string[],
    make: (change: KeyChange) => Promise<Answer>,
    versionLeft: ((answer: Answer) => string | null | undefined) | typeof KEEPS_KEY,
): Promise<Answer> {
    const changes: Change = { ...startChange(...things), givesWayAtOnce: true }
    if (versionLeft === KEEPS_KEY) return make({ changes, replaces: async () => ({}), removes: () => ({}) })
    const mine = ofAccount()
    const number = ++begun
    const older = mine.out.get(row)
    let end = () => {}
    const out = new Promise<void>(resolve => { end = resolve })
    mine.out.set(row, out)
    let isSent = false
    // One that is never sent holds up nothing, but what it waits for still does
    void changes.whenReplaced.then(async () => {
        if (older) await endOf(older)
        if (!isSent) end()
    })
    const knownNow = () => ofAccount().known.get(row) ?? (isAbsent(row) ? NO_KEY : null)
    const removes = () => {
        const known = knownNow()
        isSent = true
        // The Mac app settles its keys itself
        return known === null || macBridge() ? {} : { knownSavedAt: known }
    }
    const replaces = async () => {
        const known = knownNow()
        const field = known !== null && await takesKnownSavedAt(token) ? { knownSavedAt: known } : {}
        isSent = true
        return field
    }
    /** Whether a newer change of the key has ended already: what this one says of it is old. */
    const isOld = () => (mine.made.get(row) ?? 0) > number
    try {
        if (older) await endOf(older)
        const answer = await make({ changes, replaces, removes })
        if (!changes.stays()) throw leftThePage()
        ended += 1
        if (isOld()) throw new ChangeReplacedError()
        mine.made.set(row, number)
        const version = versionLeft(answer)
        if (version !== KEEPS_KEY) ofAccount().known.set(row, version)
        return answer
    } catch (error) {
        const mayBeMade = isReplaced(error) ? (error as ChangeReplacedError).mayBeMade : isSent
        if (mayBeMade && changes.stays()) {
            ended += 1
            if (!isOld() && !saysWhatIsStored(error)) ofAccount().known.set(row, null)
        }
        throw error
    } finally {
        end()
        if (mine.out.get(row) === out) mine.out.delete(row)
    }
}

/** Whether the lists that are here show that no key is stored in [row]. */
function isAbsent(row: string): boolean {
    const { known, listed } = ofAccount()
    return !known.has(row) && listed.has(row.slice(0, row.indexOf(':')) as Kind)
}

/** The Mac app settles its keys itself, and an older server refuses a request with a field that it doesn't know. */
async function takesKnownSavedAt(token: string): Promise<boolean> {
    const key = await sealingKey(token)
    return !('local' in key) && key.takesKnownSavedAt === true
}

/** Whether the stored key is the one from before: the server said why it did nothing. Else the change may have been made. */
function saysWhatIsStored(error: unknown): boolean {
    return error instanceof ServerMessageError && error.code !== 'ANSWER_LOST' && outcomeOf(error.status, error.code) !== 'unknown'
}

/** Waits for [older], not past the longest wait, nor once the account leaves the page. */
async function endOf(older: Promise<void>): Promise<void> {
    await new Promise<void>(resolve => {
        const go = () => {
            clearTimeout(timer)
            stayed()
            resolve()
        }
        const timer = setTimeout(go, MOST_WAIT_MS)
        const stayed = onLeave(go)
        void older.then(go)
    })
}

const NOT_REMOVED = 'KEY_CHANGED_NOT_REMOVED'

/** Whether a change was refused because another key was saved, or removed, elsewhere since the page's list came: that list is old. */
export function isKeyChangedMeanwhile(error: unknown): boolean {
    return error instanceof ServerMessageError && ['KEY_CHANGED_MEANWHILE', NOT_REMOVED].includes(error.code ?? '')
}

/** What to say of a change of the key [name], as the page calls it, that failed. */
export function keyChangeErrorText(error: unknown, name: string, fallback: string): string {
    if (isKeyChangedMeanwhile(error)) return i18n.t((error as ServerMessageError).code === NOT_REMOVED ? 'common.keyNotRemoved' : 'common.keyChangedElsewhere', { name })
    return error instanceof Error && error.message ? error.message : fallback
}
