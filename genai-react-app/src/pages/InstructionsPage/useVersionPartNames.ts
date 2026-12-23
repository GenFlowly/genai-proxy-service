import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useAuth } from '../../context/AuthContext'
import { VERSION_PART_NAMES_QUERY_KEY } from '../../hooks/queries/queryKeys'
import { InstructionPartResponse } from '../../models/instruction.models'
import { VersionSummary, getVersion } from '../../services/versioningService'

/** The part texts a published instruction version rendered with, by part id. */
interface PublishedSnapshot {
    frozen?: Record<string, { name?: string }>
}

const PART_REASONS = ['PART_UPDATED', 'PART_REMOVED']

/**
 * The names of the parts the automatic versions name, for parts the
 * instruction no longer holds: read from the `frozen` map of the version
 * (and, for a part that became text, of the one before it).
 */
export function useVersionPartNames(
    instructionId: string | null,
    summaries: readonly VersionSummary[] | undefined,
    parts: readonly InstructionPartResponse[] | null | undefined,
): (partId: string) => string | undefined {
    const { getAccessTokenSilently } = useAuth()
    const current = useMemo(() => new Map((parts ?? []).map(part => [part.partId, part.name])), [parts])
    const wanted = useMemo(() => {
        const seen = new Map<string, number[]>()
        for (const summary of summaries ?? []) {
            const partId = summary.details?.partId
            if (!PART_REASONS.includes(summary.reason) || !partId || current.has(partId) || seen.has(partId)) continue
            seen.set(partId, summary.reason === 'PART_REMOVED' ? [summary.version, summary.version - 1] : [summary.version])
        }
        return Array.from(seen.entries())
    }, [summaries, current])
    const key = wanted.map(([partId, versions]) => `${partId}@${versions.join('/')}`).join(',')
    const { data } = useQuery({
        queryKey: [VERSION_PART_NAMES_QUERY_KEY, instructionId, key],
        queryFn: async () => {
            const token = await getAccessTokenSilently()
            const names: Record<string, string> = {}
            await Promise.all(wanted.map(async ([partId, versions]) => {
                for (const version of versions.filter(number => number > 0)) {
                    try {
                        const detail = await getVersion<PublishedSnapshot>(token, 'instructions', instructionId!, version)
                        const name = detail.snapshot?.frozen?.[partId]?.name
                        if (name) {
                            names[partId] = name
                            return
                        }
                    } catch {
                        // An unreadable version leaves the generic name.
                    }
                }
            }))
            return names
        },
        enabled: !!instructionId && wanted.length > 0,
        staleTime: Infinity,
        retry: false,
    })
    return useMemo(() => (partId: string) => current.get(partId) ?? data?.[partId], [current, data])
}
