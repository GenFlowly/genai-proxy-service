import React, { useEffect, useState } from 'react'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import {
    Grid,
    GridCol,
    InputSelectWithHint,
    ToggleRow,
    MenuSearchField,
    PillButton,
    SettingsCard,
    SettingsRow,
    StatusPill,
    formatServerDateOnly,
} from '@genflowly/component-library'
import { useToast } from '../../../../context/ToastContext'
import {
    MacAgentDataSummary,
    MacConversation,
    MacConversationQuery,
    MacSearchMode,
    MacWorkspaceSummary,
    agentDataBridge,
} from '../../../../utils/macBridge'
import { SettingsFrame } from '../SettingsFrame'
import { useSettingsShell } from '../../SettingsShellContext'
import { MacUpdateNotice, vendorLabel } from './agentDataShared'
import { ImportedConversationDetail } from './ImportedConversationDetail'
import styles from './MacAppPages.module.scss'

/** Where conversations are imported. */
const AGENT_DATA_PATH = '/settings/mac-app/agent-data'
const ALL_FOLDERS = 'all'
const PAGE_SIZE = 50
const SEARCH_DEBOUNCE_MS = 300
/** How often the page asks the Mac app whether a live import (a Terminal session saved) finished. */
const VERSION_POLL_MS = 3000

const lastSegment = (path: string): string => path.split('/').filter(Boolean).pop() ?? path

const queryFor = (folderId: string, search: string, offset: number, runsOnly: boolean): MacConversationQuery => ({
    folderId: folderId === ALL_FOLDERS ? undefined : folderId,
    vendor: runsOnly ? 'unbiase' : undefined,
    query: search || undefined,
    offset,
    limit: PAGE_SIZE,
})

/** A row of the folder picker: all folders, one folder, or the conversations whose folder is unknown. */
interface FolderChoice {
    id: string
    label: string
    path: string | null
    names: string[]
    count: number
}

const folderChoices = (t: TFunction, summary: MacAgentDataSummary | null): FolderChoice[] => {
    const workspaces = summary?.workspaces ?? []
    const known = workspaces.filter((workspace): workspace is MacWorkspaceSummary & { path: string } => workspace.path != null)
    // The global record holds notes and skills, never a conversation; a folder with none to show is left out too.
    const unknown = workspaces.filter(workspace => workspace.path == null && workspace.id !== 'global' && workspace.counts.conversations > 0)
    const choice = (workspace: MacWorkspaceSummary, label: string): FolderChoice => ({
        id: workspace.id,
        label,
        path: workspace.path,
        names: workspace.names,
        count: workspace.counts.conversations,
    })
    return [
        { id: ALL_FOLDERS, label: t('settingsPage.importedConversations.allFolders'), path: null, names: [], count: summary?.totals.conversations ?? 0 },
        ...known.map(workspace => choice(workspace, lastSegment(workspace.path))),
        ...unknown.map(workspace => choice(workspace, t('settingsPage.importedConversations.otherFolders'))),
    ]
}

/**
 * Mac app › Imported conversations: the conversations the import brought,
 * by the folder they were in, with a search; one opens in place to be read.
 */
export function ImportedConversationsSettings(): React.ReactElement {
    const { t } = useTranslation()
    const { showToast } = useToast()
    const { narrow } = useSettingsShell()
    const bridge = agentDataBridge()

    const [summary, setSummary] = useState<MacAgentDataSummary | null>(null)
    const [folderId, setFolderId] = useState(ALL_FOLDERS)
    const [query, setQuery] = useState('')
    // Only the runs made by Unbiase Code (UA-404): the app's own audit trail
    const [runsOnly, setRunsOnly] = useState(false)
    // The query as last sent to the Mac app, a moment after typing stops
    const [search, setSearch] = useState('')
    const [page, setPage] = useState<{ items: MacConversation[]; total: number; mode?: MacSearchMode }>({ items: [], total: 0 })
    const [loading, setLoading] = useState(true)
    const [listBusy, setListBusy] = useState(false)
    const [failed, setFailed] = useState(false)
    const [attempt, setAttempt] = useState(0)
    const [openId, setOpenId] = useState<string | null>(null)

    useEffect(() => {
        const timer = setTimeout(() => setSearch(query.trim()), SEARCH_DEBOUNCE_MS)
        return () => clearTimeout(timer)
    }, [query])

    useEffect(() => {
        if (!bridge) return
        let stale = false
        const run = async () => {
            setListBusy(true)
            try {
                setFailed(false)
                const [folder, first] = await Promise.all([
                    bridge.agentDataSummary(),
                    bridge.importedConversations(queryFor(folderId, search, 0, runsOnly)),
                ])
                if (stale) return
                setSummary(folder)
                setPage(first)
            } catch (error) {
                if (stale) return
                console.error(error)
                setFailed(true)
            } finally {
                if (!stale) {
                    setLoading(false)
                    setListBusy(false)
                }
            }
        }
        void run()
        return () => {
            stale = true
        }
    }, [bridge, folderId, search, runsOnly, attempt])

    // When the agent data folder changes under the page, the folders and the list are read again; an open conversation stays
    useEffect(() => {
        const readVersion = bridge?.agentDataVersion
        if (!bridge || typeof readVersion !== 'function') return
        let last: number | null = null
        let stopped = false
        const check = async () => {
            try {
                const version = await readVersion.call(bridge)
                if (stopped) return
                if (last != null && version !== last) setAttempt(previous => previous + 1)
                last = version
            } catch (error) {
                console.error(error)
            }
        }
        void check()
        const timer = setInterval(() => void check(), VERSION_POLL_MS)
        return () => {
            stopped = true
            clearInterval(timer)
        }
    }, [bridge])

    const showMore = async () => {
        if (!bridge) return
        setListBusy(true)
        try {
            const next = await bridge.importedConversations(queryFor(folderId, search, page.items.length, runsOnly))
            setPage(previous => ({ items: [...previous.items, ...next.items], total: next.total }))
        } catch (error) {
            console.error(error)
            showToast(t('settingsPage.importedConversations.errorToast'))
        } finally {
            setListBusy(false)
        }
    }

    if (!bridge) return <MacUpdateNotice page="conversations" />

    const key = 'settingsPage.importedConversations'
    const ready = !loading && !failed
    const total = summary?.totals.conversations ?? 0
    const count = t(`${key}.statusCount`, { count: total })
    const knowledge = [
        { title: t(`${key}.whatTitle`), text: t(`${key}.whatText`) },
        { title: t(`${key}.readTitle`), text: t(`${key}.readText`) },
    ]
    const size = narrow ? 'lg' : 'md'
    const folders = folderChoices(t, summary)
    const hasMore = page.items.length < page.total

    const folderPicker = narrow ? (
        <SettingsCard aria-label={t(`${key}.foldersCard`)} data-testid="imported-folders">
            <InputSelectWithHint
                hint={t(`${key}.folderHint`)}
                value={folderId}
                onChange={setFolderId}
                options={folders.map(folder => ({
                    value: folder.id,
                    label: t(`${key}.folderOption`, { label: folder.label, count: folder.count }),
                }))}
                layout="stacked"
                data-testid="imported-folder-select"
            />
        </SettingsCard>
    ) : (
        <SettingsCard title={t(`${key}.foldersCard`)} data-testid="imported-folders">
            <div className={styles.folderList}>
                {folders.map(folder => (
                    <button
                        key={folder.id}
                        type="button"
                        className={styles.folderRow}
                        aria-pressed={folder.id === folderId}
                        onClick={() => setFolderId(folder.id)}
                        data-testid={`imported-folder-${folder.id}`}
                    >
                        <span className={styles.folderLabel}>{folder.label}</span>
                        {folder.path && <span className={styles.folder}>{folder.path}</span>}
                        <span className={styles.pills}>
                            {folder.names.map(name => <StatusPill key={name}>{name}</StatusPill>)}
                            <span className={styles.meta}>{t(`${key}.conversations`, { count: folder.count })}</span>
                        </span>
                    </button>
                ))}
            </div>
        </SettingsCard>
    )

    const list = (
        <SettingsCard
            title={t(`${key}.conversationsCard`)}
            pills={(
                <>
                    <StatusPill>{t(`${key}.conversations`, { count: page.total })}</StatusPill>
                    {search && page.mode && (
                        <StatusPill kind={page.mode === 'semantic' ? 'ok' : 'neutral'} data-testid="imported-search-mode">
                            {t(`${key}.mode.${page.mode}`)}
                        </StatusPill>
                    )}
                </>
            )}
            data-testid="imported-list"
        >
            {(total > 0 || search) && (
                <div className={styles.searchField}>
                    <MenuSearchField
                        value={query}
                        onChange={setQuery}
                        placeholder={t(`${key}.search`)}
                        clearLabel={t(`${key}.clearSearch`)}
                        variant="sidebar"
                        data-testid="imported-search"
                    />
                </div>
            )}
            {(total > 0 || search || runsOnly) && (
                <ToggleRow
                    label={t(`${key}.runsOnly`)}
                    description={t(`${key}.runsOnlyHint`)}
                    checked={runsOnly}
                    onChange={setRunsOnly}
                    data-testid="imported-runs-only"
                />
            )}
            {page.items.length === 0 ? (
                search ? (
                    <p className={styles.empty} data-testid="imported-no-match">{t(`${key}.noMatch`)}</p>
                ) : (
                    <p className={styles.empty} data-testid="imported-empty">
                        {t(`${key}.empty`)}{' '}
                        <Link to={AGENT_DATA_PATH} className={styles.link}>{t(`${key}.emptyLink`)}</Link>
                    </p>
                )
            ) : page.items.map(conversation => {
                const when = formatServerDateOnly(conversation.endedAt ?? conversation.startedAt)
                const description = [
                    when,
                    t(`${key}.turns`, { count: conversation.turns }),
                    conversation.model ?? '',
                ].filter(Boolean).join(' · ')
                return (
                    <SettingsRow
                        key={conversation.id}
                        label={conversation.title || t(`${key}.untitled`)}
                        description={description}
                        action={
                            <PillButton
                                label={t(`${key}.open`)}
                                variant="secondary"
                                size="sm"
                                onClick={() => setOpenId(conversation.id)}
                                data-testid={`imported-open-${conversation.id}`}
                            />
                        }
                        data-testid={`imported-conversation-${conversation.id}`}
                    >
                        <div className={styles.pills}>
                            <StatusPill>{vendorLabel(t, conversation.vendor)}</StatusPill>
                        </div>
                    </SettingsRow>
                )
            })}
            {hasMore && (
                <div className={styles.listFooter}>
                    <PillButton
                        label={t(`${key}.showMore`)}
                        variant="secondary"
                        size="sm"
                        disabled={listBusy}
                        onClick={() => void showMore()}
                        data-testid="imported-show-more"
                    />
                </div>
            )}
        </SettingsCard>
    )

    return (
        <SettingsFrame
            page="conversations"
            knowledge={knowledge}
            statusText={ready ? count : undefined}
            status={ready ? <StatusPill>{count}</StatusPill> : undefined}
        >
            {loading ? (
                <p className={styles.empty}>{t(`${key}.loading`)}</p>
            ) : failed ? (
                <SettingsCard aria-label={t('settingsPage.nav.macConversations')} data-testid="imported-error">
                    <p className={styles.empty}>{t(`${key}.loadError`)}</p>
                    <div>
                        <PillButton
                            label={t(`${key}.retry`)}
                            variant="secondary"
                            size={size}
                            onClick={() => setAttempt(previous => previous + 1)}
                            data-testid="imported-retry"
                        />
                    </div>
                </SettingsCard>
            ) : openId ? (
                <ImportedConversationDetail bridge={bridge} id={openId} onBack={() => setOpenId(null)} />
            ) : narrow ? (
                <>
                    {folderPicker}
                    {list}
                </>
            ) : (
                <Grid>
                    <GridCol span={12} lg={4}>{folderPicker}</GridCol>
                    <GridCol span={12} lg={8}>{list}</GridCol>
                </Grid>
            )}
        </SettingsFrame>
    )
}
