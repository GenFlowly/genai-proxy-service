import React from 'react'
import { useTranslation } from 'react-i18next'
import { config } from '../../../config/env'
import styles from '../LandingPage.module.scss'

const CARDS = ['openSource', 'noAds', 'noDataSales', 'noTraining', 'byok']

export function Privacy(): React.ReactElement {
    const { t } = useTranslation()
    const githubUrl = config.landing.githubUrl

    return (
        <section id="privacy" className={styles.section} aria-labelledby="privacy-title">
            <div className={styles.wrap}>
                <p className={styles.eyebrow}>{t('landing.privacy.eyebrow')}</p>
                <h2 id="privacy-title" className={styles.title} style={{ maxWidth: '42rem', marginBottom: '2.5rem' }}>
                    {t('landing.privacy.title')}
                </h2>
                <div className={styles.privacyCards}>
                    {CARDS.map(card => {
                        const textKey = `landing.privacy.cards.${card}.text`
                        const text = t(textKey)
                        const body = (
                            <>
                                <h3>{t(`landing.privacy.cards.${card}.title`)}</h3>
                                {text !== textKey && <p>{text}</p>}
                            </>
                        )
                        return card === 'openSource' && githubUrl ? (
                            <a key={card} className={styles.privacyCard} href={githubUrl} rel="noopener noreferrer" target="_blank" data-testid="landing-privacy-github">
                                {body}
                            </a>
                        ) : (
                            <div key={card} className={styles.privacyCard} data-testid={`landing-privacy-${card}`}>{body}</div>
                        )
                    })}
                </div>
            </div>
        </section>
    )
}
