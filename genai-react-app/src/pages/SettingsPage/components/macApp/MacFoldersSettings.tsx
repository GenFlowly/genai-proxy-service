import React, { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { PillButton, SettingsCard, SettingsRow, StatusPill } from '@genflowly/component-library'
import { useToast } from '../../../../context/ToastContext'
import { MacBridge, MacFolder, macBridge } from '../../../../utils/macBridge'
import { SettingsFrame } from '../SettingsFrame'
import { useSettingsShell } from '../../SettingsShellContext'
import styles from './MacAppPages.module.scss'

/**
 * Mac app › Folders on this Mac: which folder each workspace is. The list
 * lives in the Mac app, so it is read and changed through its bridge; Change…
 * opens the Mac's own folder picker.
 */
export function MacFoldersSettings(): React.ReactElement {
    const { t } = useTranslation()
    const { showToast } = useToast()
    const { narrow } = useSettingsShell()
    const bridge = macBridge()

    const [folders, setFolders] = useState<MacFolder[]>([])
    const [loading, setLoading] = useState(true)
    const [failed, setFailed] = useState(false)
    // The workspace whose folder is being changed or forgotten
    const [busyName, setBusyName] = useState<string | null>(null)

    const load = useCallback(async () => {
        if (!bridge) return
        try {
            setFailed(false)
            setFolders(await bridge.folders())
        } catch (error) {
            console.error(error)
            setFailed(true)
        } finally {
            setLoading(false)
        }
    }, [bridge])

    useEffect(() => {
        void load()
    }, [load])

    /** One bridge call for a workspace, then the list read again. */
    const run = async (name: string, call: (mac: MacBridge) => Promise<void>) => {
        if (!bridge) return
        setBusyName(name)
        try {
            await call(bridge)
        } catch (error) {
            console.error(error)
            showToast(t('settingsPage.macFolders.errorToast'))
        } finally {
            setBusyName(null)
        }
        await load()
    }

    const change = (name: string) => run(name, async mac => {
        if (await mac.changeFolder(name)) showToast(t('settingsPage.macFolders.changedToast'))
    })

    const forget = (name: string) => run(name, async mac => {
        await mac.forgetFolder(name)
        showToast(t('settingsPage.macFolders.forgottenToast', { name }))
    })

    const ready = !loading && !failed
    const count = t('settingsPage.macFolders.count', { count: folders.length })
    const knowledge = [
        { title: t('settingsPage.macFolders.whatTitle'), text: t('settingsPage.macFolders.whatText') },
        { title: t('settingsPage.macFolders.askTitle'), text: t('settingsPage.macFolders.askText') },
    ]
    const size = narrow ? 'lg' : 'md'

    return (
        <SettingsFrame
            page="folders"
            knowledge={knowledge}
            statusText={ready ? count : undefined}
            status={ready ? <StatusPill>{count}</StatusPill> : undefined}
        >
            {loading ? (
                <p className={styles.empty}>{t('settingsPage.macFolders.loading')}</p>
            ) : failed ? (
                <SettingsCard aria-label={t('settingsPage.nav.macFolders')} data-testid="mac-folders-error">
                    <p className={styles.empty}>{t('settingsPage.macFolders.loadError')}</p>
                    <div>
                        <PillButton
                            label={t('settingsPage.macFolders.retry')}
                            variant="secondary"
                            size={size}
                            onClick={() => void load()}
                            data-testid="mac-folders-retry"
                        />
                    </div>
                </SettingsCard>
            ) : (
                <SettingsCard title={t('settingsPage.macFolders.card')} data-testid="mac-folders">
                    {folders.length === 0 ? (
                        <p className={styles.empty}>{t('settingsPage.macFolders.empty')}</p>
                    ) : folders.map(folder => (
                        <SettingsRow
                            key={folder.name}
                            label={folder.name}
                            description={<span className={styles.folder}>{folder.folder}</span>}
                            action={
                                <div className={styles.actions}>
                                    <PillButton
                                        label={t('settingsPage.macFolders.change')}
                                        variant="secondary"
                                        size="sm"
                                        disabled={busyName === folder.name}
                                        onClick={() => void change(folder.name)}
                                        data-testid={`mac-folder-change-${folder.name}`}
                                    />
                                    <PillButton
                                        label={t('settingsPage.macFolders.forget')}
                                        variant="secondary"
                                        size="sm"
                                        disabled={busyName === folder.name}
                                        onClick={() => void forget(folder.name)}
                                        data-testid={`mac-folder-forget-${folder.name}`}
                                    />
                                </div>
                            }
                            data-testid={`mac-folder-${folder.name}`}
                        >
                            {!folder.exists && (
                                <span className={styles.pills}>
                                    <StatusPill kind="warn" data-testid={`mac-folder-missing-${folder.name}`}>
                                        {t('settingsPage.macFolders.missing')}
                                    </StatusPill>
                                </span>
                            )}
                        </SettingsRow>
                    ))}
                </SettingsCard>
            )}
        </SettingsFrame>
    )
}
