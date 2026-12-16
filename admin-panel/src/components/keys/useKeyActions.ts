import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { SystemApiKey } from '../../models/systemApiKeys.models'
import { patchSystemApiKey, retireSystemApiKey, validateSystemApiKey } from '../../services/systemApiKeysService'
import { DEFAULT_GRACE_DAYS } from '../../lib/systemKeys'
import { shortDate } from '../../lib/format'
import { useConfirm } from '../../shell/ConfirmContext'
import { useToast } from '../../shell/ToastContext'

export interface KeyActions {
    /** The key an action is running on; its buttons are off until it ends. */
    busyKeyId: string | null
    validate: (key: SystemApiKey) => Promise<void>
    moveToStandby: (key: SystemApiKey) => Promise<void>
    activate: (key: SystemApiKey) => Promise<void>
    retire: (key: SystemApiKey) => Promise<void>
}

/** Reloads every key list and the changed key's usage after a change. */
export function useRefreshKeys() {
    const queryClient = useQueryClient()
    return (keyId?: string) => Promise.all([
        queryClient.invalidateQueries({ queryKey: ['system-api-keys'] }),
        keyId ? queryClient.invalidateQueries({ queryKey: ['system-api-key-usage', keyId] }) : Promise.resolve(),
    ])
}

/**
 * The actions every key row, card and dock offers, each through the typed confirm when it takes
 * a key out of service, each reporting through a toast. [vendorName] names the key's vendor;
 * [siblings] are the other keys of the same vendor, to warn before the last active one goes.
 */
export function useKeyActions(vendorName: (vendor: string) => string, siblings: (key: SystemApiKey) => SystemApiKey[]): KeyActions {
    const confirm = useConfirm()
    const { showToast, showError } = useToast()
    const refresh = useRefreshKeys()
    const [busyKeyId, setBusyKeyId] = useState<string | null>(null)

    const running = async (key: SystemApiKey, failure: string, action: () => Promise<void>) => {
        setBusyKeyId(key.keyId)
        try {
            await action()
        } catch (error) {
            showError(error, failure)
        } finally {
            setBusyKeyId(null)
            await refresh(key.keyId)
        }
    }

    const lastActiveWarning = (key: SystemApiKey): string => {
        if (key.status !== 'ACTIVE') return ''
        const othersActive = siblings(key).some((other) => other.keyId !== key.keyId && other.status === 'ACTIVE')
        return othersActive ? '' : ` It is the only active ${vendorName(key.aiVendor)} key, so PAYGO customers lose ${vendorName(key.aiVendor)} until another is added.`
    }

    const validate = (key: SystemApiKey) => running(key, `Could not check ${key.label}`, async () => {
        const result = await validateSystemApiKey(key.keyId)
        if (result.valid) {
            showToast(result.key.status === 'ACTIVE' && key.status === 'INVALID' ? `${key.label} is valid again and active` : `${key.label} is valid`)
        } else {
            const reason = result.detail ? `: ${result.detail}` : ''
            showError(new Error(`${vendorName(key.aiVendor)} rejected ${key.label}${reason}. It is marked invalid.`))
        }
    })

    const moveToStandby = async (key: SystemApiKey) => {
        const confirmed = await confirm({
            title: `Move ${key.label} to standby?`,
            message: `It stops serving at once; requests move to the vendor’s other keys for its tier. Activate it again at any time.${lastActiveWarning(key)}`,
            confirmWord: 'STANDBY',
            confirmLabel: 'Move to standby',
            danger: false,
        })
        if (!confirmed) return
        await running(key, `Could not move ${key.label} to standby`, async () => {
            await patchSystemApiKey(key.keyId, { status: 'STANDBY' })
            showToast(`${key.label} is on standby`)
        })
    }

    const activate = (key: SystemApiKey) => running(key, `Could not activate ${key.label}`, async () => {
        await patchSystemApiKey(key.keyId, { status: 'ACTIVE' })
        showToast(`${key.label} is active`)
    })

    const retire = async (key: SystemApiKey) => {
        const now = key.status === 'RETIRING'
        const graceful = key.status === 'ACTIVE'
        const message = now
            ? 'It stops serving at once instead of on its retirement date and is never used again. Its usage history is kept.'
            : graceful
                ? `It keeps serving in-flight and new requests for ${DEFAULT_GRACE_DAYS} days, then retires for good. Rotate instead to put a new key in its place.${lastActiveWarning(key)}`
                : 'It is retired at once and never used again. Its usage history is kept.'
        const confirmed = await confirm({
            title: now ? `Retire ${key.label} now?` : `Retire ${key.label}?`,
            message,
            confirmWord: 'RETIRE',
            confirmLabel: now ? 'Retire now' : 'Retire key',
        })
        if (!confirmed) return
        await running(key, `Could not retire ${key.label}`, async () => {
            const retired = await retireSystemApiKey(key.keyId, now ? { now: true } : {})
            showToast(retired.status === 'RETIRING' && retired.retireAt
                ? `${key.label} retires on ${shortDate(retired.retireAt)}`
                : `${key.label} is retired`)
        })
    }

    return { busyKeyId, validate, moveToStandby, activate, retire }
}
