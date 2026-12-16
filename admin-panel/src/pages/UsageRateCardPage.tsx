import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { queries } from '../api/queries'
import { UsageRateCardCategory, putUsageRateCardEntry } from '../services/usageRateCardService'
import AdminPage from '../shell/AdminPage'
import { useToast } from '../shell/ToastContext'

// The rate keys this category's UsageSummaryService read path actually looks
// up (by dim3 — searchDepth; see genai-proxy-server's
// UsageSummaryService.getWebSearchUsage). Rows with no saved rate yet default
// to $0 here until an admin sets one.
//
// Vector DB deliberately has no rate card: Zilliz bills by data size/compute
// units on the customer's own cluster, not per operation call, so there's no
// per-unit USD figure that would mean anything — see
// UsageSummaryService.getVectorDbUsage, which returns raw op counts only.
const CATEGORY_RATE_KEYS: Record<UsageRateCardCategory, string[]> = {
    web_search: ['basic', 'advanced'],
}

const CATEGORY_LABELS: Record<UsageRateCardCategory, string> = {
    web_search: 'Web Search (USD per credit)',
}

const KNOWLEDGE = [
    {
        title: 'What these rates do',
        text: 'Per-unit USD rates for the Cost and Usage categories with no real vendor bill to read (Tavily search credits). Customers see the result as an estimate.',
    },
    {
        title: 'Priced at read time',
        text: 'Editing a rate changes what every past date range shows the next time a customer loads the page, not just new usage.',
    },
    {
        title: 'Vector DB',
        text: 'Has no rate card. Zilliz bills by data size and compute, not per operation, so its Cost and Usage page shows raw operation counts only.',
    },
]

const rateMapKey = (category: UsageRateCardCategory, rateKey: string) => `${category}#${rateKey}`

/**
 * Admin rates for the Cost and Usage category with no real per-request
 * vendor price exposed to us — Web Search credits (Tavily). Customers never
 * see a real bill for these; the numbers here are read-time multipliers
 * UsageSummaryService applies to raw credit counts, producing an estimate
 * the UI labels "Estimated cost". Editing a rate re-prices every past date
 * range on its next read — this is acceptable for an estimate, but is a
 * real, immediate effect.
 */
export default function UsageRateCardPage() {
    const queryClient = useQueryClient()
    const { showToast, showError } = useToast()
    const { data, isPending } = useQuery(queries.usageRateCard())
    const [rates, setRates] = useState<Record<string, number>>({})
    const [savingKey, setSavingKey] = useState<string | null>(null)

    // A fresh read resets the fields to the stored rates
    useEffect(() => {
        if (!data) return
        const next: Record<string, number> = {}
        data.rates.forEach((entry) => {
            next[rateMapKey(entry.category, entry.rateKey)] = entry.usdRate
        })
        setRates(next)
    }, [data])

    const handleChange = (category: UsageRateCardCategory, rateKey: string, value: string) => {
        const parsed = Number(value)
        setRates((prev) => ({ ...prev, [rateMapKey(category, rateKey)]: Number.isFinite(parsed) ? parsed : 0 }))
    }

    const handleSave = async (category: UsageRateCardCategory, rateKey: string) => {
        const key = rateMapKey(category, rateKey)
        setSavingKey(key)
        try {
            await putUsageRateCardEntry({ category, rateKey, usdRate: rates[key] ?? 0 })
            showToast(`Saved ${category} / ${rateKey}.`)
            await queryClient.invalidateQueries({ queryKey: queries.usageRateCard().queryKey })
        } catch (e) {
            showError(e, 'Failed to save rate')
        } finally {
            setSavingKey(null)
        }
    }

    return (
        <AdminPage title="Cost and Usage Rate Card" knowledge={KNOWLEDGE} data-testid="usage-rate-card-page">
            {isPending ? (
                <p className="page-description">Loading…</p>
            ) : !data ? (
                <p className="page-description">The rate card could not be loaded.</p>
            ) : (
                (Object.keys(CATEGORY_RATE_KEYS) as UsageRateCardCategory[]).map((category) => (
                    <div key={category} style={{ marginBottom: '2rem' }}>
                        <h3>{CATEGORY_LABELS[category]}</h3>
                        <div className="vendor-list">
                            {CATEGORY_RATE_KEYS[category].map((rateKey) => {
                                const key = rateMapKey(category, rateKey)
                                return (
                                    <div
                                        key={key}
                                        className="vendor-card"
                                        style={{
                                            display: 'flex',
                                            alignItems: 'center',
                                            gap: '0.75rem',
                                            padding: '0.6rem 0.9rem',
                                        }}
                                    >
                                        <code style={{ minWidth: '6rem' }}>{rateKey}</code>
                                        <span style={{ opacity: 0.7 }}>$</span>
                                        <input
                                            type="number"
                                            step="0.0001"
                                            min="0"
                                            value={rates[key] ?? 0}
                                            onChange={(e) => handleChange(category, rateKey, e.target.value)}
                                            style={{ width: '8rem' }}
                                            data-testid={`usage-rate-${key}`}
                                        />
                                        <button
                                            className="primary"
                                            onClick={() => void handleSave(category, rateKey)}
                                            disabled={savingKey === key}
                                        >
                                            {savingKey === key ? 'Saving…' : 'Save'}
                                        </button>
                                    </div>
                                )
                            })}
                        </div>
                    </div>
                ))
            )}
        </AdminPage>
    )
}
