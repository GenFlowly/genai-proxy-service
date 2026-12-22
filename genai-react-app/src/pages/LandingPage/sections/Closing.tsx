import React from 'react'
import { useTranslation } from 'react-i18next'
import { PillButton } from '@genflowly/component-library'
import { useAuth } from '../../../context/AuthContext'
import { DownloadLink } from './DownloadLink'
import styles from '../LandingPage.module.scss'

export function Closing(): React.ReactElement {
    const { t } = useTranslation()
    const { loginWithRedirect, isOnboarding } = useAuth()
    return (
        <section className={`${styles.wrap} ${styles.closing}`} aria-label={t('landing.hero.cta')}>
            <div className={styles.actions}>
                {!isOnboarding && (
                    <PillButton
                        size="lg"
                        label={t('landing.hero.cta')}
                        onClick={() => loginWithRedirect()}
                        data-testid="landing-login-closing"
                    />
                )}
                <DownloadLink label={t('landing.hero.download')} variant="secondary" data-testid="landing-download-closing" />
            </div>
        </section>
    )
}
