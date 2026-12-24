import React, { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { Icon, SidebarWidget } from '@genflowly/component-library'
import { ICONS } from '../../constants/icons'
import type { SidebarListGroup } from '@genflowly/component-library'
import { InstructionResponse } from '../../models/instruction.models'
import { useCustomerAgents } from '../../hooks/queries/useCustomerAgents'
import { usePartsList, PARTS_PAGE } from '../../hooks/queries/useParts'
import { useAuth } from '../../context/AuthContext'
import { agentCountsByInstruction, rowDetail } from './instructionLabels'
import { useAccountHint } from '../../components/common/AccountHint/AccountHint'
import styles from './InstructionsPage.module.scss'

/** Which Parts row is open, when a parts page is on screen. */
export type PartsView = 'mine' | 'shared' | 'library'

export interface InstructionCardsProps {
    /** The rows, in order: the list or the search's matches. */
    instructions: InstructionResponse[]
    /** All of the customer's instructions, for the card's count. */
    total: number
    activeId: string | null
    /** The open instruction's name as its draft has it, ahead of the list. */
    liveName?: string
    loading: boolean
    failed: boolean
    searching: boolean
    partsView?: PartsView | null
    onOpen: (instructionId: string) => void
    onOpenParts: (view: PartsView) => void
    onNewPart: () => void
    /** The phone's L2 Menu: finger-sized rows and collapsible headings. */
    menu?: boolean
}

const partCount = (data: { parts: unknown[]; nextCursor?: string | null } | undefined): string | null =>
    data?.parts.length ? `${data.parts.length}${data.nextCursor && data.parts.length >= PARTS_PAGE ? '+' : ''}` : null

/**
 * The Instructions page's two cards: every instruction with how it's used,
 * and the Parts lists (Mine, Shared with me, Library).
 */
export default function InstructionCards({
    instructions, total, activeId, liveName, loading, failed, searching, partsView, onOpen, onOpenParts, onNewPart, menu = false,
}: InstructionCardsProps): React.ReactElement {
    const { t } = useTranslation()
    const { isAuthenticated } = useAuth()
    const agents = useCustomerAgents()
    const counts = useMemo(() => agentCountsByInstruction(agents.data?.agents), [agents.data])
    const { hint, local } = useAccountHint()
    const mine = usePartsList('mine', isAuthenticated)
    const shared = usePartsList('shared', isAuthenticated && !hint)
    const accountOnly = hint ? t(local ? 'instructionsPage.host.signIn' : 'instructionsPage.host.offline') : null

    const row = (label: React.ReactNode, detail: string | null, muted = false) => (
        <span className={styles.row}>
            <span className={`${styles.rowLabel} ${muted ? styles.rowLabelMuted : ''}`}>{label}</span>
            {detail ? <span className={styles.rowDetail}>{detail}</span> : null}
        </span>
    )

    const items: SidebarListGroup['items'] = instructions.map(instruction => {
        const name = (instruction.id === activeId && liveName !== undefined ? liveName : instruction.name).trim()
        return {
            id: instruction.id,
            label: row(name || t('instructionsPage.untitled'), rowDetail(t, instruction, counts.get(instruction.id) ?? 0), !name),
            isActive: instruction.id === activeId,
            ariaCurrent: 'page' as const,
            onSelect: () => onOpen(instruction.id),
            testId: `instruction-row-${instruction.id}`,
        }
    })

    const partRows: SidebarListGroup['items'] = [
        { id: 'mine', label: row(t('instructionsPage.cards.mine'), partCount(mine.data)), view: 'mine' as const },
        { id: 'shared', label: row(t('instructionsPage.cards.shared'), accountOnly ?? partCount(shared.data)), view: 'shared' as const },
        { id: 'library', label: row(t('instructionsPage.cards.library'), accountOnly ?? t('instructionsPage.cards.libraryDetail')), view: 'library' as const },
    ].map(({ view, ...item }) => ({
        ...item,
        isActive: partsView === view,
        ariaCurrent: 'page' as const,
        onSelect: () => onOpenParts(view),
        testId: `parts-row-${view}`,
    }))
    partRows.push({
        id: 'new-part',
        label: (
            <span className={styles.row}>
                <Icon src={ICONS.PLUS} size={14} aria-hidden={true} className={styles.rowIcon} />
                <span className={styles.rowLabel}>{t('instructionsPage.part.newPart')}</span>
            </span>
        ),
        onSelect: onNewPart,
        testId: 'parts-row-new',
    })

    const group = (id: string, label: string, rows: SidebarListGroup['items']): SidebarListGroup[] =>
        menu
            ? [{ id, label, collapsible: true, defaultExpanded: true, testId: `${id}-heading`, groups: [{ id: `${id}-rows`, label: '', items: rows }] }]
            : [{ id, label: '', items: rows }]

    return (
        <>
            <SidebarWidget
                variant="directory"
                fill
                title={menu ? undefined : total > 0 ? t('instructionsPage.cards.instructionsCount', { count: total }) : t('instructionsPage.cards.instructions')}
                touch={menu}
                data-testid={menu ? 'instructions-card-menu' : 'instructions-card'}
                list={{
                    groups: items.length > 0 ? group('instructions', t('instructionsPage.cards.instructions'), items) : [],
                    isLoading: loading && items.length === 0,
                    hasError: failed && items.length === 0,
                    errorText: t(searching ? 'instructionsPage.searchFailed' : 'instructionsPage.cards.loadFailed'),
                    emptyText: t(searching ? 'instructionsPage.cards.noMatches' : 'instructionsPage.cards.noInstructions'),
                    listAriaLabel: t('instructionsPage.cards.instructions'),
                    'data-testid': 'instructions-list',
                }}
            />
            {isAuthenticated && (
                <SidebarWidget
                    variant="directory"
                    title={menu ? undefined : t('instructionsPage.cards.parts')}
                    touch={menu}
                    data-testid={menu ? 'parts-card-menu' : 'parts-card'}
                    list={{
                        groups: group('parts', t('instructionsPage.cards.parts'), partRows),
                        isLoading: false,
                        hasError: false,
                        errorText: '',
                        emptyText: '',
                        listAriaLabel: t('instructionsPage.cards.parts'),
                        'data-testid': 'parts-list',
                    }}
                />
            )}
        </>
    )
}
