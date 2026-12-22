import { useQuery } from '@tanstack/react-query'
import type { OwnToolOption } from '@genflowly/component-library'
import { useAuth } from '../../context/AuthContext'
import { listCustomerTools } from '../../services/customerToolsService'
import { listConnectors } from '../../services/connectorsService'
import { toOwnToolOptions } from '../../utils/ownTools'
import { OWN_TOOLS_QUERY_KEY } from './queryKeys'

export { OWN_TOOLS_QUERY_KEY }

/**
 * The account's own tools for the agent editor's Tools tab (GET /api/v1/tools for the names,
 * GET /api/v1/connectors for the MCP connectors' labels), read again each time the editor opens:
 * a tool switched on or off in Settings shows on the next visit. A connector list that fails
 * only costs the labels; the connector's id names its group instead.
 */
export function useOwnTools() {
    const { isAuthenticated, customerId, getAccessTokenSilently } = useAuth()
    return useQuery<OwnToolOption[]>({
        queryKey: [OWN_TOOLS_QUERY_KEY, customerId],
        queryFn: async () => {
            const token = await getAccessTokenSilently()
            const [tools, connectors] = await Promise.all([
                listCustomerTools(token),
                listConnectors(token).catch(() => ({ connectors: [] })),
            ])
            return toOwnToolOptions(tools.tools ?? [], connectors.connectors ?? [])
        },
        enabled: isAuthenticated && !!customerId,
    })
}
