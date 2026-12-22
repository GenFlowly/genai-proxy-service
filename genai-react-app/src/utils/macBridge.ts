/** A local MCP server's secret on this Mac: its name and whether a value is kept. Never the value. */
export interface MacSecretStatus {
    name: string
    set: boolean
}

/** What Test found: the server's tools (and whether our app took the list), or why it didn't start. */
export type MacTestOutcome = { tools: string[]; reported: boolean } | { error: string }

/** Which folder on this Mac a workspace is, and whether that folder is still there. */
export interface MacFolder {
    name: string
    folder: string
    exists: boolean
}

/**
 * What the Mac app gives our site's pages, as `window.unbiaseCode` (desktop-app/src/main/preload.ts).
 * It is there only in the Mac app's window, on our own site.
 */
export interface MacBridge {
    version: 1
    /** Each local server's secrets on this Mac, by server id. */
    localSecrets(): Promise<Record<string, MacSecretStatus[]>>
    /** Opens the Mac app's own window for typing the value; true when one was kept. */
    setLocalSecret(serverId: string, name: string): Promise<boolean>
    forgetLocalSecret(serverId: string, name: string): Promise<void>
    /** Starts the server with its secrets, lists and reports its tools, and stops it. */
    testLocalServer(serverId: string): Promise<MacTestOutcome>
    folders(): Promise<MacFolder[]>
    /** Opens the Mac's folder picker for that workspace; true when a folder was chosen. */
    changeFolder(name: string): Promise<boolean>
    forgetFolder(name: string): Promise<void>
}

/** The Mac app's bridge, or null outside the Mac app. */
export function macBridge(): MacBridge | null {
    const bridge = (window as { unbiaseCode?: MacBridge }).unbiaseCode
    return bridge?.version === 1 ? bridge : null
}
