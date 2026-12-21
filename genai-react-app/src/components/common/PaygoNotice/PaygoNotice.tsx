import React from 'react'
import { Icon } from '@genflowly/component-library'
import { usePaygoNotice } from '../../../hooks/usePaygo'
import { serverMessageText } from '../../../utils/serverMessage'
import { ICONS } from '../../../constants/icons'
import styles from './PaygoNotice.module.scss'

/**
 * A banner on the pages whose work needs the AI (memories, the search
 * index): why it can't run right now, in the server message's own words,
 * with the reset time for a limit. Renders nothing while nothing stops it,
 * and makes no request: it reads /onboard's usage and the last refusal.
 */
export function PaygoNotice({ className }: { className?: string }): React.ReactElement | null {
    const notice = usePaygoNotice()
    if (!notice) return null
    return (
        <div className={`${styles.notice} ${className ?? ''}`} role="status" data-testid="paygo-notice">
            <Icon src={ICONS.INFO} size={16} className={styles.icon} />
            <span>{serverMessageText(notice)}</span>
        </div>
    )
}
