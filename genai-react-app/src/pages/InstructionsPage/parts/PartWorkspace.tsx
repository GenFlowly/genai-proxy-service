import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useTranslation } from 'react-i18next'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
    BlockEditor,
    ConversationSubBar,
    CollapseStrip,
    PillButton,
    ScrollArea,
    SidebarRail,
    SidebarStack,
    SidebarWidget,
    VersionCommitBar,
    VersionCommitPanel,
    useVersionCommit,
} from '@genflowly/component-library'
import type { Block, BlockEditorHandle, SidebarListGroup, VersionCommitAction } from '@genflowly/component-library'
import { DetailRow, DetailRows } from '../../../components/DetailPage/DetailParts'
import ShareModal, { VisibilityMode } from '../../../components/common/ShareModal/ShareModal'
import VersionHistory from '../../../components/VersionHistory/VersionHistory'
import { ICONS } from '../../../constants/icons'
import { useAuth } from '../../../context/AuthContext'
import { useLayout } from '../../../context/LayoutContext'
import { useToast } from '../../../context/ToastContext'
import { useResponsiveBreakpoints } from '../../../hooks/useResponsiveBreakpoints'
import { useSharedItemModeration } from '../../../hooks/useSharedItemModeration'
import { useVersionedDraft } from '../../../hooks/useVersionedDraft'
import { dropPartFromLists, listedPartIds, showPartInLists, usePart, usePartFollowers, usePartShares } from '../../../hooks/queries/useParts'
import {
    PART_FOLLOWERS_QUERY_KEY,
    PART_QUERY_KEY,
    PART_SHARES_QUERY_KEY,
    VERSION_HISTORY_QUERY_KEY,
} from '../../../hooks/queries/queryKeys'
import { PartFollowersResponse, PartResponse, PartSnapshot } from '../../../models/part.models'
import { PUBLIC, SearchUserResponse } from '../../../models/user.models'
import { ModerationError } from '../../../services/moderationService'
import { createPartDraft, findCreatedPart, getPartSharedUsers } from '../../../services/partService'
import { saveSharing, setInLibrary, SharingError } from '../../../services/sharingService'
import { getVersionHistory } from '../../../services/versioningService'
import { noticeSaid } from '../../../stores/hostRefusalStore'
import { isReplaced } from '../../../utils/changeOrder'
import { ServerMessageError } from '../../../utils/serverMessage'
import { isPartGone, sharingFailureText } from '../../../utils/sharingFailure'
import { formatServerDateOnly } from '../../../utils/timeUtils'
import { KeyValue, VersionsCard } from '../dockCards'
import { committedWhen } from '../instructionLabels'
import { PARTS_PATH, instructionPath, partPath } from '../instructionPaths'
import ConfirmDialog from '../../../components/common/ConfirmDialog/ConfirmDialog'
import DeletePartDialog from './DeletePartDialog'
import { hostRefusalText, useAccountHint } from '../../../components/common/AccountHint/AccountHint'
import pageStyles from '../InstructionsPage.module.scss'
import sheetStyles from '../InstructionSheet.module.scss'
import styles from './PartPages.module.scss'

/** What the part's main panel shows: its sheet, or its history. */
export type PartView = 'sheet' | 'history'

const EMPTY: PartSnapshot = { name: '', text: '' }
const samePart = (a: PartSnapshot, b: PartSnapshot) => a.name === b.name && a.text === b.text
const snapshotOfPart = (part: PartResponse | undefined): PartSnapshot =>
    part && part.version > 0 ? { name: part.name, text: part.text } : EMPTY
// The dock's Versions card lists the newest few; History has the rest.
const DOCK_VERSIONS = 5
const noop = () => {}

const blocksOfText = (text: string): Block[] => (text ? [{ type: 'text', text }] : [])
const textOfBlocks = (blocks: Block[]): string => blocks.map(block => (block.type === 'text' ? block.text : '')).join('\n\n')
const renderNothing = () => null

export interface PartWorkspaceProps {
    view: PartView
    /** Null: a new part, not saved yet. */
    partId: string | null
    narrow: boolean
    /** The draft's name as it's typed, for the phone header. */
    onLiveName: (name: string | undefined) => void
    /** A new part's first save made it: its id. */
    onCreated: (partId: string) => void
}

/** The part's sheet: its name and text, nothing else (a part holds no parts). */
function PartSheet({ snapshot, onChange, meta }: { snapshot: PartSnapshot; onChange?: (next: PartSnapshot) => void; meta: string }) {
    const { t } = useTranslation()
    const editor = useRef<BlockEditorHandle>(null)
    const latest = useRef(snapshot)
    latest.current = snapshot
    const blocks = useMemo(() => blocksOfText(snapshot.text), [snapshot.text])
    const [words, setWords] = useState(0)
    useEffect(() => {
        setWords(editor.current?.wordCount() ?? 0)
    }, [blocks])
    return (
        <article className={sheetStyles.sheet} data-testid="part-sheet">
            <input
                className={sheetStyles.title}
                value={snapshot.name}
                placeholder={t('instructionsPage.part.namePlaceholder')}
                aria-label={t('instructionsPage.part.nameLabel')}
                readOnly={!onChange}
                onChange={event => onChange?.({ ...latest.current, name: event.target.value })}
                data-testid="part-sheet-title"
            />
            <p className={sheetStyles.meta} data-testid="part-sheet-meta">{meta}</p>
            <BlockEditor
                ref={editor}
                value={blocks}
                onChange={next => onChange?.({ ...latest.current, text: textOfBlocks(next) })}
                renderPart={renderNothing}
                placeholder={t('instructionsPage.part.placeholder')}
                readOnly={!onChange}
                labels={{ editor: t('instructionsPage.part.editorLabel') }}
                className={sheetStyles.editor}
                data-testid="part-sheet-editor"
            />
            <div className={sheetStyles.foot}>
                {words > 0 && <span data-testid="part-sheet-words">{t('instructionsPage.sheet.words', { count: words })}</span>}
            </div>
        </article>
    )
}

/** The instructions that place the part, with how they place it. */
function UsedInCard({ followers, failed, loading, touch }: {
    followers?: PartFollowersResponse
    failed: boolean
    loading: boolean
    touch?: boolean
}) {
    const { t } = useTranslation()
    const navigate = useNavigate()
    const items: SidebarListGroup['items'] = (followers?.followers ?? []).map(follower => ({
        id: follower.instructionId,
        label: (
            <span className={pageStyles.row}>
                <span className={pageStyles.rowLabel}>{follower.name || t('instructionsPage.untitled')}</span>
                <span className={pageStyles.rowDetail}>
                    {follower.mode === 'pinned' && follower.pinnedVersion != null
                        ? t('instructionsPage.part.pinnedTo', { version: follower.pinnedVersion })
                        : t('instructionsPage.part.followsLatest')}
                </span>
            </span>
        ),
        onSelect: () => navigate(instructionPath(follower.instructionId)),
        testId: `part-follower-${follower.instructionId}`,
    }))
    const refused = followers?.failed ?? []
    const hidden = followers?.hidden ?? 0
    return (
        <SidebarWidget
            variant="history"
            title={t('instructionsPage.part.usedIn')}
            icon={ICONS.DOCUMENT_TEXT}
            touch={touch}
            data-testid="part-used-in"
            list={{
                groups: items.length > 0 ? [{ id: 'followers', label: '', items }] : [],
                isLoading: loading,
                hasError: failed,
                errorText: t('instructionsPage.part.usedInFailed'),
                emptyText: hidden > 0 ? '' : t('instructionsPage.part.notUsed'),
                listAriaLabel: t('instructionsPage.part.usedIn'),
                footer: (
                    <div className={styles.cardNotes}>
                        <p className={styles.cardNote} data-testid="part-used-in-intro">{t('instructionsPage.partPage.usedInIntro')}</p>
                        {hidden > 0 && <p className={styles.cardNote} data-testid="part-followers-hidden">{t('instructionsPage.part.hidden', { count: hidden })}</p>}
                        {refused.length > 0 && (
                            <p className={styles.cardWarning} data-testid="part-followers-failed">
                                {t('instructionsPage.part.couldntUpdate', { count: refused.length, names: refused.map(item => item.name).join(', ') })}
                            </p>
                        )}
                    </div>
                ),
                'data-testid': 'part-used-in-list',
            }}
        />
    )
}

/**
 * One part's main panel and dock: the sub-bar with the crumb and the commit
 * bar, the sheet (or its history), and Details, Used in and Versions beside
 * it, or as rows under it on a phone. This is the one place a part's text
 * changes; committing it updates every instruction that follows it.
 */
export default function PartWorkspace({ view, partId: routeId, narrow, onLiveName, onCreated }: PartWorkspaceProps): React.ReactElement {
    const { t } = useTranslation()
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const { getAccessTokenSilently, user, customerId, entitlements, cacheVersions, refreshInstructions } = useAuth()
    const { hint: accountHint } = useAccountHint()
    const { showToast } = useToast()
    const { isInstructionsDockExpanded, setInstructionsDockExpanded, toggleInstructionsDock } = useLayout()
    // A phone's sub-bar names the part and holds the actions; the meta line and rows say the version.
    const { isMobile: compact } = useResponsiveBreakpoints()

    const partQuery = usePart(routeId)
    const part = partQuery.data
    const role = routeId ? part?.role ?? 'VIEW' : 'OWNER'
    const canEdit = role !== 'VIEW'
    const publishedVersion = part?.version ?? 0
    const committed = publishedVersion > 0
    const published = useMemo(() => snapshotOfPart(part), [part])

    const created = useCallback((id: string) => {
        const made: PartResponse = {
            id, version: 0, name: '', text: '', role: 'OWNER', creatorId: customerId ?? '', creatorName: user?.name, visibility: 'private',
            draft: { baseVersion: 0, updatedAt: new Date().toISOString() },
        }
        queryClient.setQueryData<PartResponse>([PART_QUERY_KEY, id, cacheVersions?.parts ?? null], made)
        showPartInLists(queryClient, made)
        onCreated(id)
    }, [queryClient, cacheVersions, customerId, user, onCreated])

    // The parts there were before a new one was sent: the one it made isn't among them.
    const listedBefore = useRef<ReadonlySet<string>>(new Set())
    const draft = useVersionedDraft<PartSnapshot>({
        type: 'parts',
        id: routeId,
        published,
        publishedVersion,
        enabled: canEdit && (!routeId || !!part),
        same: samePart,
        create: async first => {
            listedBefore.current = listedPartIds(queryClient)
            return (await createPartDraft(await getAccessTokenSilently(), {
                ...(first.name.trim() ? { name: first.name } : {}),
                ...(first.text.trim() ? { text: first.text } : {}),
            })).id
        },
        findCreated: async sent => {
            const sentAs = { name: sent.name.trim() ? sent.name : '', text: sent.text.trim() ? sent.text : '' }
            return (await findCreatedPart(await getAccessTokenSilently(), sentAs, listedBefore.current, true))?.id ?? null
        },
        onCreated: created,
        onLeftEmpty: left => dropPartFromLists(queryClient, left),
        onStale: () => { void queryClient.invalidateQueries({ queryKey: [PART_QUERY_KEY, routeId] }) },
    })
    const partId = draft.id
    const snapshot = canEdit ? draft.snapshot ?? published : published
    const commit = useVersionCommit({ resetKey: publishedVersion, committing: draft.committing })
    const [shareOpen, setShareOpen] = useState(false)
    const [deleting, setDeleting] = useState(false)
    const [discarding, setDiscarding] = useState(false)
    const [usedInOpen, setUsedInOpen] = useState(false)

    const followersQuery = usePartFollowers(partId, committed)
    const sharesQuery = usePartShares(partId, committed && canEdit && !accountHint)
    const historyQuery = useQuery({
        queryKey: [VERSION_HISTORY_QUERY_KEY, 'parts', partId, publishedVersion],
        queryFn: async () => getVersionHistory(await getAccessTokenSilently(), 'parts', partId!, null, DOCK_VERSIONS),
        enabled: !!partId && committed,
        retry: false,
    })
    const moderation = useSharedItemModeration({
        entityType: 'PART',
        entityId: partId ?? undefined,
        enabled: !!part && role !== 'OWNER',
        onGone: () => navigate(PARTS_PATH),
    })

    useEffect(() => {
        onLiveName(canEdit && draft.snapshot ? draft.snapshot.name : undefined)
    }, [canEdit, draft.snapshot, onLiveName])

    useEffect(() => {
        if (draft.commitFailure) showToast(draft.commitFailure.message)
    }, [draft.commitFailure, showToast])

    const refresh = useCallback(() => {
        void queryClient.invalidateQueries({ queryKey: [PART_QUERY_KEY, partId] })
        void queryClient.invalidateQueries({ queryKey: [PART_SHARES_QUERY_KEY, partId] })
        void queryClient.invalidateQueries({ queryKey: [PART_FOLLOWERS_QUERY_KEY, partId] })
    }, [queryClient, partId])

    const onCommit = async (message: string) => {
        const version = await draft.commit(message)
        if (version == null) return
        if (part && partId) {
            showPartInLists(queryClient, {
                ...part, id: partId, version, name: snapshot.name, text: snapshot.text, draft: null, updatedAt: new Date().toISOString(),
            })
        }
        refresh()
        // The commit re-rendered the instructions that follow the part into new versions of theirs.
        void refreshInstructions()
        showToast(t('versionDraft.committed', { version }))
    }

    const shareFailure = (error: unknown) => {
        if (isReplaced(error) || noticeSaid(error)) return
        console.error('Failed to change who can use the part', error)
        showToast(isPartGone(error) ? t('common.shareFailure.partGone') : error instanceof ModerationError
            ? t(error.code === 'CONTENT_BLOCKED' ? 'moderation.shareRefusedByFilter' : 'moderation.shareRefusedByBlock')
            : error instanceof ServerMessageError ? error.message : t('instructionsPage.partPage.publishFailed'))
    }

    const saveShares = async (_mode: VisibilityMode, users: SearchUserResponse[], removed: SearchUserResponse[]) => {
        if (!partId) return
        try {
            const token = await getAccessTokenSilently()
            await saveSharing(token, 'part', partId, users, removed, role === 'OWNER')
            showToast(t('instructionsPage.sharing.updated'))
            if (part && part.visibility !== 'public') showPartInLists(queryClient, { ...part, visibility: users.length > 0 ? 'shared' : 'private' })
        } catch (error) {
            if (error instanceof SharingError) showToast(sharingFailureText(t, error))
            else shareFailure(error)
        }
        refresh()
    }

    const inLibrary = part?.visibility === 'public'
    const toggleLibrary = async () => {
        if (!partId || !part) return
        try {
            const token = await getAccessTokenSilently()
            await setInLibrary(token, partId, !inLibrary)
            showToast(t(inLibrary ? 'instructionsPage.part.unpublished' : 'instructionsPage.part.published', { name: part.name }))
            showPartInLists(queryClient, { ...part, visibility: !inLibrary ? 'public' : people?.length === 0 ? 'private' : 'shared' })
            refresh()
        } catch (error) {
            if (error instanceof SharingError) {
                showToast(sharingFailureText(t, error))
                refresh()
            } else shareFailure(error)
        }
    }

    const discard = async () => {
        if (!partId) return
        const outcome = await draft.discard()
        if (outcome !== 'discarded') {
            showToast(t(outcome ? 'versionDraft.discardedForOther' : 'instructionsPage.sheet.discardFailed'))
            return
        }
        if (!committed) {
            dropPartFromLists(queryClient, partId)
            navigate(PARTS_PATH)
        } else if (part) {
            showPartInLists(queryClient, { ...part, draft: null })
        }
    }

    const openHistory = partId && committed ? () => navigate(partPath(partId, '/history')) : undefined
    const menuActions: VersionCommitAction[] = [
        ...(canEdit && draft.canDiscard ? [{ label: t('instructionsPage.sheet.discardDraft'), onClick: () => setDiscarding(true), testId: 'part-menu-discard' }] : []),
        ...(role === 'OWNER' && committed ? [{ label: t('instructionsPage.part.deletePart'), onClick: () => setDeleting(true), danger: true, testId: 'part-menu-delete' }] : []),
        ...moderation.actions.map(action => ({ label: action.label, onClick: action.onSelect, danger: action.danger, testId: action.testId })),
    ]

    const stale = canEdit && draft.stale
    const barProps = {
        commit,
        version: committed ? publishedVersion : null,
        changed: canEdit && draft.changed,
        valid: !!partId && !!snapshot.name.trim() && !!snapshot.text.trim() && !stale,
        committing: draft.committing,
        onCommit: canEdit ? onCommit : undefined,
        labels: {
            draftNew: t('versionDraft.draftNew'),
            ...(committed ? {} : { commitHint: t('instructionsPage.sheet.commitHintFirst', { version: 1 }) }),
        },
        'data-testid': 'part',
    }

    const creatorName = role === 'OWNER' ? (!accountHint && user?.name) || t('instructionsPage.dock.you') : part?.creatorName || moderation.ownerLabel
    // Undefined while it isn't known who has it.
    const people = sharesQuery.isError ? undefined : sharesQuery.data?.filter(shared => shared.customerId !== PUBLIC)
    const visibilityText = () => {
        if (routeId && partQuery.isError) return t('common.shareModal.loadFailed')
        if (routeId && !part) return t('instructionsPage.loading')
        if (!part || part.visibility === 'private') return t('instructionsPage.part.onlyYou')
        if (part.visibility === 'public') return t('instructionsPage.part.inLibrary')
        if (!canEdit) return t('instructionsPage.part.sharedWithYou')
        return people?.length ? t('instructionsPage.part.sharedWith', { count: people.length }) : t('instructionsPage.part.shared')
    }
    const visibility = visibilityText()
    const canShare = canEdit && entitlements.canShare && committed && !accountHint
    const name = snapshot.name.trim()
    const shownName = name || (partId ? t('instructionsPage.part.untitled') : t('instructionsPage.part.newPart'))
    const crumb = t('instructionsPage.part.crumb', { name: shownName })
    const meta = committed
        ? t('instructionsPage.sheet.metaCommitted', { version: publishedVersion, date: committedWhen(t, part?.updatedAt ?? part?.createdAt), name: creatorName })
        : t('instructionsPage.sheet.metaNew')
    const draftChanges = canEdit && partId && (draft.changed || !committed)
        ? Math.max(1, (snapshot.name !== published.name ? 1 : 0) + (snapshot.text !== published.text ? 1 : 0))
        : null

    const details = (
        <SidebarWidget title={t('instructionsPage.dock.details')} icon={ICONS.DOCUMENT_TEXT} data-testid="part-details">
            <div className={pageStyles.cardBody}>
                <KeyValue
                    label={t('instructionsPage.dock.version')}
                    value={committed
                        ? (part?.updatedAt ? t('instructionsPage.dock.versionValue', { version: publishedVersion, date: formatServerDateOnly(part.updatedAt) }) : t('instructionsPage.row.version', { version: publishedVersion }))
                        : t('instructionsPage.dock.versionNone')}
                    testId="part-details-version"
                />
                <KeyValue label={t('instructionsPage.dock.createdBy')} value={creatorName} testId="part-details-creator" />
                <KeyValue label={t('instructionsPage.part.visibility')} value={visibility} testId="part-details-visibility" />
                {accountHint && canEdit && committed && <p className={styles.cardNote} data-testid="part-sharing-hint">{accountHint}</p>}
                {canShare && (
                    <div className={styles.cardActions}>
                        <PillButton variant="secondary" size="sm" label={t('instructionsPage.dock.manageSharing')} onClick={() => setShareOpen(true)} data-testid="part-manage-sharing" />
                        {role === 'OWNER' && <PillButton
                            variant="secondary"
                            size="sm"
                            label={t(inLibrary ? 'instructionsPage.part.unpublish' : 'instructionsPage.part.publish')}
                            onClick={toggleLibrary}
                            data-testid={inLibrary ? 'part-unpublish' : 'part-publish'}
                        />}
                    </div>
                )}
            </div>
        </SidebarWidget>
    )

    const versions = partId && (committed || draftChanges !== null) ? (
        <VersionsCard
            type="parts"
            version={publishedVersion}
            draftChanges={draftChanges}
            versions={historyQuery.data?.versions}
            versionsFailed={historyQuery.isError}
            shownVersion={view === 'sheet' ? null : -1}
            reasonContext={{ selfId: customerId }}
            historyPath={committed ? partPath(partId, '/history') : null}
            onOpenVersion={() => openHistory?.()}
            onOpenDraft={() => navigate(partPath(partId))}
            testId="part"
        />
    ) : null

    const usedIn = committed ? (
        <UsedInCard
            followers={followersQuery.data}
            failed={followersQuery.isError}
            loading={followersQuery.isPending}
            touch={narrow}
        />
    ) : null

    let content: React.ReactNode
    if (routeId && partQuery.isError) {
        content = <p className={pageStyles.state} data-testid="part-not-found">{hostRefusalText(partQuery.error) ?? t('instructionsPage.part.notFound')}</p>
    } else if (routeId && !part) {
        content = <p className={pageStyles.state}>{t('instructionsPage.loading')}</p>
    } else if (view === 'history' && partId) {
        content = (
            <section className={pageStyles.panelContent} aria-label={t('instructionsPage.dock.versions')}>
                <VersionHistory
                    type="parts"
                    entityId={partId}
                    editable={canEdit}
                    onRestored={() => navigate(partPath(partId))}
                    onOpenDraft={() => navigate(partPath(partId))}
                />
            </section>
        )
    } else {
        content = (
            <>
                <div className={pageStyles.panelNotices}>
                    {stale && (
                        <div className={pageStyles.notice} role="alert" data-testid="part-stale">
                            <span className={pageStyles.noticeText}>{t('serverMessages.VERSION_CHANGED_SINCE_DRAFT', { base: draft.draftBase, current: publishedVersion })}</span>
                            <button type="button" className={pageStyles.textButton} onClick={() => setDiscarding(true)}>{t('instructionsPage.sheet.discardDraft')}</button>
                        </div>
                    )}
                    {canEdit && draft.tryAgain && (
                        <div className={pageStyles.notice} role="alert" data-testid="part-not-made">
                            <span className={pageStyles.noticeText}>{draft.error}</span>
                            <button type="button" className={pageStyles.textButton} onClick={draft.tryAgain}>{t('versionDraft.tryAgain')}</button>
                        </div>
                    )}
                    {compact && canEdit && draft.status === 'failed' && !draft.tryAgain && (
                        <div className={pageStyles.notice} role="alert" data-testid="part-save-failed">
                            <span className={pageStyles.noticeText}>{draft.error}</span>
                        </div>
                    )}
                    {!canEdit && part && (
                        <div className={pageStyles.notice} role="status" data-testid="part-read-only">
                            <span className={pageStyles.noticeText}>{t('instructionsPage.part.readOnly')}</span>
                        </div>
                    )}
                </div>
                {(!canEdit || draft.snapshot) && <PartSheet snapshot={snapshot} onChange={canEdit ? draft.update : undefined} meta={meta} />}
            </>
        )
    }

    const phoneRows: DetailRow[] = partId && committed ? [
        {
            key: 'details',
            icon: ICONS.DOCUMENT_TEXT,
            accent: true,
            title: t('instructionsPage.dock.details'),
            summary: t('instructionsPage.dock.phoneDetails', { version: publishedVersion, sharing: visibility }),
            onClick: canShare ? () => setShareOpen(true) : undefined,
        },
        {
            key: 'used-in',
            icon: ICONS.LINK,
            title: t('instructionsPage.part.usedIn'),
            summary: followersQuery.data
                ? t('instructionsPage.part.usedInCount', { count: followersQuery.data.followers.length + followersQuery.data.hidden })
                : t('instructionsPage.loading'),
            onClick: () => setUsedInOpen(open => !open),
        },
        {
            key: 'versions',
            icon: ICONS.HISTORY,
            title: t('instructionsPage.dock.versions'),
            summary: draftChanges
                ? t('instructionsPage.dock.changesSince', { count: draftChanges, version: publishedVersion })
                : t('instructionsPage.row.version', { version: publishedVersion }),
            to: partPath(partId, '/history'),
        },
    ] : []

    return (
        <>
            <main className={pageStyles.main} data-testid="part-main">
                <div className={pageStyles.subBar}>
                    <ConversationSubBar
                        title={compact ? shownName : crumb}
                        items={[]}
                        onSelectItem={noop}
                        actions={(
                            <VersionCommitBar
                                {...barProps}
                                version={compact ? undefined : barProps.version}
                                draftFrom={stale ? draft.draftBase ?? undefined : undefined}
                                draftStatus={canEdit ? draft.status : null}
                                onShowHistory={openHistory}
                                menuActions={menuActions}
                            />
                        )}
                        data-testid="part-sub-bar"
                    />
                </div>
                <VersionCommitPanel {...barProps} />
                <ScrollArea className={pageStyles.scroll} data-testid="part-scroll">
                    {content}
                    {narrow && view === 'sheet' && phoneRows.length > 0 && (
                        <div className={pageStyles.phoneRows}>
                            <DetailRows label={t('instructionsPage.part.about')} rows={phoneRows} />
                            {usedInOpen && <div className={styles.phoneCard}>{usedIn}</div>}
                        </div>
                    )}
                </ScrollArea>
            </main>
            {!narrow && (isInstructionsDockExpanded ? (
                <aside className={pageStyles.dock} aria-label={t('instructionsPage.part.about')} data-testid="part-dock">
                    <SidebarStack data-testid="part-dock-cards">
                        {details}
                        {usedIn}
                        {versions}
                    </SidebarStack>
                    <CollapseStrip
                        direction="right"
                        label={t('layout.rightSidebar.collapseSidebar')}
                        onClick={toggleInstructionsDock}
                        aria-expanded={true}
                        data-testid="part-dock-collapse"
                    />
                </aside>
            ) : (
                <SidebarRail
                    side="right"
                    aria-label={t('instructionsPage.part.about')}
                    items={[
                        { id: 'details', icon: ICONS.DOCUMENT_TEXT, label: t('instructionsPage.dock.details'), onClick: () => setInstructionsDockExpanded(true) },
                        { id: 'used-in', icon: ICONS.LINK, label: t('instructionsPage.part.usedIn'), onClick: () => setInstructionsDockExpanded(true) },
                        { id: 'versions', icon: ICONS.HISTORY, label: t('instructionsPage.dock.versions'), onClick: () => setInstructionsDockExpanded(true) },
                    ]}
                    expandLabel={t('layout.rightSidebar.expandSidebar')}
                    onExpand={toggleInstructionsDock}
                    data-testid="part-dock-rail"
                />
            ))}
            <ShareModal
                isOpen={shareOpen}
                onClose={() => setShareOpen(false)}
                onSave={saveShares}
                entityId={partId && committed ? partId : undefined}
                fetchSharedUsers={async id => getPartSharedUsers(await getAccessTokenSilently(), id)}
            />
            {deleting && partId && part && (
                <DeletePartDialog
                    partId={partId}
                    name={part.name}
                    followers={followersQuery.data?.followers ?? []}
                    onClose={() => setDeleting(false)}
                    onDeleted={() => {
                        setDeleting(false)
                        showToast(t('instructionsPage.part.deleted', { name: part.name }))
                        dropPartFromLists(queryClient, partId)
                        // The instructions that placed the part have new versions holding its text.
                        void refreshInstructions()
                        navigate(PARTS_PATH)
                    }}
                />
            )}
            {discarding && (
                <ConfirmDialog
                    title={t('instructionsPage.sheet.discardDraft')}
                    message={t(committed ? 'versionDraft.discardConfirm' : 'instructionsPage.part.discardNew')}
                    confirmLabel={t('versionDraft.discardButton')}
                    busyLabel={t('versionDraft.discarding')}
                    onConfirm={async () => {
                        await discard()
                        setDiscarding(false)
                    }}
                    onClose={() => setDiscarding(false)}
                    data-testid="part-confirm"
                />
            )}
            {moderation.dialogs}
        </>
    )
}

