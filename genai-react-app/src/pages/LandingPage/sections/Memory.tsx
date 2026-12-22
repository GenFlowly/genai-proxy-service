import React from 'react'
import { useTranslation } from 'react-i18next'
import { PillButton } from '@genflowly/component-library'
import { Section } from './Section'
import page from '../LandingPage.module.scss'
import styles from './Panels.module.scss'

const AUDIT = ['schemas', 'release', 'orm']

export function Memory(): React.ReactElement {
    const { t } = useTranslation()
    return (
        <Section id="memory" eyebrow={t('landing.memory.eyebrow')} title={t('landing.memory.title')} sub={t('landing.memory.sub')}>
            <div>
                <p className={page.srOnly}>{t('landing.memory.description')}</p>
                <div className={page.panel} aria-hidden="true" data-testid="landing-memory-panel">
                    <div className={page.panelHead}>
                        <span>{t('landing.memory.panelTitle')}</span>
                        <span className={page.panelMeta}>{t('landing.memory.panelMeta')}</span>
                    </div>
                    {(['postgres', 'timezone'] as const).map(card => (
                        <div key={card} className={styles.memory}>
                            <p className={styles.memoryText}>{t(`landing.memory.cards.${card}.text`)}</p>
                            <div className={styles.memoryMeta}>
                                <span>{t(`landing.memory.cards.${card}.source`)}</span>
                                <span>{t(`landing.memory.cards.${card}.usage`)}</span>
                            </div>
                            <div className={styles.memoryActions}>
                                <PillButton size="sm" variant="secondary" label={t('landing.memory.edit')} tabIndex={-1} />
                                <PillButton size="sm" variant="secondary" label={t('landing.memory.delete')} tabIndex={-1} />
                            </div>
                            {card === 'postgres' && (
                                <div className={styles.audit}>
                                    {AUDIT.map(row => (
                                        <div key={row} className={styles.auditRow}>
                                            <span>{t(`landing.memory.audit.${row}.name`)}</span>
                                            <span>{t(`landing.memory.audit.${row}.when`)}</span>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>
                    ))}
                </div>
            </div>
        </Section>
    )
}
