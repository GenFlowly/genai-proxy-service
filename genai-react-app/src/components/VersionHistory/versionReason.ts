import type { TFunction } from 'i18next'
import { VersionedType, VersionSummary } from '../../services/versioningService'

export interface VersionReasonContext {
    /** The name of a part a version was made for, when the caller knows it. */
    partName?: (partId: string) => string | undefined
    /** The reader: a re-render someone else's part commit made names them. */
    selfId?: string | null
}

/**
 * Why a version was made, in words: "Created", "Restored v3", or for an
 * instruction the server re-rendered, "Citations v5 · automatic".
 */
export function versionReasonText(summary: VersionSummary, type: VersionedType, t: TFunction, context: VersionReasonContext = {}): string {
    const details = summary.details ?? {}
    const part = () => (details.partId ? context.partName?.(details.partId) : undefined) ?? t('instructionsPage.reason.aPart')
    const byOther = !!summary.authorName && !!context.selfId && summary.authorId !== context.selfId
    switch (summary.reason) {
        case 'BASELINE': return t('versionHistory.reason.baseline')
        case 'CREATED': return t('versionHistory.reason.created')
        case 'RESTORED': return t('versionHistory.reason.restored', { version: details.restoredFrom ?? '?' })
        case 'FORKED': return t(type === 'agents' ? 'versionHistory.reason.forked' : 'versionHistory.reason.forkedCopy', { version: details.forkedFromVersion ?? '?' })
        case 'IMPORTED': return t('versionHistory.reason.imported')
        case 'ADMIN': return t('versionHistory.reason.admin')
        case 'SYSTEM': return t('versionHistory.reason.system')
        case 'LEARNED': return t('versionHistory.reason.learned')
        case 'MOVED': return t('versionHistory.reason.moved')
        case 'COPIED': return t('versionHistory.reason.copied')
        case 'REMOVED_FROM_PROJECT': return t('versionHistory.reason.removedFromProject')
        case 'PART_UPDATED': return byOther
            ? t('instructionsPage.reason.partUpdatedBy', { name: part(), version: details.to ?? '?', author: summary.authorName })
            : t('instructionsPage.reason.partUpdated', { name: part(), version: details.to ?? '?' })
        case 'PART_REMOVED': return t('instructionsPage.reason.partRemoved', { name: part() })
        default: return t('versionHistory.reason.committed')
    }
}
