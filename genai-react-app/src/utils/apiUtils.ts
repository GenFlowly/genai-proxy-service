
import { isPaygoRefusal } from '../stores/paygoStore'
import { isHostRefusal, recordHostRefusal, recordLeftChange, saysOutcome } from '../stores/hostRefusalStore'
import { noteNetworkFailure, whenReachable } from '../stores/connectivityStore'
import { noteLostChange } from '../stores/engineStore'
import { refreshShown } from '../queryClient'
import { Access, noteAccessCall, olderAccessCalls } from './accessCalls'
import { Change, ChangeReplacedError } from './changeOrder'
import { cannotLeave, isRead, noteUnknownEnd, outcomeOf, SafeChange } from './repeatRule'
import { ServerMessage, serverMessageOf, serverMessageText } from './serverMessage'
import { isHostToken } from './macBridge'
// In place of the browser's: the answer to a call for an account that has left the page is dropped there
import { accountFetch as fetch, hasLeftPage, leftThePage, sameStay, tokenOf } from './accountFetch'

export interface FetchRetryOptions extends RequestInit {
    retries?: number;
    backoff?: number; // Initial backoff in ms
    retryOn?: number[]; // status codes to retry on
    /** The entry of the list of changes (repeatRule) that this call is, when it may be sent again after any failure. */
    safeToRepeat?: SafeChange;
    /**
     * False when the caller shows a refusal where it happened (a reply card): no notice then. 'outcome' leaves out all
     * but what became of a change, for a caller with words of its own for the rest.
     */
    notice?: boolean | 'outcome';
    /** True for a change the page makes by itself (a read mark, a title), or a POST that changes nothing (a check, a preview): the person isn't told that it wasn't done. */
    background?: boolean;
    /**
     * Asks the server what it holds once this change's own answer is lost: that answer when the change was done, null
     * when it wasn't or nothing tells. Only with null does the person hear that it may have been done.
     */
    readBack?: () => Promise<unknown>;
    /** The change that this call makes. It isn't sent, or sent again, once a newer one of the same thing has begun: a ChangeReplacedError. */
    changes?: Change;
    /** The access to an item that this change sets (accessChange): it waits for the answers to older ones of the same access. */
    access?: Access;
}

const DEFAULT_RETRIES = 3;
const DEFAULT_BACKOFF = 1000;
const DEFAULT_RETRY_ON = [429, 500, 502, 503, 504];
/** An answer that a try within seconds won't change: a search that failed, or that has no index yet. The person asks again. */
const ASKED_ONCE: readonly string[] = ['SEARCH_UNAVAILABLE'];
const LOST = { code: 'ANSWER_LOST' };
/** A host's refusals that leave open what became of a change: its engine stopped with it, or our cloud was out of reach at some point of it. */
const OPEN_ENDS: readonly string[] = ['ENGINE_STOPPED', 'OFFLINE'];
/** The status of an ANSWER_LOST with no answer behind it. */
const NO_ANSWER_STATUS = 502;
/** The longest an ENGINE_STARTING answer's Retry-After is waited for; the engine toast covers a longer start. */
const MAX_ENGINE_WAIT_MS = 10_000;

/**
 * A 429 at a FREE cap or a 503 with no AI provider for the plan: retrying
 * within seconds can't change the answer, so it goes back to the caller at once.
 */
function isPaygoRefusalResponse(response: Response, message: ServerMessage | null): boolean {
    if (response.status !== 429 && response.status !== 503) return false
    return isPaygoRefusal(message)
}

/**
 * Whether the person gets a notice of a host's refusal. What became of a change is told for each one the person asked
 * for; also where the caller would show it (notice: false) when its account, and with it that place, is off the page.
 * Any other refusal of an account that has left is nothing to the one on the page.
 */
function tellsPerson(code: string | null | undefined, call: RequestInit, notice: boolean | 'outcome', background: boolean): boolean {
    if (!saysOutcome(code)) return notice === true && !hasLeftPage(tokenOf(call))
    return !isRead(call.method) && !background && (!!notice || code === 'ACCOUNT_CHANGED')
}

/**
 * The answer for a change whose own never came, or says nothing of what was done: ANSWER_LOST, with the params of the
 * failure (its request id).
 */
function answerLost(status: number, message: ServerMessage | null): Response {
    const said = { ...LOST, params: message?.params ?? undefined }
    return new Response(JSON.stringify({ ...said, error: serverMessageText(said) }), {
        status, headers: { 'Content-Type': 'application/json' },
    })
}

/** How long an ENGINE_STARTING answer asks to wait: its Retry-After (seconds or a date), else its `retryAfterMs`. */
export function retryAfterMs(response: Response, message: ServerMessage | null): number {
    const header = response.headers?.get?.('Retry-After')
    let wait = NaN
    if (header) {
        wait = /^\d+(\.\d+)?$/.test(header.trim()) ? Number(header) * 1000 : Date.parse(header) - Date.now()
    }
    if (!Number.isFinite(wait)) wait = Number(message?.params?.retryAfterMs)
    if (!Number.isFinite(wait)) wait = DEFAULT_BACKOFF
    return Math.min(Math.max(wait, 0), MAX_ENGINE_WAIT_MS)
}

/** Waits for the next try, or until a newer change has taken the place of one that gives way at once. */
async function pause(ms: number, changes?: Change): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const waited = new Promise<void>(resolve => { timer = setTimeout(resolve, ms) })
    await (changes?.givesWayAtOnce ? Promise.race([waited, changes.whenReplaced]) : waited)
    clearTimeout(timer)
}

/**
 * fetch, sent again after a failure that a moment may mend, with exponential backoff: a read, a change named in
 * [FetchRetryOptions.safeToRepeat], and any change the server did nothing of (repeatRule). Another change with no
 * answer, or one that says nothing of what was done, is ANSWER_LOST: the person hears that it may have been done, and
 * what the page shows is asked for again. A failed answer that such a try came before is marked so (endsUnknown).
 * Nothing is sent again over a newer change of the same thing ([FetchRetryOptions.changes]), nor for an account that has
 * left the page meanwhile: that call ends as an aborted one, and whoever is on the page is told of the change.
 */
export async function fetchWithRetry(url: string, options: FetchRetryOptions = {}): Promise<Response> {
    const {
        retries = DEFAULT_RETRIES,
        backoff = DEFAULT_BACKOFF,
        retryOn = DEFAULT_RETRY_ON,
        safeToRepeat,
        notice = true,
        background = false,
        readBack,
        changes,
        access,
        ...fetchOptions
    } = options;
    const repeatable = isRead(fetchOptions.method) || !!safeToRepeat;
    /** Whether a change with no answer is told as lost: one whose last repeat is used up is, when its caller looks for what became of it. */
    const endsLost = () => !repeatable || (safeToRepeat === 'turn' && attempt === retries);

    const token = tokenOf(fetchOptions);
    const stays = changes?.stays ?? sameStay();
    /** Whether the account the call is for is off the page, or was meanwhile. */
    const left = () => !stays() || hasLeftPage(token);

    const found = async (): Promise<Response | null> => {
        if (left()) return null;
        const held = await readBack?.().catch(() => null);
        return held ? new Response(JSON.stringify(held), { status: 200, headers: { 'Content-Type': 'application/json' } }) : null;
    };

    const lost = async (status: number, message: ServerMessage | null, unreachable: boolean): Promise<Response> => {
        const done = await found();
        if (done) return done;
        tell(LOST);
        if (tellsPerson(LOST.code, fetchOptions, notice, background)) {
            if (unreachable) void whenReachable().then(refreshShown);
            else refreshShown();
        }
        return answerLost(status, message);
    };

    let attempt = 0;
    let waitedForEngine = false;
    // A try ended without a word of what was done of it.
    let unknownEnd = false;
    const last = (response: Response): Response => unknownEnd ? noteUnknownEnd(response) : response;

    /**
     * The page tells its person of a failure that goes back to it. A change whose account has left it is the app's to
     * tell: each one of a host's account, and in a browser one that is [dropped], which goes back to nobody.
     */
    const tell = (message: ServerMessage | null, dropped = false) => {
        const appTells = !isRead(fetchOptions.method) && !background && (isHostToken(token) ? left() : dropped);
        if (appTells && (unknownEnd || message?.code !== 'ACCOUNT_CHANGED')) recordLeftChange(unknownEnd);
        else if (tellsPerson(message?.code, fetchOptions, notice, background)) recordHostRefusal(message);
    };

    while (attempt <= retries) {
        if (access && changes?.isNewest()) await olderAccessCalls(token, access);
        if (changes && !changes.isNewest()) throw new ChangeReplacedError(unknownEnd);
        if (!stays() || (hasLeftPage(token) && (attempt > 0 || waitedForEngine))) {
            if (!fetchOptions.signal?.aborted) tell(unknownEnd ? LOST : null, true);
            throw leftThePage();
        }
        const unsent = cannotLeave(url);
        const ended = access && noteAccessCall(token, access);
        try {
            const response = await fetch(url, fetchOptions);

            if (response.ok) {
                ended?.(true);
                return response;
            }

            // A host's refusal (the Mac app's facade) goes back at once, classified for the
            // notice; a starting engine, which has done nothing of the call, is waited for once,
            // as long as it asks, unless the caller wants no repeat.
            const message = await serverMessageOf(response);
            // The Mac app got no answer from the cloud: as a lost connection here.
            const cutOff = message?.code === LOST.code;
            const outcome = outcomeOf(response.status, message?.code);
            const isOpen = cutOff || OPEN_ENDS.includes(message?.code ?? '');
            if (isOpen || outcome === 'unknown') unknownEnd = true;
            // A gateway's answer says nothing of the server behind it; with a 500 the server itself is done.
            ended?.(!isOpen && (outcome !== 'unknown' || response.status === 500));
            if (cutOff && (!repeatable || attempt === retries)) return lost(response.status, message, true);
            if (!cutOff && isHostRefusal(message)) {
                if (message?.code === 'ENGINE_STARTING' && retries > 0 && !waitedForEngine && !fetchOptions.signal?.aborted) {
                    waitedForEngine = true;
                    await pause(retryAfterMs(response, message), changes);
                    continue;
                }
                if (message?.code === 'ENGINE_STOPPED') {
                    noteLostChange();
                    const done = await found();
                    if (done) return done;
                }
                tell(message);
                return last(response);
            }

            if (endsLost() && outcome === 'unknown') return lost(response.status, message, false);

            // check if status is in retryOn list
            if ((repeatable || outcome !== 'said') && retryOn.includes(response.status)) {
                if (attempt < retries && !isPaygoRefusalResponse(response, message) && !ASKED_ONCE.includes(message?.code ?? '')) {
                    const delay = backoff * Math.pow(2, attempt);
                    console.warn(`Request failed with status ${response.status}. Retrying in ${delay}ms (Attempt ${attempt + 1}/${retries})...`);
                    await pause(delay, changes);
                    attempt++;
                    continue;
                }
            }

            // If not retryable or retries exhausted, return response (caller handles error)
            tell(message);
            return last(response);

        } catch (error) {
            const sent = !(unsent && cannotLeave(url));
            ended?.(!sent);
            // A deliberate abort (user hit Stop) must surface immediately —
            // re-issuing the request would restart the very work being stopped.
            if (
                (error as DOMException)?.name === 'AbortError' ||
                (fetchOptions.signal as AbortSignal | undefined)?.aborted
            ) {
                throw error
            }
            // Network errors (fetch throws) are also candidates for retry; the connection is checked
            if (attempt === 0) noteNetworkFailure();
            if (sent) unknownEnd = true;
            if (endsLost() && (sent || unknownEnd)) return lost(NO_ANSWER_STATUS, null, true);
            if (attempt < retries) {
                const delay = backoff * Math.pow(2, attempt);
                console.warn(`Request failed with network error. Retrying in ${delay}ms (Attempt ${attempt + 1}/${retries})...`, error);
                await pause(delay, changes);
                attempt++;
                continue;
            }
            tell(null);
            throw error;
        }
    }

    throw new Error('Unreachable code reached in fetchWithRetry');
}
