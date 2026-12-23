import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Modal, PillButton } from '@genflowly/component-library'
import { useAuth } from '../../../context/AuthContext'
import { PartFollower } from '../../../models/part.models'
import { deletePart } from '../../../services/partService'
import { ServerMessageError } from '../../../utils/serverMessage'
import styles from './PartPages.module.scss'

interface DeletePartDialogProps {
    partId: string
    name: string
    /** The instructions the creator can see that place the part; their boxes become text. */
    followers: PartFollower[]
    onClose: () => void
    onDeleted: () => void
}

/** What the server said stops the delete: the instructions it named. */
interface InUse {
    names: string
    count: number
    blocking: number
    message: string
}

/**
 * Confirms deleting a part. Instructions that use it are named first: the
 * creator's own get the part's text in place of the box. When the server
 * finds instructions the creator can't edit, it says so and nothing is
 * deleted; when it finds more of the creator's own than were listed, it
 * names them and asks again.
 */
export default function DeletePartDialog({ partId, name, followers, onClose, onDeleted }: DeletePartDialogProps): React.ReactElement {
    const { t } = useTranslation()
    const { getAccessTokenSilently } = useAuth()
    const [busy, setBusy] = useState(false)
    const [inUse, setInUse] = useState<InUse | null>(null)
    const [failed, setFailed] = useState<string | null>(null)
    const listed = followers.map(follower => follower.name).join(', ')
    const freezing = inUse ? inUse.blocking === 0 : followers.length > 0
    const names = inUse && inUse.blocking === 0 ? inUse.names : listed
    const count = inUse && inUse.blocking === 0 ? inUse.count : followers.length

    const run = async () => {
        setBusy(true)
        setFailed(null)
        try {
            await deletePart(await getAccessTokenSilently(), partId, freezing)
            onDeleted()
        } catch (error) {
            if (error instanceof ServerMessageError && error.code === 'PART_IN_USE') {
                const params = error.params ?? {}
                setInUse({
                    names: String(params.names ?? ''),
                    count: Number(params.count ?? 0),
                    blocking: Number(params.blocking ?? 0),
                    message: error.message,
                })
            } else {
                setFailed(error instanceof ServerMessageError ? error.message : t('instructionsPage.part.deleteFailed'))
            }
        } finally {
            setBusy(false)
        }
    }

    const blocked = !!inUse && inUse.blocking > 0
    return (
        <Modal isOpen onClose={onClose} title={t('instructionsPage.part.deleteTitle', { name })} maxWidth="30rem">
            <div className={styles.dialog} data-testid="delete-part-dialog">
                {blocked ? (
                    <p className={styles.dialogText} role="alert" data-testid="delete-part-blocked">{inUse.message}</p>
                ) : (
                    <>
                        <p className={styles.dialogText}>{t('instructionsPage.part.deleteConfirm')}</p>
                        {freezing && (
                            <p className={styles.dialogText} data-testid="delete-part-freezing">
                                {t('instructionsPage.part.deleteFreeze', { count, names })}
                            </p>
                        )}
                    </>
                )}
                {failed && <p className={styles.dialogError} role="alert">{failed}</p>}
                <div className={styles.dialogActions}>
                    <PillButton
                        variant="secondary"
                        label={t(blocked ? 'instructionsPage.part.close' : 'instructionsPage.part.cancel')}
                        onClick={onClose}
                        disabled={busy}
                        data-testid="delete-part-cancel"
                    />
                    {!blocked && (
                        <PillButton
                            variant="danger"
                            label={busy
                                ? t('instructionsPage.part.deleting')
                                : t(freezing ? 'instructionsPage.part.deleteKeepText' : 'instructionsPage.part.deleteButton')}
                            onClick={run}
                            disabled={busy}
                            data-testid="delete-part-confirm"
                        />
                    )}
                </div>
            </div>
        </Modal>
    )
}
