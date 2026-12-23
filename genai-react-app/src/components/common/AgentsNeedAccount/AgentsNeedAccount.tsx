import React from 'react'
import { useTranslation } from 'react-i18next'
import { PillButton } from '@genflowly/component-library'
import { useAuth } from '../../../context/AuthContext'
import styles from '../ChatNeedsAccount/ChatNeedsAccount.module.scss'

/** The Agents page as this Mac or a cached account, on a category other than Code: what those agents need, and the host's sign-in. */
export default function AgentsNeedAccount(): React.ReactElement {
    const { t } = useTranslation()
    const { loginWithRedirect } = useAuth()
    return (
        <div className={styles.panel} data-testid="agents-needs-account">
            <p className={styles.title}>{t('agentsPage.agentsPage.accountPanelTitle')}</p>
            <p className={styles.body}>{t('agentsPage.agentsPage.accountPanelBody')}</p>
            <PillButton
                label={t('agentsPage.agentsPage.accountPanelSignIn')}
                onClick={() => { void loginWithRedirect() }}
                data-testid="agents-needs-account-sign-in"
            />
        </div>
    )
}
