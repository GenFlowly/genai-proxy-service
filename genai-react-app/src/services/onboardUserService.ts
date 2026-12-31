import { User } from '../types/auth.types'
import { endpoints } from '../config/endpoints'
import { HttpMethod } from '../constants/http'
import { OnboardCustomerResponse } from '../models/onboardUser.models'
import { fetchWithRetry } from "../utils/apiUtils";
import { serverMessageErrorFrom } from "../utils/serverMessage";
import { learnAccountKeys, listKeys } from "./keyChanges";

const CLIENT_IDENTIFIER = 'REACT_APP'

export async function onboardCustomer(
    user: User,
    token: string
): Promise<OnboardCustomerResponse> {
    return listKeys(() => askOnboard(user, token), learnAccountKeys)
}

async function askOnboard(user: User, token: string): Promise<OnboardCustomerResponse> {
    const response = await fetchWithRetry(endpoints.onboardCustomer, {
        method: HttpMethod.POST,
        safeToRepeat: 'sign-in',
        // Background sync — fail fast instead of a long backoff ladder;
        // AuthContext schedules deferred re-attempts (timer/tab-visibility)
        retries: 1,
        background: true,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
            ...user,
            client: CLIENT_IDENTIFIER,
        }),
    })

    if (!response.ok) {
        throw await serverMessageErrorFrom(response, 'Backend sync failed')
    }

    return response.json()
}
