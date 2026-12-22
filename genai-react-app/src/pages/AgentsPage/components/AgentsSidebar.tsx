import React from 'react'
import { useTranslation } from 'react-i18next'
import {
    CollapseStrip,
    Icon,
    MenuSearchField,
    PillButton,
    ResizableSidebar,
    SidebarRail,
    SidebarStack,
    SidebarWidget,
} from '@genflowly/component-library'
import type { SidebarListGroup } from '@genflowly/component-library'
import { AGENT_CATEGORIES, Agent } from '../../../models/agents.models'
import { ICONS } from '../../../constants/icons'
import { CATEGORY_LABEL_KEYS, CategoryFilter, categoryCount } from './AgentsCategoryNav'
import styles from './AgentsSidebar.module.scss'

export type AgentsShowFilter = 'all' | 'mine' | 'system' | 'templates'

const SHOW_FILTERS: { id: AgentsShowFilter; labelKey: string }[] = [
    { id: 'all', labelKey: 'agentsPage.filters.allAgents' },
    { id: 'mine', labelKey: 'agentsPage.filters.createdByMe' },
    { id: 'system', labelKey: 'agentsPage.filters.systemAgents' },
    { id: 'templates', labelKey: 'agentsPage.filters.templates' },
]

const CATEGORY_SVG: Record<CategoryFilter, string> = {
    CONVERSATION: ICONS.CHAT_BUBBLE,
    CODE: ICONS.CODE,
    MEMORY: ICONS.BRAIN,
    TITLE_CREATOR: ICONS.TAG,
    INSTRUCTIONS: ICONS.DOCUMENT_TEXT,
}

/** Whether [agent] passes a Show filter. */
export function passesShow(agent: Agent, show: AgentsShowFilter): boolean {
    switch (show) {
        case 'mine': return !agent.isSystem
        case 'system': return !!agent.isSystem && !agent.isTemplate
        case 'templates': return !!agent.isTemplate
        default: return true
    }
}

interface AgentsSidebarProps {
    agents: Agent[]
    /** graphId → the app actions the agent serves, for "Used for". */
    usedForByAgent: Map<string, string[]>
    loading: boolean
    expanded: boolean
    onExpandedChange: (expanded: boolean) => void
    category: CategoryFilter
    onCategoryChange: (category: CategoryFilter) => void
    show: AgentsShowFilter
    onShowChange: (show: AgentsShowFilter) => void
    query: string
    onQueryChange: (query: string) => void
    /** Picks an agent from "Used for": its category, then its tile. */
    onAgentSelect: (agent: Agent) => void
    /** Absent where the editor can't open (small screens). */
    onCreate?: () => void
}

/**
 * The Agents page's left side: Create agent and the search field, then the
 * Categories, Show and Used for cards, collapsing to a 28px rail.
 */
export default function AgentsSidebar({
    agents,
    usedForByAgent,
    loading,
    expanded,
    onExpandedChange,
    category,
    onCategoryChange,
    show,
    onShowChange,
    query,
    onQueryChange,
    onAgentSelect,
    onCreate,
}: AgentsSidebarProps): React.ReactElement {
    const { t } = useTranslation()

    if (!expanded) {
        return (
            <SidebarRail
                side="left"
                aria-label={t('agentsPage.agentsPage.sidebarLabel')}
                items={[
                    ...(onCreate ? [{ id: 'create', icon: ICONS.COMPOSE, label: t('agentsPage.agentsPage.createAgent'), onClick: onCreate, testId: 'agents-rail-create' }] : []),
                    { id: 'search', icon: ICONS.SEARCH, label: t('agentsPage.agentsPage.searchPlaceholder'), onClick: () => onExpandedChange(true), testId: 'agents-rail-search' },
                ]}
                expandLabel={t('agentsPage.agentsPage.expandSidebar')}
                onExpand={() => onExpandedChange(true)}
                expandTestId="agents-sidebar-expand"
                data-testid="agents-sidebar-rail"
            />
        )
    }

    const list = (group: SidebarListGroup, testId: string, ariaLabel: string) => ({
        groups: [group],
        isLoading: loading,
        hasError: false,
        errorText: '',
        emptyText: '',
        listAriaLabel: ariaLabel,
        'data-testid': testId,
    })

    const categories: SidebarListGroup = {
        id: 'categories',
        label: t('agentsPage.categories.sectionLabel'),
        collapsible: true,
        defaultExpanded: true,
        items: (AGENT_CATEGORIES as CategoryFilter[]).map(filter => ({
            id: filter,
            label: (
                <span className={styles.item}>
                    <Icon src={CATEGORY_SVG[filter]} size={14} />
                    <span className={styles.itemLabel}>{t(CATEGORY_LABEL_KEYS[filter])}</span>
                    <span className={styles.count}>{categoryCount(agents, filter)}</span>
                </span>
            ),
            isActive: category === filter,
            ariaCurrent: 'true' as const,
            onSelect: () => onCategoryChange(filter),
            testId: `agents-category-${filter.toLowerCase()}`,
        })),
    }

    const showGroup: SidebarListGroup = {
        id: 'show',
        label: t('agentsPage.agentsPage.showTitle'),
        collapsible: true,
        defaultExpanded: true,
        items: SHOW_FILTERS.map(filter => ({
            id: filter.id,
            label: t(filter.labelKey),
            isActive: show === filter.id,
            ariaCurrent: 'true' as const,
            onSelect: () => onShowChange(filter.id),
            testId: `agents-show-${filter.id}`,
        })),
    }

    const usedFor = agents.filter(a => usedForByAgent.has(a.graphId))
    const usedForGroup: SidebarListGroup = {
        id: 'used-for',
        label: t('agentsPage.agentsPage.usedForTitle'),
        collapsible: true,
        defaultExpanded: true,
        icon: <Icon src={ICONS.USER_ROLE} size={14} />,
        items: usedFor.map(agent => ({
            id: agent.graphId,
            label: agent.name,
            details: (usedForByAgent.get(agent.graphId) ?? [])
                .map(type => t(`agentsPage.usedFor.${type}`, { defaultValue: type.toLowerCase().replace(/_/g, ' ') }))
                .join(', '),
            onSelect: () => onAgentSelect(agent),
            testId: `agents-used-for-${agent.graphId}`,
        })),
    }

    return (
        <ResizableSidebar
            storageKey="agentsSidebarWidth"
            defaultWidth={240}
            minWidth={200}
            maxWidth={320}
            aria-label={t('agentsPage.agentsPage.sidebarLabel')}
            data-testid="agents-category-sidebar"
            header={<>
                {onCreate && (
                    <PillButton
                        label={t('agentsPage.agentsPage.createAgent')}
                        icon={ICONS.COMPOSE}
                        variant="primary"
                        className={styles.create}
                        onClick={onCreate}
                        data-testid="create-agent-button"
                    />
                )}
                <div className={styles.search}>
                    <MenuSearchField
                        value={query}
                        onChange={onQueryChange}
                        placeholder={t('agentsPage.agentsPage.searchPlaceholder')}
                        clearLabel={t('agentsPage.agentsPage.clearSearch')}
                        variant="sidebar"
                        data-testid="agents-search"
                    />
                </div>
            </>}
            footer={
                <CollapseStrip
                    direction="left"
                    label={t('agentsPage.agentsPage.collapseSidebar')}
                    onClick={() => onExpandedChange(false)}
                    aria-expanded={true}
                    data-testid="agents-sidebar-collapse"
                />
            }
        >
            <SidebarStack data-testid="agents-sidebar-cards">
                <SidebarWidget
                    variant="directory"
                    list={list(categories, 'agents-category-panel', t('agentsPage.categories.navAriaLabel'))}
                />
                <SidebarWidget
                    variant="directory"
                    list={list(showGroup, 'agents-show-panel', t('agentsPage.agentsPage.showTitle'))}
                />
                {usedFor.length > 0 && (
                    <SidebarWidget
                        variant="directory"
                        list={list(usedForGroup, 'agents-used-for-panel', t('agentsPage.agentsPage.usedForTitle'))}
                    />
                )}
            </SidebarStack>
        </ResizableSidebar>
    )
}
