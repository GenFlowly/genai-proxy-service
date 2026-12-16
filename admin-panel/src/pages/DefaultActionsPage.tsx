import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { InputSelectWithHint, PillButton, SettingsCard, SettingsRow, StatusPill, Switch } from '@genflowly/component-library'
import type { KnowledgeItem } from '@genflowly/component-library'
import { queries } from '../api/queries'
import { RequestAgentMapStatus } from '../models/requestAgents.models'
import { deleteRequestAgentMapEntry, putRequestAgentMapEntry } from '../services/requestAgentsService'
import { actionLabel, actionVariables, isActionMapped, mappableAgents } from '../lib/agents'
import { shortDate } from '../lib/format'
import { ErrorCard, LoadingCard } from '../components/LoadState'
import AdminPage from '../shell/AdminPage'
import { useConfirm } from '../shell/ConfirmContext'
import { useShell } from '../shell/ShellContext'
import { useToast } from '../shell/ToastContext'
import styles from './DefaultActionsPage.module.css'

const KNOWLEDGE: KnowledgeItem[] = [
    {
        title: 'What an action is',
        text: 'Something the app does on its own: naming a chat, building a persona, learning about a person. Each runs one System agent.',
    },
    {
        title: 'Remapping',
        text: 'Pick another agent. Every instance picks the change up within a minute.',
    },
    {
        title: 'Disabling',
        text: 'The action stops for everyone until it is mapped again. There is no fallback.',
    },
]

interface MappingForm {
    requestType: string
    graphId: string
    enabled: boolean
}

/**
 * Every action the app performs on its own and the agent that serves it, plus the conversation
 * default agent. Agents are made on the Agents page; this page only assigns them.
 */
export default function DefaultActionsPage() {
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const confirm = useConfirm()
    const { isPhone } = useShell()
    const { showToast, showError } = useToast()
    const mapQuery = useQuery(queries.requestAgentMap())
    const agentsQuery = useQuery(queries.agents())
    const graphQuery = useQuery(queries.defaultGraph())
    const [form, setForm] = useState<MappingForm | null>(null)
    const [busy, setBusy] = useState<string | null>(null)

    const entries = mapQuery.data?.entries ?? []
    const agents = useMemo(() => mappableAgents(agentsQuery.data?.agents ?? []), [agentsQuery.data])
    const agentName = (graphId: string | undefined) =>
        (agentsQuery.data?.agents ?? []).find((agent) => agent.graphId === graphId)?.name
    const defaultGraph = graphQuery.data ?? null
    const mappedCount = entries.filter(isActionMapped).length
    const offCount = entries.length - mappedCount

    const refresh = () => queryClient.invalidateQueries({ queryKey: queries.requestAgentMap().queryKey })

    const openForm = (entry: RequestAgentMapStatus) => setForm({
        requestType: entry.requestType,
        graphId: entry.ddbEntry?.graphId ?? '',
        enabled: entry.ddbEntry?.enabled ?? true,
    })

    const save = async () => {
        if (!form?.graphId) return
        setBusy(form.requestType)
        try {
            await putRequestAgentMapEntry(form.requestType, { graphId: form.graphId, enabled: form.enabled })
            setForm(null)
            showToast(form.enabled
                ? 'Mapping saved. Every instance picks it up within a minute.'
                : 'Mapping saved as disabled. The action is off until it is enabled.')
            await refresh()
        } catch (e) {
            showError(e, 'Failed to save mapping')
        } finally {
            setBusy(null)
        }
    }

    const disable = async (entry: RequestAgentMapStatus) => {
        const label = actionLabel(entry)
        const confirmed = await confirm({
            title: `Disable ${label}?`,
            message: 'The action stops for everyone until it is mapped again. There is no fallback.',
            confirmWord: 'DISABLE',
            confirmLabel: 'Disable action',
        })
        if (!confirmed) return
        setBusy(entry.requestType)
        try {
            await deleteRequestAgentMapEntry(entry.requestType)
            if (form?.requestType === entry.requestType) setForm(null)
            showToast(`${label} is off until it is mapped again`)
            await refresh()
        } catch (e) {
            showError(e, 'Failed to disable the action')
        } finally {
            setBusy(null)
        }
    }

    const statusPill = (entry: RequestAgentMapStatus) => {
        if (isActionMapped(entry)) return <StatusPill kind="ok">Mapped</StatusPill>
        if (isPhone) return <StatusPill kind="warn">Off</StatusPill>
        return entry.ddbEntry?.enabled === false
            ? <StatusPill kind="warn">Disabled · action off</StatusPill>
            : <StatusPill kind="warn">No agent · action off</StatusPill>
    }

    const actionCard = (entry: RequestAgentMapStatus) => {
        const rt = entry.requestType
        const mapped = isActionMapped(entry)
        const editing = form?.requestType === rt
        const working = busy === rt
        const variables = actionVariables(entry)
        const stored = entry.ddbEntry
        const who = stored && [stored.updatedBy, shortDate(stored.updatedAt)].filter(Boolean).join(' · ')
        return (
            <SettingsCard
                key={rt}
                title={actionLabel(entry)}
                pills={statusPill(entry)}
                hint={!isPhone && who ? who : undefined}
                danger={!mapped}
                data-testid={`action-card-${rt}`}
            >
                <SettingsRow
                    label={agentName(stored?.graphId) ?? stored?.graphId ?? 'No agent'}
                    description={variables.length > 0 ? (
                        <span className={styles.variables}>
                            Variables{variables.map((variable) => <span key={variable} className={styles.mono}>{variable}</span>)}
                        </span>
                    ) : undefined}
                    action={editing ? (
                        <PillButton label="Cancel" variant="secondary" size="sm" disabled={working} onClick={() => setForm(null)} data-testid={`action-cancel-${rt}`} />
                    ) : (
                        <div className={styles.buttons}>
                            <PillButton
                                label={mapped ? 'Remap' : 'Map agent'}
                                variant="secondary"
                                size="sm"
                                disabled={working}
                                onClick={() => openForm(entry)}
                                data-testid={`action-remap-${rt}`}
                            />
                            {stored?.enabled && (
                                <PillButton
                                    label="Disable"
                                    variant="secondary"
                                    size="sm"
                                    disabled={working}
                                    onClick={() => void disable(entry)}
                                    data-testid={`action-disable-${rt}`}
                                />
                            )}
                        </div>
                    )}
                />
                {editing && (
                    <div className={isPhone ? styles.formStacked : styles.form} data-testid={`action-form-${rt}`}>
                        <InputSelectWithHint
                            hint="Agent"
                            value={form.graphId}
                            onChange={(graphId) => setForm({ ...form, graphId })}
                            options={agents.map((agent) => ({ value: agent.graphId, label: agent.name }))}
                            placeholder={agents.length > 0 ? 'Select an agent' : 'No agents to map yet'}
                            layout={isPhone ? 'stacked' : 'inline'}
                            className={styles.picker}
                            data-testid={`action-agent-${rt}`}
                        />
                        <span className={styles.toggle}>
                            <Switch
                                checked={form.enabled}
                                onChange={(enabled) => setForm({ ...form, enabled })}
                                label="Enabled"
                                disabled={working}
                                data-testid={`action-enabled-${rt}`}
                            />
                            <span>Enabled</span>
                        </span>
                        <PillButton
                            label={working ? 'Saving…' : 'Save mapping'}
                            size={isPhone ? 'lg' : 'md'}
                            className={isPhone ? styles.block : undefined}
                            disabled={working || !form.graphId}
                            onClick={() => void save()}
                            data-testid={`action-save-${rt}`}
                        />
                    </div>
                )}
            </SettingsCard>
        )
    }

    const loading = mapQuery.isPending || agentsQuery.isPending || graphQuery.isPending
    const failed = [mapQuery, agentsQuery, graphQuery].find((query) => query.isError && !query.data)

    return (
        <AdminPage
            title="Default actions"
            subtitle={mapQuery.data ? `Agents · ${mappedCount} of ${entries.length} mapped` : undefined}
            status={mapQuery.data && (
                <>
                    <StatusPill kind="ok">{mappedCount} of {entries.length} mapped</StatusPill>
                    {offCount > 0 && <StatusPill kind="warn">{offCount} off</StatusPill>}
                </>
            )}
            knowledge={KNOWLEDGE}
            legacy={false}
            data-testid="default-actions-page"
        >
            {loading ? (
                <LoadingCard label="Loading the default actions…" />
            ) : failed ? (
                <ErrorCard title="The default actions could not be loaded" error={failed.error} onRetry={() => void failed.refetch()} />
            ) : (
                <>
                    {entries.map(actionCard)}
                    <SettingsCard
                        title="Conversation default agent"
                        pills={defaultGraph ? <StatusPill kind="ok">Published</StatusPill> : <StatusPill kind="warn">Not published</StatusPill>}
                        data-testid="action-card-conversation-default"
                    >
                        <SettingsRow
                            label={defaultGraph?.name ?? 'No default agent published yet'}
                            description={defaultGraph ? [
                                defaultGraph.nodes.map((node) => node.name).join(', '),
                                isPhone ? null : 'serves every chat without an own default agent',
                            ].filter(Boolean).join(' · ') : undefined}
                            action={isPhone ? undefined : (
                                <PillButton
                                    label={defaultGraph ? 'Open in editor' : 'Create in editor'}
                                    variant="secondary"
                                    size="sm"
                                    onClick={() => navigate('/default-agents/default-graph')}
                                    data-testid="action-open-default-graph"
                                />
                            )}
                        />
                    </SettingsCard>
                </>
            )}
        </AdminPage>
    )
}
