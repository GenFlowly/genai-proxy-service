import { useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { PillButton, SettingsCard, SettingsRow, StatusPill } from '@genflowly/component-library'
import { queries } from '../api/queries'
import { VersionSummary } from '../models/agentEditor.models'
import { AgentRef, discardDraft, restoreVersion } from '../services/agentVersionsService'
import { editorPathOf } from '../lib/agents'
import { dateTime } from '../lib/format'
import { lineDiff } from '../lib/lineDiff'
import { ErrorCard, LoadingCard } from '../components/LoadState'
import AdminPage from '../shell/AdminPage'
import { useConfirm } from '../shell/ConfirmContext'
import { useToast } from '../shell/ToastContext'
import styles from './AgentHistoryPage.module.css'

interface AgentHistoryPageProps {
    /** 'default': the conversation default's history; 'agent': the agent in the URL. */
    kind: 'default' | 'agent'
}

/** Why a version was made, as the web app's History says it. */
function reasonOf(summary: VersionSummary): string {
    const details = summary.details ?? {}
    switch (summary.reason) {
        case 'BASELINE': return 'Before history was kept'
        case 'CREATED': return 'Created'
        case 'RESTORED': return `Restored v${details.restoredFrom ?? '?'}`
        case 'FORKED': return `Forked from a System agent's v${details.forkedFromVersion ?? '?'}`
        case 'IMPORTED': return 'Imported'
        case 'ADMIN': return details.restoredFrom ? `An admin restored v${details.restoredFrom}` : 'Changed by an admin'
        case 'SYSTEM': return 'Published by the system'
        default: return 'Committed'
    }
}

/** Who made it: their username, else their customer id ("System" for the seeders). */
const authorOf = (summary: VersionSummary) => summary.authorName ?? summary.authorId

/** The two versions' spec text, the newer one's added lines marked and the older one's removed lines struck. */
function VersionCompare({ agent, older, newer, onClose }: { agent: AgentRef; older: number; newer: number; onClose: () => void }) {
    const olderQuery = useQuery(queries.agentVersion(agent, older))
    const newerQuery = useQuery(queries.agentVersion(agent, newer))
    const before = olderQuery.data?.text
    const after = newerQuery.data?.text
    const lines = useMemo(() => (before !== undefined && after !== undefined ? lineDiff(before, after) : null), [before, after])
    return (
        <SettingsCard
            title={`v${older} → v${newer}`}
            hint="Added lines are highlighted; removed lines are struck through."
            data-testid="agent-history-compare"
        >
            {lines === null ? (
                <p className={styles.muted} role="status">Loading…</p>
            ) : before === after ? (
                <p className={styles.muted}>These versions are the same.</p>
            ) : (
                <pre className={styles.diff} data-testid="agent-history-diff">
                    {lines.map((line, index) => (
                        line.kind === 'ins' ? <ins key={index} className={styles.ins}>{`+ ${line.text}\n`}</ins>
                            : line.kind === 'del' ? <del key={index} className={styles.del}>{`- ${line.text}\n`}</del>
                                : <span key={index}>{`  ${line.text}\n`}</span>
                    ))}
                </pre>
            )}
            <div className={styles.actions}>
                <PillButton label="Close" variant="secondary" size="sm" onClick={onClose} data-testid="agent-history-compare-close" />
            </div>
        </SettingsCard>
    )
}

/**
 * An agent's versions, newest first, as the web app's History shows them: why each was made, who
 * made it and its commit message. Tick two to compare their spec text; restore one into the
 * admin's draft, which opens in the editor to commit; discard the draft.
 */
export default function AgentHistoryPage({ kind }: AgentHistoryPageProps) {
    const { graphId: routeGraphId = '' } = useParams<{ graphId: string }>()
    const isDefault = kind === 'default'
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const confirm = useConfirm()
    const { showToast, showError } = useToast()
    const defaultQuery = useQuery({ ...queries.defaultGraph(), enabled: isDefault })
    const agentQuery = useQuery({ ...queries.agentGraph(routeGraphId), enabled: !isDefault })
    const graphQuery = isDefault ? defaultQuery : agentQuery
    const graph = graphQuery.data ?? null
    const agent = useMemo<AgentRef | null>(() => (graph ? { graphId: graph.graphId, system: graph.isSystem } : null), [graph])
    const versionsQuery = useInfiniteQuery({
        ...queries.agentVersions(agent ?? { graphId: '', system: true }),
        enabled: agent !== null,
    })
    const [picked, setPicked] = useState<number[]>([])
    const [busy, setBusy] = useState(false)

    const pages = versionsQuery.data?.pages ?? []
    const versions = pages.flatMap((page) => page.versions)
    const published = pages[0]?.publishedVersion ?? null
    const draft = pages[0]?.draft ?? null
    const name = graph?.name ?? (isDefault ? 'Conversation default' : routeGraphId)
    const editorPath = editorPathOf(kind, graph?.graphId ?? routeGraphId)
    const [older, newer] = [...picked].sort((a, b) => a - b)

    const togglePick = (version: number) =>
        setPicked((current) => (current.includes(version) ? current.filter((v) => v !== version) : [...current, version].slice(-2)))

    const restore = async (version: number) => {
        if (!agent) return
        const confirmed = await confirm({
            title: `Restore v${version}`,
            message: draft
                ? `This replaces your draft with v${version}. Commit it in the editor to publish it.`
                : `This puts v${version} into your draft. Commit it in the editor to publish it.`,
            confirmWord: 'RESTORE',
            confirmLabel: 'Restore',
            danger: false,
        })
        if (!confirmed) return
        setBusy(true)
        try {
            await restoreVersion(agent, { version, rev: draft?.rev ?? null })
            showToast(`v${version} is in your draft. Commit it to publish it.`)
            navigate(editorPath)
        } catch (e) {
            showError(e, 'Restoring the version failed')
        } finally {
            setBusy(false)
        }
    }

    const discard = async () => {
        if (!agent || !draft) return
        const confirmed = await confirm({
            title: 'Discard your draft',
            message: 'Its changes are lost. The published version stays as it is.',
            confirmWord: 'DISCARD',
            confirmLabel: 'Discard draft',
        })
        if (!confirmed) return
        setBusy(true)
        try {
            await discardDraft(agent, draft.rev)
            showToast('Draft discarded')
            await queryClient.invalidateQueries({ queryKey: queries.agentVersions(agent).queryKey })
        } catch (e) {
            showError(e, 'Discarding the draft failed')
        } finally {
            setBusy(false)
        }
    }

    let body
    if (graphQuery.isPending || (agent !== null && versionsQuery.isPending)) {
        body = <LoadingCard label="Loading the history…" />
    } else if (graphQuery.isError || !graph) {
        body = <ErrorCard title="The agent could not be loaded" error={graphQuery.error} onRetry={() => void graphQuery.refetch()} />
    } else if (versionsQuery.isError) {
        body = <ErrorCard title="The history could not be loaded" error={versionsQuery.error} onRetry={() => void versionsQuery.refetch()} />
    } else {
        body = (
            <>
                <p className={styles.intro}>Every committed version, newest first. Tick two to compare them, or restore one into your draft.</p>
                {draft && (
                    <SettingsCard aria-label="Your draft" data-testid="agent-history-draft">
                        <SettingsRow
                            label={`You have a draft from v${draft.baseVersion} that isn’t committed yet.`}
                            action={(
                                <div className={styles.actions}>
                                    <PillButton label="Open the editor" variant="secondary" size="sm" onClick={() => navigate(editorPath)} />
                                    <PillButton label="Discard draft" variant="secondary" size="sm" disabled={busy} onClick={() => void discard()} data-testid="agent-history-discard" />
                                </div>
                            )}
                        />
                    </SettingsCard>
                )}
                {agent && older !== undefined && newer !== undefined && (
                    <VersionCompare agent={agent} older={older} newer={newer} onClose={() => setPicked([])} />
                )}
                <SettingsCard title="Versions" data-testid="agent-history-versions">
                    {versions.map((summary) => {
                        const current = summary.version === published
                        const facts = [dateTime(summary.createdAt), `By ${authorOf(summary)}`]
                        return (
                            <SettingsRow
                                key={summary.version}
                                label={(
                                    <span className={styles.title}>
                                        {reasonOf(summary)}
                                        <StatusPill kind={current ? 'ok' : 'neutral'}>{current ? `v${summary.version} · published` : `v${summary.version}`}</StatusPill>
                                    </span>
                                )}
                                description={facts.join(' · ')}
                                action={(
                                    <div className={styles.actions}>
                                        <label className={styles.pick}>
                                            <input
                                                type="checkbox"
                                                checked={picked.includes(summary.version)}
                                                onChange={() => togglePick(summary.version)}
                                                data-testid={`agent-history-pick-${summary.version}`}
                                            />
                                            Compare
                                        </label>
                                        {(!current || draft) && (
                                            <PillButton
                                                label={`Restore v${summary.version}`}
                                                variant="secondary"
                                                size="sm"
                                                disabled={busy}
                                                onClick={() => void restore(summary.version)}
                                                data-testid={`agent-history-restore-${summary.version}`}
                                            />
                                        )}
                                    </div>
                                )}
                                data-testid={`agent-history-v${summary.version}`}
                            >
                                {summary.message && <p className={styles.message}>“{summary.message}”</p>}
                            </SettingsRow>
                        )
                    })}
                </SettingsCard>
                {versionsQuery.hasNextPage && (
                    <PillButton
                        label="Show older versions"
                        variant="secondary"
                        size="sm"
                        disabled={versionsQuery.isFetchingNextPage}
                        onClick={() => void versionsQuery.fetchNextPage()}
                        data-testid="agent-history-more"
                    />
                )}
            </>
        )
    }

    return (
        <AdminPage
            title="History"
            subtitle={name}
            crumbs={[{ label: name, to: editorPath }, { label: 'History' }]}
            data-testid="agent-history-page"
        >
            <div className={styles.page}>{body}</div>
        </AdminPage>
    )
}
