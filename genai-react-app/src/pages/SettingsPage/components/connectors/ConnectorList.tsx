import React from 'react'
import { useTranslation } from 'react-i18next'
import { PillButton, StatusPill, Switch } from '@genflowly/component-library'
import { ICONS } from '../../../../constants/icons'
import { Connector } from '../../../../services/connectorsService'
import { shownAddress } from '../../../../utils/keyAddress'
import { MacAgentConnection, MacHarnessConnections } from '../../../../utils/macBridge'
import { connectionName, connectionWhere, logoFor, statusPill } from './agentConnectionText'
import { ConnectionGroup, ConnectionRow } from './ConnectionRow'
import type { AgentListing } from './useAgentConnections'
import type { Places } from './useMacConnectorState'
import styles from './Connections.module.scss'

interface Props {
    connectors: Connector[]
    loading: boolean
    placesOf: (connector: Connector) => Places
    onOpenConnector: (connector: Connector) => void
    agents: AgentListing
    onOpenAgentConnection: (connection: MacAgentConnection) => void
    onSetAgentConnectionOn: (connection: MacAgentConnection, on: boolean) => void
    onAdd: () => void
    /** What goes under the groups (keys an earlier Mac app left). */
    footer?: React.ReactNode
}

/**
 * What the person has connected: Unbiase's connectors, used everywhere, and in the Mac app each
 * installed coding agent's own connections, used in that agent's runs. An agent that isn't
 * installed has no group. Each row opens the connection; an agent's row has its switch.
 */
export function ConnectorList({
    connectors, loading, placesOf, onOpenConnector, agents, onOpenAgentConnection, onSetAgentConnectionOn, onAdd, footer,
}: Props): React.ReactElement {
    const { t } = useTranslation()

    const renderConnector = (connector: Connector) => {
        const { cloud, macs } = placesOf(connector)
        const id = connector.id
        return (
            <ConnectionRow
                key={id}
                name={connector.label}
                where={shownAddress(connector.ref)}
                whereMono
                logo={logoFor(connector.label)}
                onOpen={() => onOpenConnector(connector)}
                trailing={(
                    <>
                        <span className={styles.count} data-testid={`connector-tools-${id}`}>
                            {t('settingsPage.connectorsSettings.toolCount', { count: connector.toolCount })}
                        </span>
                        {cloud && (
                            <StatusPill kind="ok" data-testid={`connector-cloud-${id}`}>
                                {t('settingsPage.connectorsSettings.syncedWithCloud')}
                            </StatusPill>
                        )}
                        {macs.map(mac => (
                            <StatusPill key={mac.id} kind="ok" data-testid={`connector-mac-${id}-${mac.id}`}>
                                {mac.name}
                            </StatusPill>
                        ))}
                        {!cloud && macs.length === 0 && (
                            <StatusPill kind="warn" data-testid={`connector-nowhere-${id}`}>
                                {t('settingsPage.connectorsSettings.keyNeeded')}
                            </StatusPill>
                        )}
                    </>
                )}
                data-testid={`connector-row-${id}`}
            />
        )
    }

    const renderAgentConnection = (harness: MacHarnessConnections, connection: MacAgentConnection) => {
        const name = connectionName(connection)
        const where = connectionWhere(connection)
        const pill = statusPill(connection)
        return (
            <ConnectionRow
                key={connection.id}
                name={name}
                where={where.text ?? t(where.key!, where.params)}
                whereMono={where.mono}
                logo={logoFor(name)}
                onOpen={() => onOpenAgentConnection(connection)}
                trailing={(
                    <StatusPill kind={pill.kind} data-testid={`agent-status-${connection.id}`}>
                        {t(pill.key, { agent: harness.name })}
                    </StatusPill>
                )}
                control={(
                    <Switch
                        checked={connection.on}
                        onChange={on => onSetAgentConnectionOn(connection, on)}
                        label={t('settingsPage.connectorsSettings.useInRuns', { name, agent: harness.name })}
                        data-testid={`agent-switch-${connection.id}`}
                    />
                )}
                data-testid={`agent-row-${connection.id}`}
            />
        )
    }

    const harnessNote = (harness: MacHarnessConnections) => {
        const codes = [harness.error, harness.statusError].filter((code): code is NonNullable<typeof code> => !!code)
        return codes.map(code => (
            <p key={code} className={styles.note} data-testid={`agent-note-${harness.harness}-${code}`}>
                {t(`settingsPage.connectorsSettings.agentErrors.${code}`, { agent: harness.name, defaultValue: t('settingsPage.connectorsSettings.agentReadErrorToast') })}
            </p>
        ))
    }

    return (
        <div className={styles.page} data-testid="connector-list">
            <div className={styles.header}>
                <h3 className={styles.title}>{t('settingsPage.connectorsSettings.yourConnectors')}</h3>
                <PillButton
                    onClick={onAdd}
                    label={t('settingsPage.connectorsSettings.addConnector')}
                    icon={ICONS.PLUS}
                    data-testid="add-connector"
                />
            </div>

            <ConnectionGroup
                title={t('settingsPage.connectorsSettings.unbiaseGroup')}
                hint={t('settingsPage.connectorsSettings.unbiaseGroupHint')}
                data-testid="connector-group-unbiase"
            >
                {loading ? (
                    <p className={styles.note}>{t('settingsPage.connectorsSettings.loading')}</p>
                ) : connectors.length === 0 ? (
                    <p className={styles.note}>{t('settingsPage.connectorsSettings.noConnectorsYet')}</p>
                ) : connectors.map(renderConnector)}
            </ConnectionGroup>

            {agents.status === 'loading' && (
                <p className={styles.note} data-testid="agent-connections-loading">{t('settingsPage.connectorsSettings.agentsLoading')}</p>
            )}
            {agents.status === 'failed' && (
                <p className={styles.note} data-testid="agent-connections-failed">{t('settingsPage.connectorsSettings.agentReadErrorToast')}</p>
            )}
            {agents.status === 'ready' && agents.harnesses.map(harness => (
                <ConnectionGroup
                    key={harness.harness}
                    title={harness.name}
                    hint={t('settingsPage.connectorsSettings.agentGroupHint', { agent: harness.name })}
                    data-testid={`connector-group-${harness.harness}`}
                >
                    {harnessNote(harness)}
                    {harness.connections.map(connection => renderAgentConnection(harness, connection))}
                    {harness.connections.length === 0 && !harness.error && (
                        <p className={styles.note} data-testid={`agent-empty-${harness.harness}`}>
                            {t('settingsPage.connectorsSettings.agentNothing', { agent: harness.name })}
                        </p>
                    )}
                </ConnectionGroup>
            ))}

            {footer}
        </div>
    )
}
