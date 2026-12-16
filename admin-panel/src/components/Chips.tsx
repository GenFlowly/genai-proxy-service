import styles from './Chips.module.css'

/** A key's or customer's tier: FREE teal, PAID violet, any tier plain. */
export function TierChip({ tier, 'data-testid': testId }: { tier: string; 'data-testid'?: string }) {
    const tone = tier === 'FREE' ? styles.free : tier === 'PAID' ? styles.paid : ''
    return (
        <span className={`${styles.chip} ${tone}`} data-testid={testId}>
            {tier === 'ANY' ? 'Any tier' : tier}
        </span>
    )
}

/** A customer's class: BYOK green, PAYGO amber; a customer the class migration hasn't reached reads "No class". */
export function ClassChip({ accountClass, 'data-testid': testId }: { accountClass?: string | null; 'data-testid'?: string }) {
    const tone = accountClass === 'BYOK' ? styles.byok : accountClass === 'PAYGO' ? styles.paygo : ''
    return (
        <span className={`${styles.chip} ${tone}`} data-testid={testId}>
            {accountClass || 'No class'}
        </span>
    )
}

/** A vendor-named usage bucket with its count, e.g. "accepted_prediction_tokens 1,204". */
export function BucketChip({ name, value }: { name: string; value: string }) {
    return <span className={styles.bucket}>{name} {value}</span>
}

/** How much of a cap is used: a thin bar, red once the cap is reached. */
export function Meter({ fraction, label, 'data-testid': testId }: { fraction: number; label: string; 'data-testid'?: string }) {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : 0))
    return (
        <div
            className={`${styles.meter} ${fraction >= 1 ? styles.meterWarn : ''}`}
            role="meter"
            aria-label={label}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(clamped * 100)}
            data-testid={testId}
        >
            <i className={styles.meterFill} style={{ width: `${clamped * 100}%` }} />
        </div>
    )
}
