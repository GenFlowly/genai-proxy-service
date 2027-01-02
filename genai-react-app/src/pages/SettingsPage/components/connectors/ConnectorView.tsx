import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Breadcrumbs, Icon, InputTextWithHint, Modal, PillButton, SettingsCard, SettingsRow, StatusPill, ToggleRow } from '@genflowly/component-library'
import { useAuth } from '../../../../context/AuthContext'
import { useToast } from '../../../../context/ToastContext'
import { storeToolCredentials } from '../../../../services/customerToolsService'
import { isKeyChangedMeanwhile, keyChangeErrorText } from '../../../../services/keyChanges'
import { Connector, changeLocalMcpServer, disconnectConnector } from '../../../../services/connectorsService'
import { MacTestOutcome } from '../../../../utils/macBridge'
import { commandLine } from '../../../../utils/commandLine'
import { shownAddress } from '../../../../utils/keyAddress'
import { useSettingsShell } from '../../SettingsShellContext'
import { AUTH_TYPE, credentialNames, keySharers } from './connectorKeys'
import { logoFor } from './agentConnectionText'
import type { MacConnectorState, Places } from './useMacConnectorState'
import legacy from '../ConnectorsSettings.module.scss'
import styles from './Connections.module.scss'

interface Props {
    connector: Connector
    connectors: Connector[]
    places: Places
    mac: MacConnectorState
    /** Reads the list again after a change. */
    onChanged: () => Promise<void>
    onBack: () => void
    onEditLocal: (connector: Connector) => void
}

/**
 * One Unbiase connector, opened: where it is, where its key goes and where it is used, and the
 * buttons that work here. A server that runs on the Mac keeps its secrets on the Mac that has
 * them; in the Mac app their values are typed in the Mac app's own window, never on this page.
 */
export function ConnectorView({ connector, connectors, places, mac, onChanged, onBack, onEditLocal }: Props): React.ReactElement {
    const { t } = useTranslation()
    const { customerId, getAccessTokenSilently, isAuthenticated } = useAuth()
    const { showToast } = useToast()
    const { narrow } = useSettingsShell()
    const { bridge, macSecrets, approvals, addressApprovals, denials, loadMacSecrets, loadAddressApprovals, loadDenials } = mac
    const loadConnectors = onChanged

    const [busy, setBusy] = useState(false)
    const [removeOpen, setRemoveOpen] = useState(false)
    const [outcome, setOutcome] = useState<MacTestOutcome | null>(null)
    const [macBusy, setMacBusy] = useState<'secret' | 'test' | 'approval' | null>(null)

    // Change key and Add key: one field, typed here and sent at once
    const [keyFor, setKeyFor] = useState<{ adding: boolean } | null>(null)
    // The other connectors, by id, that the key being typed is for too
    const [keyAlsoFor, setKeyAlsoFor] = useState<string[]>([])
    const [keyInput, setKeyInput] = useState('')
    const [savingKey, setSavingKey] = useState(false)

    const id = connector.id
    const { cloud, macs, here } = places
    const local = connector.kind === 'local'
    const secretNames = connector.local?.secretNames ?? []
    const hasKey = local ? secretNames.length > 0 : connector.credentialRef !== ''
    const onThisMac = !!bridge && local
    const size = narrow ? 'lg' : 'md'
    const sharers = keySharers(connectors, connector)

    const requireAuth = (): boolean => {
        if (!isAuthenticated || !customerId) {
            showToast(t('settingsPage.connectorsSettings.loginFirstToast'))
            return false
        }
        return true
    }

    const handleAskBefore = async (askBeforeAgentUse: boolean) => {
        const server = connector.local
        if (!server || !requireAuth()) return
        try {
            setBusy(true)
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
            setBusy(false)
        }
    }

    /** Removes it from the cloud and from every Mac. */
    const handleRemove = async () => {
        setRemoveOpen(false)
        try {
            setBusy(true)
            const token = await getAccessTokenSilently()
            await disconnectConnector(token, id)
            showToast(t('settingsPage.connectorsSettings.removedToast', { name: connector.label }))
            onBack()
            await loadConnectors()
        } catch (error: any) {
            console.error(error)
            showToast(error.message || t('settingsPage.connectorsSettings.disconnectErrorToast'))
        } finally {
            setBusy(false)
        }
    }

    const openKey = (adding: boolean) => {
        setKeyInput('')
        setKeyAlsoFor([])
        setKeyFor({ adding })
    }

    const closeKey = () => {
        if (savingKey) return
        setKeyInput('')
        setKeyFor(null)
    }

    const handleSaveKey = async (event: React.FormEvent) => {
        event.preventDefault()
        const key = keyInput.trim()
        if (!keyFor || !key || !requireAuth()) return
        try {
            setSavingKey(true)
            const token = await getAccessTokenSilently()
            const names = await credentialNames(token, connector)
            await storeToolCredentials(token, {
                toolType: connector.credentialRef,
                authType: AUTH_TYPE,
                credentials: Object.fromEntries(names.map(name => [name, key])),
                connectorId: id,
                ...(connector.addresses?.length && {
                    addresses: [
                        ...connector.addresses,
                        ...sharers.filter(other => keyAlsoFor.includes(other.id)).flatMap(other => other.addresses ?? []),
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
    const handleLocalKey = async (names: string[]) => {
        if (!bridge) return
        setMacBusy('secret')
        try {
            for (const name of names) {
                if (!(await bridge.setLocalSecret(id, name))) break
            }
        } catch (error) {
            console.error(error)
            showToast(t('settingsPage.connectorsSettings.macErrorToast'))
        } finally {
            setMacBusy(null)
        }
        await loadMacSecrets()
    }

    const handleTest = async () => {
        if (!bridge) return
        setMacBusy('test')
        try {
            setOutcome(await bridge.testLocalServer(id))
        } catch (error) {
            console.error(error)
            setOutcome({ error: t('settingsPage.connectorsSettings.macErrorToast') })
        } finally {
            setMacBusy(null)
        }
        // A Test reports the tools it found, so the list shows them
        await loadConnectors()
    }

    /** Takes back "Always allow", or a Deny: the Mac app asks again the next time something starts the server, or uses the connector. */
    const handleForgetApproval = async (forget: (id: string) => Promise<boolean>, reload: () => Promise<void>) => {
        setMacBusy('approval')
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

    const testText = (found: MacTestOutcome): string => {
        if ('error' in found) return found.error
        if (found.tools.length === 0) return t('settingsPage.connectorsSettings.testFoundNone')
        return t('settingsPage.connectorsSettings.testFound', { count: found.tools.length, tools: found.tools.join(', ') })
    }

    // This Mac starts it, or connects to its private address, without asking, as the person chose; only a Mac app that can forget that shows it
    const forgetServer = onThisMac ? bridge?.forgetLocalServerApproval : undefined
    const forgetAddress = connector.kind === 'mcp' ? bridge?.forgetConnectorAddressApproval : undefined
    const approval = forgetServer ? approvals[id] : undefined
    const addressApproval = forgetAddress ? addressApprovals[id] : undefined
    const denial = bridge?.askAgain
        ? denials.find(denied => denied.id === id && denied.kind === connector.kind && Date.parse(denied.until) > Date.now())
        : undefined
    // A local server's key can only be added on a Mac, in the Mac app, once its secrets are read
    const needsKey = !here && (local ? onThisMac && macSecrets !== null : hasKey)
    const changeKey = () => (local ? handleLocalKey(secretNames) : openKey(false))
    const addKey = () => (local
        ? handleLocalKey(secretNames.filter(name => !macSecrets?.[id]?.some(secret => secret.name === name && secret.set)))
        : openKey(true))
    // Connected nowhere, it can still be removed, so nothing gets stuck
    const removable = here || (!cloud && macs.length === 0)
    const otherMac = macs[0]?.name
    const usedIn = cloud
        ? t('settingsPage.connectorsSettings.usedEverywhere')
        : macs.length > 0 ? t('settingsPage.connectorsSettings.usedOnMacs', { macs: macs.map(m => m.name).join(', ') }) : null
    const logo = logoFor(connector.label)

    return (
        <div className={styles.page} data-testid={`connector-view-${id}`}>
            <Breadcrumbs
                className={styles.crumbs}
                items={[{ label: t('settingsPage.connectorsSettings.yourConnectors'), onClick: onBack }, { label: connector.label }]}
                data-testid="connection-crumbs"
            />
            <div className={styles.viewHeader}>
                <span className={styles.mark} aria-hidden="true">
                    {logo ? <Icon src={logo} size={20} /> : <span className={styles.letter}>{connector.label.charAt(0).toUpperCase()}</span>}
                </span>
                <h3 className={styles.viewTitle}>{connector.label}</h3>
                {cloud && <StatusPill kind="ok">{t('settingsPage.connectorsSettings.syncedWithCloud')}</StatusPill>}
                {macs.map(m => <StatusPill key={m.id} kind="ok">{m.name}</StatusPill>)}
            </div>

            <SettingsCard title={t('settingsPage.connectorsSettings.connectionCard')}>
                <SettingsRow
                    label={t(local ? 'settingsPage.connectorsSettings.command' : 'settingsPage.connectorsSettings.address')}
                    action={<span className={styles.monoValue}>{connector.local ? commandLine(connector.local.command, connector.local.args) : connector.ref}</span>}
                    data-testid={`connector-address-row-${id}`}
                />
                {here && hasKey && !local && !!connector.addresses?.length && (
                    <SettingsRow
                        label={t('settingsPage.connectorsSettings.keyHint')}
                        action={(
                            <span className={styles.value}>
                                {t('settingsPage.connectorsSettings.keySavedSentTo', { addresses: connector.addresses.map(shownAddress).join(', ') })}
                            </span>
                        )}
                        data-testid={`connector-key-row-${id}`}
                    />
                )}
                {usedIn && (
                    <SettingsRow
                        label={t('settingsPage.connectorsSettings.usedIn')}
                        action={<span className={styles.value}>{usedIn}</span>}
                        data-testid={`connector-used-in-${id}`}
                    />
                )}
                <SettingsRow
                    label={t('settingsPage.connectorsSettings.toolsCard')}
                    action={<span className={styles.value}>{t('settingsPage.connectorsSettings.toolCount', { count: connector.toolCount })}</span>}
                />
                {onThisMac && connector.local && typeof connector.local.askBeforeAgentUse === 'boolean' && (
                    <ToggleRow
                        label={t('settingsPage.connectorsSettings.askBeforeAgentUse')}
                        checked={connector.local.askBeforeAgentUse}
                        onChange={checked => void handleAskBefore(checked)}
                        disabled={busy}
                        data-testid={`ask-before-${id}`}
                    />
                )}
                {approval && forgetServer && (
                    <SettingsRow
                        label={approval.command
                            ? t('settingsPage.connectorsSettings.alwaysAllowedProgram', { program: commandLine(approval.command, approval.args) })
                            : t('settingsPage.connectorsSettings.alwaysAllowed')}
                        action={(
                            <PillButton
                                onClick={() => void handleForgetApproval(forgetServer, loadMacSecrets)}
                                label={macBusy === 'approval'
                                    ? t('settingsPage.connectorsSettings.removingLabel')
                                    : t('settingsPage.connectorsSettings.remove')}
                                variant="secondary"
                                size={size}
                                disabled={macBusy !== null}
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
                                onClick={() => void handleForgetApproval(forgetAddress, loadAddressApprovals)}
                                label={macBusy === 'approval'
                                    ? t('settingsPage.connectorsSettings.removingLabel')
                                    : t('settingsPage.connectorsSettings.remove')}
                                variant="secondary"
                                size={size}
                                disabled={macBusy !== null}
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
                                onClick={() => void handleForgetApproval(denied => bridge!.askAgain!(denial.kind, denied), loadDenials)}
                                label={t('settingsPage.connectorsSettings.askAgain')}
                                variant="secondary"
                                size={size}
                                disabled={macBusy !== null}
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
                                disabled={macBusy !== null}
                                data-testid={`add-key-${id}`}
                            />
                        )}
                        data-testid={`connector-needs-key-${id}`}
                    />
                )}
                {outcome && (
                    <p
                        className={'error' in outcome ? legacy.fieldError : legacy.fieldHelp}
                        data-kind={'error' in outcome ? 'error' : 'success'}
                        data-testid={`connector-view-${id}-message`}
                    >
                        {testText(outcome)}
                    </p>
                )}
                {removable && (
                    <div className={styles.actions}>
                        {here && hasKey && (
                            <PillButton
                                onClick={() => void changeKey()}
                                label={t('settingsPage.connectorsSettings.changeKey')}
                                variant="secondary"
                                size={size}
                                disabled={busy || macBusy !== null}
                                data-testid={`change-key-${id}`}
                            />
                        )}
                        {here && onThisMac && (
                            <PillButton
                                onClick={() => void handleTest()}
                                label={macBusy === 'test'
                                    ? t('settingsPage.connectorsSettings.testingLabel')
                                    : t('settingsPage.connectorsSettings.test')}
                                variant="secondary"
                                size={size}
                                disabled={macBusy !== null}
                                data-testid={`test-local-${id}`}
                            />
                        )}
                        {here && onThisMac && connector.local && (
                            <PillButton
                                onClick={() => onEditLocal(connector)}
                                label={t('settingsPage.connectorsSettings.edit')}
                                variant="secondary"
                                size={size}
                                disabled={busy}
                                data-testid={`edit-connector-${id}`}
                            />
                        )}
                        <PillButton
                            onClick={() => setRemoveOpen(true)}
                            label={busy
                                ? t('settingsPage.connectorsSettings.removingLabel')
                                : t('settingsPage.connectorsSettings.remove')}
                            variant="danger"
                            size={size}
                            disabled={busy}
                            data-testid={`remove-connector-${id}`}
                        />
                    </div>
                )}
            </SettingsCard>

            <Modal
                isOpen={removeOpen}
                onClose={() => setRemoveOpen(false)}
                title={t('settingsPage.connectorsSettings.removeConfirm', { name: connector.label })}
                maxWidth="28rem"
            >
                <p className={styles.dialogText}>{t('settingsPage.connectorsSettings.removeConfirmText', { name: connector.label })}</p>
                <div className={styles.dialogActions}>
                    <PillButton
                        onClick={() => setRemoveOpen(false)}
                        label={t('settingsPage.connectorsSettings.cancel')}
                        variant="secondary"
                        data-testid="remove-dialog-cancel"
                    />
                    <PillButton
                        onClick={() => void handleRemove()}
                        label={t('settingsPage.connectorsSettings.remove')}
                        variant="danger"
                        data-testid="remove-dialog-confirm"
                    />
                </div>
            </Modal>

            <Modal
                isOpen={keyFor !== null}
                onClose={closeKey}
                title={keyFor?.adding
                    ? t('settingsPage.connectorsSettings.addKey')
                    : t('settingsPage.connectorsSettings.changeKey')}
                maxWidth="28rem"
            >
                <form className={legacy.keyDialog} onSubmit={handleSaveKey} data-testid="connector-key-dialog">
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
                    {!!connector.addresses?.length && (
                        <p className={legacy.fieldHelp} data-testid="connector-key-addresses">
                            {t('settingsPage.connectorsSettings.keySentOnlyTo', { addresses: connector.addresses.map(shownAddress).join(', ') })}
                        </p>
                    )}
                    {!!connector.addresses?.length && sharers.map(other => (
                        <ToggleRow
                            key={other.id}
                            label={t('settingsPage.connectorsSettings.keyAlsoFor', {
                                name: other.label, addresses: (other.addresses ?? []).map(shownAddress).join(', '),
                            })}
                            checked={keyAlsoFor.includes(other.id)}
                            onChange={checked => setKeyAlsoFor(ids => (checked ? [...ids, other.id] : ids.filter(otherId => otherId !== other.id)))}
                            disabled={savingKey}
                            data-testid={`key-also-for-${other.id}`}
                        />
                    ))}
                    <div className={legacy.dialogActions}>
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
