import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Navigate, useNavigate, useParams, useSearchParams } from 'react-router'
import { useTranslation } from 'react-i18next'
import { ConversationSubBar, PillButton, ScrollArea } from '@genflowly/component-library'
import Navbar from '../../components/navbar/Navbar'
import MobileHeader from '../../components/widgets/MobileHeader/MobileHeader'
import { ICONS } from '../../constants/icons'
import { useAuth } from '../../context/AuthContext'
import { useLayout } from '../../context/LayoutContext'
import { useDocumentTitle } from '../../hooks/useDocumentTitle'
import { useResponsiveBreakpoints } from '../../hooks/useResponsiveBreakpoints'
import { useInstructionsList } from '../../hooks/queries/useInstructionsList'
import { PartsView } from './InstructionCards'
import InstructionsSidebar, { InstructionsMenuContent, InstructionsNavProps } from './InstructionsSidebar'
import InstructionWorkspace, { InstructionView } from './InstructionWorkspace'
import { sortedForSidebar } from './instructionLabels'
import {
    INSTRUCTIONS_PATH,
    LIBRARY_PATH,
    NEW_INSTRUCTION_PATH,
    PARTS_PATH,
    SHARED_PARTS_PATH,
    instructionPath,
    lastInstruction,
    rememberInstruction,
} from './instructionPaths'
import styles from './InstructionsPage.module.scss'

/** Which of the page's routes is on screen. */
export type InstructionsPageView = 'root' | 'new' | InstructionView | 'parts' | 'library' | 'part'

const versionParam = (value: string | null): number | null => {
    const number = Number(value)
    return value && Number.isInteger(number) && number > 0 ? number : null
}

/**
 * The Instructions page, on the chat page's frame: the sidebar with every
 * instruction and the Parts lists, the main panel with the sheet, and the
 * dock. `/instructions` opens the last instruction opened here, else the
 * newest, else an empty sheet.
 */
export default function InstructionsPage({ view = 'root' }: { view?: InstructionsPageView }): React.ReactElement {
    const { t } = useTranslation()
    const navigate = useNavigate()
    const { instructionId: routeId } = useParams<{ instructionId: string }>()
    const [params] = useSearchParams()
    const { isNarrow } = useResponsiveBreakpoints()
    const { setLeftSidebarExpanded } = useLayout()
    const {
        customerInstructions, isInstructionsLoaded, isAuthenticated, loginWithRedirect, refreshInstructions, customerId,
    } = useAuth()
    const listQuery = useInstructionsList()
    const instructions = customerInstructions
    const listReady = listQuery.isSuccess || isInstructionsLoaded
    const listFailed = listQuery.isError && instructions.length === 0

    const isInstructionView = view === 'sheet' || view === 'history' || view === 'usage'
    const instructionId = isInstructionView ? routeId ?? null : null
    const instruction = useMemo(
        () => (instructionId ? instructions.find(item => item.id === instructionId) : undefined),
        [instructions, instructionId],
    )
    const notFound = !!instructionId && listReady && !instruction
    const shownVersion = view === 'sheet' ? versionParam(params.get('version')) : null
    const restoreFrom = view === 'sheet' ? versionParam(params.get('restore')) : null
    const addPartId = view === 'sheet' || view === 'new' ? params.get('addPart') : null
    const pinParam = params.get('pin')
    const addPart = useMemo(
        () => (addPartId ? { partId: addPartId, version: versionParam(pinParam) } : null),
        [addPartId, pinParam],
    )
    const partsView: PartsView | null = view === 'library' ? 'library' : view === 'parts' ? (params.get('scope') === 'shared' ? 'shared' : 'mine') : null

    // A visitor with no session sees what's public; the list route answers them too.
    useEffect(() => {
        if (!isAuthenticated) refreshInstructions()
    }, [isAuthenticated, refreshInstructions])

    useEffect(() => {
        if ((view === 'new' || notFound) && listReady && !isAuthenticated) {
            loginWithRedirect({ appState: { returnTo: window.location.pathname } })
        }
    }, [view, notFound, listReady, isAuthenticated, loginWithRedirect])

    useEffect(() => {
        if (instruction) rememberInstruction(customerId, instruction.id)
    }, [instruction, customerId])

    // A new sheet keeps its workspace when its first save gives it an id.
    const [newSession, setNewSession] = useState(0)
    const aliases = useRef(new Map<string, string>())
    const [reloads, setReloads] = useState(0)
    const workspaceKey = `${instructionId ? aliases.current.get(instructionId) ?? instructionId : `new-${newSession}`}:${reloads}`

    const [liveName, setLiveName] = useState<string | undefined>(undefined)
    useEffect(() => setLiveName(undefined), [workspaceKey])

    const startNew = useCallback(() => {
        setNewSession(session => session + 1)
        navigate(NEW_INSTRUCTION_PATH)
    }, [navigate])

    const openInstruction = useCallback((id: string) => navigate(instructionPath(id)), [navigate])

    const workspaceKeyRef = useRef(workspaceKey)
    workspaceKeyRef.current = workspaceKey
    const created = useCallback((id: string) => {
        aliases.current.set(id, workspaceKeyRef.current.replace(/:\d+$/, ''))
        navigate(instructionPath(id), { replace: true })
    }, [navigate])

    const addPartDone = useCallback(() => {
        navigate(instructionId ? instructionPath(instructionId) : NEW_INSTRUCTION_PATH, { replace: true })
    }, [navigate, instructionId])
    const openParts = useCallback((target: PartsView) => {
        navigate(target === 'library' ? LIBRARY_PATH : target === 'shared' ? SHARED_PARTS_PATH : PARTS_PATH)
    }, [navigate])

    const displayName = (liveName ?? instruction?.name ?? '').trim()
    const title = view === 'new' ? displayName || t('instructionsPage.newInstruction')
        : instruction ? displayName || t('instructionsPage.untitled')
            : partsView ? t(`instructionsPage.parts.${partsView}`) : t('instructionsPage.title')
    useDocumentTitle(title === t('instructionsPage.title') ? [title] : [title, t('instructionsPage.title')])

    if (view === 'root') {
        if (!listReady && instructions.length === 0) return <InstructionsFrame title={title} />
        const remembered = lastInstruction(customerId)
        const target = instructions.find(item => item.id === remembered) ?? sortedForSidebar(instructions)[0]
        return <Navigate to={target ? instructionPath(target.id) : NEW_INSTRUCTION_PATH} replace />
    }

    const nav: InstructionsNavProps = {
        instructions,
        activeId: instructionId,
        liveName,
        loading: !listReady,
        failed: listFailed,
        partsView,
        onOpen: openInstruction,
        onOpenParts: openParts,
        onNew: startNew,
    }

    let main: React.ReactNode
    if (partsView || view === 'part') {
        main = <PartsPanel title={title} />
    } else if (notFound) {
        main = <NotFoundPanel title={title} />
    } else if (instructionId && !instruction) {
        main = <LoadingPanel title={title} />
    } else {
        main = (
            <InstructionWorkspace
                key={workspaceKey}
                view={view === 'new' ? 'sheet' : (view as InstructionView)}
                instructionId={instructionId}
                instruction={instruction}
                shownVersion={shownVersion}
                restoreFrom={restoreFrom}
                narrow={isNarrow}
                instructions={instructions}
                onLiveName={setLiveName}
                onRestored={() => setReloads(count => count + 1)}
                onCreated={created}
                addPart={addPart}
                onAddPartDone={addPartDone}
            />
        )
    }

    return (
        <InstructionsFrame
            title={title}
            menuContent={<InstructionsMenuContent {...nav} onClose={() => setLeftSidebarExpanded(false)} />}
            onNew={startNew}
            sidebar={<InstructionsSidebar {...nav} />}
        >
            {main}
        </InstructionsFrame>
    )
}

/** The page's chrome: the navbar or the phone header, then the canvas row. */
function InstructionsFrame({ title, sidebar, menuContent, onNew, children }: {
    title: string
    sidebar?: React.ReactNode
    menuContent?: React.ReactNode
    onNew?: () => void
    children?: React.ReactNode
}): React.ReactElement {
    const { t } = useTranslation()
    const { isNarrow } = useResponsiveBreakpoints()
    const { setLeftSidebarExpanded } = useLayout()
    return (
        <div className={styles.page} data-testid="instructions-page">
            {isNarrow ? (
                <MobileHeader
                    title={title}
                    menuTitle={t('instructionsPage.title')}
                    menuAction={onNew ? {
                        label: t('instructionsPage.newInstruction'),
                        icon: ICONS.COMPOSE,
                        onClick: () => {
                            setLeftSidebarExpanded(false)
                            onNew()
                        },
                        'data-testid': 'menu-new-instruction-button',
                    } : undefined}
                    menuContent={menuContent}
                />
            ) : (
                <Navbar />
            )}
            <div className={`${styles.layout} ${isNarrow ? styles.layoutNarrow : ''}`}>
                {!isNarrow && sidebar}
                {children}
            </div>
        </div>
    )
}

/**
 * The editor's old address: the sheet is the editor now. `?version=N`, which
 * put version N into the draft, restores it on the sheet.
 */
export function InstructionEditRedirect(): React.ReactElement {
    const { instructionId } = useParams<{ instructionId: string }>()
    const [params] = useSearchParams()
    const version = versionParam(params.get('version'))
    return <Navigate to={instructionPath(instructionId ?? '', '', version ? { restore: String(version) } : {})} replace />
}

const noop = () => {}

function PanelShell({ title, children, testId }: { title: string; children?: React.ReactNode; testId: string }) {
    return (
        <main className={styles.main} data-testid={testId}>
            <div className={styles.subBar}>
                <ConversationSubBar title={title} items={[]} onSelectItem={noop} data-testid="instruction-sub-bar" />
            </div>
            <ScrollArea className={styles.scroll}>
                <section className={styles.panelContent}>{children}</section>
            </ScrollArea>
        </main>
    )
}

/** The Parts lists and a part's page (UA-536 fills them in). */
function PartsPanel({ title }: { title: string }) {
    const { t } = useTranslation()
    return <PanelShell title={t('instructionsPage.crumb', { name: title })} testId="parts-panel" />
}

function LoadingPanel({ title }: { title: string }) {
    const { t } = useTranslation()
    return (
        <PanelShell title={t('instructionsPage.title')} testId="instruction-loading">
            <p className={styles.state} aria-label={title}>{t('instructionsPage.loading')}</p>
        </PanelShell>
    )
}

function NotFoundPanel({ title }: { title: string }) {
    const { t } = useTranslation()
    const navigate = useNavigate()
    return (
        <PanelShell title={title} testId="instruction-not-found">
            <p className={styles.state}>{t('instructionsPage.notFound')}</p>
            <PillButton variant="secondary" label={t('instructionsPage.backToList')} onClick={() => navigate(INSTRUCTIONS_PATH)} />
        </PanelShell>
    )
}
