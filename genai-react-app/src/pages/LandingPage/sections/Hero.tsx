import React from 'react'
import { useTranslation } from 'react-i18next'
import { PillButton } from '@genflowly/component-library'
import { useAuth } from '../../../context/AuthContext'
import { DownloadLink } from './DownloadLink'
import styles from '../LandingPage.module.scss'

/** Provider names are brands, the same in every language. */
export const PROVIDERS = ['OpenAI', 'Anthropic', 'Google', 'xAI']

export function Hero(): React.ReactElement {
    const { t } = useTranslation()
    const { loginWithRedirect, isOnboarding } = useAuth()

    return (
        <section className={styles.hero} aria-labelledby="landing-headline">
            <div className={`${styles.wrap} ${styles.heroInner}`}>
                <h1 id="landing-headline" className={styles.headline}>
                    <span>{t('layout.l1Menu.headlineOne')}</span>
                    <span>{t('layout.l1Menu.headlineTwo')}</span>
                    <span className={styles.headlineAccent}>{t('layout.l1Menu.headlineThree')}</span>
                </h1>
                <div className={styles.actions}>
                    {!isOnboarding && (
                        <PillButton
                            size="lg"
                            label={t('landing.hero.cta')}
                            onClick={() => loginWithRedirect()}
                            data-testid="landing-login"
                        />
                    )}
                    <DownloadLink label={t('landing.hero.download')} variant="secondary" data-testid="landing-download-hero" />
                </div>
                <ul className={styles.providers} aria-label={t('landing.hero.providersLabel')}>
                    {PROVIDERS.map(name => <li key={name}>{name}</li>)}
                </ul>
            </div>
        </section>
    )
}
