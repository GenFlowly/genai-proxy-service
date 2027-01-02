import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useToast } from '../../../../context/ToastContext'
import { Connector } from '../../../../services/connectorsService'
import {
    HostIdentity,
    MacAgentDenial,
    MacConnectorAddressApproval,
    MacDevice,
    MacLocalServerApproval,
    MacSecretStatus,
    lacksAccount,
    macBridge,
} from '../../../../utils/macBridge'

/** Where a connector works, and whether that takes in where this page runs: the cloud on the website, this Mac in the Mac app. */
export interface Places {
    cloud: boolean
    macs: MacDevice[]
    here: boolean
}

/**
 * What this Mac knows about the Unbiase connectors, read through the Mac app's bridge: this Mac,
 * each local server's secrets on it (null until read), the servers and private addresses it uses
 * without asking, what agents may not use for now, and keys an earlier Mac app left. Outside the
 * Mac app every part stays empty.
 */
export function useMacConnectorState(connectors: Connector[]) {
    const { t } = useTranslation()
    const { showToast } = useToast()
    const bridge = macBridge()
    const [device, setDevice] = useState<MacDevice | null>(null)
    const [macSecrets, setMacSecrets] = useState<Record<string, MacSecretStatus[]> | null>(null)
    const [approvals, setApprovals] = useState<Record<string, MacLocalServerApproval>>({})
    const [addressApprovals, setAddressApprovals] = useState<Record<string, MacConnectorAddressApproval>>({})
    const [denials, setDenials] = useState<MacAgentDenial[]>([])
    const [oldKeys, setOldKeys] = useState<string[]>([])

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

    const loadOldKeys = useCallback(async () => {
        if (!bridge?.oldConnectorKeys || !bridge.removeOldConnectorKeys) return
        try {
            setOldKeys(await bridge.oldConnectorKeys())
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

    /** A local server's secrets this Mac holds: all of them, or none needed. */
    const secretsHere = (connector: Connector): boolean => {
        const names = connector.local?.secretNames ?? []
        return names.length === 0 || (!!macSecrets && names.every(name => (
            macSecrets[connector.id]?.some(secret => secret.name === name && secret.set)
        )))
    }

    /** `cloudRefs`: the credential names with a key in the cloud, for a cloud that doesn't say `cloud` itself. */
    const placesOf = (connector: Connector, cloudRefs: string[], hostIdentity: HostIdentity | null | undefined): Places => {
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

    return {
        bridge,
        device,
        macSecrets,
        approvals,
        addressApprovals,
        denials,
        oldKeys,
        loadMacSecrets,
        loadAddressApprovals,
        loadDenials,
        loadOldKeys,
        placesOf,
    }
}

export type MacConnectorState = ReturnType<typeof useMacConnectorState>
