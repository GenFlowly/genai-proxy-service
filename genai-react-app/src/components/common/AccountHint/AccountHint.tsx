import React from 'react'
import { useTranslation } from 'react-i18next'
import { PillButton } from '@genflowly/component-library'
import { useAuth } from '../../../context/AuthContext'
import { lacksAccount } from '../../../utils/macBridge'
import { ServerMessageError, serverMessageText } from '../../../utils/serverMessage'
import styles from './AccountHint.module.scss'

/**
 * What keeps an account state on this Mac (I-9 rule 39): what involves another person or the
 * account itself. Sharing, Shared with me and the Library (`instructions`, `sharing`), developer
 * API keys, deleting the account. Everything else runs on this Mac.
 */
export type AccountFeature = 'instructions' | 'sharing' | 'developer-keys' | 'delete-account'

const HOST_REFUSALS = ['LOGIN_REQUIRED', 'OFFLINE']

/**
 * Under a host identity with no account to reach (This Mac, or an account while offline): what an
 * account-only control says in its place. Null on the website and signed in.
 */
export function useAccountHint(feature: AccountFeature = 'instructions'): { hint: string | null; local: boolean } {
    const { hostIdentity } = useAuth()
    if (!lacksAccount(hostIdentity)) return { hint: null, local: false }
    const local = hostIdentity?.mode === 'local'
    return { hint: serverMessageText({ code: local ? 'LOGIN_REQUIRED' : 'OFFLINE', params: { feature } }), local }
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
