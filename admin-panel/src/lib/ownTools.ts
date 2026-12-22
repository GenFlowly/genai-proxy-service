import { BUILT_IN_TOOL_NAMES } from '@genflowly/component-library'
import type { OwnToolOption } from '@genflowly/component-library'
import { Connector, CustomerTool } from '../models/ownTools.models'

/** Runtime names are cut to this many characters, as the retrieval server cuts them. */
const MAX_NAME_LENGTH = 64

/**
 * An MCP tool's runtime name: `<connector>_<tool>`, with every character of the tool's name
 * that isn't a letter, digit or underscore made an underscore, lower case and at most 64
 * characters, as the retrieval server names it (graph_tools mcp_tool._tool_name) and the proxy
 * checks it (CustomerTool.modelFacingNames). A port of the web app's utils/ownTools.
 */
export function mcpToolName(connector: string, tool: string): string {
    const cleaned = tool.replace(/[^\p{L}\p{N}_]/gu, '_').replace(/^_+|_+$/g, '')
    return `${connector.trim()}_${cleaned}`.toLowerCase().slice(0, MAX_NAME_LENGTH)
}

/** The tools an MCP connector's approved manifest pins. */
function manifestOf(discoveredTools: string | undefined): { name: string; description?: string }[] {
    try {
        const parsed: unknown = JSON.parse(discoveredTools || '[]')
        if (!Array.isArray(parsed)) return []
        return parsed.flatMap((entry) => {
            const name = typeof entry?.name === 'string' ? entry.name.trim() : ''
            if (!name) return []
            return [{ name, description: typeof entry.description === 'string' ? entry.description.trim() : undefined }]
        })
    } catch {
        return []
    }
}

/**
 * The admin account's own tools as the agent editor's Tools tab offers them: each active HTTP
 * tool by its row name, and each tool an active MCP connector pins as `<connector>_<tool>`,
 * grouped under the connector's label. A name a built-in switch already turns on isn't offered twice.
 */
export function toOwnToolOptions(tools: CustomerTool[], connectors: Connector[]): OwnToolOption[] {
    const builtIn = new Set(BUILT_IN_TOOL_NAMES)
    const options: OwnToolOption[] = []
    const add = (option: OwnToolOption) => {
        if (builtIn.has(option.name) || options.some((known) => known.name === option.name)) return
        options.push(option)
    }
    for (const tool of tools) {
        if (tool.status !== 'active') continue
        if (tool.provider === 'mcp') {
            const connector = connectors.find((c) => c.kind === 'mcp' && c.id === tool.name)?.label || tool.name
            for (const entry of manifestOf(tool.discoveredTools)) {
                add({
                    name: mcpToolName(tool.name, entry.name),
                    label: entry.name,
                    ...(entry.description ? { description: entry.description } : {}),
                    source: { kind: 'mcp', name: connector },
                })
            }
        } else if (tool.provider === 'http') {
            const spec = tool.origin === 'openapi' ? connectors.find((c) => c.kind === 'openapi' && c.ref === tool.originRef) : undefined
            add({
                name: tool.name,
                label: tool.name,
                ...(tool.description ? { description: tool.description } : {}),
                source: { kind: 'http', name: spec?.label ?? tool.name },
            })
        }
    }
    return options
}
