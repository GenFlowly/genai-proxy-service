import http from 'http'
import { refuseFetch, refuseNetwork, takeRefusedCalls } from './noNetwork'
import { answerCalls } from './utils/answerCalls'

const ADDRESS = 'https://api.example.com/api/v1/things'

/** What the setup of a test file runs after each of its tests, and at its end. */
const checksOfSetup = () => {
    const checks: Array<() => void> = []
    const hooks = { afterEach: global.afterEach, afterAll: global.afterAll }
    Object.assign(global, { afterEach: (check: () => void) => checks.push(check), afterAll: (check: () => void) => checks.push(check) })
    refuseNetwork()
    Object.assign(global, hooks)
    return checks
}

describe('no test reaches a real address (UA-861)', () => {
    test('the setup of every test file sees to it', () => {
        expect(global.fetch).toBe(refuseFetch)
    })

    test('a fetch that is not mocked is refused and fails the test, and one after the last test fails its file', async () => {
        const [afterTest, afterFile] = checksOfSetup()
        await expect(fetch(ADDRESS)).rejects.toThrow('No network in tests')
        await expect(fetch(new Request(ADDRESS), { method: 'PUT' })).rejects.toThrow(TypeError)
        expect(afterTest).toThrow(`not mocked, refused as no test reaches a real address:\nGET ${ADDRESS}\nPUT ${ADDRESS}`)
        expect(afterTest).not.toThrow()
        await fetch(ADDRESS).catch(() => { })
        expect(afterFile).toThrow(`GET ${ADDRESS}`)
    })

    test('so is an XMLHttpRequest', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => { })
        const ended = await new Promise(resolve => {
            const request = new XMLHttpRequest()
            request.onload = () => resolve('answered')
            request.onerror = () => resolve('refused')
            request.open('GET', ADDRESS)
            request.send()
        })
        expect(ended).toBe('refused')
        expect(takeRefusedCalls()).toContain('a connection to api.example.com:443')
    })

    test("so is a call of Node's own client, also to this machine", async () => {
        const error = await new Promise<Error>(resolve => { http.get('http://127.0.0.1:8080/health').on('error', resolve) })
        expect(error.message).toBe('No network in tests')
        expect(takeRefusedCalls()).toEqual(['a connection to 127.0.0.1:8080'])
    })

    test('answerCalls answers what it names, by method and path, and nothing else', async () => {
        answerCalls({ 'GET /api/v1/things': { things: [1] } })
        const answer = await fetch(`${ADDRESS}?limit=5`)
        expect([answer.status, await answer.json()]).toEqual([200, { things: [1] }])
        await expect(fetch(ADDRESS, { method: 'POST' })).rejects.toThrow('No network in tests')
        expect(takeRefusedCalls()).toEqual([`POST ${ADDRESS}`])
    })
})
