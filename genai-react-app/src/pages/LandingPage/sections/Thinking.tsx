import React from 'react'
import { useTranslation } from 'react-i18next'
import { Section } from './Section'
import page from '../LandingPage.module.scss'
import styles from './Panels.module.scss'

const ROWS = [
    { id: 'search', tone: styles.teal },
    { id: 'sources', tone: styles.indigo },
    { id: 'analysis', tone: styles.violet },
    { id: 'memory', tone: styles.amber },
    { id: 'response', tone: styles.primary },
]

export function Thinking(): React.ReactElement {
    const { t } = useTranslation()
    return (
        <Section id="thinking" eyebrow={t('landing.thinking.eyebrow')} title={t('landing.thinking.title')} sub={t('landing.thinking.sub')}>
            <div>
                <p className={page.srOnly}>{t('landing.thinking.description')}</p>
                <div className={page.panel} aria-hidden="true" data-testid="landing-thinking-panel">
                    <div className={page.panelHead}>
                        <span>{t('landing.thinking.panelTitle')}</span>
                        <span className={page.panelMeta}>{t('landing.thinking.panelMeta')}</span>
                    </div>
                    {ROWS.map(row => (
                        <div key={row.id} className={styles.thinkingRow}>
                            <span className={`${styles.dot} ${row.tone}`} />
                            <div className={styles.body}>
                                <div className={`${styles.rowLabel} ${row.tone}`}>{t(`landing.thinking.rows.${row.id}.label`)}</div>
                                <p>{t(`landing.thinking.rows.${row.id}.text`)}</p>
                            </div>
                        </div>
                    ))}
                </div>
            </div>
        </Section>
    )
}
