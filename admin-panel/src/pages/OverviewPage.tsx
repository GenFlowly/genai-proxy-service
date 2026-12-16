import { ReactNode, useMemo } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { Grid, GridCol, PillButton, SettingsCard, SettingsRow, StatTile, StatusPill } from '@genflowly/component-library'
import type { KnowledgeItem } from '@genflowly/component-library'
import { queries } from '../api/queries'
import { config } from '../config/env'
import { ICONS } from '../constants/icons'
import { AIVendor, catalogIdFor } from '../constants/vendors'
import { SystemApiKey } from '../models/systemApiKeys.models'
import { actionLabel, isActionMapped, withDefaultGraph } from '../lib/agents'
import { daysSince, shortDate } from '../lib/format'
import { isLive, keysOf } from '../lib/systemKeys'
import { handle, oldestReport, REASON_LABELS } from '../lib/reports'
import { useVendorDisplayNames } from '../lib/vendorNames'
import { latestOwnedInstructions } from '../lib/instructions'
import AdminPage from '../shell/AdminPage'
import { useShell } from '../shell/ShellContext'
import { errorToastText } from '../shell/ToastContext'
import styles from './OverviewPage.module.css'

/** The first-class chat vendors, as provider ids: the ones whose missing platform key is worth an alert. */
const VENDORS = Object.values(AIVendor).map(catalogIdFor)

const KNOWLEDGE: KnowledgeItem[] = [
    {
        title: 'What this panel controls',
        text: 'The keys, vendors, agents and instructions every customer gets by default. Changes apply to all accounts.',
    },
    {
        title: 'Where to start',
        text: 'Items that need attention are listed first. Everything else is a quick check of what is live.',
    },
    {
        title: 'Who can be here',
        text: 'Only verified genflowly.com accounts on the admin allowlist. Sign out when you leave a shared machine.',
    },
]

interface AttentionItem {
    key: string
    label: string
    description: ReactNode
    action: { label: string; to?: string; onClick?: () => void }
}

interface Tile {
    key: string
    label: string
    to: string
    value: ReactNode
    sub?: ReactNode
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

function waitedFor(days: number): string {
    if (days === 0) return 'Oldest from today'
    return `Oldest ${plural(days, 'day', 'days')}`
}

/**
 * The landing page: a number per area that links to its page, what needs an admin now, and what
 * serves the app today. Built only from the reads the other pages make, through the shared query
 * cache, so it costs nothing extra once those pages have loaded and revalidates by ETag after.
 */
export default function OverviewPage() {
    const navigate = useNavigate()
    const { isPhone } = useShell()
    const vendorName = useVendorDisplayNames()

    const keysQuery = useQuery(queries.systemApiKeys('LLM'))
    const embeddingKeysQuery = useQuery(queries.systemApiKeys('EMBEDDING'))
    const allowlistQuery = useQuery(queries.vendorAllowlist())
    const reportsQuery = useInfiniteQuery(queries.reports('OPEN'))
    const actionsQuery = useQuery(queries.requestAgentMap())
    const agentsQuery = useQuery(queries.agents())
    const defaultGraphQuery = useQuery(queries.defaultGraph())
    const instructionsQuery = useQuery(queries.instructions())

    const llmKeys = useMemo(() => keysOf(keysQuery.data, 'LLM'), [keysQuery.data])
    const invalidKeys = useMemo<SystemApiKey[]>(
        () => [...llmKeys, ...keysOf(embeddingKeysQuery.data, 'EMBEDDING')].filter((key) => key.status === 'INVALID'),
        [llmKeys, embeddingKeysQuery.data]
    )
    const vendorKeys = (vendor: string) => llmKeys.filter((key) => key.aiVendor === vendor && isLive(key))
    const keySet = (vendor: string) => vendorKeys(vendor).some((key) => key.status === 'ACTIVE')
    const keyInvalid = (vendor: string) => !keySet(vendor) && vendorKeys(vendor).some((key) => key.status === 'INVALID')

    const allowlist = allowlistQuery.data
    const allowedCount = allowlist?.vendors.filter((vendor) => vendor.allowed).length ?? 0
    // Never saved, or saved with nothing ticked, leaves every vendor visible
    const everyVendorVisible = !allowlist?.configured || allowedCount === 0
    const vendorVisible = (vendor: string) =>
        everyVendorVisible || allowlist?.vendors.find((entry) => entry.id === vendor)?.allowed === true

    const reports = useMemo(() => reportsQuery.data?.pages.flatMap((page) => page.reports) ?? [], [reportsQuery.data])
    const pages = reportsQuery.data?.pages
    const openCount = pages ? pages[pages.length - 1].openCount : undefined
    // Only a fully loaded list knows its oldest report
    const oldest = reportsQuery.hasNextPage ? null : oldestReport(reports)

    const entries = actionsQuery.data?.entries ?? []
    const offActions = entries.filter((entry) => !isActionMapped(entry))
    const agents = useMemo(
        () => withDefaultGraph(agentsQuery.data?.agents ?? [], defaultGraphQuery.data),
        [agentsQuery.data, defaultGraphQuery.data]
    )
    const agentName = (graphId: string | undefined) => agents.find((agent) => agent.graphId === graphId)?.name
    const instructions = useMemo(() => latestOwnedInstructions(instructionsQuery.data?.instructions), [instructionsQuery.data])

    const failed = (query: { isError: boolean }, value: () => ReactNode) => (query.isError ? '—' : value())

    const tiles: Tile[] = [
        {
            key: 'system-keys',
            label: 'System keys',
            to: '/system-api-keys',
            value: failed(keysQuery, () => (keysQuery.data ? `${VENDORS.filter(keySet).length} of ${VENDORS.length}` : '…')),
            sub: keysQuery.isError ? 'Could not load' : keysQuery.data && (() => {
                const invalid = VENDORS.filter(keyInvalid)
                if (invalid.length > 0) return `${invalid.map(vendorName).join(', ')} invalid`
                const missing = VENDORS.filter((vendor) => !keySet(vendor))
                return missing.length > 0 ? `${missing.map(vendorName).join(', ')} not set` : 'All set'
            })(),
        },
        {
            key: 'vendors',
            label: 'Vendors visible',
            to: '/vendor-allowlist',
            value: failed(allowlistQuery, () => (allowlist
                ? `${everyVendorVisible ? allowlist.vendors.length : allowedCount} of ${allowlist.vendors.length}`
                : '…')),
            sub: allowlistQuery.isError ? 'Could not load' : allowlist && (everyVendorVisible ? 'No allowlist saved' : 'Allowlist saved'),
        },
        {
            key: 'open-reports',
            label: 'Open reports',
            to: '/reports',
            value: failed(reportsQuery, () => (openCount == null
                ? '…'
                : <span className={openCount > 0 ? styles.warn : undefined}>{openCount}</span>)),
            sub: reportsQuery.isError ? 'Could not load' : openCount != null && (
                openCount === 0 ? 'None open' : oldest ? waitedFor(daysSince(oldest.createdAt) ?? 0) : 'Waiting for review'
            ),
        },
        {
            key: 'default-actions',
            label: 'Default actions',
            to: '/mappings',
            value: failed(actionsQuery, () => (actionsQuery.data ? `${entries.length - offActions.length} of ${entries.length}` : '…')),
            sub: actionsQuery.isError ? 'Could not load' : actionsQuery.data && (
                offActions.length === 0 ? 'All mapped'
                    : offActions.length === 1 ? `${actionLabel(offActions[0])} is off`
                        : `${offActions.length} are off`
            ),
        },
        {
            key: 'agents',
            label: 'Agents',
            to: '/default-agents',
            value: failed(agentsQuery, () => (agentsQuery.data ? agents.length : '…')),
            sub: agentsQuery.isError ? 'Could not load' : agentsQuery.data && actionsQuery.data && `${agents.filter((agent) =>
                agent.isDefault || entries.some((entry) => isActionMapped(entry) && entry.ddbEntry?.graphId === agent.graphId)
            ).length} in use`,
        },
        {
            key: 'instructions',
            label: 'Instructions',
            to: '/instructions',
            value: failed(instructionsQuery, () => (instructionsQuery.data ? instructions.length : '…')),
            sub: instructionsQuery.isError ? 'Could not load' : instructionsQuery.data && 'Public',
        },
    ]

    const attention: AttentionItem[] = []
    for (const key of invalidKeys) {
        attention.push({
            key: `key-invalid-${key.keyId}`,
            label: `The ${vendorName(key.aiVendor)} key ${key.label} is invalid`,
            description: `${vendorName(key.aiVendor)} refused it${key.invalidAt ? ` on ${shortDate(key.invalidAt)}` : ''}. PAYGO customers can’t use it until it is replaced.`,
            action: { label: 'Replace key', to: key.kind === 'EMBEDDING' ? '/system-api-keys/embeddings' : '/system-api-keys' },
        })
    }
    if (keysQuery.data && allowlist) {
        for (const vendor of VENDORS.filter((v) => vendorVisible(v) && !keySet(v) && !keyInvalid(v))) {
            attention.push({
                key: `key-missing-${vendor}`,
                label: `${vendorName(vendor)} is visible without a platform key`,
                description: `PAYGO customers cannot use ${vendorName(vendor)} until a key is added.`,
                action: { label: 'Add key', to: '/system-api-keys' },
            })
        }
    }
    for (const entry of offActions) {
        const label = actionLabel(entry)
        attention.push({
            key: `action-off-${entry.requestType}`,
            label: entry.ddbEntry?.enabled === false ? `${label} is disabled` : `${label} has no agent`,
            description: 'The action is off for everyone until it is mapped again.',
            action: { label: 'Map agent', to: '/mappings' },
        })
    }
    if (defaultGraphQuery.isSuccess && defaultGraphQuery.data === null) {
        attention.push({
            key: 'no-default-graph',
            label: 'No conversation default agent',
            description: 'Chats of customers without a default agent of their own have nothing to run.',
            action: { label: 'Open editor', to: '/default-agents/default-graph' },
        })
    }
    if (openCount != null && openCount > 0) {
        attention.push({
            key: 'open-reports',
            label: plural(openCount, 'open report', 'open reports'),
            description: oldest
                ? `Oldest from ${handle(oldest.ownerUsername, oldest.ownerCustomerId)} on ${shortDate(oldest.createdAt)} · ${REASON_LABELS[oldest.reason]}`
                : 'Waiting for a decision.',
            action: { label: 'Review', to: '/reports' },
        })
    }

    const reads = [
        { what: 'System keys', query: keysQuery },
        { what: 'Embedding keys', query: embeddingKeysQuery },
        { what: 'The vendor allowlist', query: allowlistQuery },
        { what: 'Open reports', query: reportsQuery },
        { what: 'Default actions', query: actionsQuery },
        { what: 'Agents', query: agentsQuery },
        { what: 'The conversation default', query: defaultGraphQuery },
        { what: 'Instructions', query: instructionsQuery },
    ]
    const failedReads = reads.filter((read) => read.query.isError)
    const loading = reads.some((read) => read.query.isPending)

    const status = (
        <>
            {config.envLabel && <StatusPill kind="locked">{config.envLabel}</StatusPill>}
            {!loading && failedReads.length === 0 && (attention.length > 0
                ? <StatusPill kind="warn" data-testid="overview-attention-count">{attention.length} need attention</StatusPill>
                : <StatusPill kind="ok" data-testid="overview-attention-count">All clear</StatusPill>)}
        </>
    )

    const rowAction = (action: AttentionItem['action'], testId: string) => (
        <PillButton
            label={action.label}
            variant="secondary"
            size="sm"
            onClick={action.onClick ?? (() => action.to && navigate(action.to))}
            data-testid={testId}
        />
    )

    return (
        <AdminPage
            title="Overview"
            subtitle={config.envLabel || undefined}
            status={status}
            knowledge={KNOWLEDGE}
            legacy={false}
            data-testid="overview-page"
        >
            <Grid gap="sm" data-testid="overview-tiles">
                {tiles.map((tile) => (
                    <GridCol key={tile.key} span={6} md={4}>
                        <Link to={tile.to} className={styles.tileLink} data-testid={`overview-tile-${tile.key}`}>
                            <StatTile label={tile.label} value={tile.value} sub={tile.sub || undefined} className={styles.tile} />
                        </Link>
                    </GridCol>
                ))}
            </Grid>

            <SettingsCard title="Needs attention" icon={ICONS.INFO} data-testid="overview-attention">
                {failedReads.map(({ what, query }) => (
                    <SettingsRow
                        key={`failed-${what}`}
                        label={`${what} could not be checked`}
                        description={errorToastText(query.error)}
                        action={rowAction({ label: 'Try again', onClick: () => void query.refetch() }, 'overview-retry')}
                        data-testid="overview-attention-failed"
                    />
                ))}
                {attention.map((item) => (
                    <SettingsRow
                        key={item.key}
                        label={item.label}
                        description={item.description}
                        action={rowAction(item.action, `overview-attention-action-${item.key}`)}
                        data-testid={`overview-attention-${item.key}`}
                    />
                ))}
                {attention.length === 0 && failedReads.length === 0 && (
                    <SettingsRow
                        label={loading ? 'Checking…' : 'Nothing needs attention'}
                        description={loading ? undefined : 'Every key, action and report is in order.'}
                        action={loading ? undefined : <StatusPill kind="ok">All clear</StatusPill>}
                        stackOnNarrow={false}
                        data-testid="overview-attention-none"
                    />
                )}
            </SettingsCard>

            <SettingsCard
                title="What serves the app today"
                icon={ICONS.STEPS}
                hint={isPhone ? undefined : 'Takes effect within a minute of a change'}
                data-testid="overview-serving"
            >
                {defaultGraphQuery.isSuccess && (
                    <SettingsRow
                        label="Conversation default"
                        description={defaultGraphQuery.data
                            ? `${defaultGraphQuery.data.name} · ${plural(defaultGraphQuery.data.maxIterations, 'round', 'rounds')}`
                            : 'Not published'}
                        action={defaultGraphQuery.data
                            ? <StatusPill kind="ok">Published</StatusPill>
                            : <StatusPill kind="warn">Off</StatusPill>}
                        stackOnNarrow={false}
                    />
                )}
                {entries.map((entry) => {
                    const mapped = isActionMapped(entry)
                    const agent = agentName(entry.ddbEntry?.graphId) ?? (entry.ddbEntry ? entry.ddbEntry.graphId : 'No agent')
                    const disabledBy = entry.ddbEntry?.enabled === false && entry.ddbEntry.updatedBy
                        ? ` · disabled by ${entry.ddbEntry.updatedBy}${entry.ddbEntry.updatedAt ? ` on ${shortDate(entry.ddbEntry.updatedAt)}` : ''}`
                        : ''
                    return (
                        <SettingsRow
                            key={entry.requestType}
                            label={actionLabel(entry)}
                            description={`${agent}${disabledBy}`}
                            action={mapped ? <StatusPill kind="ok">Mapped</StatusPill> : <StatusPill kind="warn">Off</StatusPill>}
                            stackOnNarrow={false}
                            data-testid={`overview-serving-${entry.requestType}`}
                        />
                    )
                })}
                {(actionsQuery.isPending || defaultGraphQuery.isPending) && <SettingsRow label="Loading…" />}
            </SettingsCard>

            {!isPhone && (
                <SettingsCard
                    title="System keys"
                    icon={ICONS.MODELS}
                    hint="PAYGO customers run on these"
                    data-testid="overview-keys"
                >
                    {keysQuery.data ? VENDORS.map((vendor) => {
                        const active = vendorKeys(vendor).filter((key) => key.status === 'ACTIVE')
                        const tiers = [...new Set(active.map((key) => (key.tier === 'ANY' ? 'any tier' : key.tier)))]
                        return (
                            <SettingsRow
                                key={vendor}
                                label={vendorName(vendor)}
                                description={keySet(vendor)
                                    ? `${active.length} active ${active.length === 1 ? 'key' : 'keys'} · ${tiers.join(', ')}`
                                    : keyInvalid(vendor) ? 'Every key is invalid' : 'No platform key'}
                                action={keySet(vendor)
                                    ? <StatusPill kind="ok">Key set</StatusPill>
                                    : keyInvalid(vendor) ? <StatusPill kind="warn">Invalid</StatusPill> : <StatusPill kind="unset">Not set</StatusPill>}
                                stackOnNarrow={false}
                            />
                        )
                    }) : <SettingsRow label={keysQuery.isError ? 'Could not load the system keys' : 'Loading…'} />}
                </SettingsCard>
            )}
        </AdminPage>
    )
}
