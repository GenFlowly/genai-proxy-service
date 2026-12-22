import { AGENT_CATEGORIES, Agent, AgentCategory, agentCategory } from '../../../models/agents.models'

export type CategoryFilter = AgentCategory

export const CATEGORY_LABEL_KEYS: Record<CategoryFilter, string> = {
    CONVERSATION: 'agentsPage.categories.conversation',
    CODE: 'agentsPage.categories.code',
    MEMORY: 'agentsPage.categories.memory',
    TITLE_CREATOR: 'agentsPage.categories.titleCreator',
    INSTRUCTIONS: 'agentsPage.categories.instructions',
}

export const CATEGORY_ICONS: Record<CategoryFilter, string> = {
    CONVERSATION: '💬',
    CODE: '💻',
    MEMORY: '🧠',
    TITLE_CREATOR: '🏷️',
    INSTRUCTIONS: '📜',
}

/** Agents in [filter], for the category counts. */
export function categoryCount(agents: Agent[], filter: CategoryFilter): number {
    return agents.filter(a => agentCategory(a) === filter).length
}

/** The category a link names with `?category=`; Conversation when it names none or an unknown one. */
export function categoryFromParam(value: string | null): CategoryFilter {
    return AGENT_CATEGORIES.find(c => c === value) ?? 'CONVERSATION'
}
