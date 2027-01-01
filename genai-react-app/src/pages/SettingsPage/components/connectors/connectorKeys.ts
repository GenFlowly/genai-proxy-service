import { ToolRequestTemplate, listCustomerTools, parseJsonField } from '../../../../services/customerToolsService'
import { Connector, DEFAULT_SPEC_CREDENTIAL_KEY, MCP_CREDENTIAL_KEY, credentialKeysForOperations } from '../../../../services/connectorsService'

/** Credentials stored from this page are plain secret values, not OAuth. */
export const AUTH_TYPE = 'api_key'

/** The address's host, for a server that gives itself no name. */
export const hostOf = (address: string): string => {
    try {
        return new URL(address.trim()).host
    } catch {
        return address.trim()
    }
}

/** The names a connector's key is stored under: the one an MCP server is asked with, or each one its operations read. */
export async function credentialNames(token: string, connector: Connector): Promise<string[]> {
    if (connector.kind === 'mcp') return [MCP_CREDENTIAL_KEY]
    const { tools } = await listCustomerTools(token)
    const operations = tools
        .filter(tool => tool.origin === 'openapi' && tool.originRef.trim() === connector.ref)
        .map(tool => ({ request: parseJsonField<ToolRequestTemplate | null>(tool.request, null) }))
    const keys = credentialKeysForOperations(operations)
    return keys.length > 0 ? keys : [DEFAULT_SPEC_CREDENTIAL_KEY]
}

/** The connectors at other addresses that use the same key: a new one is sent there only if the person says so. */
export const keySharers = (connectors: Connector[], connector: Connector): Connector[] => connectors.filter(other => (
    other.credentialRef === connector.credentialRef && (other.addresses ?? []).some(address => !connector.addresses?.includes(address))
))
