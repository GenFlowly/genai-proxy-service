import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { formatCompactCount, PillButton, StatusPill } from '@genflowly/component-library'
import { queries } from '../api/queries'
import { ICONS } from '../constants/icons'
import { SystemApiKey } from '../models/systemApiKeys.models'
import { isLive, keysOf } from '../lib/systemKeys'
import { plural } from '../lib/format'
import { VECTOR_DB_KNOWLEDGE } from '../lib/vectorDb'
import { ErrorCard, LoadingCard } from '../components/LoadState'
import ClusterDock from '../components/vectordb/ClusterDock'
import ClustersCard from '../components/vectordb/ClustersCard'
import { useClusterActions } from '../components/vectordb/useClusterActions'
import AdminPage from '../shell/AdminPage'
import { useShell } from '../shell/ShellContext'
import styles from './SystemKeysPage.module.css'

const STATUS_ORDER: SystemApiKey['status'][] = ['ACTIVE', 'STANDBY', 'INVALID', 'RETIRING', 'RETIRED']
const TIER_ORDER: SystemApiKey['tier'][] = ['FREE', 'PAID', 'ANY']

/**
 * System API keys › Vector DB: the platform's Zilliz clusters PAYGO customers' vectors live on, by
 * tier, with their status, customers, capacity and operations, the inline Add cluster and Rotate
 * token forms, and the selected cluster in the right dock. The endpoint shows only as a hint and
 * the token only by its last four characters.
 */
export default function VectorDbPage() {
    const { isPhone } = useShell()
    const list = useQuery(queries.systemApiKeys('VECTOR_DB'))
    const actions = useClusterActions()
    const [selectedKeyId, setSelectedKeyId] = useState<string | null>(null)
    const [adding, setAdding] = useState(false)
    const [rotatingKeyId, setRotatingKeyId] = useState<string | null>(null)

    const clusters = useMemo(
        () => [...keysOf(list.data, 'VECTOR_DB')].sort((a, b) =>
            TIER_ORDER.indexOf(a.tier) - TIER_ORDER.indexOf(b.tier)
            || STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status)
            || a.label.localeCompare(b.label)),
        [list.data],
    )
    const live = clusters.filter(isLive)
    const selected = clusters.find((cluster) => cluster.keyId === selectedKeyId) ?? live[0] ?? null
    const customers = live.reduce((sum, cluster) => sum + (cluster.assignedCustomers ?? 0), 0)
    const rows = live.reduce((sum, cluster) => sum + (cluster.rowCount ?? 0), 0)

    const startAdd = () => {
        setRotatingKeyId(null)
        setAdding(true)
    }

    const startRotate = (cluster: SystemApiKey | null) => {
        setAdding(false)
        setRotatingKeyId(cluster?.keyId ?? null)
        if (cluster) setSelectedKeyId(cluster.keyId)
    }

    const added = (cluster: SystemApiKey | null) => {
        setAdding(false)
        if (cluster) setSelectedKeyId(cluster.keyId)
    }

    const status = list.data && (
        <>
            <StatusPill kind="locked" data-testid="clusters-count">{plural(live.length, 'cluster', 'clusters')}</StatusPill>
            <StatusPill kind="ok" data-testid="clusters-capacity">
                {plural(customers, 'customer', 'customers')} · {formatCompactCount(rows)} rows
            </StatusPill>
            {!isPhone && (
                <span className={styles.headActions}>
                    <PillButton label="Add cluster" icon={ICONS.PLUS} iconSize={12} size="sm" onClick={startAdd} data-testid="add-cluster" />
                </span>
            )}
        </>
    )

    const dock = !isPhone && selected ? <ClusterDock cluster={selected} actions={actions} onRotate={startRotate} /> : undefined

    let body
    if (list.isPending) {
        body = <LoadingCard label="Loading clusters…" />
    } else if (!list.data) {
        body = <ErrorCard title="The clusters could not be loaded" error={list.error} onRetry={() => void list.refetch()} />
    } else {
        body = (
            <>
                {isPhone && (
                    <div className={styles.phoneTools}>
                        <PillButton label="Add cluster" icon={ICONS.PLUS} iconSize={16} size="lg" className={styles.block} onClick={startAdd} data-testid="add-cluster" />
                    </div>
                )}
                <ClustersCard
                    clusters={clusters}
                    selectedKeyId={selected?.keyId ?? null}
                    onSelect={(cluster) => setSelectedKeyId(cluster.keyId)}
                    adding={adding}
                    onAdd={startAdd}
                    onAddDone={added}
                    rotatingKeyId={rotatingKeyId}
                    onRotate={startRotate}
                    actions={actions}
                />
            </>
        )
    }

    return (
        <AdminPage
            title="Vector DB"
            subtitle={list.data ? `System API keys · ${plural(live.length, 'cluster', 'clusters')}` : undefined}
            width="wide"
            status={status}
            knowledge={VECTOR_DB_KNOWLEDGE}
            legacy={false}
            dock={dock}
            data-testid="vector-db-page"
        >
            {body}
        </AdminPage>
    )
}
