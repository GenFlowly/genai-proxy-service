import { Fragment, ReactNode } from 'react'
import { Icon } from '@genflowly/component-library'
import { ICONS } from '../constants/icons'
import styles from './SubBar.module.css'

interface SubBarProps {
    /** The area, muted at the left ("Agents"). */
    title: string
    /** What the page shows ("System agents", an instruction's name). */
    crumb: string
    /** How many items the list holds. */
    count?: number
    /** Pills right after the crumb. */
    badges?: ReactNode
    /** Controls at the right end; groups are split by a hairline. */
    actions?: ReactNode[]
    'data-testid'?: string
}

/**
 * The bar under the breadcrumb on list pages and editors, as the web app's Agents page draws it:
 * title › crumb, the count, then the page's actions on the right.
 */
export default function SubBar({ title, crumb, count, badges, actions = [], 'data-testid': testId }: SubBarProps) {
    const groups = actions.filter(Boolean)
    return (
        <div className={styles.bar} data-testid={testId}>
            <span className={styles.title}>{title}</span>
            <Icon src={ICONS.ALT_ARROW_RIGHT} size={12} className={styles.separator} />
            <span className={styles.crumb} title={crumb}>{crumb}</span>
            {count != null && <span className={styles.count} data-testid={testId ? `${testId}-count` : undefined}>{count}</span>}
            {badges && <span className={styles.badges}>{badges}</span>}
            <span className={styles.spacer} />
            {groups.map((group, index) => (
                <Fragment key={index}>
                    {index > 0 && <span className={styles.divider} aria-hidden="true" />}
                    <span className={styles.actions}>{group}</span>
                </Fragment>
            ))}
        </div>
    )
}
