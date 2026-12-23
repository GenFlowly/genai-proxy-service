import React from 'react'
import { useTranslation } from 'react-i18next'
import { PillButton } from '@genflowly/component-library'
import { useAuth } from '../../../context/AuthContext'
import styles from './ChatNeedsAccount.module.scss'

/** Chat as this Mac or a cached account: what Chat needs, and the host's sign-in to get it. */
export default function ChatNeedsAccount(): React.ReactElement {
    const { t } = useTranslation()
    const { loginWithRedirect } = useAuth()
    return (
        <div className={styles.panel} data-testid="chat-needs-account">
            <p className={styles.title}>{t('conversation.accountPanel.title')}</p>
            <p className={styles.body}>{t('conversation.accountPanel.body')}</p>
            <PillButton
                label={t('conversation.accountPanel.signIn')}
                onClick={() => { void loginWithRedirect() }}
                data-testid="chat-needs-account-sign-in"
            />
        </div>
    )
}
