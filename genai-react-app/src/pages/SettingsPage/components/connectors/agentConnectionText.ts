import type { StatusPillKind } from '@genflowly/component-library'
import { CONNECTOR_LOGOS } from '../../../../constants/connectorLogos'
import { shownAddress } from '../../../../utils/keyAddress'
import type { MacAgentConnection, MacAgentConnectionStatus, MacAgentTool, MacToolPermission } from '../../../../utils/macBridge'

const STATUS_KEY = 'settingsPage.connectorsSettings.agentStatus'

/** The status pill of an agent's connection: Off when the person turned it off for Unbiase runs, else what the agent says. */
export function statusPill(connection: Pick<MacAgentConnection, 'status' | 'on'>): { kind: StatusPillKind; key: string } {
    if (!connection.on) return { kind: 'unset', key: `${STATUS_KEY}.turnedOff` }
    const kinds: Record<MacAgentConnectionStatus, StatusPillKind> = {
        connected: 'ok',
        needs_sign_in: 'warn',
        failed: 'warn',
        blocked_by_policy: 'locked',
        pending_approval: 'neutral',
        off_in_agent: 'unset',
        not_checked: 'neutral',
    }
    return { kind: kinds[connection.status] ?? 'neutral', key: `${STATUS_KEY}.${connection.status}` }
}

/** Claude Code names the connectors of the person's Claude account `claude.ai <name>`; the page shows the name. */
const ACCOUNT_PREFIX = /^claude\.ai\s+/i

/** Claude Code names a plugin's server `plugin:<plugin>:<server>`; the page shows the server's own name. */
const PLUGIN_NAME = /^plugin:[^:]+:(.+)$/

export const connectionName = (connection: Pick<MacAgentConnection, 'name' | 'kind'>): string => {
    if (connection.kind === 'account') return connection.name.replace(ACCOUNT_PREFIX, '') || connection.name
    if (connection.kind === 'plugin') return PLUGIN_NAME.exec(connection.name)?.[1] ?? connection.name
    return connection.name
}

/** The last part of a folder's path, which tells two entries of the same name apart. */
const folderName = (folder: string): string => folder.replace(/\/+$/, '').split('/').pop() || folder

/** The one line under a connection's name: its address, or where it lives when it has none. */
export function connectionWhere(connection: Pick<MacAgentConnection, 'kind' | 'address' | 'scope' | 'folder'>): { mono: boolean; text?: string; key?: string; params?: Record<string, string> } {
    if (connection.kind === 'account') return { mono: false, key: 'settingsPage.connectorsSettings.agentWhere.account' }
    if (connection.kind === 'chrome') return { mono: false, key: 'settingsPage.connectorsSettings.agentWhere.chrome' }
    if (connection.address) return { mono: true, text: shownAddress(connection.address) }
    if (connection.folder && (connection.scope === 'folder' || connection.scope === 'project')) {
        return { mono: false, key: 'settingsPage.connectorsSettings.agentWhere.macInFolder', params: { folder: folderName(connection.folder) } }
    }
    return { mono: false, key: 'settingsPage.connectorsSettings.agentWhere.mac' }
}

/** A bundled logo for a well-known name (Linear, GitHub, Stripe, ...), else none and the page shows its first letter. */
export function logoFor(name: string): string | undefined {
    return CONNECTOR_LOGOS[name.toLowerCase().replace(/[^a-z0-9]/g, '')]
}

/**
 * A tool's permission when the person never changed it: Ask for every Claude in Chrome tool and
 * every tool the server doesn't mark read-only, Allow for a read-only one.
 */
export function defaultPermission(connection: Pick<MacAgentConnection, 'kind'>, tool: MacAgentTool): MacToolPermission {
    if (connection.kind === 'chrome') return 'ask'
    return tool.readOnly === true ? 'allow' : 'ask'
}

/** The tools a connection offers, as its agent named them; none until it does. */
export const toolsOf = (connection: Pick<MacAgentConnection, 'tools'>): MacAgentTool[] => connection.tools ?? []
