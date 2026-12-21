import { FormEvent, useState } from 'react'
import { InputSelectWithHint, InputTextWithHint, PillButton } from '@genflowly/component-library'
import { SystemApiKey } from '../../models/systemApiKeys.models'
import { rotateSystemApiKey } from '../../services/systemApiKeysService'
import { DEFAULT_GRACE_DAYS, GRACE_DAY_CHOICES, graceLabel, tierLabel } from '../../lib/systemKeys'
import { shortDate } from '../../lib/format'
import { useShell } from '../../shell/ShellContext'
import { useToast } from '../../shell/ToastContext'
import { useRefreshKeys } from './useKeyActions'
import { isRefusedKey, useKeyFieldReset } from './useKeyFieldReset'
import styles from './keys.module.css'

const MIN_KEY_LENGTH = 8
const DAY_MS = 24 * 60 * 60 * 1000

interface RotateKeyFormProps {
    keyToRotate: SystemApiKey
    vendorName: (vendor: string) => string
    onCancel: () => void
    onRotated: (replacement: SystemApiKey) => void
}

/**
 * The inline Rotate form on a key's row: the new key and how long the old one keeps serving. The
 * new key takes the old one's tier and lock and the next label number; a key on standby or
 * invalid serves nothing, so it retires at once whatever the grace period.
 */
export default function RotateKeyForm({ keyToRotate: key, vendorName, onCancel, onRotated }: RotateKeyFormProps) {
    const { isPhone } = useShell()
    const { showToast, showError } = useToast()
    const refresh = useRefreshKeys()
    const [apiKey, setApiKey] = useState('')
    const [graceDays, setGraceDays] = useState(DEFAULT_GRACE_DAYS)
    const [saving, setSaving] = useState(false)
    const { formRef, refused } = useKeyFieldReset(saving, 'rotate-key-api-key')

    const name = vendorName(key.aiVendor)
    const ready = apiKey.trim().length >= MIN_KEY_LENGTH && !saving
    const graceful = key.status === 'ACTIVE' && graceDays > 0
    const retireOn = shortDate(new Date(Date.now() + graceDays * DAY_MS).toISOString())
    const keeps = [tierLabel(key.tier), key.lockedModel ? `the ${key.lockedModel} lock` : null].filter(Boolean).join(' and ')
    const outcome = graceful ? `${key.label} retires on ${retireOn}.` : `${key.label} retires at once.`
    const replacing = key.status === 'INVALID'
    const title = `${replacing ? 'Replace' : 'Rotate'} ${key.label}`

    const submit = async (event: FormEvent) => {
        event.preventDefault()
        if (!ready) return
        setSaving(true)
        try {
            const rotated = await rotateSystemApiKey(key.keyId, { apiKey: apiKey.trim(), graceDays })
            setApiKey('')
            const previous = rotated.previous.status === 'RETIRING' && rotated.previous.retireAt
                ? `${key.label} retires on ${shortDate(rotated.previous.retireAt)}`
                : `${key.label} is retired`
            showToast(`${rotated.key.label} is active. ${previous}.`)
            await refresh(key.keyId)
            onRotated(rotated.key)
        } catch (error) {
            if (isRefusedKey(error)) {
                setApiKey('')
                refused()
            }
            showError(error, `Could not rotate ${key.label}`)
        } finally {
            setSaving(false)
        }
    }

    return (
        <form ref={formRef} className={`${styles.inform} ${isPhone ? styles.phoneForm : ''}`} onSubmit={(event) => void submit(event)} data-testid={`rotate-form-${key.keyId}`}>
            <span className={styles.formTitle}>{title}</span>
            <div className={styles.formRow}>
                <InputTextWithHint
                    hint="New key"
                    type="password"
                    placeholder={`Paste the new ${name} key…`}
                    value={apiKey}
                    onChange={(event) => setApiKey(event.target.value)}
                    disabled={saving}
                    layout={isPhone ? 'stacked' : 'inline'}
                    className={styles.keyField}
                    data-testid="rotate-key-api-key"
                />
            </div>
            <div className={styles.formRow}>
                <InputSelectWithHint
                    hint="Keep old key for"
                    value={String(graceDays)}
                    onChange={(value) => setGraceDays(Number(value))}
                    options={GRACE_DAY_CHOICES.map((days) => ({ label: graceLabel(days), value: String(days) }))}
                    layout={isPhone ? 'stacked' : 'inline'}
                    className={styles.graceField}
                    data-testid="rotate-key-grace"
                />
                <span className={styles.formNote} data-testid="rotate-key-note">
                    The new key keeps {keeps}. {outcome}
                </span>
                <span className={styles.spacer} />
                <div className={styles.formActions}>
                    <PillButton label="Cancel" variant="secondary" size="sm" type="button" onClick={onCancel} disabled={saving} data-testid="rotate-key-cancel" />
                    <PillButton
                        label={saving ? 'Checking…' : replacing ? 'Replace key' : 'Rotate key'}
                        size="sm"
                        type="submit"
                        disabled={!ready}
                        data-testid="rotate-key-save"
                    />
                </div>
            </div>
        </form>
    )
}
