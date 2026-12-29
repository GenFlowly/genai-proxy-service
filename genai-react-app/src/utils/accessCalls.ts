import { onLeave } from './accountFetch'
import { accessOf, Change, startChange } from './changeOrder'
import { isHostToken } from './macBridge'

/** One person's access to an item, as a change sets it: the role it gives, or null for none. */
export interface Access {
    thing: string
    gives: 'VIEW' | 'EDIT' | null
}

/** A call that sets an access, from the moment it goes out until the server is done with it. */
interface AccessCall extends Access {
    account: string
    sentAt: number
    /** Whether its answer may still come. */
    isOut: boolean
    /** Resolves once its answer came, or none will. */
    ended: Promise<void>
}

/** The longest that a change waits for the answer to an older one, from the moment that one went out. */
const MOST_WAIT_MS = 30_000
/** How long the server may still make a change that got no answer. */
const AT_WORK_MS = 120_000

const calls = new Set<AccessCall>()

/** A browser's token is renewed, and its page has one account only: signing out ends the page. */
const accountOf = (token: string) => isHostToken(token) ? token : ''

function olderCalls(token: string, thing: string): AccessCall[] {
    calls.forEach(call => {
        if (!call.isOut && Date.now() - call.sentAt >= AT_WORK_MS) calls.delete(call)
    })
    return Array.from(calls).filter(call => call.account === accountOf(token) && call.thing === thing)
}

/** For fetchWithRetry: a change of [customerId]'s access to an item, sent once the older ones of the same access have their answers. */
export function accessChange(
    kind: 'conversation' | 'instruction' | 'part', itemId: string, customerId: string, gives: Access['gives'],
): { changes: Change; access: Access } {
    const thing = accessOf(kind, itemId, customerId)
    return { changes: startChange(thing), access: { thing, gives } }
}

/** Notes a call that goes out. The function it gives takes, at its end, whether the server is done with it. */
export function noteAccessCall(token: string, access: Access): (isDone: boolean) => void {
    let end = () => { }
    const call: AccessCall = { ...access, account: accountOf(token), sentAt: Date.now(), isOut: true, ended: new Promise(resolve => { end = resolve }) }
    calls.add(call)
    return isDone => {
        call.isOut = false
        if (isDone) calls.delete(call)
        end()
    }
}

/** Waits for the answers to the calls that are out for the same access: not past [MOST_WAIT_MS], nor once the account leaves the page. */
export async function olderAccessCalls(token: string, { thing }: Access): Promise<void> {
    const older = olderCalls(token, thing).filter(call => call.isOut)
    const left = Math.max(0, ...older.map(call => call.sentAt + MOST_WAIT_MS - Date.now()))
    if (left === 0) return
    await new Promise<void>(resolve => {
        const go = () => {
            clearTimeout(timer)
            stayed()
            resolve()
        }
        const timer = setTimeout(go, left)
        const stayed = onLeave(go)
        void Promise.all(older.map(call => call.ended)).then(go)
    })
}

/** Whether the server may still make an older change of the same access, which got no answer, and with it undo what [access] sets. */
export function mayBeUndone(token: string, { thing, gives }: Access): boolean {
    return olderCalls(token, thing).some(call => call.gives !== gives)
}
