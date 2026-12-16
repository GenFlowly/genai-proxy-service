import { FormEvent, useState } from 'react'
import { InputTextWithHint, PillButton, RadioButtonGroup } from '@genflowly/component-library'
import { SystemApiKey, SystemKeyTier } from '../../models/systemApiKeys.models'
import { createSystemApiKey, rotateSystemApiKey } from '../../services/systemApiKeysService'
import { labelHint, tierLabel, TIERS } from '../../lib/systemKeys'
import { customersText, VECTOR_DB_VENDOR } from '../../lib/vectorDb'
import { useShell } from '../../shell/ShellContext'
import { useToast } from '../../shell/ToastContext'
import { useRefreshKeys } from '../keys/useKeyActions'
import styles from '../keys/keys.module.css'

/** The proxy refuses shorter tokens (SystemApiKeyService.MIN_KEY_LENGTH). */
const MIN_TOKEN_LENGTH = 8

interface AddClusterFormProps {
    onCancel: () => void
    onAdded: (cluster: SystemApiKey) => void
}

/**
 * The inline Add cluster form: the endpoint, the token, a label and the tier. The proxy lists the
 * cluster's collections with them before storing it, so "Connect and save" either adds an active
 * cluster or says why it couldn't. Endpoint and token live only in this form and the request.
 */
export function AddClusterForm({ onCancel, onAdded }: AddClusterFormProps) {
    const { isPhone } = useShell()
    const { showToast, showError } = useToast()
    const refresh = useRefreshKeys()
    const [endpoint, setEndpoint] = useState('')
    const [token, setToken] = useState('')
    const [label, setLabel] = useState('')
    const [tier, setTier] = useState<SystemKeyTier>('FREE')
    const [saving, setSaving] = useState(false)
    const layout = isPhone ? 'stacked' : 'inline'
    const ready = endpoint.trim().startsWith('https://') && token.trim().length >= MIN_TOKEN_LENGTH && !saving

    const submit = async (event: FormEvent) => {
        event.preventDefault()
        if (!ready) return
        setSaving(true)
        try {
            const created = await createSystemApiKey({
                kind: 'VECTOR_DB',
                aiVendor: VECTOR_DB_VENDOR,
                endpoint: endpoint.trim(),
                apiKey: token.trim(),
                label: label.trim() || undefined,
                tier,
            })
            setEndpoint('')
            setToken('')
            showToast(`${created.label} connected and active`)
            await refresh()
            onAdded(created)
        } catch (error) {
            showError(error, 'Could not add the cluster')
        } finally {
            setSaving(false)
        }
    }

    return (
        <form className={`${styles.inform} ${isPhone ? styles.phoneForm : ''}`} onSubmit={(event) => void submit(event)} data-testid="add-cluster-form">
            <span className={styles.formTitle}>Add a Zilliz cluster</span>
            <div className={styles.formRow}>
                <InputTextWithHint
                    hint="Endpoint"
                    type="password"
                    placeholder="https://in03-….zillizcloud.com"
                    value={endpoint}
                    onChange={(event) => setEndpoint(event.target.value)}
                    disabled={saving}
                    layout={layout}
                    className={styles.keyField}
                    data-testid="add-cluster-endpoint"
                />
                <InputTextWithHint
                    hint="Token"
                    type="password"
                    placeholder="Paste the cluster’s API token…"
                    value={token}
                    onChange={(event) => setToken(event.target.value)}
                    disabled={saving}
                    layout={layout}
                    className={styles.keyField}
                    data-testid="add-cluster-token"
                />
            </div>
            <div className={styles.formRow}>
                <InputTextWithHint
                    hint="Label"
                    placeholder={labelHint(VECTOR_DB_VENDOR, tier)}
                    value={label}
                    onChange={(event) => setLabel(event.target.value)}
                    disabled={saving}
                    layout={layout}
                    className={styles.labelField}
                    data-testid="add-cluster-label"
                />
                <span className={styles.fieldLabel}>Tier</span>
                <RadioButtonGroup
                    options={TIERS.map((value) => ({ id: value, label: value === 'ANY' ? 'Any' : tierLabel(value) }))}
                    selectedValues={[tier]}
                    onChange={(selected) => selected[0] && setTier(selected[0] as SystemKeyTier)}
                    aria-label="Tier"
                    data-testid="add-cluster-tier"
                />
                <span className={styles.spacer} />
                <div className={styles.formActions}>
                    <PillButton label="Cancel" variant="secondary" size="sm" type="button" onClick={onCancel} disabled={saving} data-testid="add-cluster-cancel" />
                    <PillButton label={saving ? 'Connecting…' : 'Connect and save'} size="sm" type="submit" disabled={!ready} data-testid="add-cluster-save" />
                </div>
            </div>
        </form>
    )
}

interface RotateTokenFormProps {
    cluster: SystemApiKey
    onCancel: () => void
    onRotated: (cluster: SystemApiKey) => void
}

/**
 * The inline Rotate token form: the cluster's new token, checked against the cluster before it
 * replaces the old one on the same cluster, so its customers and collections stay where they are.
 */
export function RotateTokenForm({ cluster, onCancel, onRotated }: RotateTokenFormProps) {
    const { isPhone } = useShell()
    const { showToast, showError } = useToast()
    const refresh = useRefreshKeys()
    const [token, setToken] = useState('')
    const [saving, setSaving] = useState(false)
    const ready = token.trim().length >= MIN_TOKEN_LENGTH && !saving

    const submit = async (event: FormEvent) => {
        event.preventDefault()
        if (!ready) return
        setSaving(true)
        try {
            const rotated = await rotateSystemApiKey(cluster.keyId, { apiKey: token.trim(), graceDays: 0 })
            setToken('')
            showToast(`${cluster.label} now uses the token ending …${rotated.key.keyLast4}`)
            await refresh(cluster.keyId)
            onRotated(rotated.key)
        } catch (error) {
            showError(error, `Could not rotate the token of ${cluster.label}`)
        } finally {
            setSaving(false)
        }
    }

    return (
        <form className={`${styles.inform} ${isPhone ? styles.phoneForm : ''}`} onSubmit={(event) => void submit(event)} data-testid={`rotate-token-form-${cluster.keyId}`}>
            <span className={styles.formTitle}>Rotate the token of {cluster.label}</span>
            <div className={styles.formRow}>
                <InputTextWithHint
                    hint="New token"
                    type="password"
                    placeholder="Paste the new token…"
                    value={token}
                    onChange={(event) => setToken(event.target.value)}
                    disabled={saving}
                    layout={isPhone ? 'stacked' : 'inline'}
                    className={styles.keyField}
                    data-testid="rotate-token-input"
                />
            </div>
            <div className={styles.formRow}>
                <span className={styles.formNote} data-testid="rotate-token-note">
                    The cluster keeps its endpoint, tier, collections and {customersText(cluster)}. Every service uses the new token within a minute.
                </span>
                <span className={styles.spacer} />
                <div className={styles.formActions}>
                    <PillButton label="Cancel" variant="secondary" size="sm" type="button" onClick={onCancel} disabled={saving} data-testid="rotate-token-cancel" />
                    <PillButton label={saving ? 'Checking…' : 'Rotate token'} size="sm" type="submit" disabled={!ready} data-testid="rotate-token-save" />
                </div>
            </div>
        </form>
    )
}
