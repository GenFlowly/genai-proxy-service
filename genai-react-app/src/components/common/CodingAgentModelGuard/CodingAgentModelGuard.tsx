import { useEffect, useRef } from 'react'
import { useAI } from '../../../context/AIContext'
import { useCodingAgentSelected } from '../../../hooks/useCodingAgentSelected'

const isOn = (model: string | undefined): boolean => !!model && model.trim() !== ''

/**
 * Keeps one model on while the page's agent has a Coding agent step (Build's Code agent): each
 * model on would run the agent again, and its coding work again in the same folder. Mounted with
 * the app, so it holds on a narrow window too, where the Models card may never open.
 *
 * The rule is the agent's, not the person's setup: the models it turns off come back on once the
 * page's agent no longer needs one model (back to Chat, or a pick without a coding step), each one
 * unless the person picked a model for that vendor meanwhile.
 */
export default function CodingAgentModelGuard(): null {
    const { config, setSelectedModelForAIVendor } = useAI()
    const oneModelOnly = useCodingAgentSelected()
    const turnedOff = useRef(new Map<string, string>())
    const active = config.filter(c => c.aiVendor && isOn(c.model))
    useEffect(() => {
        if (oneModelOnly) {
            active.slice(1).forEach(c => {
                turnedOff.current.set(c.aiVendor, c.model)
                setSelectedModelForAIVendor(c.aiVendor, '')
            })
            return
        }
        const restore = turnedOff.current
        turnedOff.current = new Map()
        restore.forEach((model, vendor) => {
            if (!isOn(config.find(c => c.aiVendor === vendor)?.model)) setSelectedModelForAIVendor(vendor, model)
        })
        // eslint-disable-next-line react-hooks/exhaustive-deps -- runs when the agent or the models on change
    }, [oneModelOnly, active.map(c => c.aiVendor).join(',')])
    return null
}
