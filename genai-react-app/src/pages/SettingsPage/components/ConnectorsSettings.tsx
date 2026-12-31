import React, { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router'
import { useAuth } from '../../../context/AuthContext'
import { useToast } from '../../../context/ToastContext'
import { CredentialCard, InputTextWithHint, Modal, PillButton, SettingsRow, StatusPill, ToggleRow } from '@genflowly/component-library'
import { ICONS } from '../../../constants/icons'
import {
    ToolRequestTemplate,
    getToolCredentialStatuses,
    hasKeyFor,
    listCustomerTools,
    parseJsonField,
    storeToolCredentials,
} from '../../../services/customerToolsService'
import { isKeyChangedMeanwhile, keyChangeErrorText } from '../../../services/keyChanges'
import {
    CatalogEntry,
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
    freeCredentialRef,
    importSpecConnector,
    listConnectors,
    previewSpecConnector,
} from '../../../services/connectorsService'
import styles from './ConnectorsSettings.module.scss'
import { bridgeErrorText, serverMessageText } from '../../../utils/serverMessage'
import { MacAgentDenial, MacConnectorAddressApproval, MacDevice, MacLocalServerApproval, MacSecretStatus, MacTestOutcome, lacksAccount, macBridge } from '../../../utils/macBridge'
import { commandLine } from '../../../utils/commandLine'
import { shownAddress } from '../../../utils/keyAddress'
import { useSettingsShell } from '../SettingsShellContext'
import { ConnectorCatalogTiles } from './ConnectorCatalogTiles'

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

/** The names a connector's key is stored under: the one an MCP server is asked with, or each one its operations read. */
async function credentialNames(token: string, connector: Connector): Promise<string[]> {
    if (connector.kind === 'mcp') return [MCP_CREDENTIAL_KEY]
    const { tools } = await listCustomerTools(token)
    const operations = tools
        .filter(tool => tool.origin === 'openapi' && tool.originRef.trim() === connector.ref)
        .map(tool => ({ request: parseJsonField<ToolRequestTemplate | null>(tool.request, null) }))
    const keys = credentialKeysForOperations(operations)
    return keys.length > 0 ? keys : [DEFAULT_SPEC_CREDENTIAL_KEY]
}

/** Where a connector works, and whether that takes in where this page runs: the cloud on the website, this Mac in the Mac app. */
interface Places {
    cloud: boolean
    macs: MacDevice[]
    here: boolean
}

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
 * Each connector is a card that says where it works: in the cloud, and on which
 * Macs. Its buttons are only the ones that work here. A server that runs on the
 * Mac keeps its secrets on the Mac that has them; in the Mac app their values are
 * typed in the Mac app's own window, never on this page.
 */
export function ConnectorsSettings(): React.ReactElement {
    const { t } = useTranslation()
    const { customerId, getAccessTokenSilently, hostIdentity, isAuthenticated } = useAuth()
    const { showToast } = useToast()
    const { narrow } = useSettingsShell()
    const [searchParams, setSearchParams] = useSearchParams()
    const fieldLayout = narrow ? 'stacked' : 'inline'

    const [connectors, setConnectors] = useState<Connector[]>([])
    const [loadingList, setLoadingList] = useState(true)
    const [busyConnectorId, setBusyConnectorId] = useState<string | null>(null)
    // The credential names with a key in the cloud, for a cloud that doesn't say `cloud` itself
    const [cloudRefs, setCloudRefs] = useState<string[]>([])

    // Change key and Add key: one field, typed here and sent at once
    const [keyFor, setKeyFor] = useState<{ connector: Connector; adding: boolean } | null>(null)
    // The other connectors, by id, that the key being typed is for too
    const [keyAlsoFor, setKeyAlsoFor] = useState<string[]>([])
    const [keyInput, setKeyInput] = useState('')
    const [savingKey, setSavingKey] = useState(false)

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

    // Only in the Mac app: this Mac, each local server's secrets on it (null until read) and what its last Test found
    const bridge = macBridge()
    const [device, setDevice] = useState<MacDevice | null>(null)
    const [macSecrets, setMacSecrets] = useState<Record<string, MacSecretStatus[]> | null>(null)
    const [testOutcomes, setTestOutcomes] = useState<Record<string, MacTestOutcome>>({})
    const [macBusy, setMacBusy] = useState<{ serverId: string; action: 'secret' | 'test' | 'approval' } | null>(null)
    // The local servers this Mac starts without asking, by server id
    const [approvals, setApprovals] = useState<Record<string, MacLocalServerApproval>>({})
    // The servers at a private address connectors may reach from this Mac without asking, by connector id
    const [addressApprovals, setAddressApprovals] = useState<Record<string, MacConnectorAddressApproval>>({})
    // What agents may not use for now, since the person chose Deny on this Mac
    const [denials, setDenials] = useState<MacAgentDenial[]>([])
    // Keys an earlier Mac app kept that no connector on this Mac uses, by name
    const [oldKeys, setOldKeys] = useState<string[]>([])
    const [removingOldKeys, setRemovingOldKeys] = useState(false)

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
            if (bridge.localServerApprovals) {
                const listed = await bridge.localServerApprovals()
                setApprovals(Object.fromEntries(listed.map(approval => [approval.serverId, approval])))
            }
        } catch (error) {
            console.error(error)
            showToast(t('settingsPage.connectorsSettings.macErrorToast'))
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [bridge])

    const loadAddressApprovals = useCallback(async () => {
        if (!bridge?.connectorAddressApprovals) return
        try {
            const listed = await bridge.connectorAddressApprovals()
            setAddressApprovals(Object.fromEntries(listed.map(approval => [approval.connectorId, approval])))
        } catch (error) {
            console.error(error)
            showToast(t('settingsPage.connectorsSettings.macErrorToast'))
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [bridge])

    const loadDenials = useCallback(async () => {
        if (!bridge?.agentDenials) return
        try {
            setDenials(await bridge.agentDenials())
        } catch (error) {
            console.error(error)
        }
    }, [bridge])

    // The Deny is chosen in the Mac app's own window, over this page
    useEffect(() => {
        void loadDenials()
        const reload = () => void loadDenials()
        window.addEventListener('focus', reload)
        return () => window.removeEventListener('focus', reload)
    }, [loadDenials])

    // One added in this page may have been allowed on the way, so they are read again with the list
    useEffect(() => {
        if (connectors.some(connector => connector.kind === 'mcp')) void loadAddressApprovals()
    }, [connectors, loadAddressApprovals])

    const loadOldKeys = useCallback(async () => {
        if (!bridge?.oldConnectorKeys || !bridge.removeOldConnectorKeys) return
        try {
            setOldKeys(await bridge.oldConnectorKeys())
        } catch (error) {
            console.error(error)
        }
    }, [bridge])

    useEffect(() => {
        void loadOldKeys()
    }, [connectors, loadOldKeys])

    // An edited server can need other secrets, so they are read again with the list
    useEffect(() => {
        if (connectors.some(connector => connector.kind === 'local')) void loadMacSecrets()
    }, [connectors, loadMacSecrets])

    useEffect(() => {
        if (!bridge?.device) return
        bridge.device().then(setDevice).catch(error => console.error(error))
    }, [bridge])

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

    // The address and name go through the page's own prefill, as a link from another page would
    const handlePickCatalogEntry = (entry: CatalogEntry) => {
        setSearchParams({ [PREFILL_URL_PARAM]: entry.address, [PREFILL_NAME_PARAM]: entry.name }, { replace: true })
    }

    const handleOpenConnected = (connector: Connector) => {
        resetFlow()
        setChooserOpen(false)
        setFlow(null)
        Array.from(document.querySelectorAll<HTMLElement>('[data-testid]'))
            .find(element => element.dataset.testid === `connector-row-${connector.id}`)
            ?.scrollIntoView({ block: 'center' })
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

    /** What the key for `address` is filed under: what was typed, else one from the URL. */
    const effectiveCredentialRef = (address = url.trim()): string => (
        credentialRef.trim() || freeCredentialRef(url.trim(), address, connectors)
    )

    /** What the page calls the key saved as [ref]: the connector it is for, the name typed for it, or where it goes. */
    const keyNameOf = (ref: string, address: string): string => (
        connectors.find(connector => connector.credentialRef === ref)?.label || credentialRef.trim() || hostOf(address)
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
        const ref = effectiveCredentialRef(preview.server_url)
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
                    // The one the page shows: a call that leads anywhere else is asked about
                    addresses: [preview.server_url],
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
            showToast(keyChangeErrorText(error, keyNameOf(ref, preview.server_url), t('settingsPage.connectorsSettings.importErrorToast')))
            if (isKeyChangedMeanwhile(error)) await loadConnectors()
        } finally {
            setImporting(false)
        }
    }

    /** Whether a key that goes to this address is already stored under this name, from an earlier connection. */
    const hasStoredKey = async (token: string, ref: string): Promise<boolean> => {
        if (!ref) return false
        const { toolCredentialStatuses } = await getToolCredentialStatuses(token)
        return hasKeyFor(toolCredentialStatuses, ref, url)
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
                    addresses: [url.trim()],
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
            setDiscoverError(keyChangeErrorText(error, keyNameOf(ref, url), t('settingsPage.connectorsSettings.discoverErrorToast')))
            if (isKeyChangedMeanwhile(error)) await loadConnectors()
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

    const handleAskBefore = async (connector: Connector, askBeforeAgentUse: boolean) => {
        const server = connector.local
        if (!server || !requireAuth()) return
        try {
            setBusyConnectorId(connector.id)
            const token = await getAccessTokenSilently()
            await changeLocalMcpServer(token, server.id, {
                name: server.name,
                command: server.command,
                args: server.args,
                secretNames: server.secretNames,
                askBeforeAgentUse,
            })
            await loadConnectors()
        } catch (error: any) {
            console.error(error)
            showToast(error.message || t('settingsPage.connectorsSettings.localSaveErrorToast'))
        } finally {
            setBusyConnectorId(null)
        }
    }

    /** Removes it from the cloud and from every Mac. */
    const handleRemove = async (connector: Connector) => {
        if (!window.confirm(t('settingsPage.connectorsSettings.removeConfirm', { name: connector.label }))) return
        try {
            setBusyConnectorId(connector.id)
            const token = await getAccessTokenSilently()
            await disconnectConnector(token, connector.id)
            showToast(t('settingsPage.connectorsSettings.removedToast', { name: connector.label }))
            await loadConnectors()
        } catch (error: any) {
            console.error(error)
            showToast(error.message || t('settingsPage.connectorsSettings.disconnectErrorToast'))
        } finally {
            setBusyConnectorId(null)
        }
    }

    const openKey = (connector: Connector, adding: boolean) => {
        setKeyInput('')
        setKeyAlsoFor([])
        setKeyFor({ connector, adding })
    }

    /** The connectors at other addresses that use the same key: a new one is sent there only if the person says so. */
    const keySharers = (connector: Connector): Connector[] => connectors.filter(other => (
        other.credentialRef === connector.credentialRef && (other.addresses ?? []).some(address => !connector.addresses?.includes(address))
    ))

    const closeKey = () => {
        if (savingKey) return
        setKeyInput('')
        setKeyFor(null)
    }

    const handleSaveKey = async (event: React.FormEvent) => {
        event.preventDefault()
        const key = keyInput.trim()
        if (!keyFor || !key || !requireAuth()) return
        const { connector } = keyFor
        try {
            setSavingKey(true)
            const token = await getAccessTokenSilently()
            const names = await credentialNames(token, connector)
            await storeToolCredentials(token, {
                toolType: connector.credentialRef,
                authType: AUTH_TYPE,
                credentials: Object.fromEntries(names.map(name => [name, key])),
                connectorId: connector.id,
                ...(connector.addresses?.length && {
                    addresses: [
                        ...connector.addresses,
                        ...keySharers(connector).filter(({ id }) => keyAlsoFor.includes(id)).flatMap(other => other.addresses ?? []),
                    ],
                }),
            }, customerId)
            setKeyInput('')
            setKeyFor(null)
            showToast(t('settingsPage.connectorsSettings.keySavedToast'))
            await loadConnectors()
        } catch (error: any) {
            console.error(error)
            showToast(keyChangeErrorText(error, connector.label, t('settingsPage.toolsSettings.credentialErrorToast')))
            if (isKeyChangedMeanwhile(error)) await loadConnectors()
        } finally {
            setSavingKey(false)
        }
    }

    /** A local server's secrets are typed in the Mac app's own window, one after another; a cancel stops there. */
    const handleLocalKey = async (serverId: string, names: string[]) => {
        if (!bridge) return
        setMacBusy({ serverId, action: 'secret' })
        try {
            for (const name of names) {
                if (!(await bridge.setLocalSecret(serverId, name))) break
            }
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

    /** Takes back "Always allow", or a Deny: the Mac app asks again the next time something starts the server, or uses the connector. */
    const handleForgetApproval = async (id: string, forget: (id: string) => Promise<boolean>, reload: () => Promise<void>) => {
        setMacBusy({ serverId: id, action: 'approval' })
        try {
            await forget(id)
        } catch (error) {
            console.error(error)
            showToast(t('settingsPage.connectorsSettings.macErrorToast'))
        } finally {
            setMacBusy(null)
        }
        await reload()
    }

    /** The Mac app names each key in a dialog of its own and waits for yes there. */
    const handleRemoveOldKeys = async () => {
        if (!bridge?.removeOldConnectorKeys) return
        setRemovingOldKeys(true)
        try {
            await bridge.removeOldConnectorKeys(oldKeys)
        } catch (error) {
            console.error(error)
            showToast(bridgeErrorText(error, t('settingsPage.connectorsSettings.macErrorToast')))
        } finally {
            setRemovingOldKeys(false)
        }
        await loadOldKeys()
    }

    const testText = (outcome: MacTestOutcome): string => {
        if ('error' in outcome) return outcome.error
        if (outcome.tools.length === 0) return t('settingsPage.connectorsSettings.testFoundNone')
        return t('settingsPage.connectorsSettings.testFound', {
            count: outcome.tools.length,
            tools: outcome.tools.join(', '),
        })
    }

    /** A local server's secrets this Mac holds: all of them, or none needed. */
    const secretsHere = (connector: Connector): boolean => {
        const names = connector.local?.secretNames ?? []
        return names.length === 0 || (!!macSecrets && names.every(name => (
            macSecrets[connector.id]?.some(secret => secret.name === name && secret.set)
        )))
    }

    const placesOf = (connector: Connector): Places => {
        const synced = connector.macs ?? []
        if (connector.kind === 'local') {
            if (!bridge) return { cloud: false, macs: synced, here: false }
            // This Mac is read live: what it holds now, whatever the last sync said
            const here = secretsHere(connector)
            const others = synced.filter(mac => mac.id !== device?.id)
            return { cloud: false, macs: here && device ? [device, ...others] : others, here }
        }
        const cloud = connector.cloud ?? (!lacksAccount(hostIdentity) && (
            connector.credentialRef === '' || cloudRefs.includes(connector.credentialRef)
        ))
        return { cloud, macs: synced, here: cloud || (!!device && synced.some(mac => mac.id === device.id)) }
    }

    const renderConnector = (connector: Connector) => {
        const { cloud, macs, here } = placesOf(connector)
        const id = connector.id
        const local = connector.kind === 'local'
        const secretNames = connector.local?.secretNames ?? []
        const hasKey = local ? secretNames.length > 0 : connector.credentialRef !== ''
        const onThisMac = !!bridge && local
        // This Mac starts it, or connects to its private address, without asking, as the person chose; only a Mac app that can forget that shows it
        const forgetServer = onThisMac ? bridge?.forgetLocalServerApproval : undefined
        const forgetAddress = connector.kind === 'mcp' ? bridge?.forgetConnectorAddressApproval : undefined
        const approval = forgetServer ? approvals[id] : undefined
        const addressApproval = forgetAddress ? addressApprovals[id] : undefined
        const denial = bridge?.askAgain
            ? denials.find(denied => denied.id === id && denied.kind === connector.kind && Date.parse(denied.until) > Date.now())
            : undefined
        const busy = busyConnectorId === id
        const macBusyHere = macBusy?.serverId === id
        const size = narrow ? 'lg' : 'md'
        const outcome = testOutcomes[id]
        // A local server's key can only be added on a Mac, in the Mac app, once its secrets are read
        const needsKey = !here && (local ? onThisMac && macSecrets !== null : hasKey)
        const changeKey = () => (local
            ? handleLocalKey(id, secretNames)
            : openKey(connector, false))
        const addKey = () => (local
            ? handleLocalKey(id, secretNames.filter(name => !macSecrets?.[id]?.some(secret => secret.name === name && secret.set)))
            : openKey(connector, true))

        // Connected nowhere, it can still be removed, so nothing gets stuck
        const removable = here || (!cloud && macs.length === 0)
        const actions = removable ? (
            <div className={styles.connectorActions}>
                {here && onThisMac && (
                    <PillButton
                        onClick={() => handleTest(id)}
                        label={macBusyHere && macBusy?.action === 'test'
                            ? t('settingsPage.connectorsSettings.testingLabel')
                            : t('settingsPage.connectorsSettings.test')}
                        variant="secondary"
                        size={size}
                        disabled={macBusyHere}
                        data-testid={`test-local-${id}`}
                    />
                )}
                {here && onThisMac && connector.local && (
                    <PillButton
                        onClick={() => handleEditLocal(connector)}
                        label={t('settingsPage.connectorsSettings.edit')}
                        variant="secondary"
                        size={size}
                        disabled={busy}
                        data-testid={`edit-connector-${id}`}
                    />
                )}
                {here && hasKey && (
                    <PillButton
                        onClick={() => void changeKey()}
                        label={t('settingsPage.connectorsSettings.changeKey')}
                        variant="secondary"
                        size={size}
                        disabled={busy || macBusyHere}
                        data-testid={`change-key-${id}`}
                    />
                )}
                <PillButton
                    onClick={() => handleRemove(connector)}
                    label={busy
                        ? t('settingsPage.connectorsSettings.removingLabel')
                        : t('settingsPage.connectorsSettings.remove')}
                    variant="danger"
                    size={size}
                    disabled={busy}
                    data-testid={`remove-connector-${id}`}
                />
            </div>
        ) : undefined

        const otherMac = macs[0]?.name
        return (
            <CredentialCard
                key={id}
                label={connector.label}
                pills={cloud || macs.length > 0 ? (
                    <>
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
                    </>
                ) : undefined}
                hint={(
                    <span data-testid={`connector-tools-${id}`}>
                        {t('settingsPage.connectorsSettings.toolCount', { count: connector.toolCount })}
                    </span>
                )}
                message={outcome ? testText(outcome) : null}
                messageKind={outcome && 'error' in outcome ? 'error' : 'success'}
                data-testid={`connector-row-${id}`}
            >
                <SettingsRow
                    label={<span className={styles.connectorRef}>{connector.ref}</span>}
                    action={actions}
                />
                {onThisMac && connector.local && typeof connector.local.askBeforeAgentUse === 'boolean' && (
                    <ToggleRow
                        label={t('settingsPage.connectorsSettings.askBeforeAgentUse')}
                        checked={connector.local.askBeforeAgentUse}
                        onChange={checked => void handleAskBefore(connector, checked)}
                        disabled={busy}
                        data-testid={`ask-before-${id}`}
                    />
                )}
                {approval && forgetServer && (
                    <SettingsRow
                        label={approval.command
                            ? t('settingsPage.connectorsSettings.alwaysAllowedProgram', {
                                program: commandLine(approval.command, approval.args),
                            })
                            : t('settingsPage.connectorsSettings.alwaysAllowed')}
                        action={(
                            <PillButton
                                onClick={() => void handleForgetApproval(id, forgetServer, loadMacSecrets)}
                                label={macBusyHere && macBusy?.action === 'approval'
                                    ? t('settingsPage.connectorsSettings.removingLabel')
                                    : t('settingsPage.connectorsSettings.remove')}
                                variant="secondary"
                                size={size}
                                disabled={macBusyHere}
                                data-testid={`forget-approval-${id}`}
                            />
                        )}
                        data-testid={`connector-approval-${id}`}
                    />
                )}
                {addressApproval && forgetAddress && (
                    <SettingsRow
                        label={t('settingsPage.connectorsSettings.alwaysAllowedAddress', { address: addressApproval.address })}
                        action={(
                            <PillButton
                                onClick={() => void handleForgetApproval(id, forgetAddress, loadAddressApprovals)}
                                label={macBusyHere && macBusy?.action === 'approval'
                                    ? t('settingsPage.connectorsSettings.removingLabel')
                                    : t('settingsPage.connectorsSettings.remove')}
                                variant="secondary"
                                size={size}
                                disabled={macBusyHere}
                                data-testid={`forget-address-${id}`}
                            />
                        )}
                        data-testid={`connector-address-${id}`}
                    />
                )}
                {denial && (
                    <SettingsRow
                        label={t('settingsPage.connectorsSettings.agentDenied', {
                            time: new Date(denial.until).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }),
                        })}
                        action={(
                            <PillButton
                                onClick={() => void handleForgetApproval(id, denied => bridge!.askAgain!(denial.kind, denied), loadDenials)}
                                label={t('settingsPage.connectorsSettings.askAgain')}
                                variant="secondary"
                                size={size}
                                disabled={macBusyHere}
                                data-testid={`ask-again-${id}`}
                            />
                        )}
                        data-testid={`connector-denied-${id}`}
                    />
                )}
                {needsKey && (
                    <SettingsRow
                        label={local && otherMac
                            ? t('settingsPage.connectorsSettings.addKeyHereTitle', { name: connector.label })
                            : t('settingsPage.connectorsSettings.addKeyTitle', { name: connector.label })}
                        action={(
                            <PillButton
                                onClick={() => void addKey()}
                                label={t('settingsPage.connectorsSettings.addKey')}
                                size={size}
                                disabled={macBusyHere}
                                data-testid={`add-key-${id}`}
                            />
                        )}
                        data-testid={`connector-needs-key-${id}`}
                    />
                )}
            </CredentialCard>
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
                placeholder={effectiveCredentialRef(preview?.server_url)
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
                    <div className={styles.connectorList}>{connectors.map(renderConnector)}</div>
                )}

                {oldKeys.length > 0 && (
                    <SettingsRow
                        label={t('settingsPage.connectorsSettings.oldKeys', { count: oldKeys.length, keys: oldKeys.join(', ') })}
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
            </div>

            {chooserOpen && (
                <div className={styles.form} data-testid="connector-chooser">
                    <h3 className={styles.formTitle}>{t('settingsPage.connectorsSettings.chooseTitle')}</h3>
                    <ConnectorCatalogTiles
                        connectors={connectors}
                        onPick={handlePickCatalogEntry}
                        onOpenConnected={handleOpenConnected}
                    />
                    <section className={`${styles.section} ${styles.otherChoices}`}>
                        <h4 className={styles.sectionTitle}>{t('settingsPage.connectorsSettings.somethingElse')}</h4>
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
                    </section>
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

            <Modal
                isOpen={keyFor !== null}
                onClose={closeKey}
                title={keyFor?.adding
                    ? t('settingsPage.connectorsSettings.addKey')
                    : t('settingsPage.connectorsSettings.changeKey')}
                maxWidth="28rem"
            >
                <form className={styles.keyDialog} onSubmit={handleSaveKey} data-testid="connector-key-dialog">
                    <InputTextWithHint
                        layout="stacked"
                        hint={t('settingsPage.connectorsSettings.keyHint')}
                        type="password"
                        autoFocus
                        value={keyInput}
                        onChange={e => setKeyInput(e.target.value)}
                        placeholder={t('settingsPage.connectorsSettings.keyPlaceholder')}
                        disabled={savingKey}
                        data-testid="connector-key-dialog-input"
                    />
                    {!!keyFor?.connector.addresses?.length && (
                        <p className={styles.fieldHelp} data-testid="connector-key-addresses">
                            {t('settingsPage.connectorsSettings.keySentOnlyTo', {
                                addresses: keyFor.connector.addresses.map(shownAddress).join(', '),
                            })}
                        </p>
                    )}
                    {!!keyFor?.connector.addresses?.length && keySharers(keyFor.connector).map(other => (
                        <ToggleRow
                            key={other.id}
                            label={t('settingsPage.connectorsSettings.keyAlsoFor', {
                                name: other.label, addresses: (other.addresses ?? []).map(shownAddress).join(', '),
                            })}
                            checked={keyAlsoFor.includes(other.id)}
                            onChange={checked => setKeyAlsoFor(ids => (checked ? [...ids, other.id] : ids.filter(id => id !== other.id)))}
                            disabled={savingKey}
                            data-testid={`key-also-for-${other.id}`}
                        />
                    ))}
                    <div className={styles.dialogActions}>
                        <PillButton
                            type="button"
                            onClick={closeKey}
                            label={t('settingsPage.connectorsSettings.cancel')}
                            variant="secondary"
                            disabled={savingKey}
                            data-testid="connector-key-dialog-cancel"
                        />
                        <PillButton
                            type="submit"
                            label={savingKey
                                ? t('settingsPage.connectorsSettings.savingLabel')
                                : t('settingsPage.connectorsSettings.keySave')}
                            disabled={savingKey || !keyInput.trim()}
                            data-testid="connector-key-dialog-save"
                        />
                    </div>
                </form>
            </Modal>
        </div>
    )
}
