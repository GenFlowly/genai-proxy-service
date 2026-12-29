import { clearCodingPreference, saveCodingPreference } from '../../services/codingPreferencesService'
import {
    assignConversationToProject,
    pinConversation,
    renameProject,
    unassignConversationFromProject,
    unpinConversation,
} from '../../services/conversationHistoryService'
import { shareConversation, unshareConversation } from '../../services/conversationService'
import { deleteToolCredentials, storeToolCredentials } from '../../services/customerToolsService'
import { EmbeddingVendor, deleteEmbeddingKey, storeEmbeddingKey } from '../../services/embeddingKeysService'
import { shareInstruction, unshareInstruction } from '../../services/instructionService'
import { sealForAccount } from '../../services/keySealing'
import { blockSharedItemOwner, blockUser, unblock, unblockSharedItemOwner, unblockUser } from '../../services/moderationService'
import { sharePart, unsharePart } from '../../services/partService'
import { deleteRequestAgentMapping, putRequestAgentMapping } from '../../services/requestAgentsService'
import { saveAIConfigPreferences } from '../../services/saveAIConfigService'
import { OwnersOnlyError, SharingError, SharingFailure, forgetGrants, saveSharing, setInLibrary } from '../../services/sharingService'
import { storeCustomerVectorDBConfig } from '../../services/storeCustomerVectorDBConfigService'
import { storeCustomerVendorApiKey, storeCustomerVendorConfig } from '../../services/storeCustomerVendorApiKeysService'
import { updateDiscoverability } from '../../services/userService'
import { getAiPreferences, replaceAiPreferences } from '../../stores/aiPreferencesStore'
import { endpoints } from '../../config/endpoints'
import { setPageAccount } from '../../utils/accountFetch'
import { ModelsGaveWayError, isReplaced } from '../../utils/changeOrder'
import { hostToken } from '../../utils/macBridge'
import { needsNetwork } from '../../utils/repeatRule'

jest.mock('../../services/keySealing', () => ({
    forgetSealingKey: () => {},
    sealForAccount: jest.fn(),
    sealingKey: async () => ({ local: true }),
}))

type Call = () => Promise<unknown>

const needsNetworkHere = () => needsNetwork(endpoints.partsShare)

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve() }
const pass = async (ms: number) => {
    await flush()
    jest.advanceTimersByTime(ms)
    await flush()
}
/** Longer than every wait of a call together. */
const EVERY_WAIT_MS = 5000

const requests = () => (global.fetch as jest.Mock).mock.calls.map(([url, init]) => [init.method, String(url), init.body ?? ''].join(' '))
/** What the calls get, in turn; after that, each one is done. */
const serve = (...statuses: (number | 'lost')[]) => {
    global.fetch = jest.fn(async () => {
        const status = statuses.shift() ?? 200
        if (status === 'lost') throw new TypeError('Failed to fetch')
        return new Response('{}', { status })
    }) as unknown as typeof fetch
}

const prefer = (aiConfigPreferences: Parameters<typeof saveAIConfigPreferences>[1]['aiConfigPreferences']): Call => () => saveAIConfigPreferences('tok', { aiConfigPreferences })
const models = (...vendors: string[]) => prefer({ preferredModels: vendors.map(aiVendor => ({ aiVendor, model: 'm' })) })
const vendorModel = (aiVendor: string, model = 'm'): Call => () => storeCustomerVendorConfig('tok', { aiVendor, model, priority: 1 })
const toolKey = (toolType: string, parts: object): Call => () => storeToolCredentials('tok', { toolType, authType: 'API_KEY', ...parts }, 'CU-1')
const vectorDb = (vendor: string, token: string): Call => () => storeCustomerVectorDBConfig('tok', { vendor, endpoint: 'https://db.example.com', token } as Parameters<typeof storeCustomerVectorDBConfig>[1])

beforeEach(() => {
    jest.useFakeTimers()
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
    replaceAiPreferences('CU-1', {})
})

afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
})

/** The older change, the newer one of the same thing, and one of something else, which it goes on beside. */
const PAIRS: [string, Call, Call, Call][] = [
    ['a context setting', prefer({ contextSummarizeAtPercent: 60 }), prefer({ contextSummarizeAtPercent: 80 }), prefer({ contextTurnsPerSnapshot: 8 })],
    ['the snapshot model', prefer({ contextSnapshotModel: { aiVendor: 'OPENAI', model: 'a' } }), prefer({ contextSnapshotModel: { aiVendor: '', model: '' } }), prefer({ contextSnapshotSize: 'large' })],
    ['the models', models('OPENAI'), models('CLAUDE'), prefer({ indexChats: true })],
    ['the models, then one on its own page', models('OPENAI', 'CLAUDE'), vendorModel('CLAUDE'), vendorModel('xai')],
    ['one model, then all of them', vendorModel('CLAUDE'), models('OPENAI', 'CLAUDE'), models('OPENAI')],
    ['one model', vendorModel('CLAUDE', 'a'), vendorModel('CLAUDE', 'b'), vendorModel('OPENAI')],
    ['the agent of a request type', () => putRequestAgentMapping('tok', 'TITLE', 'a'), () => putRequestAgentMapping('tok', 'TITLE', 'b'), () => putRequestAgentMapping('tok', 'MEMORY', 'b')],
    ['the agent of a request type, then none', () => putRequestAgentMapping('tok', 'TITLE', 'a'), () => deleteRequestAgentMapping('tok', 'TITLE'), () => deleteRequestAgentMapping('tok', 'MEMORY')],
    ['no agent of its own, then one', () => deleteRequestAgentMapping('tok', 'TITLE'), () => putRequestAgentMapping('tok', 'TITLE', 'a'), () => putRequestAgentMapping('tok', 'MEMORY', 'a')],
    ['what a coding agent may do', () => saveCodingPreference('tok', 'chat', 'C1', { level: 'edit_and_run' }), () => saveCodingPreference('tok', 'chat', 'C1', { level: 'read' }), () => saveCodingPreference('tok', 'project', 'C1', { level: 'read' })],
    ['what a coding agent may do, then cleared', () => saveCodingPreference('tok', 'chat', 'C1', { level: 'edit_and_run' }), () => clearCodingPreference('tok', 'chat', 'C1'), () => clearCodingPreference('tok', 'chat', 'C2')],
    ['an embedding key, then removed', () => storeEmbeddingKey('tok', EmbeddingVendor.VOYAGE, 'k'), () => deleteEmbeddingKey('tok', EmbeddingVendor.VOYAGE), () => deleteEmbeddingKey('tok', EmbeddingVendor.HUGGINGFACE)],
    ['no embedding key, then one', () => deleteEmbeddingKey('tok', EmbeddingVendor.VOYAGE), () => storeEmbeddingKey('tok', EmbeddingVendor.VOYAGE, 'k'), () => storeEmbeddingKey('tok', EmbeddingVendor.HUGGINGFACE, 'k')],
    ['a provider key', () => storeCustomerVendorApiKey('tok', { aiVendor: 'OPENAI', apiKey: 'a' }), () => storeCustomerVendorApiKey('tok', { aiVendor: 'OPENAI', apiKey: 'b' }), vendorModel('OPENAI')],
    ['the vector database', vectorDb('ZILLIZ', 'a'), vectorDb('OTHER', 'b'), toolKey('CRM', { credentials: { api_key: 'b' } })],
    ['the key of a tool, then removed', toolKey('WEB_SEARCH', { credentials: { api_key: 'k' } }), () => deleteToolCredentials('tok', 'WEB_SEARCH'), () => deleteToolCredentials('tok', 'CRM')],
    ['the settings of a tool, then removed', toolKey('WEB_SEARCH', { settings: { max: '3' } }), () => deleteToolCredentials('tok', 'WEB_SEARCH'), toolKey('WEB_SEARCH', { credentials: { api_key: 'k' } })],
    ['the key of a tool', toolKey('WEB_SEARCH', { credentials: { api_key: 'a' } }), toolKey('WEB_SEARCH', { credentials: { api_key: 'b' } }), toolKey('WEB_SEARCH', { settings: { max: '3' } })],
    ['no key of a tool, then one', () => deleteToolCredentials('tok', 'WEB_SEARCH'), toolKey('WEB_SEARCH', { credentials: { api_key: 'b' } }), toolKey('CRM', { credentials: { api_key: 'b' } })],
    ['a pin, then unpinned', () => pinConversation('tok', 'C1'), () => unpinConversation('tok', 'C1'), () => unpinConversation('tok', 'C2')],
    ['an unpin, then pinned', () => unpinConversation('tok', 'C1'), () => pinConversation('tok', 'C1'), () => assignConversationToProject('tok', 'C1', 'P1')],
    ['the project of a chat', () => assignConversationToProject('tok', 'C1', 'P1'), () => assignConversationToProject('tok', 'C1', 'P2'), () => assignConversationToProject('tok', 'C2', 'P1')],
    ['the project of a chat, then none', () => assignConversationToProject('tok', 'C1', 'P1'), () => unassignConversationFromProject('tok', 'C1'), () => unassignConversationFromProject('tok', 'C2')],
    ['no project of a chat, then one', () => unassignConversationFromProject('tok', 'C1'), () => assignConversationToProject('tok', 'C1', 'P1'), () => pinConversation('tok', 'C1')],
    ['the name of a project', () => renameProject('tok', 'P1', 'a'), () => renameProject('tok', 'P1', 'b'), () => renameProject('tok', 'P2', 'b')],
    ['a block, then lifted', () => blockUser('tok', 'CU-2'), () => unblockUser('tok', 'CU-2'), () => unblockUser('tok', 'CU-3')],
    ['a lifted block, then blocked', () => unblockUser('tok', 'CU-2'), () => blockUser('tok', 'CU-2'), () => blockUser('tok', 'CU-3')],
    ["a lifted block of an item's owner, then blocked", () => unblockSharedItemOwner('tok', 'PART', 'P1'), () => blockSharedItemOwner('tok', 'PART', 'P1'), () => blockSharedItemOwner('tok', 'PART', 'P2')],
    ["the same from the list, which names the item in the person's place", () => unblock('tok', { customerId: 'item:PART:P1', blockedAt: '', entityType: 'PART', entityId: 'P1' }), () => blockSharedItemOwner('tok', 'PART', 'P1', 'item:PART:P1'), () => blockSharedItemOwner('tok', 'INSTRUCTION', 'P1')],
    ['a lifted block of a person, then blocked by an item of theirs', () => unblockUser('tok', 'CU-2'), () => blockSharedItemOwner('tok', 'PART', 'P1', 'CU-2'), () => blockSharedItemOwner('tok', 'PART', 'P2', 'CU-3')],
    ['access to a chat, then removed', () => shareConversation('tok', 'C1', 'CU-2', 'EDIT'), () => unshareConversation('tok', 'C1', 'CU-2'), () => unshareConversation('tok', 'C1', 'CU-3')],
    ['access to an instruction, then removed', () => shareInstruction('tok', 'I1', 'CU-2', 'EDIT'), () => unshareInstruction('tok', 'I1', 'CU-2'), () => unshareInstruction('tok', 'I2', 'CU-2')],
    ['access to a part, then removed', () => sharePart('tok', 'P1', 'CU-2', 'EDIT'), () => unsharePart('tok', 'P1', 'CU-2'), () => unsharePart('tok', 'P1', 'PUBLIC')],
    ['a role', () => shareConversation('tok', 'X1', 'CU-2', 'EDIT'), () => shareConversation('tok', 'X1', 'CU-2', 'VIEW'), () => shareInstruction('tok', 'X1', 'CU-2', 'VIEW')],
]

describe('an older change that waits to be sent again gives up once a newer one of the same thing has begun (UA-851)', () => {
    test.each(PAIRS)('%s', async (_what, older, newer) => {
        serve(500)
        const settled = older().catch(error => error)
        await pass(10)
        const [first] = requests()
        await newer()
        await pass(EVERY_WAIT_MS)
        expect(requests()).toHaveLength(2)
        expect(requests()[1]).not.toBe(first)
        expect(isReplaced(await settled)).toBe(true)
    })

    test.each(PAIRS)('%s: a change of something else leaves it be', async (_what, older, _newer, other) => {
        serve(500)
        const settled = older()
        await pass(10)
        const [first] = requests()
        await other()
        await pass(EVERY_WAIT_MS)
        await settled
        expect(requests()).toHaveLength(3)
        expect(requests()[2]).toBe(first)
    })
})

test.each<[string, Call, Call]>([
    ['the models without one that its own page sets meanwhile', models('OPENAI'), vendorModel('CLAUDE')],
    ['one model that the list then leaves out', vendorModel('CLAUDE'), models('OPENAI')],
])('%s: also a model that only the page had is one of them', async (_what, older, newer) => {
    replaceAiPreferences('CU-1', { preferredModels: [{ aiVendor: 'CLAUDE', model: 'm' }] })
    serve(500)
    const settled = older().catch(error => error)
    await pass(10)
    await newer()
    await pass(EVERY_WAIT_MS)
    expect(isReplaced(await settled)).toBe(true)
    expect(requests()).toHaveLength(2)
})

test('the newer setting is also what the page keeps', async () => {
    serve(500)
    const settled = prefer({ contextSummarizeAtPercent: 60 })().catch(error => error)
    await pass(10)
    await prefer({ contextSummarizeAtPercent: 80 })()
    await pass(EVERY_WAIT_MS)
    await settled
    expect(getAiPreferences()?.contextSummarizeAtPercent).toBe(80)
})

test("the models that gave way to one on its provider's own page: nobody else sets the others, so it says which one", async () => {
    serve(500)
    const older = models('OPENAI', 'CLAUDE')().catch(error => error)
    await pass(10)
    await vendorModel('CLAUDE')()
    await pass(EVERY_WAIT_MS)
    expect(await older).toBeInstanceOf(ModelsGaveWayError)
    expect(await older).toMatchObject({ vendor: 'CLAUDE' })

    serve(500)
    const replaced = models('OPENAI', 'CLAUDE')().catch(error => error)
    await pass(10)
    await vendorModel('CLAUDE')()
    await models('OPENAI')()
    await pass(EVERY_WAIT_MS)
    expect(isReplaced(await replaced)).toBe(true)
    expect(await replaced).not.toBeInstanceOf(ModelsGaveWayError)
})

test('being found by others: the older one is no failure, and the page keeps what the newer one set', async () => {
    serve('lost')
    const settled = updateDiscoverability('tok', true)
    await pass(10)
    await updateDiscoverability('tok', false)
    await pass(EVERY_WAIT_MS)
    expect(requests()).toHaveLength(2)
    expect(await settled).toBe(true)
})

test('a key still being sealed when it is removed again is not sent at all', async () => {
    serve()
    let sealed = (_value: null) => {}
    ;(sealForAccount as jest.Mock).mockReturnValueOnce(new Promise(resolve => { sealed = resolve }))
    const settled = storeEmbeddingKey('tok', EmbeddingVendor.VOYAGE, 'k').catch(error => error)
    await pass(10)
    await deleteEmbeddingKey('tok', EmbeddingVendor.VOYAGE)
    sealed(null)
    expect(isReplaced(await settled)).toBe(true)
    expect(requests()).toHaveLength(1)
})

describe('saving who can use an item (UA-851)', () => {
    /** An older save ends when it is done, or in the error that leaves its say to a newer one. */
    const olderSave = (...save: Parameters<typeof saveSharing>) => saveSharing(...save).catch(error => { if (!isReplaced(error)) throw error })
    const user = (customerId: string, role?: 'VIEW' | 'EDIT') => ({ customerId, username: customerId, role })
    const KINDS = ['conversation', 'instruction', 'part'] as const

    test.each(KINDS)('%s: takes access away first, then gives each person their role', async kind => {
        serve()
        await saveSharing('tok', kind, 'X1', [user('CU-2', 'EDIT'), user('CU-3')], [user('CU-4')], false)
        const sent = requests()
        expect(sent.map(request => request.split(' ')[0])).toEqual(['DELETE', 'POST', 'POST'])
        expect(sent[0]).toContain('targetCustomerId=CU-4')
        expect(sent[1]).toContain('"targetCustomerId":"CU-2","role":"EDIT"')
        expect(sent[2]).toContain('"targetCustomerId":"CU-3","role":"VIEW"')
    })

    test.each(KINDS)('%s: gives everyone access before it takes the single people\'s away', async kind => {
        serve()
        await saveSharing('tok', kind, 'X1', [user('PUBLIC')], [user('CU-2', 'EDIT'), user('CU-3')], true)
        const sent = requests()
        expect(sent.map(request => request.split(' ')[0])).toEqual(['POST', 'DELETE', 'DELETE'])
        expect(sent[0]).toContain('"targetCustomerId":"PUBLIC","role":"VIEW"')
    })

    test.each(KINDS)('%s: takes nobody\'s access away for everyone\'s when that is not given', async kind => {
        serve(403)
        const error = await saveSharing('tok', kind, 'X1', [user('PUBLIC')], [user('CU-2', 'EDIT'), user('CU-3')], true).catch(e => e)
        expect(requests()).toHaveLength(1)
        expect(error.failures.map((failure: SharingFailure) => [failure.user.customerId, failure.removed])).toEqual([['PUBLIC', false], ['CU-2', true], ['CU-3', true]])
    })

    test.each(KINDS)('%s: the owner takes everyone\'s access away with each save for others, also when the list didn\'t show it', async kind => {
        serve()
        await saveSharing('tok', kind, 'X1', [], [user('CU-2')], true)
        await saveSharing('tok', kind, 'X1', [user('CU-2')], [], true)
        await saveSharing('tok', kind, 'X1', [], [user('CU-2'), user('PUBLIC')], true)
        expect(sent()).toEqual([
            'DELETE PUBLIC', 'DELETE CU-2',
            'DELETE PUBLIC', 'POST CU-2',
            'DELETE CU-2', 'DELETE PUBLIC',
        ])
    })

    test.each(KINDS)('%s: everyone\'s access that still waits doesn\'t come after the owner\'s newer save', async kind => {
        serve(500)
        const older = olderSave('tok', kind, 'X1', [user('PUBLIC')], [], true)
        await pass(10)
        await saveSharing('tok', kind, 'X1', [], [], true)
        await pass(EVERY_WAIT_MS)
        await older
        expect(requests().map(request => request.split(' ')[0])).toEqual(['POST', 'DELETE'])
    })

    test.each(KINDS)('%s: a save that left somebody\'s access to a newer one says so, also when it changed the others\'', async kind => {
        serve(500)
        const older = saveSharing('tok', kind, 'X9', [user('CU-2'), user('CU-3')], [], false).catch(error => error)
        await pass(10)
        const newer = await saveSharing('tok', kind, 'X9', [user('CU-4')], [user('CU-2')], false).catch(error => error)
        expect(newer.failures).toMatchObject([{ user: user('CU-3'), removed: true, unsure: true }])
        await pass(EVERY_WAIT_MS)
        expect(isReplaced(await older)).toBe(true)
        expect(sent()).toEqual(['POST CU-2', 'DELETE CU-2', 'POST CU-4', 'POST CU-3'])
    })

    test.each(KINDS)('%s: a person loses access also when everyone\'s can\'t be taken away', async kind => {
        serve(403)
        const error = await saveSharing('tok', kind, 'X1', [], [user('PUBLIC'), user('CU-2')], true).catch(e => e)
        expect(requests()).toHaveLength(2)
        expect(requests()[1]).toMatch(/^DELETE .*targetCustomerId=CU-2/)
        expect(error.failures).toMatchObject([{ user: user('PUBLIC'), removed: true, unsure: false }])
    })

    test.each(KINDS)('%s: a person given access anew while everyone\'s waits keeps it', async kind => {
        serve(500)
        const older = olderSave('tok', kind, 'X1', [user('PUBLIC')], [user('CU-2')], true)
        await pass(10)
        await saveSharing('tok', kind, 'X1', [user('CU-2', 'EDIT')], [user('PUBLIC')], true)
        await pass(EVERY_WAIT_MS)
        await older
        expect(sent()).toEqual(['POST PUBLIC', 'DELETE PUBLIC', 'POST CU-2'])
        expect(requests()[2]).toContain('"role":"EDIT"')
    })

    /** Each request as its method and whom it is for. */
    const sent = () => requests().map(request => `${request.split(' ')[0]} ${/PUBLIC|CU-\d/.exec(request)}`)

    test.each(KINDS)('%s: a person removed while an earlier save waits gets no access from it, before or at their turn; the others do', async kind => {
        serve(500)
        const older = olderSave('tok', kind, 'X2', [user('CU-2'), user('CU-3', 'EDIT'), user('CU-4')], [], false)
        await pass(10)
        const error = await saveSharing('tok', kind, 'X2', [user('CU-5')], [user('CU-2'), user('CU-3')], false).catch(e => e)
        expect(error.failures).toMatchObject([{ user: user('CU-4'), removed: true, unsure: true }])
        await pass(EVERY_WAIT_MS)
        await older
        expect(sent()).toEqual(['POST CU-2', 'DELETE CU-2', 'DELETE CU-3', 'POST CU-5', 'POST CU-4'])
    })

    test.each(KINDS.flatMap(kind => [[kind, true], [kind, false]] as const))('%s: saved for nobody (owner: %s), a waiting save gives nobody access; what its first try may have given is taken away', async (kind, isOwner) => {
        const everyones = isOwner ? ['DELETE PUBLIC'] : []
        serve(500)
        const older = olderSave('tok', kind, 'X3', [user('CU-2'), user('CU-3', 'EDIT'), user('CU-4')], [], false)
        const elsewhere = olderSave('tok', kind, 'X4', [user('CU-6')], [], false)
        await pass(10)
        await saveSharing('tok', kind, 'X3', [], [user('CU-3')], isOwner)
        await pass(EVERY_WAIT_MS)
        await Promise.all([older, elsewhere])
        expect(sent()).toEqual(['POST CU-2', 'POST CU-6', ...everyones, 'DELETE CU-2', 'DELETE CU-3'])

        serve()
        await saveSharing('tok', kind, 'X3', [], [], isOwner)
        expect(sent()).toEqual(everyones)
    })

    test.each(KINDS)("%s: saved for nobody, access given after the list was read goes too, and once more when that failed", async kind => {
        serve()
        await saveSharing('tok', kind, 'X5', [user('CU-2')], [], true)
        serve(200, 500)
        const error = await saveSharing('tok', kind, 'X5', [], [], true).catch(e => e)
        expect(sent()).toEqual(['DELETE PUBLIC', 'DELETE CU-2'])
        expect(error.failures).toMatchObject([{ user: user('CU-2'), removed: true, unsure: true }])
        serve()
        await saveSharing('tok', kind, 'X5', [], [], true)
        await saveSharing('tok', kind, 'X5', [], [], true)
        expect(sent()).toEqual(['DELETE PUBLIC', 'DELETE CU-2', 'DELETE PUBLIC'])
    })

    test.each(KINDS)("%s: a person given access anew while their removal is on its way can still be taken off by a save for nobody", async kind => {
        serve()
        await saveSharing('tok', kind, 'X6', [user('CU-2')], [], false)
        let answer = (_response: Response) => {}
        ;(global.fetch as jest.Mock).mockImplementationOnce(() => new Promise(resolve => { answer = resolve }))
        const removal = olderSave('tok', kind, 'X6', [], [user('CU-2')], false)
        await flush()
        const anew = saveSharing('tok', kind, 'X6', [user('CU-2')], [], false)
        await flush()
        expect(sent()).toEqual(['POST CU-2', 'DELETE CU-2'])
        answer(new Response('{}'))
        await Promise.all([removal, anew])
        await saveSharing('tok', kind, 'X6', [], [], false)
        expect(sent()).toEqual(['POST CU-2', 'DELETE CU-2', 'POST CU-2', 'DELETE CU-2'])
    })

    test.each(KINDS)('%s: so can one whose new role still waits for its turn, once whether named or not', async kind => {
        serve()
        await saveSharing('tok', kind, 'X8', [user('CU-2'), user('CU-3')], [], false)
        serve(500)
        const older = olderSave('tok', kind, 'X8', [user('CU-4'), user('CU-2', 'EDIT')], [], false)
        await pass(10)
        await saveSharing('tok', kind, 'X8', [], [user('CU-3')], false)
        await pass(EVERY_WAIT_MS)
        await older
        expect(sent()).toEqual(['POST CU-4', 'DELETE CU-2', 'DELETE CU-4', 'DELETE CU-3'])
    })

    test.each(KINDS)("%s: an editor's grant that gave nothing is nothing to take away; the owner hears of a refusal", async kind => {
        serve(500)
        void olderSave('tok', kind, 'X7', [user('CU-2')], [], false)
        await pass(10)
        serve()
        const refuse = () => (global.fetch as jest.Mock).mockImplementationOnce(async () => new Response('{"code":"SHARE_FORBIDDEN"}', { status: 403 }))
        refuse()
        await saveSharing('tok', kind, 'X7', [], [], false)
        expect(sent()).toEqual(['DELETE CU-2'])
        serve('lost')
        const unanswered = await saveSharing('tok', kind, 'X7', [], [], false).catch(e => e)
        expect(unanswered.failures).toMatchObject([{ user: user('CU-2'), removed: true, unsure: true }])
        refuse()
        refuse()
        const error = await saveSharing('tok', kind, 'X7', [], [], true).catch(e => e)
        expect(error.failures).toMatchObject([{ user: { customerId: 'PUBLIC' } }, { user: user('CU-2'), removed: true, unsure: true }])
    })

    describe('while an older change of the same access is out', () => {
        let items = 0
        /** An item of its own for each test: what is out for one is nothing to another. */
        const newItem = () => `OUT-${items += 1}`
        type Answer = (outcome: number | 'lost', body?: string) => Promise<void>
        /** Holds a call back until the test answers it: the next one, or the one after [before] others. The rest are answered at once. */
        const hold = (before = 0, status = 200): Answer => {
            let settle: { resolve: (response: Response) => void; reject: (error: unknown) => void }
            serve()
            for (let i = 0; i < before; i++) (global.fetch as jest.Mock).mockImplementationOnce(async () => new Response('{"code":"PART_SHARE_FORBIDDEN"}', { status }))
            ;(global.fetch as jest.Mock).mockImplementationOnce(() => new Promise((resolve, reject) => { settle = { resolve, reject } }))
            return async (outcome, body = '{}') => {
                if (outcome === 'lost') settle.reject(new TypeError('Failed to fetch'))
                else settle.resolve(new Response(body, { status: outcome }))
                await flush()
            }
        }
        const failuresOf = (save: Promise<void>): Promise<SharingFailure[]> => save.then(() => [], error => error.failures)
        const PUBLIC = user('PUBLIC')

        test.each(KINDS)("%s: the owner's save that isn't for everyone waits for the answer to everyone's access, then takes it away", async kind => {
            for (const newer of [[], [user('CU-2')]]) {
                const item = newItem()
                const answer = hold()
                const older = olderSave('tok', kind, item, [PUBLIC], [], true)
                await flush()
                const save = failuresOf(saveSharing('tok', kind, item, newer, [], true))
                await pass(EVERY_WAIT_MS)
                expect(sent()).toEqual(['POST PUBLIC'])
                await answer(200)
                await older
                expect(await save).toEqual([])
                expect(sent()).toEqual(['POST PUBLIC', 'DELETE PUBLIC', ...newer.map(() => 'POST CU-2')])
            }
        })

        test.each(KINDS.flatMap(kind => [[kind, true], [kind, false]] as const))("%s (owner: %s): so does a save for nobody with a single person's", async (kind, isOwner) => {
            const item = newItem()
            const answer = hold()
            const older = olderSave('tok', kind, item, [user('CU-2', 'EDIT')], [], false)
            await flush()
            const save = failuresOf(saveSharing('tok', kind, item, [], [], isOwner))
            await pass(EVERY_WAIT_MS)
            const everyones = isOwner ? ['DELETE PUBLIC'] : []
            expect(sent()).toEqual(['POST CU-2', ...everyones])
            await answer(200)
            await older
            expect(await save).toEqual([])
            expect(sent()).toEqual(['POST CU-2', ...everyones, 'DELETE CU-2'])
        })

        test.each<[string, number | 'lost', string]>([
            ['the connection was lost', 'lost', ''],
            ['a gateway answered for the server', 504, '<html>'],
            ['the Mac app heard nothing from the cloud', 502, '{"code":"ANSWER_LOST"}'],
        ])('it never got its answer (%s): everyone may still be able to open the item, until the server has surely finished', async (_what, outcome, body) => {
            const item = newItem()
            const answer = hold()
            const older = olderSave('tok', 'conversation', item, [PUBLIC], [], true)
            await flush()
            const save = failuresOf(saveSharing('tok', 'conversation', item, [], [], true))
            await answer(outcome, body)
            await pass(EVERY_WAIT_MS)
            await older
            expect(sent()).toEqual(['POST PUBLIC', 'DELETE PUBLIC'])
            expect(await save).toMatchObject([{ user: { customerId: 'PUBLIC' }, removed: true, unsure: true }])
            expect(await failuresOf(saveSharing('tok', 'conversation', item, [], [], true))).toMatchObject([{ removed: true, unsure: true }])
            jest.advanceTimersByTime(120_000)
            expect(await failuresOf(saveSharing('tok', 'conversation', item, [], [], true))).toEqual([])
        })

        test("the server's own failure is an answer: nothing comes after it", async () => {
            const item = newItem()
            const answer = hold()
            const older = olderSave('tok', 'part', item, [PUBLIC], [], true)
            await flush()
            const save = failuresOf(saveSharing('tok', 'part', item, [], [], true))
            await answer(500)
            expect(await save).toEqual([])
            await pass(EVERY_WAIT_MS)
            await older
            expect(sent()).toEqual(['POST PUBLIC', 'DELETE PUBLIC'])
        })

        test('the wait has an end: then the access is taken away, and everyone may still get it', async () => {
            const item = newItem()
            const answer = hold()
            void olderSave('tok', 'instruction', item, [PUBLIC], [], true)
            await pass(10_000)
            const save = failuresOf(saveSharing('tok', 'instruction', item, [], [], true))
            await pass(19_900)
            expect(sent()).toEqual(['POST PUBLIC'])
            await pass(200)
            expect(sent()).toEqual(['POST PUBLIC', 'DELETE PUBLIC'])
            expect(await save).toMatchObject([{ user: { customerId: 'PUBLIC' }, removed: true, unsure: true }])
            await answer(200)
            expect(await failuresOf(saveSharing('tok', 'instruction', item, [], [], true))).toEqual([])
        })

        test('the wait ends with the one that is out, whatever went out after it', async () => {
            const item = newItem()
            hold()
            void olderSave('tok', 'part', item, [PUBLIC], [], true)
            await flush()
            ;(global.fetch as jest.Mock).mockImplementationOnce(async () => { throw new TypeError('Failed to fetch') })
            void failuresOf(saveSharing('tok', 'part', item, [], [], true))
            await pass(29_000)
            expect(sent()).toEqual(['POST PUBLIC'])
            await pass(1_100)
            expect(sent()).toEqual(['POST PUBLIC', 'DELETE PUBLIC'])
            await failuresOf(saveSharing('tok', 'part', item, [], [], true))
            expect(sent()).toEqual(['POST PUBLIC', 'DELETE PUBLIC', 'DELETE PUBLIC'])
        })

        test('given again after it was taken away: it waits too, and is unsure when that got no answer', async () => {
            for (const [outcome, failures] of [[200, []], ['lost', [{ user: PUBLIC, removed: false, unsure: true }]]] as const) {
                const item = newItem()
                const answer = hold()
                const older = failuresOf(olderSave('tok', 'part', item, [], [PUBLIC], true))
                await flush()
                const save = failuresOf(saveSharing('tok', 'part', item, [PUBLIC], [], true))
                await flush()
                expect(sent()).toEqual(['DELETE PUBLIC'])
                await answer(outcome)
                await older
                expect(await save).toMatchObject(failures)
                expect(sent()).toEqual(['DELETE PUBLIC', 'POST PUBLIC'])
            }
        })

        test('one without an answer that wanted the same leaves nothing unsure', async () => {
            const item = newItem()
            serve('lost')
            const older = olderSave('tok', 'part', item, [user('CU-2')], [], false)
            await pass(10)
            expect(await failuresOf(saveSharing('tok', 'part', item, [user('CU-2')], [], false))).toEqual([])
            await pass(EVERY_WAIT_MS)
            await older
            expect(sent()).toEqual(['POST CU-2', 'POST CU-2'])
        })

        test("another person's access, another item and a call that never left the device don't hold anything up", async () => {
            const item = newItem()
            hold()
            void saveSharing('tok', 'part', item, [user('CU-2')], [], false)
            await flush()
            await failuresOf(saveSharing('tok', 'part', item, [user('CU-3')], [], false))
            await saveSharing('tok', 'part', newItem(), [], [user('CU-2')], false)
            expect(sent()).toEqual(['POST CU-2', 'POST CU-3', 'DELETE CU-2'])

            const online = jest.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
            serve('lost')
            const third = newItem()
            const older = olderSave('tok', 'part', third, [PUBLIC], [], true)
            await flush()
            online.mockReturnValue(true)
            expect(needsNetworkHere()).toBe(true)
            expect(await failuresOf(saveSharing('tok', 'part', third, [], [], true))).toEqual([])
            await pass(EVERY_WAIT_MS)
            await older
        })

        test.each(KINDS)('%s: a save that made all its changes leaves the last word to a newer one of the same access', async kind => {
            const item = newItem()
            const answer = hold(1)
            const older = saveSharing('tok', kind, item, [], [PUBLIC, user('CU-2')], true).catch(error => error)
            await flush()
            await saveSharing('tok', kind, item, [PUBLIC], [], true)
            await answer(200)
            expect(isReplaced(await older)).toBe(true)
            expect(sent()).toEqual(['DELETE PUBLIC', 'DELETE CU-2', 'POST PUBLIC'])
        })

        test('so does one whose waiting grant a newer save for nobody ended, which has nothing to send itself', async () => {
            const item = newItem()
            const answer = hold()
            const older = saveSharing('tok', 'part', item, [user('CU-2')], [user('CU-3')], false).catch(error => error)
            await flush()
            await saveSharing('tok', 'part', item, [], [], false)
            await answer(200)
            expect(isReplaced(await older)).toBe(true)
            expect(sent()).toEqual(['DELETE CU-3'])
        })

        test('it names only those whose access nobody has changed since', async () => {
            for (const newer of [[], [user('CU-2')]]) {
                const item = newItem()
                const answer = hold(1, 403)
                const older = saveSharing('tok', 'part', item, [], [PUBLIC, user('CU-2')], true).catch(error => error)
                await flush()
                await setInLibrary('tok', item, true)
                const save = saveSharing('tok', 'part', item, newer, [], false)
                await answer(403, '{"code":"PART_SHARE_FORBIDDEN"}')
                await save
                if (newer.length > 0) expect(isReplaced(await older)).toBe(true)
                else expect((await older).failures).toMatchObject([{ user: user('CU-2'), removed: true }])
            }
        })

        test.each([200, 403, 'lost'] as const)('Publish leaves the last word to a newer save, however it ends (%s)', async outcome => {
            const item = newItem()
            const answer = hold()
            const published = setInLibrary('tok', item, true).catch(error => error)
            await flush()
            const save = failuresOf(saveSharing('tok', 'part', item, [], [], true))
            await answer(outcome, '{"code":"PART_SHARE_FORBIDDEN"}')
            await pass(EVERY_WAIT_MS)
            expect(isReplaced(await published)).toBe(true)
            expect(await save).toHaveLength(outcome === 'lost' ? 1 : 0)
            await expect(setInLibrary('tok', newItem(), true)).resolves.toBeUndefined()
        })

        test('a save of the account that left is not taken for replaced by one of the account that came', async () => {
            const [ada, ben] = [hostToken('ada'), hostToken('ben')]
            setPageAccount(ada)
            const item = newItem()
            const answer = hold()
            const older = saveSharing(ada, 'part', item, [user('CU-2')], [], false).catch(error => error)
            await flush()
            setPageAccount(ben)
            forgetGrants()
            await saveSharing(ben, 'part', item, [user('CU-2')], [], false)
            await answer(200)
            expect(await older).toMatchObject({ name: 'AbortError' })
            setPageAccount(undefined)
        })

        describe('a save for some people names whoever may still get access from a grant that its list could not show', () => {
            const others = [{ user: user('CU-2'), removed: true, unsure: true }]
            const save = (kind: typeof KINDS[number], item: string, users = [user('CU-3')], removed: ReturnType<typeof user>[] = []) =>
                failuresOf(saveSharing('tok', kind, item, users, removed, true))

            test.each(KINDS)('%s: while it is out, and when it never got its answer, until the server has surely finished', async kind => {
                const item = newItem()
                const answer = hold()
                const older = olderSave('tok', kind, item, [user('CU-2')], [], false).catch(() => {})
                await flush()
                expect(await save(kind, item)).toMatchObject(others)
                expect(sent()).not.toContain('DELETE CU-2')
                serve('lost', 'lost', 'lost')
                await answer('lost')
                for (let tries = 0; tries < 4; tries++) await pass(EVERY_WAIT_MS)
                await older
                serve()
                expect(await save(kind, item)).toMatchObject(others)
                jest.advanceTimersByTime(120_000)
                expect(await save(kind, item)).toEqual([])
            })

            test('not when it is answered, nor when this save sets that access itself or is for everyone, nor of another item', async () => {
                for (const outcome of [200, 403]) {
                    const item = newItem()
                    const answer = hold()
                    const older = olderSave('tok', 'part', item, [user('CU-2')], [], false).catch(() => {})
                    await flush()
                    await answer(outcome, '{"code":"PART_SHARE_FORBIDDEN"}')
                    await older
                    expect(await save('part', item)).toEqual([])
                }
                const item = newItem()
                hold()
                void olderSave('tok', 'part', item, [user('CU-2')], [], false).catch(() => {})
                await flush()
                expect(await save('part', newItem())).toEqual([])
                expect(await save('instruction', item)).toEqual([])
                expect(await save('part', item, [PUBLIC])).toEqual([])
                const own = save('part', item, [user('CU-2')])
                await pass(30_100)
                expect(await own).toEqual([])
            })

            test("an editor's page never says it of everyone: only the owner can have given that", async () => {
                const item = newItem()
                hold()
                void olderSave('tok', 'conversation', item, [PUBLIC], [], false).catch(() => {})
                await flush()
                expect(await failuresOf(saveSharing('tok', 'conversation', item, [user('CU-3')], [], false))).toEqual([])
            })
        })

        test('a grant that is out for longer than any wait can still be made: the private save says so', async () => {
            const item = newItem()
            const answer = hold()
            const older = olderSave('tok', 'instruction', item, [PUBLIC], [], true)
            await pass(121_000)
            expect(await failuresOf(saveSharing('tok', 'instruction', item, [], [], true))).toMatchObject([{ user: PUBLIC, removed: true, unsure: true }])
            await answer(200)
            await older
            expect(await failuresOf(saveSharing('tok', 'instruction', item, [], [], true))).toEqual([])
        })

        test("an editor doesn't take everyone's access away, also when they tried to give it", async () => {
            const item = newItem()
            const answer = hold()
            const older = failuresOf(olderSave('tok', 'conversation', item, [PUBLIC], [], false))
            await flush()
            expect(await failuresOf(saveSharing('tok', 'conversation', item, [], [], false))).toEqual([])
            await answer('lost')
            await pass(EVERY_WAIT_MS)
            expect(await older).toEqual([])
            expect(sent()).toEqual(['POST PUBLIC'])

            const asked = await failuresOf(saveSharing('tok', 'conversation', newItem(), [], [PUBLIC, user('CU-2')], false))
            expect(asked).toMatchObject([{ user: PUBLIC, removed: true, unsure: false, error: expect.any(OwnersOnlyError) }])
            expect(sent()).toEqual(['POST PUBLIC', 'DELETE CU-2'])
        })

        test("an editor's removal that is refused says nothing of a grant that never got its answer: that person may still get in", async () => {
            const item = newItem()
            const answer = hold()
            const older = olderSave('tok', 'conversation', item, [user('CU-2')], [], false)
            await flush()
            const save = failuresOf(saveSharing('tok', 'conversation', item, [], [], false))
            ;(global.fetch as jest.Mock).mockImplementationOnce(async () => new Response('{"code":"CONVERSATION_UNSHARE_FORBIDDEN"}', { status: 403 }))
            await answer('lost')
            expect(await save).toMatchObject([{ user: user('CU-2'), removed: true, unsure: true }])
            await pass(EVERY_WAIT_MS)
            await older
        })

        test('the account that waits leaves the page: nothing is sent for it; back again, it still waits for its own older one, the other account for none', async () => {
            const [ada, ben] = [hostToken('ada'), hostToken('ben')]
            setPageAccount(ada)
            const item = newItem()
            const answer = hold()
            const older = olderSave(ada, 'part', item, [PUBLIC], [], true).catch(() => {})
            await flush()
            const save = saveSharing(ada, 'part', item, [], [], true).catch(error => error)
            await flush()
            setPageAccount(ben)
            forgetGrants()
            expect(await save).toMatchObject({ name: 'AbortError' })
            expect(sent()).toEqual(['POST PUBLIC'])
            await saveSharing(ben, 'part', item, [PUBLIC], [], true)
            expect(sent()).toEqual(['POST PUBLIC', 'POST PUBLIC'])

            setPageAccount(ada)
            const again = failuresOf(saveSharing(ada, 'part', item, [], [], true))
            await flush()
            expect(sent()).toHaveLength(2)
            await answer(403, '{"code":"PART_SHARE_FORBIDDEN"}')
            await older
            expect(await again).toEqual([])
            expect(sent()).toEqual(['POST PUBLIC', 'POST PUBLIC', 'DELETE PUBLIC'])
            setPageAccount(undefined)
        })
    })

    test.each(KINDS)('%s: goes on after a refusal, and names those whose access did not change (UA-862)', async kind => {
        serve(403, 200, 403)
        const error = await saveSharing('tok', kind, 'X1', [user('CU-2'), user('CU-3')], [user('CU-4'), user('CU-5')], false).catch(e => e)
        expect(requests()).toHaveLength(4)
        expect(error).toBeInstanceOf(SharingError)
        expect(error.failures).toMatchObject([
            { user: user('CU-4'), removed: true, unsure: false, error: { status: 403 } },
            { user: user('CU-2'), removed: false, error: { status: 403 } },
        ])
    })
})
