import React, { useState } from 'react'

/**
 * The reply box of a run paused on an in-graph interrupt(): the run's
 * question and a field to answer it. Sending hands the reply back; the
 * caller resumes the run. The chat's banner and the agent editor's Try it
 * both show it.
 */
export const RunReplyBox: React.FC<{ prompt?: string; onSend: (reply: string) => void }> = ({ prompt, onSend }) => {
    const [draft, setDraft] = useState('')
    const send = () => {
        const text = draft.trim()
        if (!text) return
        onSend(text)
        setDraft('')
    }
    return (
        <div
            role="region"
            aria-label="Assistant needs your input"
            data-testid="run-hitl-prompt"
            style={{
                border: '1px solid var(--border-color, #d0d0d0)',
                borderRadius: 8,
                padding: 12,
                background: 'var(--surface-2, #fafafa)',
            }}
        >
            <div style={{ marginBottom: 8, fontWeight: 500 }}>{prompt || 'The assistant needs your input to continue.'}</div>
            <div style={{ display: 'flex', gap: 8 }}>
                <input
                    type="text"
                    value={draft}
                    placeholder="Type your reply…"
                    onChange={e => setDraft(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') send() }}
                    style={{ flex: 1, padding: '6px 8px', borderRadius: 6, border: '1px solid var(--border-color, #d0d0d0)' }}
                />
                <button onClick={send} disabled={!draft.trim()} style={{ padding: '6px 14px', borderRadius: 6 }}>
                    Send
                </button>
            </div>
        </div>
    )
}
