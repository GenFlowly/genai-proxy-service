import { isHostToken } from './macBridge'

/** Whose page this is, as its calls name it (hostToken); null when no host says who it is, undefined until the page asked. */
let onPage: string | null | undefined

/** Says whose page this is now. Set the moment the host announces an account, before anything of the page changes. */
export function setPageAccount(token: string | null | undefined): void {
    onPage = token
}

const BODY = ['json', 'text', 'blob', 'arrayBuffer'] as const

function accountOf(init: RequestInit | undefined): string | null {
    const token = new Headers(init?.headers).get('Authorization')?.replace(/^Bearer /, '') ?? ''
    return isHostToken(token) ? token : null
}

/**
 * fetch for the page's calls: the one place where the answer to a call made for one account is dropped once
 * another one is on the page (UA-852). It ends as an aborted call does, whether the account changed before the
 * answer came or while its body was read, so nothing that waits for it keeps it. A refusal passes: the host
 * says in it what became of the call. A call that names no account of a host is fetch, unchanged.
 */
export async function accountFetch(input: string, init?: RequestInit): Promise<Response> {
    const account = accountOf(init)
    const response = await fetch(input, init)
    if (account === null || !response.ok) return response
    const drop = () => {
        if (onPage !== undefined && onPage !== account) throw new DOMException('Another account is on the page', 'AbortError')
    }
    drop()
    for (const name of BODY) {
        const read = response[name] as (() => Promise<unknown>) | undefined
        if (typeof read !== 'function') continue
        Object.defineProperty(response, name, {
            configurable: true,
            value: async () => {
                const body = await read.call(response)
                drop()
                return body
            },
        })
    }
    return response
}
