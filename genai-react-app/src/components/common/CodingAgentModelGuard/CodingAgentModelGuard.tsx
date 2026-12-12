import { useEffect } from 'react'
import { useAI } from '../../../context/AIContext'
import { useCodingAgentSelected } from '../../../hooks/useCodingAgentSelected'

/**
 * Keeps one model on while the conversation's agent has a Coding agent step: each model on would
 * run the agent again, and its coding work again in the same folder. Mounted with the app, so it
 * holds on a phone too, where the Models card may never open.
 */
export default function CodingAgentModelGuard(): null {
    const { config, selectedAgentId, setSelectedModelForAIVendor } = useAI()
    const oneModelOnly = useCodingAgentSelected(selectedAgentId)
    const active = config.filter(c => c.aiVendor && c.model && c.model.trim() !== '').map(c => c.aiVendor)
    useEffect(() => {
        if (!oneModelOnly) return
        active.slice(1).forEach(vendor => setSelectedModelForAIVendor(vendor, ''))
        // eslint-disable-next-line react-hooks/exhaustive-deps -- runs when the agent or the models on change
    }, [oneModelOnly, active.join(',')])
    return null
}
