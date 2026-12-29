import React, { useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useCustomerAgents } from '../../../../hooks/queries/useCustomerAgents'
import { saveAIConfigPreferences } from '../../../../services/saveAIConfigService'
import { useToast } from '../../../../context/ToastContext'
import { Agent } from '../../../../models/agents.models'
import styles from './AgentPickerWidget.module.scss'
import { SidebarWidget } from '@genflowly/component-library'
import { ICONS } from '../../../../constants/icons'
import { useSidebarWidget } from '../../../../hooks/useSidebarWidget'
import { useSpace } from '../../../../hooks/useSpace'
import { effectiveSpaceAgentId, spaceAgents } from '../../../../hooks/useSpaceAgents'
import { isReplaced } from '../../../../utils/changeOrder'
import CodeAgentNeeded from '../../../common/CodeAgentNeeded/CodeAgentNeeded'

/**
 * The Agent card: the agent (graph) a conversation runs through, out of the
 * agents of the page's space the customer can access (own + System-published).
 * Chat lists CONVERSATION agents; memory/title/instruction agents never belong
 * in a conversation. Build lists CODE agents and remembers its own pick, apart
 * from Chat's. No explicit pick on Chat (selectedAgentId=null) follows the
 * server-side default: the customer's default agent, else the System one.
 */
export default function AgentPickerWidget({ 'data-testid': testId }: { 'data-testid'?: string } = {}): React.ReactElement {
    const { t } = useTranslation()
    const { ai, auth } = useSidebarWidget()
    const space = useSpace()
    const building = space === 'build'
    const pick = (building ? ai.selectedCodeAgentId : ai.selectedAgentId) ?? null
    const setPick = building ? ai.setSelectedCodeAgentId : ai.setSelectedAgentId
    const { getAccessTokenSilently, isSignedOut } = auth
    const { showToast } = useToast()

    // Shared query (one /agents request per login at most): the cached copy
    // paints instantly; other consumers reuse the same data.
    const { data: agentsData, isError, isSuccess, isPlaceholderData } = useCustomerAgents()

    const agents = useMemo(() => spaceAgents(agentsData?.agents || [], space), [agentsData, space])
    const loadFailed = isError && !agentsData

    // The ONE agent this page's chats run: the pick when set, else the
    // default among them (Build: else its first Code agent).
    const defaultId = useMemo(() => effectiveSpaceAgentId(agents, space, pick), [agents, space, pick])

    // A stale pick (agent deleted since last visit) falls back to the graph
    // defaults rather than sending a graphId the server will reject. Judged on
    // the current list only: last session's copy may predate the agent.
    useEffect(() => {
        if (!isSuccess || isPlaceholderData) return
        if (pick && !agents.some(a => a.graphId === pick)) {
            setPick(null)
        }
    }, [isSuccess, isPlaceholderData, agents, pick, setPick])

    // Picking an agent MAKES it the page's default — stored locally and pushed
    // to the account preferences so it follows the user across devices;
    // localStorage keeps it working when the save fails.
    const handlePickId = (graphId: string) => {
        setPick(graphId)
        ;(async () => {
            try {
                const token = await getAccessTokenSilently()
                await saveAIConfigPreferences(token, {
                    aiConfigPreferences: building ? { preferredCodeAgentId: graphId } : { preferredAgentId: graphId },
                })
            } catch (err) {
                if (isReplaced(err)) return
                console.error('Failed to save agent preference:', err)
                showToast(t('sidebar.agentPickerWidget.failedToSave'))
            }
        })()
    }

    const optionLabel = (agent: Agent) => {
        const badges = [
            agent.isSystem ? t('sidebar.agentPickerWidget.systemBadge') : null,
            agent.graphId === defaultId ? t('sidebar.agentPickerWidget.defaultBadge') : null,
        ].filter(Boolean)
        return badges.length ? `${agent.name} (${badges.join(', ')})` : agent.name
    }

    const isEmpty = !isSignedOut && !loadFailed && agents.length === 0

    return (
        <SidebarWidget
            title={t('sidebar.agentPickerWidget.title')}
            icon={ICONS.USER_ROLE}
            bodyClassName={styles.body}
            data-testid={testId || 'agent-picker-widget'}
        >
            {isSignedOut && (
                <span className={styles.emptyText}>{t('sidebar.agentPickerWidget.pleaseLogInFirst')}</span>
            )}
            {loadFailed && (
                <span className={styles.errorText}>{t('sidebar.agentPickerWidget.failedToLoad')}</span>
            )}
            {isEmpty && (building && agentsData
                ? <CodeAgentNeeded className={styles.emptyText} />
                : <span className={styles.emptyText}>{t('sidebar.agentPickerWidget.noAgents')}</span>
            )}
            {agents.length > 0 && (
                <select
                    className={styles.agentSelect}
                    value={defaultId ?? ''}
                    onChange={e => handlePickId(e.target.value)}
                    data-testid="agent-picker-select"
                    aria-label={t('sidebar.agentPickerWidget.title')}
                >
                    {agents.map(agent => (
                        <option key={agent.graphId} value={agent.graphId} data-testid={`agent-option-${agent.graphId}`}>
                            {optionLabel(agent)}
                        </option>
                    ))}
                </select>
            )}
        </SidebarWidget>
    )
}
