import React, { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Modal, PillButton } from '@genflowly/component-library'
import { useToast } from '../../../../context/ToastContext'
import { MacAttachOffer, syncBridge } from '../../../../utils/macBridge'
import { bridgeErrorText } from '../../../../utils/serverMessage'
import styles from './MacAppPages.module.scss'

type T = ReturnType<typeof useTranslation>['t']
const KINDS = ['conversations', 'agents', 'instructions', 'parts', 'connectors', 'vendorKeys'] as const

/** "3 conversations, 1 agent and 2 connectors": what the offer holds, leaving out what it has none of. */
export function attachItems(t: T, offer: Partial<Record<typeof KINDS[number], number>>): string {
    const kinds = KINDS.filter(kind => (offer[kind] ?? 0) > 0)
    const named = (kinds.length > 0 ? kinds : [KINDS[0]]).map(kind => t(`settingsPage.macAccount.attachDialog.${kind}`, { count: offer[kind] ?? 0 }))
    if (named.length === 1) return named[0]
    return t('settingsPage.macAccount.attachDialog.list', { items: named.slice(0, -1).join(', '), last: named[named.length - 1] })
}

/**
 * After the first sign-in on a Mac with Build data of its own (UA-459): "Sync this Mac?", with
 * what would sync, its connectors among it. Driven by the Mac app's bridge alone: the offer it
 * sends after the sign-in, or the one its status still carries when this mounts later. Sync moves
 * the data to the account; Not now leaves it, and the question returns on the next sign-in.
 * Renders nothing outside the Mac app.
 */
export function AttachLocalDataDialog(): React.ReactElement | null {
    const { t } = useTranslation()
    const { showToast } = useToast()
    const bridge = syncBridge()
    const [offer, setOffer] = useState<MacAttachOffer | null>(null)
    const [busy, setBusy] = useState(false)
    const [replaceConfirmed, setReplaceConfirmed] = useState(false)

    useEffect(() => {
        if (!bridge) return
        let heard = false
        let unmounted = false
        const stop = bridge.onAttachOffer(next => {
            heard = true
            setReplaceConfirmed(false)
            setOffer(next)
        })
        bridge.syncStatus()
            .then(status => {
                if (!heard && !unmounted && status.offer) setOffer(status.offer)
            })
            .catch(error => console.error(error))
        return () => {
            unmounted = true
            stop()
        }
    }, [bridge])

    if (!bridge || !offer) return null

    const keys = offer.keys ?? []
    const keysOnly = keys.length > 0 && offer.conversations + offer.agents + offer.jobs + offer.instructions + offer.parts + (offer.connectors ?? 0) === 0
    const replaced = keys.filter(key => key.replaces).map(key => key.name)
    const names = (list: string[]) => list.length === 1
        ? list[0]
        : t('settingsPage.macAccount.attachDialog.list', { items: list.slice(0, -1).join(', '), last: list[list.length - 1] })

    const attach = async () => {
        setBusy(true)
        try {
            await bridge.attachLocalData()
            showToast(t('settingsPage.macAccount.attachedToast', { account: offer.account.name }), { acrossAccounts: true })
            setOffer(null)
        } catch (error) {
            console.error(error)
            showToast(bridgeErrorText(error, t('settingsPage.macAccount.errorToast')), { acrossAccounts: true })
        } finally {
            setBusy(false)
        }
    }

    const keepApart = async () => {
        setOffer(null)
        try {
            await bridge.dismissAttachOffer()
        } catch (error) {
            console.error(error)
        }
    }

    return (
        <Modal isOpen onClose={() => !busy && void keepApart()} title={t('settingsPage.macAccount.attachDialog.title')} maxWidth="30rem">
            <div data-testid="attach-local-data-dialog">
                <p className={styles.dialogText}>
                    {keysOnly
                        ? t('settingsPage.macAccount.attachDialog.keysOnly', { count: keys.length, keys: names(keys.map(key => key.name)), account: offer.account.name })
                        : t('settingsPage.macAccount.attachDialog.text', { items: attachItems(t, offer), account: offer.account.name })}
                </p>
                {keys.length > 0 && !keysOnly && (
                    <p className={styles.dialogText} data-testid="attach-local-data-keys">
                        {t('settingsPage.macAccount.attachDialog.keysList', { count: keys.length, keys: names(keys.map(key => key.name)) })}
                    </p>
                )}
                <p className={styles.dialogText}>{t('settingsPage.macAccount.attachDialog.keys')}</p>
                {replaced.length > 0 && (
                    <label className={styles.dialogConfirm}>
                        <input
                            type="checkbox"
                            checked={replaceConfirmed}
                            disabled={busy}
                            onChange={event => setReplaceConfirmed(event.target.checked)}
                            data-testid="attach-local-data-replace"
                        />
                        <span>{t('settingsPage.macAccount.attachDialog.replaceKeys', { count: replaced.length, keys: names(replaced), account: offer.account.name })}</span>
                    </label>
                )}
                <p className={styles.dialogText}>{t('settingsPage.macAccount.attachDialog.detail')}</p>
                <div className={styles.dialogActions}>
                    <PillButton label={t('settingsPage.macAccount.attachDialog.keepApart')} variant="secondary" disabled={busy} onClick={() => void keepApart()} data-testid="attach-local-data-keep" />
                    <PillButton label={t(busy ? 'settingsPage.macAccount.attachDialog.attaching' : 'settingsPage.macAccount.attachDialog.attach')} disabled={busy || (replaced.length > 0 && !replaceConfirmed)} onClick={() => void attach()} data-testid="attach-local-data-attach" />
                </div>
            </div>
        </Modal>
    )
}
