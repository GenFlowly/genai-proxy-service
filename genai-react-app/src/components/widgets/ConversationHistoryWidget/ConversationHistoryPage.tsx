import React from 'react'
import { useTranslation } from 'react-i18next'
import Navbar from '../../navbar/Navbar'
import { useDocumentTitle } from '../../../hooks/useDocumentTitle'
import ConversationHistoryComponent from './ConversationHistoryComponent'
import styles from './ConversationHistoryPage.module.scss'

/**
 * Full-page wrapper around ConversationHistoryComponent.
 * Used on mobile, where the history is opened as its own page from the
 * mobile menu instead of being overlaid on the conversation view.
 */
export default function ConversationHistoryPage() {
    const { t } = useTranslation()
    useDocumentTitle([t('conversation.conversationHistory.history')])
    return (
        <div className={styles.page}>
            <Navbar />
            <div className={styles.pageContainer}>
                <ConversationHistoryComponent />
            </div>
        </div>
    )
}
