import { useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { queries } from '../../api/queries'
import { LEGACY_BY_CATALOG_ID } from '../../constants/vendors'
import { useVendorDisplayNames } from '../../lib/vendorNames'
import type { TryItModel } from '../../lib/useAgentTestRuns'
import styles from './TryItModelPicker.module.css'

/** One vendor Try it can run on, with the models it offers. */
export interface TryItVendor {
    /** The vendor id a generate request names (OPENAI, or a provider's catalog id). */
    aiVendor: string
    label: string
    models: string[]
}

const STORAGE_KEY = 'adminTryItModel'

function remembered(): TryItModel | null {
    try {
        const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as TryItModel | null
        return parsed?.aiVendor && parsed.model ? parsed : null
    } catch {
        return null
    }
}

function remember(model: TryItModel): void {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(model))
    } catch {
        // A blocked storage only loses the pick for the next visit
    }
}

/**
 * What Try it can run on: the admin account runs on the platform's LLM keys, so every vendor
 * with a key that serves (active or retiring), with the provider catalog's models, or only the
 * models its keys are locked to when every one of them is locked.
 */
export function useTryItVendors(): TryItVendor[] {
    const keysQuery = useQuery(queries.systemApiKeys('LLM'))
    const catalogQuery = useQuery(queries.providerCatalog())
    const displayName = useVendorDisplayNames()
    return useMemo(() => {
        const groups = keysQuery.data?.kinds.flatMap((group) => group.vendors) ?? []
        return groups.flatMap((group) => {
            const serving = group.keys.filter((key) => key.status === 'ACTIVE' || key.status === 'RETIRING')
            if (serving.length === 0) return []
            const locked = [...new Set(serving.map((key) => key.lockedModel).filter((model): model is string => !!model))]
            const catalog = catalogQuery.data?.providers.find((provider) => provider.id === group.aiVendor)?.models.map((m) => m.name) ?? []
            const models = locked.length === serving.length ? locked : [...new Set([...locked, ...catalog])]
            if (models.length === 0) return []
            return [{ aiVendor: LEGACY_BY_CATALOG_ID[group.aiVendor] ?? group.aiVendor, label: displayName(group.aiVendor), models }]
        })
    }, [keysQuery.data, catalogQuery.data, displayName])
}

/** The model Try it runs on: the last one picked when it is still offered, else the first offered. */
export function useTryItModel(vendors: TryItVendor[]): [TryItModel | undefined, (model: TryItModel) => void] {
    const [picked, setPicked] = useState<TryItModel | null>(remembered)
    const shown = useMemo(() => {
        const match = picked && vendors.find((vendor) => vendor.aiVendor === picked.aiVendor && vendor.models.includes(picked.model))
        if (match && picked) return picked
        const first = vendors[0]
        return first ? { aiVendor: first.aiVendor, model: first.models[0] } : undefined
    }, [picked, vendors])
    useEffect(() => {
        if (picked) remember(picked)
    }, [picked])
    return [shown, setPicked]
}

interface TryItModelPickerProps {
    vendors: TryItVendor[]
    value: TryItModel | undefined
    onChange: (model: TryItModel) => void
}

/** "Runs on" a vendor and model, above the Try it pane: the model the agent's "Platform default" steps use. */
export default function TryItModelPicker({ vendors, value, onChange }: TryItModelPickerProps) {
    if (vendors.length === 0) return null
    const vendor = vendors.find((candidate) => candidate.aiVendor === value?.aiVendor) ?? vendors[0]
    return (
        <div className={styles.picker} data-testid="try-it-model">
            <span className={styles.label}>Runs on</span>
            <select
                className={styles.select}
                aria-label="Vendor"
                value={vendor.aiVendor}
                onChange={(event) => {
                    const next = vendors.find((candidate) => candidate.aiVendor === event.target.value)
                    if (next) onChange({ aiVendor: next.aiVendor, model: next.models[0] })
                }}
                data-testid="try-it-vendor"
            >
                {vendors.map((candidate) => (
                    <option key={candidate.aiVendor} value={candidate.aiVendor}>{candidate.label}</option>
                ))}
            </select>
            <select
                className={styles.select}
                aria-label="Model"
                value={value?.model ?? vendor.models[0]}
                onChange={(event) => onChange({ aiVendor: vendor.aiVendor, model: event.target.value })}
                data-testid="try-it-model-select"
            >
                {vendor.models.map((model) => (
                    <option key={model} value={model}>{model}</option>
                ))}
            </select>
        </div>
    )
}
