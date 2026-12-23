import type { BuildStore, Conversation, Message, Partition } from '../../store/buildStore';
import { shownActivity } from '../orchestrator/activity';
import type { FacadeRequest, Handler, RouteParams } from '../types';
import { bodyOf, cursorOf, isString, json, pageSizeOf, param, refuse, success } from './replies';

/** The proxy's title cap (ConversationManagementService). */
const MAX_TITLE = 200;

/** A history row, as the proxy's ConversationSummary serializes. */
export function conversationSummary(store: BuildStore, partition: Partition, conversation: Conversation) {
  const replied = conversation.lastReplyAt ? Date.parse(conversation.lastReplyAt) : NaN;
  const read = conversation.lastReadAt ? Date.parse(conversation.lastReadAt) : NaN;
  return {
    conversationId: conversation.id,
    title: conversation.title,
    createdAt: conversation.createdAt,
    updatedAt: conversation.updatedAt,
    role: 'OWNER',
    archivedAt: null,
    pinnedAt: conversation.pinnedAt,
    vendors: conversation.vendors,
    projectId: conversation.projectId,
    projectName: conversation.projectId ? (store.project(partition, conversation.projectId)?.name ?? null) : null,
    parentConversationId: conversation.parentConversationId,
    unread: Number.isFinite(replied) && Number.isFinite(read) && replied > read,
    space: 'build',
  };
}

/** The proxy's GetCustomerConversationsResponse / GetPinnedConversationsResponse. */
export function conversationPage(store: BuildStore, partition: Partition, page: { items: Conversation[]; nextCursor: string | null }) {
  return { conversations: page.items.map((c) => conversationSummary(store, partition, c)), lastEvaluatedKey: page.nextCursor };
}

/** A message's JSON column as the proxy's object, or null when there is none or it doesn't parse. */
function parsed(text: string | null): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** An assistant message as the proxy's GenerateTextResponse serializes in a history read, the turn's error with it when it failed. */
function responseOf(message: Message) {
  const activity = parsed(shownActivity(message.activityJson));
  return {
    text: message.content,
    aiVendor: message.aiVendor,
    model: message.model,
    conversationId: message.conversationId,
    messageId: message.id,
    inFlight: false,
    runId: null,
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    tokensReadFromCache: null,
    reasoningTokens: null,
    costUsd: null,
    reasoningCostUsd: null,
    usageByModel: null,
    stopReason: null,
    error: parsed(message.errorJson),
    activity,
    toolCalls: null,
    webSources: null,
    learnedFacts: [],
    generatedAttachments: [],
  };
}

/** A run the Mac is in the middle of for a conversation, as the orchestrator reports it (LocalOrchestrator.activeRun). */
export interface ActiveRun {
  runId: string;
  responseMessageId: string;
  vendor: string;
  model: string | null;
}

/**
 * The proxy's in-flight placeholder for a run still generating (ConversationService.getConversationHistory):
 * the response message id and run the page reattaches to, with no text yet.
 */
function inFlightResponse(conversationId: string, run: ActiveRun) {
  return {
    text: '',
    aiVendor: run.vendor,
    model: run.model,
    conversationId,
    messageId: run.responseMessageId,
    inFlight: true,
    runId: run.runId,
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    tokensReadFromCache: null,
    reasoningTokens: null,
    costUsd: null,
    reasoningCostUsd: null,
    usageByModel: null,
    stopReason: null,
    error: null,
    activity: null,
    toolCalls: null,
    webSources: null,
    learnedFacts: [],
    generatedAttachments: [],
  };
}

/**
 * The proxy's GetConversationResponse (ConversationService.getConversationHistory): each user
 * message opens a turn, the assistant messages after it are its responses. A run the Mac is in the
 * middle of adds the in-flight placeholder to the last turn and names itself as `pendingRunId`,
 * so a page reloaded mid-run reattaches to it (UA-453); one whose reply already landed is skipped.
 */
export function conversationHistory(request: FacadeRequest, conversation: Conversation, messages: Message[], active: ActiveRun | null = null) {
  const sender = request.identity.mode === 'none' ? null : {
    customerId: request.partition,
    name: request.identity.user.name ?? null,
    picture: request.identity.mode === 'local' ? null : (request.identity.user.picture ?? null),
  };
  const promptAndResponseList: object[] = [];
  let i = 0;
  while (i < messages.length) {
    const message = messages[i];
    i++;
    if (message.role !== 'user') continue;
    const responses: object[] = [];
    while (i < messages.length && messages[i].role === 'assistant') responses.push(responseOf(messages[i++]));
    promptAndResponseList.push({
      prompt: { instructionId: message.instructionId ?? '', instructionVersion: message.instructionVersion ?? '', prompt: message.content, attachments: [] },
      responses,
      promptCreatedAt: message.createdAt,
      sender,
      promptMessageId: message.id,
    });
  }
  const last = promptAndResponseList.at(-1) as { responses: { messageId: string }[] } | undefined;
  if (active && last && !last.responses.some((r) => r.messageId === active.responseMessageId)) last.responses.push(inFlightResponse(conversation.id, active));
  return {
    promptAndResponseList,
    title: conversation.title,
    role: 'OWNER',
    vendorTotals: [],
    pendingRunId: active && last ? active.runId : null,
    space: 'build',
    contentWithheld: false,
  };
}

/** The first line of a prompt with words in it, trimmed and capped: the title a chat gets with no title agent. */
export function titleFromPrompt(prompt: string | null | undefined): string | null {
  if (!prompt) return null;
  const line = prompt.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0);
  return line ? line.slice(0, MAX_TITLE) : null;
}

/**
 * The Build page's conversation routes, answered from the Build store (UA-450, design rule 8).
 * Every answer is the proxy's shape; the page can't tell them apart.
 */
export interface ConversationHandlerOptions {
  /** The run the Mac is in the middle of for a conversation, for the history read's in-flight placeholder. */
  activeRun?: (conversationId: string) => ActiveRun | null;
}

export function conversationHandlers(store: BuildStore, options: ConversationHandlerOptions = {}): Record<string, Handler> {
  const conversationOf = (request: FacadeRequest, params: RouteParams) => {
    const id = param(request, params, 'conversationId');
    return { id, conversation: id ? store.conversation(request.partition, id) : null };
  };

  return {
    /** GET /conversations?space=build&pageSize&lastEvaluatedKey */
    'conversations.list': async (request) => {
      const page = store.listConversations(request.partition, { pageSize: pageSizeOf(request, 10), cursor: cursorOf(request) });
      return json(conversationPage(store, request.partition, page));
    },

    /** GET /conversations/pinned?space=build */
    'conversations.listPinned': async (request) => {
      const page = store.listPinned(request.partition, { pageSize: pageSizeOf(request, 50), cursor: cursorOf(request) });
      return json(conversationPage(store, request.partition, page));
    },

    /** GET /chat?conversationId= */
    'conversations.get': async (request, params) => {
      const { id, conversation } = conversationOf(request, params);
      if (!id) return refuse(400, 'MISSING_PARAMETER', { name: 'conversationId' });
      if (!conversation) return refuse(403, 'ACCESS_DENIED');
      return json(conversationHistory(request, conversation, store.messages(request.partition, id), options.activeRun?.(id) ?? null));
    },

    /** DELETE /conversation/:conversationId: a tombstone; the sync engine deletes the server's copy. */
    'conversations.delete': async (request, params) => {
      const { id, conversation } = conversationOf(request, params);
      if (!id) return refuse(400, 'MISSING_PARAMETER', { name: 'conversationId' });
      if (!conversation) return refuse(403, 'FORBIDDEN');
      store.deleteConversation(request.partition, id);
      return success();
    },

    /**
     * POST /conversation/title {conversationId, prompt, instructionName?}: the title it has, else
     * one from the body's `title`, else the first line of the prompt sent (or of the first message).
     * No model call.
     */
    'conversations.setTitle': async (request) => {
      const body = await bodyOf(request);
      if (!body || !isString(body.conversationId)) return refuse(400, 'INVALID_REQUEST_FORMAT');
      const conversation = store.conversation(request.partition, body.conversationId);
      if (!conversation) return refuse(403, 'ACCESS_DENIED');
      if (conversation.title?.trim()) return json({ title: conversation.title });
      const given = isString(body.title) ? body.title.trim().slice(0, MAX_TITLE) : '';
      const firstPrompt = store.messages(request.partition, conversation.id).find((m) => m.role === 'user')?.content;
      const title = given || titleFromPrompt(isString(body.prompt) ? body.prompt : null) || titleFromPrompt(firstPrompt);
      if (title) store.updateConversation(request.partition, conversation.id, { title });
      return json({ title: title ?? null });
    },

    /** POST /conversation/pin?conversationId= */
    'conversations.pin': async (request, params) => {
      const { id, conversation } = conversationOf(request, params);
      if (!id) return refuse(400, 'MISSING_PARAMETER', { name: 'conversationId' });
      if (!conversation) return refuse(403, 'FORBIDDEN');
      store.updateConversation(request.partition, id, { pinnedAt: store.stamp() });
      return success();
    },

    /** POST /conversation/unpin?conversationId= */
    'conversations.unpin': async (request, params) => {
      const { id, conversation } = conversationOf(request, params);
      if (!id) return refuse(400, 'MISSING_PARAMETER', { name: 'conversationId' });
      if (!conversation) return refuse(403, 'FORBIDDEN');
      store.updateConversation(request.partition, id, { pinnedAt: null });
      return success();
    },

    /** POST /conversation/read?conversationId=: a no-op for a conversation that isn't here, as the proxy's is for a non-owner. */
    'conversations.markRead': async (request, params) => {
      const { id, conversation } = conversationOf(request, params);
      if (!id) return refuse(400, 'MISSING_PARAMETER', { name: 'conversationId' });
      if (conversation) store.updateConversation(request.partition, id, { lastReadAt: store.stamp() });
      return success();
    },

    /** POST /conversation/fork?conversationId=&messageId=: the proxy's ForkConversationResponse. */
    'conversations.fork': async (request, params) => {
      const id = param(request, params, 'conversationId');
      const messageId = param(request, params, 'messageId');
      if (!id || !messageId) return refuse(400, 'MISSING_PARAMETER', { name: 'conversationId, messageId' });
      if (!store.conversation(request.partition, id)) return refuse(403, 'ACCESS_DENIED');
      const fork = store.forkConversation(request.partition, id, messageId);
      if (!fork) return refuse(400, 'CONVERSATION_MESSAGE_NOT_FOUND', { messageId, conversationId: id });
      return json({
        conversationId: fork.id,
        title: fork.title ?? '',
        parentConversationId: id,
        projectId: fork.projectId,
        pinnedAt: fork.pinnedAt,
        createdAt: fork.createdAt,
        updatedAt: fork.updatedAt,
        space: 'build',
      });
    },
  };
}
