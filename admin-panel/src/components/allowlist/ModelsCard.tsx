import { ReactNode } from 'react'
import { Icon, MenuSearchField, PillButton, SettingsCard, StatusPill, Switch } from '@genflowly/component-library'
import { ICONS } from '../../constants/icons'
import {
    AllowlistDraft,
    contextText,
    isAllowedModel,
    isLastAllowed,
    isSnapshot,
    pickedOf,
    safePricingUrl,
} from '../../lib/allowlist'
import { dateTime, usd } from '../../lib/format'
import type { VendorAllowlistEntry, VendorCatalogModel, VendorCatalogModelsResponse } from '../../services/vendorAllowlistService'
import { errorToastText } from '../../shell/ToastContext'
import table from '../AdminTable.module.css'
import styles from './allowlist.module.css'

/** The models table's filters, kept by the page so they stay as the admin moves between vendors. */
export interface ModelFilters {
    query: string
    onlySelected: boolean
    hideSnapshots: boolean
}

interface ModelsCardProps {
    vendor: VendorAllowlistEntry
    draft: AllowlistDraft
    models: VendorCatalogModelsResponse | undefined
    loading: boolean
    error: unknown
    onRetry: () => void
    filters: ModelFilters
    onFilters: (filters: ModelFilters) => void
    onAllow: (model: string, allowed: boolean, allModels: string[]) => void
    onSelectShown: (shown: string[]) => void
    onClear: () => void
    refreshing: boolean
    onRefresh: () => void
    /** 📱 A screen of its own: the filters above the card, a row per model. */
    phone?: boolean
}

function price(value: number | null | undefined): string {
    return value == null ? '—' : usd(value)
}

function shortPrice(value: number | null | undefined): string {
    if (value == null) return '—'
    return Number.isInteger(value) ? `$${value}` : usd(value)
}

function capabilities(model: VendorCatalogModel): { label: string; on: boolean }[] {
    return [
        { label: 'Tools', on: model.supportsTools },
        { label: 'Vision', on: model.supportsVision },
        { label: 'PDF', on: model.supportsPdfInput },
    ]
}

/**
 * One vendor's catalog models: capabilities, context and the rates the model catalog charges,
 * with an Allowed switch each. Filter by name, show only the allowed ones, hide dated snapshots,
 * pick every shown model or clear the list. The header refreshes this vendor's rates and opens
 * its own price page.
 */
export default function ModelsCard({
    vendor,
    draft,
    models,
    loading,
    error,
    onRetry,
    filters,
    onFilters,
    onAllow,
    onSelectShown,
    onClear,
    refreshing,
    onRefresh,
    phone = false,
}: ModelsCardProps) {
    const vendorOn = draft.on.has(vendor.id)
    const all = models?.models ?? []
    const allNames = all.map((model) => model.name)
    const picked = pickedOf(draft, vendor.id)
    const total = models ? all.length : vendor.modelCount ?? 0
    const q = filters.query.trim().toLowerCase()
    const shown = all.filter((model) =>
        (!q || model.name.toLowerCase().includes(q)) &&
        (!filters.onlySelected || isAllowedModel(draft, vendor.id, model.name)) &&
        (!filters.hideSnapshots || !isSnapshot(model.name))
    )
    const pricingUrl = safePricingUrl(vendor.pricingUrl)
    const countPill = picked.size === 0 ? 'All models' : `${picked.size} of ${total} allowed`

    const set = (change: Partial<ModelFilters>) => onFilters({ ...filters, ...change })

    const refreshButton = (
        <PillButton
            label={refreshing ? 'Refreshing…' : 'Refresh rates'}
            icon={ICONS.REFRESH}
            iconSize={12}
            variant="secondary"
            size="sm"
            disabled={refreshing}
            onClick={onRefresh}
            data-testid="refresh-rates"
        />
    )
    const rateCard = pricingUrl && (
        <a className={styles.rateCard} href={pricingUrl} target="_blank" rel="noopener noreferrer" data-testid="rate-card-link">
            <Icon src={ICONS.LINK} size={12} />
            {vendor.displayName} rate card
        </a>
    )

    const filterField = (
        <MenuSearchField
            value={filters.query}
            onChange={(query) => set({ query })}
            placeholder={phone ? 'Filter models' : `Filter ${vendor.displayName} models`}
            clearLabel="Clear filter"
            variant={phone ? 'menu' : 'sidebar'}
            data-testid="model-filter"
        />
    )
    const segment = (
        <div className={styles.segment} role="group" aria-label="Which models">
            <button type="button" className={styles.segmentOption} aria-pressed={!filters.onlySelected} onClick={() => set({ onlySelected: false })} data-testid="models-all">
                All models
            </button>
            <button type="button" className={styles.segmentOption} aria-pressed={filters.onlySelected} onClick={() => set({ onlySelected: true })} data-testid="models-only-selected">
                Only selected
            </button>
        </div>
    )
    const snapshots = (
        <span className={`${styles.filterChip} ${filters.hideSnapshots ? styles.on : ''}`}>
            <Switch checked={filters.hideSnapshots} onChange={(hideSnapshots) => set({ hideSnapshots })} label="Hide snapshots" data-testid="hide-snapshots" />
            Hide snapshots
        </span>
    )
    const bulk = (
        <>
            <PillButton
                label="Select all"
                variant="secondary"
                size="sm"
                disabled={!vendorOn || shown.length === 0}
                onClick={() => onSelectShown(shown.map((model) => model.name))}
                data-testid="models-select-all"
            />
            <PillButton label="Clear" variant="secondary" size="sm" disabled={!vendorOn || picked.size === 0} onClick={onClear} data-testid="models-clear" />
        </>
    )

    const allowSwitch = (model: VendorCatalogModel) => {
        const allowed = isAllowedModel(draft, vendor.id, model.name)
        const last = isLastAllowed(draft, vendor.id, model.name, allNames)
        return (
            <Switch
                checked={allowed}
                onChange={(checked) => onAllow(model.name, checked, allNames)}
                label={last ? `${model.name} is the only model left; switch the vendor off to hide it` : `Allow ${model.name}`}
                disabled={!vendorOn || last}
                data-testid={`model-switch-${model.name}`}
            />
        )
    }

    const ratesNote = models && (models.ratesAsOf
        ? `Rates as of ${dateTime(models.ratesAsOf)} from the model catalog. Refresh rates pulls this vendor’s prices again.`
        : 'The model catalog holds no rates for this vendor yet; these are the provider catalog’s. Refresh rates stores them.')

    let body: ReactNode
    if (loading) {
        body = <p className={styles.empty} role="status" data-testid="models-loading">Loading {vendor.displayName} models…</p>
    } else if (!models) {
        body = (
            <div className={styles.loadError} data-testid="models-error">
                <span>{vendor.displayName}’s models could not be loaded. {errorToastText(error)}</span>
                <PillButton label="Try again" variant="secondary" size="sm" onClick={onRetry} data-testid="models-retry" />
            </div>
        )
    }

    const hiddenNote = !vendorOn && (
        <p className={styles.hiddenNote} data-testid="vendor-hidden-note">
            {vendor.displayName} is hidden: customers see none of its models. Switch it on to pick them.
        </p>
    )
    const emptyText = all.length === 0 ? 'The catalog lists no chat models for this vendor.' : 'No models match these filters.'

    const pills = (
        <>
            {vendor.native && <StatusPill kind="locked">native</StatusPill>}
            <StatusPill kind={picked.size === 0 ? 'neutral' : 'ok'} data-testid="models-count">{phone && picked.size > 0 ? `${picked.size} of ${total}` : countPill}</StatusPill>
        </>
    )

    if (phone) {
        return (
            <>
                <div className={styles.phoneTools}>
                    {filterField}
                    <div className={styles.phoneToolRow}>{segment}{snapshots}{bulk}</div>
                </div>
                <SettingsCard title={vendor.displayName} icon={ICONS.MODELS} pills={pills} flush data-testid="models-card">
                    <div className={styles.phoneButtons}>
                        {refreshButton}
                        {rateCard}
                    </div>
                    {ratesNote && <div className={styles.phoneRates} data-testid="rates-note">{ratesNote}</div>}
                    {hiddenNote}
                    {body ?? (
                        <div className={styles.phoneRows} data-testid="models-rows">
                            {shown.map((model) => {
                                const allowed = isAllowedModel(draft, vendor.id, model.name)
                                const caps = capabilities(model).filter((cap) => cap.on).map((cap) => cap.label)
                                const detail = [
                                    ...caps,
                                    contextText(model.maxInputTokens),
                                    `${shortPrice(model.inputCostPerMTok)} / ${shortPrice(model.outputCostPerMTok)} per M`,
                                ].join(' · ')
                                return (
                                    <div key={model.name} className={`${styles.phoneRow} ${allowed ? '' : styles.off}`} data-testid={`model-row-${model.name}`}>
                                        <div className={styles.phoneRowText}>
                                            <span className={`${styles.phoneRowTitle} ${styles.mono}`}>{model.name}</span>
                                            <span className={styles.phoneRowDetail}>{detail}</span>
                                        </div>
                                        {allowSwitch(model)}
                                    </div>
                                )
                            })}
                            {shown.length === 0 && <p className={styles.empty}>{emptyText}</p>}
                        </div>
                    )}
                </SettingsCard>
            </>
        )
    }

    return (
        <SettingsCard
            title={vendor.displayName}
            icon={ICONS.MODELS}
            pills={pills}
            hint={<span className={styles.headButtons}>{refreshButton}{rateCard}</span>}
            flush
            data-testid="models-card"
        >
            <div className={styles.toolbar}>
                <div className={styles.toolbarFilter}>{filterField}</div>
                {segment}
                <span className={styles.spacer} />
                {snapshots}
                {bulk}
            </div>
            {hiddenNote}
            {body ?? (
                <>
                    <div className={table.scroll}>
                        <table className={table.table} data-testid="models-table">
                            <thead>
                                <tr>
                                    <th>Model</th>
                                    <th>Capabilities</th>
                                    <th className={table.num}>Context</th>
                                    <th className={table.num}>$ / M in</th>
                                    <th className={table.num}>$ / M out</th>
                                    <th className={table.num}>Allowed</th>
                                </tr>
                            </thead>
                            <tbody>
                                {shown.map((model) => (
                                    <tr
                                        key={model.name}
                                        className={isAllowedModel(draft, vendor.id, model.name) ? undefined : styles.rowOff}
                                        data-testid={`model-row-${model.name}`}
                                    >
                                        <td>
                                            <span className={table.mono}>{model.name}</span>
                                            {isSnapshot(model.name) && <span className={`${styles.cap} ${styles.snapshot}`}>snapshot</span>}
                                        </td>
                                        <td>
                                            <span className={styles.caps}>
                                                {capabilities(model).map((cap) => (
                                                    <span key={cap.label} className={`${styles.cap} ${cap.on ? '' : styles.capOff}`}>{cap.label}</span>
                                                ))}
                                            </span>
                                        </td>
                                        <td className={table.num}>{contextText(model.maxInputTokens)}</td>
                                        <td className={table.num}>{price(model.inputCostPerMTok)}</td>
                                        <td className={table.num}>{price(model.outputCostPerMTok)}</td>
                                        <td className={table.num}>{allowSwitch(model)}</td>
                                    </tr>
                                ))}
                                {shown.length === 0 && (
                                    <tr>
                                        <td colSpan={6} className={table.muted}>{emptyText}</td>
                                    </tr>
                                )}
                            </tbody>
                        </table>
                    </div>
                    {ratesNote && <p className={styles.ratesNote} data-testid="rates-note">{ratesNote}</p>}
                </>
            )}
        </SettingsCard>
    )
}
