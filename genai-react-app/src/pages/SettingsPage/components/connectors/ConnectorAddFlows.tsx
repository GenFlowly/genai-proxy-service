import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { InputTextWithHint, PillButton } from '@genflowly/component-library'
import { useAuth } from '../../../../context/AuthContext'
import { useToast } from '../../../../context/ToastContext'
import { ICONS } from '../../../../constants/icons'
import { getToolCredentialStatuses, hasKeyFor, storeToolCredentials } from '../../../../services/customerToolsService'
import { isKeyChangedMeanwhile, keyChangeErrorText } from '../../../../services/keyChanges'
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
    discoverMcpConnector,
    freeCredentialRef,
    importSpecConnector,
    previewSpecConnector,
} from '../../../../services/connectorsService'
import { serverMessageText } from '../../../../utils/serverMessage'
import { useSettingsShell } from '../../SettingsShellContext'
import { ConnectorCatalogTiles } from '../ConnectorCatalogTiles'
import styles from '../ConnectorsSettings.module.scss'
import { AUTH_TYPE, hostOf } from './connectorKeys'

/** Where imported drafts land, so the page can point at them. */
const TOOLS_PATH = '/settings/connectors/tools'

const isHttps = (url: string): boolean => url.trim().toLowerCase().startsWith('https://')

/** One entry per non-empty line: arguments and secret names are typed one per line. */
const linesOf = (text: string): string[] => text.split('\n').map(line => line.trim()).filter(Boolean)

/** The first name listed twice, if any. */
const repeatedName = (names: string[]): string | undefined => (
    names.find((name, index) => names.indexOf(name) !== index)
)

interface LocalFieldErrors {
    name?: string
    command?: string
    secretNames?: string
}

/** Where the add view starts: the chooser, a form (an MCP one maybe filled in), or a server on the Mac being edited. */
export type AddStart =
    | { kind: 'chooser' }
    | { kind: 'openapi' }
    | { kind: 'mcp'; url?: string; name?: string }
    | { kind: 'local'; editing?: Connector }

interface Props {
    start: AddStart
    connectors: Connector[]
    /** Reads the list again after something was added or changed. */
    onChanged: () => Promise<void>
    onClose: () => void
    /** A popular connector not connected yet: open the MCP form for it. */
    onPickCatalogEntry: (entry: CatalogEntry) => void
    /** A popular connector already connected: open it. */
    onOpenConnected: (connector: Connector) => void
}

/**
 * Adding a connector: one thing connected, many tools out of it. Both flows are two steps, and
 * the second step is the point: the customer sees exactly what they are about to get and says yes
 * to it. The first step writes nothing.
 *
 * Secret values are posted to the credential store and referenced by name; a connector request
 * never carries one. A server on the Mac is added here and started only by the Mac app; no secret
 * value is ever typed on this page, only the names the Mac app asks for.
 */
export function ConnectorAddFlows({ start, connectors, onChanged, onClose, onPickCatalogEntry, onOpenConnected }: Props): React.ReactElement {
    const { t } = useTranslation()
    const { customerId, getAccessTokenSilently, isAuthenticated } = useAuth()
    const { showToast } = useToast()
    const { narrow } = useSettingsShell()
    const fieldLayout = narrow ? 'stacked' : 'inline'
    const loadConnectors = onChanged

    const editing = start.kind === 'local' ? start.editing?.local ?? null : null
    const [chooserOpen, setChooserOpen] = useState(start.kind === 'chooser')
    const [flow, setFlow] = useState<ConnectorKind | null>(start.kind === 'chooser' ? null : start.kind)

    const [url, setUrl] = useState(start.kind === 'mcp' ? start.url ?? '' : '')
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
    const [label, setLabel] = useState(start.kind === 'mcp' ? start.name ?? '' : '')
    const [connecting, setConnecting] = useState(false)
    // Asked with no key: none was typed and none is stored under the name, so
    // the connection is saved without one too
    const [keyless, setKeyless] = useState(false)

    // A server on the Mac: added here, started only by the Mac app. No secret
    // value is ever typed on this page, only the names the Mac app asks for.
    const editingLocalId = editing?.id ?? null
    const [localName, setLocalName] = useState(editing?.name ?? '')
    const [localCommand, setLocalCommand] = useState(editing?.command ?? '')
    const [localArgs, setLocalArgs] = useState(editing?.args.join('\n') ?? '')
    const [localSecretNames, setLocalSecretNames] = useState(editing?.secretNames.join('\n') ?? '')
    const [localFieldErrors, setLocalFieldErrors] = useState<LocalFieldErrors>({})
    const [localError, setLocalError] = useState<string | null>(null)
    const [savingLocal, setSavingLocal] = useState(false)

    const handleChooseFlow = (kind: ConnectorKind) => {
        setChooserOpen(false)
        setFlow(kind)
    }

    const handleCloseFlow = () => {
        setSecret('')
        onClose()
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
        <>
                {chooserOpen && (
                    <div className={styles.form} data-testid="connector-chooser">
                        <h3 className={styles.formTitle}>{t('settingsPage.connectorsSettings.chooseTitle')}</h3>
                        <ConnectorCatalogTiles
                            connectors={connectors}
                            onPick={onPickCatalogEntry}
                            onOpenConnected={onOpenConnected}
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
        </>
    )
}
