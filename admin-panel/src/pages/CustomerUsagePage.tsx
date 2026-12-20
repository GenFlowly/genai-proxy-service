import { useMemo, useState } from 'react'
import { useParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import {
    BarChart,
    bucketDailySeries,
    DateRange,
    DateRangePicker,
    formatCompactCount,
    Grid,
    GridCol,
    PillButton,
    SettingsCard,
    StatTile,
    StatusPill,
} from '@genflowly/component-library'
import { queries } from '../api/queries'
import { ICONS } from '../constants/icons'
import { AdminCustomer, AdminCustomerUsageResponse } from '../models/customers.models'
import { downloadCustomerUsageCsv } from '../services/customersService'
import { classLabel, customerName, isCapped, isPaygoOn } from '../lib/customers'
import { saveFile, usageCsvName } from '../lib/download'
import { addUtcDays, chartUsd, longDate, plural, usd, utcDateText, utcDaysBetween, utcToday } from '../lib/format'
import { useVendorDisplayNames } from '../lib/vendorNames'
import { ClassChip, TierChip } from '../components/Chips'
import { EmptyCard, ErrorCard, LoadingCard } from '../components/LoadState'
import CustomerDock from '../components/customers/CustomerDock'
import { EmbeddingUsageCard, LlmUsageCard, VectorDbUsageCard, WebSearchUsageCard } from '../components/customers/UsageTables'
import AdminPage from '../shell/AdminPage'
import { useShell } from '../shell/ShellContext'
import { useToast } from '../shell/ToastContext'
import styles from './CustomerUsagePage.module.css'

/** The proxy's longest window (CustomerUsageAdminService.MAX_DAYS). */
const MAX_DAYS = 90
const DEFAULT_DAYS = 30

const PRESETS = [
    { id: '7d', label: '7 days', days: 7 },
    { id: '30d', label: '30 days', days: 30 },
    { id: '90d', label: '90 days', days: 90 },
]

const trailing = (days: number): DateRange => {
    const to = utcToday()
    return { from: addUtcDays(to, -(days - 1)), to }
}

/** Whether a window has nothing in it: no row in any category. */
const isEmpty = (usage: AdminCustomerUsageResponse) =>
    usage.llm.length === 0 && usage.embeddings.length === 0 && usage.webSearch.length === 0 && usage.vectorDb.length === 0

/** The FREE cap state beside the date range: reached, or today against the daily cap; none while PAYGO is off. */
function capPill(customer: AdminCustomer, paygoOn: boolean) {
    const usage = customer.usage
    if (!usage || !paygoOn || !isCapped(customer)) return null
    if (usage.limitReached) {
        return <StatusPill kind="warn" data-testid="usage-cap-state">FREE cap reached · {usd(usage.usdToday)} of {usd(usage.caps.usdPerDay)} today · resets {utcDateText(usage.resetsAt.slice(0, 10))} 00:00 UTC</StatusPill>
    }
    return <StatusPill data-testid="usage-cap-state">{usd(usage.usdToday)} of {usd(usage.caps.usdPerDay)} today</StatusPill>
}

/**
 * One customer's usage (Customers › a customer): the date range (7, 30 or 90 UTC days, or any
 * window up to 90), tiles per kind, usage by day, the LLM table with every bucket the vendor
 * reports, embeddings, web search as an estimate, and vector DB operation counts. Export CSV
 * downloads the same window through the Bearer header.
 */
export default function CustomerUsagePage() {
    const { customerId = '' } = useParams()
    const { isPhone } = useShell()
    const { showToast, showError } = useToast()
    const vendorName = useVendorDisplayNames()
    const [range, setRange] = useState<DateRange>(() => trailing(DEFAULT_DAYS))
    const [exporting, setExporting] = useState(false)

    const days = utcDaysBetween(range.from, range.to)
    const rangeOk = days >= 1 && days <= MAX_DAYS
    const customerQuery = useQuery({ ...queries.customer(customerId), enabled: customerId !== '' })
    const usageQuery = useQuery({ ...queries.customerUsage(customerId, range.from, range.to), enabled: customerId !== '' && rangeOk })
    const paygoOn = isPaygoOn(useQuery(queries.paygoLimits()).data)
    const customer = customerQuery.data ?? null
    const usage = usageQuery.data
    const name = customer ? customerName(customer) : customerId

    const series = useMemo(() => {
        const perDay = new Map<string, { value: number; count: number }>()
        for (const day of usage?.byDay ?? []) {
            const current = perDay.get(day.date) ?? { value: 0, count: 0 }
            perDay.set(day.date, {
                value: current.value + (day.costUsd ?? 0),
                count: current.count + (day.category === 'llm' ? day.count : 0),
            })
        }
        const points = [...perDay.entries()].map(([date, total]) => ({ date, ...total }))
        return bucketDailySeries(points, range.from, range.to)
    }, [usage, range])
    const peak = series.buckets.reduce<(typeof series.buckets)[number] | null>((best, bucket) => (!best || bucket.value > best.value ? bucket : best), null)

    const exportCsv = async () => {
        if (!rangeOk) return
        setExporting(true)
        try {
            const blob = await downloadCustomerUsageCsv(customerId, range.from, range.to)
            saveFile(blob, usageCsvName(customerId, range.from, range.to))
            showToast(`Usage exported · ${utcDateText(range.from)} to ${utcDateText(range.to)}`)
        } catch (error) {
            showError(error, 'The export failed')
        } finally {
            setExporting(false)
        }
    }

    const exportButton = (size: 'sm' | 'lg') => (
        <PillButton
            label={exporting ? 'Exporting…' : 'Export CSV'}
            icon={ICONS.SAVE}
            iconSize={12}
            variant="secondary"
            size={size}
            disabled={exporting || !rangeOk}
            onClick={() => void exportCsv()}
            className={size === 'lg' ? styles.block : undefined}
            data-testid="usage-export"
        />
    )

    const status = (
        <>
            {customer && <ClassChip accountClass={customer.accountClass} />}
            {customer?.accountClass === 'PAYGO' && <TierChip tier={customer.tier ?? 'FREE'} />}
            <StatusPill kind="locked"><span className={styles.mono}>{customerId}</span></StatusPill>
            {!isPhone && <span className={styles.headActions}>{exportButton('sm')}</span>}
        </>
    )

    const toolbar = (
        <SettingsCard aria-label="Date range" data-testid="usage-range">
            <div className={styles.toolbar}>
                <DateRangePicker
                    value={range}
                    onChange={setRange}
                    presets={PRESETS}
                    maxDate={utcToday()}
                    presetsAriaLabel="Date range"
                    variant="toolbar"
                    className={styles.picker}
                    data-testid="usage-range-picker"
                />
                {customer && capPill(customer, paygoOn)}
            </div>
            <div className={styles.facts}>
                {customer?.username && <span>Username <span className={styles.mono}>{customer.username}</span></span>}
                {customer?.createdAt && <span>Signed up {longDate(customer.createdAt)}</span>}
                <span className={styles.spacer} />
                <span>UTC days · dollars from the model catalog and the rate card</span>
            </div>
            {!rangeOk && (
                <p className={styles.rangeError} role="alert" data-testid="usage-range-error">
                    Pick at most {MAX_DAYS} days; this range has {days}.
                </p>
            )}
        </SettingsCard>
    )

    let body
    if (!rangeOk) {
        body = null
    } else if (usageQuery.isPending) {
        body = <LoadingCard label="Loading usage…" />
    } else if (!usage) {
        body = <ErrorCard title="The usage could not be loaded" error={usageQuery.error} onRetry={() => void usageQuery.refetch()} />
    } else {
        const { totals } = usage
        const vendors = new Set(usage.llm.map((row) => row.vendor)).size
        const tiles = [
            { key: 'total', label: 'Total spent', value: usd(totals.costUsd), sub: `${plural(days, 'day', 'days')}` },
            { key: 'llm', label: 'LLM', value: usd(totals.llmCostUsd), sub: `${plural(totals.llmRequests, 'request', 'requests')} · ${plural(vendors, 'vendor', 'vendors')}` },
            { key: 'embeddings', label: 'Embeddings', value: usd(totals.embeddingCostUsd), sub: `${plural(totals.embeddingCalls, 'call', 'calls')} · ${formatCompactCount(totals.embeddingTokens)} tokens` },
            { key: 'web', label: 'Web search', value: usd(totals.webSearchCostUsd), sub: `estimate · ${plural(totals.webSearches, 'search', 'searches')}` },
            { key: 'vector', label: 'Vector DB', value: totals.vectorDbOperations.toLocaleString('en-US'), sub: 'calls · no dollar figure' },
        ]
        const points = series.buckets.map((bucket) => ({
            key: bucket.start,
            value: bucket.value,
            axisLabel: utcDateText(bucket.start),
            tooltipTitle: series.bucket === 'week'
                ? `${utcDateText(bucket.start)} – ${utcDateText(bucket.end)}`
                : utcDateText(bucket.start, { weekday: 'short', month: 'short', day: 'numeric' }),
            tooltipDetail: `${plural(bucket.count, 'LLM request', 'LLM requests')}`,
        }))
        const chartTitle = series.bucket === 'week' ? 'Usage by week' : 'Usage by day'

        body = (
            <>
                <Grid gap="sm" data-testid="usage-tiles">
                    {tiles.map((tile) => (
                        <GridCol key={tile.key} span={6} md={4} lg={tile.key === 'total' ? 4 : 2}>
                            <StatTile label={tile.label} value={tile.value} sub={tile.sub} data-testid={`usage-tile-${tile.key}`} />
                        </GridCol>
                    ))}
                </Grid>
                {isEmpty(usage) ? (
                    <EmptyCard
                        title={`No usage from ${utcDateText(range.from)} to ${utcDateText(range.to)}`}
                        text="Nothing this customer ran in the window was counted. Try a longer range."
                    />
                ) : (
                    <>
                        <SettingsCard
                            title={chartTitle}
                            icon={ICONS.TOKENS}
                            pills={<StatusPill kind="ok">{plural(days, 'day', 'days')}</StatusPill>}
                            hint={isPhone || !peak ? undefined : `${utcDateText(range.from)} to ${utcDateText(range.to)} · peak ${utcDateText(peak.start)} · ${usd(peak.value)}`}
                            data-testid="usage-by-day"
                        >
                            <BarChart points={points} formatValue={chartUsd} aria-label={chartTitle} height={isPhone ? 96 : 160} data-testid="usage-chart" />
                        </SettingsCard>
                        {usage.llm.length > 0 && <LlmUsageCard usage={usage} vendorName={vendorName} phone={isPhone} />}
                        {(usage.embeddings.length > 0 || usage.webSearch.length > 0) && (
                            <Grid gap="md">
                                {usage.embeddings.length > 0 && (
                                    <GridCol span={12} lg={usage.webSearch.length > 0 ? 6 : 12}>
                                        <EmbeddingUsageCard usage={usage} vendorName={vendorName} phone={isPhone} />
                                    </GridCol>
                                )}
                                {usage.webSearch.length > 0 && (
                                    <GridCol span={12} lg={usage.embeddings.length > 0 ? 6 : 12}>
                                        <WebSearchUsageCard usage={usage} vendorName={vendorName} phone={isPhone} />
                                    </GridCol>
                                )}
                            </Grid>
                        )}
                        {usage.vectorDb.length > 0 && <VectorDbUsageCard usage={usage} vendorName={vendorName} phone={isPhone} />}
                    </>
                )}
            </>
        )
    }

    let page
    if (customerQuery.isPending) {
        page = <LoadingCard label="Loading the customer…" />
    } else if (customerQuery.isError) {
        page = <ErrorCard title="The customer could not be loaded" error={customerQuery.error} onRetry={() => void customerQuery.refetch()} />
    } else if (!customer) {
        page = <EmptyCard title="No customer has this id" text={<span className={styles.mono}>{customerId}</span>} />
    } else {
        page = (
            <>
                {toolbar}
                {body}
                {isPhone && (
                    <div className={styles.stack} data-testid="customer-phone-dock">
                        {exportButton('lg')}
                        <CustomerDock customer={customer} />
                    </div>
                )}
            </>
        )
    }

    return (
        <AdminPage
            title={name}
            subtitle={customer ? `${classLabel(customer.accountClass, customer.tier)}${usage ? ` · ${usd(usage.totals.costUsd)}` : ''} · ${plural(days, 'day', 'days')}` : 'Customer'}
            crumbs={[{ label: name }]}
            width="wide"
            status={status}
            legacy={false}
            dock={!isPhone && customer ? <CustomerDock customer={customer} onExport={rangeOk ? () => void exportCsv() : undefined} exporting={exporting} /> : undefined}
            data-testid="customer-usage-page"
        >
            {page}
        </AdminPage>
    )
}
