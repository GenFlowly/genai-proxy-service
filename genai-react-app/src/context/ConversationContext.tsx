// src/context/ConversationContext.tsx
import React, { createContext, useContext, useState, ReactNode, useRef, useEffect, useCallback, useMemo } from 'react'
import { useLocation, NavigateOptions, useNavigate } from 'react-router'
import { AIVendor } from '../constants/vendors'
import { useAuth } from './AuthContext'
import { AIConfig, useAI } from './AIContext'
import { useToast } from './ToastContext'
import { generateText } from '../services/generateTextService'
import { generateTextStream, StreamMetadata, AwaitingInput, StreamCallbacks, StreamGenerationError, REPLY_NOT_SAVED, STOP_REASON_CANCELLED } from '../services/generateTextStreamService'
import { followRun, newRunCursor, sleep, turnClockEvent } from '../services/followRunService'
import { attachmentIdsOf, findLostTurn, FoundTurn, isFromBefore, PageSearch, pageWith, ReplacedReply, sameFiles } from '../services/lostTurnService'
import { loadHistoryCache } from '../components/widgets/ConversationHistoryWidget/historyCache'
import { reportReplyRecoveryFailed } from '../observability/sentry'
import { resumeRun as resumeRunApi } from '../services/resumeRunService'
import { getAIUsageActivity } from '../services/getAIUsageService'
import { usageByModelOf, withUsage } from '../utils/replyUsage'
import { getConversation, getConversationOutline } from '../services/conversationService'
import { OlderTurnsContext, promptIdOf, useOlderTurnsLoader, withOlderTurns } from './OlderTurnsContext'
import { cancelGeneration } from '../services/cancelGenerationService'
import {
    ConversationBlock,
    IConversationContext,
    IConversationUIContext,
    Message,
    WebSource,
} from '../models/conversation.models'
import { ActivityEvent, appendActivity, RunAnswer } from '@genflowly/component-library'
import { getTokenWithRetry, hasSessionEnded, sessionEndedError, TokenUnavailableError } from '../utils/sessionToken'
import { customerKey, StorageSuffix } from '../utils/storageKeys'
import { AttachmentRef } from '../models/attachment.models'
import { createConversationTitle } from '../services/createConversationTitleService'
import { forkConversation as forkConversationApi, markConversationRead } from '../services/conversationHistoryService'
import { engineReadyCount, useEngineReadyCount } from '../stores/engineStore'
import { CONVERSATION_FORKED_EVENT, CONVERSATION_LIST_CHANGED_EVENT, ConversationListChange } from '../constants/events'
import { Space } from '../models/conversationHistory.models'
import { spaceOf, spacePath } from '../hooks/useSpace'
import { forgetConversationPath } from '../hooks/lastConversationPath'
import { effectiveSpaceAgentId, spaceAgents } from '../hooks/useSpaceAgents'
import { localCodeAgentConfig } from '../hooks/useLocalCodeAgent'
import { customerAgentsCache } from '../services/defaultsCacheService'
import { isDesktopApp } from '../utils/desktopApp'
import { lacksAccount } from '../utils/macBridge'
import { ServerMessageError } from '../utils/serverMessage'
import i18n from '../i18n'

/** A conversation that didn't open: what to say about it, and whether asking again can help. */
export interface OpenFailure {
    message: string
    canRetry: boolean
    /** The engine's ready count the call was made at (engineStore.ts). */
    madeAt: number
}

/** The refusals that say something about this conversation: too long to open, or no room for it right now. */
const OPEN_REFUSALS = [413, 503]

/**
 * What to show in place of a chat that didn't open; null for a failure that shows nothing. One already
 * on screen keeps its turns and the prompt being written when only the token couldn't be had.
 */
function openFailureOf(error: unknown, isOnScreen: boolean): Omit<OpenFailure, 'madeAt'> | null {
    if (error instanceof ServerMessageError && OPEN_REFUSALS.includes(error.status)) {
        return { message: error.message, canRetry: error.status === 503 }
    }
    if (error instanceof TokenUnavailableError && !isOnScreen) {
        return { message: i18n.t('conversation.openFailure.noToken'), canRetry: true }
    }
    return null
}

/** How long after it was sent a message without a reply may have one on the way that the server doesn't list yet. */
const REPLY_STARTS_WITHIN_MS = 30_000
/** How long the page waits before each look for it. */
const LOOK_AGAIN_MS = 2000

/** The refusals of a turn that may be saved, and its reply on the way: the page looks for it once. */
const LOST_TURN_CODES = ['ANSWER_LOST', 'ENGINE_STOPPED']

/** The library's conversation surface, plus what only this app knows about the conversation. */
export interface AppConversationContext extends IConversationContext {
    /** The space of the conversation on screen; null for a new chat, which takes its page's. */
    conversationSpace: Space | null
    /** The server kept the conversation's messages back: a build conversation outside the Mac app. */
    contentWithheld: boolean
    /** Why the conversation on screen didn't open (too long, the server is busy, no token to ask with); null once it did. */
    openFailure: OpenFailure | null
    /**
     * Puts text into the composer, unsent: the prompt of the block the composer edits (the last
     * one not yet resolved). Nothing happens when every block is resolved.
     */
    setDraftPrompt: (prompt: string) => void
}

const ConversationContext = createContext<AppConversationContext | undefined>(undefined)
const ConversationUIContext = createContext<IConversationUIContext | undefined>(undefined)

// crypto.randomUUID requires a secure context — fall back for plain-HTTP dev hosts and jsdom
const newGenerationId = (): string =>
    globalThis.crypto?.randomUUID?.() ??
    `gen-${Date.now()}-${Math.random().toString(36).slice(2)}`

// How long a reply stopped before its response headers keeps its request open
// waiting for them, before giving up on the conversation id they carry.
const STOP_HEADERS_TIMEOUT_MS = 30_000

/** A reply frozen by Stop: no longer loading, marked stopped. The activity
 * panel reads its open steps as stopped from that alone. */
const markStopped = (m: Message): Message => ({
    ...m,
    isLoading: false,
    stopReason: STOP_REASON_CANCELLED,
})

/** The activity log to show once a reply's saved copy is in: the saved log is
 * the whole turn, while the streamed one stops where the connection dropped.
 * A reply saved without a log keeps what streamed. */
const savedActivity = (saved: Message, current: Message) =>
    saved.activity?.length ? saved.activity : current.activity

const withoutRequest = (prev: Record<string, AwaitingInput>, messageId: string) => {
    if (!(messageId in prev)) return prev
    const next = { ...prev }
    delete next[messageId]
    return next
}

/**
 * Human-in-the-loop state for durable runs paused on an in-graph interrupt().
 * Kept in a small app-owned context because the main conversation value is typed
 * by the component library's IConversationContext (which doesn't model this).
 */
export interface RunHitlContextValue {
    /** messageId -> the run's pending input request ({prompt, run_id, node, ...}). */
    awaitingInputs: Record<string, AwaitingInput>
    /**
     * Deliver an answer (a decision, or a typed reply) to the durable run
     * generating [messageId]; resumes it. False when it wasn't delivered, and
     * the request stays open to try again.
     */
    submitRunAnswer: (messageId: string, answer: RunAnswer) => Promise<boolean>
    /** Stop the run generating [messageId]. */
    stopRun: (messageId: string) => void
}
/** Where the server saves a reply. */
interface SavedPlace {
    conversationId: string
    messageId: string
    /** Of a reply made again: the message it answers, which can lie in an older part of the chat. */
    promptId?: string
    /** Of a reply made again: what may still be saved in this place until its end. */
    replaced?: readonly ReplacedReply[]
}

const RunHitlContext = createContext<RunHitlContextValue | undefined>(undefined)
export const useRunHitl = (): RunHitlContextValue => {
    const ctx = useContext(RunHitlContext)
    if (!ctx) throw new Error('useRunHitl must be used within a ConversationProvider')
    return ctx
}

/**
 * Fast-changing UI state (draft prompt text, viewport tracking) lives in its
 * own provider ABOVE the data provider. Typing and scrolling update only
 * this context, so the conversation tree — every block's markdown — no
 * longer re-renders on each editor debounce tick or viewport change.
 */
/**
 * Background-recovery for interrupted streams: mobile browsers kill the
 * network stream when the app/tab is backgrounded, but the server keeps
 * generating and persists the response under its deterministic message id.
 * Poll the conversation until that message appears and return its text.
 * Timers are throttled while the tab is hidden, so in practice this
 * resumes polling the moment the user returns.
 * Ends without it once [signal] aborts, and once the search for its message is over.
 */
async function recoverPersistedResponse(
    token: string,
    place: SavedPlace,
    signal?: AbortSignal,
    maxAttempts = 36
): Promise<Message | null> {
    const POLL_INTERVAL_MS = 5000
    const search: PageSearch = {}
    for (let attempt = 0; attempt < maxAttempts && !search.isOver && !signal?.aborted; attempt++) {
        await sleep(POLL_INTERVAL_MS, signal).catch(() => undefined)
        if (signal?.aborted) return null
        const found = await fetchPersistedResponse(token, place, search, signal)
        if (found) return found
    }
    return null
}

/**
 * The saved copy of a reply, if it has text yet. The newest page has those of the latest turn; one made again is looked for
 * on the page that holds its message, from where the [search] of the last look ended.
 */
async function fetchPersistedResponse(
    token: string,
    { conversationId, messageId, promptId, replaced = [] }: SavedPlace,
    search: PageSearch = {},
    signal?: AbortSignal
): Promise<Message | null> {
    try {
        const page = promptId
            ? await pageWith(token, conversationId, promptId, search, signal)
            : await getConversation(token, conversationId)
        const found = page?.blocks
            ?.flatMap(b => b.responseMessages)
            .find(m => m.messageId === messageId)
        return found?.text && !isFromBefore(found, replaced) ? found : null
    } catch (e) {
        console.warn('Fetching the saved reply failed', e)
        return null
    }
}

/** Whether the server has named no reply for a card yet: it still has the id that the page gave it. */
const isUnnamed = (card: Message) => card.messageId.startsWith('resp-')

/** The composer's own block, while its prompt isn't sent. */
const composerBlocks = (blocks: ConversationBlock[]) =>
    blocks.slice(-1).filter(b => b.status === 'draft' && !b.isLoading && b.responseMessages.length === 0)

const ConversationUIProvider = ({ children }: { children: ReactNode }) => {
    const [editorPrompt, setEditorPrompt] = useState<string>('')
    const [activeViewportItem, setActiveViewportItem] = useState<{ blockId: string, type: 'request' | 'response' } | null>(null)

    const value = useMemo(
        () => ({ editorPrompt, setEditorPrompt, activeViewportItem, setActiveViewportItem }),
        [editorPrompt, activeViewportItem]
    )

    return (
        <ConversationUIContext.Provider value={value}>
            {children}
        </ConversationUIContext.Provider>
    )
}

const ConversationDataProvider = ({ children }: { children: ReactNode }) => {
    const { customerId, getAccessTokenSilently, isAuthenticated, isSessionAuthenticated, logout, loginWithRedirect, hostIdentity } = useAuth()
    const { showToast } = useToast()

    const {
        config,
        setSupplementalText,
        systemPrompt,
        setSystemPrompt,
        selectedInstructionId,
        setSelectedInstructionId,
        customerInstructions,
        selectedAgentId,
        selectedCodeAgentId,
    } = useAI()
    // False once this account's conversations have left the page, as at an account switch: an answer
    // still on its way then opens and says nothing.
    const onPageRef = useRef(true)
    const goTo = useNavigate()
    const navigate = useCallback((...args: [to: string, options?: NavigateOptions]) => {
        if (onPageRef.current) goTo(...args)
    }, [goTo])
    // The page's space. A turn's whole run reads the one of the render it
    // started from, so its navigations stay on that page.
    const { pathname, state: locationState } = useLocation()
    const space = spaceOf(pathname)
    const spaceRef = useRef(space)
    spaceRef.current = space
    const pathnameRef = useRef(pathname)
    pathnameRef.current = pathname
    const locationStateRef = useRef(locationState)
    locationStateRef.current = locationState

    // The agent the page's chats run: Chat's pick (null follows the server's
    // default), or on Build the Code agent its picker shows, out of the agents
    // already loaded for that picker, so a turn costs no extra request.
    const spaceAgentId = (): string | null => {
        if (space !== 'build') return selectedAgentId
        const loaded = customerId ? customerAgentsCache.getEnvelope(customerId)?.data?.agents : undefined
        if (!loaded) return selectedCodeAgentId ?? null
        return effectiveSpaceAgentId(spaceAgents(loaded, 'build'), 'build', selectedCodeAgentId ?? null)
    }

    // Build without the account (this Mac alone, or an account the server can't reach) runs a
    // Code agent by its CLI on the host: the turn sends that CLI as the vendor, with the step's
    // model, in place of the models card's picks, which are empty without an account.
    const localCodeConfig = (): AIConfig | null => {
        if (space !== 'build' || !lacksAccount(hostIdentity)) return null
        const loaded = customerId ? customerAgentsCache.getEnvelope(customerId)?.data?.agents : undefined
        const id = spaceAgentId()
        return localCodeAgentConfig(loaded?.find(a => a.graphId === id), hostIdentity, space)
    }


    const [conversationId, setConversationId] = useState<string>('')
    const [conversationSpace, setConversationSpace] = useState<Space | null>(null)
    const [contentWithheld, setContentWithheld] = useState(false)
    const [openFailure, setOpenFailure] = useState<OpenFailure | null>(null)
    const [activeBlockId, setActiveBlockId] = useState<string>('')
    const [conversationTitle, setConversationTitle] = useState<string | null>(null)
    const [conversationRole, setConversationRole] = useState<'OWNER' | 'EDIT' | 'VIEW'>('OWNER')
    // Durable-run HITL: messageId -> the run's pending input request. Set when an
    // "ai" frame arrives; cleared on reply or when the message finishes.
    const [awaitingInputs, setAwaitingInputs] = useState<Record<string, AwaitingInput>>({})
    
    // Manage aborted streams natively
    const abortControllers = useRef<Map<string, AbortController>>(new Map())
    // Client-generated id per in-flight stream (same key as abortControllers),
    // sent with the generate request so Stop can cancel server-side at any
    // moment — the server's responseMessageId only arrives in the response
    // headers, too late for a Stop pressed during the "thinking" phase.
    const generationIds = useRef<Map<string, string>>(new Map())
    // Streams Stop was pressed for, and streams whose response headers have
    // arrived. A stream stopped before its headers keeps its request open
    // until they come: they carry the conversation id a new chat's other
    // vendors join, and without it the next vendor starts a conversation of
    // its own. A vendor stopped before it launched still sends its request,
    // so the server records it as stopped.
    const stopRequested = useRef<Set<string>>(new Set())
    const headersReceived = useRef<Set<string>>(new Set())

    const stopGenerating = useCallback((blockId?: string, vendor?: string) => {
        const idToAbort = blockId || activeBlockId;
        if (!idToAbort) return;

        const keysToStop = (vendor
            ? [`${idToAbort}-${vendor}`]
            : Array.from(abortControllers.current.keys()).filter(
                key => key.startsWith(`${idToAbort}-`) || key === idToAbort
            )
        ).filter(key => abortControllers.current.has(key) && !stopRequested.current.has(key))
        if (keysToStop.length === 0) return

        const idsToCancel: string[] = []
        keysToStop.forEach(key => {
            stopRequested.current.add(key)
            const controller = abortControllers.current.get(key)
            if (headersReceived.current.has(key)) {
                controller?.abort()
            } else {
                setTimeout(() => controller?.abort(), STOP_HEADERS_TIMEOUT_MS)
            }
            const generationId = generationIds.current.get(key)
            if (generationId) idsToCancel.push(generationId)
        })

        const stoppedVendors = new Set(keysToStop.map(key => key.slice(idToAbort.length + 1)))
        setConversationBlockList(prev => prev.map(block =>
            block.conversationBlockId !== idToAbort ? block : {
                ...block,
                responseMessages: block.responseMessages.map(m =>
                    m.isLoading && stoppedVendors.has(m.aiVendor) ? markStopped(m) : m),
            }))

        if (idsToCancel.length === 0) return
        // Aborting the fetch only detaches this client — generation survives
        // disconnects by design and keeps consuming tokens/tools, so a true
        // Stop must also cancel server-side. Awaited with retries: an
        // unacknowledged cancel means the model keeps generating and billing.
        void (async () => {
            try {
                const token = await getAccessTokenSilently()
                await Promise.all(idsToCancel.map(generationId => cancelGeneration(token, generationId)))
            } catch (e) {
                console.warn('Failed to cancel generation server-side', e)
            }
        })()
    }, [activeBlockId, getAccessTokenSilently])

    // ✅ Ref to always hold the latest conversationId
    const conversationIdRef = useRef(conversationId)
    useEffect(() => {
        conversationIdRef.current = conversationId
    }, [conversationId])

    // Changes when another conversation takes the screen, not when one is asked for:
    // the user may come back before it is there. A turn from an earlier session
    // belongs to a conversation no longer on screen: it must not write into this
    // one, and a new chat's first block reuses its block id.
    const streamSessionRef = useRef(0)

    // Counts what makes an opening answer still on its way out of date: a chat that came on
    // screen, a turn sent.
    const chatChangesRef = useRef(0)

    // Every reply that the page has shown, also one that was made again since: the server keeps them all.
    const shownRepliesRef = useRef(new Set<string>())
    // What the server may have saved for a card made again, by chat, turn and model.
    const replacedRepliesRef = useRef(new Map<string, readonly ReplacedReply[]>())
    // The replies whose connection broke, which this page only looks for by now: their server needs nothing of it.
    const soughtRepliesRef = useRef(new Set<AbortController>())

    useEffect(() => {
        const { current: soughtReplies } = soughtRepliesRef
        onPageRef.current = true
        return () => {
            onPageRef.current = false
            soughtReplies.forEach(controller => controller.abort())
            streamSessionRef.current += 1
            conversationIdRef.current = ''
        }
    }, [])

    const [conversationBlockList, setConversationBlockList] = useState<ConversationBlock[]>([
        {
            conversationBlockId: `conv-default`,
            prompt: '',
            responseMessages: [],
            isLoading: false,
            status: 'draft',
        },
    ])

    const [selectedResponseByBlock, setSelectedResponseByBlock] = useState<Record<string, string | null>>({})
    const [vendorSelectionByBlock, setVendorSelectionByBlock] = useState<Record<string, string[]>>({})

    const getSelectedResponseForBlock = useCallback((blockId: string) => {
        return selectedResponseByBlock[blockId] ?? null
    }, [selectedResponseByBlock])

    // Sync Supplemental Text Effect
    useEffect(() => {
        if (!activeBlockId) {
            setSupplementalText('')
            return
        }

        // 1. Get Supplemental Text (Previous Response)
        let currentSupplementalText = ''
        const index = conversationBlockList.findIndex(b => b.conversationBlockId === activeBlockId)
        if (index > 0) {
            const prevBlock = conversationBlockList[index - 1]
            if (prevBlock && prevBlock.responseMessages.length > 0) {
                const selectedId = getSelectedResponseForBlock(prevBlock.conversationBlockId)
                const selectedMsg = prevBlock.responseMessages.find(m => m.messageId === selectedId)
                const finalMsg = selectedMsg || prevBlock.responseMessages[0]
                currentSupplementalText = finalMsg?.text || ''
            }
        }

        // Sync to AIContext
        setSupplementalText(currentSupplementalText)

    }, [activeBlockId, conversationBlockList, getSelectedResponseForBlock, setSupplementalText])

    const updateConversationBlock = useCallback((conversationBlockId: string, updater: Partial<ConversationBlock>) => {
        setConversationBlockList(prev =>
            prev.map(block =>
                block.conversationBlockId === conversationBlockId
                    ? { ...block, ...updater }
                    : block
            )
        )
    }, [])

    const setSelectedResponseForBlock = useCallback((blockId: string, responseId: string) => {
        setSelectedResponseByBlock(prev => ({ ...prev, [blockId]: responseId }))
    }, [])

    const getVendorSelectionForBlock = useCallback((blockId: string): string[] => {
        return vendorSelectionByBlock[blockId] ?? []
    }, [vendorSelectionByBlock])

    const setVendorSelectionForBlock = useCallback((blockId: string, vendors: string[]) => {
        setVendorSelectionByBlock(prev => ({ ...prev, [blockId]: vendors }))
    }, [])

    // --- API Calls ---

    // Project the NEXT brand-new conversation is created into (set by the
    // history sidebar's per-project "new conversation" action; cleared by
    // resetConversation). Sent only when the generate request carries no
    // conversationId. Ref + state pair: the ref gives the request builders an
    // always-current read regardless of closure age, the state lets consumers
    // (the history sidebar) react to it.
    const [pendingProjectId, setPendingProjectIdState] = useState<string | null>(null)
    const pendingProjectIdRef = useRef<string | null>(null)
    const setPendingProjectId = useCallback((projectId: string | null) => {
        pendingProjectIdRef.current = projectId
        setPendingProjectIdState(projectId)
    }, [])

    const fetchVendorResponses = async (
        token: string,
        aiConfigs: AIConfig[],
        prompt: string,
        selectedResponseId: string | null,
        instructionId: string,
        instructionVersion: string,
        attachments: AttachmentRef[] = []
    ): Promise<Message[]> => {
        const response = await generateText(token, {
            aiConfig: aiConfigs.filter(c => c.aiVendor && c.model),
            prompt: {
                instructionId,
                instructionVersion,
                prompt,
                attachments,
            },
            // customerId: customerId!,
            selectedResponseId: selectedResponseId ?? '',
            conversationId: conversationIdRef.current,
            client: 'REACT_APP',
            agentId: spaceAgentId(),
            // Starting fresh inside a project: the new conversation is born in it
            projectId: conversationIdRef.current ? undefined : pendingProjectIdRef.current,
            generationId: newGenerationId(),
        })

        // ✅ Extract conversationId from the first result if missing at root
        const newConversationId =
            response.conversationId ??
            response.results?.[0]?.conversationId ??
            ''

        // Update conversation ID and navigate if changed
        if (newConversationId && newConversationId !== conversationIdRef.current) {
            setConversationId(newConversationId)
            setConversationSpace(space)
            conversationIdRef.current = newConversationId

            // Sync URL
            navigate(spacePath(space, newConversationId))
        }

        // ✅ Normalize single vs multi-response structure
        const rawResults = Array.isArray(response.results)
            ? response.results
            : (response.text || response.aiVendor ? [response] : [])

        return rawResults.map((r: any) => ({
            aiVendor: r.aiVendor as AIVendor,
            model: r.model ?? aiConfigs.find(c => c.aiVendor === r.aiVendor)?.model ?? null,
            text: r.text ?? '',
            messageId: r.messageId ?? '',
            inputTokens: r.inputTokens ?? null,
            outputTokens: r.outputTokens ?? null,
            totalTokens: r.totalTokens ?? null,
            tokensReadFromCache: r.tokensReadFromCache ?? null,
        }))
    }

    const fetchVendorResponseStream = async (
        token: string,
        aiConfig: AIConfig,
        prompt: string,
        selectedResponseId: string | null,
        instructionId: string,
        instructionVersion: string,
        onDelta: (chunk: string) => void,
        onMetadata: (metadata: StreamMetadata) => void,
        // The chat it is sent in, or for the first message of a new one, the project that chat is born in
        { conversationId, projectId }: { conversationId: string; projectId: string | null },
        onActivity?: (event: ActivityEvent) => void,
        signal?: AbortSignal,
        attachments: AttachmentRef[] = [],
        onWebSources?: (sources: WebSource[]) => void,
        onGeneratedAttachments?: (attachments: AttachmentRef[]) => void,
        onAwaitingInput?: (payload: AwaitingInput) => void,
        onContentReset?: () => void,
        onStopReason?: (reason: string) => void,
        regenerateMessageId?: string,
        generationId?: string,
        turnResponseCount?: number,
        resume?: Pick<StreamCallbacks, 'onRun' | 'onSeq'>
    ): Promise<void> => {
        await generateTextStream(token, {
            aiConfig: aiConfig,
            prompt: {
                instructionId,
                instructionVersion,
                prompt,
                attachments,
            },
            selectedResponseId: selectedResponseId ?? '',
            conversationId,
            client: 'REACT_APP',
            agentId: spaceAgentId(),
            projectId: conversationId ? undefined : projectId,
            regenerateMessageId,
            generationId,
            turnResponseCount,
        }, onDelta, onMetadata, onActivity, signal, onWebSources, onGeneratedAttachments, onAwaitingInput, onContentReset, onStopReason, resume)
    }

    // A reply ended: one in the chat on screen has been read; any other leaves its
    // chat unread. Either way the history list of its space refreshes to show it.
    const replyEnded = useCallback((replyConversationId: string | null | undefined, replySpace: Space) => {
        const listChanged = () => window.dispatchEvent(new CustomEvent<ConversationListChange>(
            CONVERSATION_LIST_CHANGED_EVENT, { detail: { space: replySpace } }))
        if (!replyConversationId || replyConversationId !== conversationIdRef.current) {
            listChanged()
            return
        }
        getAccessTokenSilently()
            .then(token => markConversationRead(token, replyConversationId))
            .catch(e => console.warn('Mark read failed', e))
            .finally(listChanged)
    }, [getAccessTokenSilently])

    // The chat on screen that was opened with a token. No more of it is read without one: a guest's
    // copy of a chat shared by link lacks its usage, among other things.
    const signedInChatRef = useRef('')

    // Auth0-level check, NOT strict isAuthenticated: right after the
    // login redirect /onboard hasn't returned a customerId yet, and
    // fetching anonymously here 403s and bounces straight back to
    // login — an infinite loop on deep-linked logins.
    const readToken = useCallback(async (id: string): Promise<string> => {
        if (!isSessionAuthenticated) {
            if (signedInChatRef.current === id) throw sessionEndedError()
            return ''
        }
        return getTokenWithRetry(getAccessTokenSilently, () => pathnameRef.current === spacePath(spaceRef.current, id))
    }, [isSessionAuthenticated, getAccessTokenSilently])

    const signIn = useCallback(() => {
        loginWithRedirect({ appState: { returnTo: window.location.pathname } })
    }, [loginWithRedirect])

    const accessRefused = useCallback(() => {
        if (!isSessionAuthenticated) {
            signIn()
        } else {
            // 403 with a live Auth0 session is "no access", not
            // "logged out" — redirecting to login here would loop.
            showToast(i18n.t('toasts.conversation.noAccess'))
            navigate(spacePath(spaceRef.current))
        }
    }, [isSessionAuthenticated, signIn, showToast, navigate])

    const { startOpening, value: olderTurnsValue } = useOlderTurnsLoader({
        fetchPage: async (id, cursor) => {
            const page = await getConversation(await readToken(id), id, cursor)
            return { blocks: page?.blocks ?? [], older: page?.older ?? null }
        },
        prepend: turns => setConversationBlockList(prev => withOlderTurns(prev, turns)),
        fetchOutline: async id => getConversationOutline(await readToken(id), id),
        openAnew: async id => {
            // Opening replaces every turn, the one being written included
            if (!conversationBlockList.some(block => block.isLoading)) await loadConversation(id)
        },
        accessRefused,
        signIn,
    })

    const loadConversation = useCallback(async (id: string) => {
        const changes = chatChangesRef.current

        // The server lists a reply only once its run has started. A chat opened before that gets a card
        // that waits for it, and opens again when it is there. Stop waits too: only then is there a run to cancel.
        const awaitStart = async (openedId: string, turns: readonly ConversationBlock[]) => {
            const last = turns[turns.length - 1]
            const promptId = last && promptIdOf(last)
            const age = Date.now() - (last?.sentAt ?? -Infinity)
            if (!promptId || last.responseMessages.length > 0 || age >= REPLY_STARTS_WITHIN_MS) return
            const blockId = last.conversationBlockId
            const opened = chatChangesRef.current
            const isOnScreen = () => onPageRef.current && conversationIdRef.current === openedId && chatChangesRef.current === opened
            const before = turns.flatMap(b => b.responseMessages).reverse().find(m => m.aiVendor)
            const card: Message = {
                aiVendor: before?.aiVendor ?? '', model: before?.model ?? null, text: '', messageId: `awaited-${promptId}`, previousMessageId: promptId, isLoading: true,
            }
            const show = (responseMessages: Message[]) => setConversationBlockList(prev => prev.map(b =>
                b.conversationBlockId === blockId ? { ...b, isLoading: responseMessages.length > 0, responseMessages } : b))
            show([card])
            const key = `${blockId}-${card.aiVendor || card.messageId}`
            const controller = new AbortController()
            abortControllers.current.set(key, controller)
            headersReceived.current.add(key)
            stopRequested.current.delete(key)

            const end = Date.now() + REPLY_STARTS_WITHIN_MS - Math.max(age, 0)
            let found = false
            while (!found && Date.now() < end) {
                await sleep(LOOK_AGAIN_MS)
                if (!controller.signal.aborted && !isOnScreen()) break
                try {
                    const token = await readToken(openedId)
                    const turn = (await getConversation(token, openedId))?.blocks.find(b => promptIdOf(b) === promptId)
                    found = !!turn && turn.responseMessages.length > 0
                    if (found && controller.signal.aborted) {
                        await Promise.all(turn!.responseMessages.filter(m => m.isLoading).map(m => cancelGeneration(token, m.messageId)))
                    }
                } catch (e) {
                    console.warn('Looking for the reply failed', e)
                }
            }
            if (abortControllers.current.get(key) === controller) {
                abortControllers.current.delete(key)
                headersReceived.current.delete(key)
            }
            if (!isOnScreen()) return
            if (found) await loadConversation(openedId)
            else show([])
        }

        const askedAt = pathnameRef.current
        // The user went elsewhere before the answer came, maybe back to the chat on screen
        const isGivenUp = () => ![askedAt, spacePath('chat', id), spacePath('build', id)].includes(pathnameRef.current)
        const madeAt = engineReadyCount()
        try {
            const token = await readToken(id)
            const data = await getConversation(token, id)
            if (isGivenUp()) return

            // The server may have written this answer before the turn sent meanwhile
            if (data?.conversationId === conversationIdRef.current && chatChangesRef.current !== changes) return

            if (data && data.blocks) {
                chatChangesRef.current++
                if (data.conversationId !== conversationIdRef.current) streamSessionRef.current++
                const loadedSpace = data.space ?? 'chat'
                // In the Mac app a conversation opens on its own space's page,
                // when it was asked for on the other's. Same tick as the state
                // below, so it never renders there.
                const onOtherPage = loadedSpace !== spaceRef.current
                    && pathnameRef.current === spacePath(spaceRef.current, data.conversationId)
                // The page showed none of its own: its Chat or Build link opens a new chat
                if (onOtherPage) forgetConversationPath(spaceRef.current)
                if (onOtherPage && isDesktopApp(navigator.userAgent)) {
                    // Keeps what the navigation asked for, e.g. a cited reply to show
                    navigate(spacePath(loadedSpace, data.conversationId), { replace: true, state: locationStateRef.current })
                }
                signedInChatRef.current = token ? data.conversationId : ''
                setConversationId(data.conversationId)
                setConversationSpace(loadedSpace)
                setContentWithheld(!!data.contentWithheld)
                setOpenFailure(null)
                // The same chat opened again keeps the prompt being written
                const isReopened = conversationIdRef.current === data.conversationId
                setConversationBlockList(prev => isReopened ? [...data.blocks, ...composerBlocks(prev)] : data.blocks)
                startOpening(data.conversationId, data.older ?? null)
                setConversationRole(data.role)
                if (token && data.role === 'OWNER') {
                    markConversationRead(token, data.conversationId).catch(e => console.warn('Mark read failed', e))
                }

                if (data.title) {
                    setConversationTitle(data.title)
                } else {
                    setConversationTitle(null)
                }

                // Restore the selected instruction from the conversation
                setSelectedInstructionId(data.instructionId ?? null)

                // Durable runs are still generating the latest reply — reattach to
                // each so the responses continue live after this reload. A
                // multi-vendor turn has one run per vendor (data.pendingRuns), each
                // feeding its own response card.
                const pendingRuns = data.pendingRuns ?? []
                if (data.blocks.length > 0 && (pendingRuns.length > 0 || data.pendingRunId)) {
                    const lastBlock = data.blocks[data.blocks.length - 1]
                    const bId = lastBlock.conversationBlockId

                    // Reattach one response message to its durable run: reset text,
                    // stream the replay in, then (for a real backend id) fetch
                    // usage/cost. A dropped stream picks up where it stopped; a run
                    // already over has saved its reply, fetched once. Stop and
                    // leaving the chat work as on a live reply. `synthetic` = we
                    // invented the id (legacy proxy, no placeholder), so there's
                    // no server record to fetch usage for.
                    const reattachOne = (targetId: string, runId: string, synthetic: boolean) => {
                        const patch = (fn: (m: any) => any) => setConversationBlockList(prev => prev.map(b =>
                            b.conversationBlockId === bId
                                ? { ...b, responseMessages: b.responseMessages.map(m => m.messageId === targetId ? fn(m) : m) }
                                : b))
                        // Reset text: the reattach replays the run from the start.
                        patch(m => ({ ...m, isLoading: true, text: '' }))
                        const vendor = lastBlock.responseMessages.find(m => m.messageId === targetId)?.aiVendor
                        const streamKey = `${bId}-${vendor || targetId}`
                        const controller = new AbortController()
                        // Stop cancels the run by its reply id; the server answered long ago.
                        abortControllers.current.set(streamKey, controller)
                        generationIds.current.set(streamKey, targetId)
                        headersReceived.current.add(streamKey)
                        stopRequested.current.delete(streamKey)
                        soughtRepliesRef.current.add(controller)
                        const cursor = newRunCursor(runId)
                        let acc = ''
                        let gotContent = false
                        let runFailed = false
                        let isNotSaved = false
                        let stopped = false
                        const fail = (error: string) => patch(m => ({ ...m, error }))
                        const finish = async () => {
                            // The run's stream is over: nothing is waiting on the person any more.
                            setAwaitingInputs(prev => withoutRequest(prev, targetId))
                            if (abortControllers.current.get(streamKey) === controller) {
                                abortControllers.current.delete(streamKey)
                                generationIds.current.delete(streamKey)
                                headersReceived.current.delete(streamKey)
                            }
                            // Stop froze the card already; it only has to stop loading.
                            if (!synthetic && !stopped) {
                                // A run already over saved its reply before it left the
                                // pending set. One that ended with nothing streamed saves
                                // it just after its stream closes.
                                if (!runFailed && (!cursor.active || !gotContent)) {
                                    const place = { conversationId: data.conversationId, messageId: targetId }
                                    const saved = cursor.active
                                        ? await recoverPersistedResponse(token, place, controller.signal, 3)
                                        : await fetchPersistedResponse(token, place)
                                    if (saved) patch(m => ({
                                        ...m,
                                        text: saved.text,
                                        activity: savedActivity(saved, m),
                                        webSources: saved.webSources ?? m.webSources,
                                        generatedAttachments: saved.generatedAttachments ?? m.generatedAttachments,
                                        stopReason: saved.stopReason ?? m.stopReason,
                                    }))
                                    else if (cursor.isLost) {
                                        isNotSaved = true
                                        fail(i18n.t('errors.ai.generateTextStreamFailed'))
                                    }
                                }
                                // Under the id of a reply that isn't saved, the server has the one before.
                                if (!isNotSaved) try {
                                    const metrics = await getAIUsageActivity(token, data.conversationId, targetId)
                                    if (metrics) patch(m => withUsage(m, metrics))
                                } catch (e) { console.warn('Usage fetch after reattach failed', e) }
                            }
                            soughtRepliesRef.current.delete(controller)
                            setConversationBlockList(prev => prev.map(b =>
                                b.conversationBlockId === bId
                                    ? { ...b, isLoading: b.responseMessages.some(m => m.messageId !== targetId && m.isLoading), responseMessages: b.responseMessages.map(m => m.messageId === targetId ? { ...m, isLoading: false } : m) }
                                    : b))
                            replyEnded(data.conversationId, data.space ?? 'chat')
                        }
                        followRun(getAccessTokenSilently, cursor, data.conversationId, {
                            onDelta: (c) => { acc += c; gotContent = true; patch(m => ({ ...m, text: acc })) },
                            onContentReset: () => { acc = ''; patch(m => ({ ...m, text: '' })) },
                            onStopReason: (reason) => patch(m => ({ ...m, stopReason: reason })),
                            onActivity: (event) => { gotContent = true; patch(m => ({ ...m, activity: appendActivity(m.activity, event) })) },
                            onWebSources: (ws) => patch(m => ({ ...m, webSources: ws })),
                            onGeneratedAttachments: (ga) => patch(m => ({ ...m, generatedAttachments: [...(m.generatedAttachments ?? []), ...ga] })),
                            onAwaitingInput: (p) => setAwaitingInputs(prev => ({ ...prev, [targetId]: { ...p, run_id: runId } })),
                            onRun: (_, elapsedMs) => {
                                if (elapsedMs != null) patch(m => ({ ...m, activity: [...(m.activity ?? []), turnClockEvent(elapsedMs)] }))
                            },
                            onSeq: (seq) => { cursor.lastSeq = seq },
                        }, controller.signal).catch(e => {
                            if (e?.name === 'AbortError') {
                                stopped = true
                                return
                            }
                            reportReplyRecoveryFailed(e)
                            runFailed = true
                            isNotSaved = e instanceof StreamGenerationError && e.code === REPLY_NOT_SAVED
                            fail(e instanceof StreamGenerationError ? e.message : i18n.t('errors.ai.generateTextStreamFailed'))
                        }).finally(finish)
                    }

                    if (pendingRuns.length > 0) {
                        // Backend surfaced a placeholder per run (real ids already in
                        // the block via the service mapping) — reattach to every one.
                        pendingRuns.forEach(pr => reattachOne(pr.messageId, pr.runId, false))
                    } else if (data.pendingRunId) {
                        // Legacy single-run proxy without placeholders: synthesize one
                        // to receive the stream (no server record → usage-fetch skipped).
                        const existing = lastBlock.responseMessages[lastBlock.responseMessages.length - 1]
                        const targetId = existing?.messageId ?? `reattach-${data.pendingRunId}`
                        if (!existing) {
                            const priorMsg = [...data.blocks].reverse()
                                .flatMap(b => b.responseMessages)
                                .find(m => m.aiVendor)
                            const placeholder: Message = {
                                aiVendor: priorMsg?.aiVendor ?? '',
                                model: priorMsg?.model ?? null,
                                text: '',
                                messageId: targetId,
                                isLoading: true,
                            }
                            setConversationBlockList(prev => prev.map(b =>
                                b.conversationBlockId === bId
                                    ? { ...b, isLoading: true, responseMessages: [...b.responseMessages, placeholder] }
                                    : b))
                        }
                        reattachOne(targetId, data.pendingRunId, !existing)
                    }
                } else if (loadedSpace === 'chat') {
                    // A Build turn runs on the Mac, whose record already says how it ended.
                    void awaitStart(data.conversationId, data.blocks)
                }
            }
        } catch (err: any) {
            if (isGivenUp()) return
            // Only while the address still asks for it: another chat may have opened meanwhile.
            const isAskedFor = pathnameRef.current === spacePath(spaceRef.current, id)
            if (err?.status === 403) {
                if (!isSessionAuthenticated || isAskedFor) accessRefused()
            } else if (hasSessionEnded(err)) {
                if (isAskedFor) signIn()
            } else {
                console.error("Failed to load conversation", err)
                const failure = openFailureOf(err, id === conversationIdRef.current)
                if (failure && isAskedFor) {
                    if (id !== conversationIdRef.current) streamSessionRef.current++
                    setConversationId(id)
                    setConversationSpace(null)
                    setContentWithheld(false)
                    setConversationBlockList([])
                    startOpening(id, null)
                    setConversationTitle(null)
                    setConversationRole('VIEW')
                    setOpenFailure({ ...failure, madeAt })
                }
            }
        }
    }, [readToken, accessRefused, isSessionAuthenticated, signIn, startOpening, getAccessTokenSilently, navigate, setSelectedInstructionId, replyEnded])

    // In the Mac app a conversation that didn't open while the engine started opens once it is ready.
    const engineReady = useEngineReadyCount()
    const reopenedAtRef = useRef(0)
    useEffect(() => {
        if (!openFailure?.canRetry || openFailure.madeAt >= engineReady || reopenedAtRef.current >= engineReady) return
        reopenedAtRef.current = engineReady
        void loadConversation(conversationIdRef.current)
    }, [openFailure, engineReady, loadConversation])

    // Deliver the person's answer to the durable run generating [messageId]. The
    // run resumes from its checkpoint; the still-open stream delivers what follows.
    const submitRunAnswer = useCallback(async (messageId: string, answer: RunAnswer) => {
        const pending = awaitingInputs[messageId]
        const runId = (pending?.run_id ?? (pending as any)?.runId) as string | undefined
        if (!runId) {
            console.warn('No run id for awaiting message', messageId)
            return false
        }
        const token = await getAccessTokenSilently().catch(e => {
            console.warn('Could not get access token', e)
            return null
        })
        const ok = token ? await resumeRunApi(token, runId, conversationIdRef.current, answer) : false
        if (!ok) {
            if (ok === false) showToast(i18n.t('conversation.approval.notSent'))
            return false
        }
        // Clear only the request answered: the stream may already carry the next one.
        setAwaitingInputs(prev => {
            if (prev[messageId]?.request_id !== pending?.request_id) return prev
            const next = { ...prev }
            delete next[messageId]
            return next
        })
        return true
    }, [awaitingInputs, getAccessTokenSilently, showToast])

    const stopRun = useCallback((messageId: string) => {
        const block = conversationBlockList.find(b =>
            b.responseMessages.some(m => m.messageId === messageId))
        const message = block?.responseMessages.find(m => m.messageId === messageId)
        if (!block || !message) return
        stopGenerating(block.conversationBlockId, message.aiVendor)
        // Stop ends the wait: the composer comes back at once.
        setAwaitingInputs(prev => withoutRequest(prev, messageId))
    }, [conversationBlockList, stopGenerating])

    /**
     * Fork the loaded conversation at [messageId]: the backend copies every
     * message up to and including it into a new conversation titled
     * "Forked <title>", recording the parent id. The history sidebar owns its
     * list in component-local state, so the fork is announced via a window
     * event (it nests the fork under its parent immediately); then we
     * navigate to the fork, which loads it like any other conversation.
     */
    const forkConversation = useCallback(async (messageId: string) => {
        const sourceConversationId = conversationIdRef.current
        if (!sourceConversationId) return
        try {
            const token = await getAccessTokenSilently()
            const fork = await forkConversationApi(token, sourceConversationId, messageId)
            if (!onPageRef.current) return
            window.dispatchEvent(new CustomEvent(CONVERSATION_FORKED_EVENT, { detail: fork }))
            showToast(i18n.t('conversation.conversationHistory.forkedToast'))
            // A fork stays in its parent's space, the page it was made on
            navigate(spacePath(spaceRef.current, fork.conversationId))
        } catch (err) {
            console.error('Failed to fork conversation:', err)
            showToast(err instanceof ServerMessageError && err.code ? err.message : i18n.t('conversation.conversationHistory.forkFailed'))
        }
    }, [getAccessTokenSilently, navigate, showToast])

    const resetConversation = useCallback(() => {
        streamSessionRef.current++
        navigate(spacePath(spaceRef.current))
        if (customerId) {
            // Drafts older component-library versions left in localStorage
            Object.keys(localStorage).forEach(key => {
                if (key.startsWith(customerKey(customerId, StorageSuffix.promptEditorContentPrefix))) {
                    localStorage.removeItem(key)
                }
            })
        }

        // A new chat's first turn sets only the ref, so the state may already be
        // '' and its effect would never clear the ref.
        conversationIdRef.current = ''
        setConversationId('')
        setConversationSpace(null)
        setContentWithheld(false)
        setOpenFailure(null)
        // A fresh block id: the left chat's editor would otherwise stay mounted
        // for the new chat, still holding the prompt it sent.
        setConversationBlockList([
            {
                conversationBlockId: `conv-${Date.now()}`,
                prompt: '',
                responseMessages: [],
                isLoading: false,
                status: 'draft',
            },
        ])
        signedInChatRef.current = ''
        startOpening('', null)
        setSelectedResponseByBlock({})
        setConversationTitle(null)
        setConversationRole('OWNER')
        setPendingProjectId(null)
    }, [navigate, customerId, setPendingProjectId, startOpening])

    /**
     * Start a fresh conversation that will be created inside the given
     * project when its first message is sent (the message+ action on a
     * project row). Same reset as a plain new chat, plus the pending
     * project — reset clears it, so it is set after.
     */
    const startConversationInProject = useCallback((projectId: string) => {
        resetConversation()
        setPendingProjectId(projectId)
    }, [resetConversation, setPendingProjectId])

    const clearPendingProject = useCallback(() => {
        setPendingProjectId(null)
    }, [setPendingProjectId])

    // --- Core Actions ---
    const addNewConversationBlock = useCallback(() => {
        const newConversation: ConversationBlock = {
            conversationBlockId: `conv-${Date.now()}`,
            prompt: '',
            responseMessages: [],
            isLoading: false,
            status: 'draft',
        }
        setConversationBlockList(prev => [...prev, newConversation])
    }, [])

    const updatePromptInConversationBlock = useCallback((conversationBlockId: string, prompt: string) => {
        updateConversationBlock(conversationBlockId, { prompt })
    }, [updateConversationBlock])

    const setDraftPrompt = useCallback((prompt: string) => {
        setConversationBlockList(prev => {
            const index = prev.map(block => block.status !== 'resolved' && !block.isLoading).lastIndexOf(true)
            return index < 0 ? prev : prev.map((block, i) => (i === index ? { ...block, prompt } : block))
        })
    }, [])

    const validateAndPrepareGeneration = (id: string, overridePrompt?: string, selectedMessageId?: string | null) => {
        const conversationBlock = conversationBlockList.find(c => c.conversationBlockId === id)
        if (!conversationBlock) return null
        if (!isAuthenticated || !customerId) {
            showToast(i18n.t('toasts.auth.loginFirst'))
            return null
        }

        const localCode = localCodeConfig()
        const aiConfigs = localCode ? [localCode] : config.filter(c => c.aiVendor && c.model && c.model.trim() !== '')
        if (aiConfigs.length === 0) {
            showToast(i18n.t('toasts.ai.selectVendorAndModel'))
            return null
        }

        // A Build chat runs a Code agent or nothing: the server refuses it without one
        if (space === 'build' && !spaceAgentId()) {
            showToast(i18n.t('sidebar.agentPickerWidget.noCodeAgents'))
            return null
        }

        chatChangesRef.current++

        const index = conversationBlockList.findIndex(c => c.conversationBlockId === id)
        let parentResponseId = ''

        // Should use the selected response from the PREVIOUS block as the parent.
        // handleFollowUp stores the selection on the current (new) block, so check there first.
        if (index > 0) {
            const prevBlock = conversationBlockList[index - 1]
            const currentBlockSelectedId = getSelectedResponseForBlock(id)
            const prevBlockSelectedId = getSelectedResponseForBlock(prevBlock.conversationBlockId)

            if (currentBlockSelectedId) {
                parentResponseId = currentBlockSelectedId
            } else if (prevBlockSelectedId) {
                parentResponseId = prevBlockSelectedId
            } else if (prevBlock.responseMessages.length > 0) {
                parentResponseId = prevBlock.responseMessages[0].messageId
            }
        }

        // If an explicit override was passed (e.g. from a specific "Regenerate" button?), use that. 
        // Otherwise use the resolved parent from context.
        const finalSelectedResponseId = selectedMessageId !== undefined && selectedMessageId !== null
            ? selectedMessageId
            : parentResponseId

        const promptToUse = overridePrompt ?? conversationBlock.prompt

        return { conversationBlock, aiConfigs, finalSelectedResponseId, promptToUse }
    }

    const generateResponses = async (id: string, overridePrompt?: string, selectedMessageId?: string | null) => {
        const prep = validateAndPrepareGeneration(id, overridePrompt, selectedMessageId)
        if (!prep) return

        const { aiConfigs, finalSelectedResponseId, promptToUse } = prep

        updateConversationBlock(id, { isLoading: true, responseMessages: [], sentAt: Date.now() })
        try {
            const token = await getAccessTokenSilently()

            const instruction = customerInstructions.find(i => i.id === selectedInstructionId)
            const instructionVersion = instruction ? instruction.version.toString() : ""
            const instructionId = selectedInstructionId || ""

            const responses = await fetchVendorResponses(
                token,
                aiConfigs,
                promptToUse,
                finalSelectedResponseId,
                instructionId,
                instructionVersion,
                prep.conversationBlock.attachments ?? []
            )

            updateConversationBlock(id, {
                responseMessages: responses,
                isLoading: false,
                status: 'resolved',
                // Commit the prompt to context only on success
                prompt: promptToUse
            })
            setSelectedResponseForBlock(id, '')
        } catch (err: any) {
            // One error card per requested vendor with the real reason — the
            // batched call failed for all of them, not just OpenAI
            const reason = err?.message || i18n.t('errors.ai.generateTextFailed')
            updateConversationBlock(id, {
                responseMessages: aiConfigs.map((c, index) => ({
                    aiVendor: c.aiVendor,
                    model: c.model ?? null,
                    text: '',
                    messageId: `error-${index}`,
                    error: reason,
                })),
                isLoading: false,
                status: 'resolved',
            })
        }
    }

    const generateResponsesStream = async (id: string, overridePrompt?: string, selectedMessageId?: string | null, vendorToRegenerate?: AIVendor, attachments?: AttachmentRef[]) => {
        const prep = validateAndPrepareGeneration(id, overridePrompt, selectedMessageId)
        if (!prep) return

        let { aiConfigs, finalSelectedResponseId, promptToUse } = prep

        // Regeneration resends the turn's original attachments as part of the input
        const attachmentsToUse = attachments ?? prep.conversationBlock.attachments ?? []

        // Regenerate reuses the turn's existing user message instead of letting
        // the backend guess from prompt text, which only works while the
        // original send is still mid-flight, never for a later Regenerate.
        const regenerateMessageId = vendorToRegenerate ? promptIdOf(prep.conversationBlock) : undefined

        if (vendorToRegenerate) {
             aiConfigs = aiConfigs.filter(c => c.aiVendor === vendorToRegenerate)
             if (aiConfigs.length === 0) {
                 showToast(i18n.t('toasts.ai.selectValidModelForVendor', { vendor: vendorToRegenerate }))
                 return
             }
             // A stopped reply's request can stay open until its headers
             // arrive; regenerating it before then would race that stream.
             if (abortControllers.current.has(`${id}-${vendorToRegenerate}`)) return
        }
        
        const session = streamSessionRef.current
        const onScreen = () => streamSessionRef.current === session
        const sentFrom = pathnameRef.current

        const turnControllers = new Map<string, AbortController>()
        aiConfigs.forEach(c => {
             const key = `${id}-${c.aiVendor}`
             const controller = new AbortController()
             turnControllers.set(key, controller)
             abortControllers.current.set(key, controller)
             generationIds.current.set(key, newGenerationId())
             stopRequested.current.delete(key)
             headersReceived.current.delete(key)
        })
        // Drops a vendor's stream once it is over, unless a newer turn (a
        // regenerate) already took the key over. Its stop flags stay until
        // the key's next turn: the launcher reads them after the stream ends.
        const releaseStream = (key: string) => {
            if (abortControllers.current.get(key) !== turnControllers.get(key)) return
            abortControllers.current.delete(key)
            generationIds.current.delete(key)
        }

        const timestamp = Date.now()
        conversationBlockList.forEach(b => b.responseMessages.forEach(m => shownRepliesRef.current.add(m.messageId)))
        const shownMessageIds = new Set(shownRepliesRef.current)
        const history = loadHistoryCache(customerId, space)
        const knownConversationIds = new Set(
            [...(history?.items ?? []), ...(history?.pinned ?? []), ...Object.values(history?.projectItems ?? {}).flat()]
                .map(c => c.conversationId))
        const firstSentAt = (vendorToRegenerate && prep.conversationBlock.sentAt) || timestamp
        const attachmentIds = attachmentIdsOf({ attachments: attachmentsToUse })
        const sameWordsSentAt = conversationBlockList
            .filter(b => b.conversationBlockId !== id && b.prompt === promptToUse && sameFiles(attachmentIdsOf(b), attachmentIds) && !b.responseMessages.some(m => m.previousMessageId))
            .flatMap(b => b.sentAt ?? [])
        const cardMadeAgain = vendorToRegenerate && prep.conversationBlock.responseMessages.find(m => m.aiVendor === vendorToRegenerate)
        const cardKey = `${conversationIdRef.current}-${id}-${vendorToRegenerate}`
        if (cardMadeAgain && !isUnnamed(cardMadeAgain)) {
            // One that failed or was stopped may not have been saved: then the server has the one before it still.
            const isSaved = !cardMadeAgain.error && cardMadeAgain.stopReason !== STOP_REASON_CANCELLED
            const before = isSaved ? [] : replacedRepliesRef.current.get(cardKey) ?? []
            replacedRepliesRef.current.set(cardKey, [...before.filter(m => m.messageId === cardMadeAgain.messageId), cardMadeAgain])
        }
        const replaced = replacedRepliesRef.current.get(cardKey) ?? []

        // Ensure we conditionally scope message injections (avoid overriding siblings)
        let initialResponseMessages: Message[] = []
        
        setConversationBlockList(prev => prev.map(block => {
             if (block.conversationBlockId === id) {
                 let newMsgs = [...block.responseMessages]
                 
                 if (vendorToRegenerate) {
                     const existingIndex = newMsgs.findIndex(m => m.aiVendor === vendorToRegenerate)
                     const newMsg: Message = {
                         aiVendor: vendorToRegenerate,
                         model: aiConfigs[0]?.model ?? null,
                         text: '',
                         messageId: `resp-${timestamp}-regen`,
                         // The turn keeps the id of its prompt when this try fails too
                         previousMessageId: regenerateMessageId,
                         isLoading: true
                     }
                     if (existingIndex !== -1) {
                         newMsgs[existingIndex] = newMsg
                     } else {
                         newMsgs.push(newMsg)
                     }
                     initialResponseMessages = [newMsg] // RunStream only gets this element
                 } else {
                     newMsgs = aiConfigs.map((config, index) => ({
                         aiVendor: config.aiVendor,
                         model: config.model ?? null,
                         text: '',
                         messageId: `resp-${timestamp}-${index}`,
                         isLoading: true
                     }))
                     initialResponseMessages = newMsgs
                 }
                 
                 // Regenerating a single vendor re-uses the original send time
                 return { ...block, isLoading: true, prompt: promptToUse, attachments: attachmentsToUse, responseMessages: newMsgs, sentAt: vendorToRegenerate ? block.sentAt : timestamp }
             }
             return block
        }))

        // The chat it was sent in; empty for the first message of a new one. Another chat can be on screen soon.
        const currentConversationId = conversationIdRef.current
        const projectId = pendingProjectIdRef.current
        // How many models this turn's message went to.
        let asked = 0

        try {
            const token = await getAccessTokenSilently()

            // What a first message was answered with that may have opened a chat which the page can't find:
            // another model's request would open a second one.
            let unsureAnswer: string | null = null
            // Helper to perform the fetch for a specific config; the chat it ran in, when the server named one
            const runStream = async (conf: AIConfig, msgId: string, onIdResolved?: (id: string) => void, explicitConversationId?: string, index: number = 0) => {
                let resolvedConversationId: string | undefined
                const noteId = (cid: string) => {
                    resolvedConversationId = cid.split(',')[0].trim()
                    onIdResolved?.(cid)
                }
                try {
                    await streamVendor(conf, msgId, noteId, explicitConversationId, index)
                } finally {
                    const controller = turnControllers.get(`${id}-${conf.aiVendor}`)
                    if (controller) soughtRepliesRef.current.delete(controller)
                    releaseStream(`${id}-${conf.aiVendor}`)
                    replyEnded(explicitConversationId || resolvedConversationId, space)
                }
                return resolvedConversationId
            }
            const streamVendor = async (conf: AIConfig, msgId: string, onIdResolved?: (id: string) => void, explicitConversationId?: string, index: number = 0) => {
                const streamKey = `${id}-${conf.aiVendor}`
                let accumulatedText = ""
                // Track the active message ID (starts as placeholder, updates to real backend ID)
                let currentMsgId = msgId
                const cursor = newRunCursor()

                const idToUse = explicitConversationId || currentConversationId
                // The chat it is in, also once another one is on screen: the server names a new one.
                let chatId = idToUse

                const instruction = customerInstructions.find(i => i.id === selectedInstructionId)
                const instructionVersion = instruction ? instruction.version.toString() : ""
                const instructionId = selectedInstructionId || ""

                const handleActivity = (event: ActivityEvent) => {
                    setConversationBlockList(prev => prev.map(block => {
                        if (block.conversationBlockId !== id) return block
                        const msgs = block.responseMessages.map(m => {
                            if (m.messageId !== currentMsgId && m.messageId !== msgId) return m
                            return { ...m, activity: appendActivity(m.activity, event) }
                        })
                        return { ...block, responseMessages: msgs }
                    }))
                }

                const handleDelta = (chunk: string) => {
                    accumulatedText += chunk
                    setConversationBlockList(prev =>
                        prev.map(block => {
                            if (block.conversationBlockId === id) {
                                const msgs = block.responseMessages.map(m => {
                                    // Match either the current active ID (which might be new) OR the original placeholder ID (if state update hasn't landed yet)
                                    const isMatch = (m.messageId === currentMsgId || m.messageId === msgId)
                                    if (isMatch) {
                                        return { ...m, text: accumulatedText }
                                    }
                                    return m
                                })
                                return { ...block, responseMessages: msgs }
                            }
                            return block
                        })
                    )
                }

                const handleRun = (runId: string, elapsedMs?: number) => {
                    cursor.runId = runId
                    if (elapsedMs == null) return
                    setConversationBlockList(prev => prev.map(block => {
                        if (block.conversationBlockId !== id) return block
                        const msgs = block.responseMessages.map(m => {
                            if (m.messageId !== currentMsgId && m.messageId !== msgId) return m
                            return { ...m, activity: [...(m.activity ?? []), turnClockEvent(elapsedMs)] }
                        })
                        return { ...block, responseMessages: msgs }
                    }))
                }
                const handleSeq = (seq: number) => { cursor.lastSeq = seq }

                const handleGeneratedAttachments = (attachments: AttachmentRef[]) => {
                    setConversationBlockList(prev => prev.map(block => {
                        if (block.conversationBlockId !== id) return block
                        const msgs = block.responseMessages.map(m => {
                            if (m.messageId !== currentMsgId && m.messageId !== msgId) return m
                            // Multiple "ga" events per turn are possible — merge by id
                            const existing = m.generatedAttachments ?? []
                            const merged = [
                                ...existing,
                                ...attachments.filter(a => !existing.some(e => e.attachmentId === a.attachmentId)),
                            ]
                            return { ...m, generatedAttachments: merged }
                        })
                        return { ...block, responseMessages: msgs }
                    }))
                }

                const handleWebSources = (sources: WebSource[]) => {
                    setConversationBlockList(prev => prev.map(block => {
                        if (block.conversationBlockId !== id) return block
                        const msgs = block.responseMessages.map(m => {
                            if (m.messageId !== currentMsgId && m.messageId !== msgId) return m
                            return { ...m, webSources: sources }
                        })
                        return { ...block, responseMessages: msgs }
                    }))
                }

                // Durable run paused on interrupt() — record the pending input
                // request against this message so the UI can prompt + reply.
                const handleAwaitingInput = (payload: AwaitingInput) => {
                    setAwaitingInputs(prev => ({ ...prev, [currentMsgId]: payload }))
                }

                // The round that just streamed ended in in-graph tool calls —
                // its text was a preamble, not the answer. Clear it so the
                // next round starts from empty; the narration stays visible in
                // the activity panel (the round's `reasoning`).
                const handleContentReset = () => {
                    accumulatedText = ""
                    setConversationBlockList(prev => prev.map(block => {
                        if (block.conversationBlockId !== id) return block
                        const msgs = block.responseMessages.map(m => {
                            if (m.messageId !== currentMsgId && m.messageId !== msgId) return m
                            return { ...m, text: "" }
                        })
                        return { ...block, responseMessages: msgs }
                    }))
                }

                // The vendor's raw finish reason for the turn — recorded on the
                // message so the card can always show why generation ended.
                const handleStopReason = (reason: string) => {
                    setConversationBlockList(prev => prev.map(block => {
                        if (block.conversationBlockId !== id) return block
                        const msgs = block.responseMessages.map(m => {
                            if (m.messageId !== currentMsgId && m.messageId !== msgId) return m
                            return { ...m, stopReason: reason }
                        })
                        return { ...block, responseMessages: msgs }
                    }))
                }

                const savedPlace = (): SavedPlace => ({ conversationId: chatId, messageId: currentMsgId, promptId: regenerateMessageId, replaced })

                // Finish THIS vendor's message only — on failure the streamed
                // text is kept and the reason is attached; other vendors'
                // streams are untouched
                const finishVendorMessage = (errorReason: string | null, stopReason?: string) => {
                    setAwaitingInputs(prev => {
                        if (!(currentMsgId in prev) && !(msgId in prev)) return prev
                        const next = { ...prev }
                        delete next[currentMsgId]
                        delete next[msgId]
                        return next
                    })
                    setConversationBlockList(prev => prev.map(block => {
                        if (block.conversationBlockId !== id) return block
                        const msgs = block.responseMessages.map(m => {
                            if (m.messageId !== currentMsgId && m.messageId !== msgId) return m
                            return {
                                ...m,
                                isLoading: false,
                                ...(errorReason ? { error: errorReason } : {}),
                                ...(stopReason ? { stopReason } : {}),
                            }
                        })
                        return { ...block, responseMessages: msgs }
                    }))
                }

                const handleMetadata = (metadata: StreamMetadata) => {
                    const newConversationId = metadata.conversationId
                    const sanitizedId = newConversationId?.split(',')[0].trim()

                    if (sanitizedId) {
                        chatId = sanitizedId
                        if (onScreen()) conversationIdRef.current = sanitizedId
                    }

                    // The server may have applied the customer's default
                    // instruction to a request that sent none — reflect it
                    // so the header badge appears without a reload
                    if (metadata.instructionId && metadata.instructionId !== selectedInstructionId) {
                        setSelectedInstructionId(metadata.instructionId)
                        const applied = customerInstructions.find(i => i.id === metadata.instructionId)
                        if (applied) setSystemPrompt(applied.instruction)
                    }

                    // Capture currentMsgId BEFORE updating it later in this callback.
                    // Essential because the functional state update below executes asynchronously/later, 
                    // and if we don't capture it here, the closure might see the updated value!
                    const targetId = currentMsgId

                    // Update metadata in the conversation block
                    setConversationBlockList(prev =>
                        prev.map(block => {
                            if (block.conversationBlockId === id) {
                                const msgs = block.responseMessages.map(m => {
                                    // 1. Link to User Message (previousMessageId)
                                    // 2. Update to Real Assistant Message ID (metadata.responseMessageId)
                                    if (m.messageId === targetId) {
                                        const updates: any = {}
                                        if (metadata.messageId) updates.previousMessageId = metadata.messageId
                                        if (metadata.responseMessageId) updates.messageId = metadata.responseMessageId
                                        if (metadata.inputTokens != null) updates.inputTokens = metadata.inputTokens
                                        if (metadata.outputTokens != null) updates.outputTokens = metadata.outputTokens
                                        if (metadata.totalTokens != null) updates.totalTokens = metadata.totalTokens
                                        if (metadata.tokensReadFromCache != null) updates.tokensReadFromCache = metadata.tokensReadFromCache
                                        return { ...m, ...updates }
                                    }
                                    return m
                                })
                                return { ...block, responseMessages: msgs }
                            }
                            return block
                        })
                    )

                    // Update local reference so subsequent chunks target the new ID
                    if (metadata.responseMessageId) {
                        currentMsgId = metadata.responseMessageId
                    }

                    if (onIdResolved && newConversationId) onIdResolved(newConversationId)

                    headersReceived.current.add(streamKey)
                    // Stopped before the headers: the request stayed
                    // open only for the ids passed on above.
                    if (stopRequested.current.has(streamKey)) turnControllers.get(streamKey)?.abort()
                }

                try {
                    asked += 1
                    await fetchVendorResponseStream(
                        token,
                        conf,
                        promptToUse,
                        finalSelectedResponseId,
                        instructionId,
                        instructionVersion,
                        handleDelta,
                        handleMetadata,
                        { conversationId: idToUse, projectId },
                        handleActivity,
                        turnControllers.get(streamKey)?.signal,
                        attachmentsToUse,
                        handleWebSources,
                        handleGeneratedAttachments,
                        handleAwaitingInput,
                        handleContentReset,
                        handleStopReason,
                        regenerateMessageId,
                        generationIds.current.get(streamKey),
                        aiConfigs.length,
                        { onRun: handleRun, onSeq: handleSeq }
                    )
                } catch (err: any) {
                    // Session problems affect every vendor — let the outer
                    // handler deal with logout. Under a host identity that logout
                    // does nothing, and the turn stays: its card says it.
                    if (
                        err?.error === 'login_required' ||
                        err?.error === 'consent_required' ||
                        err?.message?.includes('Login required')
                    ) {
                        if (!hostIdentity) throw err
                        finishVendorMessage(i18n.t('errors.ai.signInRefused'))
                        return
                    }
                    if (err?.name === 'AbortError') {
                        // User stopped this vendor — keep whatever streamed, no
                        // error. The stop reason keeps the card on screen even
                        // when nothing streamed yet (stopped while thinking).
                        // stopGenerating already issued the server-side
                        // cancel, keyed by the client-generated generationId so
                        // it works even before response headers arrive.
                        finishVendorMessage(null, STOP_REASON_CANCELLED)
                        return
                    }
                    if (!onPageRef.current) return
                    const controller = turnControllers.get(streamKey)
                    const signal = controller?.signal
                    if (controller) soughtRepliesRef.current.add(controller)
                    let found: FoundTurn | null = null
                    if (!headersReceived.current.has(streamKey)
                        && (LOST_TURN_CODES.includes(err?.code) || (err?.code === 'SERVER_BUSY' && !idToUse))) {
                        found = await findLostTurn(getAccessTokenSilently, {
                            conversationId: idToUse, space, prompt: promptToUse, attachmentIds, customerId, vendor: conf.aiVendor,
                            sentAt: firstSentAt, sameWordsSentAt, knownConversationIds, shownMessageIds,
                            messageId: regenerateMessageId, replaced,
                            siblingsAtWork: Array.from(abortControllers.current.keys()).some(key => key !== streamKey && key.startsWith(`${id}-`)),
                        }, signal).catch(() => null)
                        if (found) {
                            if (found.runId) cursor.runId = found.runId
                            handleMetadata({
                                conversationId: found.conversationId,
                                messageId: found.reply?.previousMessageId ?? null,
                                responseMessageId: found.reply?.messageId ?? null,
                                aiVendor: conf.aiVendor,
                                instructionId: null,
                                inputTokens: null,
                                outputTokens: null,
                                totalTokens: null,
                                tokensReadFromCache: null,
                            })
                        }
                        if (signal?.aborted || stopRequested.current.has(streamKey)) {
                            finishVendorMessage(null, STOP_REASON_CANCELLED)
                            return
                        }
                        if (!found && !idToUse) unsureAnswer = err.message
                    }
                    if (cursor.runId && !(err instanceof StreamGenerationError)) {
                        // The run keeps generating without this page (tab hidden,
                        // network dropped): pick its stream up after the last event applied.
                        try {
                            await followRun(getAccessTokenSilently, cursor, chatId, {
                                onDelta: handleDelta,
                                onContentReset: handleContentReset,
                                onStopReason: handleStopReason,
                                onActivity: handleActivity,
                                onWebSources: handleWebSources,
                                onGeneratedAttachments: handleGeneratedAttachments,
                                onAwaitingInput: handleAwaitingInput,
                                onRun: handleRun,
                                onSeq: handleSeq,
                            }, signal)
                        } catch (resumeErr: any) {
                            if (resumeErr?.name === 'AbortError') {
                                finishVendorMessage(null, STOP_REASON_CANCELLED)
                                return
                            }
                            reportReplyRecoveryFailed(resumeErr)
                            finishVendorMessage(resumeErr instanceof StreamGenerationError
                                ? resumeErr.message
                                : i18n.t('errors.ai.generateTextStreamFailed'))
                            return
                        }
                        if (!cursor.active) {
                            const saved = await fetchPersistedResponse(token, savedPlace())
                            if (saved) {
                                accumulatedText = saved.text
                                setConversationBlockList(prev => prev.map(block => {
                                    if (block.conversationBlockId !== id) return block
                                    const msgs = block.responseMessages.map(m => {
                                        if (m.messageId !== currentMsgId && m.messageId !== msgId) return m
                                        return {
                                            ...m,
                                            text: saved.text,
                                            activity: savedActivity(saved, m),
                                            webSources: saved.webSources ?? m.webSources,
                                            generatedAttachments: saved.generatedAttachments ?? m.generatedAttachments,
                                            stopReason: saved.stopReason ?? m.stopReason,
                                        }
                                    })
                                    return { ...block, responseMessages: msgs }
                                }))
                            } else {
                                finishVendorMessage((!cursor.isLost && err?.message) || i18n.t('errors.ai.generateTextStreamFailed'))
                                return
                            }
                        }
                    } else {
                        console.error(`Stream failed for vendor ${conf.aiVendor}`, err)
                        // No durable run to reattach to (the server fell back to a
                        // direct stream): it still saves the reply, so when the
                        // response id is known (metadata arrived before the drop),
                        // poll for the persisted message instead of failing the turn.
                        // A StreamGenerationError is the server's final word, so nothing
                        // more is coming: it saves a response only when text streamed,
                        // and one look is enough to pick up that copy's usage and sources.
                        // A reply that couldn't be saved has no such copy: what its id holds
                        // is the reply it was to replace.
                        const isFinal = err instanceof StreamGenerationError
                        const isLost = isFinal && err.code === REPLY_NOT_SAVED
                        if (currentMsgId !== msgId && !isLost && (!isFinal || accumulatedText)) {
                            const recovered = found?.reply && !found.reply.isLoading ? found.reply
                                : await recoverPersistedResponse(token, savedPlace(), signal, isFinal ? 1 : undefined)
                            if (signal?.aborted) {
                                finishVendorMessage(null, STOP_REASON_CANCELLED)
                                return
                            }
                            if (recovered) {
                                setConversationBlockList(prev => prev.map(block => {
                                    if (block.conversationBlockId !== id) return block
                                    const msgs = block.responseMessages.map(m => {
                                        if (m.messageId !== currentMsgId && m.messageId !== msgId) return m
                                        return {
                                            ...m,
                                            text: recovered.text,
                                            activity: savedActivity(recovered, m),
                                            stopReason: recovered.stopReason ?? m.stopReason,
                                            webSources: recovered.webSources ?? m.webSources,
                                            generatedAttachments: recovered.generatedAttachments ?? m.generatedAttachments,
                                            inputTokens: recovered.inputTokens ?? m.inputTokens,
                                            outputTokens: recovered.outputTokens ?? m.outputTokens,
                                            totalTokens: recovered.totalTokens ?? m.totalTokens,
                                            costUsd: recovered.costUsd ?? m.costUsd,
                                            usageByModel: usageByModelOf(recovered) ?? usageByModelOf(m),
                                        }
                                    })
                                    return { ...block, responseMessages: msgs }
                                }))
                                // A StreamGenerationError is the server explicitly
                                // saying generation failed (vendor error / dropped
                                // retrieval-server connection) — the recovered text
                                // is whatever was salvaged, not a complete answer,
                                // so still flag it rather than presenting it as a
                                // clean finish. Any other error reaching here (e.g.
                                // a plain dropped connection while the server-side
                                // generation kept running, as with a backgrounded
                                // mobile tab) recovered a real, complete answer —
                                // stay silent.
                                finishVendorMessage(err instanceof StreamGenerationError ? err.message : found?.reply?.error ?? null)
                                return
                            }
                        }
                        finishVendorMessage(err?.message || i18n.t('errors.ai.generateTextStreamFailed'))
                        return
                    }
                }

                // The run's stream is over: nothing is waiting on the person any more,
                // even when no one answered (the run moved on without a reply).
                setAwaitingInputs(prev => withoutRequest(withoutRequest(prev, currentMsgId), msgId))

                if (currentMsgId && chatId) {
                    try {
                        const metrics = await getAIUsageActivity(token, chatId, currentMsgId)
                        if (metrics) {
                            setConversationBlockList(prev => prev.map(block => {
                                if (block.conversationBlockId === id) {
                                    const newMsgs = [...block.responseMessages]
                                    const indexToUpdate = newMsgs.findIndex(m => m.messageId === currentMsgId || m.messageId === msgId)
                                    if (indexToUpdate !== -1) {
                                        newMsgs[indexToUpdate] = withUsage(newMsgs[indexToUpdate], metrics)
                                    }
                                    return { ...block, responseMessages: newMsgs }
                                }
                                return block
                            }))
                        }
                    } catch (e) {
                         console.warn("Failed retrieving AI usage manually after stream", e)
                    }
                }

                // ✅ Mark this specific message stream as finished using reliable Index targeting
                setConversationBlockList(prev =>
                    prev.map(block => {
                        if (block.conversationBlockId === id) {
                            const newMsgs = [...block.responseMessages]
                            const indexToUpdate = newMsgs.findIndex(m => m.messageId === currentMsgId || m.messageId === msgId)
                            if (indexToUpdate !== -1) {
                                newMsgs[indexToUpdate] = { ...newMsgs[indexToUpdate], isLoading: false }
                            }
                            return { ...block, responseMessages: newMsgs }
                        }
                        return block
                    })
                )
            }

            if (currentConversationId) {
                // Scenario A: Parallel execution for existing chat
                await Promise.all(aiConfigs.map((config, index) =>
                    // Pass the index!
                    runStream(config, initialResponseMessages[index].messageId, undefined, undefined, index)
                ))
            } else {
                // Scenario B: Smart Sequential Start for new conversation
                // Try each vendor in turn as the "starter" until one yields a
                // conversation ID — a starter that fails (e.g. bad API key)
                // marks only its own message as errored, and the next vendor
                // takes over so the rest still run.
                const pendingPromises: Promise<any>[] = []
                let starterIndex = 0
                let establishedId: string | null = null

                while (starterIndex < aiConfigs.length && !establishedId) {
                    // Create a promise that resolves when ID is received
                    let resolveId: (id: string) => void = () => { }
                    const idPromise = new Promise<string>(r => { resolveId = r })

                    const starterPromise = runStream(
                        aiConfigs[starterIndex],
                        initialResponseMessages[starterIndex].messageId,
                        resolveId,
                        undefined,
                        starterIndex
                    )

                    // Race: Wait for ID or Stream Completion (in case of error/no-ID)
                    const result = await Promise.race([
                        idPromise.then(id => ({ type: 'id', value: id })),
                        starterPromise.then(id => ({ type: 'done', value: id }))
                    ])
                    pendingPromises.push(starterPromise)

                    if (result.value) {
                        establishedId = result.value
                    } else if (stopRequested.current.has(`${id}-${aiConfigs[starterIndex].aiVendor}`)) {
                        // Stopped before the server answered: the stopped
                        // request may already have opened the conversation, so
                        // another starter would open a second one.
                        break
                    } else if (unsureAnswer || !onPageRef.current) {
                        break
                    } else {
                        // Stream ended without a conversation ID (it failed
                        // before streaming) — promote the next vendor to starter
                        starterIndex++
                    }
                }

                if (!establishedId) {
                    // Vendors that never launched: the turn was stopped, or its chat may exist.
                    const unlaunched = new Set(aiConfigs.slice(starterIndex + 1).map(c => c.aiVendor))
                    setConversationBlockList(prev => prev.map(block =>
                        block.conversationBlockId !== id ? block : {
                            ...block,
                            responseMessages: block.responseMessages.map(m =>
                                !m.isLoading || !unlaunched.has(m.aiVendor) ? m
                                    : unsureAnswer ? { ...m, isLoading: false, error: unsureAnswer } : markStopped(m)),
                        }))
                }

                if (establishedId) {
                    const instruction = customerInstructions.find(i => i.id === selectedInstructionId)
                    // Fire-and-forget title generation
                    createConversationTitle(token, {
                        conversationId: establishedId,
                        prompt: promptToUse,
                        instructionName: instruction?.name
                    }).then(res => {
                        if (res.title && onScreen()) {
                            setConversationTitle(res.title)
                        }
                    }).catch(err => console.warn("Background title generation failed", err))

                    if (starterIndex + 1 < aiConfigs.length) {
                        // ID established! Launch the rest immediately.
                        const remainingConfigs = aiConfigs.slice(starterIndex + 1)
                        const remainingMsgs = initialResponseMessages.slice(starterIndex + 1)

                        // Small delay to ensure backend stability and initial write settlement
                        await new Promise(r => setTimeout(r, 200))

                        const others = remainingConfigs.map((config, i) =>
                            // Note: index for remaining is offset past the starter
                            runStream(config, remainingMsgs[i].messageId, undefined, establishedId!, starterIndex + 1 + i)
                        )
                        pendingPromises.push(...others)
                    }
                }

                await Promise.all(pendingPromises)
            }


            if (!onScreen()) return
            updateConversationBlock(id, {
                isLoading: false,
                status: 'resolved',
                prompt: promptToUse
            })
            setSelectedResponseForBlock(id, '')

            // Another chat was asked for and is on its way: the end of this turn doesn't undo that
            const { current: address } = pathnameRef
            if (address !== sentFrom && address.startsWith(`${spacePath(spaceRef.current)}/`)) return

            // Navigate securely after all streams are done to avoid cancellation
            if (conversationIdRef.current && conversationIdRef.current !== id) {
                // Sync state so ChatPage knows we match
                setConversationId(conversationIdRef.current)
                setConversationSpace(space)
                navigate(spacePath(space, conversationIdRef.current))
            }

        } catch (err: any) {
            if (!onScreen()) return
            if (err.name === 'AbortError') {
                updateConversationBlock(id, {
                    isLoading: false,
                    status: 'resolved',
                })
            } else if (
                err?.error === 'login_required' ||
                err?.error === 'consent_required' ||
                err?.message?.includes('Login required')
            ) {
                // Session expired mid-use. Reset block state then logout so the Login button appears. The logout
                // clears what this browser holds of the account, the draft too.
                updateConversationBlock(id, { isLoading: false, status: 'draft' })
                // Another model may take the message still, and one made again without its id may have been sent before.
                const answered = aiConfigs.some(c => headersReceived.current.has(`${id}-${c.aiVendor}`))
                showToast(i18n.t(regenerateMessageId ? 'toasts.auth.sessionExpiredNotRegenerated'
                    : answered ? 'toasts.auth.sessionExpiredMessageSent'
                    : asked > 1 || vendorToRegenerate ? 'toasts.auth.sessionExpiredMessageUnsure'
                    : 'toasts.auth.sessionExpiredMessageLost'))
                logout({ returnTo: window.location.origin, localOnly: true })
            } else {
                // Per-vendor failures are handled inside runStream; this only
                // fires for errors outside the streams (e.g. token fetch).
                // Mark still-loading messages as failed with the real reason —
                // never wipe out text that already streamed.
                const reason = err?.message || i18n.t('errors.ai.generateTextStreamFailed')
                setConversationBlockList(prev => prev.map(block => {
                    if (block.conversationBlockId !== id) return block
                    const msgs = block.responseMessages.map(m =>
                        m.isLoading ? { ...m, isLoading: false, error: reason } : m
                    )
                    return { ...block, responseMessages: msgs, isLoading: false, status: 'resolved' as const }
                }))
            }
        } finally {
            aiConfigs.forEach(c => releaseStream(`${id}-${c.aiVendor}`))
        }
    }

    const addNewConversationBlockWithId = useCallback((id: string) => {
        const newConversation: ConversationBlock = {
            conversationBlockId: id,
            prompt: '',
            responseMessages: [],
            isLoading: false,
            status: 'draft',
        }
        setConversationBlockList(prev => [...prev, newConversation])
    }, [])

    // Latest-ref pattern for the two generation entry points: they close
    // over a lot of state (config, prompts, auth) and are only ever invoked
    // from event handlers, so the context exposes stable wrappers that call
    // the closure from the latest render. This keeps them out of the value
    // memo below without risking stale closures.
    const generateResponsesRef = useRef(generateResponses)
    generateResponsesRef.current = generateResponses
    const generateResponsesStreamRef = useRef(generateResponsesStream)
    generateResponsesStreamRef.current = generateResponsesStream

    const generateResponsesStable = useCallback(
        (id: string, overridePrompt?: string, selectedMessageId?: string | null) =>
            generateResponsesRef.current(id, overridePrompt, selectedMessageId),
        []
    )
    const generateResponsesStreamStable = useCallback(
        (id: string, overridePrompt?: string, selectedMessageId?: string | null, vendorToRegenerate?: AIVendor, attachments?: AttachmentRef[]) =>
            generateResponsesStreamRef.current(id, overridePrompt, selectedMessageId, vendorToRegenerate, attachments),
        []
    )

    // Memoized so provider re-renders with unchanged data hand out the same
    // value object and consumers can skip re-rendering. Every non-stable
    // field is a dep; render-time getters (getSelectedResponseForBlock,
    // getVendorSelectionForBlock) are useCallbacks keyed to their state so
    // the value refreshes exactly when their data changes.
    const value = useMemo<AppConversationContext>(() => ({
        conversationBlockList,
        conversationId,
        conversationSpace,
        contentWithheld,
        openFailure,
        activeBlockId,
        setActiveBlockId,
        systemPrompt,
        setSystemPrompt,
        selectedInstructionId,
        setSelectedInstructionId,
        addNewConversationBlock,
        addNewConversationBlockWithId,
        updateResponseInConversationBlock: updatePromptInConversationBlock,
        setDraftPrompt,
        generateResponses: generateResponsesStable,
        generateResponsesStream: generateResponsesStreamStable,
        stopGenerating,
        forkConversation,
        selectedResponseByBlock,
        setSelectedResponseForBlock,
        getSelectedResponseForBlock,
        loadConversation,
        resetConversation,
        startConversationInProject,
        clearPendingProject,
        pendingProjectId,
        conversationTitle,
        conversationRole,
        getVendorSelectionForBlock,
        setVendorSelectionForBlock,
    }), [
        conversationBlockList,
        conversationId,
        conversationSpace,
        contentWithheld,
        openFailure,
        activeBlockId,
        systemPrompt,
        setSystemPrompt,
        selectedInstructionId,
        setSelectedInstructionId,
        addNewConversationBlock,
        addNewConversationBlockWithId,
        updatePromptInConversationBlock,
        setDraftPrompt,
        generateResponsesStable,
        generateResponsesStreamStable,
        stopGenerating,
        forkConversation,
        selectedResponseByBlock,
        setSelectedResponseForBlock,
        getSelectedResponseForBlock,
        loadConversation,
        resetConversation,
        startConversationInProject,
        clearPendingProject,
        pendingProjectId,
        conversationTitle,
        conversationRole,
        getVendorSelectionForBlock,
        setVendorSelectionForBlock,
    ])

    const hitlValue = useMemo<RunHitlContextValue>(() => ({
        awaitingInputs,
        submitRunAnswer,
        stopRun,
    }), [awaitingInputs, submitRunAnswer, stopRun])

    return (
        <ConversationContext.Provider value={value}>
            <RunHitlContext.Provider value={hitlValue}>
                <OlderTurnsContext.Provider value={olderTurnsValue}>
                    {children}
                </OlderTurnsContext.Provider>
            </RunHitlContext.Provider>
        </ConversationContext.Provider>
    )
}

export const ConversationProvider = ({ children }: { children: ReactNode }) => (
    <ConversationUIProvider>
        <ConversationDataProvider>{children}</ConversationDataProvider>
    </ConversationUIProvider>
)

export const useConversation = () => {
    const ctx = useContext(ConversationContext)
    if (!ctx) throw new Error('useConversation must be used within a ConversationProvider')
    return ctx
}

/**
 * Fast-changing UI state (draft prompt, viewport tracking). Subscribe here
 * instead of useConversation when you need these fields — they update on
 * every editor debounce tick / scroll, and this context keeps that churn
 * away from the conversation tree.
 */
export const useConversationUI = () => {
    const ctx = useContext(ConversationUIContext)
    if (!ctx) throw new Error('useConversationUI must be used within a ConversationProvider')
    return ctx
}
