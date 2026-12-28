import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'
import ShareModal, { VisibilityMode } from '../../common/ShareModal/ShareModal'
import { ConversationSubBar, Icon, IconButton, OutlineSheet } from '@genflowly/component-library'
import { useAuth } from '../../../context/AuthContext'
import { useConversation } from '../../../context/ConversationContext'
import { useLayout } from '../../../context/LayoutContext'
import { useResponsiveBreakpoints } from '../../../hooks/useResponsiveBreakpoints'
import MobileHeader, { MobileHeaderMenuItem } from '../MobileHeader/MobileHeader'
import { NAV_ITEMS } from '../NavbarMenuWidget/NavbarMenu'
import ChatMenuContent from './ChatMenuContent'
import styles from './ConversationHeader.module.scss'
import { useToast } from '../../../context/ToastContext'
import {
    shareConversation,
    unshareConversation,
    getConversationSharedUsers,
} from '../../../services/conversationService'
import { SearchUserResponse } from '../../../models/user.models'
import { ICONS } from '../../../constants/icons'
import { MoreMenu } from '../../DetailPage/DetailParts'
import { useSharedItemModeration } from '../../../hooks/useSharedItemModeration'
import { useConversationOutline } from '../../../hooks/useConversationOutline'
import { usePendingProjectName } from '../../../hooks/usePendingProjectName'
import { useSpace } from '../../../hooks/useSpace'
import { ModerationError } from '../../../services/moderationService'

export default function ConversationHeader(): React.ReactElement | null {
    const { t } = useTranslation()
    const { conversationId, conversationTitle, conversationRole, openFailure, resetConversation } = useConversation()
    const { entitlements, getAccessTokenSilently } = useAuth()
    const { toggleRightSidebar, setLeftSidebarExpanded } = useLayout()
    const { isNarrow } = useResponsiveBreakpoints()
    const [isOutlineOpen, setOutlineOpen] = useState(false)
    const outline = useConversationOutline()
    const pendingProjectName = usePendingProjectName()
    const space = useSpace()
    const { showToast } = useToast()
    const [isShareModalOpen, setShareModalOpen] = useState(false)

    const isNewChat = !conversationId
    const canShare = conversationRole === 'OWNER' || conversationRole === 'EDIT'
    // Only offer sharing once a conversation is loaded — a new chat has
    // nothing to share yet
    const showShare = entitlements.canShare && !isNewChat && canShare
    const untitled = t(openFailure ? 'conversation.openFailure.title' : 'conversation.conversationHeader.untitledConversation')
    const displayTitle = isNewChat ? t('conversation.conversationHeader.newChat') : (conversationTitle ?? untitled)
    const moderation = useSharedItemModeration({
        entityType: 'CONVERSATION',
        entityId: conversationId,
        enabled: !isNewChat && !openFailure && conversationRole !== 'OWNER',
        onGone: resetConversation,
    })
    const sharedByLabel = moderation.owner
        ? t('moderation.sharedByRole', {
            name: moderation.ownerLabel,
            role: t(conversationRole === 'VIEW' ? 'moderation.roleView' : 'moderation.roleEdit'),
        })
        : null

    const handleShareSave = async (
        mode: VisibilityMode,
        users: SearchUserResponse[],
        removedUsers: SearchUserResponse[]
    ) => {
        if (isNewChat) return
        try {
            const token = await getAccessTokenSilently()
            for (const user of users) {
                await shareConversation(token, conversationId, user.customerId, (user.role as 'VIEW' | 'EDIT') || 'VIEW')
            }
            for (const user of removedUsers) {
                await unshareConversation(token, conversationId, user.customerId)
            }
            showToast(t('conversation.conversationHeader.shareSettingsUpdated'))
            if (mode !== 'PRIVATE') {
                // The link is what the user shares next — put it on the
                // clipboard. Best-effort: a denied clipboard permission must
                // not turn a successful share into the failure toast.
                try {
                    await navigator.clipboard.writeText(`${window.location.origin}/chat/${conversationId}`)
                    showToast(t('conversation.conversationHeader.urlCopiedToClipboard'))
                } catch (copyErr) {
                    console.error('Failed to copy conversation URL', copyErr)
                }
            }
        } catch (err) {
            console.error('Failed to update conversation share', err)
            showToast(err instanceof ModerationError
                ? t(err.code === 'CONTENT_BLOCKED' ? 'moderation.shareRefusedByFilter' : 'moderation.shareRefusedByBlock')
                : t('conversation.conversationHeader.shareSettingsUpdateFailed'))
        }
    }

    const modals = (
        <>
            <ShareModal
                isOpen={isShareModalOpen}
                onClose={() => setShareModalOpen(false)}
                onSave={handleShareSave}
                entityId={conversationId}
                fetchSharedUsers={async (id) => {
                    const token = await getAccessTokenSilently()
                    return getConversationSharedUsers(token, id)
                }}
            />
            {moderation.dialogs}
        </>
    )

    // Below isNarrow: no navbar/header band — a transparent overlay on the
    // full-screen content carries the title, the turn in view and the page
    // actions; the instruction is picked on the editor's chip
    if (isNarrow) {
        const turnIndex = outline.items.findIndex(item => item.id === outline.currentId)
        const turn = turnIndex >= 0 ? outline.items[turnIndex] : undefined
        const menuItems: MobileHeaderMenuItem[] = [
            {
                label: t('conversation.conversationHeader.newChat'),
                onClick: resetConversation,
                'data-testid': 'new-chat-button',
            },
            ...(showShare ? [{
                label: t('conversation.conversationHeader.share'),
                onClick: () => setShareModalOpen(true),
                'data-testid': 'conversation-share-button',
            }] : []),
            {
                label: t('layout.mobileFullPageModal.aiSettings'),
                onClick: toggleRightSidebar,
                'data-testid': 'mobile-ai-config-button',
            },
            ...moderation.actions.map(action => ({
                label: action.label,
                onClick: action.onSelect,
                'data-testid': action.testId,
            })),
        ]

        return (
            <MobileHeader
                title={displayTitle}
                subtitle={turn ? (
                    // The desktop sub-bar's crumb and counter: the turn in view
                    <span className={styles.turn} data-testid="mobile-header-turn">
                        <span className={styles.turnBadge}>Q{turn.number}</span>
                        <span className={styles.turnPrompt}>{turn.prompt}</span>
                        <span className={styles.turnCounter}>{turnIndex + 1} / {outline.items.length}</span>
                    </span>
                ) : pendingProjectName ? (
                    <span className={styles.projectContext} data-testid="mobile-header-project">
                        <Icon src={ICONS.FOLDER} size={12} aria-hidden={true} className={styles.projectIcon} />
                        <span className={styles.projectName}>
                            {t('conversation.conversationHeader.inProject', { name: pendingProjectName })}
                        </span>
                    </span>
                ) : undefined}
                onPillClick={turn ? () => {
                    outline.openOutline()
                    setOutlineOpen(true)
                } : undefined}
                pillActionLabel={t('conversation.outline.openFor', { title: displayTitle })}
                pillExpanded={isOutlineOpen}
                menuItems={menuItems}
                // The menu heading names the page you're on — the same label
                // as this page's navbar item, not the menu's content
                menuTitle={NAV_ITEMS.find(item => item.id === space)?.label}
                menuAction={{
                    label: t('conversation.conversationHeader.newChat'),
                    onClick: () => {
                        resetConversation()
                        setLeftSidebarExpanded(false)
                    },
                    'data-testid': 'menu-new-chat-button',
                }}
                menuContent={<ChatMenuContent onClose={() => setLeftSidebarExpanded(false)} />}
            >
                {sharedByLabel && <div className={styles.sharedByFloating} data-testid="shared-by">{sharedByLabel}</div>}
                {modals}
                <OutlineSheet
                    isOpen={isOutlineOpen}
                    items={outline.items}
                    currentId={outline.currentId}
                    onSelect={outline.scrollToTurn}
                    onClose={() => setOutlineOpen(false)}
                    data-testid="outline-sheet"
                />
            </MobileHeader>
        )
    }

    // 🖥️ The bar above the conversation; the instruction picker lives on the
    // editor's chip, and New Chat in the sidebar
    return (
        <>
            {/* The bar opens its Outline itself and doesn't say so: the press on its crumb is seen here */}
            <div className={styles.subBar} onClickCapture={event => {
                if ((event.target as Element).closest('[data-testid="sub-bar-crumb"]')) outline.openOutline()
            }}>
                <ConversationSubBar
                    title={displayTitle}
                    items={outline.items}
                    currentId={outline.currentId}
                    onSelectItem={outline.scrollToTurn}
                    actions={(showShare || sharedByLabel || moderation.actions.length > 0) ? (
                        <>
                            {showShare && (
                                <IconButton
                                    icon={ICONS.SHARE}
                                    label={t('conversation.conversationHeader.share')}
                                    onClick={() => setShareModalOpen(true)}
                                    data-testid="conversation-share-button"
                                />
                            )}
                            {sharedByLabel && <span className={styles.sharedBy} data-testid="shared-by">{sharedByLabel}</span>}
                            {moderation.actions.length > 0 && (
                                <MoreMenu label={t('moderation.more')} items={moderation.actions} />
                            )}
                        </>
                    ) : undefined}
                    data-testid="conversation-sub-bar"
                />
            </div>
            {modals}
        </>
    )
}
