import { PillButton, SettingsCard } from '@genflowly/component-library'
import { ICONS } from '../../constants/icons'
import { agentCategory, categoryLabel } from '../../lib/agents'
import { longDate } from '../../lib/format'
import { AgentResponse } from '../../models/requestAgents.models'
import { AgentPath, stepsSummary } from './agentPath'
import { ServedAction } from './AgentTile'
import styles from './AgentDock.module.css'

/** What the agent serves, in words: the conversation default, its actions, or nothing yet. */
export function servesText(agent: AgentResponse, served: ServedAction[]): string {
    const parts = served.map((action) => (action.on ? action.label : `${action.label} (off)`))
    if (agent.isDefault) parts.unshift('Conversation default')
    return parts.length > 0 ? parts.join(', ') : 'Nothing yet'
}

interface AgentDetailsCardProps {
    agent: AgentResponse
    path: AgentPath
    served: ServedAction[]
    createdBy: string
}

/** The selected agent's facts, in the dock and under the phone's "Desktop screen needed". */
export function AgentDetailsCard({ agent, path, served, createdBy }: AgentDetailsCardProps) {
    return (
        <SettingsCard title="Details" icon={ICONS.INFO} data-testid="agent-details">
            <dl className={styles.kv}>
                <dt>Name</dt><dd>{agent.name}</dd>
                <dt>Category</dt><dd>{categoryLabel(agentCategory(agent))}</dd>
                <dt>Serves</dt><dd>{servesText(agent, served)}</dd>
                <dt>Steps</dt><dd>{stepsSummary(path) || '—'}</dd>
                <dt>Max rounds</dt><dd>{agent.maxIterations}</dd>
                {path.toolNames.length > 0 && (<><dt>Tools</dt><dd className={styles.tools}>{path.toolNames.join(', ')}</dd></>)}
                <dt>Created by</dt><dd>{createdBy}</dd>
                {(agent.updatedAt || agent.createdAt) && (<><dt>Updated</dt><dd>{longDate(agent.updatedAt ?? agent.createdAt)}</dd></>)}
            </dl>
        </SettingsCard>
    )
}

interface AgentActionsCardProps {
    agent: AgentResponse
    busy: boolean
    onOpen: () => void
    /** One-step agents only: their settings form. */
    onEditSettings?: () => void
    onPublishCopy: () => void
    /** Absent when the agent cannot be deleted here. */
    onDelete?: () => void
}

/** What an admin does with the selected agent. */
export function AgentActionsCard({ agent, busy, onOpen, onEditSettings, onPublishCopy, onDelete }: AgentActionsCardProps) {
    return (
        <SettingsCard title="Actions" icon={ICONS.STEPS} data-testid="agent-actions">
            <div className={styles.buttons}>
                <PillButton label="Open in editor" size="sm" className={styles.block} onClick={onOpen} data-testid="agent-open-editor" />
                {onEditSettings && (
                    <PillButton
                        label="Edit settings"
                        icon={ICONS.EDIT}
                        iconSize={12}
                        variant="secondary"
                        size="sm"
                        className={styles.block}
                        disabled={busy}
                        onClick={onEditSettings}
                        data-testid="agent-edit-settings"
                    />
                )}
                <PillButton
                    label={busy ? 'Publishing…' : 'Publish a copy'}
                    icon={ICONS.GIT_FORK}
                    iconSize={14}
                    variant="secondary"
                    size="sm"
                    className={styles.block}
                    disabled={busy}
                    onClick={onPublishCopy}
                    data-testid="agent-publish-copy"
                />
                {onDelete ? (
                    <PillButton
                        label="Delete"
                        icon={ICONS.TRASH}
                        iconSize={12}
                        variant="danger"
                        size="sm"
                        className={styles.block}
                        disabled={busy}
                        onClick={onDelete}
                        data-testid="agent-delete"
                    />
                ) : (
                    <span className={styles.note} data-testid="agent-delete-note">
                        {agent.isDefault
                            ? 'The conversation default cannot be deleted. Replace it from the editor.'
                            : 'Agents the System published cannot be deleted here. Edit one in place, or publish a copy.'}
                    </span>
                )}
            </div>
        </SettingsCard>
    )
}
