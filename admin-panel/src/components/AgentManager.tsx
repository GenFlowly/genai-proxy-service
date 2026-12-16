import { useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { AIVendor } from '../constants/vendors'
import { useVendorDisplayNames } from '../lib/vendorNames'
import { REQUEST_TYPE_VARIABLES, RequestType } from '../constants/requestTypes'
import {
    AgentResponse,
    GenerationNodeConfig,
    RequestAgentMapStatus,
} from '../models/requestAgents.models'
import { InstructionResponse } from '../models/instructions.models'
import { queries } from '../api/queries'
import { createAgent, updateAgent } from '../services/requestAgentsService'
import { useToast } from '../shell/ToastContext'

type CreateAgentForm = {
    name: string
    instructionId: string
    outputFormat: 'text' | 'json'
    vendor: string // '' = no preference (system failover picks the model)
    model: string
    /** '' = vendor default; else none|low|medium|high */
    thinkingLevel: string
    inputTemplate: string
}

const emptyCreateForm = (): CreateAgentForm => ({
    name: '',
    instructionId: '',
    outputFormat: 'text',
    vendor: '',
    model: '',
    thinkingLevel: '',
    inputTemplate: '',
})

/** The entry node of a GENERATION agent, or null for other graph shapes (e.g. the RAG default graph). */
export function generationNode(agent: AgentResponse) {
    const node = agent.nodes.find((n) => n.nodeId === agent.entryPoint)
    return node?.nodeType === 'GENERATION' ? node : null
}

export function parseConfig(config: string): GenerationNodeConfig | null {
    try {
        return JSON.parse(config) as GenerationNodeConfig
    } catch {
        return null
    }
}

/**
 * Create/edit form for prompt-template agents (an instruction wrapped with
 * generation settings). Pass `editingAgent` to edit an existing GENERATION
 * agent; otherwise the form creates a new one. Mapping an agent to a default
 * action happens on the Default Actions Mapping page.
 */
export default function AgentManager({
    editingAgent,
    mapEntries,
    onCancel,
    onChanged,
}: {
    editingAgent: AgentResponse | null
    /** Action registry from the map-status API — drives the variable hints. */
    mapEntries: RequestAgentMapStatus[]
    onCancel: () => void
    onChanged: () => Promise<void> | void
}) {
    const vendorDisplayName = useVendorDisplayNames()
    const { showToast, showError } = useToast()
    const instructionsQuery = useQuery(queries.instructions())

    // Only instructions this account created (shared/public ones from other
    // customers are not prompt-template candidates), latest version of each
    const instructions = useMemo(() => {
        const latestById = new Map<string, InstructionResponse>()
        for (const instruction of instructionsQuery.data?.instructions ?? []) {
            if (instruction.role !== 'OWNER') continue
            const existing = latestById.get(instruction.id)
            if (!existing || instruction.version > existing.version) {
                latestById.set(instruction.id, instruction)
            }
        }
        return [...latestById.values()].sort((a, b) => a.name.localeCompare(b.name))
    }, [instructionsQuery.data])

    const [form, setForm] = useState<CreateAgentForm>(emptyCreateForm())
    const updateForm = (patch: Partial<CreateAgentForm>) =>
        setForm((prev) => ({ ...prev, ...patch }))
    // instructionVersion/maxTokens have no form fields — carry the original
    // values through an edit instead of silently dropping them.
    const [editing, setEditing] = useState<{
        graphId: string
        nodeId: string
        instructionVersion: number | null
        maxTokens: number | null
    } | null>(null)
    const [creating, setCreating] = useState(false)
    // No system key for the vendor (or a failed fetch) leaves the list empty:
    // the model field stays free-text, which is all it needs.
    const vendorModels = useQuery({ ...queries.systemVendorModels(form.vendor), enabled: form.vendor !== '' })

    // Sync the form with the agent the parent wants edited (or reset to
    // create mode when it clears).
    useEffect(() => {
        if (!editingAgent) {
            setEditing(null)
            setForm(emptyCreateForm())
            return
        }
        const node = generationNode(editingAgent)
        const config = node ? parseConfig(node.config) : null
        if (!node || !config) {
            setEditing(null)
            setForm(emptyCreateForm())
            return
        }
        setEditing({
            graphId: editingAgent.graphId,
            nodeId: node.nodeId,
            instructionVersion: config.instruction_version ?? null,
            maxTokens: config.max_tokens ?? null,
        })
        setForm({
            name: editingAgent.name,
            instructionId: config.instruction_id,
            outputFormat: config.output_format === 'json' ? 'json' : 'text',
            vendor: config.model_preference?.vendor ?? '',
            model: config.model_preference?.model ?? '',
            thinkingLevel: config.thinking_level ?? '',
            inputTemplate: config.input_template ?? '',
        })
    }, [editingAgent])

    /** GENERATION node config JSON for the current form (snake_case wire shape). */
    const composeNodeConfig = (): string => {
        const config: GenerationNodeConfig = {
            instruction_id: form.instructionId,
            input_template: form.inputTemplate,
            output_format: form.outputFormat,
        }
        if (editing?.instructionVersion != null) config.instruction_version = editing.instructionVersion
        if (editing?.maxTokens != null) config.max_tokens = editing.maxTokens
        if (form.vendor) config.model_preference = { vendor: form.vendor, model: form.model.trim() }
        if (form.thinkingLevel) config.thinking_level = form.thinkingLevel
        return JSON.stringify(config)
    }

    const handleSubmitAgent = async () => {
        if (!form.name.trim() || !form.instructionId) return
        if (form.vendor && !form.model.trim()) {
            showToast('Pick a model for the selected vendor (or clear the vendor)')
            return
        }
        setCreating(true)
        try {
            if (editing) {
                await updateAgent(editing.graphId, {
                    name: form.name.trim(),
                    nodes: [
                        {
                            nodeId: editing.nodeId,
                            name: form.name.trim(),
                            config: composeNodeConfig(),
                        },
                    ],
                })
                showToast(`Agent ${editing.graphId} updated — mapped request types pick it up within ~1 minute`)
            } else {
                const created = await createAgent({
                    name: form.name.trim(),
                    instructionId: form.instructionId,
                    outputFormat: form.outputFormat,
                    modelPreference: form.vendor
                        ? { aiVendor: form.vendor, model: form.model.trim() }
                        : null,
                    thinkingLevel: form.thinkingLevel || null,
                    inputTemplate: form.inputTemplate,
                })
                showToast(`Agent created: ${created.graphId} — map it on the Default Actions Mapping page`)
            }
            await onChanged()
        } catch (e) {
            showError(e, 'Failed to save agent')
        } finally {
            setCreating(false)
        }
    }

    return (
        <div className="form-card">
            <h4>{editing ? `Edit agent ${editing.graphId}` : 'New agent'}</h4>
            <label>
                Name
                <input
                    type="text"
                    placeholder="e.g. Persona Generator v2"
                    value={form.name}
                    disabled={creating}
                    onChange={(e) => updateForm({ name: e.target.value })}
                />
            </label>
            <label>
                Prompt instruction (system prompt template)
                <select
                    value={form.instructionId}
                    disabled={creating}
                    onChange={(e) => updateForm({ instructionId: e.target.value })}
                >
                    <option value="">Select an instruction…</option>
                    {instructions.map((instruction) => (
                        <option key={instruction.id} value={instruction.id}>
                            {instruction.name} ({instruction.id}, v{instruction.version})
                        </option>
                    ))}
                </select>
            </label>
            <div className="config-row">
                <label className="config-field">
                    Output format
                    <select
                        value={form.outputFormat}
                        disabled={creating}
                        onChange={(e) =>
                            updateForm({ outputFormat: e.target.value as 'text' | 'json' })
                        }
                    >
                        <option value="text">Text</option>
                        <option value="json">JSON</option>
                    </select>
                </label>
                <label className="config-field">
                    Model preference
                    <select
                        value={form.vendor}
                        disabled={creating}
                        onChange={(e) => updateForm({ vendor: e.target.value, model: '' })}
                    >
                        <option value="">Platform default (persona: system failover)</option>
                        {Object.values(AIVendor).map((vendor) => (
                            <option key={vendor} value={vendor}>
                                {vendorDisplayName(vendor)}
                            </option>
                        ))}
                    </select>
                </label>
                <label className="config-field">
                    Reasoning effort
                    <select
                        value={form.thinkingLevel}
                        disabled={creating}
                        onChange={(e) => updateForm({ thinkingLevel: e.target.value })}
                        data-testid="agent-thinking-level"
                    >
                        <option value="">Vendor default</option>
                        <option value="none">None (fastest)</option>
                        <option value="low">Low</option>
                        <option value="medium">Medium</option>
                        <option value="high">High</option>
                    </select>
                </label>
                {form.vendor && (
                    <label className="config-field grow">
                        Model
                        <input
                            type="text"
                            list="request-agent-model-options"
                            placeholder="e.g. gpt-5"
                            value={form.model}
                            disabled={creating}
                            onChange={(e) => updateForm({ model: e.target.value })}
                        />
                        <datalist id="request-agent-model-options">
                            {(vendorModels.data ?? []).map((model) => (
                                <option key={model} value={model} />
                            ))}
                        </datalist>
                    </label>
                )}
            </div>
            <label>
                Input template (user message)
                <input
                    type="text"
                    placeholder="e.g. {{instructionText}}"
                    value={form.inputTemplate}
                    disabled={creating}
                    onChange={(e) => updateForm({ inputTemplate: e.target.value })}
                />
            </label>
            <div className="placeholder-hints">
                Available template variables (system prompt + input template) by action:
                {mapEntries.length > 0
                    ? mapEntries.map((entry) => (
                          <div key={entry.requestType}>
                              <strong>{entry.displayName ?? entry.requestType}</strong>:{' '}
                              {(
                                  entry.templateVariables ??
                                  REQUEST_TYPE_VARIABLES[entry.requestType as RequestType] ??
                                  []
                              ).join(', ')}
                          </div>
                      ))
                    : Object.values(RequestType).map((rt) => (
                          <div key={rt}>
                              <strong>{rt}</strong>: {REQUEST_TYPE_VARIABLES[rt].join(', ')}
                          </div>
                      ))}
            </div>
            <div className="form-actions">
                <button
                    className="primary"
                    disabled={creating || !form.name.trim() || !form.instructionId}
                    onClick={() => void handleSubmitAgent()}
                >
                    {creating ? 'Saving…' : editing ? 'Save changes' : 'Create agent'}
                </button>
                <button disabled={creating} onClick={onCancel}>
                    Cancel
                </button>
            </div>
        </div>
    )
}
