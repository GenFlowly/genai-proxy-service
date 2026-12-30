import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { PillButton, SettingsRow } from '@genflowly/component-library'
import { useAuth } from '../../../context/AuthContext'
import { useToast } from '../../../context/ToastContext'
import { OLDER_ITEMS_QUERY_KEY } from '../../../hooks/queries/queryKeys'
import { useEmbeddingVendorName } from '../../../hooks/useEmbeddingVendorName'
import { embedOlderItemsAgain, getOlderItems, OlderItems } from '../../../services/embeddingKeysService'

/**
 * After a change to a model whose search can't use what was saved before: offers to embed that again. It is never done
 * unasked, since the customer's provider charges for it. Shown only while the server offers it.
 */
export function OlderItemsRow(): React.ReactElement | null {
    const { t } = useTranslation()
    const { isAuthenticated, customerId, getAccessTokenSilently } = useAuth()
    const { showToast } = useToast()
    const vendorLabel = useEmbeddingVendorName()
    const queryClient = useQueryClient()
    const [starting, setStarting] = useState(false)
    const queryKey = [OLDER_ITEMS_QUERY_KEY, customerId]
    const { data } = useQuery<OlderItems>({
        queryKey,
        queryFn: async () => getOlderItems(await getAccessTokenSilently()),
        refetchOnMount: 'always',
        enabled: isAuthenticated && !!customerId,
    })

    if (!data?.canEmbedAgain || !data.vendor) return null

    const start = async () => {
        setStarting(true)
        try {
            await embedOlderItemsAgain(await getAccessTokenSilently())
            queryClient.setQueryData<OlderItems>(queryKey, { canEmbedAgain: false })
            showToast(t('settingsPage.embeddingModels.olderItemsStarted'))
        } catch (error) {
            console.error('Failed to embed the older items again:', error)
            showToast(error instanceof Error && error.message ? error.message : t('serverMessages.SEARCH_OLDER_ITEMS_FAILED'))
            void queryClient.invalidateQueries({ queryKey })
        } finally {
            setStarting(false)
        }
    }

    return (
        <SettingsRow
            label={t('settingsPage.embeddingModels.olderItems')}
            description={t('settingsPage.embeddingModels.olderItemsText', { vendor: vendorLabel(data.vendor) })}
            data-testid="older-items"
            action={
                <PillButton
                    label={t('settingsPage.embeddingModels.olderItemsAdd')}
                    onClick={() => void start()}
                    disabled={starting}
                    data-testid="add-older-items"
                />
            }
        />
    )
}
