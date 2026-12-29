import { deleteAllCredentials } from '../../services/accountService'
import { deleteToolCredentials, getToolCredentialStatuses, storeToolCredentials } from '../../services/customerToolsService'
import { deleteEmbeddingKey, EmbeddingVendor, getEmbeddingKeys, storeEmbeddingKey } from '../../services/embeddingKeysService'
import { keyChangeErrorText } from '../../services/keyChanges'
import { sealForAccount, sealingKey } from '../../services/keySealing'
import { onboardCustomer } from '../../services/onboardUserService'
import { storeCustomerVectorDBConfig } from '../../services/storeCustomerVectorDBConfigService'
import { storeCustomerVendorApiKey } from '../../services/storeCustomerVendorApiKeysService'
import { leavePage } from '../../utils/accountFetch'
import { isReplaced } from '../../utils/changeOrder'

jest.mock('../../services/keySealing', () => ({
    forgetSealingKey: () => {},
    sealForAccount: jest.fn(),
    sealingKey: jest.fn(),
}))
jest.mock('../../utils/credentialSealing', () => ({
    ...jest.requireActual('../../utils/credentialSealing'),
    sealCredentials: async (values: Record<string, string>) => ({ of: Object.values(values)[0] }),
}))

const TOKEN = 'tok'
const VALID = 'API key is valid'
const NOT_SET = 'API Key is not set'
const REFUSED = { code: 'KEY_CHANGED_MEANWHILE', params: { name: 'RAW_ID' }, error: 'Another key' }

interface Kind {
    name: string
    /** Shows the page the version that is stored, or that none is. */
    list: (savedAt: string | null) => Promise<unknown>
    /** The path of the list, and its body with that version. */
    listed: (savedAt: string | null) => [path: string, body: unknown]
    save: (key: string) => Promise<unknown>
    path: string
    answer: (savedAt?: string) => unknown
    remove?: () => Promise<unknown>
}

const vendorStatus = (named: object, savedAt: string | null | undefined) => ({ ...named, status: savedAt === null ? NOT_SET : VALID, isAPIKeyValid: savedAt !== null, updateSuccessful: true, savedAt })
const user = { sub: 's', email: 'e', name: 'n' }

function embedding(vendor: EmbeddingVendor): Kind {
    const listed: Kind['listed'] = savedAt => ['/embedding-keys', { statuses: [vendorStatus({ vendor }, savedAt)] }]
    return {
        name: vendor, listed, list: () => getEmbeddingKeys(TOKEN), save: key => storeEmbeddingKey(TOKEN, vendor, key), path: '/store-embedding-key',
        answer: savedAt => ({ keyStatus: vendorStatus({ vendor }, savedAt) }),
        ...(vendor === EmbeddingVendor.HUGGINGFACE && { remove: () => deleteEmbeddingKey(TOKEN, vendor) }),
    }
}

function tool(toolType: string, addresses?: string[]): Kind {
    const status = (savedAt?: string | null) => ({ toolType, authType: 'api_key', connected: true, savedAt })
    return {
        name: toolType, listed: savedAt => ['/tool-credentials', { toolCredentialStatuses: savedAt === null ? [] : [status(savedAt)] }],
        list: () => getToolCredentialStatuses(TOKEN), path: '/tool-credentials',
        save: key => storeToolCredentials(TOKEN, { toolType, authType: 'api_key', credentials: { api_key: key }, addresses }, 'cust-1'),
        answer: savedAt => ({ toolCredentialStatus: status(savedAt) }),
        remove: () => deleteToolCredentials(TOKEN, toolType),
    }
}

const PROVIDER: Kind = {
    name: 'CLAUDE', listed: savedAt => ['/onboard', { aiVendorAPIKeyStatusList: [vendorStatus({ aiVendor: 'CLAUDE' }, savedAt)] }],
    list: () => onboardCustomer(user, TOKEN), path: '/store-api-key',
    save: apiKey => storeCustomerVendorApiKey(TOKEN, { aiVendor: 'CLAUDE', apiKey }),
    answer: savedAt => ({ apiKeyStatus: vendorStatus({ aiVendor: 'CLAUDE' }, savedAt) }),
}
const DATABASE: Kind = {
    name: 'Zilliz', listed: savedAt => ['/onboard', { vectorDBConfigStatusList: savedAt === null ? [] : [{ vendor: 'Zilliz', status: 'PRESENT', savedAt }] }],
    list: () => onboardCustomer(user, TOKEN), path: '/store-vector-db-config',
    save: token => storeCustomerVectorDBConfig(TOKEN, { vendor: 'Zilliz', endpoint: 'https://in01.zillizcloud.com', token }),
    answer: savedAt => ({ configStatus: { vendor: 'Zilliz', isConfigValid: true, status: 'PRESENT', updateSuccessful: true, savedAt } }),
}
const WEB_SEARCH = tool('WEB_SEARCH')
const KINDS = [PROVIDER, embedding(EmbeddingVendor.VOYAGE), embedding(EmbeddingVendor.HUGGINGFACE), DATABASE, WEB_SEARCH, tool('CRM', ['https://crm.example.com'])]
const each = KINDS.map(kind => [kind.name, kind] as const)
const removable = each.filter(([, kind]) => kind.remove)

describe('a change of a key names the one that the page showed (UA-890)', () => {
    const originalFetch = global.fetch
    /** Every change that went out: what it names, or null for nothing. */
    let sent: { key: string; names: string | null }[]
    let answers: Record<string, (() => Response | Promise<Response>)[]>
    let asked: string[]

    const reply = (status: number, body: unknown) => () => new Response(status === 204 ? null : JSON.stringify(body), { status })
    const on = (path: string, ...next: (() => Response | Promise<Response>)[]) => { answers[path] = [...(answers[path] ?? []), ...next] }
    /** An answer that comes when [send] is called. */
    const held = (response: () => Response) => {
        let send = () => {}
        const wait = new Promise<Response>(resolve => { send = () => resolve(response()) })
        return { answer: () => wait, send: () => send() }
    }
    const flush = async () => { for (let i = 0; i < 100; i++) await Promise.resolve() }
    const show = async (kind: Kind, savedAt: string | null) => {
        const [path, body] = kind.listed(savedAt)
        on(path, reply(200, body))
        await kind.list(savedAt)
    }
    const names = () => sent.map(change => change.names)

    beforeEach(() => {
        sent = []
        answers = {}
        asked = []
        leavePage()
        ;(sealForAccount as jest.Mock).mockImplementation(async (_token, text: string) => ({ of: text }))
        ;(sealingKey as jest.Mock).mockResolvedValue({ keyId: 'k', algorithm: 'a', publicKey: 'p', takesAddresses: true, takesKnownSavedAt: true })
        jest.spyOn(console, 'warn').mockImplementation(() => {})
        global.fetch = jest.fn(async (input: string, init: RequestInit = {}) => {
            const url = new URL(input, 'http://localhost')
            const path = url.pathname.replace('/api/v1', '')
            asked.push(`${init.method} ${path}`)
            if (init.method === 'DELETE') sent.push({ key: 'removal', names: url.searchParams.get('knownSavedAt') })
            else if (init.method === 'POST' && path !== '/onboard') {
                const { sealed, knownSavedAt = null } = JSON.parse(init.body as string)
                sent.push({ key: JSON.stringify(sealed ?? null), names: knownSavedAt })
            }
            const next = answers[`${init.method} ${path}`]?.shift() ?? answers[path]?.shift()
            if (!next) throw new Error(`Nothing answers ${init.method} ${path}`)
            return next()
        }) as any
    })
    afterEach(() => {
        jest.useRealTimers()
        jest.restoreAllMocks()
        global.fetch = originalFetch
    })

    test.each(each)('%s: the stored one, none, and the one that the save before left', async (_name, kind) => {
        await show(kind, 'v1')
        on(kind.path, reply(200, kind.answer('v2')), reply(200, kind.answer('v3')))
        await kind.save('a')
        await kind.save('b')
        await show(kind, null)
        on(kind.path, reply(200, kind.answer('v4')))
        await kind.save('c')
        expect(names()).toEqual(['v1', 'v2', 'none'])
    })

    test.each(removable)('%s: a removal too, and what is saved after it replaces none', async (name, kind) => {
        await show(kind, 'v1')
        on(`DELETE ${name === 'HUGGINGFACE' ? '/embedding-keys' : '/tool-credentials'}/${name}`, reply(204, null))
        on(kind.path, reply(200, kind.answer('v2')))
        await kind.remove!()
        await kind.save('a')
        expect(names()).toEqual(['v1', 'none'])
    })

    test.each(each)('%s: an older server, the Mac app, and a page without the list get what they got before', async (_name, kind) => {
        await show(kind, 'v1')
        for (const key of [{ keyId: 'k', takesAddresses: true }, { local: true }]) {
            ;(sealingKey as jest.Mock).mockResolvedValue(key)
            on(kind.path, reply(200, kind.answer()))
            await kind.save('a')
        }
        ;(sealingKey as jest.Mock).mockResolvedValue({ takesKnownSavedAt: true })
        leavePage()
        on(kind.path, reply(200, kind.answer('v2')))
        await kind.save('b')
        expect(names()).toEqual([null, null, null])
    })

    test.each(removable)('%s: a removal names it also when the sealing key is out of reach, and in the Mac app never', async (name, kind) => {
        await show(kind, 'v1')
        const path = `DELETE ${name === 'HUGGINGFACE' ? '/embedding-keys' : '/tool-credentials'}/${name}`
        on(path, reply(409, { ...REFUSED, code: 'KEY_CHANGED_NOT_REMOVED' }), reply(204, null))
        ;(sealingKey as jest.Mock).mockRejectedValue(new Error('KEY_SEALING_UNAVAILABLE'))
        const refusal = await kind.remove!().catch(error => error)
        expect(keyChangeErrorText(refusal, 'My CRM', 'It failed')).toBe(
            "The key for My CRM was changed on another device in the meantime, so it wasn't removed. To remove it anyway, try again.")
        Object.assign(window, { unbiaseCode: { version: 1, folders: () => {} } })
        try {
            await kind.remove!()
        } finally {
            delete (window as { unbiaseCode?: unknown }).unbiaseCode
        }
        expect(names()).toEqual(['v1', null])
    })

    describe('a provider that the sign-in leaves out, as it is not offered any more', () => {
        const OPENAI = embedding(EmbeddingVendor.OPENAI)
        const signIn = async (...vendors: object[]) => {
            on('POST /onboard', reply(200, { aiVendorAPIKeyStatusList: vendors }))
            await onboardCustomer(user, TOKEN)
        }

        test('may have a key: its save names none until a list shows it', async () => {
            await signIn()
            on(OPENAI.path, reply(200, OPENAI.answer('v2')))
            on(PROVIDER.path, reply(200, PROVIDER.answer('v2')))
            await OPENAI.save('a')
            await PROVIDER.save('a')
            expect(names()).toEqual([null, null])
        })

        test.each([['the sign-in first', true], ['the embedding keys first', false]])('%s: the list of embedding keys says which key it has, also after a 409', async (_order, first) => {
            const both = async (savedAt: string | null) => {
                if (first) await signIn()
                await show(OPENAI, savedAt)
                if (!first) await signIn()
            }
            await both('v1')
            on(OPENAI.path, reply(409, REFUSED), reply(200, OPENAI.answer('v3')), reply(200, OPENAI.answer('v4')))
            await OPENAI.save('a').catch(() => {})
            await both('theirs')
            await OPENAI.save('a')
            await both(null)
            await OPENAI.save('b')
            expect(names()).toEqual(['v1', 'theirs', 'none'])
        })

        test('one that had a key and is left out after a 409 can be saved', async () => {
            await show(PROVIDER, 'v1')
            on(PROVIDER.path, reply(409, REFUSED), reply(200, PROVIDER.answer('v3')))
            await PROVIDER.save('a').catch(() => {})
            await signIn()
            await PROVIDER.save('a')
            expect(names()).toEqual(['v1', null])
        })
    })

    test.each(each)('%s: one that was changed elsewhere stays, is named in plain words, and is the one named once the list is back', async (_name, kind) => {
        await show(kind, 'v1')
        on(kind.path, reply(409, REFUSED), reply(409, REFUSED))
        const refusal = await kind.save('a').catch(error => error)
        const text = keyChangeErrorText(refusal, 'My CRM', 'It failed')
        expect(text).toContain('My CRM was changed on another device')
        expect(text).toContain('nothing was replaced')
        expect(text).not.toContain('RAW_ID')
        // The list is still the old one: a second try replaces nothing either
        await kind.save('a').catch(() => {})
        await show(kind, 'theirs')
        on(kind.path, reply(200, kind.answer('v3')))
        await kind.save('a')
        expect(names()).toEqual(['v1', 'v1', 'theirs'])
    })

    test.each(each)('%s: a second save waits for the first and names what it left', async (_name, kind) => {
        await show(kind, 'v1')
        const first = held(reply(200, kind.answer('v2')))
        on(kind.path, first.answer, reply(200, kind.answer('v3')), reply(200, kind.answer('v4')))
        const saves = [kind.save('a')]
        await flush()
        saves.push(kind.save('b'))
        await flush()
        expect(names()).toEqual(['v1'])
        first.send()
        await Promise.all(saves)
        await kind.save('c')
        expect(names()).toEqual(['v1', 'v2', 'v3'])
        expect(sent.map(({ key }) => key)).toEqual(['a', 'b', 'c'].map(key => expect.stringContaining(key)))
    })

    test('a save waits for the removal before it, and one that a third has replaced is never sent', async () => {
        await show(WEB_SEARCH, 'v1')
        const removal = held(reply(204, null))
        on('DELETE /tool-credentials/WEB_SEARCH', removal.answer)
        on('POST /tool-credentials', reply(200, WEB_SEARCH.answer('v3')))
        const removed = WEB_SEARCH.remove!()
        await flush()
        const second = WEB_SEARCH.save('b').catch(error => error)
        const third = WEB_SEARCH.save('c')
        await flush()
        expect(names()).toEqual(['v1'])
        removal.send()
        await Promise.all([removed, third])
        expect(isReplaced(await second)).toBe(true)
        expect(sent).toEqual([{ key: 'removal', names: 'v1' }, { key: expect.stringContaining('c'), names: 'none' }])
    })

    test('an answer that comes after the newer change was made is no news', async () => {
        jest.useFakeTimers()
        await show(PROVIDER, 'v1')
        const first = held(reply(200, PROVIDER.answer('v2')))
        on(PROVIDER.path, first.answer, reply(200, PROVIDER.answer('v3')), reply(200, PROVIDER.answer('v4')))
        const old = PROVIDER.save('a').catch(error => error)
        await flush()
        const newer = PROVIDER.save('b')
        await flush()
        jest.advanceTimersByTime(30_000)
        await newer
        first.send()
        expect(isReplaced(await old)).toBe(true)
        await PROVIDER.save('c')
        expect(names()).toEqual(['v1', 'v1', 'v3'])
    })

    test('keys of different names wait for nothing', async () => {
        const [voyage, , , search] = KINDS.slice(1)
        const first = held(reply(200, voyage.answer('v2')))
        on(voyage.path, first.answer)
        on(search.path, reply(200, search.answer('v1')))
        const waiting = voyage.save('a')
        await search.save('b')
        first.send()
        await waiting
        expect(sent).toHaveLength(2)
    })

    test.each(each)('%s: a list from before a change is asked for again', async (_name, kind) => {
        const [path, before] = kind.listed('v1')
        const old = held(reply(200, before))
        on(`${path === '/onboard' ? 'POST' : 'GET'} ${path}`, old.answer, reply(200, kind.listed('v2')[1]))
        const list = kind.list('v2')
        await flush()
        on(`POST ${kind.path}`, reply(200, kind.answer('v2')), reply(200, kind.answer('v3')))
        await kind.save('a')
        old.send()
        expect(await list).toEqual(kind.listed('v2')[1])
        await kind.save('b')
        expect(names()).toEqual([null, 'v2'])
    })

    test.each(each)('%s: nothing of a save shows once its account has signed out, and the next one does not know its key', async (_name, kind) => {
        await show(kind, 'v1')
        const answer = held(reply(200, kind.answer('v2')))
        on(kind.path, answer.answer, reply(200, kind.answer('theirs')))
        const save = kind.save('a').catch(error => error)
        await flush()
        leavePage()
        answer.send()
        expect((await save).name).toBe('AbortError')
        await kind.save('b')
        expect(names()).toEqual(['v1', null])
    })

    test('a save whose answer was lost leaves its key unknown, and one that the provider refused leaves it as it was', async () => {
        await show(PROVIDER, 'v1')
        const refused = { apiKeyStatus: { aiVendor: 'CLAUDE', status: 'API key is not valid', isAPIKeyValid: false, updateSuccessful: false, code: 'KEY_REJECTED' } }
        on(PROVIDER.path, reply(200, refused), reply(400, { code: 'KEY_SEALED_INVALID' }), reply(500, {}), reply(500, {}), reply(500, {}), reply(500, {}), reply(200, PROVIDER.answer('v9')))
        await PROVIDER.save('a')
        await PROVIDER.save('b').catch(() => {})
        jest.useFakeTimers()
        const lost = PROVIDER.save('c').catch(() => {})
        for (let i = 0; i < 6; i++) {
            await flush()
            jest.advanceTimersByTime(8000)
        }
        await lost
        await PROVIDER.save('d')
        expect(names().slice(0, 3)).toEqual(['v1', 'v1', 'v1'])
        expect(names()[names().length - 1]).toBeNull()
    })

    test('a save in place of one that waits for its next try goes out at once, and names no key that the first may have replaced', async () => {
        jest.useFakeTimers()
        await show(PROVIDER, 'v1')
        on(PROVIDER.path, reply(500, {}), reply(200, PROVIDER.answer('v3')))
        const old = PROVIDER.save('a').catch(error => error)
        await flush()
        await PROVIDER.save('b')
        expect(isReplaced(await old)).toBe(true)
        expect(names()).toEqual(['v1', null])
    })

    test('a save in place of one that was still being sealed goes out at once, but not before the one that is on its way', async () => {
        await show(PROVIDER, 'v1')
        const first = held(reply(200, PROVIDER.answer('v2')))
        on(PROVIDER.path, first.answer, reply(200, PROVIDER.answer('v3')))
        const making = PROVIDER.save('a').catch(error => error)
        await flush()
        ;(sealForAccount as jest.Mock).mockReturnValueOnce(new Promise(() => {}))
        void PROVIDER.save('b').catch(() => {})
        await flush()
        const newest = PROVIDER.save('c')
        await flush()
        expect(sent).toHaveLength(1)
        first.send()
        await Promise.all([making, newest])
        expect(names()).toEqual(['v1', 'v2'])
    })

    test('the settings beside a key name none, and leave it known', async () => {
        await show(WEB_SEARCH, 'v1')
        on(WEB_SEARCH.path, reply(200, WEB_SEARCH.answer('v7')), reply(200, WEB_SEARCH.answer('v2')))
        await storeToolCredentials(TOKEN, { toolType: 'WEB_SEARCH', authType: 'api_key', settings: { max: '5' } }, 'cust-1')
        await WEB_SEARCH.save('a')
        expect(names()).toEqual([null, 'v1'])
    })

    test("OpenAI's one key is the same on both pages", async () => {
        const openAi = embedding(EmbeddingVendor.OPENAI)
        await show(openAi, 'v1')
        on(PROVIDER.path, reply(200, { apiKeyStatus: vendorStatus({ aiVendor: 'OPENAI' }, 'v2') }))
        await storeCustomerVendorApiKey(TOKEN, { aiVendor: 'OPENAI', apiKey: 'a' })
        expect(names()).toEqual(['v1'])
    })

    test('once all keys are removed, nobody knows which are stored until the next list', async () => {
        await show(WEB_SEARCH, 'v1')
        on('DELETE /credentials', reply(200, { deleted: 1 }))
        await deleteAllCredentials(TOKEN)
        on(WEB_SEARCH.path, reply(200, WEB_SEARCH.answer('v2')))
        await WEB_SEARCH.save('a')
        expect(sent[1].names).toBeNull()
    })
})
