import React from 'react'
import { Link } from 'react-router'
import { useTranslation } from 'react-i18next'
import styles from './CodeAgentNeeded.module.scss'

/** Build without a Code agent: what's missing, and the way to the Agents page's Code category. */
export default function CodeAgentNeeded({ className }: { className?: string }): React.ReactElement {
    const { t } = useTranslation()
    return (
        <p className={`${styles.note} ${className ?? ''}`} data-testid="code-agent-needed">
            {t('sidebar.agentPickerWidget.noCodeAgents')}{' '}
            <Link to="/agents?category=CODE" className={styles.link} data-testid="code-agent-needed-link">
                {t('sidebar.agentPickerWidget.openCodeAgents')}
            </Link>
        </p>
    )
}
