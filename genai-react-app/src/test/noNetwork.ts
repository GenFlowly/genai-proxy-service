import { Socket } from 'net'

/**
 * No test reaches a real address (UA-861): the addresses of the test build are the development servers', so a call that
 * isn't mocked would be answered, and could change something, there. Every one is refused, and fails its test, or the
 * one that runs when it is made. A test mocks the service, or answers its calls with `answerCalls`.
 */
let refused: string[] = []

/** The refused calls since the last look at them. */
export function takeRefusedCalls(): string[] {
    const calls = refused
    refused = []
    return calls
}

function failOnRefusedCalls(): void {
    const calls = takeRefusedCalls()
    if (calls.length > 0) throw new Error(`Calls that are not mocked, refused as no test reaches a real address:\n${calls.join('\n')}`)
}

/** What `fetch` is unless a test puts its own in the place. */
export const refuseFetch: typeof fetch = async (input, init) => {
    refused.push(`${init?.method ?? 'GET'} ${input instanceof Request ? input.url : input}`)
    throw new TypeError('No network in tests')
}

/** The rest (XMLHttpRequest, WebSocket, Node's own clients) ends at a socket. One to a file of this machine stays. */
function refuseSockets(): void {
    const sockets = Socket.prototype as Socket & { connectForReal?: Socket['connect'] }
    const connect = sockets.connectForReal ?? sockets.connect
    sockets.connectForReal = connect
    sockets.connect = function refuseConnect(this: Socket, ...args: unknown[]) {
        const [first] = Array.isArray(args[0]) ? args[0] : args
        const to = first !== null && typeof first === 'object' ? first as { host?: string; port?: number; path?: string } : null
        if (to?.path && to.port === undefined) return (connect as (...all: unknown[]) => Socket).apply(this, args)
        refused.push(`a connection to ${to ? `${to.host ?? 'localhost'}:${to.port}` : args.slice(0, 2).join(' ')}`)
        // Once its owner listens for errors.
        process.nextTick(() => this.destroy(new Error('No network in tests')))
        return this
    } as Socket['connect']
}

/** For the setup of every test file. */
export function refuseNetwork(): void {
    global.fetch = refuseFetch
    refuseSockets()
    afterEach(failOnRefusedCalls)
    afterAll(failOnRefusedCalls)
}
