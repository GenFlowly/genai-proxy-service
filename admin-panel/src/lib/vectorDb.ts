import type { KnowledgeItem } from '@genflowly/component-library'
import { formatCompactCount } from '@genflowly/component-library'
import { SystemApiKey } from '../models/systemApiKeys.models'
import { plural } from './format'

/** The only vendor a platform vector DB cluster may name (the proxy's VECTOR_DB_VENDORS). */
export const VECTOR_DB_VENDOR = 'zilliz'

export const VECTOR_DB_KNOWLEDGE: KnowledgeItem[] = [
    {
        title: 'What this is',
        text: 'The platform’s Zilliz clusters for PAYGO customers. A customer is assigned one cluster of their tier on their first vector operation and stays on it, so their vectors are always found. BYOK customers keep their own cluster.',
    },
    {
        title: 'Isolation',
        text: 'Customers share the cluster’s collections, each row tagged with its customer. Every read, write and delete is scoped to one customer, and anything unscoped is refused before it reaches the cluster.',
    },
    {
        title: 'Tokens and standby',
        text: 'Rotate token replaces the token on the same cluster; its customers and collections stay. Standby stops new assignments while the customers already on it keep using it.',
    },
    {
        title: 'Capacity and retirement',
        text: 'The nightly keep-alive counts rows and collections. A cluster is retired only once no customer is assigned to it and it holds no rows.',
    },
]

/** Rows, collections and customers, as the table and the dock show them. */
export function capacityText(key: SystemApiKey): string {
    const parts = []
    if (key.rowCount != null) parts.push(`${formatCompactCount(key.rowCount)} rows`)
    if (key.collectionCount != null) parts.push(plural(key.collectionCount, 'collection', 'collections'))
    return parts.length > 0 ? parts.join(' · ') : 'Not counted yet'
}

export const customersText = (key: SystemApiKey): string =>
    plural(key.assignedCustomers ?? 0, 'customer', 'customers')

/** Whether the proxy would retire the cluster: no customer on it and no rows counted. */
export const retirable = (key: SystemApiKey): boolean =>
    (key.assignedCustomers ?? 0) === 0 && (key.rowCount ?? 0) === 0
