import { useCallback } from 'react'
import { useQuery } from '@tanstack/react-query'
import { queries } from '../api/queries'
import { catalogIdFor, fallbackVendorDisplayName } from '../constants/vendors'

/**
 * Vendor display names from the backend provider catalog — the single
 * source of truth for vendor naming (retrieval-server /providers, surfaced
 * to the admin panel via the vendor-allowlist endpoint). Returns a lookup
 * accepting either a stored vendor id ("OPENAI", "groq") or a catalog id
 * ("openai"); until the catalog is available it falls back to a
 * title-cased id. The catalog is the vendor allowlist's cached read, shared
 * with the Vendor allowlist page.
 */
export function useVendorDisplayNames(): (vendorId: string) => string {
    const { data: catalog } = useQuery(queries.vendorAllowlist())

    return useCallback((vendorId: string) => {
        const catalogId = catalogIdFor(vendorId)
        return catalog?.vendors.find((v) => v.id === catalogId)?.displayName
            ?? fallbackVendorDisplayName(vendorId)
    }, [catalog])
}
