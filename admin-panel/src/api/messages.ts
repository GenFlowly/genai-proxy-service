/**
 * The panel's English wording of the server message codes the admin routes answer with
 * (genai-proxy-server `messages/GeneralMessage.kt`, `AdminMessage.kt`, `ReportMessage.kt`,
 * `PaygoMessage.kt`, `UsageMessage.kt`).
 * `{name}` is filled from the response's `params`. A code not listed here shows the
 * server's own English (`error`), so a new server code never shows up blank.
 */
const SERVER_MESSAGES: Record<string, string> = {
    INTERNAL_ERROR: 'Internal server error',
    INVALID_REQUEST: 'Invalid request',
    INVALID_REQUEST_FORMAT: 'Invalid request format',
    INVALID_REQUEST_BODY: 'Invalid request body',
    MISSING_PARAMETER: 'Missing {name}',
    ACCESS_DENIED: 'Access denied',
    FORBIDDEN: 'Forbidden',
    NOT_SIGNED_IN: 'Your session has ended. Sign in again.',
    TOKEN_SUBJECT_MISMATCH: 'This sign-in does not match the account. Sign in again.',
    CUSTOMER_PROFILE_NOT_FOUND: 'Customer profile not found',
    ADMIN_ACCESS_REQUIRED: 'Admin access required: your account is not on the admin allowlist.',
    ADMIN_ACCOUNT_REQUIRED: 'The admin panel requires a @{domain} account.',

    ADMIN_NO_MAPPING_TO_DISABLE: 'No mapping to disable',
    ADMIN_REQUEST_TYPE_UNKNOWN: 'Unknown action {requestType}. Valid: {validTypes}',
    ADMIN_REQUEST_AGENT_MAPPING_NOT_FOUND: 'No mapping exists for {requestType}',
    ADMIN_AI_VENDOR_UNKNOWN: 'Unknown AI vendor: {vendor}',
    ADMIN_SYSTEM_API_KEY_NOT_FOUND: 'No system API key stored for {vendor}',
    ADMIN_MODEL_BLANK: 'Pick a model',
    ADMIN_PRIORITY_TOO_LOW: 'Priority must be 1 or more',
    ADMIN_RATE_CARD_CATEGORY_UNKNOWN: "Unknown category '{category}'. Expected one of: {categories}",
    ADMIN_RATE_KEY_BLANK: 'The rate key must not be blank',
    ADMIN_VENDOR_IDS_UNKNOWN: 'Unknown vendor id(s): {vendorIds}',
    ADMIN_VENDOR_MODELS_UNKNOWN: '{vendor} doesn’t list these models: {models}',
    ADMIN_RATE_LIMITED: 'Too many admin requests. Try again shortly.',

    UNSUPPORTED_KIND: '{kind} keys can’t be added yet',
    ADMIN_KEY_KIND_UNKNOWN: 'Unknown key kind {kind}. Valid: {validKinds}',
    ADMIN_KEY_TIER_UNKNOWN: 'Unknown tier {tier}. Valid: {validTiers}',
    ADMIN_KEY_STATUS_NOT_SETTABLE: 'A key can only be made active or moved to standby',
    ADMIN_KEY_STATUS_CHANGE_INVALID: 'A {status} key can’t be set to {target}',
    ADMIN_KEY_API_KEY_INVALID: 'The API key must be {min} to {max} characters with no spaces',
    ADMIN_KEY_LABEL_INVALID: 'A label must be 1 to {max} characters',
    ADMIN_KEY_MODEL_UNKNOWN: '{vendor} doesn’t list the model {model}',
    ADMIN_KEY_REJECTED: '{vendor} rejected this key',
    ADMIN_KEY_VALIDATION_UNAVAILABLE: 'The key can’t be checked right now. Try again shortly.',
    ADMIN_KEY_NOT_FOUND: 'No system API key {keyId}',
    ADMIN_KEY_RETIRED: 'Key {keyId} is retired',
    ADMIN_KEY_CHANGED: 'This key changed since it was read. Reload and try again.',
    ADMIN_KEY_PATCH_EMPTY: 'Nothing to change',
    ADMIN_KEY_NOT_ROTATABLE: 'A {status} key can’t be rotated',
    ADMIN_KEY_GRACE_DAYS_INVALID: 'Keep the old key for 0 to {max} days',
    ADMIN_KEY_USAGE_DAYS_INVALID: 'Usage covers 1 to {max} days',

    PAYGO_LIMIT_INVALID: '{name} must be a number from 0 to {max}',
    PAYGO_CUSTOMER_NOT_FOUND: 'No customer has the id {customerId}',
    PAYGO_CUSTOMER_ID_INVALID: 'That is not a customer id',
    PAYGO_ACCOUNT_CLASS_INVALID: 'The class must be BYOK or PAYGO',
    PAYGO_TIER_INVALID: 'The tier must be FREE or PAID',
    PAYGO_CHANGE_EMPTY: 'Pick a class or a tier to change',
    PAYGO_LOOKUP_QUERY_INVALID: 'Search by an email, a username or a customer id of at most {max} characters',
    PAYGO_DISABLED: 'PAYGO is off: every customer uses their own keys with no limits.',
    USAGE_RANGE_INVALID: 'Pick a range of at most {max} days that ends on or after it starts',

    REPORT_NOT_FOUND: 'Report not found',
    REPORT_ALREADY_RESOLVED: 'This report has already been resolved.',
    REPORT_INVALID_CURSOR: 'The list moved on. Reload the reports.',
}

/** What the proxy's error body carries: its English, the code, the code's params and text it didn't write. */
export interface ServerMessageBody {
    error?: string | null
    code?: string | null
    params?: Record<string, string> | null
    detail?: string | null
}

/**
 * The text to show for a server message: the panel's wording of its code with the params
 * filled in and the detail after it, else the server's English, else [fallback].
 */
export function serverMessageText(body: ServerMessageBody | null | undefined, fallback: string): string {
    const template = body?.code ? SERVER_MESSAGES[body.code] : undefined
    if (template) {
        const params = body?.params ?? {}
        const text = template.replace(/\{(\w+)\}/g, (match, name: string) => params[name] ?? match)
        return body?.detail ? `${text}: ${body.detail}` : text
    }
    return body?.error?.trim() || fallback
}

/** English for a failed response that carried no message of its own. */
export function statusText(status: number, retryAfterSeconds?: number | null): string {
    if (status === 0) return 'Could not reach the server. Check your connection and try again.'
    if (status === 401) return 'Your session has ended. Sign in again.'
    if (status === 403) return 'Admin access required: your account is not on the admin allowlist.'
    if (status === 404) return 'Not found.'
    if (status === 429) {
        return retryAfterSeconds
            ? `Too many requests. Try again in ${retryAfterSeconds} seconds.`
            : 'Too many requests. Wait a minute and try again.'
    }
    if (status >= 500) return `The server could not answer (HTTP ${status}). Try again.`
    return `The request failed (HTTP ${status}).`
}
