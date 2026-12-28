import { HttpMethod } from '../constants/http';
import { endpoints } from '../config/endpoints';
import { fetchWithRetry } from '../utils/apiUtils';
import { queryClient } from '../queryClient';
import { MEMORIES_QUERY_KEY, PROJECTS_QUERY_KEY } from '../hooks/queries/queryKeys';
import {
    patchHistoryCache,
    withoutProject,
    withRenamedProject,
} from '../components/widgets/ConversationHistoryWidget/historyCache';
import {
    ForkConversationResponse,
    GetCustomerConversationsResponse,
    GetPinnedConversationsResponse,
    GetProjectsResponse,
    Project,
    Space,
} from '../models/conversationHistory.models';
import { serverMessageErrorFrom } from '../utils/serverMessage'
import { startChange } from '../utils/changeOrder'

// Every listing names its space, Chat's too: nothing depends on the server's default.

export const getCustomerConversations = async (
    token: string,
    pageSize: number = 10,
    lastEvaluatedKey?: string | null,
    space: Space = 'chat'
): Promise<GetCustomerConversationsResponse> => {
    const params = new URLSearchParams({ pageSize: String(pageSize), space });
    if (lastEvaluatedKey) {
        params.set('lastEvaluatedKey', lastEvaluatedKey);
    }

    const response = await fetchWithRetry(
        `${endpoints.getCustomerConversations}?${params.toString()}`,
        {
            method: HttpMethod.GET,
            headers: {
                Authorization: `Bearer ${token}`,
            },
        }
    );

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Failed to fetch conversations');
    }

    return response.json();
};

/**
 * One page of a project's conversations, most recently updated first —
 * served by the sparse projectIndex GSI, so a project's full membership is
 * readable without touching the recents/pinned lists. A page can come back
 * shorter than pageSize (the server drops archived members after the index
 * read); follow lastEvaluatedKey, not the page length.
 */
export const getProjectConversations = async (
    token: string,
    projectId: string,
    pageSize: number = 50,
    lastEvaluatedKey?: string | null,
    space: Space = 'chat'
): Promise<GetCustomerConversationsResponse> => {
    const params = new URLSearchParams({ projectId, pageSize: String(pageSize), space });
    if (lastEvaluatedKey) {
        params.set('lastEvaluatedKey', lastEvaluatedKey);
    }

    const response = await fetchWithRetry(
        `${endpoints.getProjectConversations}?${params.toString()}`,
        {
            method: HttpMethod.GET,
            headers: {
                Authorization: `Bearer ${token}`,
            },
        }
    );

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Failed to fetch project conversations');
    }

    return response.json();
};

/**
 * One page of the customer's pinned conversations, most recently pinned
 * first. The server pages at 50; follow lastEvaluatedKey for the rest.
 */
export const getPinnedConversations = async (
    token: string,
    space: Space = 'chat',
    lastEvaluatedKey?: string | null
): Promise<GetPinnedConversationsResponse> => {
    const params = new URLSearchParams({ space });
    if (lastEvaluatedKey) {
        params.set('lastEvaluatedKey', lastEvaluatedKey);
    }
    const response = await fetchWithRetry(`${endpoints.getPinnedConversations}?${params.toString()}`, {
        method: HttpMethod.GET,
        headers: {
            Authorization: `Bearer ${token}`,
        },
    });

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Failed to fetch pinned conversations');
    }

    return response.json();
};

export const pinConversation = async (
    token: string,
    conversationId: string
): Promise<void> => {
    const response = await fetchWithRetry(
        endpoints.pinConversation(conversationId),
        {
            method: HttpMethod.POST,
            safeToRepeat: 'pin',
            changes: startChange(`pin:${conversationId}`),
            headers: {
                Authorization: `Bearer ${token}`,
            },
        }
    );

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Failed to pin conversation');
    }
};

/** Clears the conversation's unread dot: its owner has seen its latest reply. */
export const markConversationRead = async (
    token: string,
    conversationId: string
): Promise<void> => {
    const response = await fetchWithRetry(
        endpoints.markConversationRead(conversationId),
        {
            method: HttpMethod.POST,
            safeToRepeat: 'read-mark',
            background: true,
            headers: {
                Authorization: `Bearer ${token}`,
            },
        }
    );

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Failed to mark conversation read');
    }
};

export const unpinConversation = async (
    token: string,
    conversationId: string
): Promise<void> => {
    const response = await fetchWithRetry(
        endpoints.unpinConversation(conversationId),
        {
            method: HttpMethod.POST,
            safeToRepeat: 'pin',
            changes: startChange(`pin:${conversationId}`),
            headers: {
                Authorization: `Bearer ${token}`,
            },
        }
    );

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Failed to unpin conversation');
    }
};

export const forkConversation = async (
    token: string,
    conversationId: string,
    messageId: string
): Promise<ForkConversationResponse> => {
    const response = await fetchWithRetry(
        endpoints.forkConversation(conversationId, messageId),
        {
            method: HttpMethod.POST,
            headers: {
                Authorization: `Bearer ${token}`,
            },
        }
    );

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Failed to fork conversation');
    }

    return response.json();
};

export const getProjects = async (token: string, space: Space = 'chat'): Promise<GetProjectsResponse> => {
    const params = new URLSearchParams({ space });
    const response = await fetchWithRetry(`${endpoints.getProjects}?${params.toString()}`, {
        method: HttpMethod.GET,
        headers: {
            Authorization: `Bearer ${token}`,
        },
    });

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Failed to fetch projects');
    }

    return response.json();
};

/** A new project in the space; its conversations can only be from that space. */
export const createProject = async (
    token: string,
    name: string,
    space: Space = 'chat'
): Promise<Project> => {
    const response = await fetchWithRetry(endpoints.createProject, {
        method: HttpMethod.POST,
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name, space }),
    });

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Failed to create project');
    }

    return response.json();
};

/**
 * Renames the project. The server trims the name (1 to 100 characters); the
 * trimmed name goes into every cached copy of the project and of its
 * conversations' summaries.
 */
export const renameProject = async (
    token: string,
    projectId: string,
    name: string
): Promise<void> => {
    const response = await fetchWithRetry(endpoints.renameProject(projectId), {
        method: HttpMethod.POST,
        safeToRepeat: 'project-name',
        changes: startChange(`project-name:${projectId}`),
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name }),
    });

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Failed to rename project');
    }

    const trimmed = name.trim();
    patchHistoryCache(state => withRenamedProject(state, projectId, trimmed));
    queryClient.setQueriesData<Project[]>(
        { queryKey: [PROJECTS_QUERY_KEY] },
        (old: Project[] | undefined) => old?.map(p => (p.projectId === projectId ? { ...p, name: trimmed } : p))
    );
};

/**
 * Deletes the project. Its conversations stay and return to the global
 * history; memories that belonged only to this project are deleted with it,
 * so the memory lists are refetched. A project that is already gone counts
 * as deleted.
 */
export const deleteProject = async (
    token: string,
    projectId: string
): Promise<void> => {
    const response = await fetchWithRetry(endpoints.deleteProject(projectId), {
        method: HttpMethod.DELETE,
        headers: {
            Authorization: `Bearer ${token}`,
        },
    });

    if (!response.ok && response.status !== 404) {
        throw await serverMessageErrorFrom(response, 'Failed to delete project');
    }

    patchHistoryCache(state => withoutProject(state, projectId));
    queryClient.setQueriesData<Project[]>(
        { queryKey: [PROJECTS_QUERY_KEY] },
        (old: Project[] | undefined) => old?.filter(p => p.projectId !== projectId)
    );
    void queryClient.invalidateQueries({ queryKey: [MEMORIES_QUERY_KEY] });
};

export const assignConversationToProject = async (
    token: string,
    conversationId: string,
    projectId: string
): Promise<void> => {
    const response = await fetchWithRetry(
        endpoints.assignConversationProject(conversationId, projectId),
        {
            method: HttpMethod.POST,
            safeToRepeat: 'chat-project',
            changes: startChange(`chat-project:${conversationId}`),
            headers: {
                Authorization: `Bearer ${token}`,
            },
        }
    );

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Failed to assign conversation to project');
    }
};

export const unassignConversationFromProject = async (
    token: string,
    conversationId: string
): Promise<void> => {
    const response = await fetchWithRetry(
        endpoints.unassignConversationProject(conversationId),
        {
            method: HttpMethod.POST,
            safeToRepeat: 'chat-project',
            changes: startChange(`chat-project:${conversationId}`),
            headers: {
                Authorization: `Bearer ${token}`,
            },
        }
    );

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Failed to unassign conversation from project');
    }
};

/** Permanently deletes the conversation, everywhere it is stored. */
export const deleteConversation = async (
    token: string,
    conversationId: string
): Promise<void> => {
    const response = await fetchWithRetry(
        endpoints.deleteConversation(conversationId),
        {
            method: HttpMethod.DELETE,
            headers: {
                Authorization: `Bearer ${token}`,
            },
        }
    );

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Failed to delete conversation');
    }
};
