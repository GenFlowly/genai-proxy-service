import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { InputSelectWithHint, InputTextWithHint, PillButton, SettingsCard } from '@genflowly/component-library'
import { queries } from '../../api/queries'
import { AIVendor } from '../../constants/vendors'
import { actionLabel, actionVariables, AGENT_CATEGORIES, categoryLabel, generationNode, parseConfig } from '../../lib/agents'
import { latestOwnedInstructions } from '../../lib/instructions'
import { useVendorDisplayNames } from '../../lib/vendorNames'
import { AgentResponse, GenerationNodeConfig, RequestAgentMapStatus } from '../../models/requestAgents.models'
import { createAgent, updateAgent } from '../../services/requestAgentsService'
import { useShell } from '../../shell/ShellContext'
import { useToast } from '../../shell/ToastContext'
import styles from './AgentSettingsForm.module.css'

/** The pickers' stand-ins for "nothing pinned": the select keeps '' for its placeholder. */
const PLATFORM_DEFAULT = 'platform-default'
const VENDOR_DEFAULT = 'vendor-default'

interface FormValues {
    name: string
    category: string
    instructionId: string
    outputFormat: 'text' | 'json'
    vendor: string
    model: string
    thinkingLevel: string
    inputTemplate: string
}

function valuesOf(agent: AgentResponse | null): FormValues {
    const node = agent ? generationNode(agent) : null
    const config = node ? parseConfig(node.config) : null
    return {
        name: agent?.name ?? '',
        category: agent?.category ?? 'CONVERSATION',
        instructionId: config?.instruction_id ?? '',
        outputFormat: config?.output_format === 'json' ? 'json' : 'text',
        vendor: config?.model_preference?.vendor ?? PLATFORM_DEFAULT,
        model: config?.model_preference?.model ?? '',
        thinkingLevel: config?.thinking_level ?? VENDOR_DEFAULT,
        inputTemplate: config?.input_template ?? '',
    }
}

interface AgentSettingsFormProps {
    /** The one-step agent to edit; null creates one. */
    agent: AgentResponse | null
    /** The actions, for the variables each one fills. */
    mapEntries: RequestAgentMapStatus[]
    onCancel: () => void
    onSaved: (agent: AgentResponse) => void | Promise<void>
}

/**
 * Settings of a one-step agent (an instruction wrapped with generation settings), the kind the
 * default actions run: new, or an existing one edited in place. Fields the form doesn't show
 * (instruction version, max tokens) keep their stored values through an edit.
 */
export default function AgentSettingsForm({ agent, mapEntries, onCancel, onSaved }: AgentSettingsFormProps) {
    const { isPhone } = useShell()
    const { showToast, showError } = useToast()
    const vendorName = useVendorDisplayNames()
    const instructionsQuery = useQuery(queries.instructions())
    const [values, setValues] = useState<FormValues>(() => valuesOf(agent))
    const [saving, setSaving] = useState(false)
    const pinnedVendor = values.vendor !== PLATFORM_DEFAULT ? values.vendor : ''
    const modelsQuery = useQuery({ ...queries.systemVendorModels(pinnedVendor), enabled: pinnedVendor !== '' })
    const models = modelsQuery.data ?? []

    const instructions = useMemo(
        () => latestOwnedInstructions(instructionsQuery.data?.instructions).sort((a, b) => a.name.localeCompare(b.name)),
        [instructionsQuery.data]
    )
    // The system-key vendors, and a vendor an existing agent pins that is not one of them
    const vendorChoices: string[] = Object.values(AIVendor)
    if (pinnedVendor && !vendorChoices.includes(pinnedVendor)) vendorChoices.push(pinnedVendor)
    const set = (patch: Partial<FormValues>) => setValues((current) => ({ ...current, ...patch }))
    const layout = isPhone ? 'stacked' : 'inline'
    const testId = (field: string) => `agent-form-${field}`

    const node = agent ? generationNode(agent) : null
    const stored = node ? parseConfig(node.config) : null

    const nodeConfig = (): string => {
        const config: GenerationNodeConfig = {
            instruction_id: values.instructionId,
            input_template: values.inputTemplate,
            output_format: values.outputFormat,
        }
        if (stored?.instruction_version != null) config.instruction_version = stored.instruction_version
        if (stored?.max_tokens != null) config.max_tokens = stored.max_tokens
        if (pinnedVendor) config.model_preference = { vendor: pinnedVendor, model: values.model.trim() }
        if (values.thinkingLevel !== VENDOR_DEFAULT) config.thinking_level = values.thinkingLevel
        return JSON.stringify(config)
    }

    const complete = values.name.trim() !== '' && values.instructionId !== '' && (!pinnedVendor || values.model.trim() !== '')

    const save = async () => {
        if (!complete) return
        setSaving(true)
        try {
            if (agent && node) {
                const saved = await updateAgent(agent.graphId, {
                    name: values.name.trim(),
                    nodes: [{ nodeId: node.nodeId, name: values.name.trim(), config: nodeConfig() }],
                })
                showToast(`${saved.name} saved. Actions that run it pick it up within a minute.`)
                await onSaved(saved)
            } else {
                const created = await createAgent({
                    name: values.name.trim(),
                    category: values.category,
                    instructionId: values.instructionId,
                    outputFormat: values.outputFormat,
                    modelPreference: pinnedVendor ? { aiVendor: pinnedVendor, model: values.model.trim() } : null,
                    thinkingLevel: values.thinkingLevel !== VENDOR_DEFAULT ? values.thinkingLevel : null,
                    inputTemplate: values.inputTemplate,
                })
                showToast(`${created.name} created. Map it to an action on Default actions.`)
                await onSaved(created)
            }
        } catch (e) {
            showError(e, 'Failed to save the agent')
        } finally {
            setSaving(false)
        }
    }

    return (
        <SettingsCard title={agent ? `Edit ${agent.name}` : 'New agent'} data-testid="agent-form">
            <div className={styles.fields}>
                <InputTextWithHint
                    hint="Name"
                    value={values.name}
                    placeholder="e.g. Persona Generator v2"
                    onChange={(event) => set({ name: event.target.value })}
                    disabled={saving}
                    layout={layout}
                    className={styles.wide}
                    data-testid={testId('name')}
                />
                {!agent && (
                    <InputSelectWithHint
                        hint="Category"
                        value={values.category}
                        onChange={(category) => set({ category })}
                        options={AGENT_CATEGORIES.map((category) => ({ value: category, label: categoryLabel(category) }))}
                        layout={layout}
                        data-testid={testId('category')}
                    />
                )}
                <InputSelectWithHint
                    hint="Instruction"
                    value={values.instructionId}
                    onChange={(instructionId) => set({ instructionId })}
                    options={instructions.map((instruction) => ({ value: instruction.id, label: `${instruction.name} · v${instruction.version}` }))}
                    placeholder={instructionsQuery.isPending ? 'Loading instructions…' : 'Select an instruction'}
                    layout={layout}
                    className={styles.wide}
                    data-testid={testId('instruction')}
                />
                <InputSelectWithHint
                    hint="Output"
                    value={values.outputFormat}
                    onChange={(format) => set({ outputFormat: format === 'json' ? 'json' : 'text' })}
                    options={[{ value: 'text', label: 'Text' }, { value: 'json', label: 'JSON' }]}
                    layout={layout}
                    data-testid={testId('output')}
                />
                <InputSelectWithHint
                    hint="Reasoning"
                    value={values.thinkingLevel}
                    onChange={(thinkingLevel) => set({ thinkingLevel })}
                    options={[
                        { value: VENDOR_DEFAULT, label: 'Vendor default' },
                        { value: 'none', label: 'None (fastest)' },
                        { value: 'low', label: 'Low' },
                        { value: 'medium', label: 'Medium' },
                        { value: 'high', label: 'High' },
                    ]}
                    layout={layout}
                    data-testid={testId('reasoning')}
                />
                <InputSelectWithHint
                    hint="Vendor"
                    value={values.vendor}
                    onChange={(vendor) => set({ vendor, model: '' })}
                    options={[
                        { value: PLATFORM_DEFAULT, label: 'Platform default' },
                        ...vendorChoices.map((vendor) => ({ value: vendor, label: vendorName(vendor) })),
                    ]}
                    layout={layout}
                    data-testid={testId('vendor')}
                />
                {pinnedVendor && (models.length > 0 ? (
                    <InputSelectWithHint
                        hint="Model"
                        value={values.model}
                        onChange={(model) => set({ model })}
                        options={models.map((model) => ({ value: model, label: model }))}
                        placeholder="Select a model"
                        layout={layout}
                        data-testid={testId('model')}
                    />
                ) : (
                    <InputTextWithHint
                        hint="Model"
                        value={values.model}
                        placeholder={modelsQuery.isFetching ? 'Loading models…' : 'e.g. gpt-5.4-nano'}
                        onChange={(event) => set({ model: event.target.value })}
                        disabled={saving}
                        layout={layout}
                        data-testid={testId('model')}
                    />
                ))}
                <InputTextWithHint
                    hint="Input"
                    value={values.inputTemplate}
                    placeholder="e.g. {{content}}"
                    onChange={(event) => set({ inputTemplate: event.target.value })}
                    disabled={saving}
                    layout={layout}
                    className={styles.wide}
                    data-testid={testId('input')}
                />
            </div>
            {mapEntries.length > 0 && (
                <dl className={styles.variables} aria-label="Variables by action">
                    {mapEntries.map((entry) => (
                        <div key={entry.requestType} className={styles.variableRow}>
                            <dt>{actionLabel(entry)}</dt>
                            <dd className={styles.mono}>{actionVariables(entry).join(' ')}</dd>
                        </div>
                    ))}
                </dl>
            )}
            <div className={styles.buttons}>
                <PillButton label="Cancel" variant="secondary" size="sm" disabled={saving} onClick={onCancel} data-testid={testId('cancel')} />
                <PillButton
                    label={saving ? 'Saving…' : agent ? 'Save changes' : 'Create agent'}
                    size="sm"
                    disabled={saving || !complete}
                    onClick={() => void save()}
                    data-testid={testId('save')}
                />
            </div>
        </SettingsCard>
    )
}
