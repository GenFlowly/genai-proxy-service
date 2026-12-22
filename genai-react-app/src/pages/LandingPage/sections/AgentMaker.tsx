import React from 'react'
import { useTranslation } from 'react-i18next'
import { Icon } from '@genflowly/component-library'
import { ICONS } from '../../../constants/icons'
import { config } from '../../../config/env'
import { Section } from './Section'
import page from '../LandingPage.module.scss'
import styles from './Panels.module.scss'

const CARDS = [
    { id: 'llm', tone: styles.cardLlm, open: true },
    { id: 'approval', tone: styles.cardHuman, open: false },
    { id: 'coding', tone: styles.cardCoding, open: false },
    { id: 'tools', tone: styles.cardTools, open: false },
]
const TABS = ['instruction', 'prompt', 'tools', 'response']
const FIELDS = ['preference', 'model', 'effort', 'creativity']

function Chevron({ open }: { open?: boolean }): React.ReactElement {
    return (
        <span className={`${styles.chevron} ${open ? styles.chevronOpen : ''}`}>
            <Icon src={ICONS.ALT_ARROW_RIGHT} size={14} aria-hidden={true} />
        </span>
    )
}

export function AgentMaker(): React.ReactElement {
    const { t } = useTranslation()
    const percent = config.landing.agentImprovementPercent
    const sub = percent
        ? `${t('landing.agents.sub')} ${t('landing.agents.subPercent', { percent })}`
        : t('landing.agents.sub')

    return (
        <Section id="agents" eyebrow={t('landing.agents.eyebrow')} title={t('landing.agents.title')} sub={sub} reverse>
            <div>
                <p className={page.srOnly}>{t('landing.agents.description')}</p>
                <div className={page.panel} aria-hidden="true" data-testid="landing-agents-panel">
                    <div className={page.panelHead}>
                        <span>{t('landing.agents.panelTitle')}</span>
                        <span className={page.panelMeta}>{t('landing.agents.panelMeta')}</span>
                    </div>
                    <div className={styles.editorList}>
                        {CARDS.map(card => (
                            <div key={card.id} className={`${styles.card} ${card.tone}`}>
                                <div className={styles.cardHead}>
                                    <span className={styles.cardDot} />
                                    <span className={styles.cardText}>
                                        <span className={styles.cardTitle}>{t(`landing.agents.cards.${card.id}.title`)}</span>
                                        <span className={styles.cardSummary}>{t(`landing.agents.cards.${card.id}.summary`)}</span>
                                    </span>
                                    <Chevron open={card.open} />
                                </div>
                                {card.open && (
                                    <div className={styles.cardBody}>
                                        <div className={styles.tabs}>
                                            {TABS.map(tab => {
                                                const countKey = `landing.agents.tabs.${tab}.count`
                                                const count = t(countKey)
                                                return (
                                                    <span key={tab} className={`${styles.tab} ${tab === 'instruction' ? styles.tabOn : ''}`}>
                                                        {t(`landing.agents.tabs.${tab}.label`)}
                                                        {count !== countKey && <i>{count}</i>}
                                                    </span>
                                                )
                                            })}
                                        </div>
                                        <span className={styles.fieldLabel}>{t('landing.agents.instructionLabel')}</span>
                                        <div className={styles.input}>{t('landing.agents.instruction')}</div>
                                        <span className={styles.fieldLabel}>{t('landing.agents.modelLabel')}</span>
                                        <div className={styles.fields}>
                                            {FIELDS.map(field => (
                                                <div key={field} className={styles.fieldBox}>
                                                    <span className={styles.fieldStrip}>{t(`landing.agents.fields.${field}.label`)}</span>
                                                    <span className={styles.fieldValue}>
                                                        {t(`landing.agents.fields.${field}.value`)}
                                                        <Chevron open />
                                                    </span>
                                                </div>
                                            ))}
                                        </div>
                                    </div>
                                )}
                            </div>
                        ))}
                    </div>
                </div>
            </div>
        </Section>
    )
}
