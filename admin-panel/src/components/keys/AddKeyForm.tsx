import { FormEvent, useState } from 'react'
import { InputSelectWithHint, InputTextWithHint, PillButton, RadioButtonGroup } from '@genflowly/component-library'
import { SystemApiKey, SystemKeyKind, SystemKeyTier } from '../../models/systemApiKeys.models'
import { createSystemApiKey } from '../../services/systemApiKeysService'
import { labelHint, tierLabel, TIERS } from '../../lib/systemKeys'
import { useShell } from '../../shell/ShellContext'
import { useToast } from '../../shell/ToastContext'
import LockField from './LockField'
import { useRefreshKeys } from './useKeyActions'
import { isRefusedKey, useKeyFieldReset } from './useKeyFieldReset'
import styles from './keys.module.css'

/** The proxy refuses shorter keys (SystemApiKeyService.MIN_KEY_LENGTH); the button waits for one this long. */
const MIN_KEY_LENGTH = 8

interface AddKeyFormProps {
    kind: SystemKeyKind
    /** The card's vendor; null shows a vendor picker of [vendorChoices]. */
    vendor: string | null
    vendorChoices?: { id: string; label: string }[]
    vendorName: (vendor: string) => string
    onCancel: () => void
    onAdded: (key: SystemApiKey) => void
}

/**
 * The inline Add key form: the key, an optional label, the tier and the lock. The vendor checks
 * the key before it is stored, so "Validate and save" either adds an active key or says why the
 * vendor refused it; a refused key is cleared and the field is ready for the next one. The key
 * lives only in this form's state and the request body.
 */
export default function AddKeyForm({ kind, vendor, vendorChoices = [], vendorName, onCancel, onAdded }: AddKeyFormProps) {
    const { isPhone } = useShell()
    const { showToast, showError } = useToast()
    const refresh = useRefreshKeys()
    const [chosenVendor, setChosenVendor] = useState('')
    const [apiKey, setApiKey] = useState('')
    const [label, setLabel] = useState('')
    const [tier, setTier] = useState<SystemKeyTier>('FREE')
    const [lock, setLock] = useState('')
    const [saving, setSaving] = useState(false)
    const { formRef, refused } = useKeyFieldReset(saving, 'add-key-api-key')

    const target = vendor ?? chosenVendor
    const name = target ? vendorName(target) : ''
    const ready = target !== '' && apiKey.trim().length >= MIN_KEY_LENGTH && !saving
    const layout = isPhone ? 'stacked' : 'inline'

    const submit = async (event: FormEvent) => {
        event.preventDefault()
        if (!ready) return
        setSaving(true)
        try {
            const created = await createSystemApiKey({
                kind,
                aiVendor: target,
                apiKey: apiKey.trim(),
                label: label.trim() || undefined,
                tier,
                lockedModel: lock.trim() || undefined,
            })
            setApiKey('')
            showToast(`${created.label} added and active`)
            await refresh()
            onAdded(created)
        } catch (error) {
            if (isRefusedKey(error)) {
                setApiKey('')
                refused()
            }
            showError(error, `Could not add the ${name} key`)
        } finally {
            setSaving(false)
        }
    }

    return (
        <form ref={formRef} className={`${styles.inform} ${isPhone ? styles.phoneForm : ''}`} onSubmit={(event) => void submit(event)} data-testid="add-key-form">
            <span className={styles.formTitle}>{name ? `Add ${/^[aeiou]/i.test(name) ? 'an' : 'a'} ${name} key` : 'Add a key'}</span>
            <div className={styles.formRow}>
                {vendor == null && (
                    <InputSelectWithHint
                        hint="Vendor"
                        value={chosenVendor}
                        onChange={(next) => {
                            setChosenVendor(next)
                            setLock('')
                        }}
                        options={vendorChoices.map((choice) => ({ label: choice.label, value: choice.id }))}
                        placeholder="Pick a vendor"
                        layout={layout}
                        className={styles.vendorField}
                        data-testid="add-key-vendor"
                    />
                )}
                <InputTextWithHint
                    hint="API key"
                    type="password"
                    placeholder={name ? `Paste the ${name} key…` : 'Paste the key…'}
                    value={apiKey}
                    onChange={(event) => setApiKey(event.target.value)}
                    disabled={saving}
                    layout={layout}
                    className={styles.keyField}
                    data-testid="add-key-api-key"
                />
                <InputTextWithHint
                    hint="Label"
                    placeholder={target ? labelHint(target, tier) : 'Optional'}
                    value={label}
                    onChange={(event) => setLabel(event.target.value)}
                    disabled={saving}
                    layout={layout}
                    className={styles.labelField}
                    data-testid="add-key-label"
                />
            </div>
            <div className={styles.formRow}>
                <span className={styles.fieldLabel}>Tier</span>
                <RadioButtonGroup
                    options={TIERS.map((value) => ({ id: value, label: value === 'ANY' ? 'Any' : tierLabel(value) }))}
                    selectedValues={[tier]}
                    onChange={(selected) => selected[0] && setTier(selected[0] as SystemKeyTier)}
                    aria-label="Tier"
                    data-testid="add-key-tier"
                />
                <div className={styles.lockField}>
                    <LockField kind={kind} vendor={target} value={lock} onChange={setLock} disabled={saving || !target} stacked={isPhone} data-testid="add-key-lock" />
                </div>
                <span className={styles.spacer} />
                <div className={styles.formActions}>
                    <PillButton label="Cancel" variant="secondary" size="sm" type="button" onClick={onCancel} disabled={saving} data-testid="add-key-cancel" />
                    <PillButton label={saving ? 'Checking…' : 'Validate and save'} size="sm" type="submit" disabled={!ready} data-testid="add-key-save" />
                </div>
            </div>
        </form>
    )
}
