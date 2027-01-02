import { CustomerRequestAgentStatus } from '../services/requestAgentsService'
import { missingModelNotes } from './missingModelNotes'

const status = (graphId: string, missing: boolean): CustomerRequestAgentStatus => ({
    requestType: 'INSTRUCTION_PERSONA', displayName: 'Persona', templateVariables: [],
    entry: {
        scope: 'c', requestType: 'INSTRUCTION_PERSONA', mapKey: 'k', graphId, enabled: true,
        missingModel: missing ? { aiVendor: 'OPENAI', model: 'gpt-4', runsOn: 'gpt-5.4-nano' } : null,
    },
})
const step = (nodeId: string, model: string, vendor = 'OPENAI') => ({ nodeId, config: JSON.stringify({ model_preference: { vendor, model } }) })

test('the step that names the missing model says which one runs', () => {
    const nodes = [step('a', 'gpt-4'), step('b', 'gpt-4', 'CLAUDE'), { nodeId: 'c', config: 'no json' }, { nodeId: 'd', config: '' }]
    expect(missingModelNotes([status('g', true)], 'g', nodes)).toEqual({ a: 'gpt-5.4-nano' })
})

test('no note once the step names another model, for another agent, or with nothing missing', () => {
    expect(missingModelNotes([status('g', true)], 'g', [step('a', 'gpt-5.4-nano')])).toEqual({})
    expect(missingModelNotes([status('other', true)], 'g', [step('a', 'gpt-4')])).toEqual({})
    expect(missingModelNotes([status('g', false)], 'g', [step('a', 'gpt-4')])).toEqual({})
})
