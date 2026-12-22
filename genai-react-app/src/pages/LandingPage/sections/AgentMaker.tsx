import React from 'react'
import { useTranslation } from 'react-i18next'
import { config } from '../../../config/env'
import { Section } from './Section'
import { AgentSteps } from './AgentSteps'
import page from '../LandingPage.module.scss'
import styles from './Panels.module.scss'

const FIELDS = ['model', 'temperature', 'thinking', 'memories', 'output', 'retries']

export function AgentMaker(): React.ReactElement {
    const { t } = useTranslation()
    const percent = config.landing.agentImprovementPercent
    return (
        <Section
            id="agents"
            eyebrow={t('landing.agents.eyebrow')}
            title={t('landing.agents.title')}
            sub={percent ? t('landing.agents.sub', { percent }) : undefined}
            reverse
        >
            <div>
                <p className={page.srOnly}>{t('landing.agents.description')}</p>
                <div className={page.panel} aria-hidden="true" data-testid="landing-agents-panel">
                    <div className={page.panelHead}>
                        <span>{t('landing.agents.panelTitle')}</span>
                        <span className={page.panelMeta}>{t('landing.agents.panelMeta')}</span>
                    </div>
                    <div className={styles.editor}>
                        <AgentSteps stateOf={id => t(`landing.agents.steps.${id}.state`)} />
                        <div className={styles.tune}>
                            <p className={styles.tuneTitle}>{t('landing.agents.tuneTitle')}</p>
                            <dl>
                                {FIELDS.map(field => (
                                    <div key={field} className={styles.field}>
                                        <dt>{t(`landing.agents.fields.${field}.label`)}</dt>
                                        <dd>{t(`landing.agents.fields.${field}.value`)}</dd>
                                    </div>
                                ))}
                            </dl>
                        </div>
                    </div>
                </div>
            </div>
        </Section>
    )
}
