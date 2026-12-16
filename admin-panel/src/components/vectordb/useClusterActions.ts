import { useState } from 'react'
import { SystemApiKey } from '../../models/systemApiKeys.models'
import { patchSystemApiKey, retireSystemApiKey, validateSystemApiKey } from '../../services/systemApiKeysService'
import { useConfirm } from '../../shell/ConfirmContext'
import { useToast } from '../../shell/ToastContext'
import { useRefreshKeys } from '../keys/useKeyActions'
import { customersText } from '../../lib/vectorDb'

export interface ClusterActions {
    /** The cluster an action is running on; its buttons are off until it ends. */
    busyKeyId: string | null
    validate: (cluster: SystemApiKey) => Promise<void>
    moveToStandby: (cluster: SystemApiKey) => Promise<void>
    activate: (cluster: SystemApiKey) => Promise<void>
    retire: (cluster: SystemApiKey) => Promise<void>
}

/**
 * What a cluster's row and dock offer. Unlike a key, a cluster keeps the customers assigned to it
 * through standby and invalid, and the proxy refuses to retire one that still has customers or
 * rows; its refusal comes back as a toast.
 */
export function useClusterActions(): ClusterActions {
    const confirm = useConfirm()
    const { showToast, showError } = useToast()
    const refresh = useRefreshKeys()
    const [busyKeyId, setBusyKeyId] = useState<string | null>(null)

    const running = async (cluster: SystemApiKey, failure: string, action: () => Promise<void>) => {
        setBusyKeyId(cluster.keyId)
        try {
            await action()
        } catch (error) {
            showError(error, failure)
        } finally {
            setBusyKeyId(null)
            await refresh(cluster.keyId)
        }
    }

    const validate = (cluster: SystemApiKey) => running(cluster, `Could not check ${cluster.label}`, async () => {
        const result = await validateSystemApiKey(cluster.keyId)
        if (result.valid) {
            showToast(result.key.status === 'ACTIVE' && cluster.status === 'INVALID' ? `${cluster.label} answers again and is active` : `${cluster.label} answers`)
        } else {
            const reason = result.detail ? ` (${result.detail})` : ''
            showError(new Error(`The cluster refused ${cluster.label}’s token${reason}. It is marked invalid; its customers stay on it.`))
        }
    })

    const moveToStandby = async (cluster: SystemApiKey) => {
        const confirmed = await confirm({
            title: `Move ${cluster.label} to standby?`,
            message: `No new customer is assigned to it. The ${customersText(cluster)} already on it keep using it. Activate it again at any time.`,
            confirmWord: 'STANDBY',
            confirmLabel: 'Move to standby',
            danger: false,
        })
        if (!confirmed) return
        await running(cluster, `Could not move ${cluster.label} to standby`, async () => {
            await patchSystemApiKey(cluster.keyId, { status: 'STANDBY' })
            showToast(`${cluster.label} is on standby`)
        })
    }

    const activate = (cluster: SystemApiKey) => running(cluster, `Could not activate ${cluster.label}`, async () => {
        await patchSystemApiKey(cluster.keyId, { status: 'ACTIVE' })
        showToast(`${cluster.label} is active`)
    })

    const retire = async (cluster: SystemApiKey) => {
        const confirmed = await confirm({
            title: `Retire ${cluster.label}?`,
            message: 'It is never used again. The proxy checks first that no customer is assigned to it and that it holds no rows, and refuses otherwise.',
            confirmWord: 'RETIRE',
            confirmLabel: 'Retire cluster',
        })
        if (!confirmed) return
        await running(cluster, `Could not retire ${cluster.label}`, async () => {
            await retireSystemApiKey(cluster.keyId, { now: true })
            showToast(`${cluster.label} is retired`)
        })
    }

    return { busyKeyId, validate, moveToStandby, activate, retire }
}
