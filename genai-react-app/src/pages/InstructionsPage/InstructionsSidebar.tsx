import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { CollapseStrip, MenuSearchField, PillButton, ResizableSidebar, SidebarRail, Tooltip } from '@genflowly/component-library'
import { useLayout } from '../../context/LayoutContext'
import { ICONS } from '../../constants/icons'
import { InstructionResponse } from '../../models/instruction.models'
import { SERVER_SEARCH_MIN_CHARS, useInstructionSearch } from '../../hooks/queries/useInstructionSearch'
import MobileMenuBody from '../../components/widgets/MobileMenuBody/MobileMenuBody'
import InstructionCards, { PartsView } from './InstructionCards'
import { sortedForSidebar } from './instructionLabels'
import { hostRefusalText } from '../../components/common/AccountHint/AccountHint'
import SearchNotice from '../../components/common/SearchNotice/SearchNotice'
import styles from './InstructionsPage.module.scss'

const WIDTH_STORAGE_KEY = 'instructions_sidebar_width_rem'

export interface InstructionsNavProps {
    instructions: InstructionResponse[]
    activeId: string | null
    liveName?: string
    loading: boolean
    failed: boolean
    partsView?: PartsView | null
    onOpen: (instructionId: string) => void
    onOpenParts: (view: PartsView) => void
    onNew: () => void
    onNewPart: () => void
}

/**
 * The rows for a search: below two characters the list filtered by name on
 * the device, from two on the search (newest version of each). A host that
 * refuses the search leaves the list on the device to filter.
 */
function useRows(query: string, instructions: InstructionResponse[]) {
    const trimmed = query.trim()
    const search = useInstructionSearch(trimmed, true)
    const serverSearch = trimmed.length >= SERVER_SEARCH_MIN_CHARS && hostRefusalText(search.error) === null
    const rows = useMemo(() => {
        if (!trimmed) return sortedForSidebar(instructions)
        if (!serverSearch) {
            const needle = trimmed.toLowerCase()
            return sortedForSidebar(instructions.filter(item => item.name.toLowerCase().includes(needle)))
        }
        const known = new Map(instructions.map(item => [item.id, item]))
        const seen = new Set<string>()
        return (search.data?.instructions ?? []).flatMap(found => {
            if (seen.has(found.id)) return []
            seen.add(found.id)
            return [known.get(found.id) ?? found]
        })
    }, [trimmed, serverSearch, instructions, search.data])
    return {
        rows,
        searching: trimmed !== '',
        loading: serverSearch && search.isFetching,
        failed: serverSearch && search.isError,
        notice: serverSearch && !search.isFetching ? search.data?.notice : null,
    }
}

/**
 * The Instructions page's left side: New instruction and the search field,
 * then the Instructions and Parts cards, collapsing to a rail. Only the user
 * opens or closes it.
 */
export default function InstructionsSidebar(props: InstructionsNavProps): React.ReactElement {
    const { t } = useTranslation()
    const { isInstructionsSidebarExpanded, setInstructionsSidebarExpanded, toggleInstructionsSidebar } = useLayout()
    const [query, setQuery] = useState('')
    const searchRef = useRef<HTMLDivElement>(null)
    const focusSearchOnExpand = useRef(false)
    const { rows, searching, loading, failed, notice } = useRows(query, props.instructions)

    useEffect(() => {
        if (!isInstructionsSidebarExpanded || !focusSearchOnExpand.current) return
        focusSearchOnExpand.current = false
        searchRef.current?.querySelector('input')?.focus()
    }, [isInstructionsSidebarExpanded])

    if (!isInstructionsSidebarExpanded) {
        const expand = () => setInstructionsSidebarExpanded(true)
        return (
            <SidebarRail
                side="left"
                aria-label={t('instructionsPage.title')}
                items={[
                    { id: 'new', icon: ICONS.COMPOSE, label: t('instructionsPage.newInstruction'), onClick: props.onNew, testId: 'instructions-rail-new' },
                    {
                        id: 'search',
                        icon: ICONS.SEARCH,
                        label: t('instructionsPage.search'),
                        onClick: () => {
                            focusSearchOnExpand.current = true
                            expand()
                        },
                        testId: 'instructions-rail-search',
                    },
                ]}
                tabs={[
                    { id: 'instructions', label: t('instructionsPage.cards.instructions'), onClick: expand, testId: 'instructions-rail-instructions' },
                    { id: 'parts', label: t('instructionsPage.cards.parts'), onClick: expand, testId: 'instructions-rail-parts' },
                ]}
                expandLabel={t('layout.rightSidebar.expandSidebar')}
                onExpand={toggleInstructionsSidebar}
                expandTestId="instructions-sidebar-expand"
                data-testid="instructions-sidebar-rail"
            />
        )
    }

    return (
        <ResizableSidebar
            storageKey={WIDTH_STORAGE_KEY}
            defaultWidth={240}
            minWidth={200}
            aria-label={t('instructionsPage.title')}
            data-testid="instructions-sidebar"
            handleTestId="instructions-sidebar-resize-handle"
            header={<>
                <Tooltip content={t('instructionsPage.newInstruction')} position="bottom" fullWidth className={styles.sidebarTip}>
                    <PillButton
                        label={t('instructionsPage.newInstruction')}
                        icon={ICONS.COMPOSE}
                        className={styles.newButton}
                        onClick={props.onNew}
                        data-testid="new-instruction-button"
                    />
                </Tooltip>
                <div
                    ref={searchRef}
                    className={styles.search}
                    onKeyDown={event => {
                        if (event.key === 'Escape') setQuery('')
                    }}
                >
                    <MenuSearchField
                        value={query}
                        onChange={setQuery}
                        placeholder={t('instructionsPage.search')}
                        clearLabel={t('layout.mobileMenu.clearSearch')}
                        variant="sidebar"
                        data-testid="instructions-search"
                    />
                </div>
            </>}
            footer={
                <CollapseStrip
                    direction="left"
                    label={t('layout.rightSidebar.collapseSidebar')}
                    onClick={toggleInstructionsSidebar}
                    aria-expanded={true}
                    data-testid="instructions-sidebar-collapse"
                />
            }
        >
            <SearchNotice notice={notice} />
            <InstructionCards
                instructions={rows}
                total={props.instructions.length}
                activeId={props.activeId}
                liveName={props.liveName}
                loading={props.loading || loading}
                failed={searching ? failed : props.failed}
                searching={searching}
                partsView={props.partsView}
                onOpen={props.onOpen}
                onOpenParts={props.onOpenParts}
                onNewPart={props.onNewPart}
            />
        </ResizableSidebar>
    )
}

/** The phone's L2 Menu for the page: the same cards, with the search field at the bottom. */
export function InstructionsMenuContent({ onClose, ...props }: InstructionsNavProps & { onClose: () => void }): React.ReactElement {
    const { t } = useTranslation()
    const [query, setQuery] = useState('')
    const { rows, searching, loading, failed, notice } = useRows(query, props.instructions)
    const close = <A extends unknown[]>(action: (...args: A) => void) => (...args: A) => {
        action(...args)
        onClose()
    }

    return (
        <MobileMenuBody searchValue={query} onSearchChange={setQuery} searchPlaceholder={t('instructionsPage.search')}>
            <SearchNotice notice={notice} onLeave={onClose} />
            <InstructionCards
                menu
                instructions={rows}
                total={props.instructions.length}
                activeId={props.activeId}
                liveName={props.liveName}
                loading={props.loading || loading}
                failed={searching ? failed : props.failed}
                searching={searching}
                partsView={props.partsView}
                onOpen={close(props.onOpen)}
                onOpenParts={close(props.onOpenParts)}
                onNewPart={close(props.onNewPart)}
            />
        </MobileMenuBody>
    )
}
