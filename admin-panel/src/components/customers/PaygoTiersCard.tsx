import { FormEvent, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Grid, GridCol, InputTextWithHint, PillButton, SettingsCard, StatusPill } from '@genflowly/component-library'
import { queries } from '../../api/queries'
import { ICONS } from '../../constants/icons'
import { FreeCaps } from '../../models/customers.models'
import { putPaygoLimits } from '../../services/customersService'
import { capsText } from '../../lib/customers'
import { longDate, usd } from '../../lib/format'
import { useShell } from '../../shell/ShellContext'
import { useToast } from '../../shell/ToastContext'
import styles from './customers.module.css'

interface CapFields {
    usdPerDay: string
    usdPerMonth: string
    requestsPerDay: string
}

const fieldsOf = (caps: FreeCaps): CapFields => ({
    usdPerDay: String(caps.usdPerDay),
    usdPerMonth: String(caps.usdPerMonth),
    requestsPerDay: String(caps.requestsPerDay),
})

/** A typed dollar cap: a finite number from 0, else null. */
function dollars(text: string): number | null {
    if (text.trim() === '') return null
    const value = Number(text)
    return Number.isFinite(value) && value >= 0 ? value : null
}

/** A typed request cap: a whole number from 0, else null. */
function count(text: string): number | null {
    if (!/^\s*\d+\s*$/.test(text)) return null
    const value = Number(text)
    return Number.isSafeInteger(value) ? value : null
}

/**
 * PAYGO tiers: the FREE caps in force (a day, a month, requests a day) and Edit caps, which
 * replaces all three at once. PAID has no cap.
 */
export default function PaygoTiersCard() {
    const queryClient = useQueryClient()
    const { isPhone } = useShell()
    const { showToast, showError } = useToast()
    const limits = useQuery(queries.paygoLimits())
    const [fields, setFields] = useState<CapFields | null>(null)
    const [saving, setSaving] = useState(false)

    const caps = limits.data?.free
    const typed = fields && {
        usdPerDay: dollars(fields.usdPerDay),
        usdPerMonth: dollars(fields.usdPerMonth),
        requestsPerDay: count(fields.requestsPerDay),
    }
    const valid = typed && typed.usdPerDay != null && typed.usdPerMonth != null && typed.requestsPerDay != null
    const unchanged = valid && caps && typed.usdPerDay === caps.usdPerDay && typed.usdPerMonth === caps.usdPerMonth && typed.requestsPerDay === caps.requestsPerDay

    const save = async (event: FormEvent) => {
        event.preventDefault()
        if (!valid || !typed) return
        const next: FreeCaps = { usdPerDay: typed.usdPerDay as number, usdPerMonth: typed.usdPerMonth as number, requestsPerDay: typed.requestsPerDay as number }
        setSaving(true)
        try {
            const saved = await putPaygoLimits(next)
            queryClient.setQueryData(queries.paygoLimits().queryKey, saved)
            setFields(null)
            showToast(`FREE caps saved: ${capsText(saved.free)}`)
            await queryClient.invalidateQueries({ queryKey: ['customers'] })
        } catch (error) {
            showError(error, 'Failed to save the FREE caps')
        } finally {
            setSaving(false)
        }
    }

    const set = (name: keyof CapFields) => (event: { target: { value: string } }) =>
        setFields((current) => (current ? { ...current, [name]: event.target.value } : current))

    const saved = limits.data?.configured && limits.data.updatedAt
        ? `Saved ${longDate(limits.data.updatedAt)}${limits.data.updatedBy ? ` by ${limits.data.updatedBy}` : ''}`
        : 'Defaults'

    return (
        <SettingsCard
            title="PAYGO tiers"
            icon={ICONS.USER_CIRCLE}
            pills={<><StatusPill kind="locked">FREE capped</StatusPill><StatusPill>PAID no cap</StatusPill></>}
            hint={caps && (
                <span className={styles.hint}>
                    {!isPhone && <span data-testid="paygo-saved">{saved}</span>}
                    {!fields && (
                        <PillButton label="Edit caps" variant="secondary" size="sm" onClick={() => setFields(fieldsOf(caps))} data-testid="edit-caps" />
                    )}
                </span>
            )}
            data-testid="paygo-tiers"
        >
            {limits.isPending ? (
                <p className={styles.muted} role="status">Loading the caps…</p>
            ) : !caps ? (
                <p className={styles.muted}>The FREE caps could not be loaded.</p>
            ) : fields ? (
                <form className={styles.capsForm} onSubmit={(event) => void save(event)} data-testid="caps-form">
                    <InputTextWithHint hint="FREE · $ per day" value={fields.usdPerDay} onChange={set('usdPerDay')} disabled={saving} layout={isPhone ? 'stacked' : 'inline'} className={styles.capField} data-testid="cap-usd-day" />
                    <InputTextWithHint hint="FREE · $ per month" value={fields.usdPerMonth} onChange={set('usdPerMonth')} disabled={saving} layout={isPhone ? 'stacked' : 'inline'} className={styles.capField} data-testid="cap-usd-month" />
                    <InputTextWithHint hint="FREE · requests per day" value={fields.requestsPerDay} onChange={set('requestsPerDay')} disabled={saving} layout={isPhone ? 'stacked' : 'inline'} className={styles.capField} data-testid="cap-requests-day" />
                    <div className={styles.formActions}>
                        <PillButton label="Cancel" variant="secondary" size="sm" type="button" onClick={() => setFields(null)} disabled={saving} data-testid="caps-cancel" />
                        <PillButton label={saving ? 'Saving…' : 'Save caps'} size="sm" type="submit" disabled={!valid || !!unchanged || saving} data-testid="caps-save" />
                    </div>
                </form>
            ) : (
                <Grid gap="sm">
                    <GridCol span={12} md={4}>
                        <div className={styles.cap} data-testid="cap-day">
                            <span className={styles.capKey}>FREE · per day</span>
                            <span className={styles.capValue}>{usd(caps.usdPerDay)}</span>
                            <span className={styles.capNote}>then the customer is stopped until 00:00 UTC</span>
                        </div>
                    </GridCol>
                    <GridCol span={12} md={4}>
                        <div className={styles.cap} data-testid="cap-month">
                            <span className={styles.capKey}>FREE · per month</span>
                            <span className={styles.capValue}>{usd(caps.usdPerMonth)}</span>
                            <span className={styles.capNote}>LLM and embeddings together</span>
                        </div>
                    </GridCol>
                    <GridCol span={12} md={4}>
                        <div className={styles.cap} data-testid="cap-requests">
                            <span className={styles.capKey}>FREE · requests per day</span>
                            <span className={styles.capValue}>{caps.requestsPerDay.toLocaleString('en-US')}</span>
                            <span className={styles.capNote}>LLM and embedding requests together</span>
                        </div>
                    </GridCol>
                </Grid>
            )}
        </SettingsCard>
    )
}
