import React, { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Modal, PillButton } from '@genflowly/component-library'
import { useToast } from '../../../../context/ToastContext'
import { MacAttachOffer, syncBridge } from '../../../../utils/macBridge'
import styles from './MacAppPages.module.scss'

/**
 * After the first sign-in on a Mac with Build data of its own (UA-459): "Attach the N
 * conversations and M agents on this Mac to <account>?" Driven by the Mac app's bridge alone: the
 * offer it sends after the sign-in, or the one its status still carries when this mounts later.
 * Attach moves the data to the account; Keep apart leaves it, and the question returns on the
 * next sign-in. Renders nothing outside the Mac app.
 */
export function AttachLocalDataDialog(): React.ReactElement | null {
    const { t } = useTranslation()
    const { showToast } = useToast()
    const bridge = syncBridge()
    const [offer, setOffer] = useState<MacAttachOffer | null>(null)
    const [busy, setBusy] = useState(false)

    useEffect(() => {
        if (!bridge) return
        let heard = false
        let unmounted = false
        const stop = bridge.onAttachOffer(next => {
            heard = true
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

    const attach = async () => {
        setBusy(true)
        try {
            await bridge.attachLocalData()
            showToast(t('settingsPage.macAccount.attachedToast', { account: offer.account.name }))
            setOffer(null)
        } catch (error) {
            console.error(error)
            showToast(t('settingsPage.macAccount.errorToast'))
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
                    {t('settingsPage.macAccount.attachDialog.text', {
                        conversations: t('settingsPage.macAccount.attachDialog.conversations', { count: offer.conversations }),
                        agents: t('settingsPage.macAccount.attachDialog.agents', { count: offer.agents }),
                        account: offer.account.name,
                    })}
                </p>
                <p className={styles.dialogText}>{t('settingsPage.macAccount.attachDialog.detail')}</p>
                <div className={styles.dialogActions}>
                    <PillButton label={t('settingsPage.macAccount.attachDialog.keepApart')} variant="secondary" disabled={busy} onClick={() => void keepApart()} data-testid="attach-local-data-keep" />
                    <PillButton label={t(busy ? 'settingsPage.macAccount.attachDialog.attaching' : 'settingsPage.macAccount.attachDialog.attach')} disabled={busy} onClick={() => void attach()} data-testid="attach-local-data-attach" />
                </div>
            </div>
        </Modal>
    )
}
