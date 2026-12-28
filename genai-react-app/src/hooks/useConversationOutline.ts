import { useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { formatServerDateTime, formatServerTime, parseServerDate } from '@genflowly/component-library'
import type { OutlineItem } from '@genflowly/component-library'
import { useConversation, useConversationUI } from '../context/ConversationContext'
import { useOlderTurns } from '../context/OlderTurnsContext'
import { useVendorDisplayNames } from './useVendorDisplayNames'
import { plainPrompt } from '../utils/plainPrompt'

const isToday = (date: Date): boolean => {
    const now = new Date()
    return date.getFullYear() === now.getFullYear()
        && date.getMonth() === now.getMonth()
        && date.getDate() === now.getDate()
}

/** A row's id for a turn that isn't loaded; a loaded one has its block's. */
const olderItemId = (number: number): string => `older-turn-${number}`

// Stand-ins for the text of a turn that isn't loaded and not in the outline yet, or in it without its
// prompt: rows that keep their height when the text comes in
const UNKNOWN_PROMPT = '…'
const UNKNOWN_META = '\u00a0'

/**
 * The conversation's turns for the Outline, the turn in view, and a way to
 * jump to a turn. A turn is a block that was sent; the empty editor block
 * after the last turn is not one. Turns that aren't loaded are listed too:
 * by number at once, by their prompt after `openOutline`; jumping to one
 * loads back to it.
 */
export function useConversationOutline(): {
    items: OutlineItem[]
    currentId: string | null
    scrollToTurn: (blockId: string) => void
    openOutline: () => void
} {
    const { t } = useTranslation()
    const { conversationBlockList } = useConversation()
    const { activeViewportItem } = useConversationUI()
    const { older, outline, loadOutline, seekTurn } = useOlderTurns()
    const vendorName = useVendorDisplayNames()
    const turnsBefore = older?.turns ?? 0

    const loadedItems = useMemo<OutlineItem[]>(() => (
        conversationBlockList
            .filter(block => block.status === 'resolved' || block.isLoading || block.responseMessages.length > 0)
            .map((block, index) => {
                const vendors = Array.from(new Set(
                    block.responseMessages.map(m => m.aiVendor).filter((v): v is string => !!v)
                )).map(vendorName)
                const sent = parseServerDate(block.sentAt)
                const time = sent ? (isToday(sent) ? formatServerTime(sent) : formatServerDateTime(sent)) : ''
                const parts = block.isLoading
                    ? [vendors.join(', '), time]
                    : [
                        t('conversation.outline.responses', { count: block.responseMessages.length }),
                        vendors.join(', '),
                        time,
                    ]
                return {
                    id: block.conversationBlockId,
                    number: turnsBefore + index + 1,
                    prompt: plainPrompt(block.prompt),
                    meta: parts.filter(Boolean).join(' · '),
                    isGenerating: block.isLoading,
                }
            })
    ), [conversationBlockList, turnsBefore, vendorName, t])

    const olderItems = useMemo<OutlineItem[]>(() => (
        Array.from({ length: turnsBefore }, (_, index) => {
            const turn = outline?.[index]
            return {
                id: olderItemId(index + 1),
                number: index + 1,
                prompt: (turn && plainPrompt(turn.preview)) || UNKNOWN_PROMPT,
                meta: turn ? t('conversation.outline.responses', { count: turn.responseMessageIds.length }) : UNKNOWN_META,
            }
        })
    ), [turnsBefore, outline, t])

    const items = useMemo(() => [...olderItems, ...loadedItems], [olderItems, loadedItems])

    const viewedId = activeViewportItem?.blockId
    const currentId = loadedItems.some(item => item.id === viewedId)
        ? viewedId ?? null
        : loadedItems[loadedItems.length - 1]?.id ?? null

    const scrollToTurn = useCallback((id: string) => {
        // While a page can still come in above, the jump goes through the keeper of the view, which
        // sees it through; the smooth scroll alone would end at the wrong turn
        const item = turnsBefore > 0 ? items.find(i => i.id === id) : undefined
        if (item) {
            const promptMessageId = item.number <= turnsBefore ? outline?.[item.number - 1]?.promptMessageId : undefined
            seekTurn(promptMessageId ? { messageId: promptMessageId } : { number: item.number })
            return
        }
        const target = document.querySelector<HTMLElement>(`.conversation-block-item[data-block-id="${id}"]`)
        target?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }, [items, turnsBefore, outline, seekTurn])

    return { items, currentId, scrollToTurn, openOutline: loadOutline }
}
