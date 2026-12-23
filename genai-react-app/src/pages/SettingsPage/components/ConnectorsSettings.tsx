import React, { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router'
import { useAuth } from '../../../context/AuthContext'
import { useToast } from '../../../context/ToastContext'
import { InputTextWithHint, PillButton, StatusPill } from '@genflowly/component-library'
import { ICONS } from '../../../constants/icons'
import { getToolCredentialStatuses, storeToolCredentials } from '../../../services/customerToolsService'
import {
    Connector,
    ConnectorKind,
    DEFAULT_SPEC_CREDENTIAL_KEY,
    MAX_IMPORTED_OPERATIONS,
    MCP_AUTH_HEADERS,
    MCP_CREDENTIAL_KEY,
    McpDiscoveryResult,
    SaveLocalMcpServerRequest,
    SpecPreviewResult,
    addLocalMcpServer,
    changeLocalMcpServer,
    connectMcpConnector,
    credentialKeysForOperations,
    disconnectConnector,
    discoverMcpConnector,
    importSpecConnector,
    listConnectors,
    previewSpecConnector,
    suggestedCredentialRef,
} from '../../../services/connectorsService'
import styles from './ConnectorsSettings.module.scss'
import { serverMessageText } from '../../../utils/serverMessage'
import { MacSecretStatus, MacTestOutcome, macBridge } from '../../../utils/macBridge'
import { useSettingsShell } from '../SettingsShellContext'

/** Credentials stored from this page are plain secret values, not OAuth. */
const AUTH_TYPE = 'api_key'

/** Where imported drafts land, so the page can point at them. */
const TOOLS_PATH = '/settings/connectors/tools'

/**
 * Another page can open this one with the MCP server form filled in:
 * `?addMcp=<server address>&name=<what to call it>`. Nothing else is prefilled;
 * the key, if the server needs one, is typed here.
 */
const PREFILL_URL_PARAM = 'addMcp'
const PREFILL_NAME_PARAM = 'name'

const isHttps = (url: string): boolean => url.trim().toLowerCase().startsWith('https://')

/** The address's host, for a server that gives itself no name. */
const hostOf = (address: string): string => {
    try {
        return new URL(address.trim()).host
    } catch {
        return address.trim()
    }
}

/** One entry per non-empty line: arguments and secret names are typed one per line. */
const linesOf = (text: string): string[] => text.split('\n').map(line => line.trim()).filter(Boolean)

/** The first name listed twice, if any. */
const repeatedName = (names: string[]): string | undefined => (
    names.find((name, index) => names.indexOf(name) !== index)
)

/** A local server no Mac has started yet, so it has no tools to show. */
const notStarted = (connector: Connector): boolean => (
    connector.kind === 'local' && !connector.local?.toolsReportedAt
)

/** The tools a Mac reported for a local server, by name; empty for other kinds. */
const reportedToolNames = (connector: Connector): string[] => (
    connector.kind === 'local' ? (connector.local?.tools ?? []).map(tool => tool.name) : []
)

interface LocalFieldErrors {
    name?: string
    command?: string
    secretNames?: string
}

/**
 * Connectors: one thing connected, many tools out of it. Both flows are two
 * steps, and the second step is the point — the customer sees exactly what
 * they are about to get and says yes to it. The first step writes nothing.
 *
 * Secret values are posted to the credential store and referenced by name; a
 * connector request never carries one.
 *
 * In the Mac app, a server that runs on the Mac also shows its secrets on this
 * Mac and can be tested there. Their values are typed in the Mac app's own
 * window, never on this page.
 */
export function ConnectorsSettings(): React.ReactElement {
    const { t } = useTranslation()
    const { customerId, getAccessTokenSilently, isAuthenticated } = useAuth()
    const { showToast } = useToast()
    const { narrow } = useSettingsShell()
    const [searchParams, setSearchParams] = useSearchParams()
    const fieldLayout = narrow ? 'stacked' : 'inline'

    const [connectors, setConnectors] = useState<Connector[]>([])
    const [loadingList, setLoadingList] = useState(true)
    const [busyConnectorId, setBusyConnectorId] = useState<string | null>(null)

    // null = neither the chooser nor a flow is open
    const [chooserOpen, setChooserOpen] = useState(false)
    const [flow, setFlow] = useState<ConnectorKind | null>(null)

    const [url, setUrl] = useState('')
    const [credentialRef, setCredentialRef] = useState('')
    // Typed this session only: write-only, posted to the credential store and
    // then dropped — it is never held alongside what it unlocks
    const [secret, setSecret] = useState('')
    const [urlError, setUrlError] = useState<string | null>(null)

    // Step two of the spec flow
    const [preview, setPreview] = useState<SpecPreviewResult | null>(null)
    const [previewError, setPreviewError] = useState<string | null>(null)
    const [previewing, setPreviewing] = useState(false)
    const [selected, setSelected] = useState<string[]>([])
    const [importing, setImporting] = useState(false)
    // Set once the import went through: how many drafts it created
    const [imported, setImported] = useState<number | null>(null)

    // Step two of the server flow
    const [discovery, setDiscovery] = useState<McpDiscoveryResult | null>(null)
    const [discoverError, setDiscoverError] = useState<string | null>(null)
    const [discovering, setDiscovering] = useState(false)
    const [label, setLabel] = useState('')
    const [connecting, setConnecting] = useState(false)
    // Asked with no key: none was typed and none is stored under the name, so
    // the connection is saved without one too
    const [keyless, setKeyless] = useState(false)

    // A server on the Mac: added here, started only by the Mac app. No secret
    // value is ever typed on this page, only the names the Mac app asks for.
    const [editingLocalId, setEditingLocalId] = useState<string | null>(null)
    const [localName, setLocalName] = useState('')
    const [localCommand, setLocalCommand] = useState('')
    const [localArgs, setLocalArgs] = useState('')
    const [localSecretNames, setLocalSecretNames] = useState('')
    const [localFieldErrors, setLocalFieldErrors] = useState<LocalFieldErrors>({})
    const [localError, setLocalError] = useState<string | null>(null)
    const [savingLocal, setSavingLocal] = useState(false)

    // Only in the Mac app: each local server's secrets on this Mac and what its last Test found
    const bridge = macBridge()
    const [macSecrets, setMacSecrets] = useState<Record<string, MacSecretStatus[]>>({})
    const [testOutcomes, setTestOutcomes] = useState<Record<string, MacTestOutcome>>({})
    const [macBusy, setMacBusy] = useState<{ serverId: string; action: 'secret' | 'test' } | null>(null)

    const loadConnectors = useCallback(async () => {
        if (!isAuthenticated || !customerId) return
        try {
            setLoadingList(true)
            const token = await getAccessTokenSilently()
            const response = await listConnectors(token)
            setConnectors(response.connectors)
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

    useEffect(() => {
        const address = searchParams.get(PREFILL_URL_PARAM)
        if (!address) return
        resetFlow()
        setChooserOpen(false)
        setFlow('mcp')
        setUrl(address)
        setLabel(searchParams.get(PREFILL_NAME_PARAM) ?? '')
        // Read once: a reload or a Back later doesn't reopen the form
        setSearchParams({}, { replace: true })
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [searchParams])

    const loadMacSecrets = useCallback(async () => {
        if (!bridge) return
        try {
            setMacSecrets(await bridge.localSecrets())
        } catch (error) {
            console.error(error)
            showToast(t('settingsPage.connectorsSettings.macErrorToast'))
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [bridge])

    // An edited server can need other secrets, so they are read again with the list
    useEffect(() => {
        if (connectors.some(connector => connector.kind === 'local')) void loadMacSecrets()
    }, [connectors, loadMacSecrets])

    const resetFlow = () => {
        setUrl('')
        setCredentialRef('')
        setSecret('')
        setUrlError(null)
        setPreview(null)
        setPreviewError(null)
        setSelected([])
        setImported(null)
        setDiscovery(null)
        setDiscoverError(null)
        setLabel('')
        setKeyless(false)
        setEditingLocalId(null)
        setLocalName('')
        setLocalCommand('')
        setLocalArgs('')
        setLocalSecretNames('')
        setLocalFieldErrors({})
        setLocalError(null)
    }

    const handleAddConnector = () => {
        resetFlow()
        setFlow(null)
        setChooserOpen(true)
    }

    const handleChooseFlow = (kind: ConnectorKind) => {
        resetFlow()
        setChooserOpen(false)
        setFlow(kind)
    }

    const handleCloseFlow = () => {
        resetFlow()
        setChooserOpen(false)
        setFlow(null)
    }

    const requireAuth = (): boolean => {
        if (!isAuthenticated || !customerId) {
            showToast(t('settingsPage.connectorsSettings.loginFirstToast'))
            return false
        }
        return true
    }

    /** The address is checked here so a bad one never leaves the browser. */
    const validateUrl = (): boolean => {
        if (!url.trim()) {
            setUrlError(t('settingsPage.connectorsSettings.errorUrlRequired'))
            return false
        }
        if (!isHttps(url)) {
            setUrlError(t('settingsPage.connectorsSettings.errorUrlHttps'))
            return false
        }
        setUrlError(null)
        return true
    }

    /** What the key is filed under: what was typed, else one from the address. */
    const effectiveCredentialRef = (): string => (
        credentialRef.trim() || suggestedCredentialRef(url.trim())
    )

    const handlePreview = async () => {
        if (!requireAuth() || !validateUrl()) return
        try {
            setPreviewing(true)
            setPreview(null)
            setPreviewError(null)
            setSelected([])
            setImported(null)
            const token = await getAccessTokenSilently()
            // The key is not needed to read a description, and the preview
            // writes nothing, so it is stored at import time instead.
            const result = await previewSpecConnector(token, {
                specUrl: url.trim(),
                credentialRef: effectiveCredentialRef(),
            })
            if (!result.ok) {
                setPreviewError(serverMessageText(result, t('settingsPage.connectorsSettings.previewErrorToast')))
                return
            }
            setPreview(result)
        } catch (error: any) {
            console.error(error)
            setPreviewError(error.message || t('settingsPage.connectorsSettings.previewErrorToast'))
        } finally {
            setPreviewing(false)
        }
    }

    const toggleOperation = (name: string) => {
        setSelected(prev => (
            prev.includes(name)
                ? prev.filter(selectedName => selectedName !== name)
                : prev.length >= MAX_IMPORTED_OPERATIONS ? prev : [...prev, name]
        ))
    }

    const handleImport = async () => {
        if (!requireAuth() || !preview) return
        const operations = preview.operations.filter(operation => selected.includes(operation.name))
        if (operations.length === 0 || operations.length > MAX_IMPORTED_OPERATIONS) return
        const ref = effectiveCredentialRef()
        try {
            setImporting(true)
            const token = await getAccessTokenSilently()
            if (secret.trim()) {
                // Filed under exactly the names the chosen calls will look for,
                // so the drafts resolve without the customer naming any of them
                const keys = credentialKeysForOperations(operations)
                const names = keys.length > 0 ? keys : [DEFAULT_SPEC_CREDENTIAL_KEY]
                await storeToolCredentials(token, {
                    toolType: ref,
                    authType: AUTH_TYPE,
                    credentials: Object.fromEntries(names.map(key => [key, secret.trim()])),
                }, customerId)
                setSecret('')
            }
            const result = await importSpecConnector(token, {
                specUrl: url.trim(),
                credentialRef: ref,
                operations,
            })
            setImported(result.tools.length)
            showToast(t('settingsPage.connectorsSettings.importedToast', { count: result.tools.length }))
            await loadConnectors()
        } catch (error: any) {
            console.error(error)
            showToast(error.message || t('settingsPage.connectorsSettings.importErrorToast'))
        } finally {
            setImporting(false)
        }
    }

    /** Whether a key is already stored under this name, from an earlier connection. */
    const hasStoredKey = async (token: string, ref: string): Promise<boolean> => {
        if (!ref) return false
        const { toolCredentialStatuses } = await getToolCredentialStatuses(token)
        return toolCredentialStatuses.some(status => status.toolType === ref && status.connected)
    }

    const handleDiscover = async () => {
        if (!requireAuth() || !validateUrl()) return
        const ref = effectiveCredentialRef()
        try {
            setDiscovering(true)
            setDiscovery(null)
            setDiscoverError(null)
            const token = await getAccessTokenSilently()
            // Stored first: the server is asked with the key in place, and the
            // request below names the key rather than carrying it
            let withKey = false
            if (secret.trim()) {
                await storeToolCredentials(token, {
                    toolType: ref,
                    authType: AUTH_TYPE,
                    credentials: { [MCP_CREDENTIAL_KEY]: secret.trim() },
                }, customerId)
                setSecret('')
                withKey = true
            } else {
                withKey = await hasStoredKey(token, ref)
            }
            const result = await discoverMcpConnector(token, {
                serverUrl: url.trim(),
                credentialRef: withKey ? ref : '',
                headers: withKey ? MCP_AUTH_HEADERS : {},
            })
            if (!result.ok) {
                const text = serverMessageText(result, t('settingsPage.connectorsSettings.discoverErrorToast'))
                setDiscoverError(withKey ? text : `${text} ${t('settingsPage.connectorsSettings.keylessFailedHint')}`)
                return
            }
            setKeyless(!withKey)
            setDiscovery(result)
            setLabel(previous => previous.trim() || result.server_name || hostOf(url))
        } catch (error: any) {
            console.error(error)
            setDiscoverError(error.message || t('settingsPage.connectorsSettings.discoverErrorToast'))
        } finally {
            setDiscovering(false)
        }
    }

    /** Saves the list exactly as it was approved. Nothing else is ever bound. */
    const handleApprove = async () => {
        if (!requireAuth() || !discovery) return
        try {
            setConnecting(true)
            const token = await getAccessTokenSilently()
            await connectMcpConnector(token, {
                serverUrl: url.trim(),
                credentialRef: keyless ? '' : effectiveCredentialRef(),
                label: label.trim() || discovery.server_name || hostOf(url),
                headers: keyless ? {} : MCP_AUTH_HEADERS,
                tools: discovery.tools,
            })
            showToast(t('settingsPage.connectorsSettings.connectedToast', { count: discovery.tools.length }))
            handleCloseFlow()
            await loadConnectors()
        } catch (error: any) {
            console.error(error)
            showToast(error.message || t('settingsPage.connectorsSettings.connectErrorToast'))
        } finally {
            setConnecting(false)
        }
    }

    const handleEditLocal = (connector: Connector) => {
        const server = connector.local
        if (!server) return
        resetFlow()
        setChooserOpen(false)
        setFlow('local')
        setEditingLocalId(server.id)
        setLocalName(server.name)
        setLocalCommand(server.command)
        setLocalArgs(server.args.join('\n'))
        setLocalSecretNames(server.secretNames.join('\n'))
    }

    const validateLocal = (request: SaveLocalMcpServerRequest): boolean => {
        const errors: LocalFieldErrors = {}
        if (!request.name) errors.name = t('settingsPage.connectorsSettings.errorLocalNameRequired')
        if (!request.command) errors.command = t('settingsPage.connectorsSettings.errorLocalCommandRequired')
        const repeated = repeatedName(request.secretNames)
        if (repeated) errors.secretNames = t('settingsPage.connectorsSettings.errorSecretNameRepeated', { name: repeated })
        setLocalFieldErrors(errors)
        return Object.keys(errors).length === 0
    }

    const handleSaveLocal = async () => {
        if (!requireAuth()) return
        const request: SaveLocalMcpServerRequest = {
            name: localName.trim(),
            command: localCommand.trim(),
            args: linesOf(localArgs),
            secretNames: linesOf(localSecretNames),
        }
        if (!validateLocal(request)) return
        try {
            setSavingLocal(true)
            setLocalError(null)
            const token = await getAccessTokenSilently()
            if (editingLocalId) await changeLocalMcpServer(token, editingLocalId, request)
            else await addLocalMcpServer(token, request)
            showToast(editingLocalId
                ? t('settingsPage.connectorsSettings.localSavedToast')
                : t('settingsPage.connectorsSettings.localAddedToast'))
            handleCloseFlow()
            await loadConnectors()
        } catch (error: any) {
            console.error(error)
            setLocalError(error.message || t('settingsPage.connectorsSettings.localSaveErrorToast'))
        } finally {
            setSavingLocal(false)
        }
    }

    const handleDisconnect = async (connector: Connector) => {
        const confirmed = window.confirm(connector.kind === 'local'
            ? t('settingsPage.connectorsSettings.removeLocalConfirm', { label: connector.label })
            : t('settingsPage.connectorsSettings.disconnectConfirm', {
                label: connector.label,
                count: connector.toolCount,
            }))
        if (!confirmed) return
        try {
            setBusyConnectorId(connector.id)
            const token = await getAccessTokenSilently()
            await disconnectConnector(token, connector.id)
            showToast(connector.kind === 'local'
                ? t('settingsPage.connectorsSettings.removedLocalToast')
                : t('settingsPage.connectorsSettings.disconnectedToast'))
            await loadConnectors()
        } catch (error: any) {
            console.error(error)
            showToast(error.message || t('settingsPage.connectorsSettings.disconnectErrorToast'))
        } finally {
            setBusyConnectorId(null)
        }
    }

    const handleSecret = async (serverId: string, name: string, forget: boolean) => {
        if (!bridge) return
        setMacBusy({ serverId, action: 'secret' })
        try {
            if (forget) await bridge.forgetLocalSecret(serverId, name)
            else await bridge.setLocalSecret(serverId, name)
        } catch (error) {
            console.error(error)
            showToast(t('settingsPage.connectorsSettings.macErrorToast'))
        } finally {
            setMacBusy(null)
        }
        await loadMacSecrets()
    }

    const handleTest = async (serverId: string) => {
        if (!bridge) return
        setMacBusy({ serverId, action: 'test' })
        try {
            const outcome = await bridge.testLocalServer(serverId)
            setTestOutcomes(previous => ({ ...previous, [serverId]: outcome }))
        } catch (error) {
            console.error(error)
            const message = t('settingsPage.connectorsSettings.macErrorToast')
            setTestOutcomes(previous => ({ ...previous, [serverId]: { error: message } }))
        } finally {
            setMacBusy(null)
        }
        // A Test reports the tools it found, so the list shows them
        await loadConnectors()
    }

    const testText = (outcome: MacTestOutcome): string => {
        if ('error' in outcome) return outcome.error
        if (outcome.tools.length === 0) return t('settingsPage.connectorsSettings.testFoundNone')
        return t('settingsPage.connectorsSettings.testFound', {
            count: outcome.tools.length,
            tools: outcome.tools.join(', '),
        })
    }

    /** A local server's secrets on this Mac, and its last Test. */
    const renderMacDetails = (serverId: string) => {
        const secrets = macSecrets[serverId] ?? []
        const outcome = testOutcomes[serverId]
        const busy = macBusy?.serverId === serverId
        return (
            <>
                {secrets.length > 0 && (
                    <ul className={styles.secretList}>
                        {secrets.map(secret => (
                            <li
                                key={secret.name}
                                className={styles.secretRow}
                                data-testid={`local-secret-${serverId}-${secret.name}`}
                            >
                                <span className={styles.secretName}>{secret.name}</span>
                                <StatusPill kind={secret.set ? 'ok' : 'unset'}>
                                    {secret.set
                                        ? t('settingsPage.connectorsSettings.secretSet')
                                        : t('settingsPage.connectorsSettings.secretNotSet')}
                                </StatusPill>
                                <PillButton
                                    onClick={() => handleSecret(serverId, secret.name, false)}
                                    label={secret.set
                                        ? t('settingsPage.connectorsSettings.changeSecret')
                                        : t('settingsPage.connectorsSettings.setSecret')}
                                    variant="secondary"
                                    size="sm"
                                    disabled={busy}
                                    data-testid={`set-secret-${serverId}-${secret.name}`}
                                />
                                {secret.set && (
                                    <PillButton
                                        onClick={() => handleSecret(serverId, secret.name, true)}
                                        label={t('settingsPage.connectorsSettings.remove')}
                                        variant="secondary"
                                        size="sm"
                                        disabled={busy}
                                        data-testid={`remove-secret-${serverId}-${secret.name}`}
                                    />
                                )}
                            </li>
                        ))}
                    </ul>
                )}
                {outcome && (
                    <span
                        className={'error' in outcome ? styles.testError : styles.testFound}
                        data-testid={`local-test-result-${serverId}`}
                    >
                        {testText(outcome)}
                    </span>
                )}
            </>
        )
    }

    const selectionFull = selected.length >= MAX_IMPORTED_OPERATIONS

    const renderAddressFields = (
        urlHint: string,
        urlPlaceholder: string,
        urlHelp: string,
        secretHelp: string
    ) => (
        <>
            <InputTextWithHint
                layout={fieldLayout}
                hint={urlHint}
                value={url}
                onChange={e => setUrl(e.target.value)}
                placeholder={urlPlaceholder}
            />
            {urlError
                ? <p className={styles.fieldError} data-testid="connector-url-error">{urlError}</p>
                : <p className={styles.fieldHelp}>{urlHelp}</p>}

            <label className={styles.credentialField}>
                <span className={styles.fieldLabel}>{t('settingsPage.connectorsSettings.keyHint')}</span>
                <input
                    className={styles.cellInput}
                    type="password"
                    autoComplete="off"
                    value={secret}
                    onChange={e => setSecret(e.target.value)}
                    placeholder={t('settingsPage.connectorsSettings.keyPlaceholder')}
                    data-testid="connector-key"
                />
            </label>
            <p className={styles.fieldHelp}>{secretHelp}</p>

            <InputTextWithHint
                layout={fieldLayout}
                hint={t('settingsPage.connectorsSettings.credentialNameHint')}
                value={credentialRef}
                onChange={e => setCredentialRef(e.target.value)}
                placeholder={suggestedCredentialRef(url.trim())
                    || t('settingsPage.connectorsSettings.credentialNamePlaceholder')}
            />
            <p className={styles.fieldHelp}>{t('settingsPage.connectorsSettings.credentialNameHelp')}</p>
        </>
    )

    return (
        <div className={styles.container}>
            <div className={styles.listSection}>
                <div className={styles.listHeader}>
                    <h3 className={styles.listTitle}>{t('settingsPage.connectorsSettings.yourConnectors')}</h3>
                    <PillButton
                        onClick={handleAddConnector}
                        label={t('settingsPage.connectorsSettings.addConnector')}
                        icon={ICONS.PLUS}
                        data-testid="add-connector"
                    />
                </div>

                {loadingList ? (
                    <p className={styles.emptyState}>{t('settingsPage.connectorsSettings.loading')}</p>
                ) : connectors.length === 0 ? (
                    <p className={styles.emptyState}>{t('settingsPage.connectorsSettings.noConnectorsYet')}</p>
                ) : (
                    <div className={styles.connectorList}>
                        {connectors.map(connector => (
                            <div
                                key={connector.id}
                                className={styles.connectorRow}
                                data-testid={`connector-row-${connector.id}`}
                            >
                                <div className={styles.connectorInfo}>
                                    <span className={styles.connectorLabel}>{connector.label}</span>
                                    <span className={styles.connectorRef}>{connector.ref}</span>
                                    {reportedToolNames(connector).length > 0 && (
                                        <span
                                            className={styles.connectorTools}
                                            data-testid={`local-tools-${connector.id}`}
                                        >
                                            {reportedToolNames(connector).join(', ')}
                                        </span>
                                    )}
                                </div>
                                <div className={styles.connectorPills}>
                                    <span className={styles.pill}>
                                        {t(`settingsPage.connectorsSettings.kind_${connector.kind}`)}
                                    </span>
                                    <span className={styles.pill} data-testid={`connector-tools-${connector.id}`}>
                                        {notStarted(connector)
                                            ? t('settingsPage.connectorsSettings.notStartedYet')
                                            : t('settingsPage.connectorsSettings.toolCount', { count: connector.toolCount })}
                                    </span>
                                </div>
                                <div className={styles.connectorActions}>
                                    {bridge && connector.kind === 'local' && (
                                        <PillButton
                                            onClick={() => handleTest(connector.id)}
                                            label={macBusy?.serverId === connector.id && macBusy.action === 'test'
                                                ? t('settingsPage.connectorsSettings.testingLabel')
                                                : t('settingsPage.connectorsSettings.test')}
                                            variant="secondary"
                                            disabled={macBusy?.serverId === connector.id}
                                            data-testid={`test-local-${connector.id}`}
                                        />
                                    )}
                                    {connector.kind === 'local' && connector.local && (
                                        <PillButton
                                            onClick={() => handleEditLocal(connector)}
                                            label={t('settingsPage.connectorsSettings.edit')}
                                            variant="secondary"
                                            disabled={busyConnectorId === connector.id}
                                            data-testid={`edit-connector-${connector.id}`}
                                        />
                                    )}
                                    <PillButton
                                        onClick={() => handleDisconnect(connector)}
                                        label={connector.kind === 'local'
                                            ? busyConnectorId === connector.id
                                                ? t('settingsPage.connectorsSettings.removingLabel')
                                                : t('settingsPage.connectorsSettings.remove')
                                            : busyConnectorId === connector.id
                                                ? t('settingsPage.connectorsSettings.disconnectingLabel')
                                                : t('settingsPage.connectorsSettings.disconnect')}
                                        variant="danger"
                                        disabled={busyConnectorId === connector.id}
                                        data-testid={`disconnect-connector-${connector.id}`}
                                    />
                                </div>
                                {bridge && connector.kind === 'local' && (
                                    <div className={styles.macDetails}>{renderMacDetails(connector.id)}</div>
                                )}
                            </div>
                        ))}
                    </div>
                )}
            </div>

            {chooserOpen && (
                <div className={styles.form} data-testid="connector-chooser">
                    <h3 className={styles.formTitle}>{t('settingsPage.connectorsSettings.chooseTitle')}</h3>
                    <div className={styles.chooserOptions}>
                        <button
                            type="button"
                            className={styles.chooserOption}
                            onClick={() => handleChooseFlow('openapi')}
                            data-testid="choose-api-spec"
                        >
                            <span className={styles.chooserOptionTitle}>
                                {t('settingsPage.connectorsSettings.chooseSpec')}
                            </span>
                            <span className={styles.chooserOptionHelp}>
                                {t('settingsPage.connectorsSettings.chooseSpecHelp')}
                            </span>
                        </button>
                        <button
                            type="button"
                            className={styles.chooserOption}
                            onClick={() => handleChooseFlow('mcp')}
                            data-testid="choose-mcp-server"
                        >
                            <span className={styles.chooserOptionTitle}>
                                {t('settingsPage.connectorsSettings.chooseMcp')}
                            </span>
                            <span className={styles.chooserOptionHelp}>
                                {t('settingsPage.connectorsSettings.chooseMcpHelp')}
                            </span>
                        </button>
                        <button
                            type="button"
                            className={styles.chooserOption}
                            onClick={() => handleChooseFlow('local')}
                            data-testid="choose-local-server"
                        >
                            <span className={styles.chooserOptionTitle}>
                                {t('settingsPage.connectorsSettings.chooseLocal')}
                            </span>
                            <span className={styles.chooserOptionHelp}>
                                {t('settingsPage.connectorsSettings.chooseLocalHelp')}
                            </span>
                        </button>
                    </div>
                    <div className={styles.formFooter}>
                        <PillButton
                            onClick={handleCloseFlow}
                            label={t('settingsPage.connectorsSettings.cancel')}
                            variant="secondary"
                            data-testid="cancel-connector-form"
                        />
                    </div>
                </div>
            )}

            {flow === 'openapi' && (
                <div className={styles.form} data-testid="spec-connector-form">
                    <h3 className={styles.formTitle}>{t('settingsPage.connectorsSettings.specTitle')}</h3>

                    <section className={styles.section}>
                        {renderAddressFields(
                            t('settingsPage.connectorsSettings.specUrlHint'),
                            t('settingsPage.connectorsSettings.specUrlPlaceholder'),
                            t('settingsPage.connectorsSettings.specUrlHelp'),
                            t('settingsPage.connectorsSettings.specKeyHelp')
                        )}
                        <div className={styles.sectionFooter}>
                            <PillButton
                                onClick={handlePreview}
                                label={previewing
                                    ? t('settingsPage.connectorsSettings.previewingLabel')
                                    : t('settingsPage.connectorsSettings.preview')}
                                icon={ICONS.SEND}
                                disabled={previewing || importing}
                                data-testid="preview-spec"
                            />
                        </div>
                    </section>

                    {previewError && (
                        <div className={styles.errorPanel} data-testid="preview-error">
                            <p className={styles.errorPanelTitle}>
                                {t('settingsPage.connectorsSettings.previewErrorTitle')}
                            </p>
                            <p className={styles.errorPanelDetail}>{previewError}</p>
                        </div>
                    )}

                    {preview && imported === null && (
                        <section className={`${styles.section} ${styles.approvalSection}`} data-testid="spec-preview">
                            <h4 className={styles.sectionTitle}>{preview.title}</h4>
                            <p className={styles.fieldHelp}>
                                {t('settingsPage.connectorsSettings.previewFound', {
                                    count: preview.operations.length,
                                    server: preview.server_url,
                                })}
                            </p>
                            <p className={styles.fieldHelp}>
                                {t('settingsPage.connectorsSettings.selectionHelp', { max: MAX_IMPORTED_OPERATIONS })}
                            </p>
                            <p className={styles.selectionCount} data-testid="selection-count">
                                {t('settingsPage.connectorsSettings.selectionCount', {
                                    selected: selected.length,
                                    max: MAX_IMPORTED_OPERATIONS,
                                })}
                            </p>
                            {selectionFull && (
                                <p className={styles.selectionFull} data-testid="selection-full">
                                    {t('settingsPage.connectorsSettings.selectionFull')}
                                </p>
                            )}

                            <div className={styles.operationList}>
                                {preview.operations.map(operation => (
                                    <label
                                        key={operation.name}
                                        className={styles.operationRow}
                                        data-testid={`operation-${operation.name}`}
                                    >
                                        <input
                                            type="checkbox"
                                            checked={selected.includes(operation.name)}
                                            disabled={selectionFull && !selected.includes(operation.name)}
                                            onChange={() => toggleOperation(operation.name)}
                                            data-testid={`operation-checkbox-${operation.name}`}
                                        />
                                        <span className={styles.operationMethod}>{operation.method}</span>
                                        <span className={styles.operationPath}>{operation.path}</span>
                                        <span className={styles.operationSummary}>{operation.description}</span>
                                        {operation.warnings && operation.warnings.length > 0 && (
                                            <span className={styles.operationWarning}>
                                                {t('settingsPage.connectorsSettings.operationWarnings', {
                                                    warnings: operation.warnings.join(' '),
                                                })}
                                            </span>
                                        )}
                                    </label>
                                ))}
                            </div>

                            {preview.skipped.length > 0 && (
                                <div className={styles.skippedBlock} data-testid="skipped-operations">
                                    <h5 className={styles.subsectionTitle}>
                                        {t('settingsPage.connectorsSettings.skippedTitle', {
                                            count: preview.skipped.length,
                                        })}
                                    </h5>
                                    {preview.skipped.map(skipped => (
                                        <p key={skipped.operationId} className={styles.skippedRow}>
                                            <span className={styles.skippedName}>{skipped.operationId}</span>
                                            <span className={styles.skippedReason}>{skipped.reason}</span>
                                        </p>
                                    ))}
                                </div>
                            )}

                            <div className={styles.sectionFooter}>
                                <PillButton
                                    onClick={handleImport}
                                    label={importing
                                        ? t('settingsPage.connectorsSettings.importingLabel')
                                        : t('settingsPage.connectorsSettings.import')}
                                    icon={ICONS.SAVE_ICON}
                                    disabled={importing || selected.length === 0}
                                    data-testid="import-spec"
                                />
                            </div>
                            <p className={styles.fieldHelp}>{t('settingsPage.connectorsSettings.importedHelp')}</p>
                        </section>
                    )}

                    {imported !== null && (
                        <section className={`${styles.section} ${styles.approvalSection}`} data-testid="spec-imported">
                            <h4 className={styles.sectionTitle}>
                                {t('settingsPage.connectorsSettings.importedTitle')}
                            </h4>
                            <p className={styles.fieldHelp}>
                                {t('settingsPage.connectorsSettings.importedToast', { count: imported })}
                            </p>
                            <p className={styles.fieldHelp}>{t('settingsPage.connectorsSettings.importedHelp')}</p>
                            <a className={styles.toolsLink} href={TOOLS_PATH} data-testid="open-tools">
                                {t('settingsPage.connectorsSettings.openTools')}
                            </a>
                        </section>
                    )}

                    <div className={styles.formFooter}>
                        <PillButton
                            onClick={handleCloseFlow}
                            label={imported !== null
                                ? t('settingsPage.connectorsSettings.done')
                                : t('settingsPage.connectorsSettings.cancel')}
                            variant="secondary"
                            disabled={previewing || importing}
                            data-testid="cancel-connector-form"
                        />
                    </div>
                </div>
            )}

            {flow === 'mcp' && (
                <div className={styles.form} data-testid="mcp-connector-form">
                    <h3 className={styles.formTitle}>{t('settingsPage.connectorsSettings.mcpTitle')}</h3>

                    <section className={styles.section}>
                        {renderAddressFields(
                            t('settingsPage.connectorsSettings.serverUrlHint'),
                            t('settingsPage.connectorsSettings.serverUrlPlaceholder'),
                            t('settingsPage.connectorsSettings.serverUrlHelp'),
                            t('settingsPage.connectorsSettings.mcpKeyHelp')
                        )}
                        <div className={styles.sectionFooter}>
                            <PillButton
                                onClick={handleDiscover}
                                label={discovering
                                    ? t('settingsPage.connectorsSettings.discoveringLabel')
                                    : t('settingsPage.connectorsSettings.discover')}
                                icon={ICONS.SEND}
                                disabled={discovering || connecting}
                                data-testid="discover-mcp"
                            />
                        </div>
                    </section>

                    {discoverError && (
                        <div className={styles.errorPanel} data-testid="discover-error">
                            <p className={styles.errorPanelTitle}>
                                {t('settingsPage.connectorsSettings.discoverErrorTitle')}
                            </p>
                            <p className={styles.errorPanelDetail}>{discoverError}</p>
                        </div>
                    )}

                    {discovery && (
                        <section className={`${styles.section} ${styles.approvalSection}`} data-testid="mcp-approval">
                            <h4 className={styles.sectionTitle}>
                                {t('settingsPage.connectorsSettings.approvalTitle')}
                            </h4>
                            <p className={styles.approvalLead}>
                                {t('settingsPage.connectorsSettings.approvalLead', {
                                    count: discovery.tools.length,
                                    server: discovery.server_name || hostOf(url),
                                })}
                            </p>
                            <p className={styles.fieldHelp}>
                                {t('settingsPage.connectorsSettings.approvalNothingYet')}
                            </p>

                            <div className={styles.discoveredList}>
                                {discovery.tools.map(tool => (
                                    <div
                                        key={tool.name}
                                        className={styles.discoveredRow}
                                        data-testid={`discovered-tool-${tool.name}`}
                                    >
                                        <span className={styles.discoveredName}>{tool.name}</span>
                                        <span className={styles.discoveredDescription}>{tool.description}</span>
                                    </div>
                                ))}
                            </div>

                            <p className={styles.approvalPinned} data-testid="approval-pinned">
                                {t('settingsPage.connectorsSettings.approvalPinned')}
                            </p>

                            <InputTextWithHint
                                layout={fieldLayout}
                                hint={t('settingsPage.connectorsSettings.approvalLabelHint')}
                                value={label}
                                onChange={e => setLabel(e.target.value)}
                                placeholder={discovery.server_name || hostOf(url)}
                            />
                            <p className={styles.fieldHelp}>
                                {t('settingsPage.connectorsSettings.approvalLabelHelp')}
                            </p>

                            <div className={styles.sectionFooter}>
                                <PillButton
                                    onClick={handleApprove}
                                    label={connecting
                                        ? t('settingsPage.connectorsSettings.approvingLabel')
                                        : t('settingsPage.connectorsSettings.approve', {
                                            count: discovery.tools.length,
                                        })}
                                    icon={ICONS.VALID}
                                    disabled={connecting || discovery.tools.length === 0}
                                    data-testid="approve-mcp"
                                />
                            </div>
                        </section>
                    )}

                    <div className={styles.formFooter}>
                        <PillButton
                            onClick={handleCloseFlow}
                            label={t('settingsPage.connectorsSettings.cancel')}
                            variant="secondary"
                            disabled={discovering || connecting}
                            data-testid="cancel-connector-form"
                        />
                    </div>
                </div>
            )}

            {flow === 'local' && (
                <div className={styles.form} data-testid="local-connector-form">
                    <h3 className={styles.formTitle}>
                        {editingLocalId
                            ? t('settingsPage.connectorsSettings.localEditTitle')
                            : t('settingsPage.connectorsSettings.localTitle')}
                    </h3>
                    <p className={styles.approvalPinned} data-testid="local-note">
                        {t('settingsPage.connectorsSettings.localNote')}
                    </p>

                    <section className={styles.section}>
                        <InputTextWithHint
                            layout={fieldLayout}
                            hint={t('settingsPage.connectorsSettings.localNameHint')}
                            value={localName}
                            onChange={e => setLocalName(e.target.value)}
                            placeholder={t('settingsPage.connectorsSettings.localNamePlaceholder')}
                        />
                        {localFieldErrors.name && (
                            <p className={styles.fieldError} data-testid="local-name-error">{localFieldErrors.name}</p>
                        )}

                        <InputTextWithHint
                            layout={fieldLayout}
                            hint={t('settingsPage.connectorsSettings.localCommandHint')}
                            value={localCommand}
                            onChange={e => setLocalCommand(e.target.value)}
                            placeholder={t('settingsPage.connectorsSettings.localCommandPlaceholder')}
                        />
                        {localFieldErrors.command
                            ? <p className={styles.fieldError} data-testid="local-command-error">{localFieldErrors.command}</p>
                            : <p className={styles.fieldHelp}>{t('settingsPage.connectorsSettings.localCommandHelp')}</p>}

                        <label className={styles.textField}>
                            <span className={styles.fieldLabel}>{t('settingsPage.connectorsSettings.localArgsHint')}</span>
                            <textarea
                                className={`${styles.cellInput} ${styles.linesInput}`}
                                rows={3}
                                value={localArgs}
                                onChange={e => setLocalArgs(e.target.value)}
                                placeholder={t('settingsPage.connectorsSettings.localArgsPlaceholder')}
                                spellCheck={false}
                                data-testid="local-args"
                            />
                        </label>
                        <p className={styles.fieldHelp}>{t('settingsPage.connectorsSettings.localArgsHelp')}</p>

                        <label className={styles.textField}>
                            <span className={styles.fieldLabel}>{t('settingsPage.connectorsSettings.localSecretsHint')}</span>
                            <textarea
                                className={`${styles.cellInput} ${styles.linesInput}`}
                                rows={2}
                                value={localSecretNames}
                                onChange={e => setLocalSecretNames(e.target.value)}
                                placeholder={t('settingsPage.connectorsSettings.localSecretsPlaceholder')}
                                spellCheck={false}
                                autoCapitalize="characters"
                                data-testid="local-secret-names"
                            />
                        </label>
                        {localFieldErrors.secretNames
                            ? <p className={styles.fieldError} data-testid="local-secrets-error">{localFieldErrors.secretNames}</p>
                            : <p className={styles.fieldHelp}>{t('settingsPage.connectorsSettings.localSecretsHelp')}</p>}
                    </section>

                    {localError && (
                        <div className={styles.errorPanel} data-testid="local-error">
                            <p className={styles.errorPanelTitle}>
                                {t('settingsPage.connectorsSettings.localSaveErrorTitle')}
                            </p>
                            <p className={styles.errorPanelDetail}>{localError}</p>
                        </div>
                    )}

                    <div className={styles.formFooter}>
                        <PillButton
                            onClick={handleCloseFlow}
                            label={t('settingsPage.connectorsSettings.cancel')}
                            variant="secondary"
                            disabled={savingLocal}
                            data-testid="cancel-connector-form"
                        />
                        <PillButton
                            onClick={handleSaveLocal}
                            label={savingLocal
                                ? t('settingsPage.connectorsSettings.savingLabel')
                                : editingLocalId
                                    ? t('settingsPage.connectorsSettings.saveLocal')
                                    : t('settingsPage.connectorsSettings.addLocal')}
                            icon={ICONS.SAVE_ICON}
                            disabled={savingLocal}
                            data-testid="save-local-server"
                        />
                    </div>
                </div>
            )}
        </div>
    )
}
