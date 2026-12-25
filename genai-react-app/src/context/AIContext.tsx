import React, { createContext, useContext, useState, useEffect, useRef, ReactNode } from 'react'
import { InstructionResponse } from '../models/instruction.models'
import { useAuth } from './AuthContext'
import { customerKey, StorageSuffix } from '../utils/storageKeys'
import { contentStorage } from '../utils/contentStorage'

export interface AIConfig {
    /** Vendor id: legacy enum name (OPENAI/CLAUDE/GEMINI) or a BYOK provider id */
    aiVendor: string
    model: string
    /**
     * Reasoning effort for this vendor's responses ('' /undefined = vendor
     * default, else none|low|medium|high). Rides the generate request's
     * aiConfig, where it overrides the agent's node-level thinking_level.
     */
    thinkingLevel?: string
}

interface AIContextType {
    config: AIConfig[]
    setSelectedModelForAIVendor: (aiVendor: string, model: string) => void
    setThinkingLevelForAIVendor: (aiVendor: string, thinkingLevel: string) => void
    activeBlockId: string
    setActiveBlockId: (id: string) => void
    supplementalText: string
    setSupplementalText: (text: string) => void
    customerInstructions: InstructionResponse[]
    systemPrompt: string
    setSystemPrompt: (prompt: string) => void
    selectedInstructionId: string | null
    setSelectedInstructionId: (id: string | null) => void
    isSystemPromptLoaded: boolean
    /**
     * Agent (graph) the user made their default via the picker; null = never
     * picked (falls back to their own default graph, then the System one).
     */
    selectedAgentId: string | null
    setSelectedAgentId: (id: string | null) => void
    /** The Build page's pick, a Code agent, kept apart from Chat's; null = never picked. */
    selectedCodeAgentId: string | null
    setSelectedCodeAgentId: (id: string | null) => void
}

const AIContext = createContext<AIContextType | undefined>(undefined)

export const AIProvider = ({ children }: { children: ReactNode }) => {
    const [config, setConfig] = useState<AIConfig[]>([])
    const [activeBlockId, setActiveBlockId] = useState<string>('')
    const [supplementalText, setSupplementalText] = useState<string>('')
    const { customerInstructions, customerId, aiConfigPreferences, aiVendorAPIKeyStatusList } = useAuth()
    const [systemPrompt, setSystemPrompt] = useState<string>('')
    const [selectedInstructionId, setSelectedInstructionId] = useState<string | null>(null)
    const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null)
    const [selectedCodeAgentId, setSelectedCodeAgentId] = useState<string | null>(null)
    const [agentPrefSeeded, setAgentPrefSeeded] = useState(false)
    const [isSystemPromptLoaded, setIsSystemPromptLoaded] = useState<boolean>(false)
    const [loadedPreferencesSignature, setLoadedPreferencesSignature] = useState<string>('')
    // True once the USER changed a selection this session (via the public
    // setters below). Config content seeded from preferences by this provider
    // itself never sets it — so a fresh server value can overwrite a seed that
    // came from a stale localStorage paint, but never a pick the user made.
    const userMadeSelectionRef = useRef(false)

    // 🔹 Restore: the prompt from the tab's content storage, the picks from localStorage
    useEffect(() => {
        if (customerId) {
            const savedPrompt = contentStorage()?.getItem(customerKey(customerId, StorageSuffix.systemPrompt))
            const savedInstructionId = localStorage.getItem(customerKey(customerId, StorageSuffix.selectedInstructionId))
            const savedAgentId = localStorage.getItem(customerKey(customerId, StorageSuffix.selectedAgentId))
            const savedCodeAgentId = localStorage.getItem(customerKey(customerId, StorageSuffix.selectedCodeAgentId))

            setSystemPrompt(savedPrompt || '')
            setSelectedInstructionId(savedInstructionId || null)
            setSelectedAgentId(savedAgentId || null)
            setSelectedCodeAgentId(savedCodeAgentId || null)
            setIsSystemPromptLoaded(true)
        } else {
            setIsSystemPromptLoaded(false)
        }
    }, [customerId])

    // 🔹 Persist: the prompt is account content (utils/contentStorage.ts), the picks are ids
    useEffect(() => {
        if (customerId && isSystemPromptLoaded) {
            const promptKey = customerKey(customerId, StorageSuffix.systemPrompt)
            const idKey = customerKey(customerId, StorageSuffix.selectedInstructionId)

            if (systemPrompt.trim()) {
                contentStorage()?.setItem(promptKey, systemPrompt)
            } else {
                contentStorage()?.removeItem(promptKey)
            }

            if (selectedInstructionId) {
                localStorage.setItem(idKey, selectedInstructionId)
            } else {
                localStorage.removeItem(idKey)
            }

            const agentKey = customerKey(customerId, StorageSuffix.selectedAgentId)
            if (selectedAgentId) {
                localStorage.setItem(agentKey, selectedAgentId)
            } else {
                localStorage.removeItem(agentKey)
            }

            const codeAgentKey = customerKey(customerId, StorageSuffix.selectedCodeAgentId)
            if (selectedCodeAgentId) {
                localStorage.setItem(codeAgentKey, selectedCodeAgentId)
            } else {
                localStorage.removeItem(codeAgentKey)
            }
        }
    }, [systemPrompt, selectedInstructionId, selectedAgentId, selectedCodeAgentId, customerId, isSystemPromptLoaded])

    // 🔹 Seed both agent selections (Chat's and Build's) from the account
    // preferences once per login. localStorage (this device's last explicit
    // pick) wins over the backend value; later picks are pushed to the backend
    // by the AgentPicker widget.
    useEffect(() => {
        if (!customerId || !isSystemPromptLoaded || agentPrefSeeded || !aiConfigPreferences) return
        const saved = localStorage.getItem(customerKey(customerId, StorageSuffix.selectedAgentId))
        if (!saved && aiConfigPreferences.preferredAgentId) {
            setSelectedAgentId(aiConfigPreferences.preferredAgentId)
        }
        const savedCode = localStorage.getItem(customerKey(customerId, StorageSuffix.selectedCodeAgentId))
        if (!savedCode && aiConfigPreferences.preferredCodeAgentId) {
            setSelectedCodeAgentId(aiConfigPreferences.preferredCodeAgentId)
        }
        setAgentPrefSeeded(true)
    }, [customerId, isSystemPromptLoaded, aiConfigPreferences, agentPrefSeeded])

    // 🔹 Sync backend model preferences into config as soon as they load.
    // This must live here (not in AIVendorWidget): the widget only mounts when
    // the AI settings sidebar/modal is open, so on mobile the config stayed
    // empty until the user opened it.
    useEffect(() => {
        if (!aiConfigPreferences?.preferredModels) return

        const currentSignature = JSON.stringify(aiConfigPreferences.preferredModels)
        if (currentSignature === loadedPreferencesSignature) return

        // Overwrite unless the USER made a selection this session. A non-empty
        // config alone is not enough: on reload the stale localStorage paint
        // seeds the config first, and that seed must lose to the fresh
        // /onboard value arriving moments later — only an actual user pick wins.
        if (!userMadeSelectionRef.current) {
            setConfig(prevConfigs => {
                const next = [...prevConfigs]
                aiConfigPreferences.preferredModels!.forEach(pref => {
                    if (!pref.aiVendor || !pref.model) return
                    // Settings-page saves predating thinkingLevel in
                    // preferredModels only stored it on the vendor key item,
                    // so fall back to the key-status list (as AISettings does)
                    const thinkingLevel = pref.thinkingLevel
                        ?? aiVendorAPIKeyStatusList
                            .find(s => s.aiVendor === pref.aiVendor)?.thinkingLevel
                    const index = next.findIndex(c => c.aiVendor === pref.aiVendor)
                    const base = index !== -1 ? next[index] : { aiVendor: pref.aiVendor, model: '' }
                    const entry: AIConfig = {
                        ...base,
                        model: pref.model,
                        ...(thinkingLevel ? { thinkingLevel } : {}),
                    }
                    if (index !== -1) next[index] = entry
                    else next.push(entry)
                })
                return next
            })
        }
        setLoadedPreferencesSignature(currentSignature)
    }, [aiConfigPreferences, loadedPreferencesSignature, aiVendorAPIKeyStatusList])

    // 🔹 Update or insert vendor+model config safely
    const setSelectedModelForAIVendor = (aiVendor: string, model: string) => {
        if (!aiVendor) return // skip invalid vendor
        userMadeSelectionRef.current = true
        setConfig(prevConfigs => {
            const existingIndex = prevConfigs.findIndex(c => c.aiVendor === aiVendor)

            if (existingIndex !== -1) {
                const updated = [...prevConfigs]
                updated[existingIndex] = {
                    ...updated[existingIndex],
                    aiVendor,
                    model: model ?? updated[existingIndex].model ?? '',
                }
                return updated
            }

            // otherwise add new vendor config
            return [
                ...prevConfigs,
                {
                    aiVendor,
                    model: model ?? '',
                },
            ]
        })
    }

    // 🔹 Per-vendor reasoning effort ('' clears back to the vendor default).
    // Only meaningful once the vendor has a config entry (a model selected).
    const setThinkingLevelForAIVendor = (aiVendor: string, thinkingLevel: string) => {
        if (!aiVendor) return
        userMadeSelectionRef.current = true
        setConfig(prevConfigs =>
            prevConfigs.map(c =>
                c.aiVendor === aiVendor
                    ? { ...c, thinkingLevel: thinkingLevel || undefined }
                    : c
            )
        )
    }



    return (
        <AIContext.Provider
            value={{
                config,
                setSelectedModelForAIVendor,
                setThinkingLevelForAIVendor,
                activeBlockId,
                setActiveBlockId,
                supplementalText,
                setSupplementalText,
                customerInstructions,
                systemPrompt,
                setSystemPrompt,
                selectedInstructionId,
                setSelectedInstructionId,
                isSystemPromptLoaded,
                selectedAgentId,
                setSelectedAgentId,
                selectedCodeAgentId,
                setSelectedCodeAgentId,
            }}
        >
            {children}
        </AIContext.Provider>
    )
}

export const useAI = (): AIContextType => {
    const ctx = useContext(AIContext)
    if (!ctx) {
        // Graceful fallback instead of throwing
        console.warn('useAI must be used within AIProvider — returning fallback.')
        return {
            config: [],
            setSelectedModelForAIVendor: () => { },
            setThinkingLevelForAIVendor: () => { },
            activeBlockId: '',
            setActiveBlockId: () => { },
            supplementalText: '',
            setSupplementalText: () => { },
            customerInstructions: [],
            systemPrompt: '',
            setSystemPrompt: () => { },
            selectedInstructionId: null,
            setSelectedInstructionId: () => { },
            isSystemPromptLoaded: false,
            selectedAgentId: null,
            setSelectedAgentId: () => { },
            selectedCodeAgentId: null,
            setSelectedCodeAgentId: () => { },
        }
    }
    return ctx
}
