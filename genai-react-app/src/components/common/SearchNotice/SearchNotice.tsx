import React from 'react'
import { Link } from 'react-router'
import { useTranslation } from 'react-i18next'
import { searchSetupPath } from '../../../services/searchError'
import { serverMessageText } from '../../../utils/serverMessage'
import styles from './SearchNotice.module.scss'

interface SearchNoticeProps {
    /** The code a search's answer carries about how it ran. */
    notice?: string | null
    /** Called on leaving for Settings, so what holds the results can close. */
    onLeave?: () => void
}

/** What there is to say about how a search ran, next to its results. Nothing for a code this app doesn't know. */
export default function SearchNotice({ notice, onLeave }: SearchNoticeProps): React.ReactElement | null {
    const { t } = useTranslation()
    const text = notice ? serverMessageText({ code: notice }) : ''
    if (!text) return null
    return (
        <p className={styles.notice} role="status" data-testid="search-notice">
            {text}
            {notice === 'SEARCH_KEYWORD_ONLY' && (
                <Link to={searchSetupPath('EMBEDDING_KEY_MISSING')} onClick={onLeave} className={styles.link}>
                    {t('common.search.openSettings')}
                </Link>
            )}
        </p>
    )
}
