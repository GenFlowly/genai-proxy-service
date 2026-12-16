import { Icon, MenuSearchField, SettingsCard, StatusPill, Switch } from '@genflowly/component-library'
import { ICONS } from '../../constants/icons'
import { AllowlistDraft, modelTotals, vendorPillText } from '../../lib/allowlist'
import { plural } from '../../lib/format'
import type { VendorAllowlistEntry } from '../../services/vendorAllowlistService'
import styles from './allowlist.module.css'

interface VendorListCardProps {
    vendors: VendorAllowlistEntry[]
    /** The saved state, which groups the rows into Visible and Hidden so a row stays put while it is edited. */
    baseline: AllowlistDraft
    draft: AllowlistDraft
    selectedId: string | null
    filter: string
    onFilter: (value: string) => void
    onSelect: (vendorId: string) => void
    onToggle: (vendorId: string, on: boolean) => void
    /** 📱 Two cards, Visible and Hidden, whose rows open the vendor's models screen. */
    phone?: boolean
}

function matches(vendor: VendorAllowlistEntry, query: string): boolean {
    const q = query.trim().toLowerCase()
    return !q || vendor.id.toLowerCase().includes(q) || vendor.displayName.toLowerCase().includes(q)
}

/** Every catalog vendor with its switch and how many of its models customers see; a row's name selects it. */
export default function VendorListCard({ vendors, baseline, draft, selectedId, filter, onFilter, onSelect, onToggle, phone = false }: VendorListCardProps) {
    const shown = vendors.filter((vendor) => matches(vendor, filter))
    const visible = shown.filter((vendor) => baseline.on.has(vendor.id))
    const hidden = shown.filter((vendor) => !baseline.on.has(vendor.id))
    const nativeCount = vendors.filter((vendor) => vendor.native).length

    const row = (vendor: VendorAllowlistEntry) => {
        const on = draft.on.has(vendor.id)
        const pill = vendorPillText(draft, vendor)
        const selected = !phone && vendor.id === selectedId
        return (
            <div
                key={vendor.id}
                className={`${styles.vendorRow} ${selected ? styles.selected : ''} ${on ? '' : styles.off}`}
                data-testid={`vendor-row-${vendor.id}`}
            >
                <button
                    type="button"
                    className={styles.vendorPick}
                    aria-current={selected ? 'true' : undefined}
                    onClick={() => onSelect(vendor.id)}
                    data-testid={`vendor-pick-${vendor.id}`}
                >
                    <span className={styles.vendorText}>
                        <span className={styles.vendorName}>{vendor.displayName}</span>
                        <span className={styles.vendorId}>{vendor.id}{vendor.native ? ' · native' : ''}</span>
                    </span>
                    <StatusPill kind={on ? 'neutral' : 'unset'} data-testid={`vendor-pill-${vendor.id}`}>{pill}</StatusPill>
                </button>
                <Switch
                    checked={on}
                    onChange={(checked) => onToggle(vendor.id, checked)}
                    label={`Show ${vendor.displayName} to customers`}
                    data-testid={`vendor-switch-${vendor.id}`}
                />
                {phone && <Icon src={ICONS.ALT_ARROW_RIGHT} size={14} className={styles.chevron} />}
            </div>
        )
    }

    const filterField = (
        <MenuSearchField
            value={filter}
            onChange={onFilter}
            placeholder="Filter vendors"
            clearLabel="Clear filter"
            variant={phone ? 'menu' : 'sidebar'}
            data-testid="vendor-filter"
        />
    )
    const noMatch = shown.length === 0 && <p className={styles.empty}>No vendors match “{filter.trim()}”.</p>

    if (phone) {
        const totals = modelTotals(draft, vendors)
        return (
            <>
                {filterField}
                <SettingsCard
                    title="Visible"
                    pills={<>
                        <StatusPill kind="ok">{plural(vendors.filter((vendor) => draft.on.has(vendor.id)).length, 'vendor', 'vendors')}</StatusPill>
                        <StatusPill>{plural(totals.allowed, 'model', 'models')}</StatusPill>
                    </>}
                    flush
                    data-testid="vendor-group-visible"
                >
                    <div className={styles.vendorList}>{visible.map(row)}</div>
                    {visible.length === 0 && <p className={styles.empty}>{filter.trim() ? 'No visible vendor matches.' : 'No vendor is visible.'}</p>}
                </SettingsCard>
                {hidden.length > 0 && (
                    <SettingsCard
                        title="Hidden"
                        pills={<StatusPill>{plural(hidden.length, 'vendor', 'vendors')}</StatusPill>}
                        flush
                        data-testid="vendor-group-hidden"
                    >
                        <div className={styles.vendorList}>{hidden.map(row)}</div>
                    </SettingsCard>
                )}
            </>
        )
    }

    return (
        <SettingsCard
            title="Vendors"
            pills={<>
                <StatusPill kind="locked">{nativeCount} native</StatusPill>
                <StatusPill>{vendors.length - nativeCount} via LiteLLM</StatusPill>
            </>}
            flush
            data-testid="vendor-list"
        >
            <div className={styles.filter}>{filterField}</div>
            <div className={styles.vendorList}>
                {visible.length > 0 && <div className={styles.group} data-testid="vendor-group-visible">Visible · {visible.length}</div>}
                {visible.map(row)}
                {hidden.length > 0 && <div className={styles.group} data-testid="vendor-group-hidden">Hidden · {hidden.length}</div>}
                {hidden.map(row)}
                {noMatch}
            </div>
        </SettingsCard>
    )
}
