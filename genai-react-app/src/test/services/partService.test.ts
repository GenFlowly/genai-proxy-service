import {
    createPart,
    createPartDraft,
    findCreatedPart,
    deletePart,
    getPart,
    getPartFollowers,
    getPartSharedUsers,
    getPartVersion,
    listParts,
    searchParts,
    sharePart,
    unsharePart,
} from '../../services/partService'
import { ModerationError } from '../../services/moderationService'
import { endpoints } from '../../config/endpoints'
import * as apiUtils from '../../utils/apiUtils'
import { ServerMessageError } from '../../utils/serverMessage'

jest.mock('../../utils/apiUtils', () => ({ fetchWithRetry: jest.fn() }))

const fetchMock = () => apiUtils.fetchWithRetry as jest.Mock
const ok = (body: unknown) => ({ ok: true, json: async () => body })
const refused = (status: number, body: unknown) => ({
    ok: false, status, statusText: 'Refused', json: async () => body, clone() { return this },
})

describe('partService', () => {
    beforeEach(() => jest.clearAllMocks())

    test('a list by scope, with its page', async () => {
        fetchMock().mockResolvedValue(ok({ parts: [], nextCursor: null }))
        await listParts('tok', 'mine')
        await listParts('tok', 'library', { cursor: 'abc', limit: 5 })
        expect(fetchMock().mock.calls.map(c => c[0])).toEqual([
            `${endpoints.parts}?scope=mine`,
            `${endpoints.parts}?scope=library&cursor=abc&limit=5`,
        ])
        expect(fetchMock().mock.calls[0][1]).toEqual({ method: 'GET', headers: { Authorization: 'Bearer tok' } })
    })

    test('a refusal carries the server\'s code and params', async () => {
        fetchMock().mockResolvedValue(refused(400, { error: "Unknown list of parts: 'x'.", code: 'PART_SCOPE_UNKNOWN_X', params: { scope: 'x' } }))
        const error = await listParts('tok', 'mine').catch(e => e)
        expect(error).toBeInstanceOf(ServerMessageError)
        expect(error).toMatchObject({ status: 400, code: 'PART_SCOPE_UNKNOWN_X', params: { scope: 'x' }, message: "Unknown list of parts: 'x'." })
    })
    test('the part a lost create made: the newest of the own ones that holds the same, is new to the page and of the kind sent', async () => {
        const part = (id: string, version: number, name = 'Tone', text = 'Be brief.') => ({ id, version, name, text })
        const listed = [part('PRT-V1', 1), part('PRT-BEFORE', 0), part('PRT-NAME', 0, 'Tones'), part('PRT-TEXT', 0, 'Tone', 'Be long.'), part('PRT-DRAFT', 0)]
        fetchMock().mockResolvedValue(ok({ parts: listed }))
        const sent = { name: 'Tone', text: 'Be brief.' }
        expect((await findCreatedPart('tok', sent, new Set(['PRT-BEFORE']), true))?.id).toBe('PRT-DRAFT')
        expect((await findCreatedPart('tok', sent, new Set(['PRT-BEFORE']), false))?.id).toBe('PRT-V1')
        expect(await findCreatedPart('tok', sent, new Set(['PRT-BEFORE', 'PRT-DRAFT']), true)).toBeNull()
        expect(fetchMock().mock.calls[0][0]).toBe(`${endpoints.parts}?scope=mine`)
    })

    test('every route the contract names, with its method and body', async () => {
        fetchMock().mockResolvedValue(ok({}))
        await searchParts('tok', 'cite', 'all', 8)
        await getPart('tok', 'PRT 1')
        await getPartVersion('tok', 'PRT-1', 3)
        await createPart('tok', { name: 'Citations', text: 'Cite.', fromInstructionId: 'INS-1' })
        await createPartDraft('tok', { name: 'Tone' })
        await getPartFollowers('tok', 'PRT-1')
        await sharePart('tok', 'PRT-1', 'PUBLIC')
        await getPartSharedUsers('tok', 'PRT-1')
        fetchMock().mockResolvedValue({ ok: true, json: async () => undefined })
        await deletePart('tok', 'PRT-1', true)
        await unsharePart('tok', 'PRT-1', 'PUBLIC')

        expect(fetchMock().mock.calls.map(([url, init]) => [url, init.method, init.body])).toEqual([
            [`${endpoints.partsSearch}?q=cite&scope=all&limit=8`, 'GET', undefined],
            [`${endpoints.parts}/PRT%201`, 'GET', undefined],
            [`${endpoints.parts}/PRT-1/version?version=3`, 'GET', undefined],
            [endpoints.part, 'POST', '{"name":"Citations","text":"Cite.","fromInstructionId":"INS-1"}'],
            [endpoints.partDraft, 'POST', '{"name":"Tone"}'],
            [`${endpoints.parts}/PRT-1/followers`, 'GET', undefined],
            [endpoints.partsShare, 'POST', '{"partId":"PRT-1","targetCustomerId":"PUBLIC","role":"VIEW"}'],
            [`${endpoints.partsShared}?partId=PRT-1`, 'GET', undefined],
            [`${endpoints.parts}/PRT-1?freezeOwn=true`, 'DELETE', undefined],
            [`${endpoints.partsShare}?partId=PRT-1&targetCustomerId=PUBLIC`, 'DELETE', undefined],
        ])
        expect(fetchMock().mock.calls[3][1].headers).toEqual({ 'Content-Type': 'application/json', Authorization: 'Bearer tok' })
    })

    test('PART_IN_USE names the instructions; a share the filter refuses is a moderation refusal', async () => {
        fetchMock().mockResolvedValueOnce(refused(409, { error: 'In use', code: 'PART_IN_USE', params: { names: 'VC, Tutor' } }))
        await expect(deletePart('tok', 'PRT-1')).rejects.toMatchObject({ status: 409, code: 'PART_IN_USE', params: { names: 'VC, Tutor' } })
        fetchMock().mockResolvedValueOnce(refused(422, { error: 'Blocked', code: 'CONTENT_BLOCKED' }))
        await expect(sharePart('tok', 'PRT-1', 'PUBLIC')).rejects.toBeInstanceOf(ModerationError)
    })
});
