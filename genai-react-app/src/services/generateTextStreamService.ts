import { HttpMethod } from "../constants/http";
import { endpoints } from "../config/endpoints";
import { GenerateTextStreamRequest } from "../models/generateText.models";
import { WebSource } from "../models/conversation.models";
import { ActivityEvent, isActivityEvent } from "@genflowly/component-library";
import { AttachmentRef } from "../models/attachment.models";
import { FetchRetryOptions, fetchWithRetry } from "../utils/apiUtils";
import { needsNetwork } from "../utils/repeatRule";
import { timeReply } from "../observability/sentry";
import { ServerMessage, ServerMessageError, serverMessageOf, serverMessageText, translatedActivity } from '../utils/serverMessage';
import { isHostRefusal } from '../stores/hostRefusalStore';
import { clearPaygoRefusal, recordPaygoRefusal } from '../stores/paygoStore';

/**
 * Vendor failure relayed mid-stream by the proxy ({"t":"err"} chunk, or a {"t":"done","status":"error"} terminal frame).
 * `code` is the frame's server message code, when it carried one; `seq` is the last event of the run that came before
 * it, and is missing when none of the run did.
 */
export class StreamGenerationError extends Error {
    constructor(message?: string, readonly code?: string | null, readonly seq?: number) {
        super(message);
        // A name that survives minification: crash reports drop its text (observability/sentry.ts).
        this.name = "StreamGenerationError";
    }
}

/**
 * The stream ended without ever receiving a {"t":"done"} terminal frame — the
 * connection was cut before the server could say whether generation finished
 * or failed. Treated more leniently than StreamGenerationError: the caller
 * should try to recover the persisted message and only show an error if that
 * also comes up empty, since this is the normal shape of e.g. a backgrounded
 * mobile tab where the server-side generation keeps running to completion.
 */
export class StreamTruncatedError extends Error {}

/** The code of a reply that streamed whole and could not be stored: its text exists on this screen only. */
export const REPLY_NOT_SAVED = "TURN_REPLY_NOT_SAVED";

/** Stop reason of a reply the user stopped; the response card shows a "you stopped" note. */
export const STOP_REASON_CANCELLED = "cancelled";

export interface StreamMetadata {
    conversationId: string | null;
    messageId: string | null;
    responseMessageId: string | null;
    aiVendor: string | null;
    /**
     * Instruction the server actually applied to this turn — the explicit
     * selection, or the customer's default when the request sent none.
     */
    instructionId?: string | null;
    inputTokens: number | null;
    outputTokens: number | null;
    totalTokens: number | null;
    tokensReadFromCache: number | null;
    conversationTitle?: string | null;
}

/** Human-in-the-loop request surfaced by a durable run ({"t":"ai"} frame). */
export interface AwaitingInput {
    type?: string;
    node?: string;
    prompt?: string;
    [k: string]: unknown;
}

/**
 * How fetchWithRetry may send a turn again. Our server knows a repeat by its generationId, and answers it with the reply of
 * the first. The Mac app's own engine doesn't, and opens a chat for the first message of one before it may find itself busy.
 */
export function repeatsOfTurn(url: string, request: { generationId?: string; conversationId?: string | null; testRun?: boolean }): FetchRetryOptions {
    if (request.generationId && needsNetwork(url)) return { safeToRepeat: 'turn' }
    return request.conversationId || request.testRun ? {} : { retryOn: [429] }
}

/** Handlers for the NDJSON chat wire protocol, shared by the live and reattach streams. */
export interface StreamCallbacks {
    onDelta: (chunk: string) => void;
    /**
     * The generation round that just streamed ended in tool calls executed
     * in-graph — its streamed text was a tool-call preamble ("Let me look
     * up…"), not the answer, and a fresh round follows. Discard the text
     * accumulated so far; the preamble stays visible in the activity panel as
     * the round's `reasoning`.
     */
    onContentReset?: () => void;
    /**
     * The vendor's raw finish reason for the turn (end_turn / stop / max_tokens
     * / refusal / content_filter / …). Streamed once, when generation ends —
     * lets the UI always show why it stopped, and a refusal (empty text) isn't
     * a silent blank.
     */
    onStopReason?: (reason: string) => void;
    /** One event of the turn's activity log ({"t":"ac"} frame), for the thinking panel. */
    onActivity?: (event: ActivityEvent) => void;
    onWebSources?: (sources: WebSource[]) => void;
    onGeneratedAttachments?: (attachments: AttachmentRef[]) => void;
    /** A durable run paused for human/client input — render a prompt + reply box. */
    onAwaitingInput?: (payload: AwaitingInput) => void;
    /** `run`: the durable run generating this reply, and how long its turn has been going. */
    onRun?: (runId: string, elapsedMs?: number) => void;
    /** `s` on any frame: the run event it came from, applied. Reattach after it. */
    onSeq?: (seq: number) => void;
}

/** The stream's error frame as the error the response card shows; a PAYGO refusal of the turn made with [token] is also remembered. */
function streamError(message: ServerMessage, token: string | undefined, seq?: unknown): StreamGenerationError {
    recordPaygoRefusal(message, token);
    return new StreamGenerationError(serverMessageText(message, "Generation failed"), message.code, typeof seq === "number" ? seq : undefined);
}

/**
 * The session is over: a 401 that is no host refusal, or a 403 that names no server message
 * code. A 403 that does is the server refusing this turn (a conversation the person can't
 * write to), shown like any other failure.
 */
async function isSessionFailure(response: Response): Promise<boolean> {
    if (response.status === 401) return !isHostRefusal(await serverMessageOf(response));
    return response.status === 403 && !(await serverMessageOf(response))?.code;
}

/**
 * Reads an NDJSON chat stream body ({"t":"c"|"cr"|"sr"|"ac"|"ws"|"ga"|"ai"|"err"|"done"})
 * and dispatches each frame to [cb]. Shared by the live generate-text-stream and
 * the durable-run reattach stream so the frame vocabulary lives in one place. [token] is the one the stream was
 * asked for with.
 */
export async function readNdjsonStream(response: Response, cb: StreamCallbacks, token?: string): Promise<void> {
    const reader = response.body?.getReader();
    if (!reader) {
        throw new Error("Response body is not readable");
    }

    const decoder = new TextDecoder("utf-8");
    let lineBuffer = "";
    let doneFrameReceived = false;

    const processLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
            const msg = JSON.parse(trimmed);
            if (msg.t === "run") {
                if (typeof msg.v === "string" && msg.v) {
                    cb.onRun?.(msg.v, typeof msg.ms === "number" ? msg.ms : undefined);
                }
            }
            else if (msg.t === "c") cb.onDelta(msg.v);
            else if (msg.t === "cr") cb.onContentReset?.();
            else if (msg.t === "sr") {
                if (typeof msg.v === "string" && msg.v) cb.onStopReason?.(msg.v);
            }
            else if (msg.t === "ac") {
                if (isActivityEvent(msg.v)) cb.onActivity?.(translatedActivity(msg.v));
            }
            else if (msg.t === "ws") {
                if (Array.isArray(msg.v) && msg.v.length > 0) cb.onWebSources?.(msg.v);
            }
            else if (msg.t === "ga") {
                // Files built-in tools produced (e.g. generated PDFs). The
                // proxy relays the retrieval-server's snake_case artifact
                // shape verbatim — normalize to the AttachmentRef the rest of
                // the app uses.
                if (Array.isArray(msg.v) && msg.v.length > 0) {
                    const refs: AttachmentRef[] = msg.v
                        .filter((a: any) => a && typeof a === "object")
                        .map((a: any) => ({
                            attachmentId: a.artifact_id ?? a.attachmentId ?? "",
                            s3Key: a.key ?? a.s3Key ?? "",
                            mediaType: a.media_type ?? a.mediaType ?? "application/octet-stream",
                            filename: a.filename ?? undefined,
                            sizeBytes: typeof a.size_bytes === "number" ? a.size_bytes : undefined,
                        }))
                        .filter((r: AttachmentRef) => r.attachmentId);
                    if (refs.length > 0) cb.onGeneratedAttachments?.(refs);
                }
            }
            else if (msg.t === "ai") {
                // A durable run paused on an in-graph interrupt() and needs input.
                if (msg.v && typeof msg.v === "object") cb.onAwaitingInput?.(msg.v as AwaitingInput);
            }
            else if (msg.t === "err") {
                // Vendor failure mid-stream (quota exceeded, key rejected, ...)
                // — the proxy relays the concise reason; surface it so the
                // response card shows what actually happened.
                throw streamError({ error: typeof msg.v === "string" ? msg.v : undefined, code: msg.c, params: msg.p, detail: msg.d }, token, msg.s);
            }
            else if (msg.t === "done") {
                // Terminal frame: the server's definitive word on how the
                // stream ended.
                doneFrameReceived = true;
                if (msg.status === "cancelled") cb.onStopReason?.(STOP_REASON_CANCELLED);
                if (msg.status === "error") {
                    throw streamError({ error: typeof msg.m === "string" ? msg.m : undefined, code: msg.c, params: msg.p, detail: msg.d }, token, msg.s);
                }
            }
            // other types (heartbeat, etc.) are silently ignored
            if (typeof msg.s === "number") cb.onSeq?.(msg.s);
        } catch (e) {
            if (e instanceof StreamGenerationError) throw e;
            // Not JSON. The proxy emits "[Error: <reason>]" as a raw line when
            // generation fails mid-stream — surface it as an error instead of
            // appending it to the generated text.
            const errorMatch = trimmed.match(/^\[Error: ([\s\S]*)\]$/);
            if (errorMatch) {
                throw new StreamGenerationError(errorMatch[1] || 'Stream failed');
            }
            // Other raw content (legacy format) still flows through as text
            cb.onDelta(line);
        }
    };

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            lineBuffer += decoder.decode(value, { stream: true });
            const lines = lineBuffer.split("\n");
            lineBuffer = lines.pop() ?? "";
            for (const line of lines) processLine(line);
        }
        // Flush any remaining partial line
        if (lineBuffer) processLine(lineBuffer);
        if (!doneFrameReceived) {
            // The connection closed before the server's terminal frame
            // arrived — we can't tell "finished" from "cut off mid-response".
            // Callers should attempt recovery before treating this as fatal.
            throw new StreamTruncatedError(
                "Connection to the server was lost before the response finished."
            );
        }
    } catch (error) {
        // Stop aborts the request: the caller finishes the reply as cancelled, nothing is wrong.
        if ((error as { name?: unknown } | null)?.name !== "AbortError") {
            console.error("Error reading stream", error);
        }
        throw error;
    } finally {
        reader.releaseLock();
    }
}

export async function generateTextStream(
    token: string,
    request: GenerateTextStreamRequest,
    onDelta: (chunk: string) => void,
    onMetadata?: (metadata: StreamMetadata) => void,
    onActivity?: (event: ActivityEvent) => void,
    signal?: AbortSignal,
    onWebSources?: (sources: WebSource[]) => void,
    onGeneratedAttachments?: (attachments: AttachmentRef[]) => void,
    onAwaitingInput?: (payload: AwaitingInput) => void,
    onContentReset?: () => void,
    onStopReason?: (reason: string) => void,
    resume?: Pick<StreamCallbacks, "onRun" | "onSeq">
): Promise<void> {
    return timeReply(request.aiConfig, async (timing) => {
        const response = await fetchWithRetry(endpoints.generateTextStream, {
            method: HttpMethod.POST,
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(request),
            signal,
            // The reply card shows a refusal of the turn; no notice beside it.
            notice: false,
            ...repeatsOfTurn(endpoints.generateTextStream, request),
        });

        if (await isSessionFailure(response)) {
            const err: any = new Error('Session expired')
            err.error = 'login_required'
            throw err
        }

        if (!response.ok) {
            // The proxy returns {"error": "<reason>"} on failures — surface the
            // real reason instead of a generic status line when it's available
            let reason = '';
            let code: unknown;
            let params: Record<string, string> | undefined;
            let paygoRefusal = false;
            try {
                const body = await response.text();
                try {
                    const parsed = JSON.parse(body);
                    reason = serverMessageText(parsed);
                    code = parsed?.code;
                    params = parsed?.params ?? undefined;
                    paygoRefusal = recordPaygoRefusal(parsed, token);
                } catch {
                    reason = body;
                }
            } catch {
                // Body unreadable — fall back to status text only
            }
            reason = (reason || '').trim();
            const coded = typeof code === 'string' ? code : undefined;
            // Written for the person who sent it, so it needs no status code.
            const asWritten = code === 'CONTENT_BLOCKED' || code === 'MESSAGE_CONTENT_BLOCKED' || code === 'GENERATION_MESSAGE_TOO_LONG' || paygoRefusal || isHostRefusal({ code: coded });
            if (asWritten && reason) throw new ServerMessageError(reason, response.status, coded, params);
            throw new ServerMessageError(
                reason
                    ? `${reason} (HTTP ${response.status})`
                    : `Text generation failed: ${response.status} ${response.statusText}`,
                response.status, coded, params,
            );
        }

        clearPaygoRefusal();
        const conversationId = response.headers.get("X-Conversation-Id");
        const messageId = response.headers.get("X-Message-Id");
        const responseMessageId = response.headers.get("X-Response-Message-Id");
        const aiVendor = response.headers.get("X-Ai-Vendor");
        const instructionId = response.headers.get("X-Instruction-Id");

        // Call onMetadata immediately with header-based fields (tokens arrive later via sentinel)
        if (onMetadata) {
            onMetadata({
                conversationId,
                messageId,
                responseMessageId,
                aiVendor,
                instructionId,
                inputTokens: null,
                outputTokens: null,
                totalTokens: null,
                tokensReadFromCache: null,
            });
        }

        await readNdjsonStream(response, {
            onDelta: (chunk) => {
                timing.firstToken();
                onDelta(chunk);
            },
            onContentReset,
            onStopReason,
            onActivity,
            onWebSources,
            onGeneratedAttachments,
            onAwaitingInput,
            ...resume,
        }, token);
    });
}
