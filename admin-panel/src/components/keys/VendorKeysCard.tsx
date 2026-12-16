import { KeyboardEvent, ReactNode, useState } from 'react'
import { ActionMenu, formatCompactCount, PillButton, SettingsCard, StatusPill } from '@genflowly/component-library'
import type { ActionMenuItem } from '@genflowly/component-library'
import { ICONS } from '../../constants/icons'
import { SystemApiKey, SystemKeyKind } from '../../models/systemApiKeys.models'
import { timeAgo, usd } from '../../lib/format'
import { isLive, isRotatable, statusView, sumTotals, tokensOf, ZERO_TOTALS } from '../../lib/systemKeys'
import { TierChip } from '../Chips'
import { useShell } from '../../shell/ShellContext'
import AddKeyForm from './AddKeyForm'
import RotateKeyForm from './RotateKeyForm'
import { KeyActions } from './useKeyActions'
import table from '../AdminTable.module.css'
import styles from './keys.module.css'

interface VendorKeysCardProps {
    kind: SystemKeyKind
    vendor: string
    keys: SystemApiKey[]
    icon: string
    vendorName: (vendor: string) => string
    /** Shown beside the counts, e.g. "native" for a first-party LLM vendor. */
    extraPill?: ReactNode
    noKeyText: string
    selectedKeyId: string | null
    onSelect: (key: SystemApiKey) => void
    adding: boolean
    onAdd: () => void
    onAddDone: (key: SystemApiKey | null) => void
    rotatingKeyId: string | null
    onRotate: (key: SystemApiKey | null) => void
    actions: KeyActions
}

/** The pills a vendor's card shows: how many keys serve, retire, wait, or failed. */
function countPills(keys: SystemApiKey[]): ReactNode[] {
    const count = (status: SystemApiKey['status']) => keys.filter((key) => key.status === status).length
    const pills: ReactNode[] = []
    const active = count('ACTIVE')
    const invalid = count('INVALID')
    if (active > 0) pills.push(<StatusPill key="active" kind="ok">{active} active</StatusPill>)
    if (count('RETIRING') > 0) pills.push(<StatusPill key="retiring">{count('RETIRING')} retiring</StatusPill>)
    if (count('STANDBY') > 0) pills.push(<StatusPill key="standby" kind="locked">{count('STANDBY')} on standby</StatusPill>)
    if (invalid > 0) pills.push(<StatusPill key="invalid" kind="warn">{invalid === 1 ? 'key invalid' : `${invalid} keys invalid`}</StatusPill>)
    if (!keys.some(isLive)) pills.push(<StatusPill key="none" kind="unset">no key</StatusPill>)
    return pills
}

/**
 * One vendor's keys: a card with its counts and 30-day spend, a row per key with tier, lock,
 * status, usage, last use and actions, and the inline Add and Rotate forms. Retired keys fold
 * away behind a toggle; they serve nothing and only keep their history.
 */
export default function VendorKeysCard({
    kind,
    vendor,
    keys,
    icon,
    vendorName,
    extraPill,
    noKeyText,
    selectedKeyId,
    onSelect,
    adding,
    onAdd,
    onAddDone,
    rotatingKeyId,
    onRotate,
    actions,
}: VendorKeysCardProps) {
    const { isPhone } = useShell()
    const [showRetired, setShowRetired] = useState(false)
    const name = vendorName(vendor)
    const retired = keys.filter((key) => !isLive(key))
    const shown = showRetired ? keys : keys.filter(isLive)
    const last30 = sumTotals(keys.map((key) => key.usage?.last30Days ?? ZERO_TOTALS))
    const rotating = keys.find((key) => key.keyId === rotatingKeyId)

    const primary = (key: SystemApiKey): { label: string; run: () => void } | null => {
        switch (key.status) {
            case 'ACTIVE':
                return { label: 'Rotate', run: () => onRotate(key) }
            case 'INVALID':
                return { label: 'Replace', run: () => onRotate(key) }
            case 'STANDBY':
                return { label: 'Activate', run: () => void actions.activate(key) }
            case 'RETIRING':
                return { label: 'Retire now', run: () => void actions.retire(key) }
            case 'RETIRED':
                return null
        }
    }

    const more = (key: SystemApiKey): ActionMenuItem[] => {
        if (key.status === 'RETIRED') return []
        const items: ActionMenuItem[] = [
            { label: 'Validate again', onClick: () => void actions.validate(key), testId: `key-validate-${key.keyId}` },
        ]
        if (key.status === 'STANDBY') items.push({ label: 'Rotate', onClick: () => onRotate(key), testId: `key-rotate-${key.keyId}` })
        if (key.status === 'ACTIVE') items.push({ label: 'Move to standby', onClick: () => void actions.moveToStandby(key), testId: `key-standby-${key.keyId}` })
        if (key.status !== 'RETIRING') items.push({ label: 'Retire', onClick: () => void actions.retire(key), testId: `key-retire-${key.keyId}` })
        return items
    }

    const rowActions = (key: SystemApiKey) => {
        const main = primary(key)
        const items = more(key)
        const busy = actions.busyKeyId === key.keyId
        return (
            <span className={isPhone ? table.phoneActions : table.acts} onClick={(event) => event.stopPropagation()}>
                {main && (
                    <PillButton
                        label={key.keyId === rotatingKeyId ? 'Rotating…' : main.label}
                        variant="secondary"
                        size="sm"
                        disabled={busy || key.keyId === rotatingKeyId}
                        onClick={main.run}
                        data-testid={`key-primary-${key.keyId}`}
                    />
                )}
                {items.length > 0 && (
                    <ActionMenu label={`More actions for ${key.label}`} items={items} className={styles.more} data-testid={`key-more-${key.keyId}`} />
                )}
            </span>
        )
    }

    const onRowKey = (event: KeyboardEvent, key: SystemApiKey) => {
        // Keys pressed on the row's own buttons belong to them
        if (event.target !== event.currentTarget) return
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        onSelect(key)
    }

    const usageCell = (key: SystemApiKey) => {
        const totals = key.usage?.last30Days
        if (!totals) return <span className={table.muted}>—</span>
        return (
            <span className={`${table.stack} ${table.stackEnd}`}>
                <span className={table.strong}>{usd(totals.costUsd)}</span>
                <span className={table.small}>{formatCompactCount(tokensOf(totals))} tokens</span>
            </span>
        )
    }

    const desktopTable = (
        <div className={table.scroll}>
            <table className={`${table.table} ${table.selectable}`}>
                <thead>
                    <tr>
                        <th scope="col">Key</th>
                        <th scope="col">Tier</th>
                        <th scope="col">Model lock</th>
                        <th scope="col">Status</th>
                        <th scope="col" className={table.num}>30 days</th>
                        <th scope="col">Last used</th>
                        <th scope="col"><span className={styles.visuallyHidden}>Actions</span></th>
                    </tr>
                </thead>
                <tbody>
                    {shown.map((key) => {
                        const status = statusView(key)
                        const selected = key.keyId === selectedKeyId
                        const classes = [selected ? table.selected : '', key.status === 'RETIRING' || key.status === 'INVALID' || key.status === 'RETIRED' ? table.dim : '']
                        return (
                            <tr
                                key={key.keyId}
                                className={classes.filter(Boolean).join(' ') || undefined}
                                aria-selected={selected}
                                tabIndex={0}
                                onClick={() => onSelect(key)}
                                onKeyDown={(event) => onRowKey(event, key)}
                                data-testid={`key-row-${key.keyId}`}
                            >
                                <td>
                                    <span className={table.stack}>
                                        <span className={table.strong}>{key.label}</span>
                                        <span className={`${table.mono} ${table.muted}`}>…{key.keyLast4}</span>
                                    </span>
                                </td>
                                <td><TierChip tier={key.tier} /></td>
                                <td>{key.lockedModel ? <span className={table.mono}>{key.lockedModel}</span> : <span className={table.muted}>Any model</span>}</td>
                                <td><StatusPill kind={status.kind} data-testid={`key-status-${key.keyId}`}>{status.label}</StatusPill></td>
                                <td className={table.num}>{usageCell(key)}</td>
                                <td>{key.lastUsedAt ? timeAgo(key.lastUsedAt) : <span className={table.muted}>Never</span>}</td>
                                <td>{rowActions(key)}</td>
                            </tr>
                        )
                    })}
                </tbody>
            </table>
        </div>
    )

    const phoneRows = (
        <div className={table.phoneRows}>
            {shown.map((key) => {
                const status = statusView(key)
                const totals = key.usage?.last30Days
                return (
                    <div key={key.keyId} className={table.phoneRow} data-testid={`key-row-${key.keyId}`}>
                        <div className={table.phoneTop}>
                            <span className={table.phoneTitle}>{key.label}</span>
                            <TierChip tier={key.tier} />
                            <StatusPill kind={status.kind} data-testid={`key-status-${key.keyId}`}>{status.label}</StatusPill>
                        </div>
                        <div className={table.phoneMeta}>
                            <span className={table.mono}>…{key.keyLast4}</span>
                            <span>·</span>
                            <span>{key.lockedModel ?? 'Any model'}</span>
                            {totals && (
                                <>
                                    <span>·</span>
                                    <span className={table.strong}>{usd(totals.costUsd)}</span>
                                    <span>{formatCompactCount(tokensOf(totals))} tokens · 30 days</span>
                                </>
                            )}
                            {key.lastUsedAt && (<><span>·</span><span>{timeAgo(key.lastUsedAt)}</span></>)}
                        </div>
                        {rowActions(key)}
                    </div>
                )
            })}
        </div>
    )

    const hint = isPhone ? undefined : (
        <span className={styles.cardHint}>
            {keys.length > 0 && <span>30 days · {usd(last30.costUsd)} · {formatCompactCount(tokensOf(last30))} tokens</span>}
            {!adding && <PillButton label="Add key" icon={ICONS.PLUS} iconSize={12} variant="secondary" size="sm" onClick={onAdd} data-testid={`add-key-${vendor}`} />}
        </span>
    )

    return (
        <SettingsCard
            title={name}
            icon={icon}
            pills={<>{countPills(keys)}{isPhone && keys.length > 0 && <StatusPill kind="ok">{usd(last30.costUsd)}</StatusPill>}{extraPill}</>}
            hint={hint}
            flush
            data-testid={`vendor-card-${vendor}`}
        >
            {shown.length > 0 ? (isPhone ? phoneRows : desktopTable) : (
                <div className={styles.empty} data-testid={`vendor-empty-${vendor}`}>
                    <span>{keys.length > 0 ? 'Every key of this vendor is retired.' : noKeyText}</span>
                </div>
            )}
            {retired.length > 0 && (
                <div className={styles.retiredToggle}>
                    <button type="button" className={styles.linkButton} onClick={() => setShowRetired((value) => !value)} data-testid={`toggle-retired-${vendor}`}>
                        {showRetired ? 'Hide retired keys' : `Show ${retired.length} retired ${retired.length === 1 ? 'key' : 'keys'}`}
                    </button>
                </div>
            )}
            {rotating && isRotatable(rotating.status) && (
                <RotateKeyForm
                    key={rotating.keyId}
                    keyToRotate={rotating}
                    vendorName={vendorName}
                    onCancel={() => onRotate(null)}
                    onRotated={(replacement) => {
                        onRotate(null)
                        onSelect(replacement)
                    }}
                />
            )}
            {adding && (
                <AddKeyForm kind={kind} vendor={vendor} vendorName={vendorName} onCancel={() => onAddDone(null)} onAdded={(key) => onAddDone(key)} />
            )}
        </SettingsCard>
    )
}
