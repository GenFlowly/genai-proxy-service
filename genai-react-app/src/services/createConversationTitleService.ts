import { HttpMethod } from "../constants/http";
import { endpoints } from "../config/endpoints";
import { fetchWithRetry } from "../utils/apiUtils";
import { CreateConversationTitleRequest, CreateConversationTitleResponse } from "../models/createConversationTitle.models";
import { serverMessageErrorFrom } from "../utils/serverMessage";

export const createConversationTitle = async (
    token: string,
    request: CreateConversationTitleRequest
): Promise<CreateConversationTitleResponse> => {
    const response = await fetchWithRetry(endpoints.createConversationTitle, {
        method: HttpMethod.POST,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(request),
        background: true,
    });

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Failed to create conversation title');
    }

    return response.json();
};
