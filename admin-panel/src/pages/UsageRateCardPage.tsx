import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { InputTextWithHint, PillButton, SettingsCard, SettingsRow, StatusPill } from '@genflowly/component-library'
import type { KnowledgeItem } from '@genflowly/component-library'
import { queries } from '../api/queries'
import { ICONS } from '../constants/icons'
import { UsageRateCardCategory, putUsageRateCardEntry } from '../services/usageRateCardService'
import { ErrorCard, LoadingCard } from '../components/LoadState'
import AdminPage from '../shell/AdminPage'
import { useShell } from '../shell/ShellContext'
import { useToast } from '../shell/ToastContext'
import styles from './UsageRateCardPage.module.css'

interface RateRow {
    rateKey: string
    label: string
    /** What one call costs in the category's unit. */
    unit: string
}

interface Category {
    category: UsageRateCardCategory
    title: string
    unit: string
    source: string
    /**
     * The rate keys the proxy's read path looks up (UsageSummaryService, by search depth). A key
     * with no saved rate reads as $0 until an admin sets one.
     */
    rates: RateRow[]
}

/**
 * Categories priced at read time. Vector DB has none on purpose: Zilliz bills by data size and
 * compute on the customer's own cluster, so there is no per-operation figure that would mean
 * anything (its usage page shows raw operation counts).
 */
const CATEGORIES: Category[] = [
    {
        category: 'web_search',
        title: 'Web search',
        unit: 'USD per credit',
        source: 'Tavily credits',
        rates: [
            { rateKey: 'basic', label: 'Basic search', unit: 'One credit per call' },
            { rateKey: 'advanced', label: 'Advanced search', unit: 'Two credits per call' },
        ],
    },
]

const KNOWLEDGE: KnowledgeItem[] = [
    {
        title: 'What these rates do',
        text: 'Web search credits have no vendor bill we can read, so each credit is priced here. Customers see the result as an estimate.',
    },
    {
        title: 'Priced at read time',
        text: 'Changing a rate re-prices every past date range the next time anyone opens Cost and Usage, not only new usage.',
    },
    {
        title: 'Vector DB',
        text: 'Has no rate card. Zilliz bills by storage and compute, so its page shows operation counts only.',
    },
]

const rateId = (category: UsageRateCardCategory, rateKey: string) => `${category}#${rateKey}`

/** A stored rate as the field shows it: four decimals when that is exact, else every digit. */
function shownRate(usdRate: number): string {
    const tenThousandths = usdRate * 10_000
    return Math.abs(tenThousandths - Math.round(tenThousandths)) < 1e-6 ? usdRate.toFixed(4) : String(usdRate)
}

/** A typed rate: a finite, non-negative number, else null. */
function parsedRate(text: string): number | null {
    if (text.trim() === '') return null
    const value = Number(text)
    return Number.isFinite(value) && value >= 0 ? value : null
}

/**
 * Admin rates for the usage priced at read time: the multipliers UsageSummaryService applies to
 * raw counts, which customers see as "Estimated cost". LLM and embedding usage is priced at write
 * time from the model catalog, so it has nothing to set here.
 */
export default function UsageRateCardPage() {
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const { isPhone } = useShell()
    const { showToast, showError } = useToast()
    const rateCard = useQuery(queries.usageRateCard())
    const [stored, setStored] = useState<Record<string, number>>({})
    const [typed, setTyped] = useState<Record<string, string>>({})
    const [savingId, setSavingId] = useState<string | null>(null)

    // A fresh read resets the fields to the stored rates
    useEffect(() => {
        if (!rateCard.data) return
        const next: Record<string, number> = {}
        rateCard.data.rates.forEach((entry) => {
            next[rateId(entry.category, entry.rateKey)] = entry.usdRate
        })
        setStored(next)
        setTyped(Object.fromEntries(Object.entries(next).map(([id, rate]) => [id, shownRate(rate)])))
    }, [rateCard.data])

    const textOf = (id: string) => typed[id] ?? shownRate(stored[id] ?? 0)

    const save = async (category: Category, rate: RateRow) => {
        const id = rateId(category.category, rate.rateKey)
        const usdRate = parsedRate(textOf(id))
        if (usdRate == null) return
        setSavingId(id)
        try {
            await putUsageRateCardEntry({ category: category.category, rateKey: rate.rateKey, usdRate })
            showToast(`${rate.label} saved at $${shownRate(usdRate)} per credit`)
            await queryClient.invalidateQueries({ queryKey: queries.usageRateCard().queryKey })
        } catch (e) {
            showError(e, 'Failed to save the rate')
        } finally {
            setSavingId(null)
        }
    }

    const rateCount = CATEGORIES.reduce((count, category) => count + category.rates.length, 0)

    return (
        <AdminPage
            title="Usage rate card"
            subtitle={`Web search · ${rateCount} rates`}
            status={<StatusPill kind="locked">{rateCount} rates</StatusPill>}
            knowledge={KNOWLEDGE}
            legacy={false}
            data-testid="usage-rate-card-page"
        >
            {rateCard.isPending ? (
                <LoadingCard label="Loading the rate card…" />
            ) : rateCard.isError && !rateCard.data ? (
                <ErrorCard title="The rate card could not be loaded" error={rateCard.error} onRetry={() => void rateCard.refetch()} />
            ) : (
                CATEGORIES.map((category) => (
                    <SettingsCard
                        key={category.category}
                        title={category.title}
                        icon={ICONS.TOKENS}
                        pills={<StatusPill>{category.unit}</StatusPill>}
                        hint={isPhone ? undefined : category.source}
                        data-testid={`rate-card-${category.category}`}
                    >
                        {category.rates.map((rate) => {
                            const id = rateId(category.category, rate.rateKey)
                            const text = textOf(id)
                            const value = parsedRate(text)
                            const unchanged = value != null && Math.abs(value - (stored[id] ?? 0)) < 1e-12
                            const saving = savingId === id
                            return (
                                <SettingsRow
                                    key={id}
                                    label={rate.label}
                                    description={isPhone ? rate.unit : <>Rate key <span className={styles.mono}>{rate.rateKey}</span> · {rate.unit.toLowerCase()}</>}
                                    action={(
                                        <div className={styles.edit}>
                                            <InputTextWithHint
                                                hint="$"
                                                type="text"
                                                value={text}
                                                onChange={(event) => setTyped((current) => ({ ...current, [id]: event.target.value }))}
                                                disabled={saving}
                                                className={styles.field}
                                                data-testid={`usage-rate-${id}`}
                                            />
                                            <PillButton
                                                label={saving ? 'Saving…' : 'Save'}
                                                variant="secondary"
                                                size="sm"
                                                disabled={saving || value == null || unchanged}
                                                onClick={() => void save(category, rate)}
                                                data-testid={`usage-rate-save-${id}`}
                                            />
                                        </div>
                                    )}
                                    data-testid={`usage-rate-row-${id}`}
                                />
                            )
                        })}
                    </SettingsCard>
                ))
            )}
            <SettingsCard
                title="LLM and embedding models"
                pills={<StatusPill kind="locked">{isPhone ? 'From the catalog' : 'From the model catalog'}</StatusPill>}
                data-testid="rate-card-catalog"
            >
                <SettingsRow
                    label={isPhone ? 'Priced at write time' : "Priced at write time from each model's catalog rates"}
                    description={isPhone
                        ? 'Refresh the catalog from Maintenance when a vendor changes prices.'
                        : 'Nothing to set here. Refresh the catalog from Maintenance when a vendor changes prices.'}
                    action={isPhone ? undefined : (
                        <PillButton label="Open Maintenance" variant="secondary" size="sm" onClick={() => navigate('/maintenance')} data-testid="open-maintenance" />
                    )}
                />
            </SettingsCard>
        </AdminPage>
    )
}
