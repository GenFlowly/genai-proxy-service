import React, { useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import {
    ConversationWidget,
    ConversationWidgetProvider,
    ConversationWidgetContextValue,
    ConversationWidgetRunRequests,
    PillButton,
    runRequestOf,
    type WebSource,
} from '@genflowly/component-library'
import { useConversation, useConversationUI, useRunHitl } from '../../../../context/ConversationContext'
import { useAuth } from '../../../../context/AuthContext'
import { useAI } from '../../../../context/AIContext'
import { useLayout } from '../../../../context/LayoutContext'
import { useToast } from '../../../../context/ToastContext'
import { uploadAttachment, getAttachmentViewUrl } from '../../../../services/attachmentService'
import { getLearnedFacts, deleteMemoryFact } from '../../../../services/learnedFactsService'
import { getActivityDetail } from '../../../../services/activityDetailService'
import { useVendorDisplayNames } from '../../../../hooks/useVendorDisplayNames'
import { useCodeAgentNeeded } from '../../../../hooks/useSpaceAgents'
import { localCodeKeyStatus, useLocalCodeAgent } from '../../../../hooks/useLocalCodeAgent'
import InstructionPickerModal from '../../../common/InstructionPickerModal/InstructionPickerModal'
import CodeAgentNeeded from '../../../common/CodeAgentNeeded/CodeAgentNeeded'
import NewChatProjectHint from './NewChatProjectHint'
import InstructionChip from './InstructionChip'
import ConversationNote from './ConversationNote'
import { memoryPath, memoryInferencePath } from '../../../../pages/MemoryPage/memoryPaths'
import { serverMessageText } from '../../../../utils/serverMessage'
import { useSpace } from '../../../../hooks/useSpace'
import { citedConversationRoute } from './citedConversation'
import { useCitedReply } from './useCitedReply'
import { useComposerInView } from './useComposerInView'
import OlderTurns from './OlderTurns'

/**
 * Adapter between the app's contexts/services and the shared
 * ConversationWidget from @genflowly/component-library (where the widget's
 * components moved). The app remains the owner of conversation state, auth,
 * and backend calls; the library renders the conversation surface.
 */
export default function ConversationListWidget() {
    const { t } = useTranslation()
    const conversation = useConversation()
    const conversationUI = useConversationUI()
    const {
        isAuthenticated,
        customerId,
        customerName,
        customerPicture,
        user,
        aiVendorAPIKeyStatusList,
        getAccessTokenSilently,
    } = useAuth()
    const space = useSpace()
    const { setSelectedInstructionId, setSystemPrompt } = useAI()
    const { isChatSidebarExpanded, isAiDockExpanded } = useLayout()
    const { showToast } = useToast()
    const getVendorDisplayName = useVendorDisplayNames()
    const [isPickerOpen, setPickerOpen] = useState(false)
    const [isReopening, setReopening] = useState(false)
    const reopen = async () => {
        setReopening(true)
        await conversation.loadConversation(conversation.conversationId)
        setReopening(false)
    }
    // A Build chat can't start without a Code agent: the note takes the composer's place
    const codeAgentNeeded = useCodeAgentNeeded()
    const canCompose = conversation.conversationRole !== 'VIEW' && !codeAgentNeeded
    // The widget's composer sends when a vendor has a key. Build without the account runs its
    // Code agent by the agent's CLI on the host, which needs none: the CLI stands in as that vendor
    const localCodeAgent = useLocalCodeAgent()
    const keyStatuses = useMemo(
        () => (localCodeAgent ? [...aiVendorAPIKeyStatusList, localCodeKeyStatus(localCodeAgent.cli)] : aiVendorAPIKeyStatusList),
        [aiVendorAPIKeyStatusList, localCodeAgent],
    )
    const { awaitingInputs, submitRunAnswer, stopRun } = useRunHitl()
    const navigate = useNavigate()

    const memoryNavigation = useMemo(() => ({
        openMemory: (memoryId: string) => navigate(memoryPath(memoryId)),
        openMemoryInference: (memoryId: string, runId: string) =>
            navigate(memoryInferencePath(memoryId, runId)),
        openMemoryPage: () => navigate('/memory'),
    }), [navigate])

    // A source citing a past conversation opens it at the cited reply, which
    // the widget shows in place of the latest once the conversation is open.
    const openSource = useCallback((source: WebSource) => {
        const route = citedConversationRoute(source, space)
        if (route) navigate(route.path, { state: route.state })
    }, [navigate, space])
    const revealMessageId = useCitedReply()
    useComposerInView()
    const conversationWithReveal = useMemo(
        () => ({ ...conversation, revealMessageId }),
        [conversation, revealMessageId]
    )

    const composer = useMemo(() => ({
        controls: <InstructionChip onClick={() => setPickerOpen(true)} />,
        canCompose,
    }), [canCompose])

    // A paused run's request takes the composer's place. The owner and editors
    // answer it; a viewer reads who it waits for: the person who asked in that
    // turn, else the first one named in the loaded turns.
    // A turn answered by more than one model names the model each request is for.
    const asker = conversation.conversationBlockList.find(b => b.sender)?.sender?.name ?? undefined
    const blocks = conversation.conversationBlockList
    const runRequests = useMemo<ConversationWidgetRunRequests>(() => ({
        waiting: Object.entries(awaitingInputs).map(([messageId, payload]) => {
            const block = blocks.find(b => b.responseMessages.some(m => m.messageId === messageId))
            const vendor = block && block.responseMessages.length > 1
                ? block.responseMessages.find(m => m.messageId === messageId)?.aiVendor
                : undefined
            return {
                messageId,
                request: runRequestOf(payload),
                canAnswer: canCompose,
                answererName: block?.sender?.name ?? asker,
                source: vendor ? getVendorDisplayName(vendor) : undefined,
            }
        }),
        answer: submitRunAnswer,
        stop: canCompose ? stopRun : undefined,
    }), [awaitingInputs, submitRunAnswer, stopRun, canCompose, asker, blocks, getVendorDisplayName])

    const value = useMemo<ConversationWidgetContextValue>(() => ({
        conversation: conversationWithReveal,
        conversationUI,
        auth: {
            isAuthenticated,
            customerId,
            customerName,
            customerPicture,
            user,
            aiVendorAPIKeyStatusList: keyStatuses,
            getAccessTokenSilently
        },
        services: {
            uploadAttachment,
            getAttachmentViewUrl,
            getLearnedFacts,
            deleteMemoryFact,
            getActivityDetail,
            getVendorDisplayName,
            ...memoryNavigation,
            openSource,
        },
        layout: { isLeftSidebarExpanded: isChatSidebarExpanded, isRightSidebarExpanded: isAiDockExpanded },
        showToast,
        composer,
        runRequests,
    }), [
        conversationWithReveal,
        conversationUI,
        isAuthenticated,
        customerId,
        customerName,
        customerPicture,
        user,
        keyStatuses,
        getAccessTokenSilently,
        getVendorDisplayName,
        memoryNavigation,
        openSource,
        isChatSidebarExpanded,
        isAiDockExpanded,
        showToast,
        composer,
        runRequests,
    ])

    // A build conversation outside the Mac app: the server sent none of it, and
    // nothing of it shows (no turns, no thinking panel, no composer)
    if (conversation.contentWithheld) {
        return (
            <ConversationNote data-testid="conversation-opens-in-mac-app">
                {serverMessageText({ code: 'CONVERSATION_OPENS_IN_MAC_APP' })}
            </ConversationNote>
        )
    }

    if (conversation.openFailure) {
        return (
            <ConversationNote data-testid="conversation-not-opened">
                <p>{conversation.openFailure.message}</p>
                {conversation.openFailure.canRetry && (
                    <PillButton
                        variant="secondary"
                        label={t('conversation.openFailure.retry')}
                        disabled={isReopening}
                        onClick={reopen}
                    />
                )}
            </ConversationNote>
        )
    }

    const codeAgentNote = codeAgentNeeded && (
        <ConversationNote data-testid="conversation-code-agent-needed"><CodeAgentNeeded /></ConversationNote>
    )
    const noteOnly = codeAgentNeeded && !conversation.conversationId

    return (
        <>
            {noteOnly ? codeAgentNote : (
                <ConversationWidgetProvider value={value}>
                    <OlderTurns revealMessageId={revealMessageId} />
                    <ConversationWidget />
                    <NewChatProjectHint />
                    {codeAgentNote}
                </ConversationWidgetProvider>
            )}
            <InstructionPickerModal
                isOpen={isPickerOpen}
                onClose={() => setPickerOpen(false)}
                onSelect={(instruction) => {
                    setSelectedInstructionId(instruction.id)
                    setSystemPrompt(instruction.instruction)
                    setPickerOpen(false)
                }}
            />
        </>
    )
}
