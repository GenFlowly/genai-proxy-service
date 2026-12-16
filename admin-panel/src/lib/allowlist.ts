import type { AllowedVendor, GetVendorAllowlistResponse, VendorAllowlistEntry } from '../services/vendorAllowlistService'

/**
 * The Vendor allowlist page's unsaved state: which vendors are switched on and, per vendor, the
 * models picked. A vendor with no picked models shows every model its catalog lists, as the
 * proxy reads an empty list.
 */
export interface AllowlistDraft {
    on: ReadonlySet<string>
    picked: Readonly<Record<string, ReadonlySet<string>>>
}

const EMPTY: ReadonlySet<string> = new Set()

/**
 * The draft the stored allowlist reads as. Never saved (or saved empty) means every vendor is
 * visible, so every switch starts on.
 */
export function draftOf(data: GetVendorAllowlistResponse): AllowlistDraft {
    const on = new Set(data.vendors.filter((vendor) => !data.configured || vendor.allowed).map((vendor) => vendor.id))
    const picked: Record<string, ReadonlySet<string>> = {}
    data.vendors.forEach((vendor) => {
        if (vendor.models && vendor.models.length > 0) picked[vendor.id] = new Set(vendor.models)
    })
    return { on, picked }
}

export function pickedOf(draft: AllowlistDraft, vendor: string): ReadonlySet<string> {
    return draft.picked[vendor] ?? EMPTY
}

/** Whether customers may pick [model]: every model is allowed while none is picked. */
export function isAllowedModel(draft: AllowlistDraft, vendor: string, model: string): boolean {
    const picked = pickedOf(draft, vendor)
    return picked.size === 0 || picked.has(model)
}

/**
 * Whether turning [model] off would leave its vendor with no model, which the list can't express
 * ([allModels] is the vendor's catalog, for a vendor showing every model).
 */
export function isLastAllowed(draft: AllowlistDraft, vendor: string, model: string, allModels: string[]): boolean {
    const picked = pickedOf(draft, vendor)
    if (picked.size === 0) return allModels.length === 1 && allModels[0] === model
    return picked.size === 1 && picked.has(model)
}

function withPicked(draft: AllowlistDraft, vendor: string, models: ReadonlySet<string>): AllowlistDraft {
    const picked = { ...draft.picked }
    if (models.size === 0) delete picked[vendor]
    else picked[vendor] = models
    return { on: draft.on, picked }
}

export function setVendorOn(draft: AllowlistDraft, vendor: string, on: boolean): AllowlistDraft {
    const next = new Set(draft.on)
    if (on) next.add(vendor)
    else next.delete(vendor)
    return { on: next, picked: draft.picked }
}

/**
 * Allows or hides one model. Hiding a model while every model is allowed picks all the others
 * ([allModels] is the vendor's catalog). Hiding the last picked model does nothing: a vendor is
 * hidden with its own switch.
 */
export function setModelAllowed(draft: AllowlistDraft, vendor: string, model: string, allowed: boolean, allModels: string[]): AllowlistDraft {
    const picked = pickedOf(draft, vendor)
    if (picked.size === 0) {
        return allowed ? draft : withPicked(draft, vendor, new Set(allModels.filter((name) => name !== model)))
    }
    const next = new Set(picked)
    if (allowed) next.add(model)
    else next.delete(model)
    return next.size === 0 ? draft : withPicked(draft, vendor, next)
}

/** Select all: picks every model in [shown] (the filtered rows); from "every model", just those. */
export function pickShown(draft: AllowlistDraft, vendor: string, shown: string[]): AllowlistDraft {
    if (shown.length === 0) return draft
    return withPicked(draft, vendor, new Set([...pickedOf(draft, vendor), ...shown]))
}

/** Clear: no model picked, so customers see every model again. */
export function clearPicked(draft: AllowlistDraft, vendor: string): AllowlistDraft {
    return withPicked(draft, vendor, EMPTY)
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
    return a.size === b.size && [...a].every((value) => b.has(value))
}

/** One vendor's unsaved change: its switch, its model list, and how many switches that is. */
export interface VendorChange {
    vendor: VendorAllowlistEntry
    switched?: 'on' | 'off'
    modelsChanged: boolean
    /** Switch flips counted one each: the vendor's own and each model's. */
    count: number
}

/**
 * What [draft] changes against [baseline], vendor by vendor in the list's order. [namesOf]
 * gives a vendor's catalog models when loaded, to count model switches one by one; otherwise a
 * changed model list counts once.
 */
export function changesOf(
    vendors: VendorAllowlistEntry[],
    baseline: AllowlistDraft,
    draft: AllowlistDraft,
    namesOf: (vendor: string) => string[] | undefined,
): VendorChange[] {
    return vendors.flatMap((vendor) => {
        const wasOn = baseline.on.has(vendor.id)
        const isOn = draft.on.has(vendor.id)
        const before = pickedOf(baseline, vendor.id)
        const after = pickedOf(draft, vendor.id)
        const modelsChanged = !sameSet(before, after)
        if (wasOn === isOn && !modelsChanged) return []
        let count = wasOn === isOn ? 0 : 1
        if (modelsChanged) {
            const names = namesOf(vendor.id)
            if (names) {
                const allowedBefore = new Set(names.filter((name) => before.size === 0 || before.has(name)))
                const allowedAfter = new Set(names.filter((name) => after.size === 0 || after.has(name)))
                const flips = names.filter((name) => allowedBefore.has(name) !== allowedAfter.has(name)).length
                count += Math.max(1, flips)
            } else {
                count += 1
            }
        }
        return [{ vendor, switched: wasOn === isOn ? undefined : isOn ? 'on' : 'off', modelsChanged, count }]
    })
}

/** "OpenAI: 12 of 94 models · Groq on · Mistral off", the first few changes and how many more. */
export function changeSummary(changes: VendorChange[], draft: AllowlistDraft, shown = 3): string {
    const parts = changes.map(({ vendor, switched, modelsChanged }) => {
        if (switched === 'off') return `${vendor.displayName} hidden`
        const models = modelsChanged ? modelsText(draft, vendor) : ''
        if (switched === 'on') return models ? `${vendor.displayName} on, ${models}` : `${vendor.displayName} on`
        return `${vendor.displayName}: ${models}`
    })
    const head = parts.slice(0, shown).join(' · ')
    return parts.length > shown ? `${head} · ${parts.length - shown} more` : head
}

function modelsText(draft: AllowlistDraft, vendor: VendorAllowlistEntry): string {
    const picked = pickedOf(draft, vendor.id).size
    return picked === 0 ? 'all models' : `${picked} of ${vendor.modelCount ?? picked} models`
}

/** The vendor row's pill: "off", "All models" or "12 of 94". */
export function vendorPillText(draft: AllowlistDraft, vendor: VendorAllowlistEntry): string {
    if (!draft.on.has(vendor.id)) return 'off'
    const picked = pickedOf(draft, vendor.id).size
    return picked === 0 ? 'All models' : `${picked} of ${vendor.modelCount ?? picked}`
}

/** How many models customers can pick across the visible vendors, of how many those vendors list. */
export function modelTotals(draft: AllowlistDraft, vendors: VendorAllowlistEntry[]): { allowed: number; total: number } {
    return vendors
        .filter((vendor) => draft.on.has(vendor.id))
        .reduce((sum, vendor) => {
            const total = vendor.modelCount ?? 0
            const picked = pickedOf(draft, vendor.id).size
            return { allowed: sum.allowed + (picked === 0 ? total : Math.min(picked, total)), total: sum.total + total }
        }, { allowed: 0, total: 0 })
}

/** The PUT body: each vendor switched on, in the list's order, with its picked models. */
export function saveBody(draft: AllowlistDraft, vendors: VendorAllowlistEntry[]): AllowedVendor[] {
    return vendors
        .filter((vendor) => draft.on.has(vendor.id))
        .map((vendor) => ({ id: vendor.id, models: [...pickedOf(draft, vendor.id)] }))
}

const SNAPSHOT_SUFFIXES = [
    /-\d{8}$/, // claude-3-5-sonnet-20241022
    /-\d{4}-\d{2}-\d{2}$/, // gpt-4o-2024-08-06
    /-\d{2}-\d{4}$/, // command-r-08-2024
    /-\d{2}-\d{2}$/, // gemini-2.5-pro-preview-06-05
    /-(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/, // gpt-4-0613 (MMDD)
    /-2[3-9](0[1-9]|1[0-2])$/, // mistral-large-2411 (YYMM)
    /-0\d\d$/, // gemini-1.5-pro-002
    /@\d{8}$/, // claude-3-opus@20240229
]

/** A dated or numbered release of a model ("gpt-4o-2024-08-06"), which "Hide snapshots" hides. */
export function isSnapshot(model: string): boolean {
    return SNAPSHOT_SUFFIXES.some((pattern) => pattern.test(model))
}

/** A context window as the table shows it: "1.0M", "200k", "512". */
export function contextText(tokens: number | null | undefined): string {
    if (tokens == null || !Number.isFinite(tokens) || tokens <= 0) return '—'
    if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
    if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`
    return String(tokens)
}

/** Only an absolute https URL may become the rate card link. */
export function safePricingUrl(url: string | null | undefined): string | null {
    if (!url) return null
    try {
        const parsed = new URL(url)
        return parsed.protocol === 'https:' && !parsed.username && !parsed.password ? parsed.href : null
    } catch {
        return null
    }
}
