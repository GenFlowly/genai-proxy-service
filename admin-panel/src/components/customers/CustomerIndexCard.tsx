import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { PillButton, SettingsCard, StatusPill } from '@genflowly/component-library'
import { queries } from '../../api/queries'
import { ICONS } from '../../constants/icons'
import { customerName } from '../../lib/customers'
import { holdText, INDEX_KINDS, INDEX_WORKERS, kindText, needsALook, reindexConfirmation, waitingText, workerText } from '../../lib/customerIndex'
import { dateTime, timeAgo } from '../../lib/format'
import { AdminCustomer, IndexStatus } from '../../models/customers.models'
import { reindexCustomer } from '../../services/customersService'
import { useConfirm } from '../../shell/ConfirmContext'
import { errorToastText, useToast } from '../../shell/ToastContext'
import styles from './customers.module.css'

function IndexStatusList({ status }: { status: IndexStatus }) {
    return (
        <dl className={styles.kv}>
            {INDEX_KINDS.map(({ kind, label }) => {
                const { oldestAt } = status.kinds[kind] ?? {}
                return (
                    <div key={kind} className={styles.kvRow} data-testid={`customer-index-${kind}`}>
                        <dt>{label}</dt>
                        <dd>
                            <span className={styles.line}>{kindText(status.kinds[kind])}</span>
                            {oldestAt && <span className={styles.lineMuted}>oldest from {timeAgo(oldestAt)}</span>}
                        </dd>
                    </div>
                )
            })}
            {status.holds.length > 0 && (
                <>
                    <dt>On hold</dt>
                    <dd data-testid="customer-index-holds">
                        {status.holds.map((hold) => (
                            <span key={hold.code} className={styles.line}>
                                {holdText(hold)}
                                <span className={styles.lineMuted}>next try {dateTime(hold.until)}</span>
                            </span>
                        ))}
                    </dd>
                </>
            )}
            <dt>Last runs</dt>
            <dd data-testid="customer-index-workers">
                {INDEX_WORKERS.map(({ worker, label }) => (
                    <span key={worker} className={styles.line}>{label}: {workerText(status.workers[worker])}</span>
                ))}
            </dd>
        </dl>
    )
}

/** How the customer's items stand in the search index, and a reindex of all of them behind the typed confirm. */
export default function CustomerIndexCard({ customer }: { customer: AdminCustomer }) {
    const confirm = useConfirm()
    const { showToast, showError } = useToast()
    const index = useQuery(queries.customerIndex(customer.customerId))
    const [starting, setStarting] = useState(false)
    const { setUp, olderItemsUndecided, status } = index.data ?? {}
    const waiting = status && waitingText(status)

    const reindex = async () => {
        const name = customerName(customer)
        if (!(await confirm(reindexConfirmation(name)))) return
        setStarting(true)
        try {
            await reindexCustomer(customer.customerId)
            showToast(`Reindexing ${name} in the background`)
        } catch (error) {
            showError(error, `Could not reindex ${name}`)
        } finally {
            setStarting(false)
        }
    }

    return (
        <SettingsCard
            title="Search index"
            icon={ICONS.SEARCH}
            pills={status && (needsALook(status)
                ? <StatusPill kind="warn">Needs a look</StatusPill>
                : <StatusPill>{waiting ?? 'Up to date'}</StatusPill>)}
            data-testid="customer-index"
        >
            <div className={styles.changeFields}>
                {index.isPending && <p className={styles.muted} role="status">Loading…</p>}
                {index.isError && <p className={styles.muted} data-testid="customer-index-error">{errorToastText(index.error)}</p>}
                {setUp === false && <p className={styles.muted}>The search index isn’t set up here yet.</p>}
                {status && <IndexStatusList status={status} />}
                {olderItemsUndecided && (
                    <p className={styles.muted} data-testid="customer-index-undecided">
                        Their embedding model moved to another family, and they haven’t chosen to embed their older items again. Only they can, so there is no reindex until then.
                    </p>
                )}
                {(setUp || index.isError) && (
                    <PillButton
                        label={index.isFetching ? 'Checking…' : 'Check again'}
                        icon={ICONS.REFRESH}
                        iconSize={12}
                        variant="secondary"
                        size="sm"
                        className={styles.block}
                        disabled={index.isFetching}
                        onClick={() => void index.refetch()}
                        data-testid="customer-index-refresh"
                    />
                )}
                {setUp && !olderItemsUndecided && (
                    <PillButton
                        label={starting ? 'Starting…' : 'Reindex'}
                        size="sm"
                        className={styles.block}
                        disabled={starting}
                        onClick={() => void reindex()}
                        data-testid="customer-reindex"
                    />
                )}
            </div>
        </SettingsCard>
    )
}
