import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useAuth } from '../../context/AuthContext'
import { listDevices, revokeDevice } from '../../services/devicesService'
import { CustomerDevice } from '../../models/devices.models'
import { DEVICES_QUERY_KEY } from './queryKeys'

/** The account's Macs (GET /api/v1/devices), for Settings › Account. */
export function useDevices() {
    const { isAuthenticated, customerId, getAccessTokenSilently } = useAuth()

    return useQuery<CustomerDevice[]>({
        queryKey: [DEVICES_QUERY_KEY, customerId],
        queryFn: async () => (await listDevices(await getAccessTokenSilently())).devices,
        enabled: isAuthenticated && !!customerId,
    })
}

/** Revokes one Mac and puts the server's answer for it into the list. */
export function useRevokeDevice() {
    const { customerId, getAccessTokenSilently } = useAuth()
    const queryClient = useQueryClient()

    return useMutation({
        mutationFn: async (deviceId: string) => revokeDevice(await getAccessTokenSilently(), deviceId),
        onSuccess: revoked => {
            queryClient.setQueryData<CustomerDevice[]>([DEVICES_QUERY_KEY, customerId], (devices: CustomerDevice[] | undefined) =>
                devices?.map((device: CustomerDevice) => (device.id === revoked.id ? revoked : device)))
        },
    })
}
