import { useQuery } from '@tanstack/react-query'
import { useAuth } from '../../context/AuthContext'
import { CacheVersions } from '../../models/onboardUser.models'
import { GetCustomerInstructionListResponse } from '../../models/instruction.models'
import { CacheVersionKey, SeededCache } from '../../services/defaultsCacheService'
import { getCustomerInstructions } from '../../services/instructionService'
import { getInstructions, getInstructionsStamp, replaceInstructions } from '../../stores/instructionsStore'
import { versionGatedQueryOptions } from './versionGatedQuery'
import { INSTRUCTIONS_QUERY_KEY } from './queryKeys'

/**
 * The list is current while neither counter moved: a part's commit changes
 * what its followers render and the latest version every box names.
 */
export function instructionsCacheVersion(versions: CacheVersions | null | undefined): CacheVersionKey {
    if (versions?.instructions == null) return null
    return `${versions.instructions}.${versions.parts ?? 0}`
}

/** The instructions store as the version-gated query's envelope. */
const instructionsCache: SeededCache<GetCustomerInstructionListResponse> = {
    getEnvelope(customerId) {
        const stamp = getInstructionsStamp()
        if (stamp.customerId !== customerId) return null
        return { customerId, version: stamp.version, data: { instructions: getInstructions() } }
    },
    save(customerId, data, version) {
        replaceInstructions(customerId, data.instructions ?? [], version === null ? null : String(version))
    },
    patchData() {},
}

/**
 * The customer's instructions, the latest version of each, refreshed when the
 * /onboard instructions or parts counter moves. The data lands in the
 * instructions store, which every page reads through useAuth().
 */
export function useInstructionsList() {
    const { isAuthenticated, isOnboarding, customerId, cacheVersions, getAccessTokenSilently } = useAuth()
    const version = instructionsCacheVersion(cacheVersions)
    return useQuery({
        ...versionGatedQueryOptions({
            queryKey: [INSTRUCTIONS_QUERY_KEY, customerId] as const,
            customerId: customerId ?? '',
            version,
            cache: instructionsCache,
            fetcher: async () => getCustomerInstructions(await getAccessTokenSilently()),
        }),
        enabled: isAuthenticated && !!customerId && (cacheVersions !== null || !isOnboarding),
    })
}
