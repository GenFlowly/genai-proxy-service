/**
 * Where a conversation or project lives: Chat, or Build (the Mac app's page for
 * Code agents). Lowercase on the wire; a row without one is in chat.
 */
export type Space = 'chat' | 'build';

export interface ConversationSummary {
    conversationId: string;
    title: string | null;
    createdAt: string | null;
    updatedAt: string | null;
    pinnedAt?: string | null;
    vendors?: string[];
    // Project association; absent until the backend ships projects. The
    // history panel groups conversations carrying these under a Projects
    // section and hides that section while no conversation has one.
    projectId?: string | null;
    projectName?: string | null;
    // Conversation this one was forked from; the history panel nests forks
    // under their parent (when the parent is visible in the same section).
    parentConversationId?: string | null;
    // A reply arrived after the owner last read it: the row shows a dot.
    unread?: boolean;
    space?: Space;
}

/** POST /conversation/fork — the newly created forked conversation. */
export interface ForkConversationResponse {
    conversationId: string;
    title: string;
    parentConversationId: string;
    projectId?: string | null;
    pinnedAt?: string | null;
    createdAt?: string | null;
    updatedAt?: string | null;
}

export interface GetCustomerConversationsResponse {
    conversations: ConversationSummary[];
    lastEvaluatedKey: string | null;
}

export interface GetPinnedConversationsResponse {
    conversations: ConversationSummary[];
    // Cursor for the next page of pins; null or absent when they fit in one
    lastEvaluatedKey?: string | null;
}

export interface Project {
    projectId: string;
    name: string;
    createdAt: string;
    updatedAt: string;
    space?: Space;
}

export interface GetProjectsResponse {
    projects: Project[];
}
