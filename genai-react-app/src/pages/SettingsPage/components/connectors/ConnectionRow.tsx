import React from 'react'
import { Icon, SettingsCard } from '@genflowly/component-library'
import { ICONS } from '../../../../constants/icons'
import styles from './Connections.module.scss'

interface Props {
    name: string
    /** The line under the name: an address (shown in a fixed-width face) or a few words. */
    where: React.ReactNode
    whereMono?: boolean
    logo?: string
    /** Facts before the switch: a tool count, status pills. */
    trailing?: React.ReactNode
    /** A switch of its own; clicking it never opens the connection. */
    control?: React.ReactNode
    onOpen: () => void
    'data-testid'?: string
}

/** One connection in a group: logo or first letter, name and where it is, its status, and a chevron that opens it. */
export function ConnectionRow({ name, where, whereMono, logo, trailing, control, onOpen, 'data-testid': testId }: Props): React.ReactElement {
    return (
        <div className={styles.row} data-testid={testId}>
            <button type="button" className={styles.open} onClick={onOpen} data-testid={testId && `${testId}-open`}>
                <span className={styles.mark} aria-hidden="true">
                    {logo ? <Icon src={logo} size={20} /> : <span className={styles.letter}>{name.charAt(0).toUpperCase()}</span>}
                </span>
                <span className={styles.text}>
                    <span className={styles.name}>{name}</span>
                    <span className={whereMono ? `${styles.where} ${styles.mono}` : styles.where}>{where}</span>
                </span>
            </button>
            {trailing && <span className={styles.trailing}>{trailing}</span>}
            {control}
            <button type="button" className={styles.chevron} onClick={onOpen} tabIndex={-1} aria-hidden="true">
                <Icon src={ICONS.ALT_ARROW_RIGHT} size={16} />
            </button>
        </div>
    )
}

interface GroupProps {
    title: string
    hint: string
    children: React.ReactNode
    'data-testid'?: string
}

/** A group of connections: who keeps them, and where they are used. */
export function ConnectionGroup({ title, hint, children, 'data-testid': testId }: GroupProps): React.ReactElement {
    return (
        <SettingsCard title={title} hint={hint} flush data-testid={testId}>
            <div className={styles.groupRows}>{children}</div>
        </SettingsCard>
    )
}
