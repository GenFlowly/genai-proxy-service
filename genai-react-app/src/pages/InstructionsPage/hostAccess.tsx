import React from 'react'
import { useTranslation } from 'react-i18next'
import { PillButton } from '@genflowly/component-library'
import { useAuth } from '../../context/AuthContext'
import { lacksAccount } from '../../utils/macBridge'
import { ServerMessageError, serverMessageText } from '../../utils/serverMessage'
import styles from './InstructionsPage.module.scss'

/** What the Mac app's facade calls the account-only side of Instructions in its refusals. */
const FEATURE = 'instructions'
const HOST_REFUSALS = ['LOGIN_REQUIRED', 'OFFLINE']

/**
 * Under a host identity with no account to reach (This Mac, or an account
 * while offline): what the account-only controls say instead (sharing,
 * Shared with me, the Library). Null on the website and signed in.
 */
export function useAccountHint(): { hint: string | null; local: boolean } {
    const { hostIdentity } = useAuth()
    if (!lacksAccount(hostIdentity)) return { hint: null, local: false }
    const local = hostIdentity?.mode === 'local'
    return { hint: serverMessageText({ code: local ? 'LOGIN_REQUIRED' : 'OFFLINE', params: { feature: FEATURE } }), local }
}

/** A refusal the host answered for the account (sign in, or offline): its text, already in the app's words. */
export function hostRefusalText(error: unknown): string | null {
    return error instanceof ServerMessageError && HOST_REFUSALS.includes(error.code ?? '') ? error.message : null
}

/** The hint where an account-only list or control would be, with the host's Sign in as This Mac. */
export function AccountHint({ hint, local, testId = 'instructions-account-hint' }: { hint: string; local: boolean; testId?: string }): React.ReactElement {
    const { t } = useTranslation()
    const { loginWithRedirect } = useAuth()
    return (
        <div className={styles.notice} role="status" data-testid={testId}>
            <span className={styles.noticeText}>{hint}</span>
            {local && (
                <PillButton
                    size="sm"
                    label={t('conversation.accountPanel.signIn')}
                    onClick={() => { void loginWithRedirect() }}
                    data-testid={`${testId}-sign-in`}
                />
            )}
        </div>
    )
}
