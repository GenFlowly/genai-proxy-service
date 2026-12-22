import { endpoints } from '../config/endpoints'
import { apiFetch } from '../api/client'
import { Connector, CustomerTool } from '../models/ownTools.models'

/** The admin account's tools: HTTP tools and MCP connectors, every status. */
export async function listCustomerTools(): Promise<CustomerTool[]> {
    const { tools } = await apiFetch<{ tools: CustomerTool[] }>(endpoints.customerTools)
    return tools ?? []
}

/** The admin account's connectors, for their labels. */
export async function listConnectors(): Promise<Connector[]> {
    const { connectors } = await apiFetch<{ connectors: Connector[] }>(endpoints.connectors)
    return connectors ?? []
}
