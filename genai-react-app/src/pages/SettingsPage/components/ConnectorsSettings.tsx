import React, { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router'
import { PillButton, SettingsRow } from '@genflowly/component-library'
import { useAuth } from '../../../context/AuthContext'
import { useToast } from '../../../context/ToastContext'
import { getToolCredentialStatuses } from '../../../services/customerToolsService'
import { CatalogEntry, Connector, listConnectors } from '../../../services/connectorsService'
import { bridgeErrorText } from '../../../utils/serverMessage'
import { MacAgentConnection } from '../../../utils/macBridge'
import { useSettingsShell } from '../SettingsShellContext'
import { AddStart, ConnectorAddFlows } from './connectors/ConnectorAddFlows'
import { AgentConnectionView } from './connectors/AgentConnectionView'
import { ConnectorList } from './connectors/ConnectorList'
import { ConnectorView } from './connectors/ConnectorView'
import { useAgentConnections } from './connectors/useAgentConnections'
import { useMacConnectorState } from './connectors/useMacConnectorState'
import styles from './ConnectorsSettings.module.scss'

/**
 * Another page can open this one with the MCP server form filled in:
 * `?addMcp=<server address>&name=<what to call it>`. Nothing else is prefilled;
 * the key, if the server needs one, is typed here.
 */
const PREFILL_URL_PARAM = 'addMcp'
const PREFILL_NAME_PARAM = 'name'

/** The open connection, in the address so Back returns to the list: an Unbiase connector's id, or an agent connection's. */
const OPEN_PARAM = 'connection'
const AGENT_PARAM = 'agentConnection'

/**
 * Settings › Connectors: what the person has connected, one connection opened, or a connector
 * being added. Unbiase's connectors come from the cloud (or This Mac's engine); in the Mac app
 * each installed coding agent's own connections come from the Mac app, by id only.
 */
export function ConnectorsSettings(): React.ReactElement {
    const { t } = useTranslation()
    const { customerId, getAccessTokenSilently, hostIdentity, isAuthenticated } = useAuth()
    const { showToast } = useToast()
    const { narrow } = useSettingsShell()
    const [searchParams, setSearchParams] = useSearchParams()

    const [connectors, setConnectors] = useState<Connector[]>([])
    const [loadingList, setLoadingList] = useState(true)
    // The credential names with a key in the cloud, for a cloud that doesn't say `cloud` itself
    const [cloudRefs, setCloudRefs] = useState<string[]>([])
    // A new start remounts the add view, so nothing typed for another one is kept
    const [adding, setAdding] = useState<{ start: AddStart; key: number } | null>(null)
    const [removingOldKeys, setRemovingOldKeys] = useState(false)

    const mac = useMacConnectorState(connectors)
    const agents = useAgentConnections()

    const loadConnectors = useCallback(async () => {
        if (!isAuthenticated || !customerId) return
        try {
            setLoadingList(true)
            const token = await getAccessTokenSilently()
            const response = await listConnectors(token)
            setConnectors(response.connectors)
            const needsRefs = response.connectors.some(connector => connector.kind !== 'local' && connector.cloud === undefined)
            // Also for the versions of the keys, which a change made here names (keyChanges)
            const keys = await getToolCredentialStatuses(token).catch(error => {
                if (needsRefs) throw error
                console.error(error)
            })
            if (keys) setCloudRefs(keys.toolCredentialStatuses.filter(status => status.connected).map(status => status.toolType))
        } catch (error: any) {
            console.error(error)
            showToast(error.message || t('settingsPage.connectorsSettings.loadErrorToast'))
        } finally {
            setLoadingList(false)
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isAuthenticated, customerId, getAccessTokenSilently])

    useEffect(() => {
        loadConnectors()
    }, [loadConnectors])

    const startAdding = (start: AddStart) => setAdding(previous => ({ start, key: (previous?.key ?? 0) + 1 }))

    useEffect(() => {
        const address = searchParams.get(PREFILL_URL_PARAM)
        if (!address) return
        startAdding({ kind: 'mcp', url: address, name: searchParams.get(PREFILL_NAME_PARAM) ?? '' })
        // Read once: a reload or a Back later doesn't reopen the form
        setSearchParams({}, { replace: true })
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [searchParams])

    // The address and name go through the page's own prefill, as a link from another page would
    const handlePickCatalogEntry = (entry: CatalogEntry) => {
        setSearchParams({ [PREFILL_URL_PARAM]: entry.address, [PREFILL_NAME_PARAM]: entry.name }, { replace: true })
    }

    const openConnector = (connector: Connector) => {
        setAdding(null)
        setSearchParams({ [OPEN_PARAM]: connector.id })
    }

    const openAgentConnection = (connection: MacAgentConnection) => setSearchParams({ [AGENT_PARAM]: connection.id })

    const backToList = () => setSearchParams({})

    /** The Mac app names each key in a dialog of its own and waits for yes there. */
    const handleRemoveOldKeys = async () => {
        if (!mac.bridge?.removeOldConnectorKeys) return
        setRemovingOldKeys(true)
        try {
            await mac.bridge.removeOldConnectorKeys(mac.oldKeys)
        } catch (error) {
            console.error(error)
            showToast(bridgeErrorText(error, t('settingsPage.connectorsSettings.macErrorToast')))
        } finally {
            setRemovingOldKeys(false)
        }
        await mac.loadOldKeys()
    }

    const placesOf = (connector: Connector) => mac.placesOf(connector, cloudRefs, hostIdentity)

    const renderView = (): React.ReactElement => {
        if (adding) {
            return (
                <ConnectorAddFlows
                    key={adding.key}
                    start={adding.start}
                    connectors={connectors}
                    onChanged={loadConnectors}
                    onClose={() => setAdding(null)}
                    onPickCatalogEntry={handlePickCatalogEntry}
                    onOpenConnected={openConnector}
                />
            )
        }

        const openId = searchParams.get(OPEN_PARAM)
        const opened = openId ? connectors.find(connector => connector.id === openId) : undefined
        if (opened) {
            return (
                <ConnectorView
                    key={opened.id}
                    connector={opened}
                    connectors={connectors}
                    places={placesOf(opened)}
                    mac={mac}
                    onChanged={loadConnectors}
                    onBack={backToList}
                    onEditLocal={connector => startAdding({ kind: 'local', editing: connector })}
                />
            )
        }

        const agentId = searchParams.get(AGENT_PARAM)
        if (agentId && agents.listing.status === 'ready') {
            for (const harness of agents.listing.harnesses) {
                const connection = harness.connections.find(c => c.id === agentId)
                if (connection) {
                    return (
                        <AgentConnectionView
                            harness={harness}
                            connection={connection}
                            onBack={backToList}
                            onSetOn={on => void agents.setOn(connection.id, on)}
                            onSetPermission={agents.setPermission && ((tool, permission) => void agents.setPermission!(connection.id, tool, permission))}
                        />
                    )
                }
            }
        }

        return (
            <ConnectorList
                connectors={connectors}
                loading={loadingList}
                placesOf={placesOf}
                onOpenConnector={openConnector}
                agents={agents.listing}
                onOpenAgentConnection={openAgentConnection}
                onSetAgentConnectionOn={(connection, on) => void agents.setOn(connection.id, on)}
                onAdd={() => startAdding({ kind: 'chooser' })}
                footer={mac.oldKeys.length > 0 && (
                    <SettingsRow
                        label={t('settingsPage.connectorsSettings.oldKeys', { count: mac.oldKeys.length, keys: mac.oldKeys.join(', ') })}
                        action={(
                            <PillButton
                                onClick={() => void handleRemoveOldKeys()}
                                label={removingOldKeys
                                    ? t('settingsPage.connectorsSettings.removingLabel')
                                    : t('settingsPage.connectorsSettings.remove')}
                                variant="secondary"
                                size={narrow ? 'lg' : 'md'}
                                disabled={removingOldKeys}
                                data-testid="remove-old-keys"
                            />
                        )}
                        data-testid="old-connector-keys"
                    />
                )}
            />
        )
    }

    return <div className={styles.container}>{renderView()}</div>
}
