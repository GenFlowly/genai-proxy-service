import React, { useCallback, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { PillButton } from '@genflowly/component-library'
import { useConversation } from '../../../../context/ConversationContext'
import { findTurn, SoughtTurn, useOlderTurns } from '../../../../context/OlderTurnsContext'
import { ConversationTurn } from '../../../../models/conversation.models'
import { useKeptView } from './useKeptView'
import { useScrollRest } from './useScrollRest'
import styles from './OlderTurns.module.scss'

/** How far above the view the start of the loaded turns may be when the page before is asked for: two views. */
const LOAD_AHEAD = '200% 0px 0px 0px'

/**
 * The place above the first loaded turn of a chat that came in parts. It loads the page before when
 * the view comes near, and page after page back to a turn someone asked for, which it then shows.
 * `revealMessageId` is the reply the library itself shows as the chat opens.
 */
export default function OlderTurns({ revealMessageId }: { revealMessageId: string | null }): React.ReactElement | null {
    const { t } = useTranslation()
    const { conversationBlockList } = useConversation()
    const { older, isPaged, opening, isLoading, hasFailed, refusal, needsSignIn, loadOlderTurns, soughtTurn, seekTurn } = useOlderTurns()
    const rowRef = useRef<HTMLDivElement>(null)

    // A person who scrolls on has given up what they asked for: it must not pull them away later
    const forget = useCallback(() => {
        if (soughtTurn) seekTurn(null)
    }, [soughtTurn, seekTurn])
    const { isSettled, showTurn, holdTurn } = useKeptView(rowRef, isPaged, `${opening} ${revealMessageId ?? ''}`, forget)

    const whenAtRest = useScrollRest(rowRef, isPaged)
    const loadPage = useCallback(() => loadOlderTurns(whenAtRest), [loadOlderTurns, whenAtRest])

    // The turn that needed loading: the way to it is too long to scroll
    const loadedForRef = useRef<SoughtTurn | null>(null)
    useEffect(() => {
        if (!soughtTurn) return
        const turn = findTurn(conversationBlockList, older?.turns ?? 0, soughtTurn)
        if (turn) {
            showTurn(turn.conversationBlockId, (loadedForRef.current === soughtTurn ? 'instant' : 'smooth') as ScrollBehavior)
            seekTurn(null)
        } else if (!older) {
            seekTurn(null)
        } else if (!isLoading && !hasFailed) {
            loadedForRef.current = soughtTurn
            loadPage()
        }
    }, [soughtTurn, conversationBlockList, older, isLoading, hasFailed, loadPage, showTurn, seekTurn])

    // The library scrolls to a turn just sent; a server's turn has its prompt's id, one sent here doesn't
    const sentBlockId = conversationBlockList
        .find((turn: ConversationTurn) => turn.isLoading && !turn.promptMessageId)?.conversationBlockId
    useEffect(() => {
        if (sentBlockId) holdTurn(sentBlockId)
    }, [sentBlockId, holdTurn])

    // Observed anew after each page: one that didn't move the row out of reach asks for the next
    useEffect(() => {
        const row = rowRef.current
        if (!row || !older || isLoading || hasFailed || !isSettled || soughtTurn) return undefined
        const observer = new IntersectionObserver(entries => {
            if (entries[entries.length - 1]?.isIntersecting) loadPage()
        }, { root: row.closest('[data-testid="center-section-scroll"]'), rootMargin: LOAD_AHEAD })
        observer.observe(row)
        return () => observer.disconnect()
    }, [older, isLoading, hasFailed, isSettled, soughtTurn, loadPage])

    if (!isPaged) return null
    return (
        <div
            ref={rowRef}
            className={`${older ? styles.row : ''} ${soughtTurn ? styles.pinned : ''}`}
            data-testid="older-turns"
        >
            {older && isLoading && (
                <span className={styles.spinner} role="status" aria-label={t('conversation.olderTurns.loading')} />
            )}
            {older && refusal && <span>{refusal}</span>}
            {older && hasFailed && !refusal && (
                <>
                    <span>{t(needsSignIn ? 'conversation.olderTurns.signedOut' : 'conversation.olderTurns.failed')}</span>
                    <PillButton
                        variant="secondary"
                        size="sm"
                        label={t(needsSignIn ? 'conversation.olderTurns.signIn' : 'conversation.openFailure.retry')}
                        onClick={loadPage}
                        data-testid="older-turns-retry"
                    />
                </>
            )}
        </div>
    )
}
