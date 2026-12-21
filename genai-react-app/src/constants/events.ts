import type { Space } from '../models/conversationHistory.models';

/**
 * Window-level custom events bridging contexts and component-local state.
 *
 * The history sidebar owns its conversation list in component-local state
 * (fetched on mount), so actions performed elsewhere that must appear in the
 * list immediately — like forking a conversation — announce themselves here.
 */

/** detail: ForkConversationResponse — a conversation was just forked. */
export const CONVERSATION_FORKED_EVENT = 'genflowly:conversation-forked';

/**
 * detail: ConversationListChange, optional — conversations of a space changed
 * from outside its list (a reply ended); without a space, e.g. blocking someone
 * removed what they shared, every list refreshes.
 */
export const CONVERSATION_LIST_CHANGED_EVENT = 'genflowly:conversation-list-changed';

export interface ConversationListChange {
    space?: Space;
}
