import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Modal, PillButton } from '@genflowly/component-library'
import styles from './ConfirmDialog.module.scss'

export interface ConfirmDialogProps {
    title: string
    message: string
    /** The danger button: what the action is called, e.g. Delete or Discard. */
    confirmLabel: string
    /** The danger button while the action runs. */
    busyLabel: string
    /** Runs the action; the dialog waits for it, and its host closes it. */
    onConfirm: () => Promise<void> | void
    onClose: () => void
    /** The prefix of the test ids: the dialog, `-cancel` and `-confirm`. */
    'data-testid': string
}

/**
 * Asks before an action that loses something, as the part delete does: the
 * question, Cancel and the action in the danger colour. It can't be dismissed
 * while the action runs.
 */
export default function ConfirmDialog({
    title, message, confirmLabel, busyLabel, onConfirm, onClose, 'data-testid': testId,
}: ConfirmDialogProps): React.ReactElement {
    const { t } = useTranslation()
    const [busy, setBusy] = useState(false)
    const confirm = async () => {
        setBusy(true)
        try {
            await onConfirm()
        } finally {
            setBusy(false)
        }
    }
    return (
        <Modal isOpen onClose={() => { if (!busy) onClose() }} title={title} maxWidth="28rem">
            <div className={styles.dialog} data-testid={testId}>
                <p className={styles.message}>{message}</p>
                <div className={styles.actions}>
                    <PillButton
                        variant="secondary"
                        label={t('common.deleteConfirm.cancel')}
                        onClick={onClose}
                        disabled={busy}
                        data-testid={`${testId}-cancel`}
                    />
                    <PillButton
                        variant="danger"
                        label={busy ? busyLabel : confirmLabel}
                        onClick={confirm}
                        disabled={busy}
                        data-testid={`${testId}-confirm`}
                    />
                </div>
            </div>
        </Modal>
    )
}
