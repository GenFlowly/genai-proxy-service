import { HttpMethod } from '../constants/http';
import { endpoints } from '../config/endpoints';
import {
    StoreCustomerVectorDBConfigRequest,
    StoreCustomerVectorDBConfigResponse
} from "../models/storeCustomerVectorDBConfig.models";
import { fetchWithRetry } from "../utils/apiUtils";
import { serverMessageErrorFrom } from "../utils/serverMessage";
import { startChange } from '../utils/changeOrder'
import { vectorDbAad } from '../utils/credentialSealing'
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
    const changes = startChange(`vector-db:${payload.vendor}`)
    const sealed = await sealForAccount(token, document, customerId => vectorDbAad(customerId, payload.vendor), 'keys')
    const response = await fetchWithRetry(endpoints.storeCustomerVectorDBConfig, {
        method: HttpMethod.POST,
        safeToRepeat: 'provider-key',
        changes,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(sealed ? { vendor: payload.vendor, sealed } : payload),
    });

    if (!response.ok) {
        forgetSealingKey()
        throw await serverMessageErrorFrom(response, 'Failed to save Vector DB config');
    }

    return await response.json();
}
