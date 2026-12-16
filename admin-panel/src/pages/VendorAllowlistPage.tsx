import { useCallback, useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { PillButton, StatusPill } from '@genflowly/component-library'
import { queries } from '../api/queries'
import { ErrorCard, LoadingCard } from '../components/LoadState'
import ModelsCard, { ModelFilters } from '../components/allowlist/ModelsCard'
import SaveBar from '../components/allowlist/SaveBar'
import VendorListCard from '../components/allowlist/VendorListCard'
import {
    AllowlistDraft,
    changeSummary,
    changesOf,
    clearPicked,
    draftOf,
    modelTotals,
    pickShown,
    saveBody,
    setModelAllowed,
    setVendorOn,
} from '../lib/allowlist'
import { longDate, plural } from '../lib/format'
import { refreshModelCatalog } from '../services/maintenanceService'
import { putVendorAllowlist } from '../services/vendorAllowlistService'
import AdminPage from '../shell/AdminPage'
import { useShell } from '../shell/ShellContext'
import { useToast } from '../shell/ToastContext'
import styles from '../components/allowlist/allowlist.module.css'

const KNOWLEDGE = [
    {
        title: 'Vendors',
        text: 'Only vendors switched on appear in the app: the add-vendor list, key cards and the model picker. Keys customers stored for a hidden vendor are kept.',
    },
    {
        title: 'Models',
        text: 'Pick which of a vendor’s models customers can choose. A vendor with nothing picked shows every model in its catalog.',
    },
    {
        title: 'Nothing selected',
        text: 'No vendors picked means every vendor stays visible, so a slip cannot lock customers out of AI.',
    },
]

const NO_DRAFT: AllowlistDraft = { on: new Set(), picked: {} }

const NO_FILTERS: ModelFilters = { query: '', onlySelected: false, hideSnapshots: false }

/**
 * Which AI vendors, and which of each vendor's models, customers can see in the app. Vendors on
 * the left grouped Visible and Hidden, each with its switch and how many models it shows; the
 * selected vendor's models on the right with their capabilities, context and rates. Changes
 * collect in the sticky save bar until saved. On a phone the vendor list and a vendor's models
 * are two screens.
 */
export default function VendorAllowlistPage() {
    const queryClient = useQueryClient()
    const { isPhone } = useShell()
    const { showToast, showError } = useToast()
    const allowlist = useQuery(queries.vendorAllowlist())
    const data = allowlist.data
    const vendors = useMemo(() => data?.vendors ?? [], [data])
    const baseline = useMemo(() => (data ? draftOf(data) : NO_DRAFT), [data])
    const [edited, setEdited] = useState<AllowlistDraft | null>(null)
    const draft = edited ?? baseline
    const [selectedId, setSelectedId] = useState<string | null>(null)
    const [phoneVendorId, setPhoneVendorId] = useState<string | null>(null)
    const [vendorFilter, setVendorFilter] = useState('')
    const [filters, setFilters] = useState<ModelFilters>(NO_FILTERS)
    const [saving, setSaving] = useState(false)
    const [refreshing, setRefreshing] = useState(false)

    // Desktop: the clicked vendor, else the first visible one. Phone: only the vendor opened.
    const selected = isPhone
        ? vendors.find((vendor) => vendor.id === phoneVendorId) ?? null
        : vendors.find((vendor) => vendor.id === selectedId) ?? vendors.find((vendor) => baseline.on.has(vendor.id)) ?? vendors[0] ?? null
    const models = useQuery({ ...queries.vendorModels(selected?.id ?? ''), enabled: selected != null })

    const namesOf = useCallback(
        (vendor: string) => queryClient.getQueryData(queries.vendorModels(vendor).queryKey)?.models.map((model) => model.name),
        [queryClient]
    )
    // models.data: a vendor's model names arriving lets its changes count switch by switch
    const changes = useMemo(() => changesOf(vendors, baseline, draft, namesOf), [vendors, baseline, draft, namesOf, models.data])
    const changeCount = changes.reduce((sum, change) => sum + change.count, 0)

    const edit = (change: (current: AllowlistDraft) => AllowlistDraft) => setEdited((current) => change(current ?? baseline))

    const select = (vendorId: string) => {
        setFilters((current) => ({ ...current, query: '' }))
        if (isPhone) setPhoneVendorId(vendorId)
        else setSelectedId(vendorId)
    }

    const save = async () => {
        setSaving(true)
        try {
            const body = saveBody(draft, vendors)
            const saved = await putVendorAllowlist(body)
            queryClient.setQueryData(queries.vendorAllowlist().queryKey, saved)
            setEdited(null)
            showToast(body.length === 0
                ? 'Saved. No vendor is switched on, so every vendor stays visible to customers.'
                : `Saved. Customers see ${plural(body.length, 'vendor', 'vendors')}.`)
        } catch (error) {
            showError(error, 'The allowlist could not be saved')
        } finally {
            setSaving(false)
        }
    }

    const refreshRates = async () => {
        if (!selected) return
        const vendor = selected
        setRefreshing(true)
        try {
            const result = await refreshModelCatalog(vendor.id)
            const stored = result.vendors?.find((entry) => entry.vendor === vendor.id)?.modelsStored ?? 0
            await queryClient.invalidateQueries({ queryKey: queries.vendorModels(vendor.id).queryKey })
            showToast(stored > 0
                ? `${vendor.displayName} rates refreshed · ${plural(stored, 'model', 'models')}`
                : `No rates found for ${vendor.displayName}`)
        } catch (error) {
            showError(error, `${vendor.displayName}’s rates could not be refreshed`)
        } finally {
            setRefreshing(false)
        }
    }

    const savedTotals = modelTotals(baseline, vendors)
    const visibleCount = vendors.filter((vendor) => baseline.on.has(vendor.id)).length
    const savedBy = data?.updatedAt
        ? `Saved ${longDate(data.updatedAt)}${data.updatedBy ? ` by ${data.updatedBy}` : ''}`
        : 'Never saved: every vendor is visible'

    const status = data && (
        <>
            <StatusPill kind="ok" data-testid="allowlist-vendors">{visibleCount} of {plural(vendors.length, 'vendor', 'vendors')}</StatusPill>
            <StatusPill data-testid="allowlist-models">{savedTotals.allowed.toLocaleString('en-US')} of {plural(savedTotals.total, 'model', 'models')}</StatusPill>
            {!isPhone && <span className={styles.saveDetail} data-testid="allowlist-saved">{savedBy}</span>}
        </>
    )

    const saveBar = (
        <SaveBar
            count={changeCount}
            summary={changeSummary(changes, draft)}
            lastSaved={savedBy}
            noVendorOn={draft.on.size === 0}
            saving={saving}
            onDiscard={() => setEdited(null)}
            onSave={() => void save()}
            phone={isPhone}
        />
    )

    const modelsCard = selected && (
        <ModelsCard
            vendor={selected}
            draft={draft}
            models={models.data}
            loading={models.isPending}
            error={models.error}
            onRetry={() => void models.refetch()}
            filters={filters}
            onFilters={setFilters}
            onAllow={(model, allowed, allModels) => edit((current) => setModelAllowed(current, selected.id, model, allowed, allModels))}
            onSelectShown={(shown) => edit((current) => pickShown(current, selected.id, shown))}
            onClear={() => edit((current) => clearPicked(current, selected.id))}
            refreshing={refreshing}
            onRefresh={() => void refreshRates()}
            phone={isPhone}
        />
    )

    const vendorList = (
        <VendorListCard
            vendors={vendors}
            baseline={baseline}
            draft={draft}
            selectedId={selected?.id ?? null}
            filter={vendorFilter}
            onFilter={setVendorFilter}
            onSelect={select}
            onToggle={(vendorId, on) => edit((current) => setVendorOn(current, vendorId, on))}
            phone={isPhone}
        />
    )

    let body
    if (allowlist.isPending) {
        body = <LoadingCard label="Loading the vendor allowlist…" />
    } else if (!data) {
        body = <ErrorCard title="The vendor allowlist could not be loaded" error={allowlist.error} onRetry={() => void allowlist.refetch()} />
    } else if (isPhone) {
        body = (
            <>
                {selected ? (
                    <>
                        <PillButton label="All vendors" variant="secondary" size="sm" onClick={() => setPhoneVendorId(null)} data-testid="allowlist-back" />
                        {modelsCard}
                    </>
                ) : vendorList}
                {saveBar}
            </>
        )
    } else {
        body = (
            <>
                <div className={styles.layout}>
                    <div className={styles.columns}>
                        {vendorList}
                        {modelsCard}
                    </div>
                </div>
                {saveBar}
            </>
        )
    }

    return (
        <AdminPage
            title={isPhone && selected ? selected.displayName : 'Vendor allowlist'}
            subtitle={isPhone && selected ? 'Vendor allowlist' : data ? `${visibleCount} of ${plural(vendors.length, 'vendor', 'vendors')}` : undefined}
            width="wide"
            status={status}
            knowledge={KNOWLEDGE}
            legacy={false}
            data-testid="vendor-allowlist-page"
        >
            {body}
        </AdminPage>
    )
}
