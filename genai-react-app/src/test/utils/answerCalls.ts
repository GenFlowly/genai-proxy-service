import { refuseFetch } from '../noNetwork'

/** Answers these calls of the server with their body, by method and path, as 'GET /api/v1/providers'; any other is refused. */
export function answerCalls(answers: Record<string, unknown>): void {
    global.fetch = async (input, init) => {
        const { pathname } = new URL(input instanceof Request ? input.url : String(input), window.location.origin)
        const call = `${init?.method ?? 'GET'} ${pathname}`
        return call in answers ? new Response(JSON.stringify(answers[call]), { status: 200 }) : refuseFetch(input, init)
    }
}
