import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import {
    ConversationSubBar,
    ErrorBoundary,
    IconButton,
    PillButton,
    ScrollArea,
    VersionCommitBar,
    VersionCommitPanel,
    useVersionCommit,
} from '@genflowly/component-library'
import type { VersionCommitAction } from '@genflowly/component-library'
import ConfirmDialog from '../../components/common/ConfirmDialog/ConfirmDialog'
import { ConversationList } from '../../components/DetailPage/DetailParts'
import ShareModal, { VisibilityMode } from '../../components/common/ShareModal/ShareModal'
import VersionHistory from '../../components/VersionHistory/VersionHistory'
import { VersionReasonContext } from '../../components/VersionHistory/versionReason'
import { ICONS } from '../../constants/icons'
import { useAI } from '../../context/AIContext'
import { useAuth } from '../../context/AuthContext'
import { useConversation } from '../../context/ConversationContext'
import { useToast } from '../../context/ToastContext'
import { useResponsiveBreakpoints } from '../../hooks/useResponsiveBreakpoints'
import { useSharedItemModeration } from '../../hooks/useSharedItemModeration'
import { useVersionedDraft } from '../../hooks/useVersionedDraft'
import { useInstructionSharedUsers, useInstructionUsage } from '../../hooks/queries/useInstructionDetail'
import { INSTRUCTION_VERSION_QUERY_KEY, VERSION_HISTORY_QUERY_KEY } from '../../hooks/queries/queryKeys'
import { InstructionResponse, blocksOf } from '../../models/instruction.models'
import { SearchUserResponse } from '../../models/user.models'
import {
    createInstructionDraft,
    deleteInstruction,
    getCustomerInstructions,
    getInstructionSharedUsers,
    getInstructionVersion,
} from '../../services/instructionService'
import { saveSharing, SharingError } from '../../services/sharingService'
import { VersionSummary, getVersionHistory } from '../../services/versioningService'
import { removeInstruction, upsertInstruction } from '../../stores/instructionsStore'
import { formatServerDateOnly } from '../../utils/timeUtils'
import { ServerMessageError } from '../../utils/serverMessage'
import { isReplaced } from '../../utils/changeOrder'
import { sharingFailureText } from '../../utils/sharingFailure'
import InstructionDock, { InstructionDockModel, InstructionDockRows } from './InstructionDock'
import InstructionSheet, { AddPartRequest } from './InstructionSheet'
import { useVersionPartNames } from './useVersionPartNames'
import { useAccountHint } from '../../components/common/AccountHint/AccountHint'
import { InstructionSnapshot, countChanges, emptyNewParts, isBlankSnapshot, sameSnapshot, snapshotOf } from './instructionModel'
import { InstructionRole, committedWhen, sharingSummary, usageSummary } from './instructionLabels'
import { INSTRUCTIONS_PATH, instructionPath } from './instructionPaths'
import { noticeSaid } from '../../stores/hostRefusalStore'
import styles from './InstructionsPage.module.scss'

/** What the main panel shows of the instruction. */
export type InstructionView = 'sheet' | 'history' | 'usage'

// The dock's Versions card lists the newest few; History has the rest.
const DOCK_VERSIONS = 5

export interface InstructionWorkspaceProps {
    view: InstructionView
    /** Null: a new instruction, not saved yet. */
    instructionId: string | null
    /** The latest version from the list; undefined while it loads or when it can't be seen. */
    instruction?: InstructionResponse
    /** `?version=N`: a past version on the sheet, read-only. */
    shownVersion: number | null
    /** `?restore=N`: that version goes into the draft. */
    restoreFrom: number | null
    narrow: boolean
    /** The caller's instructions, for Copy an instruction. */
    instructions: InstructionResponse[]
    /** The draft's name as it's typed, for the sidebar's row and the phone header. */
    onLiveName: (name: string | undefined) => void
    /** History put a version into the draft: the sheet opens on it. */
    onRestored: () => void
    /** A new instruction's first save made it: its id. */
    onCreated: (instructionId: string) => void
    /** `?addPart=PRT-…&pin=N`: a part to put on the sheet (from the Library). */
    addPart?: AddPartRequest | null
    onAddPartDone?: () => void
}

/**
 * One instruction's main panel and dock: the sub-bar with the crumb and the
 * commit bar, the commit strip, then the sheet (or its history, or its
 * usage); Details, Usage and Versions beside it, or as rows under it on a
 * phone. Mounted per instruction, so the draft is the one on screen.
 */
export default function InstructionWorkspace({
    view, instructionId: routeId, instruction, shownVersion, restoreFrom, narrow, instructions, onLiveName, onRestored, onCreated, addPart, onAddPartDone,
}: InstructionWorkspaceProps): React.ReactElement {
    const { t } = useTranslation()
    const navigate = useNavigate()
    const { getAccessTokenSilently, user, customerId, entitlements, refreshInstructions } = useAuth()
    const { hint: accountHint, local } = useAccountHint()
    const { showToast } = useToast()
    const { setSelectedInstructionId, setSystemPrompt } = useAI()
    const { resetConversation } = useConversation()
    // A phone's sub-bar names the instruction and holds the actions; the meta line and rows say the version.
    const { isMobile: compact } = useResponsiveBreakpoints()

    const role: InstructionRole = routeId ? instruction?.role ?? 'VIEW' : 'OWNER'
    const canEdit = role !== 'VIEW'
    const publishedVersion = instruction?.version ?? 0
    const committed = publishedVersion > 0
    const published = useMemo(() => snapshotOf(instruction), [instruction])
    // The instructions there were before a new one was sent: the one it made isn't among them.
    const listedBefore = useRef<ReadonlySet<string>>(new Set())
    const draft = useVersionedDraft<InstructionSnapshot>({
        type: 'instructions',
        id: routeId,
        published,
        publishedVersion,
        enabled: canEdit && (!routeId || !!instruction),
        restoreFrom,
        same: sameSnapshot,
        onStale: refreshInstructions,
        // A new instruction is its author's draft alone until the first commit makes v1.
        create: async first => {
            listedBefore.current = new Set(instructions.map(item => item.id))
            return (await createInstructionDraft(await getAccessTokenSilently(), {
                ...(first.name.trim() ? { name: first.name } : {}),
                blocks: first.blocks,
            })).id
        },
        findCreated: async sent => {
            const listed = (await getCustomerInstructions(await getAccessTokenSilently())).instructions
            const sentAs = { ...sent, name: sent.name.trim() ? sent.name : '' }
            const made = listed.find(item => item.version === 0 && !listedBefore.current.has(item.id)
                && sameSnapshot({ name: item.name, blocks: blocksOf(item) }, sentAs))
            if (made) upsertInstruction(made)
            return made?.id ?? null
        },
        onCreated,
        onLeftEmpty: removeInstruction,
    })
    const instructionId = draft.id
    const snapshot = canEdit ? draft.snapshot ?? published : published
    const changed = canEdit && draft.changed
    const commit = useVersionCommit({ resetKey: publishedVersion, committing: draft.committing })
    const [shareOpen, setShareOpen] = useState(false)
    const [confirming, setConfirming] = useState<'delete' | 'discard' | null>(null)

    const usageQuery = useInstructionUsage(instructionId ?? undefined, committed)
    const sharesQuery = useInstructionSharedUsers(instructionId ?? undefined, committed && canEdit && !accountHint)
    const historyQuery = useQuery({
        queryKey: [VERSION_HISTORY_QUERY_KEY, 'instructions', instructionId, publishedVersion],
        queryFn: async () => getVersionHistory(await getAccessTokenSilently(), 'instructions', instructionId!, null, DOCK_VERSIONS),
        enabled: !!instructionId && committed,
        retry: false,
    })
    const pastQuery = useQuery({
        queryKey: [INSTRUCTION_VERSION_QUERY_KEY, instructionId, shownVersion],
        queryFn: async () => getInstructionVersion(await getAccessTokenSilently(), instructionId!, shownVersion!),
        enabled: !!instructionId && shownVersion != null,
        retry: false,
    })
    const moderation = useSharedItemModeration({
        entityType: 'INSTRUCTION',
        entityId: instructionId ?? undefined,
        enabled: !!instruction && role !== 'OWNER',
        onGone: () => navigate(INSTRUCTIONS_PATH),
    })

    useEffect(() => {
        onLiveName(canEdit && draft.snapshot ? draft.snapshot.name : undefined)
    }, [canEdit, draft.snapshot, onLiveName])

    // The versions say a newer one was made (a part it follows was committed): the list catches up.
    const caughtUp = useRef<string | null>(null)
    const serverVersion = historyQuery.data?.publishedVersion ?? 0
    useEffect(() => {
        const behind = `${instructionId}@${publishedVersion}`
        if (!instructionId || serverVersion <= publishedVersion || caughtUp.current === behind) return
        caughtUp.current = behind
        void refreshInstructions()
    }, [instructionId, publishedVersion, serverVersion, refreshInstructions])

    // A box naming a deleted part is the sheet's to fix; it says so itself.
    useEffect(() => {
        const failure = draft.commitFailure
        if (failure && !(failure instanceof ServerMessageError && failure.code === 'PART_NOT_FOUND')) showToast(failure.message)
    }, [draft.commitFailure, showToast])

    const createdBy = role === 'OWNER' ? (!accountHint && user?.name) || t('instructionsPage.dock.you') : moderation.ownerLabel
    // Nobody else can have an instruction that was never committed, nor one of This Mac.
    const shares = !committed || local ? [] : sharesQuery.isError ? null : sharesQuery.data ?? (accountHint ? null : undefined)
    const sharing = sharingSummary(t, role, shares)
    const canShare = canEdit && entitlements.canShare && !accountHint
    const sheetPath = instructionId ? instructionPath(instructionId) : INSTRUCTIONS_PATH
    const [historyLoaded, setHistoryLoaded] = useState<VersionSummary[] | undefined>(undefined)
    const partName = useVersionPartNames(instructionId, historyLoaded ?? historyQuery.data?.versions, instruction?.parts)
    const reasonContext: VersionReasonContext = useMemo(() => ({ partName, selfId: customerId }), [partName, customerId])

    const onCommit = async (message: string) => {
        if (!instructionId) return
        const version = await draft.commit(message)
        if (version == null) return
        try {
            const fresh = await getInstructionVersion(await getAccessTokenSilently(), instructionId, version)
            upsertInstruction({ ...fresh, draft: null })
        } catch (error) {
            console.error('Failed to load the committed instruction', error)
            refreshInstructions()
        }
        showToast(t('versionDraft.committed', { version }))
        if (shownVersion != null) navigate(sheetPath, { replace: true })
    }

    const useInNewChat = () => {
        if (!instructionId || !instruction) return
        setSelectedInstructionId(instructionId)
        setSystemPrompt(instruction.instruction)
        resetConversation()
    }

    const remove = async () => {
        if (!instructionId) return
        try {
            await deleteInstruction(await getAccessTokenSilently(), instructionId)
            navigate(INSTRUCTIONS_PATH)
        } catch (error) {
            console.error('Failed to delete instruction', error)
            if (!noticeSaid(error)) showToast(t('instructionsPage.sheet.deleteFailed'))
        }
    }

    const discard = async () => {
        if (!instructionId) return
        const outcome = await draft.discard()
        if (outcome !== 'discarded') {
            showToast(t(outcome ? 'versionDraft.discardedForOther' : 'instructionsPage.sheet.discardFailed'))
            return
        }
        if (!committed) {
            removeInstruction(instructionId)
            navigate(INSTRUCTIONS_PATH)
        }
    }

    const saveShares = async (_mode: VisibilityMode, users: SearchUserResponse[], removed: SearchUserResponse[]) => {
        if (!instructionId) return
        try {
            const token = await getAccessTokenSilently()
            await saveSharing(token, 'instruction', instructionId, users, removed, role === 'OWNER')
            showToast(t('instructionsPage.sharing.updated'))
        } catch (error) {
            if (!isReplaced(error) && !noticeSaid(error)) {
                console.error('Failed to share instruction', error)
                showToast(error instanceof SharingError ? sharingFailureText(t, error) : t('instructionsPage.sharing.failed'))
            }
        }
        sharesQuery.refetch()
    }

    const openHistory = instructionId && committed ? () => navigate(instructionPath(instructionId, '/history')) : undefined
    const menuActions: VersionCommitAction[] = [
        ...(canEdit && draft.canDiscard ? [{ label: t('instructionsPage.sheet.discardDraft'), onClick: () => setConfirming('discard'), testId: 'instruction-menu-discard' }] : []),
        ...(role === 'OWNER' && committed ? [{ label: t('instructionsPage.sheet.deleteInstruction'), onClick: () => setConfirming('delete'), danger: true, testId: 'instruction-menu-delete' }] : []),
        ...moderation.actions.map(action => ({ label: action.label, onClick: action.onSelect, danger: action.danger, testId: action.testId })),
    ]

    const stale = canEdit && draft.stale
    const waitingParts = emptyNewParts(snapshot.blocks).length > 0
    const barProps = {
        commit,
        version: committed ? publishedVersion : null,
        changed,
        // A new instruction can be committed once its first save has made it
        valid: !!instructionId && !isBlankSnapshot(snapshot) && !waitingParts && !stale,
        committing: draft.committing,
        onCommit: canEdit ? onCommit : undefined,
        labels: {
            draftNew: t('versionDraft.draftNew'),
            ...(waitingParts
                ? { commitHint: t('instructionsPage.sheet.newPartEmpty') }
                : committed ? {} : { commitHint: t('instructionsPage.sheet.commitHintFirst', { version: 1 }) }),
        },
        'data-testid': 'instruction',
    }

    const name = snapshot.name.trim()
    const shownName = name || (instructionId ? t('instructionsPage.untitled') : t('instructionsPage.newInstruction'))
    const crumb = t('instructionsPage.crumb', { name: shownName })

    const dockModel: InstructionDockModel = {
        instructionId,
        version: publishedVersion,
        committedAt: instruction?.createdAt,
        createdBy,
        sharing,
        canShare,
        accountHint: canEdit && committed ? accountHint : null,
        draftChanges: canEdit && instructionId && (changed || !committed) ? countChanges(published, snapshot) : null,
        usage: usageQuery.data,
        usageFailed: usageQuery.isError,
        versions: historyQuery.data?.versions,
        versionsFailed: historyQuery.isError,
        shownVersion: view === 'sheet' ? shownVersion : null,
        reasonContext,
        onManageSharing: () => setShareOpen(true),
        onOpenVersion: version => navigate(version === publishedVersion ? sheetPath : instructionPath(instructionId ?? '', '', { version: String(version) })),
        onOpenDraft: () => navigate(sheetPath),
    }

    const meta = committed
        ? t('instructionsPage.sheet.metaCommitted', { version: publishedVersion, date: committedWhen(t, instruction?.createdAt), name: createdBy })
        : t('instructionsPage.sheet.metaNew')

    const notices = (
        <>
            {draft.replacing && (
                <div className={styles.notice} role="status" data-testid="instruction-replace">
                    <span className={styles.noticeText}>{t('versionDraft.restoreConfirm', { version: draft.replacing.version })}</span>
                    <button type="button" className={styles.textButton} onClick={draft.replaceDraft}>{t('versionDraft.restoreYes')}</button>
                    <button type="button" className={styles.textButton} onClick={draft.keepDraft}>{t('versionDraft.keepDraft')}</button>
                </div>
            )}
            {stale && (
                <div className={styles.notice} role="alert" data-testid="instruction-stale">
                    <span className={styles.noticeText}>
                        {t('serverMessages.VERSION_CHANGED_SINCE_DRAFT', { base: draft.draftBase, current: publishedVersion })}
                    </span>
                    <button type="button" className={styles.textButton} onClick={() => setConfirming('discard')}>{t('instructionsPage.sheet.discardDraft')}</button>
                    {openHistory && <button type="button" className={styles.textButton} onClick={openHistory}>{t('versionHistory.title')}</button>}
                </div>
            )}
            {canEdit && draft.tryAgain && (
                <div className={styles.notice} role="alert" data-testid="instruction-not-made">
                    <span className={styles.noticeText}>{draft.error}</span>
                    <button type="button" className={styles.textButton} onClick={draft.tryAgain}>{t('versionDraft.tryAgain')}</button>
                </div>
            )}
            {compact && canEdit && draft.status === 'failed' && !draft.tryAgain && (
                <div className={styles.notice} role="alert" data-testid="instruction-save-failed">
                    <span className={styles.noticeText}>{draft.error}</span>
                </div>
            )}
            {!canEdit && instruction && view === 'sheet' && shownVersion == null && (
                <div className={styles.notice} role="status" data-testid="instruction-read-only">
                    <span className={styles.noticeText}>{t('instructionsPage.sheet.readOnly')}</span>
                </div>
            )}
        </>
    )

    const pastBanner = shownVersion != null && (
        <div className={styles.notice} role="status" data-testid="instruction-older">
            <span className={styles.noticeText}>{t('instructionsPage.sheet.olderBanner', { version: shownVersion, latest: publishedVersion })}</span>
            {canEdit && (
                <button
                    type="button"
                    className={styles.textButton}
                    onClick={() => navigate(instructionPath(instructionId ?? '', '', { restore: String(shownVersion) }))}
                    data-testid="instruction-restore"
                >
                    {t('instructionsPage.sheet.restore', { version: shownVersion })}
                </button>
            )}
            <Link className={styles.textButton} to={sheetPath}>{t('instructionsPage.sheet.backToLatest')}</Link>
        </div>
    )

    let content: React.ReactNode
    if (view === 'history' && instructionId) {
        content = (
            <section className={styles.panelContent} aria-label={t('instructionsPage.dock.versions')}>
                <VersionHistory
                    type="instructions"
                    entityId={instructionId}
                    editable={canEdit}
                    onRestored={() => {
                        onRestored()
                        navigate(sheetPath)
                    }}
                    onOpenDraft={() => navigate(sheetPath)}
                    viewPath={version => instructionPath(instructionId, '', { version: String(version) })}
                    reasonContext={reasonContext}
                    onVersionsLoaded={setHistoryLoaded}
                />
            </section>
        )
    } else if (view === 'usage' && instructionId) {
        content = <UsageView instructionId={instructionId} />
    } else if (shownVersion != null) {
        const past = pastQuery.data
        content = (
            <>
                <div className={styles.panelNotices}>{pastBanner}</div>
                {pastQuery.isError && <p className={styles.state}>{t('instructionsPage.sheet.versionFailed', { version: shownVersion })}</p>}
                {!past && !pastQuery.isError && <p className={styles.state}>{t('instructionsPage.sheet.loadingVersion', { version: shownVersion })}</p>}
                {past && (
                    <InstructionSheet
                        key={`v${past.version}`}
                        instructionId={instructionId}
                        record
                        snapshot={snapshotOf(past)}
                        meta={t('instructionsPage.sheet.metaVersion', { version: past.version, date: past.createdAt ? formatServerDateOnly(past.createdAt) : '' })}
                        parts={past.parts ?? []}
                    />
                )}
            </>
        )
    } else {
        content = (
            <>
                <div className={styles.panelNotices}>{notices}</div>
                {(!canEdit || draft.snapshot) && (
                    <ErrorBoundary fallback={<SheetFailed text={instruction?.instruction ?? ''} />}>
                        <InstructionSheet
                            instructionId={instructionId}
                            snapshot={snapshot}
                            onChange={canEdit ? draft.update : undefined}
                            meta={meta}
                            parts={instruction?.parts ?? NO_PARTS}
                            ownInstructions={instructions}
                            commitFailure={draft.commitFailure}
                            draftBase={draft.draftBase}
                            addPart={addPart}
                            onAddPartDone={onAddPartDone}
                        />
                    </ErrorBoundary>
                )}
            </>
        )
    }

    return (
        <>
            <main className={styles.main} data-testid="instruction-main">
                <div className={styles.subBar}>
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
                                extraActions={committed ? compact ? (
                                    <IconButton
                                        icon={ICONS.CHAT_BUBBLE}
                                        label={t('instructionsPage.sheet.useInNewChat')}
                                        onClick={useInNewChat}
                                        data-testid="instruction-use-in-chat"
                                    />
                                ) : (
                                    <PillButton
                                        variant="secondary"
                                        size="sm"
                                        icon={ICONS.CHAT_BUBBLE}
                                        label={t('instructionsPage.sheet.useInNewChat')}
                                        onClick={useInNewChat}
                                        data-testid="instruction-use-in-chat"
                                    />
                                ) : undefined}
                            />
                        )}
                        data-testid="instruction-sub-bar"
                    />
                </div>
                <VersionCommitPanel {...barProps} />
                <ScrollArea className={styles.scroll} data-testid="instruction-scroll">
                    {content}
                    {narrow && view === 'sheet' && <InstructionDockRows model={dockModel} />}
                </ScrollArea>
            </main>
            {!narrow && <InstructionDock model={dockModel} />}
            <ShareModal
                isOpen={shareOpen}
                onClose={() => setShareOpen(false)}
                onSave={saveShares}
                entityId={instructionId && committed ? instructionId : undefined}
                fetchSharedUsers={async id => getInstructionSharedUsers(await getAccessTokenSilently(), id)}
            />
            {confirming && (
                <ConfirmDialog
                    title={t(confirming === 'delete' ? 'instructionsPage.sheet.deleteInstruction' : 'instructionsPage.sheet.discardDraft')}
                    message={confirming === 'delete'
                        ? t('instructionsPage.sheet.deleteConfirm')
                        : t(committed ? 'versionDraft.discardConfirm' : 'instructionsPage.sheet.discardNew')}
                    confirmLabel={t(confirming === 'delete' ? 'common.deleteConfirm.delete' : 'versionDraft.discardButton')}
                    busyLabel={t(confirming === 'delete' ? 'common.deleteConfirm.deleting' : 'versionDraft.discarding')}
                    onConfirm={async () => {
                        await (confirming === 'delete' ? remove() : discard())
                        setConfirming(null)
                    }}
                    onClose={() => setConfirming(null)}
                    data-testid="instruction-confirm"
                />
            )}
            {moderation.dialogs}
        </>
    )
}

const noop = () => {}

/** A sheet that couldn't be drawn: the instruction's text, as chats read it. */
function SheetFailed({ text }: { text: string }) {
    const { t } = useTranslation()
    return (
        <section className={styles.panelContent} role="alert" data-testid="instruction-sheet-failed">
            <p className={styles.panelIntro}>{t('instructionsPage.sheet.cantOpen')}</p>
            <p className={styles.plainText}>{text}</p>
        </section>
    )
}
const NO_PARTS: NonNullable<InstructionResponse['parts']> = []

/** The caller's conversations that used the instruction, newest first. */
function UsageView({ instructionId }: { instructionId: string }): React.ReactElement {
    const { t } = useTranslation()
    const usageQuery = useInstructionUsage(instructionId, true)
    const usage = usageQuery.data
    const omitted = usage?.omitted ?? 0
    const deleted = usage && omitted === 0 ? Math.max(0, usage.usageCount - usage.conversations.length) : 0
    const items = (usage?.conversations ?? []).map(conversation => ({
        key: conversation.conversationId,
        conversationId: conversation.conversationId,
        title: conversation.title,
        available: true,
        meta: conversation.firstUsedAt ? t('instructionsPage.usage.firstUsed', { date: formatServerDateOnly(conversation.firstUsedAt) }) : undefined,
    }))

    return (
        <section className={styles.panelContent} aria-label={t('instructionsPage.dock.usedIn')} data-testid="instruction-usage-view">
            <h2 className={styles.panelTitle}>{t('instructionsPage.dock.usedIn')}</h2>
            <p className={styles.panelIntro}>{usage ? usageSummary(t, usage) : t('instructionsPage.usage.intro')}</p>
            {usageQuery.isPending && <p className={styles.state}>{t('instructionsPage.loading')}</p>}
            {usageQuery.isError && <p className={styles.state}>{t('instructionsPage.dock.usageFailed')}</p>}
            {usage && usage.usageCount === 0 && <p className={styles.state}>{t('instructionsPage.usage.never')}</p>}
            {usage && usage.conversations.length > 0 && (
                <ConversationList
                    items={items}
                    label={t('instructionsPage.dock.usedIn')}
                    untitled={t('memoryPage.changes.untitledConversation')}
                    deleted={t('memoryPage.changes.deletedConversation')}
                />
            )}
            {omitted > 0 && <p className={styles.panelIntro}>{t('instructionsPage.usage.showingNewest', { count: usage?.conversations.length ?? 0 })}</p>}
            {deleted > 0 && <p className={styles.panelIntro}>{t('instructionsPage.usage.deletedMore', { count: deleted })}</p>}
        </section>
    )
}
