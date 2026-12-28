
import { isPaygoRefusal } from '../stores/paygoStore'
import { isHostRefusal, recordHostRefusal, saysOutcome } from '../stores/hostRefusalStore'
import { noteNetworkFailure, whenReachable } from '../stores/connectivityStore'
import { noteLostChange } from '../stores/engineStore'
import { refreshShown } from '../queryClient'
import { Change, ChangeReplacedError } from './changeOrder'
import { cannotLeave, isRead, noteUnknownEnd, outcomeOf, SafeChange } from './repeatRule'
import { ServerMessage, serverMessageOf, serverMessageText } from './serverMessage'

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
    /** True for a change the page makes by itself (a read mark, a title): the person isn't told that it wasn't done. */
    background?: boolean;
    /**
     * Asks the server what it holds once this change's own answer is lost: that answer when the change was done, null
     * when it wasn't or nothing tells. Only with null does the person hear that it may have been done.
     */
    readBack?: () => Promise<unknown>;
    /** The change that this call makes. It isn't sent, or sent again, once a newer one of the same thing has begun: a ChangeReplacedError. */
    changes?: Change;
}

const DEFAULT_RETRIES = 3;
const DEFAULT_BACKOFF = 1000;
const DEFAULT_RETRY_ON = [429, 500, 502, 503, 504];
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
 */
function tellsPerson(code: string | null | undefined, method: string | undefined, notice: boolean | 'outcome', background: boolean): boolean {
    if (!saysOutcome(code)) return notice === true
    return !isRead(method) && !background && (!!notice || code === 'ACCOUNT_CHANGED')
}

/**
 * The answer for a change whose own never came, or says nothing of what was done: ANSWER_LOST, with the params of the
 * failure (its request id).
 */
function answerLost(status: number, message: ServerMessage | null): Response {
    const said = { code: 'ANSWER_LOST', params: message?.params ?? undefined }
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

/**
 * fetch, sent again after a failure that a moment may mend, with exponential backoff: a read, a change named in
 * [FetchRetryOptions.safeToRepeat], and any change the server did nothing of (repeatRule). Another change with no
 * answer, or one that says nothing of what was done, is ANSWER_LOST: the person hears that it may have been done, and
 * what the page shows is asked for again. A failed answer that such a try came before is marked so (endsUnknown).
 * Nothing is sent again over a newer change of the same thing ([FetchRetryOptions.changes]).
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
        ...fetchOptions
    } = options;
    const repeatable = isRead(fetchOptions.method) || !!safeToRepeat;

    const found = async (): Promise<Response | null> => {
        const held = await readBack?.().catch(() => null);
        return held ? new Response(JSON.stringify(held), { status: 200, headers: { 'Content-Type': 'application/json' } }) : null;
    };

    const lost = async (status: number, message: ServerMessage | null, unreachable: boolean): Promise<Response> => {
        const done = await found();
        if (done) return done;
        if (tellsPerson('ANSWER_LOST', fetchOptions.method, notice, background)) {
            recordHostRefusal({ code: 'ANSWER_LOST' });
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

    while (attempt <= retries) {
        if (changes && !changes.isNewest()) throw new ChangeReplacedError();
        const unsent = cannotLeave(url);
        try {
            const response = await fetch(url, fetchOptions);

            if (response.ok) {
                return response;
            }

            // A host's refusal (the Mac app's facade) goes back at once, classified for the
            // notice; a starting engine, which has done nothing of the call, is waited for once,
            // as long as it asks, unless the caller wants no repeat.
            const message = await serverMessageOf(response);
            // The Mac app got no answer from the cloud: as a lost connection here.
            const cutOff = message?.code === 'ANSWER_LOST';
            const outcome = outcomeOf(response.status, message?.code);
            if (cutOff || outcome === 'unknown') unknownEnd = true;
            if (cutOff && (!repeatable || attempt === retries)) return lost(response.status, message, true);
            if (!cutOff && isHostRefusal(message)) {
                if (message?.code === 'ENGINE_STARTING' && retries > 0 && !waitedForEngine && !fetchOptions.signal?.aborted) {
                    waitedForEngine = true;
                    await new Promise(resolve => setTimeout(resolve, retryAfterMs(response, message)));
                    continue;
                }
                if (message?.code === 'ENGINE_STOPPED') {
                    noteLostChange();
                    const done = await found();
                    if (done) return done;
                }
                if (tellsPerson(message?.code, fetchOptions.method, notice, background)) recordHostRefusal(message);
                return last(response);
            }

            if (!repeatable && outcome === 'unknown') return lost(response.status, message, false);

            // check if status is in retryOn list
            if ((repeatable || outcome !== 'said') && retryOn.includes(response.status)) {
                if (attempt < retries && !isPaygoRefusalResponse(response, message)) {
                    const delay = backoff * Math.pow(2, attempt);
                    console.warn(`Request failed with status ${response.status}. Retrying in ${delay}ms (Attempt ${attempt + 1}/${retries})...`);
                    await new Promise(resolve => setTimeout(resolve, delay));
                    attempt++;
                    continue;
                }
            }

            // If not retryable or retries exhausted, return response (caller handles error)
            return last(response);

        } catch (error) {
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
            const sent = !(unsent && cannotLeave(url));
            if (sent) unknownEnd = true;
            if (!repeatable && sent) return lost(NO_ANSWER_STATUS, null, true);
            if (attempt < retries) {
                const delay = backoff * Math.pow(2, attempt);
                console.warn(`Request failed with network error. Retrying in ${delay}ms (Attempt ${attempt + 1}/${retries})...`, error);
                await new Promise(resolve => setTimeout(resolve, delay));
                attempt++;
                continue;
            }
            throw error;
        }
    }

    throw new Error('Unreachable code reached in fetchWithRetry');
}
