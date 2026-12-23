import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { useProviderCatalog } from './queries/useProviderCatalog'
import { catalogIdFor, fallbackVendorDisplayName } from '../constants/vendors'
import { MAC_VENDORS } from '../utils/macBridge'

/**
 * Vendor display names from the backend provider catalog — the single
 * source of truth for vendor naming (retrieval-server /providers, see
 * _DISPLAY_NAMES there). Returns a lookup accepting either a stored vendor
 * id ("OPENAI", "groq") or a catalog id ("openai"); until the catalog is
 * available it falls back to a title-cased id. A coding CLI on the host
 * ("claude-code", the vendor of a Code agent's turn run there) has its own
 * name, which no catalog carries.
 */
export function useVendorDisplayNames(): (vendorId: string) => string {
    const { data: catalog } = useProviderCatalog()
    const { t } = useTranslation()

    return useCallback((vendorId: string) => {
        if ((MAC_VENDORS as string[]).includes(vendorId)) return t(`settingsPage.macVendors.${vendorId}`)
        const catalogId = catalogIdFor(vendorId)
        return catalog?.providers.find(p => p.id === catalogId)?.displayName
            ?? fallbackVendorDisplayName(vendorId)
    }, [catalog, t])
}
