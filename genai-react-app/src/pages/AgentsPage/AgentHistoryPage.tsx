import React, { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { useTranslation } from 'react-i18next'
import { DetailShell } from '../../components/DetailPage/DetailParts'
import VersionHistory from '../../components/VersionHistory/VersionHistory'
import { useAuth } from '../../context/AuthContext'
import { useResponsiveBreakpoints } from '../../hooks/useResponsiveBreakpoints'
import { Agent } from '../../models/agents.models'
import { getAgent, getCachedAgent } from '../../services/agentsService'

/** An agent's versions: compare any two, restore one into your draft. */
export default function AgentHistoryPage(): React.ReactElement {
    const { t } = useTranslation()
    const navigate = useNavigate()
    const { isNarrow } = useResponsiveBreakpoints()
    const { getAccessTokenSilently } = useAuth()
    const { graphId = '' } = useParams<{ graphId: string }>()
    const [agent, setAgent] = useState<Agent | null>(() => getCachedAgent(graphId) ?? null)
    const editorPath = `/agents/${encodeURIComponent(graphId)}`

    useEffect(() => {
        let cancelled = false
        getAccessTokenSilently()
            .then(token => getAgent(token, graphId))
            .then(found => { if (!cancelled) setAgent(found) })
            .catch(() => undefined)
        return () => { cancelled = true }
    }, [graphId, getAccessTokenSilently])

    return (
        <DetailShell
            narrow={isNarrow}
            title={t('versionHistory.title')}
            subtitle={agent?.name}
            breadcrumbs={[
                { label: t('agentsPage.agentsPage.title'), onClick: () => navigate('/agents') },
                { label: agent?.name ?? graphId, onClick: () => navigate(editorPath) },
                { label: t('versionHistory.title') },
            ]}
            back={{ label: t('versionHistory.backToAgent'), to: editorPath }}
            data-testid="agent-history-page"
        >
            <VersionHistory
                type="agents"
                entityId={graphId}
                editable={!!agent && !agent.isSystem}
                onRestored={() => navigate(editorPath)}
                onOpenDraft={() => navigate(editorPath)}
            />
        </DetailShell>
    )
}
