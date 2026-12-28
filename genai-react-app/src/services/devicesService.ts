import { HttpMethod } from '../constants/http'
import { endpoints } from '../config/endpoints'
import { fetchWithRetry } from '../utils/apiUtils'
import { serverMessageErrorFrom } from '../utils/serverMessage'
import { CustomerDevice, GetDevicesResponse } from '../models/devices.models'

/** The Macs signed in to the account, oldest first. */
export async function listDevices(token: string): Promise<GetDevicesResponse> {
    const response = await fetchWithRetry(endpoints.devices, {
        method: HttpMethod.GET,
        headers: { Authorization: `Bearer ${token}` },
    })
    if (!response.ok) throw await serverMessageErrorFrom(response, 'Failed to load devices')
    return await response.json()
}

/** Revokes a Mac: no more keys reach it, and it deletes the account's keys the next time it connects. The Mac as it stands. */
export async function revokeDevice(token: string, deviceId: string): Promise<CustomerDevice> {
    const response = await fetchWithRetry(endpoints.revokeDevice(deviceId), {
        method: HttpMethod.POST,
        safeToRepeat: 'mac-revoked',
        headers: { Authorization: `Bearer ${token}` },
    })
    if (!response.ok) throw await serverMessageErrorFrom(response, 'Failed to revoke the device')
    return await response.json()
}
