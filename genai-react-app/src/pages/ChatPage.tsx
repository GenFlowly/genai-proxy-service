import React, { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { useParams, useLocation } from 'react-router'
import Navbar from '../components/navbar/Navbar'
import ConversationHeader from '../components/widgets/ConversationHeader/ConversationHeader'
import CenterSection from '../components/sections/CenterSection/CenterSection'
import ChatSidebar from '../components/sections/ChatSidebar/ChatSidebar'
import AiSettingsDock from '../components/sections/AiSettingsDock/AiSettingsDock'
import { useConversation } from '../context/ConversationContext'
import styles from './ChatPage.module.scss'

import { getPageConfig } from '../config/PageWidgetConfig'
import { useDocumentTitle } from '../hooks/useDocumentTitle'
import { useResponsiveBreakpoints } from '../hooks/useResponsiveBreakpoints'
import { spacePath, useSpace } from '../hooks/useSpace'
import { forgetConversationPath, rememberConversationPath } from '../hooks/lastConversationPath'
import { useBuildHandoff } from '../hooks/useBuildHandoff'
import { useNoIndex } from '../hooks/useNoIndex'

function ChatPageContent() {
    const { t } = useTranslation()
    const { conversationId, conversationTitle } = useConversation()
    useDocumentTitle([conversationId
        ? conversationTitle ?? t('conversation.conversationHeader.untitledConversation')
        : t('conversation.conversationHeader.newChat')])
    const config = getPageConfig('CHAT_PAGE')
    const { isNarrow } = useResponsiveBreakpoints()

    // 📱 Full-screen conversation under the overlay header; Chats and
    // Projects live in the L2 Menu, AI settings in a modal
    if (isNarrow) {
        return (
            <div className={styles.layout}>
                <CenterSection widgetIds={config.centerSection} />
                <AiSettingsDock />
            </div>
        )
    }

    return (
        <div className={styles.layout}>
            <ChatSidebar />
            <main className={styles.main}>
                <ConversationHeader />
                <CenterSection widgetIds={config.centerSection} />
            </main>
            <AiSettingsDock />
        </div>
    )
}

/**
 * The Chat page, and in the Mac app the Build page: one page whose sidebar,
 * search and agent picker all follow the space its path names.
 */
export default function ChatPage() {
    const { conversationId: routeId } = useParams<{ conversationId: string }>()
    const space = useSpace()
    const { loadConversation, conversationId: contextId, conversationSpace, resetConversation } = useConversation()
    const location = useLocation()
    const { isNarrow } = useResponsiveBreakpoints()
    // The bare /chat or /build page (not a navigation in between): a new chat
    const base = spacePath(space)
    const isBasePage = location.pathname === base || location.pathname === `${base}/`
    // The Mac app's Continue in Build: a handoff token in the address fills the composer
    useBuildHandoff()
    useNoIndex()

    // 📱 The app never scrolls the window (each page scrolls internally),
    // but iOS Safari force-scrolls the window when the keyboard opens, and
    // bfcache / history scroll restoration can hand this page that residual
    // offset on load. With .page fixed at 100svh, a nonzero window scroll
    // pushes the bottom strip — the docked prompt editor — off-screen. Pin
    // the window to 0 on load and on every pageshow, and keep the browser
    // from restoring a stale offset while this page owns the history entry.
    useEffect(() => {
        const pinWindowScroll = () => {
            if (window.scrollY !== 0) window.scrollTo(0, 0)
        }
        pinWindowScroll()
        const previousRestoration = window.history.scrollRestoration
        try {
            window.history.scrollRestoration = 'manual'
        } catch { /* older browsers: restoration stays 'auto' */ }
        window.addEventListener('pageshow', pinWindowScroll)
        return () => {
            window.removeEventListener('pageshow', pinWindowScroll)
            try {
                window.history.scrollRestoration = previousRestoration
            } catch { /* ignore */ }
        }
    }, [])

    // Two effects, not one: resetConversation changes as the account becomes known, and must not
    // make a chat still on its way load a second time
    useEffect(() => {
        // If URL has ID but context doesn't match, load it
        if (!routeId || routeId === contextId) return
        // Prevent race condition: verify routeId matches current URL
        if (!location.pathname.includes(routeId)) return
        loadConversation(routeId)
    }, [routeId, contextId, loadConversation, location.pathname])
    useEffect(() => {
        // If URL has NO ID (New Chat) but context has an ID, reset it
        if (!routeId && contextId && isBasePage) resetConversation()
    }, [routeId, contextId, resetConversation, isBasePage])

    // The space's Chat or Build link comes back to the conversation shown here once it has
    // loaded as one of the space's own; the bare page is a new chat, with nothing to come back to.
    useEffect(() => {
        if (!routeId) {
            if (isBasePage) forgetConversationPath(space)
        } else if (routeId === contextId && conversationSpace === space) {
            rememberConversationPath(space, routeId)
        }
    }, [routeId, contextId, conversationSpace, space, isBasePage])

    // Keyed by space: Chat and Build each mount their own lists and search
    return (
        <div className={styles.page} key={space}>
            {/* Below isNarrow: no navbar — ConversationHeader renders a transparent
                overlay (MobileHeader) over the full-screen content instead */}
            {!isNarrow && <Navbar />}
            {isNarrow && <ConversationHeader />}
            <ChatPageContent />
        </div>
    )
}
