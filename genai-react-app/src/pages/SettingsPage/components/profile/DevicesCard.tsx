import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { DataTable, DataTableColumn, Modal, PillButton, SettingsCard, StatusPill, formatServerTimestamp } from '@genflowly/component-library'
import { useToast } from '../../../../context/ToastContext'
import { useDevices, useRevokeDevice } from '../../../../hooks/queries/useDevices'
import { CustomerDevice } from '../../../../models/devices.models'
import { localTime } from '../../../../utils/serverMessage'
import styles from './ProfilePages.module.scss'

const NO_VALUE = '—'

/** A UTC instant as a date in the person's locale, or a dash. */
const formatDate = (iso: string): string => formatServerTimestamp(iso, { year: 'numeric', month: 'short', day: 'numeric' }) || NO_VALUE

/**
 * Settings › Account › Devices (UA-636): every Mac signed in to the account, with the one this
 * page runs in marked, and Revoke on each that still has access. Revoking stops new keys reaching
 * the Mac; it deletes the account's keys the next time it connects.
 */
export function DevicesCard(): React.ReactElement {
    const { t } = useTranslation()
    const { showToast } = useToast()
    const { data: devices, isLoading, isError, refetch } = useDevices()
    const revoke = useRevokeDevice()
    const [revoking, setRevoking] = useState<CustomerDevice | null>(null)

    const confirmRevoke = async () => {
        if (!revoking) return
        try {
            await revoke.mutateAsync(revoking.id)
            showToast(t('settingsPage.devices.revokedToast', { name: revoking.name }))
            setRevoking(null)
        } catch (error) {
            console.error(error)
            showToast((error as Error).message || t('settingsPage.devices.loadError'))
        }
    }

    const columns: DataTableColumn<CustomerDevice>[] = [
        {
            key: 'name',
            header: t('settingsPage.devices.name'),
            render: device => (
                <span className={styles.deviceName}>
                    <span>{device.name}</span>
                    {device.current && <StatusPill kind="neutral" data-testid={`device-current-${device.id}`}>{t('settingsPage.devices.thisMac')}</StatusPill>}
                </span>
            ),
        },
        { key: 'appVersion', header: t('settingsPage.devices.appVersion'), render: device => device.appVersion || NO_VALUE },
        { key: 'registered', header: t('settingsPage.devices.registered'), render: device => formatDate(device.registeredAt) },
        { key: 'lastSeen', header: t('settingsPage.devices.lastSeen'), render: device => (device.lastSeenAt ? localTime(device.lastSeenAt) : NO_VALUE) },
        {
            key: 'access',
            header: <span className={styles.srOnly}>{t('settingsPage.devices.revoke')}</span>,
            render: device => device.revokedAt ? (
                <StatusPill kind="unset" data-testid={`device-revoked-${device.id}`}>{t('settingsPage.devices.revoked')}</StatusPill>
            ) : (
                <PillButton
                    label={t('settingsPage.devices.revoke')}
                    variant="danger"
                    size="sm"
                    disabled={revoke.isPending}
                    onClick={() => setRevoking(device)}
                    data-testid={`device-revoke-${device.id}`}
                />
            ),
        },
    ]

    return (
        <SettingsCard title={t('settingsPage.devices.card')} flush={!isLoading && !isError} data-testid="devices-card">
            {isLoading ? (
                <p className={styles.note}>{t('settingsPage.devices.loading')}</p>
            ) : isError || !devices ? (
                <div className={styles.deviceError} data-testid="devices-error">
                    <p className={styles.note}>{t('settingsPage.devices.loadError')}</p>
                    <PillButton label={t('settingsPage.devices.retry')} variant="secondary" size="sm" onClick={() => void refetch()} data-testid="devices-retry" />
                </div>
            ) : (
                <DataTable
                    columns={columns}
                    rows={devices}
                    rowKey={device => device.id}
                    caption={t('settingsPage.devices.card')}
                    emptyText={t('settingsPage.devices.empty')}
                    data-testid="devices-table"
                />
            )}
            <Modal
                isOpen={revoking != null}
                onClose={() => !revoke.isPending && setRevoking(null)}
                title={revoking ? t('settingsPage.devices.confirmTitle', { name: revoking.name }) : ''}
                maxWidth="28rem"
            >
                {revoking && (
                    <div data-testid="device-revoke-dialog">
                        <p className={styles.dialogText}>{t('settingsPage.devices.confirmText')}</p>
                        <div className={styles.dialogActions}>
                            <PillButton label={t('settingsPage.devices.cancel')} variant="secondary" disabled={revoke.isPending} onClick={() => setRevoking(null)} />
                            <PillButton
                                label={t(revoke.isPending ? 'settingsPage.devices.revoking' : 'settingsPage.devices.revoke')}
                                variant="danger"
                                disabled={revoke.isPending}
                                onClick={() => void confirmRevoke()}
                                data-testid="device-revoke-confirm"
                            />
                        </div>
                    </div>
                )}
            </Modal>
        </SettingsCard>
    )
}
