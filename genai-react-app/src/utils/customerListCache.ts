import { contentStorage } from './contentStorage'
import { customerKey } from './storageKeys'

/**
 * Stale-while-revalidate store, one instance per cached list (conversation
 * history, memories, recent instructions, the profile): keyed per customer in
 * the tab's content storage (utils/contentStorage.ts) so the UI paints at once
 * on a reload, with the last known value mirrored in memory to skip re-parsing
 * on every mount. This is a render seed only — callers always refetch and
 * save() the fresh result.
 */
export interface CustomerCache<T> {
    load(customerId: string | null): T | null
    save(customerId: string | null, value: T): void
    /**
     * Rewrite the value of the customer this session last loaded or saved,
     * memory and storage; nothing happens when there is none.
     */
    patch(updater: (value: T) => T): void
    /** Forget everything, for every customer — memory, the tab's storage and any copy an older version left in localStorage. */
    clear(): void
}

export function createCustomerCache<T>(
    suffix: string,
    /** Returns the normalized value, or null when the stored shape is unusable. */
    validate: (parsed: unknown) => T | null
): CustomerCache<T> {
    let cache: T | null = null
    let cacheCustomerId: string | null = null

    return {
        load(customerId: string | null): T | null {
            if (!customerId) return null
            if (cache !== null && cacheCustomerId === customerId) return cache
            try {
                const raw = contentStorage()?.getItem(customerKey(customerId, suffix))
                if (raw) {
                    const validated = validate(JSON.parse(raw))
                    if (validated !== null) {
                        cache = validated
                        cacheCustomerId = customerId
                        return cache
                    }
                }
            } catch {
                // Storage unavailable or corrupted entry — treat as no cache
            }
            return null
        },

        save(customerId: string | null, value: T): void {
            if (!customerId) return
            cache = value
            cacheCustomerId = customerId
            try {
                contentStorage()?.setItem(customerKey(customerId, suffix), JSON.stringify(value))
            } catch {
                // Best-effort persistence only
            }
        },

        patch(updater: (value: T) => T): void {
            if (cache === null || cacheCustomerId === null) return
            this.save(cacheCustomerId, updater(cache))
        },

        clear(): void {
            cache = null
            cacheCustomerId = null
            for (const storageOf of [contentStorage, () => localStorage]) {
                try {
                    const storage = storageOf()
                    if (!storage) continue
                    Object.keys(storage).forEach(key => {
                        if (key.endsWith(`_${suffix}`)) storage.removeItem(key)
                    })
                } catch {
                    // ignore
                }
            }
        },
    }
}
