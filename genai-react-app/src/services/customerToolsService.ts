import { HttpMethod } from '../constants/http'
import { endpoints } from '../config/endpoints'
import { fetchWithRetry } from '../utils/apiUtils'
import { ServerMessage, ServerMessageError, serverMessageErrorWith, serverMessageText } from '../utils/serverMessage'
import { SealedCredential, sealCredentials } from '../utils/credentialSealing'
import { keyAddress } from '../utils/keyAddress'
import { changeKey, KEEPS_KEY, learnToolKeys, listKeys, NO_KEY, toolKey } from './keyChanges'
import { forgetSealingKey, sealingKey, SealingKeyResponse } from './keySealing'

export { forgetSealingKey }
export type { SealingKeyResponse }

// Mirrors genai-proxy-server models/api/CustomerTool.kt and the CustomerTools
// table contract. The four structured fields (parameters, request,
// responseTransform) travel as JSON strings, exactly as they are stored.

/** Only `active` tools are ever bound to an agent. */
export type CustomerToolStatus = 'draft' | 'active' | 'disabled'

export type CustomerToolMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export const TOOL_METHODS: CustomerToolMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']

/** Argument types the restricted schema allows — no nesting, no arrays. */
export type ToolArgumentType = 'string' | 'number' | 'integer' | 'boolean'

export const TOOL_ARGUMENT_TYPES: ToolArgumentType[] = ['string', 'number', 'integer', 'boolean']

export type ResponseTransformMode = 'text' | 'json' | 'json_path'

export const RESPONSE_TRANSFORM_MODES: ResponseTransformMode[] = ['text', 'json', 'json_path']

export interface ToolSchemaProperty {
    type: ToolArgumentType
    description?: string
    enum?: string[]
}

/** The restricted JSON Schema object stored in `parameters`. */
export interface ToolParametersSchema {
    type: 'object'
    properties: Record<string, ToolSchemaProperty>
    required: string[]
}

/** The call template stored in `request`. */
export interface ToolRequestTemplate {
    method: CustomerToolMethod
    url: string
    headers: Record<string, string>
    query: Record<string, string>
    /** null = no body; ignored for methods that cannot carry one */
    body: Record<string, string> | null
    bodyType: 'json' | 'form'
}

export interface ToolResponseTransform {
    mode: ResponseTransformMode
    /** Dotted path, `json_path` mode only. Integer segments index lists. */
    path?: string
    maxChars?: number
}

export interface CustomerTool {
    name: string
    description: string
    /** JSON string: ToolParametersSchema */
    parameters: string
    /** The seam value; `http` today */
    provider: string
    /** JSON string: ToolRequestTemplate */
    request: string
    /** Key into the customer's stored credentials, or "" */
    credentialRef: string
    /** JSON string: ToolResponseTransform */
    responseTransform: string
    status: CustomerToolStatus
    version: number
    origin: string
    originRef: string
    /** ISO-8601; non-empty is what lets a tool leave `draft` */
    lastDryRunAt: string
    /** An MCP connector's approved tools (JSON: [{name, description, inputSchema}]); "" for others */
    discoveredTools?: string
    createdAt?: string | null
    updatedAt?: string | null
}

export interface UpsertCustomerToolRequest {
    name: string
    description: string
    parameters: string
    provider: string
    request: string
    credentialRef: string
    responseTransform: string
    status: CustomerToolStatus
    origin: string
    originRef: string
    /** Ignored: the server goes by the dry runs it recorded */
    lastDryRunAt: string
    /** An MCP connector's approved tools; a save without them would drop them */
    discoveredTools?: string
}

export interface ListCustomerToolsResponse {
    tools: CustomerTool[]
}

// Mirrors genai-proxy-server models/api/ToolCredentialStatus.kt

export interface ToolCredentialStatus {
    toolType: string
    authType: string
    /** Whether the key works for any connector or tool that uses it; hasKeyFor answers for one address. */
    connected: boolean
    connectedAt?: string | null
    /** Plain non-secret per-tool config, e.g. WEB_SEARCH's max_searches_per_turn. */
    settings?: Record<string, string> | null
    /** Where a connector's key may be sent; none for a key without a list, or a built-in tool's. */
    addresses?: string[] | null
    /** The version of the stored key; none without one, and from an older server. */
    savedAt?: string | null
}

/**
 * What is saved under `ref` for the address of `url`: a key that goes there, one that goes only to
 * other addresses and has to be typed again, or none. Its addresses say so where it has them;
 * `connected` is about the connectors that use it already.
 */
export function keyStateFor(statuses: ToolCredentialStatus[], ref: string, url: string): 'saved' | 'elsewhere' | 'none' {
    const address = keyAddress(url.trim())
    const status = ref ? statuses.find(({ toolType }) => toolType === ref) : undefined
    if (!status?.addresses) return status?.connected ? 'saved' : 'none'
    if (address && status.addresses.includes(address)) return 'saved'
    return status.addresses.length ? 'elsewhere' : 'none'
}

/** Whether a key is saved under `ref` that goes to the address of `url`. */
export const hasKeyFor = (statuses: ToolCredentialStatus[], ref: string, url: string): boolean => (
    keyStateFor(statuses, ref, url) === 'saved'
)

export interface GetToolCredentialStatusListResponse {
    toolCredentialStatuses: ToolCredentialStatus[]
}

export interface StoreToolCredentialsRequest {
    toolType: string
    authType: string
    /** Omit to update settings only — stored credentials are left untouched. */
    credentials?: Record<string, string>
    /** Omit to update credentials only — stored settings are left untouched. */
    settings?: Record<string, string>
    /** Where the key was typed for: it is sent to no other address, in the Mac app not without asking. */
    addresses?: string[]
    /** The connector whose key this replaces, for the Mac app alone, which settles its addresses itself. */
    connectorId?: string
}

export interface StoreToolCredentialsResponse {
    toolCredentialStatus: ToolCredentialStatus
}

/** What is posted: the request with its credentials sealed in place of the plain map. */
type StoredCredentialsBody = StoreToolCredentialsRequest & { sealed?: SealedCredential }

/** The request the platform resolved and sent, per the dry run. */
export interface DryRunResolvedRequest {
    method: string
    url: string
    headers: Record<string, string>
    query: Record<string, string>
    /** The body as sent, or null when the call carries none */
    body?: unknown
}

/** What the upstream API answered. */
export interface DryRunHttpResponse {
    status_code: number
    /** Raw response body, already truncated by the server */
    body: string
    truncated: boolean
}

/** Field names are the runtime's, so the editor reads the runtime's payload. */
export interface DryRunResult {
    ok: boolean
    request?: DryRunResolvedRequest | null
    response?: DryRunHttpResponse | null
    /** The exact text the model would receive, after the response transform */
    model_sees?: string | null
    error?: string | null
    /** `error`'s code, params and detail: the app translates by them (utils/serverMessage). */
    code?: string | null
    params?: Record<string, string> | null
    detail?: string | null
}

export interface DryRunCustomerToolRequest {
    /** The definition to test; omit to test the stored tool of that name */
    tool?: UpsertCustomerToolRequest
    /** Sample arguments, typed as the model would supply them */
    args: Record<string, unknown>
}

/** The only `provider` value Phase 1 writes. */
export const HTTP_PROVIDER = 'http'

/** An MCP connector's row (Settings → Connectors makes them): one server, many tools. */
export const MCP_PROVIDER = 'mcp'

/** A stored tool saved again exactly as it is, but for its status. */
export function withStatus(tool: CustomerTool, status: CustomerToolStatus): UpsertCustomerToolRequest {
    return {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        provider: tool.provider,
        request: tool.request,
        credentialRef: tool.credentialRef,
        responseTransform: tool.responseTransform,
        status,
        origin: tool.origin,
        originRef: tool.originRef,
        lastDryRunAt: tool.lastDryRunAt,
        discoveredTools: tool.discoveredTools ?? '',
    }
}

/** Tools built by hand in this page, as opposed to imported from a spec. */
export const MANUAL_ORIGIN = 'manual'

/** Server-side name rule, mirrored so the form can fail fast. */
export const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{2,63}$/

/** Names the platform already owns — a save using one is rejected. */
export const RESERVED_TOOL_NAMES = ['web_search', 'generate_pdf']

export const MIN_DESCRIPTION_LENGTH = 10
export const MAX_DESCRIPTION_LENGTH = 1024
export const MAX_TOOL_ARGUMENTS = 20
export const DEFAULT_MAX_CHARS = 8000
export const MAX_MAX_CHARS = 32000

/** What a credential value is replaced with before it is ever rendered. */
export const MASKED_CREDENTIAL = '••••••••'

const CREDENTIAL_PLACEHOLDER = /\{\{\s*credential\.([a-zA-Z0-9_]+)\s*\}\}/g
const ARGUMENT_PLACEHOLDER = /\{\{\s*args\.([a-zA-Z0-9_]+)\s*\}\}/g

/** Every `{{args.x}}` key referenced anywhere in a call template. */
export function referencedArgumentKeys(template: ToolRequestTemplate): string[] {
    const source = [
        template.url,
        ...Object.values(template.headers),
        ...Object.values(template.query),
        ...Object.values(template.body ?? {}),
    ].join('\n')
    const keys: string[] = []
    let match = ARGUMENT_PLACEHOLDER.exec(source)
    while (match !== null) {
        if (!keys.includes(match[1])) keys.push(match[1])
        match = ARGUMENT_PLACEHOLDER.exec(source)
    }
    ARGUMENT_PLACEHOLDER.lastIndex = 0
    return keys
}

export function referencesCredential(value: string): boolean {
    const found = CREDENTIAL_PLACEHOLDER.test(value)
    CREDENTIAL_PLACEHOLDER.lastIndex = 0
    return found
}

/**
 * The URL's scheme and host are pinned at definition time, so a placeholder is
 * only ever legal from the path onwards.
 */
export function urlOriginIsLiteral(url: string): boolean {
    const afterScheme = url.indexOf('://')
    if (afterScheme < 0) return false
    const pathStart = url.indexOf('/', afterScheme + 3)
    const origin = pathStart < 0 ? url : url.slice(0, pathStart)
    return !origin.includes('{{')
}

/**
 * A credential value must never reach the screen, so any field whose template
 * pulled one in is rendered from the template — with the credential blanked —
 * instead of from what the server resolved. Fields with no credential in them
 * are shown exactly as they went out.
 */
export function maskOutboundRequest(
    outbound: DryRunResolvedRequest,
    template: ToolRequestTemplate
): DryRunResolvedRequest {
    const mask = (templateValue: string | undefined, resolved: string): string => {
        if (!templateValue || !referencesCredential(templateValue)) return resolved
        return templateValue.replace(CREDENTIAL_PLACEHOLDER, MASKED_CREDENTIAL)
    }

    const maskMap = (
        resolved: Record<string, string>,
        templateMap: Record<string, string>
    ): Record<string, string> => (
        Object.fromEntries(
            Object.entries(resolved ?? {}).map(([key, value]) => [key, mask(templateMap?.[key], value)])
        )
    )

    // The body goes out serialized, so a credential anywhere in it masks the
    // whole payload rather than leaking a fragment of the secret.
    const bodyReferencesCredential = Object.values(template.body ?? {}).some(referencesCredential)

    return {
        method: outbound.method,
        url: mask(template.url, outbound.url),
        headers: maskMap(outbound.headers, template.headers),
        query: maskMap(outbound.query, template.query),
        body: bodyReferencesCredential
            ? Object.fromEntries(
                Object.entries(template.body ?? {}).map(([key, value]) => [
                    key,
                    value.replace(CREDENTIAL_PLACEHOLDER, MASKED_CREDENTIAL),
                ])
            )
            : outbound.body ?? null,
    }
}

/** Parse a stored JSON field, falling back when the row predates a field. */
export function parseJsonField<T>(raw: string | undefined | null, fallback: T): T {
    if (!raw) return fallback
    try {
        return JSON.parse(raw) as T
    } catch {
        return fallback
    }
}

/**
 * The user-facing message the server sent — validation failures come back as
 * `ErrorResponse { error }` — else a status-line fallback.
 */
export async function errorFrom(response: Response, fallback: string): Promise<Error> {
    let raw = ''
    try {
        raw = (await response.text()).trim()
    } catch { /* the body could not be read */ }
    let body: unknown = null
    try {
        body = JSON.parse(raw)
    } catch { /* not JSON: the raw text, as the server sent it */ }
    if (body && typeof body === 'object') return serverMessageErrorWith(body as ServerMessage, response, fallback)
    return raw ? new ServerMessageError(raw, response.status) : serverMessageErrorWith(null, response, fallback)
}

/** Every tool the customer has defined, draft ones included. */
export async function listCustomerTools(token: string): Promise<ListCustomerToolsResponse> {
    const response = await fetchWithRetry(endpoints.customerTools, {
        method: HttpMethod.GET,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
    })

    if (!response.ok) {
        throw await errorFrom(response, 'Get tools failed')
    }

    return (await response.json()) as ListCustomerToolsResponse
}

export async function getCustomerTool(token: string, name: string): Promise<CustomerTool> {
    const response = await fetchWithRetry(endpoints.customerTool(name), {
        method: HttpMethod.GET,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
    })

    if (!response.ok) {
        throw await errorFrom(response, 'Get tool failed')
    }

    return (await response.json()) as CustomerTool
}

/**
 * Create or replace a tool. The server bumps `version` and refuses
 * `status: active` unless a dry run it recorded tested the definition saved.
 */
export async function saveCustomerTool(
    token: string,
    payload: UpsertCustomerToolRequest
): Promise<CustomerTool> {
    const response = await fetchWithRetry(endpoints.customerTools, {
        method: HttpMethod.POST,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
    })

    if (!response.ok) {
        throw await errorFrom(response, 'Save tool failed')
    }

    return (await response.json()) as CustomerTool
}

export async function deleteCustomerTool(token: string, name: string): Promise<void> {
    const response = await fetchWithRetry(endpoints.customerTool(name), {
        method: HttpMethod.DELETE,
        headers: {
            Authorization: `Bearer ${token}`,
        },
    })

    if (!response.ok) {
        throw await errorFrom(response, 'Delete tool failed')
    }
}

/**
 * One real call with sample arguments. When the call succeeds, the server
 * stamps `lastDryRunAt` on the stored row, for the definition it tested (the
 * draft sent, when there is one): saving that definition next may set it
 * `active`. Single point of contact with that endpoint, so the day its shape
 * moves, only this function does.
 */
export async function dryRunCustomerTool(
    token: string,
    name: string,
    payload: DryRunCustomerToolRequest
): Promise<DryRunResult> {
    const response = await fetchWithRetry(endpoints.customerToolDryRun(name), {
        method: HttpMethod.POST,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
        // A dry run is a real outbound call, so a retry would repeat it
        retries: 0,
        body: JSON.stringify(payload),
    })

    if (!response.ok) {
        throw await errorFrom(response, 'Dry run failed')
    }

    return (await response.json()) as DryRunResult
}

/** Which tools have credentials stored. Values are never returned. */
export async function getToolCredentialStatuses(
    token: string
): Promise<GetToolCredentialStatusListResponse> {
    return listKeys(async () => {
        const response = await fetchWithRetry(endpoints.toolCredentials, {
            method: HttpMethod.GET,
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
            },
        })

        if (!response.ok) {
            throw await errorFrom(response, 'Get tool credentials failed')
        }

        return (await response.json()) as GetToolCredentialStatusListResponse
    }, ({ toolCredentialStatuses }) => learnToolKeys(toolCredentialStatuses ?? []))
}

async function storedBody(
    token: string,
    payload: StoreToolCredentialsRequest,
    customerId: string | null
): Promise<StoredCredentialsBody> {
    const { credentials, addresses, connectorId, ...rest } = payload
    if (!credentials) return rest
    const key = await sealingKey(token)
    if ('local' in key) return connectorId ? { ...rest, credentials, connectorId } : payload
    if (!customerId) throw new ServerMessageError(serverMessageText({ code: 'LOGIN_REQUIRED', params: { feature: 'connectors' } }), 401, 'LOGIN_REQUIRED', { feature: 'connectors' })
    return {
        ...rest,
        // One that isn't an address goes as it is, so that the refusal names it
        ...(addresses && key.takesAddresses && { addresses: Array.from(new Set(addresses.map(address => keyAddress(address) ?? address))) }),
        sealed: await sealCredentials(credentials, customerId, payload.toolType, key),
    }
}

/** What a save of a tool's key or settings sets: only the parts it names. Removing the key takes both away. */
const toolThings = (toolType: string, parts: Pick<StoreToolCredentialsRequest, 'credentials' | 'settings'> = { credentials: {}, settings: {} }): string[] => [
    ...(parts.credentials ? [`tool-key:${toolType}`] : []),
    ...(parts.settings ? [`tool-settings:${toolType}`] : []),
]

/**
 * Store credential values for a tool. On the website they are sealed in this
 * browser to the cloud's public key, bound to the account and the tool, so the
 * request never carries them in plain text; in the Mac app they go to the Mac
 * app as they are, and it seals them itself.
 */
export async function storeToolCredentials(
    token: string,
    payload: StoreToolCredentialsRequest,
    customerId: string | null
): Promise<StoreToolCredentialsResponse> {
    return changeKey(token, toolKey(payload.toolType), toolThings(payload.toolType, payload), async ({ changes, replaces }) => {
        const body = await storedBody(token, payload, customerId)
        const response = await fetchWithRetry(endpoints.toolCredentials, {
            method: HttpMethod.POST,
            safeToRepeat: 'provider-key',
            changes,
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
            },
            // Settings alone replace no key
            body: JSON.stringify({ ...body, ...(payload.credentials && await replaces()) }),
        })

        if (!response.ok) {
            forgetSealingKey()
            throw await errorFrom(response, 'Store tool credentials failed')
        }

        return (await response.json()) as StoreToolCredentialsResponse
    }, payload.credentials ? ({ toolCredentialStatus }) => toolCredentialStatus?.savedAt ?? null : KEEPS_KEY)
}

/** Remove a tool's stored credential values. */
export async function deleteToolCredentials(token: string, toolType: string): Promise<void> {
    await changeKey(token, toolKey(toolType), toolThings(toolType), async ({ changes, replaces }) => {
        const response = await fetchWithRetry(endpoints.toolCredential(toolType, await replaces()), {
            method: HttpMethod.DELETE,
            safeToRepeat: 'provider-key',
            changes,
            headers: {
                Authorization: `Bearer ${token}`,
            },
        })

        if (!response.ok) {
            throw await errorFrom(response, 'Delete tool credentials failed')
        }
    }, () => NO_KEY)
}
