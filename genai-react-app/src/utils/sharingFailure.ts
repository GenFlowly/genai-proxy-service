import type { TFunction } from 'i18next'
import { PUBLIC } from '../models/user.models'
import { OwnersOnlyError, SharingError, SharingFailure, saysWhy } from '../services/sharingService'
import { ServerMessageError } from './serverMessage'

/** Who can still open the item comes first. */
const SENTENCES = [
    { key: 'canStillOpen', removed: true, unsure: false },
    { key: 'mayStillOpen', removed: true, unsure: true },
    { key: 'notSaved', removed: false, unsure: false },
    { key: 'mayNotBeSaved', removed: false, unsure: true },
] as const

const reasonOf = (t: TFunction, { error }: SharingFailure): string =>
    error instanceof OwnersOnlyError ? t('common.shareFailure.ownersOnly') : saysWhy(error) ? error.message : ''

/** Whether a share was refused because the part is gone, or the person can't see it any more. The server names it by its id. */
export const isPartGone = (error: unknown): boolean => error instanceof ServerMessageError && error.code === 'PART_NOT_FOUND'

/**
 * What a save of sharing didn't do: whose access, and the reason after those it is for. Of a part that is gone
 * nobody can say who still opens it.
 */
export function sharingFailureText(t: TFunction, { failures }: SharingError): string {
    if (failures.some(({ error }) => isPartGone(error))) return t('common.shareFailure.partGone')
    const nameOf = ({ user }: SharingFailure) => user.customerId === PUBLIC ? t('common.shareFailure.everyone') : `@${user.username}`
    const reasons = Array.from(new Set(failures.map(failure => reasonOf(t, failure))))
    return reasons.flatMap(reason => {
        const those = failures.filter(failure => reasonOf(t, failure) === reason)
        const sentences = SENTENCES.map(({ key, removed, unsure }) => {
            const names = those.filter(failure => failure.removed === removed && failure.unsure === unsure).map(nameOf)
            return names.length > 0 ? t(`common.shareFailure.${key}`, { names: names.join(', ') }) : ''
        })
        return [...sentences, reason]
    }).filter(Boolean).join(' ')
}
