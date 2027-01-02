import { moderationErrorFrom } from './moderationService';
import { fetchWithRetry } from "../utils/apiUtils";
import { endpoints } from '../config/endpoints';
import { HttpMethod } from '../constants/http';
import { ConversationTurn, LearnedFact, MessageSender, ModelUsageShare, OlderTurns, OutlineTurn, ReplyMessage, VendorUsage, WebSource } from '../models/conversation.models';
import { ActivityEvent, isActivityEvent } from '@genflowly/component-library';
import { AttachmentRef } from '../models/attachment.models';
import { AIVendor } from '../constants/vendors';
import { SearchUserResponse } from '../models/user.models';
import { Space } from '../models/conversationHistory.models';
import { parseServerDate } from '../utils/timeUtils';
import { ServerMessage, serverMessageText, translatedActivity, serverMessageErrorFrom } from '../utils/serverMessage';
import i18n from '../i18n';
import { accessChange } from '../utils/accessCalls';

export type ConversationRole = 'OWNER' | 'EDIT' | 'VIEW';

/** Messages asked for in one page of a chat; the server sends whole turns, so a page can hold fewer. */
export const PAGE_MESSAGES = 50;

/** The turns one page of an outline holds: the server's most. */
const OUTLINE_PAGE_TURNS = 200;

// Backend types matching Kotlin data classes
interface BackendPrompt {
    instructionId: string;
    instructionVersion: string;
    prompt: string;
    attachments?: AttachmentRef[];
}

interface BackendResponse {
    text: string | null;
    aiVendor: string | null;
    model?: string | null;
    conversationId: string | null;
    messageId: string | null;
    /** True while a durable run is still generating this response (empty text,
     *  no usage yet) — surfaced so the client can render the in-flight card and
     *  reattach by this deterministic messageId. */
    inFlight?: boolean;
    /** For an in-flight placeholder: the durable run to reattach to for this
     *  response (one per vendor in a multi-vendor turn). */
    runId?: string | null;
    inputTokens?: number | null;
    outputTokens?: number | null;
    totalTokens?: number | null;
    tokensReadFromCache?: number | null;
    costUsd?: number | null;
    /** The reply split by model when it ran on more than one; the totals above stay the whole turn's */
    usageByModel?: ModelUsageShare[] | null;
    /** Vendor's raw finish reason for the turn (end_turn / max_tokens / refusal / …) */
    stopReason?: string | null;
    /** How the turn failed, when it did: the message its stream's error carried */
    error?: ServerMessage | null;
    /** The turn's activity log (the "ac" events), as persisted with the message */
    activity?: ActivityEvent[] | null;
    webSources?: WebSource[] | null;
    /** Files built-in tools produced during the turn (e.g. generated PDFs) */
    generatedAttachments?: AttachmentRef[] | null;
    /** Facts memory extraction learned from this exchange; null = unknown/pending */
    learnedFacts?: LearnedFact[] | null;
}

interface BackendPromptAndResponse {
    prompt: BackendPrompt;
    responses?: BackendResponse[];
    /** ISO-8601 createdAt of the user message that carried this prompt */
    promptCreatedAt?: string | null;
    /** Author of the user message (customerId + display name/picture) */
    sender?: MessageSender | null;
    /** The user message's own id — carried onto each response below as previousMessageId, for Regenerate to target. */
    promptMessageId?: string | null;
}

/** What lies before the page; absent when nothing does, and from a server that sends a chat whole. */
interface BackendOlder {
    cursor: string;
    turns: number;
    usage?: VendorUsage[] | null;
    /** The last instruction the viewer used in those turns. */
    instruction?: { instructionId: string; instructionVersion: string } | null;
}

interface BackendGetConversationResponse {
    promptAndResponseList: BackendPromptAndResponse[];
    title?: string | null;
    role?: ConversationRole;
    /** Durable run currently generating this conversation's reply, if any. */
    pendingRunId?: string | null;
    space?: Space | null;
    /** A build conversation asked for outside the Mac app: title and space only, no messages. */
    contentWithheld?: boolean | null;
    older?: BackendOlder | null;
}

/** An in-flight durable run to reattach to on reload, and the response message it feeds. */
export interface PendingRunRef {
    messageId: string;
    runId: string;
}

export interface GetConversationResponse {
    conversationId: string;
    blocks: ConversationTurn[];
    /** What lies before these turns; null when they are the whole chat, or its start. */
    older: OlderTurns | null;
    title?: string | null;
    instructionId?: string | null;
    role: ConversationRole;
    /** Set when a durable run is mid-flight — the client reattaches to its stream.
     *  Kept for back-compat; prefer `pendingRuns` (one per vendor). */
    pendingRunId?: string | null;
    /** Every in-flight run for the latest turn — one per vendor. The client
     *  reattaches to each, feeding its own response card. */
    pendingRuns?: PendingRunRef[];
    /** Chat or Build; a server that predates spaces sends none, which is chat. */
    space?: Space;
    /** The server kept the messages back: a build conversation opened outside the Mac app. */
    contentWithheld?: boolean;
}

async function readChat(token: string, url: string): Promise<unknown> {
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
    };

    if (token) {
        headers['Authorization'] = `Bearer ${token}`;
    }

    const response = await fetchWithRetry(url, { // Changed to fetchWithRetry
        method: 'GET',
        headers,
    });

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Failed to fetch conversation')
    }

    return response.json();
}

/**
 * Every turn of a chat as one line, oldest first, asked for page by page; null from a server that has
 * no such view and answers with the chat itself.
 */
export async function getConversationOutline(token: string, conversationId: string): Promise<OutlineTurn[] | null> {
    const pages: OutlineTurn[][] = [];
    let older: Pick<OlderTurns, 'cursor' | 'turns'> | null = null;
    do {
        const before: number = older?.turns ?? Infinity;
        const data = await readChat(token, endpoints.getConversationOutline(conversationId, OUTLINE_PAGE_TURNS, older?.cursor)) as
            { turns?: OutlineTurn[] | null; older?: Pick<OlderTurns, 'cursor' | 'turns'> | null };
        if (!Array.isArray(data.turns)) return null;
        pages.unshift(data.turns);
        older = data.older ?? null;
        // A page that leads no further back would be asked for again and again
        if (older && older.turns >= before) throw new Error('The outline page brought no older turns');
    } while (older);
    return pages.flat();
}

/**
 * A page of a chat's turns, oldest first: its newest ones, or the ones before a page's `cursor`.
 * A server that doesn't know pages answers with the whole chat, and `older` is null.
 */
export async function getConversation(
    token: string,
    conversationId: string,
    cursor?: string
): Promise<GetConversationResponse | null> { // Changed return type to include null

    const data = await readChat(token, endpoints.getConversation(conversationId, PAGE_MESSAGES, cursor)) as BackendGetConversationResponse;

    // In-flight durable runs (one per vendor) surfaced as placeholders, collected
    // so loadConversation can reattach to each on reload.
    const pendingRuns: PendingRunRef[] = [];

    const blocks: ConversationTurn[] = data.promptAndResponseList.map((item, index) => {
        const responses: ReplyMessage[] = [];

        const responsesToProcess = item.responses && item.responses.length > 0 
            ? item.responses 
            : [];

        responsesToProcess.forEach((resp, respIndex) => {
            // Map responses with text, plus an in-flight placeholder (empty text)
            // for a durable run still generating — the latter must survive so the
            // client can render the loading card and reattach to its stream. A
            // reply with only a stop reason (stopped before any text, or a
            // refusal) or an error (a step that failed) is kept too: its note
            // or error is all that explains the empty card.
            if (resp && (resp.text || resp.inFlight || resp.stopReason || resp.error)) {
                // Map backend vendor string to frontend Enum if possible, default to something safe or keep string
                const vendor = (resp.aiVendor as AIVendor) || AIVendor.OPENAI;

                responses.push({
                    aiVendor: vendor,
                    model: resp.model ?? null,
                    text: resp.text ?? '',
                    messageId: resp.messageId || `msg-${item.promptMessageId ?? index}-${respIndex}`,
                    // The turn's user message id — lets Regenerate target this
                    // exact turn instead of guessing from a response's id.
                    previousMessageId: item.promptMessageId ?? undefined,
                    // In-flight placeholder renders as a generating card (spinner),
                    // never the "No responses were generated" empty state.
                    isLoading: resp.inFlight ?? false,
                    inputTokens: resp.inputTokens ?? null,
                    outputTokens: resp.outputTokens ?? null,
                    totalTokens: resp.totalTokens ?? null,
                    tokensReadFromCache: resp.tokensReadFromCache ?? null,
                    costUsd: resp.costUsd ?? null,
                    usageByModel: resp.usageByModel ?? null,
                    stopReason: resp.stopReason ?? null,
                    ...(resp.error ? { error: serverMessageText(resp.error, i18n.t('errors.ai.generateTextStreamFailed')) } : {}),
                    // An in-flight placeholder's log continues over the reattach
                    // stream, which replays it from the start.
                    activity: resp.inFlight ? [] : (resp.activity ?? []).filter(isActivityEvent).map(translatedActivity),
                    webSources: resp.webSources ?? null,
                    generatedAttachments: resp.generatedAttachments ?? null,
                    // Always set for historical messages (null = extraction
                    // outcome unknown) so the UI knows not to poll for them
                    learnedFacts: resp.learnedFacts ?? null,
                });
                // An in-flight placeholder carries the run to reattach to; collect
                // it so every vendor's run is resumed on reload (not just one).
                if (resp.inFlight && resp.runId && resp.messageId) {
                    pendingRuns.push({ messageId: resp.messageId, runId: resp.runId });
                }
            }
        });

        // Backend timestamp of the user message (UTC-normalized); NaN-guard in
        // case of an unparseable value from older records
        const sentAtMs = parseServerDate(item.promptCreatedAt)?.getTime() ?? NaN;

        return {
            // The first reply's id, else the prompt's: both name the turn on every page. The index
            // is left for a server that sends neither, which sends the whole chat.
            conversationBlockId: item.responses && item.responses.length > 0 && item.responses[0].messageId
                ? `block-${item.responses[0].messageId}`
                : `block-${item.promptMessageId ?? `${index}-${Date.now()}`}`,
            ...(item.promptMessageId ? { promptMessageId: item.promptMessageId } : {}),
            prompt: item.prompt.prompt,
            attachments: item.prompt.attachments ?? [],
            responseMessages: responses,
            isLoading: responses.some(r => r.isLoading),
            status: 'resolved',
            ...(Number.isFinite(sentAtMs) ? { sentAt: sentAtMs } : {}),
            ...(item.sender ? { sender: item.sender } : {})
        };
    });

    // The conversation's instruction can change mid-stream (e.g. a default was
    // applied only after some messages existed), so surface the most recent
    // prompt that carries one rather than the first.
    const lastPromptWithInstruction = [...data.promptAndResponseList]
        .reverse()
        .find(item => item.prompt.instructionId);

    return {
        conversationId,
        blocks,
        title: data.title ?? null,
        instructionId: lastPromptWithInstruction?.prompt.instructionId ?? data.older?.instruction?.instructionId ?? null,
        older: data.older ? { cursor: data.older.cursor, turns: data.older.turns, usage: data.older.usage ?? [] } : null,
        role: data.role ?? 'OWNER',
        pendingRunId: data.pendingRunId ?? null,
        pendingRuns,
        space: data.space === 'build' ? 'build' : 'chat',
        contentWithheld: data.contentWithheld === true,
    };
}

export async function shareConversation(
    token: string,
    conversationId: string,
    targetCustomerId: string,
    role: 'VIEW' | 'EDIT' = 'VIEW'
): Promise<void> {
    const response = await fetchWithRetry(endpoints.conversationShare, {
        method: HttpMethod.POST,
        safeToRepeat: 'share',
        ...accessChange('conversation', conversationId, targetCustomerId, role),
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ conversationId, targetCustomerId, role }),
    });

    if (!response.ok) {
        throw await moderationErrorFrom(response, 'Share Conversation failed');
    }
}

export async function unshareConversation(
    token: string,
    conversationId: string,
    targetCustomerId: string
): Promise<void> {
    const url = `${endpoints.conversationShare}?conversationId=${encodeURIComponent(conversationId)}&targetCustomerId=${encodeURIComponent(targetCustomerId)}`;
    const response = await fetchWithRetry(url, {
        method: HttpMethod.DELETE,
        ...accessChange('conversation', conversationId, targetCustomerId, null),
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
    });

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Unshare Conversation failed');
    }
}

export async function getConversationSharedUsers(
    token: string,
    conversationId: string
): Promise<SearchUserResponse[]> {
    const response = await fetchWithRetry(endpoints.conversationSharedUsers(conversationId), {
        method: HttpMethod.GET,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
    });

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Get Conversation Shared Users failed');
    }

    return (await response.json()) as SearchUserResponse[];
}
