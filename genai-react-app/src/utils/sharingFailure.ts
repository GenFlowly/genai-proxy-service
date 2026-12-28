import type { TFunction } from 'i18next'
import { PUBLIC } from '../models/user.models'
import { ModerationError } from '../services/moderationService'
import { SharingError, SharingFailure } from '../services/sharingService'
import { noticeSaid } from '../stores/hostRefusalStore'
import { ServerMessageError } from './serverMessage'

/** Who can still open the item comes first. A change whose answer was lost may have been made. */
const SENTENCES = [
    { key: 'canStillOpen', removed: true, unsure: false },
    { key: 'mayStillOpen', removed: true, unsure: true },
    { key: 'notSaved', removed: false, unsure: false },
    { key: 'mayNotBeSaved', removed: false, unsure: true },
] as const

function reasonOf({ error }: SharingFailure): string {
    if (noticeSaid(error)) return ''
    return error instanceof ModerationError || (error instanceof ServerMessageError && error.code) ? error.message : ''
}

/** What a save of sharing didn't do: whose access, and the server's reason after those it is for. */
export function sharingFailureText(t: TFunction, { failures }: SharingError): string {
    const nameOf = ({ user }: SharingFailure) => user.customerId === PUBLIC ? t('common.shareFailure.everyone') : `@${user.username}`
    const reasons = Array.from(new Set(failures.map(reasonOf)))
    return reasons.flatMap(reason => {
        const those = failures.filter(failure => reasonOf(failure) === reason)
        const sentences = SENTENCES.map(({ key, removed, unsure }) => {
            const names = those.filter(failure => failure.removed === removed && noticeSaid(failure.error) === unsure).map(nameOf)
            return names.length > 0 ? t(`common.shareFailure.${key}`, { names: names.join(', ') }) : ''
        })
        return [...sentences, reason]
    }).filter(Boolean).join(' ')
}
