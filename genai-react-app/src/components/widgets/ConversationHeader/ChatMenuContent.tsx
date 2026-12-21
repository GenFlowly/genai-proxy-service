import React, { useState } from 'react'
import { useNavigate } from 'react-router'
import { useTranslation } from 'react-i18next'
import ConversationHistoryComponent from '../ConversationHistoryWidget/ConversationHistoryComponent'
import MobileMenuBody from '../MobileMenuBody/MobileMenuBody'
import MenuSearchResults from '../MobileMenuBody/MenuSearchResults'
import { spacePath, useSpace } from '../../../hooks/useSpace'

const SEARCH_TYPES = ['conversation' as const]

/** The Chat or Build page's L2 Menu: Projects and History, or search results. */
export default function ChatMenuContent({ onClose }: { onClose: () => void }): React.ReactElement {
    const { t } = useTranslation()
    const navigate = useNavigate()
    const space = useSpace()
    const [query, setQuery] = useState('')

    return (
        <MobileMenuBody
            searchValue={query}
            onSearchChange={setQuery}
            searchPlaceholder={t('layout.mobileMenu.searchChats')}
            results={query.trim() !== '' ? (
                <MenuSearchResults
                    query={query}
                    types={SEARCH_TYPES}
                    space={space}
                    variant="history"
                    untitledLabel={t('conversation.conversationHistory.untitledConversation')}
                    onSelect={result => {
                        navigate(spacePath(space, result.key))
                        onClose()
                    }}
                    onLeave={onClose}
                />
            ) : undefined}
        >
            <ConversationHistoryComponent menu onSelect={onClose} />
        </MobileMenuBody>
    )
}
