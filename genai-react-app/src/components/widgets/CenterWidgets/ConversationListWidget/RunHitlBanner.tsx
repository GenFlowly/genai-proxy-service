import React from 'react'
import { useRunHitl } from '../../../../context/ConversationContext'
import { RunReplyBox } from './RunReplyBox'

/**
 * Human-in-the-loop prompt for durable runs paused on an in-graph interrupt().
 * Rendered app-side (the response-card UI lives in the compiled component
 * library, so the polished in-card version is a follow-up there). Shows the
 * run's prompt + a reply box; submitting resumes the run via the resume endpoint.
 */
export const RunHitlBanner: React.FC = () => {
    const { awaitingInputs, submitRunReply } = useRunHitl()
    const entries = Object.entries(awaitingInputs)
    if (entries.length === 0) return null

    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '8px 12px' }}>
            {entries.map(([messageId, payload]) => (
                <RunReplyBox
                    key={messageId}
                    prompt={payload?.prompt as string | undefined}
                    onSend={reply => submitRunReply(messageId, reply)}
                />
            ))}
        </div>
    )
}
