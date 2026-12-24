import { HttpMethod } from "../constants/http";
import { endpoints } from "../config/endpoints";
import { fetchWithRetry } from "../utils/apiUtils";
import { serverMessageErrorFrom } from "../utils/serverMessage";

/** One step's whole texts, as the reply's thinking panel shows them in full. */
export interface StepTexts {
    system?: string;
    prompt?: string;
    response?: string;
}

/**
 * The whole texts of a reply's steps, by step id. Only the reply's author
 * gets them: null on 404 (no texts, or not their reply).
 */
export async function getActivityDetail(
    token: string,
    conversationId: string,
    messageId: string
): Promise<Record<string, StepTexts> | null> {
    const response = await fetchWithRetry(endpoints.activityDetail(conversationId, messageId), {
        method: HttpMethod.GET,
        headers: {
            'Authorization': `Bearer ${token}`,
        },
    });
    if (response.status === 404) return null;
    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Failed to fetch activity detail');
    }
    const data = await response.json();
    return data && typeof data.steps === 'object' && data.steps !== null ? data.steps : null;
}
