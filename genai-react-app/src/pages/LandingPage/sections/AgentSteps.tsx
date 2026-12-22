import React from 'react'
import { useTranslation } from 'react-i18next'
import styles from './Panels.module.scss'

export const AGENT_STEPS = [
    { id: 'llm', tone: styles.violet },
    { id: 'approval', tone: styles.amber },
    { id: 'coding', tone: styles.fuchsia },
    { id: 'tools', tone: styles.teal },
] as const

interface AgentStepsProps {
    /** The right-hand text of each step: its setting in the editor, its state in a run. */
    stateOf: (id: typeof AGENT_STEPS[number]['id']) => string
    /** The coding step's name in a run names the CLI too. */
    codingName?: string
}

/** The four steps of the demo agent, as the editor and the Mac app draw them. */
export function AgentSteps({ stateOf, codingName }: AgentStepsProps): React.ReactElement {
    const { t } = useTranslation()
    return (
        <div className={styles.steps}>
            {AGENT_STEPS.map(step => (
                <div key={step.id} className={`${styles.step} ${step.id === 'coding' ? styles.coding : ''}`}>
                    <span className={styles.stepMain}>
                        <span className={`${styles.kind} ${step.tone}`}>{t(`landing.agents.steps.${step.id}.kind`)}</span>
                        <span className={styles.stepName}>
                            {step.id === 'coding' && codingName ? codingName : t(`landing.agents.steps.${step.id}.name`)}
                        </span>
                    </span>
                    <span className={styles.state}>{stateOf(step.id)}</span>
                </div>
            ))}
        </div>
    )
}
