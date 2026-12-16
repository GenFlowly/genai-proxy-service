import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { VendorApiKeysManager, VendorApiKeyRowData } from '@genflowly/component-library'
import { AIVendor } from '../constants/vendors'
import { useVendorDisplayNames } from '../lib/vendorNames'
import { queries } from '../api/queries'
import {
    deleteSystemApiKey,
    storeSystemApiKey,
    storeSystemVendorConfig,
} from '../services/systemApiKeysService'
import AdminPage from '../shell/AdminPage'
import { useConfirm } from '../shell/ConfirmContext'
import { useToast } from '../shell/ToastContext'

const VENDORS = Object.values(AIVendor)

export default function SystemApiKeysPage() {
    const queryClient = useQueryClient()
    const confirm = useConfirm()
    const { showError } = useToast()
    const vendorDisplayName = useVendorDisplayNames()
    const { data, isPending } = useQuery(queries.systemApiKeys())
    const statuses = data?.apiKeyStatuses ?? []
    const validVendors = new Set(statuses.filter((status) => status.isAPIKeyValid).map((status) => status.aiVendor))
    // Each keyed vendor's models load side by side, not one after another
    const models = useQueries({
        queries: VENDORS.map((vendor) => ({ ...queries.systemVendorModels(vendor), enabled: validVendors.has(vendor) })),
    })

    const refreshVendor = (vendor: string) => Promise.all([
        queryClient.invalidateQueries({ queryKey: queries.systemApiKeys().queryKey }),
        queryClient.invalidateQueries({ queryKey: queries.systemVendorModels(vendor).queryKey }),
    ])

    /** Reports the failure with its request id, then lets the card show it on its row. */
    const reported = async <T,>(action: () => Promise<T>): Promise<T> => {
        try {
            return await action()
        } catch (error) {
            showError(error)
            throw error
        }
    }

    const handleSaveKey = (vendor: string, apiKey: string) => reported(async () => {
        const response = await storeSystemApiKey({ aiVendor: vendor as AIVendor, apiKey })
        if (response.apiKeyStatus.updateSuccessful) await refreshVendor(vendor)
        return { success: !!response.apiKeyStatus.updateSuccessful }
    })

    const handleDeleteKey = async (vendor: string) => {
        const name = vendorDisplayName(vendor)
        const confirmed = await confirm({
            title: `Remove the system ${name} API key?`,
            message: `Customers on the platform default stop reaching ${name} until a new key is saved.`,
            confirmWord: 'REMOVE',
            confirmLabel: 'Remove key',
        })
        if (!confirmed) return false
        await reported(() => deleteSystemApiKey(vendor as AIVendor))
        await refreshVendor(vendor)
    }

    const handleSaveConfig = (vendor: string, model: string, priority: number) => reported(async () => {
        await storeSystemVendorConfig({ aiVendor: vendor as AIVendor, model, priority })
        await queryClient.invalidateQueries({ queryKey: queries.systemApiKeys().queryKey })
    })

    const rows: VendorApiKeyRowData[] = VENDORS.map((vendor, index) => {
        const status = statuses.find((s) => s.aiVendor === vendor)
        const keySet = status?.status === 'API key is valid'
        return {
            vendor,
            label: vendorDisplayName(vendor),
            keySet,
            savedModel: status?.selectedModel ?? null,
            savedPriority: status?.priority ?? null,
            models: validVendors.has(vendor) ? models[index].data ?? [] : [],
            modelsLoading: validVendors.has(vendor) && models[index].isFetching,
        }
    })

    return (
        <AdminPage title="System AI Vendor API Keys" data-testid="system-api-keys-page">
            {isPending ? (
                <p className="page-description">Loading key statuses…</p>
            ) : !data ? (
                <p className="page-description">The key statuses could not be loaded.</p>
            ) : (
                <VendorApiKeysManager
                    rows={rows}
                    onSaveKey={handleSaveKey}
                    onDeleteKey={handleDeleteKey}
                    onSaveConfig={handleSaveConfig}
                    data-testid="system-api-keys"
                />
            )}
        </AdminPage>
    )
}
