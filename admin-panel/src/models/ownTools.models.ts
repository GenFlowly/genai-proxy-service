// Mirrors of what the agent editor reads of the admin account's own tools (genai-proxy-server
// models/api/CustomerTool.kt and Connector.kt): GET /api/v1/tools and GET /api/v1/connectors.

/** One CustomerTools row: an HTTP tool, or an MCP connector whose approved manifest pins its tools. */
export interface CustomerTool {
    /** The row's name: an HTTP tool's runtime name, an MCP connector's id. */
    name: string
    description: string
    /** "http" (one row, one call) or "mcp" (one row, one server). */
    provider: string
    /** "draft" | "active" | "disabled"; only active ones run. */
    status: string
    /** "manual" | "openapi". */
    origin: string
    /** The spec an OpenAPI import came from. */
    originRef: string
    /** mcp only. JSON: the approved manifest, `[{name, description, inputSchema}]`. */
    discoveredTools?: string
}

export interface Connector {
    /** An MCP connector's row name, or a slug of an OpenAPI spec's URL. */
    id: string
    kind: 'openapi' | 'mcp' | 'local'
    label: string
    /** The spec URL (openapi) or the server URL (mcp). */
    ref: string
}
