/** A Mac signed in to the account (UA-633), as GET /api/v1/devices lists it. */
export interface CustomerDevice {
    id: string
    name: string
    appVersion: string
    /** UTC instants, ISO-8601. */
    registeredAt: string
    lastSeenAt: string
    revokedAt?: string | null
    /** True for the Mac this page runs in, when it runs in the Mac app. */
    current: boolean
}

export interface GetDevicesResponse {
    devices: CustomerDevice[]
}
