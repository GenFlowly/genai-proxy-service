import { HttpMethod } from '../constants/http';
import { endpoints } from '../config/endpoints';
import {
    StoreCustomerVectorDBConfigRequest,
    StoreCustomerVectorDBConfigResponse
} from "../models/storeCustomerVectorDBConfig.models";
import { fetchWithRetry } from "../utils/apiUtils";
import { serverMessageErrorFrom } from "../utils/serverMessage";
import { vectorDbAad } from '../utils/credentialSealing'
import { changeKey, KEEPS_KEY, VECTOR_DB } from './keyChanges'
import { forgetSealingKey, sealForAccount } from './keySealing'

/**
 * Stores or updates a Vector DB configuration (e.g. Zilliz). The endpoint and token are sealed in
 * this browser as one document for the account and vendor, so the request never carries them in
 * plain text; in the Mac app they go to the Mac as typed, which keeps or seals them itself.
 */
export async function storeCustomerVectorDBConfig(
    token: string,
    payload: StoreCustomerVectorDBConfigRequest
): Promise<StoreCustomerVectorDBConfigResponse> {
    const document = JSON.stringify({ endpoint: payload.endpoint, token: payload.token })
    return changeKey(token, VECTOR_DB, [VECTOR_DB], async ({ changes, replaces }) => {
        const sealed = await sealForAccount(token, document, customerId => vectorDbAad(customerId, payload.vendor), 'keys')
        const body = sealed ? { vendor: payload.vendor, sealed } : payload
        const response = await fetchWithRetry(endpoints.storeCustomerVectorDBConfig, {
            method: HttpMethod.POST,
            safeToRepeat: 'provider-key',
            changes,
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ ...body, ...await replaces() }),
        });

        if (!response.ok) {
            forgetSealingKey()
            throw await serverMessageErrorFrom(response, 'Failed to save Vector DB config');
        }

        return await response.json() as StoreCustomerVectorDBConfigResponse;
    }, ({ configStatus }) => configStatus?.updateSuccessful ? configStatus.savedAt ?? null : KEEPS_KEY)
}
