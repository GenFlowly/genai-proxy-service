import { ReactNode } from 'react'
import { PillButton, SettingsCard, SettingsRow } from '@genflowly/component-library'
import { errorToastText } from '../shell/ToastContext'
import styles from './LoadState.module.css'

/** A read in flight: one muted line in a card. */
export function LoadingCard({ label }: { label: string }) {
    return (
        <SettingsCard aria-label={label} data-testid="state-loading">
            <p className={styles.text} role="status">{label}</p>
        </SettingsCard>
    )
}

interface ErrorCardProps {
    /** What failed to load, e.g. "The agents could not be loaded". */
    title: string
    error: unknown
    onRetry?: () => void
}

/** A read that failed: what, the reason with the request id support needs, and Try again. */
export function ErrorCard({ title, error, onRetry }: ErrorCardProps) {
    return (
        <SettingsCard title={title} danger data-testid="state-error">
            <SettingsRow
                label={errorToastText(error)}
                action={onRetry && (
                    <PillButton label="Try again" variant="secondary" size="sm" onClick={onRetry} data-testid="state-retry" />
                )}
            />
        </SettingsCard>
    )
}

interface EmptyCardProps {
    title: string
    text?: ReactNode
    action?: ReactNode
}

/** A list with nothing in it yet, and the way to add the first item. */
export function EmptyCard({ title, text, action }: EmptyCardProps) {
    return (
        <SettingsCard aria-label={title} data-testid="state-empty">
            <div className={styles.empty}>
                <span className={styles.emptyTitle}>{title}</span>
                {text && <p className={styles.text}>{text}</p>}
                {action}
            </div>
        </SettingsCard>
    )
}
