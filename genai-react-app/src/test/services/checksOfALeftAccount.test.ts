import { checkAgentDraft } from '../../services/agentsService'
import { checkAgentSpec, renderAgentSpec } from '../../services/agentSpecService'
import { discoverMcpConnector, importSpecConnector, previewSpecConnector } from '../../services/connectorsService'
import { clearHostRefusal, getHostRefusal } from '../../stores/hostRefusalStore'
import { setPageAccount } from '../../utils/accountFetch'
import { hostToken } from '../../utils/macBridge'

const graph = { name: 'a', nodes: [], edges: [] } as any
const token = hostToken('cust-a')

describe('a POST that changes nothing, failed after its account left the page (UA-852)', () => {
    const originalFetch = global.fetch
    beforeEach(() => {
        clearHostRefusal()
        setPageAccount(hostToken('cust-b'))
        const refused = { ok: false, status: 400, statusText: '', json: async () => ({}), clone: () => refused }
        global.fetch = jest.fn().mockResolvedValue(refused) as any
    })
    afterEach(() => {
        setPageAccount(undefined)
        global.fetch = originalFetch
    })

    it.each<[string, () => Promise<unknown>, string | undefined]>([
        ["the editor's check of an agent", () => checkAgentDraft(token, graph, undefined), undefined],
        ['the check of a spec', () => checkAgentSpec(token, 'name: a', 'yaml'), undefined],
        ["an agent's spec as text", () => renderAgentSpec(token, graph, undefined, 'yaml'), undefined],
        ["the preview of an API's tools", () => previewSpecConnector(token, { specUrl: 'https://crm.example.com/openapi.json' } as any), undefined],
        ["the list of a server's tools", () => discoverMcpConnector(token, { serverUrl: 'https://crm.example.com/mcp' } as any), undefined],
        ['but the import of its tools is a change', () => importSpecConnector(token, { operations: [] } as any), 'LEFT_CHANGE_NOT_DONE'],
    ])('is told to nobody: %s', async (_what, call, told) => {
        await expect(call()).rejects.toThrow()
        expect(global.fetch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ method: 'POST' }))
        expect(getHostRefusal()?.code).toBe(told)
    })
})
