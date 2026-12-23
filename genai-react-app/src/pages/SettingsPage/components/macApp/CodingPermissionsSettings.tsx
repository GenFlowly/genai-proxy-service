import React, { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import {
    InputSelectWithHint,
    Modal,
    PillButton,
    SettingsCard,
    SettingsRow,
    StatusPill,
    ToggleRow,
    formatServerDateOnly,
} from '@genflowly/component-library'
import { useAuth } from '../../../../context/AuthContext'
import { useToast } from '../../../../context/ToastContext'
import {
    CODING_LEVELS,
    CodingLevel,
    CodingPreference,
    CodingScope,
    McpServerRef,
    clearCodingPreference,
    listCodingPreferences,
    saveCodingPreference,
} from '../../../../services/codingPreferencesService'
import { Connector, listConnectors } from '../../../../services/connectorsService'
import { agentDataBridge, MacFolder, MacRecallSetting } from '../../../../utils/macBridge'
import { SettingsFrame } from '../SettingsFrame'
import { useSettingsShell } from '../../SettingsShellContext'
import styles from './MacAppPages.module.scss'

/** Where MCP servers are added. */
const CONNECTORS_PATH = '/settings/connectors/connectors'

const GROUPS: { scope: CodingScope; titleKey: string }[] = [
    { scope: 'project', titleKey: 'settingsPage.codingPermissions.projects' },
    { scope: 'chat', titleKey: 'settingsPage.codingPermissions.chats' },
    { scope: 'agent', titleKey: 'settingsPage.codingPermissions.agents' },
]

/** An MCP server a preference may allow, with the name it is listed under. */
interface ServerOption extends McpServerRef {
    name: string
}

/** The servers a coding agent can be allowed: MCP connectors, and servers that run on the Mac. */
const serverOptions = (connectors: Connector[]): ServerOption[] => connectors.flatMap((connector): ServerOption[] => {
    if (connector.kind === 'mcp') return [{ kind: 'connector', id: connector.id, name: connector.label }]
    if (connector.kind === 'local') return [{ kind: 'local', id: connector.id, name: connector.label }]
    return []
})

const sameServer = (a: McpServerRef, b: McpServerRef): boolean => a.kind === b.kind && a.id === b.id

const keyOf = (preference: CodingPreference): string => `${preference.scope}#${preference.id}`

/**
 * Mac app › Coding permissions: what a coding agent may do in each project,
 * chat or agent, as saved in our app, and the MCP servers it may use there.
 * A level change keeps the servers; a cleared one makes the Mac app ask again
 * before the next run there.
 */
export function CodingPermissionsSettings(): React.ReactElement {
    const { t } = useTranslation()
    const { customerId, getAccessTokenSilently, isAuthenticated } = useAuth()
    const { showToast } = useToast()
    const { narrow } = useSettingsShell()

    const [preferences, setPreferences] = useState<CodingPreference[]>([])
    const [servers, setServers] = useState<ServerOption[]>([])
    const [loading, setLoading] = useState(true)
    const [failed, setFailed] = useState(false)
    // The preference being saved or cleared
    const [busyKey, setBusyKey] = useState<string | null>(null)
    // The preference whose servers are being chosen, and the ones ticked so far
    const [choosing, setChoosing] = useState<CodingPreference | null>(null)
    const [chosen, setChosen] = useState<McpServerRef[]>([])
    // Review each run for learnings (UA-404): a Mac-side switch; null in a Mac app without it
    const [review, setReview] = useState<boolean | null>(null)
    const [reviewBusy, setReviewBusy] = useState(false)
    // Let runs search past work (UA-477): the default and each folder's own switch; null in a Mac app without it
    const [recall, setRecall] = useState<MacRecallSetting | null>(null)
    const [recallFolders, setRecallFolders] = useState<{ folder: MacFolder; setting: MacRecallSetting }[]>([])
    const [recallBusy, setRecallBusy] = useState(false)

    useEffect(() => {
        const bridge = agentDataBridge()
        if (!bridge?.reviewRuns) return
        let stale = false
        bridge.reviewRuns().then(on => {
            if (!stale) setReview(on)
        }).catch(error => console.error(error))
        return () => {
            stale = true
        }
    }, [])

    useEffect(() => {
        const bridge = agentDataBridge()
        const read = bridge?.recallSetting
        if (!bridge || !read) return
        let stale = false
        const load = async () => {
            const [setting, folders] = await Promise.all([read(null), bridge.folders()])
            const perFolder = await Promise.all(folders.map(async folder => ({ folder, setting: await read(folder.folder) })))
            if (stale) return
            setRecall(setting)
            setRecallFolders(perFolder)
        }
        load().catch(error => console.error(error))
        return () => {
            stale = true
        }
    }, [])

    const changeRecall = async (folder: string | null, on: boolean) => {
        const bridge = agentDataBridge()
        if (!bridge?.setRecallSetting) return
        setRecallBusy(true)
        try {
            const setting = await bridge.setRecallSetting(folder, on)
            if (folder === null) {
                setRecall(setting)
                // Folders without a switch of their own follow the default
                setRecallFolders(previous => previous.map(entry => ({
                    ...entry,
                    setting: { ...entry.setting, default: setting.on, on: entry.setting.override ?? setting.on },
                })))
            } else {
                setRecallFolders(previous => previous.map(entry => (entry.folder.folder === folder ? { ...entry, setting } : entry)))
            }
            showToast(t(on ? 'settingsPage.codingPermissions.recallOnToast' : 'settingsPage.codingPermissions.recallOffToast'))
        } catch (error: any) {
            console.error(error)
            showToast(error?.message || t('settingsPage.codingPermissions.saveErrorToast'))
        } finally {
            setRecallBusy(false)
        }
    }

    const changeReview = async (on: boolean) => {
        const bridge = agentDataBridge()
        if (!bridge?.setReviewRuns) return
        setReviewBusy(true)
        try {
            setReview(await bridge.setReviewRuns(on))
            showToast(t(on ? 'settingsPage.codingPermissions.reviewOnToast' : 'settingsPage.codingPermissions.reviewOffToast'))
        } catch (error: any) {
            console.error(error)
            showToast(error?.message || t('settingsPage.codingPermissions.saveErrorToast'))
        } finally {
            setReviewBusy(false)
        }
    }

    const load = useCallback(async () => {
        if (!isAuthenticated || !customerId) return
        try {
            setLoading(true)
            setFailed(false)
            const token = await getAccessTokenSilently()
            const [saved, connected] = await Promise.all([listCodingPreferences(token), listConnectors(token)])
            setPreferences(saved.preferences)
            setServers(serverOptions(connected.connectors))
        } catch (error) {
            console.error(error)
            setFailed(true)
        } finally {
            setLoading(false)
        }
    }, [isAuthenticated, customerId, getAccessTokenSilently])

    useEffect(() => {
        void load()
    }, [load])

    const replace = (saved: CodingPreference) => setPreferences(previous => previous.map(preference =>
        keyOf(preference) === keyOf(saved) ? { ...saved, name: saved.name ?? preference.name } : preference))

    const save = async (preference: CodingPreference, level: CodingLevel, mcpServers?: McpServerRef[]): Promise<boolean> => {
        setBusyKey(keyOf(preference))
        try {
            const token = await getAccessTokenSilently()
            replace(await saveCodingPreference(token, preference.scope, preference.id, { level, mcpServers }))
            showToast(t('settingsPage.codingPermissions.savedToast'))
            return true
        } catch (error: any) {
            console.error(error)
            showToast(error?.message || t('settingsPage.codingPermissions.saveErrorToast'))
            return false
        } finally {
            setBusyKey(null)
        }
    }

    const changeLevel = (preference: CodingPreference, level: CodingLevel) => {
        if (level !== preference.level) void save(preference, level)
    }

    const openServers = (preference: CodingPreference) => {
        setChoosing(preference)
        setChosen(preference.mcpServers.filter(ref => servers.some(server => sameServer(server, ref))))
    }

    const toggleServer = (server: ServerOption, on: boolean) => setChosen(previous => {
        const others = previous.filter(ref => !sameServer(ref, server))
        return on ? [...others, { kind: server.kind, id: server.id }] : others
    })

    const saveServers = async () => {
        if (!choosing) return
        // In the order they are listed; a server removed since isn't sent back
        const allowed = servers
            .filter(server => chosen.some(ref => sameServer(ref, server)))
            .map(({ kind, id }) => ({ kind, id }))
        if (await save(choosing, choosing.level, allowed)) setChoosing(null)
    }

    const clear = async (preference: CodingPreference) => {
        setBusyKey(keyOf(preference))
        try {
            await clearCodingPreference(await getAccessTokenSilently(), preference.scope, preference.id)
            setPreferences(previous => previous.filter(other => keyOf(other) !== keyOf(preference)))
            showToast(t('settingsPage.codingPermissions.clearedToast'))
        } catch (error: any) {
            console.error(error)
            showToast(error?.message || t('settingsPage.codingPermissions.clearErrorToast'))
        } finally {
            setBusyKey(null)
        }
    }

    const labelOf = (preference: CodingPreference): string => preference.name?.trim()
        || t(`settingsPage.codingPermissions.untitled_${preference.scope}`, { id: preference.id.slice(0, 8) })

    const serversText = (preference: CodingPreference): string => {
        const names = preference.mcpServers
            .map(ref => servers.find(server => sameServer(server, ref))?.name)
            .filter((name): name is string => !!name)
        return names.length > 0
            ? t('settingsPage.codingPermissions.servers', { names: names.join(', ') })
            : t('settingsPage.codingPermissions.noServers')
    }

    const groups = GROUPS.map(group => ({
        ...group,
        preferences: preferences
            .filter(preference => preference.scope === group.scope)
            .sort((a, b) => Date.parse(b.setAt) - Date.parse(a.setAt)),
    })).filter(group => group.preferences.length > 0)

    const levelOptions = CODING_LEVELS.map(level => ({
        value: level,
        label: t(`settingsPage.codingPermissions.level_${level}`),
    }))
    const ready = !loading && !failed
    const count = t('settingsPage.codingPermissions.savedCount', { count: preferences.length })
    const knowledge = [
        { title: t('settingsPage.codingPermissions.whatTitle'), text: t('settingsPage.codingPermissions.whatText') },
        { title: t('settingsPage.codingPermissions.orderTitle'), text: t('settingsPage.codingPermissions.orderText') },
        { title: t('settingsPage.codingPermissions.serversTitle'), text: t('settingsPage.codingPermissions.serversText') },
    ]
    const layout = narrow ? 'stacked' : 'inline'
    const size = narrow ? 'lg' : 'md'
    const savingServers = choosing != null && busyKey === keyOf(choosing)

    return (
        <SettingsFrame
            page="coding"
            knowledge={knowledge}
            statusText={ready ? count : undefined}
            status={ready ? <StatusPill>{count}</StatusPill> : undefined}
        >
            {loading ? (
                <p className={styles.empty}>{t('settingsPage.codingPermissions.loading')}</p>
            ) : failed ? (
                <SettingsCard aria-label={t('settingsPage.nav.codingPermissions')} data-testid="coding-permissions-error">
                    <p className={styles.empty}>{t('settingsPage.codingPermissions.loadError')}</p>
                    <div>
                        <PillButton
                            label={t('settingsPage.codingPermissions.retry')}
                            variant="secondary"
                            size={size}
                            onClick={() => void load()}
                            data-testid="coding-permissions-retry"
                        />
                    </div>
                </SettingsCard>
            ) : groups.length === 0 ? (
                <SettingsCard aria-label={t('settingsPage.nav.codingPermissions')} data-testid="coding-permissions-empty">
                    <p className={styles.empty}>{t('settingsPage.codingPermissions.empty')}</p>
                </SettingsCard>
            ) : groups.map(group => (
                <SettingsCard key={group.scope} title={t(group.titleKey)} data-testid={`coding-group-${group.scope}`}>
                    {group.preferences.map(preference => {
                        const testId = `${preference.scope}-${preference.id}`
                        const busy = busyKey === keyOf(preference)
                        const setOn = formatServerDateOnly(preference.setAt)
                        return (
                            <SettingsRow
                                key={keyOf(preference)}
                                label={labelOf(preference)}
                                description={setOn ? t('settingsPage.codingPermissions.setOn', { date: setOn }) : undefined}
                                action={
                                    <PillButton
                                        label={t('settingsPage.codingPermissions.clear')}
                                        variant="secondary"
                                        size="sm"
                                        disabled={busy}
                                        onClick={() => void clear(preference)}
                                        data-testid={`coding-clear-${testId}`}
                                    />
                                }
                                data-testid={`coding-preference-${testId}`}
                            >
                                <div className={styles.controls}>
                                    <InputSelectWithHint
                                        hint={t('settingsPage.codingPermissions.levelHint')}
                                        value={preference.level}
                                        onChange={(value: string) => changeLevel(preference, value as CodingLevel)}
                                        options={levelOptions}
                                        layout={layout}
                                        data-testid={`coding-level-${testId}`}
                                    />
                                    <div className={styles.servers}>
                                        <span className={styles.meta} data-testid={`coding-servers-${testId}`}>
                                            {serversText(preference)}
                                        </span>
                                        <PillButton
                                            label={t('settingsPage.codingPermissions.changeServers')}
                                            variant="secondary"
                                            size="sm"
                                            disabled={busy}
                                            onClick={() => openServers(preference)}
                                            data-testid={`coding-change-servers-${testId}`}
                                        />
                                    </div>
                                </div>
                            </SettingsRow>
                        )
                    })}
                </SettingsCard>
            ))}

            <Modal
                isOpen={choosing != null}
                onClose={() => !savingServers && setChoosing(null)}
                title={choosing ? t('settingsPage.codingPermissions.serversDialogTitle', { name: labelOf(choosing) }) : ''}
                maxWidth="28rem"
            >
                {servers.length === 0 ? (
                    <p className={styles.dialogText}>
                        {t('settingsPage.codingPermissions.noServersYet')}{' '}
                        <Link to={CONNECTORS_PATH} className={styles.link}>
                            {t('settingsPage.codingPermissions.openConnectors')}
                        </Link>
                    </p>
                ) : (
                    <div className={styles.serverList} data-testid="coding-servers-dialog">
                        {servers.map(server => (
                            <ToggleRow
                                key={`${server.kind}#${server.id}`}
                                label={server.name}
                                description={t(`settingsPage.codingPermissions.serverKind_${server.kind}`)}
                                checked={chosen.some(ref => sameServer(ref, server))}
                                onChange={on => toggleServer(server, on)}
                                disabled={savingServers}
                                data-testid={`coding-server-${server.kind}-${server.id}`}
                            />
                        ))}
                    </div>
                )}
                <div className={styles.dialogActions}>
                    <PillButton
                        label={t('settingsPage.codingPermissions.cancel')}
                        variant="secondary"
                        disabled={savingServers}
                        onClick={() => setChoosing(null)}
                    />
                    <PillButton
                        label={savingServers ? t('settingsPage.codingPermissions.saving') : t('settingsPage.codingPermissions.save')}
                        disabled={savingServers || servers.length === 0}
                        onClick={() => void saveServers()}
                        data-testid="coding-servers-save"
                    />
                </div>
            </Modal>
            {review !== null && (
                <SettingsCard title={t('settingsPage.codingPermissions.reviewCard')} data-testid="coding-review">
                    <ToggleRow
                        label={t('settingsPage.codingPermissions.reviewToggle')}
                        description={t('settingsPage.codingPermissions.reviewToggleHint')}
                        checked={review}
                        disabled={reviewBusy}
                        onChange={checked => void changeReview(checked)}
                        data-testid="coding-review-toggle"
                    />
                    <p className={styles.empty} data-testid="coding-review-usage">{t('settingsPage.codingPermissions.reviewUsage')}</p>
                </SettingsCard>
            )}
            {recall !== null && (
                <SettingsCard title={t('settingsPage.codingPermissions.recallCard')} data-testid="coding-recall">
                    <ToggleRow
                        label={t('settingsPage.codingPermissions.recallToggle')}
                        description={t('settingsPage.codingPermissions.recallToggleHint')}
                        checked={recall.on}
                        disabled={recallBusy}
                        onChange={checked => void changeRecall(null, checked)}
                        data-testid="coding-recall-toggle"
                    />
                    {recallFolders.map(({ folder, setting }) => (
                        <ToggleRow
                            key={folder.folder}
                            label={folder.name}
                            description={folder.folder}
                            checked={setting.on}
                            disabled={recallBusy}
                            onChange={checked => void changeRecall(folder.folder, checked)}
                            data-testid={`coding-recall-folder-${folder.name}`}
                        />
                    ))}
                    <p className={styles.empty} data-testid="coding-recall-note">{t('settingsPage.codingPermissions.recallNote')}</p>
                </SettingsCard>
            )}
        </SettingsFrame>
    )
}
