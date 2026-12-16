import { useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { MenuSearchField, PillButton, SettingsCard, StatusPill } from '@genflowly/component-library'
import { CatalogRefreshResult, queries } from '../api/queries'
import { ICONS } from '../constants/icons'
import { SystemApiKey } from '../models/systemApiKeys.models'
import { refreshModelCatalog } from '../services/maintenanceService'
import { KEY_PAGES, keysOf, isLive, sumTotals, vendorsOf, ZERO_TOTALS } from '../lib/systemKeys'
import { plural, usd } from '../lib/format'
import { useVendorDisplayNames } from '../lib/vendorNames'
import { ErrorCard, LoadingCard } from '../components/LoadState'
import AddKeyForm from '../components/keys/AddKeyForm'
import KeyDock from '../components/keys/KeyDock'
import VendorKeysCard from '../components/keys/VendorKeysCard'
import { useKeyActions } from '../components/keys/useKeyActions'
import AdminPage from '../shell/AdminPage'
import { useShell } from '../shell/ShellContext'
import { errorToastText, useToast } from '../shell/ToastContext'
import styles from './SystemKeysPage.module.css'

/** The header's Add key form, whose vendor is picked in the form. */
const ANY_VENDOR = '*'

function matches(key: SystemApiKey, vendorLabel: string, query: string): boolean {
    const q = query.trim().toLowerCase()
    if (!q) return true
    return [key.label, key.keyLast4, key.lockedModel ?? '', key.tier, vendorLabel].some((text) => text.toLowerCase().includes(q))
}

/**
 * System API keys › LLM or › Embeddings: the platform's keys of one kind, a card per vendor with
 * a row per key, the inline Add and Rotate forms, and the selected key in the right dock. Every
 * change goes through the proxy's key store, which checks a key with its vendor before storing it.
 */
export default function SystemKeysPage({ kind }: { kind: 'LLM' | 'EMBEDDING' }) {
    const page = KEY_PAGES[kind]
    const queryClient = useQueryClient()
    const { isPhone } = useShell()
    const { showToast, showError } = useToast()
    const vendorName = useVendorDisplayNames()
    const catalog = useQuery(queries.vendorAllowlist())
    const list = useQuery(queries.systemApiKeys(kind))
    const [selectedKeyId, setSelectedKeyId] = useState<string | null>(null)
    const [addingVendor, setAddingVendor] = useState<string | null>(null)
    const [rotatingKeyId, setRotatingKeyId] = useState<string | null>(null)
    const [filter, setFilter] = useState('')
    const [refreshing, setRefreshing] = useState(false)

    const vendors = useMemo(() => vendorsOf(list.data, page), [list.data, page])
    const allKeys = useMemo(() => keysOf(list.data, kind), [list.data, kind])
    const liveKeys = allKeys.filter(isLive)
    const actions = useKeyActions(vendorName, (key) => allKeys.filter((other) => other.aiVendor === key.aiVendor))
    // The clicked key while it is listed, else the first live key in the page's order
    const selected = allKeys.find((key) => key.keyId === selectedKeyId)
        ?? vendors.flatMap((group) => group.keys).find(isLive)
        ?? null
    const monthToDate = sumTotals(allKeys.map((key) => key.usage?.monthToDate ?? ZERO_TOTALS))
    const vendorCount = vendors.filter((group) => group.keys.some(isLive)).length
    const shownVendors = isPhone && filter.trim()
        ? vendors
            .map((group) => ({ ...group, keys: group.keys.filter((key) => matches(key, vendorName(group.vendor), filter)) }))
            .filter((group) => group.keys.length > 0)
        : vendors

    const vendorChoices = useMemo(() => {
        const ids = page.closedVendorList ? page.shownVendors : (catalog.data?.vendors ?? []).map((vendor) => vendor.id)
        const choices = (ids.length > 0 ? ids : page.shownVendors).map((id) => ({ id, label: vendorName(id) }))
        return choices.sort((a, b) => a.label.localeCompare(b.label))
    }, [page, catalog.data, vendorName])

    const nativeVendor = (vendor: string) => kind === 'LLM' && catalog.data?.vendors.find((entry) => entry.id === vendor)?.native === true

    const startAdd = (vendor: string) => {
        setRotatingKeyId(null)
        setAddingVendor(vendor)
    }

    const startRotate = (key: SystemApiKey | null) => {
        setAddingVendor(null)
        setRotatingKeyId(key?.keyId ?? null)
        if (key) setSelectedKeyId(key.keyId)
    }

    const added = (key: SystemApiKey | null) => {
        setAddingVendor(null)
        if (key) setSelectedKeyId(key.keyId)
    }

    const remember = (result: CatalogRefreshResult) => queryClient.setQueryData(queries.modelCatalogRefresh().queryKey, result)

    const refreshCatalog = async () => {
        setRefreshing(true)
        try {
            const { modelsStored } = await refreshModelCatalog()
            const counts = Object.fromEntries(Object.entries(modelsStored).map(([vendor, count]) => [vendor, Number(count) || 0]))
            remember({ at: new Date().toISOString(), counts })
            await queryClient.invalidateQueries({ queryKey: queries.providerCatalog().queryKey })
            const total = Object.values(counts).reduce((sum, count) => sum + count, 0)
            showToast(`Model catalog refreshed · ${plural(total, 'model', 'models')}`)
        } catch (error) {
            remember({ at: new Date().toISOString(), error: errorToastText(error) })
            showError(error, 'The model catalog refresh failed')
        } finally {
            setRefreshing(false)
        }
    }

    const status = list.data && (
        <>
            <StatusPill kind="locked" data-testid="keys-count">
                {plural(liveKeys.length, 'key', 'keys')} · {plural(vendorCount, 'vendor', 'vendors')}
            </StatusPill>
            <StatusPill kind="ok" data-testid="keys-month">{usd(monthToDate.costUsd)} this month</StatusPill>
            {!isPhone && (
                <span className={styles.headActions}>
                    {kind === 'LLM' && (
                        <PillButton
                            label={refreshing ? 'Refreshing…' : 'Refresh model catalog'}
                            icon={ICONS.REFRESH}
                            iconSize={12}
                            variant="secondary"
                            size="sm"
                            disabled={refreshing}
                            onClick={() => void refreshCatalog()}
                            data-testid="refresh-model-catalog"
                        />
                    )}
                    <PillButton label="Add key" icon={ICONS.PLUS} iconSize={12} size="sm" onClick={() => startAdd(ANY_VENDOR)} data-testid="add-key" />
                </span>
            )}
        </>
    )

    const headerForm = addingVendor === ANY_VENDOR && (
        <SettingsCard title="Add a key" icon={ICONS.PLUS} flush data-testid="add-key-card">
            <AddKeyForm kind={kind} vendor={null} vendorChoices={vendorChoices} vendorName={vendorName} onCancel={() => added(null)} onAdded={added} />
        </SettingsCard>
    )

    const dock = !isPhone && selected ? (
        <KeyDock keyItem={selected} vendorName={vendorName} actions={actions} onRotate={startRotate} />
    ) : undefined

    let body
    if (list.isPending) {
        body = <LoadingCard label="Loading keys…" />
    } else if (!list.data) {
        body = <ErrorCard title="The keys could not be loaded" error={list.error} onRetry={() => void list.refetch()} />
    } else {
        body = (
            <>
                {isPhone && (
                    <div className={styles.phoneTools}>
                        <MenuSearchField value={filter} onChange={setFilter} placeholder="Filter keys" clearLabel="Clear filter" data-testid="keys-filter" />
                        <PillButton label="Add key" icon={ICONS.PLUS} iconSize={16} size="lg" className={styles.block} onClick={() => startAdd(ANY_VENDOR)} data-testid="add-key" />
                    </div>
                )}
                {headerForm}
                {shownVendors.map((group) => (
                    <VendorKeysCard
                        key={group.vendor}
                        kind={kind}
                        vendor={group.vendor}
                        keys={group.keys}
                        icon={page.icon}
                        vendorName={vendorName}
                        extraPill={nativeVendor(group.vendor) ? <StatusPill kind="locked">native</StatusPill> : undefined}
                        noKeyText={page.noKeyText(vendorName(group.vendor))}
                        selectedKeyId={selected?.keyId ?? null}
                        onSelect={(key) => setSelectedKeyId(key.keyId)}
                        adding={addingVendor === group.vendor}
                        onAdd={() => startAdd(group.vendor)}
                        onAddDone={added}
                        rotatingKeyId={rotatingKeyId}
                        onRotate={startRotate}
                        actions={actions}
                    />
                ))}
                {isPhone && filter.trim() && shownVendors.length === 0 && (
                    <p className={styles.noMatch}>No keys match “{filter.trim()}”.</p>
                )}
            </>
        )
    }

    return (
        <AdminPage
            title={page.title}
            subtitle={list.data ? `System API keys · ${plural(liveKeys.length, 'key', 'keys')}` : undefined}
            width="wide"
            status={status}
            knowledge={page.knowledge}
            legacy={false}
            dock={dock}
            data-testid={`keys-page-${kind.toLowerCase()}`}
        >
            {body}
        </AdminPage>
    )
}
