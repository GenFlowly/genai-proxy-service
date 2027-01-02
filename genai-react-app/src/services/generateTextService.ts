import { HttpMethod } from "../constants/http";
import { endpoints } from "../config/endpoints";
import {
    GenerateTextRequest,
    GenerateTextResponse
} from "../models/generateText.models";

import { fetchWithRetry } from "../utils/apiUtils";
import { repeatsOfTurn } from "./generateTextStreamService";
import { serverMessageErrorFrom } from "../utils/serverMessage";

export async function generateText(
    token: string,
    request: GenerateTextRequest
): Promise<any> {
    const response = await fetchWithRetry(endpoints.generateText, {
        method: HttpMethod.POST,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(request),
        ...repeatsOfTurn(endpoints.generateText, request),
    })

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Text generation failed')
    }

    return (await response.json()) as GenerateTextResponse
}

