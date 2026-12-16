import { Fragment, ReactNode } from 'react'
import { formatCompactCount, SettingsCard, StatusPill } from '@genflowly/component-library'
import { ICONS } from '../../constants/icons'
import { AdminCustomerUsageResponse, AdminEmbeddingUsage, AdminLlmUsage } from '../../models/customers.models'
import { plural, usd } from '../../lib/format'
import { BucketChip } from '../Chips'
import table from '../AdminTable.module.css'

type VendorName = (vendor: string) => string

/** A count as the tables show it: a dash for none, else the apps' compact count. */
const count = (value: number): string => (value > 0 ? formatCompactCount(value) : '—')

function groupByVendor<T extends { vendor: string; costUsd: number }>(rows: T[]): { vendor: string; rows: T[]; costUsd: number }[] {
    const groups = new Map<string, T[]>()
    rows.forEach((row) => groups.set(row.vendor, [...(groups.get(row.vendor) ?? []), row]))
    return [...groups.entries()]
        .map(([vendor, items]) => ({ vendor, rows: items, costUsd: items.reduce((sum, item) => sum + item.costUsd, 0) }))
        .sort((a, b) => b.costUsd - a.costUsd || a.vendor.localeCompare(b.vendor))
}

const sum = <T,>(rows: T[], pick: (row: T) => number) => rows.reduce((total, row) => total + pick(row), 0)

const audioOf = (row: AdminLlmUsage) => row.audioInputTokens + row.audioOutputTokens

/** The vendor's own bucket names with their counts, as chips; a dash when the vendor reported none. */
function buckets(extra: Record<string, number>): ReactNode {
    const entries = Object.entries(extra).filter(([, value]) => value > 0).sort(([a], [b]) => a.localeCompare(b))
    if (entries.length === 0) return <span className={table.muted}>—</span>
    return entries.map(([name, value]) => <BucketChip key={name} name={name} value={value.toLocaleString('en-US')} />)
}

interface TableProps {
    usage: AdminCustomerUsageResponse
    vendorName: VendorName
    phone: boolean
}

/**
 * LLM by vendor and model: requests, every token bucket and the vendor's own buckets as chips,
 * grouped by vendor with a totals footer. On a phone, one stacked row per vendor and model.
 */
export function LlmUsageCard({ usage, vendorName, phone }: TableProps) {
    const rows = usage.llm
    const groups = groupByVendor(rows)
    const pills = (
        <>
            <StatusPill kind="ok">{usd(usage.totals.llmCostUsd)}</StatusPill>
            <StatusPill kind="locked">{plural(usage.totals.llmRequests, 'request', 'requests')}</StatusPill>
        </>
    )

    if (phone) {
        return (
            <SettingsCard title="LLM" icon={ICONS.MODELS} pills={pills} flush data-testid="usage-llm">
                <div className={table.phoneRows}>
                    {rows.map((row) => {
                        const parts = [
                            `${formatCompactCount(row.requests)} req`,
                            row.inputTokens > 0 && `in ${formatCompactCount(row.inputTokens)}`,
                            row.outputTokens > 0 && `out ${formatCompactCount(row.outputTokens)}`,
                            row.cacheReadTokens > 0 && `cache read ${formatCompactCount(row.cacheReadTokens)}`,
                            row.cacheWriteTokens > 0 && `cache write ${formatCompactCount(row.cacheWriteTokens)}`,
                            row.reasoningTokens > 0 && `reasoning ${formatCompactCount(row.reasoningTokens)}`,
                            row.audioInputTokens > 0 && `audio in ${formatCompactCount(row.audioInputTokens)}`,
                            row.audioOutputTokens > 0 && `audio out ${formatCompactCount(row.audioOutputTokens)}`,
                            ...Object.entries(row.extra).filter(([, value]) => value > 0).map(([name, value]) => `${name} ${value.toLocaleString('en-US')}`),
                        ].filter(Boolean)
                        return (
                            <div key={`${row.vendor}/${row.model}`} className={table.phoneRow} data-testid={`usage-llm-row-${row.vendor}-${row.model}`}>
                                <div className={table.phoneTop}>
                                    <span className={table.phoneTitle}>{vendorName(row.vendor)} · {row.model}</span>
                                    <span className={table.strong}>{usd(row.costUsd)}</span>
                                </div>
                                <div className={table.phoneMeta}>{parts.join(' · ')}</div>
                            </div>
                        )
                    })}
                </div>
            </SettingsCard>
        )
    }

    return (
        <SettingsCard title="LLM by vendor and model" icon={ICONS.MODELS} pills={pills} hint="Other buckets keep the vendor’s own name" flush data-testid="usage-llm">
            <div className={table.scroll}>
                <table className={`${table.table} ${table.dense}`}>
                    <thead>
                        <tr>
                            <th scope="col">Vendor · model</th>
                            <th scope="col" className={table.num}>Requests</th>
                            <th scope="col" className={table.num}>Input</th>
                            <th scope="col" className={table.num}>Output</th>
                            <th scope="col" className={table.num}>Cache read</th>
                            <th scope="col" className={table.num}>Cache write</th>
                            <th scope="col" className={table.num}>Reasoning</th>
                            <th scope="col" className={table.num}>Audio</th>
                            <th scope="col">Other buckets</th>
                            <th scope="col" className={table.num}>$</th>
                        </tr>
                    </thead>
                    <tbody>
                        {groups.map((group) => (
                            <Fragment key={group.vendor}>
                                <tr className={table.group} data-testid={`usage-llm-vendor-${group.vendor}`}>
                                    <td>{vendorName(group.vendor)}</td>
                                    <td className={table.num}>{count(sum(group.rows, (row) => row.requests))}</td>
                                    <td /><td /><td /><td /><td /><td /><td />
                                    <td className={table.num}>{usd(group.costUsd)}</td>
                                </tr>
                                {group.rows.map((row) => (
                                    <tr key={row.model} className={table.sub} data-testid={`usage-llm-row-${row.vendor}-${row.model}`}>
                                        <td><span className={table.mono}>{row.model}</span></td>
                                        <td className={table.num}>{count(row.requests)}</td>
                                        <td className={table.num}>{count(row.inputTokens)}</td>
                                        <td className={table.num}>{count(row.outputTokens)}</td>
                                        <td className={table.num}>{count(row.cacheReadTokens)}</td>
                                        <td className={table.num}>{count(row.cacheWriteTokens)}</td>
                                        <td className={table.num}>{count(row.reasoningTokens)}</td>
                                        <td className={table.num}>{count(audioOf(row))}</td>
                                        <td className={table.wrap}>{buckets(row.extra)}</td>
                                        <td className={table.num}>{usd(row.costUsd)}</td>
                                    </tr>
                                ))}
                            </Fragment>
                        ))}
                    </tbody>
                    <tfoot>
                        <tr data-testid="usage-llm-total">
                            <td>All vendors</td>
                            <td className={table.num}>{count(sum(rows, (row) => row.requests))}</td>
                            <td className={table.num}>{count(sum(rows, (row) => row.inputTokens))}</td>
                            <td className={table.num}>{count(sum(rows, (row) => row.outputTokens))}</td>
                            <td className={table.num}>{count(sum(rows, (row) => row.cacheReadTokens))}</td>
                            <td className={table.num}>{count(sum(rows, (row) => row.cacheWriteTokens))}</td>
                            <td className={table.num}>{count(sum(rows, (row) => row.reasoningTokens))}</td>
                            <td className={table.num}>{count(sum(rows, audioOf))}</td>
                            <td />
                            <td className={table.num}>{usd(usage.totals.llmCostUsd)}</td>
                        </tr>
                    </tfoot>
                </table>
            </div>
        </SettingsCard>
    )
}

/** Embeddings: calls, tokens and dollars per vendor and model. */
export function EmbeddingUsageCard({ usage, vendorName, phone }: TableProps) {
    const groups = groupByVendor<AdminEmbeddingUsage>(usage.embeddings)
    const pills = (
        <>
            <StatusPill kind="ok">{usd(usage.totals.embeddingCostUsd)}</StatusPill>
            <StatusPill kind="locked">{plural(usage.totals.embeddingCalls, 'call', 'calls')}</StatusPill>
        </>
    )
    return (
        <SettingsCard title="Embeddings" icon={ICONS.BRAIN} pills={pills} flush data-testid="usage-embeddings">
            {phone ? (
                <div className={table.phoneRows}>
                    {usage.embeddings.map((row) => (
                        <div key={`${row.vendor}/${row.model}`} className={table.phoneRow}>
                            <div className={table.phoneTop}>
                                <span className={table.phoneTitle}>{vendorName(row.vendor)} · {row.model}</span>
                                <span className={table.strong}>{usd(row.costUsd)}</span>
                            </div>
                            <div className={table.phoneMeta}>{plural(row.calls, 'call', 'calls')} · {formatCompactCount(row.tokens)} tokens</div>
                        </div>
                    ))}
                </div>
            ) : (
                <div className={table.scroll}>
                    <table className={`${table.table} ${table.dense}`}>
                        <thead>
                            <tr>
                                <th scope="col">Vendor · model</th>
                                <th scope="col" className={table.num}>Calls</th>
                                <th scope="col" className={table.num}>Tokens</th>
                                <th scope="col" className={table.num}>$</th>
                            </tr>
                        </thead>
                        <tbody>
                            {groups.map((group) => (
                                <Fragment key={group.vendor}>
                                    <tr className={table.group}>
                                        <td>{vendorName(group.vendor)}</td>
                                        <td className={table.num}>{count(sum(group.rows, (row) => row.calls))}</td>
                                        <td className={table.num}>{count(sum(group.rows, (row) => row.tokens))}</td>
                                        <td className={table.num}>{usd(group.costUsd)}</td>
                                    </tr>
                                    {group.rows.map((row) => (
                                        <tr key={row.model} className={table.sub} data-testid={`usage-embedding-row-${row.vendor}-${row.model}`}>
                                            <td><span className={table.mono}>{row.model}</span></td>
                                            <td className={table.num}>{count(row.calls)}</td>
                                            <td className={table.num}>{count(row.tokens)}</td>
                                            <td className={table.num}>{usd(row.costUsd)}</td>
                                        </tr>
                                    ))}
                                </Fragment>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
        </SettingsCard>
    )
}

/** Web search: searches and credits per depth, dollars always labelled an estimate from the rate card. */
export function WebSearchUsageCard({ usage, vendorName, phone }: TableProps) {
    const vendors = [...new Set(usage.webSearch.map((row) => vendorName(row.vendor)))]
    const pills = (
        <>
            <StatusPill kind="ok" data-testid="usage-web-estimate">{usd(usage.totals.webSearchCostUsd)} estimate</StatusPill>
            <StatusPill kind="locked">{plural(usage.totals.webSearches, 'search', 'searches')}</StatusPill>
        </>
    )
    return (
        <SettingsCard
            title="Web search"
            icon={ICONS.LINK}
            pills={pills}
            hint={phone ? undefined : `${vendors.join(', ')} · priced from the rate card`}
            flush
            data-testid="usage-web"
        >
            {phone ? (
                <div className={table.phoneRows}>
                    {usage.webSearch.map((row) => (
                        <div key={`${row.vendor}/${row.depth}`} className={table.phoneRow}>
                            <div className={table.phoneTop}>
                                <span className={table.phoneTitle}>{vendorName(row.vendor)} · {row.depth}</span>
                                <span className={table.strong}>{usd(row.costUsd)} est.</span>
                            </div>
                            <div className={table.phoneMeta}>{plural(row.searches, 'search', 'searches')} · {plural(row.credits, 'credit', 'credits')}</div>
                        </div>
                    ))}
                </div>
            ) : (
                <div className={table.scroll}>
                    <table className={`${table.table} ${table.dense}`}>
                        <thead>
                            <tr>
                                <th scope="col">Depth</th>
                                <th scope="col" className={table.num}>Searches</th>
                                <th scope="col" className={table.num}>Credits</th>
                                <th scope="col" className={table.num}>$ estimate</th>
                            </tr>
                        </thead>
                        <tbody>
                            {usage.webSearch.map((row) => (
                                <tr key={`${row.vendor}/${row.depth}`} data-testid={`usage-web-row-${row.depth}`}>
                                    <td><span className={table.mono}>{row.depth}</span>{vendors.length > 1 && <span className={table.muted}> · {vendorName(row.vendor)}</span>}</td>
                                    <td className={table.num}>{count(row.searches)}</td>
                                    <td className={table.num}>{count(row.credits)}</td>
                                    <td className={table.num}>{usd(row.costUsd)}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
        </SettingsCard>
    )
}

/** Vector DB: how often each operation ran and its share; no dollar figure, the cluster bills by size. */
export function VectorDbUsageCard({ usage, vendorName, phone }: TableProps) {
    const total = usage.totals.vectorDbOperations
    const vendors = [...new Set(usage.vectorDb.map((row) => vendorName(row.vendor)))]
    const share = (value: number) => {
        if (total <= 0) return '—'
        const percent = (value / total) * 100
        return percent > 0 && percent < 1 ? '<1%' : `${Math.round(percent)}%`
    }
    return (
        <SettingsCard
            title="Vector DB"
            icon={ICONS.SAVE}
            pills={(
                <>
                    <StatusPill kind="locked">{plural(total, 'call', 'calls')}</StatusPill>
                    <StatusPill>{vendors.length > 0 ? `${vendors.join(', ')} · ` : ''}no dollar figure</StatusPill>
                </>
            )}
            flush
            data-testid="usage-vector-db"
        >
            {phone ? (
                <div className={table.phoneRows}>
                    <div className={table.phoneRow}>
                        <div className={table.phoneMeta}>
                            {usage.vectorDb.map((row) => `${row.operation} ${row.count.toLocaleString('en-US')}`).join(' · ')}
                        </div>
                    </div>
                </div>
            ) : (
                <div className={table.scroll}>
                    <table className={`${table.table} ${table.dense}`}>
                        <thead>
                            <tr>
                                <th scope="col">Operation</th>
                                <th scope="col" className={table.num}>Calls</th>
                                <th scope="col" className={table.num}>Share</th>
                            </tr>
                        </thead>
                        <tbody>
                            {usage.vectorDb.map((row) => (
                                <tr key={`${row.vendor}/${row.operation}`} data-testid={`usage-vector-row-${row.operation}`}>
                                    <td><span className={table.mono}>{row.operation}</span></td>
                                    <td className={table.num}>{row.count.toLocaleString('en-US')}</td>
                                    <td className={table.num}>{share(row.count)}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
        </SettingsCard>
    )
}
