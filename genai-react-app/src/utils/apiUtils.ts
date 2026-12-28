
import { isPaygoRefusal } from '../stores/paygoStore'
import { isHostRefusal, recordHostRefusal, saysOutcome } from '../stores/hostRefusalStore'
import { noteNetworkFailure } from '../stores/connectivityStore'
import { noteLostChange } from '../stores/engineStore'
import { ServerMessage, serverMessageOf } from './serverMessage'
// In place of the browser's: the answer to a call for an account that has left the page is dropped there
import { accountFetch as fetch, hasLeftPage, tokenOf } from './accountFetch'

export interface FetchRetryOptions extends RequestInit {
    retries?: number;
    backoff?: number; // Initial backoff in ms
    retryOn?: number[]; // status codes to retry on
    /** False when the caller shows a host's refusal where it happened (a reply card): no notice then. */
    notice?: boolean;
    /** True for a change the page makes by itself (a read mark, a title): the person isn't told that it wasn't done. */
    background?: boolean;
}

const DEFAULT_RETRIES = 3;
const DEFAULT_BACKOFF = 1000;
const DEFAULT_RETRY_ON = [429, 500, 502, 503, 504];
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
function tellsPerson(code: string | null | undefined, call: RequestInit, notice: boolean, background: boolean): boolean {
    if (!saysOutcome(code)) return notice && !hasLeftPage(tokenOf(call))
    const reads = !call.method || call.method === 'GET' || call.method === 'HEAD'
    return !reads && !background && (notice || code === 'ACCOUNT_CHANGED')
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
 * Wrapper around fetch that implements exponential backoff retry logic.
 */
export async function fetchWithRetry(url: string, options: FetchRetryOptions = {}): Promise<Response> {
    const {
        retries = DEFAULT_RETRIES,
        backoff = DEFAULT_BACKOFF,
        retryOn = DEFAULT_RETRY_ON,
        notice = true,
        background = false,
        ...fetchOptions
    } = options;

    let attempt = 0;
    let waitedForEngine = false;

    while (attempt <= retries) {
        try {
            const response = await fetch(url, fetchOptions);

            if (response.ok) {
                return response;
            }

            // A host's refusal (the Mac app's facade) goes back at once, classified for the
            // notice; a starting engine, which has done nothing of the call, is waited for once,
            // as long as it asks, unless the caller wants no repeat.
            const message = await serverMessageOf(response);
            if (isHostRefusal(message)) {
                if (message?.code === 'ENGINE_STARTING' && retries > 0 && !waitedForEngine && !fetchOptions.signal?.aborted) {
                    waitedForEngine = true;
                    await new Promise(resolve => setTimeout(resolve, retryAfterMs(response, message)));
                    continue;
                }
                if (message?.code === 'ENGINE_STOPPED') noteLostChange();
                if (tellsPerson(message?.code, fetchOptions, notice, background)) recordHostRefusal(message);
                return response;
            }

            // check if status is in retryOn list
            if (retryOn.includes(response.status)) {
                if (attempt < retries && !isPaygoRefusalResponse(response, message)) {
                    const delay = backoff * Math.pow(2, attempt);
                    console.warn(`Request failed with status ${response.status}. Retrying in ${delay}ms (Attempt ${attempt + 1}/${retries})...`);
                    await new Promise(resolve => setTimeout(resolve, delay));
                    attempt++;
                    continue;
                }
            }

            // If not retryable or retries exhausted, return response (caller handles error)
            return response;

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
