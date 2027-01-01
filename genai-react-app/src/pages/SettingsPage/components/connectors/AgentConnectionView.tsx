import React from 'react'
import { useTranslation } from 'react-i18next'
import { Breadcrumbs, Icon, RadioButtonGroup, SettingsCard, SettingsRow, StatusPill, ToggleRow } from '@genflowly/component-library'
import { commandLine } from '../../../../utils/commandLine'
import { MacAgentConnection, MacHarnessConnections, MacToolPermission } from '../../../../utils/macBridge'
import { connectionName, connectionWhere, defaultPermission, logoFor, statusPill, toolsOf } from './agentConnectionText'
import styles from './Connections.module.scss'

const PERMISSIONS: MacToolPermission[] = ['allow', 'ask', 'off']

/** Scopes whose entry belongs to one folder, so the folder is worth showing. */
const FOLDER_SCOPES: MacAgentConnection['scope'][] = ['folder', 'project']

interface Props {
    harness: MacHarnessConnections
    connection: MacAgentConnection
    onBack: () => void
    onSetOn: (on: boolean) => void
    /** Absent in a Mac app that can't keep a tool's permission yet: the tools are shown, not edited. */
    onSetPermission?: (tool: string, permission: MacToolPermission) => void
}

/**
 * One connection a coding agent holds, opened: where it is, that the agent keeps its sign-in, the
 * switch for Unbiase runs, and its tools with Allow, Ask or Off each once the agent names them.
 */
export function AgentConnectionView({ harness, connection, onBack, onSetOn, onSetPermission }: Props): React.ReactElement {
    const { t } = useTranslation()
    const name = connectionName(connection)
    const where = connectionWhere(connection)
    const pill = statusPill(connection)
    const logo = logoFor(name)
    const tools = toolsOf(connection)
    const agent = harness.name

    const permissionLabel = (permission: MacToolPermission) => t(`settingsPage.connectorsSettings.permission.${permission}`)

    return (
        <div className={styles.page} data-testid={`agent-view-${connection.id}`}>
            <Breadcrumbs
                className={styles.crumbs}
                items={[{ label: t('settingsPage.connectorsSettings.yourConnectors'), onClick: onBack }, { label: name }]}
                data-testid="connection-crumbs"
            />
            <div className={styles.viewHeader}>
                <span className={styles.mark} aria-hidden="true">
                    {logo ? <Icon src={logo} size={20} /> : <span className={styles.letter}>{name.charAt(0).toUpperCase()}</span>}
                </span>
                <h3 className={styles.viewTitle}>{name}</h3>
                <StatusPill kind={pill.kind} data-testid="agent-view-status">{t(pill.key, { agent })}</StatusPill>
            </div>

            <SettingsCard title={t('settingsPage.connectorsSettings.connectionCard')}>
                <ToggleRow
                    label={t('settingsPage.connectorsSettings.useInAgentRuns', { agent })}
                    checked={connection.on}
                    onChange={onSetOn}
                    data-testid="agent-view-switch"
                />
                {connection.address && (
                    <SettingsRow
                        label={t('settingsPage.connectorsSettings.address')}
                        action={<span className={styles.monoValue}>{connection.address}</span>}
                        data-testid="agent-view-address"
                    />
                )}
                {connection.command && (
                    <SettingsRow
                        label={t('settingsPage.connectorsSettings.command')}
                        action={<span className={styles.monoValue}>{commandLine(connection.command.program, connection.command.args)}</span>}
                        data-testid="agent-view-command"
                    />
                )}
                {!connection.address && !connection.command && where.key && (
                    <SettingsRow
                        label={t('settingsPage.connectorsSettings.where')}
                        action={<span className={styles.value}>{t(where.key, where.params)}</span>}
                        data-testid="agent-view-where"
                    />
                )}
                {connection.folder && FOLDER_SCOPES.includes(connection.scope) && (
                    <SettingsRow
                        label={t('settingsPage.connectorsSettings.folder')}
                        action={<span className={styles.monoValue}>{connection.folder}</span>}
                        data-testid="agent-view-folder"
                    />
                )}
                <SettingsRow
                    label={t('settingsPage.connectorsSettings.signIn')}
                    action={<span className={styles.value}>{t('settingsPage.connectorsSettings.keptBy', { agent })}</span>}
                    data-testid="agent-view-sign-in"
                />
            </SettingsCard>

            {tools.length === 0 && harness.harness === 'claude-code' && connection.kind !== 'chrome' && (
                <p className={styles.note} data-testid="agent-view-tools-later">
                    {t('settingsPage.connectorsSettings.toolsAfterRun', { agent })}
                </p>
            )}

            {tools.length > 0 && (
                <SettingsCard
                    title={t('settingsPage.connectorsSettings.toolsCard')}
                    hint={t('settingsPage.connectorsSettings.toolCount', { count: tools.length })}
                    data-testid="agent-view-tools"
                >
                    {tools.map(tool => {
                        const permission = connection.permissions[tool.name] ?? defaultPermission(connection, tool)
                        const toolName = tool.title || tool.name
                        return (
                            <div key={tool.name} className={styles.toolRow} data-testid={`agent-tool-${tool.name}`}>
                                <span className={styles.toolText}>
                                    <span className={styles.toolName}>{toolName}</span>
                                    {tool.description && <span className={styles.toolDescription}>{tool.description}</span>}
                                </span>
                                {onSetPermission ? (
                                    <RadioButtonGroup
                                        options={PERMISSIONS.map(id => ({ id, label: permissionLabel(id) }))}
                                        selectedValues={[permission]}
                                        onChange={([next]) => {
                                            if (next && next !== permission) onSetPermission(tool.name, next as MacToolPermission)
                                        }}
                                        aria-label={t('settingsPage.connectorsSettings.permissionFor', { tool: toolName })}
                                        data-testid={`agent-tool-permission-${tool.name}`}
                                    />
                                ) : (
                                    <StatusPill data-testid={`agent-tool-permission-${tool.name}`}>{permissionLabel(permission)}</StatusPill>
                                )}
                            </div>
                        )
                    })}
                </SettingsCard>
            )}
        </div>
    )
}
