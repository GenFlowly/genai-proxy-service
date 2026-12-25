import React from 'react'
import { useTranslation } from 'react-i18next'
import { Icon } from '@genflowly/component-library'
import { ICONS } from '../../../constants/icons'
import { config } from '../../../config/env'
import { PROVIDERS } from './Hero'
import styles from '../LandingPage.module.scss'

// Icons come from the app's own set: code brackets for the source, the models icon for
// provider keys, the laptop icon for the Mac, the brain for training, and the valid check
// for the two guarantees. Six cards, three to a row.
const CARDS: { id: string; icon: string; chips?: string[] }[] = [
    { id: 'openSource', icon: ICONS.CODE, chips: ['AGPL', 'GitHub', 'Self-hosted'] },
    { id: 'keys', icon: ICONS.MODELS, chips: PROVIDERS },
    { id: 'onYourMac', icon: ICONS.LAPTOP },
    { id: 'noAds', icon: ICONS.VALID },
    { id: 'noDataSales', icon: ICONS.VALID },
    { id: 'noTraining', icon: ICONS.BRAIN },
]

export function Privacy(): React.ReactElement {
    const { t } = useTranslation()
    const githubUrl = config.landing.githubUrl

    return (
        <section id="privacy" className={styles.section} aria-labelledby="privacy-title">
            <div className={styles.wrap}>
                <div className={styles.sectionHead}>
                    <p className={styles.eyebrow}>{t('landing.privacy.eyebrow')}</p>
                    <h2 id="privacy-title" className={styles.title}>{t('landing.privacy.title')}</h2>
                </div>
                <div className={styles.privacyGrid}>
                    {CARDS.map(card => {
                        const className = styles.privacyCard
                        const body = (
                            <>
                                <div className={styles.privacyHead}>
                                    <span className={styles.privacyIcon}><Icon src={card.icon} size={16} aria-hidden={true} /></span>
                                    <h3>{t(`landing.privacy.cards.${card.id}.title`)}</h3>
                                </div>
                                <p>{t(`landing.privacy.cards.${card.id}.text`)}</p>
                                {card.chips && (
                                    <div className={styles.privacyChips}>
                                        {card.chips.map(chip => <span key={chip}>{chip}</span>)}
                                    </div>
                                )}
                            </>
                        )
                        return card.id === 'openSource' && githubUrl ? (
                            <a key={card.id} className={className} href={githubUrl} rel="noopener noreferrer" target="_blank" data-testid="landing-privacy-github">
                                {body}
                            </a>
                        ) : (
                            <div key={card.id} className={className} data-testid={`landing-privacy-${card.id}`}>{body}</div>
                        )
                    })}
                </div>
            </div>
        </section>
    )
}
