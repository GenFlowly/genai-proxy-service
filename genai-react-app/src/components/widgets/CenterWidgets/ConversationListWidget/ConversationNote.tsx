import React from 'react'
import styles from './ConversationNote.module.scss'

/** A note that stands in the conversation's place, in the middle of the empty page. */
export default function ConversationNote({ children, 'data-testid': testId }: {
    children: React.ReactNode
    'data-testid'?: string
}): React.ReactElement {
    return (
        <div className={styles.note} role="status" data-testid={testId}>
            {children}
        </div>
    )
}
