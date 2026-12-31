import i18n from '../i18n'
import { recordLeftChange } from '../stores/hostRefusalStore'
import { leftThePage, sameStay } from './accountFetch'

/**
 * Which change of a thing (one setting, one person's access to an item) is the newest that this page has begun. A
 * failed one that waits to be sent again must not undo a newer one (UA-851).
 */
export interface Change {
    /** False from the moment a newer change of any of its things begins. */
    isNewest(): boolean
    /** Its things that a newer change has begun with since. */
    replaced(): string[]
    /** Resolves once a newer change of any of its things has begun. */
    whenReplaced: Promise<void>
    /** Whether a wait for its next try ends with that, as the newer one waits for it. Else it gives way at its turn. */
    givesWayAtOnce?: boolean
    /** Whether the account it began for has been on the page ever since. Nothing of it is sent for one that left. */
    stays(): boolean
}

/** Of the account on the page: another one's change of the same thing is a change of something else. */
let newest = new Map<string, Change & { giveWay: () => void }>()
let isTheirs = sameStay()

/** Begins a change of [things]. Every change that sets, gives or takes away the same thing names it the same way. */
export function startChange(...things: string[]): Change {
    if (!isTheirs()) {
        newest = new Map()
        isTheirs = sameStay()
    }
    const mine = newest
    let giveWay = () => {}
    const whenReplaced = new Promise<void>(resolve => { giveWay = resolve })
    const change = {
        isNewest: () => change.replaced().length === 0,
        replaced: (): string[] => things.filter(thing => mine.get(thing) !== change),
        stays: isTheirs,
        whenReplaced,
        giveWay,
    }
    const older = things.map(thing => mine.get(thing))
    things.forEach(thing => mine.set(thing, change))
    older.forEach(replaced => replaced?.giveWay())
    return change
}

/** A change that wasn't sent (again) because a newer one of the same thing has begun: that one decides, and says how it went. */
export class ChangeReplacedError extends Error {
    readonly code = 'CHANGE_REPLACED'

    /** [mayBeMade]: a try of it had ended without a word of what was done. */
    constructor(readonly mayBeMade = false) {
        super(i18n.t('common.changeReplaced'))
        this.name = 'ChangeReplacedError'
    }
}

export function isReplaced(error: unknown): boolean {
    return (error as { code?: string } | null)?.code === 'CHANGE_REPLACED'
}

/** One person's access to an item. The Library is a person here too: its id is PUBLIC. */
export const accessOf = (kind: 'conversation' | 'instruction' | 'part', itemId: string, customerId: string) => `access:${kind}:${itemId}:${customerId}`

export const preferenceOf = (field: string) => `preference:${field}`

/** The agent chosen for a type of request. */
export const agentFor = (requestType: string) => `agent-for:${requestType}`

/** The model settings of a provider: its own page sets one, the sidebar all of them at once. */
export const modelOf = (vendor: string) => `model:${vendor}`

/**
 * A save of all the models that wasn't sent (again) because the page of [vendor] set its own since. The server takes
 * them only together, and no newer change sets the others: they may not be saved.
 */
export class ModelsGaveWayError extends ChangeReplacedError {
    constructor(readonly vendor: string) {
        super()
        this.name = 'ModelsGaveWayError'
    }
}

export interface ChangeStep {
    thing: string
    make: () => Promise<void>
}

/**
 * Makes several changes one after another, only the last one of each thing. All of them begin now: one whose thing is
 * changed again meanwhile, also before its turn, is left to that newer change. One that fails ends it, unless
 * [onFailure] takes the error. Once the account has left the page, none of the rest is made. Answers whether any was left
 * to a newer change.
 */
export async function changeEach<Step extends ChangeStep>(
    steps: readonly Step[],
    onFailure: (error: unknown, step: Step) => void = error => { throw error }
): Promise<boolean> {
    const last = new Map(steps.map(step => [step.thing, step]))
    const begun = steps.filter(step => last.get(step.thing) === step).map(step => ({ change: startChange(step.thing), step }))
    let gaveWay = false
    for (const { change, step } of begun) {
        if (!change.isNewest()) {
            gaveWay = true
            continue
        }
        if (!change.stays()) {
            recordLeftChange(false)
            throw leftThePage()
        }
        try {
            await step.make()
        } catch (error) {
            if (isReplaced(error)) gaveWay = true
            else onFailure(error, step)
        }
    }
    return gaveWay
}
