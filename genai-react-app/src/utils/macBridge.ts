import type { CodingAgentModels } from '@genflowly/component-library'

/** A local MCP server's secret on this Mac: its name and whether a value is kept. Never the value. */
export interface MacSecretStatus {
    name: string
    set: boolean
}

/** A Mac, as connectors name the Macs that hold their keys: the Mac app's runner id and the Mac's name. */
export interface MacDevice {
    id: string
    name: string
}

/** What Test found: the server's tools (and whether our app took the list), or why it didn't start. */
export type MacTestOutcome = { tools: string[]; reported: boolean } | { error: string }

/**
 * A local server this Mac starts without asking, because the person chose "Always allow" for it:
 * the program and arguments that were allowed (null for an approval kept before the Mac app saved them).
 */
export interface MacLocalServerApproval {
    serverId: string
    name: string | null
    command: string | null
    args: string[]
    approvedAt: string
}

/** A server at a private address a connector reaches from this Mac without asking, because the person chose "Always allow": its scheme, host and port. */
export interface MacConnectorAddressApproval {
    connectorId: string
    address: string
    approvedAt: string
}

/** A local server or a connector agents may not use `until` then (ISO 8601), because the person chose Deny when one wanted it. */
export interface MacAgentDenial {
    kind: 'local' | 'mcp' | 'openapi'
    id: string
    until: string
}

/** A coding agent whose own connections an Unbiase run can use (desktop-app/src/agentConnections/types.ts). */
export type MacHarness = 'claude-code' | 'codex' | 'opencode'

/** Its status, as the agent's own status command says. */
export type MacAgentConnectionStatus = 'connected' | 'needs_sign_in' | 'failed' | 'blocked_by_policy' | 'pending_approval' | 'off_in_agent' | 'not_checked'

export type MacToolPermission = 'allow' | 'ask' | 'off'

/** One tool a connection offers, as the server's own tools/list names it; `readOnly` is its read-only hint. */
export interface MacAgentTool {
    name: string
    title?: string
    description?: string
    readOnly?: boolean
}

/**
 * One connection a coding agent holds: the agent keeps its sign-in. A Mac-run server comes as its
 * command line and the names of its variables, a remote one as its address; never a value.
 */
export interface MacAgentConnection {
    id: string
    holder: MacHarness
    harness: MacHarness
    name: string
    kind: 'mac' | 'remote' | 'plugin' | 'account' | 'chrome'
    scope: 'user' | 'folder' | 'project' | 'plugin' | 'account' | 'managed' | 'app'
    folder?: string
    plugin?: string
    transport?: 'stdio' | 'http' | 'sse'
    address?: string
    command?: { program: string; args: string[] }
    envNames: string[]
    headerNames: string[]
    status: MacAgentConnectionStatus
    /** Whether Unbiase runs use it: on unless the person turned it off. */
    on: boolean
    permissions: Record<string, MacToolPermission>
    /** Its tools, once the agent's status run names them; absent before. */
    tools?: MacAgentTool[]
}

/** One installed agent's connections; `error` and `statusError` are message codes the page translates. */
export interface MacHarnessConnections {
    harness: MacHarness
    name: string
    connections: MacAgentConnection[]
    error?: 'AGENT_CONNECTIONS_FILE_UNREADABLE' | 'AGENT_CONNECTIONS_FILE_TOO_LARGE'
    statusError?: 'AGENT_CONNECTIONS_STATUS_FAILED' | 'AGENT_CONNECTIONS_STATUS_TIMED_OUT'
}

/** The Connectors page's one answer from the Mac app: Unbiase's connectors (GET /v1/connectors, or its code) and each installed agent's. */
export interface MacAgentConnections {
    unbiase: { connectors: unknown[] } | { error: string }
    harnesses: MacHarnessConnections[]
}

/** Which folder on this Mac a workspace is, and whether that folder is still there. */
export interface MacFolder {
    name: string
    folder: string
    exists: boolean
}

/** The coding tools whose data on the Mac can be imported. */
export type MacVendor = 'claude-code' | 'codex' | 'opencode' | 'cursor'

export const MAC_VENDORS: MacVendor[] = ['claude-code', 'codex', 'opencode', 'cursor']

/** How many of each kind of data: what a vendor keeps, or what an import brought. */
export interface MacDataCounts {
    conversations: number
    notes: number
    instructions: number
    skills: number
    mcpServers: number
}

/** One vendor on this Mac: whether it is there, what it keeps, and what was imported from it. */
export interface MacAgentDataSource {
    vendor: MacVendor
    name: string
    found: boolean
    path: string
    counts: MacDataCounts
    /** Something the page should say about it, such as data that lives on the vendor's servers. */
    note?: string
    lastImportAt: string | null
    imported: MacDataCounts
}

export interface MacImportProgress {
    vendor: MacVendor
    phase: string
    done: number
    total: number
    bytes: number
}

export interface MacImportError {
    path: string
    code: string
}

export interface MacImportSummary {
    vendor: MacVendor
    startedAt: string
    finishedAt: string
    counts: MacDataCounts
    skipped: number
    errors: MacImportError[]
    cancelled: boolean
}

/** Where an import stands: what runs now, and what the last run of each vendor came to. */
export interface MacImportStatus {
    running: boolean
    vendors: MacVendor[]
    progress: MacImportProgress[]
    lastSummaries: MacImportSummary[]
}

/** One folder's part of the agent data folder. */
export interface MacWorkspaceSummary {
    id: string
    /** The folder's path, or null for conversations whose folder is unknown or gone. */
    path: string | null
    /** The workspace names steps have used for it. */
    names: string[]
    counts: MacDataCounts
    learnedNotes: number
}

export interface MacAgentDataSummary {
    root: string
    workspaces: MacWorkspaceSummary[]
    totals: MacDataCounts
}

/** Who a conversation came from: a vendor's import, or a run made by Unbiase Code itself. */
export type MacConversationVendor = MacVendor | 'unbiase'

export interface MacConversation {
    id: string
    vendor: MacConversationVendor
    vendorId: string
    folderId: string
    title: string
    startedAt: string | null
    endedAt: string | null
    turns: number
    model: string | null
    importedAt: string
}

/** How a conversation query was answered: by meaning once the index has vectors for the filtered set, else by words. */
export type MacSearchMode = 'semantic' | 'keyword'

export interface MacConversationPage {
    items: MacConversation[]
    total: number
    /** Only with a query, and only from a Mac app with the local search index. */
    mode?: MacSearchMode
}

export interface MacConversationQuery {
    folderId?: string
    vendor?: MacConversationVendor
    query?: string
    offset?: number
    limit?: number
}

export interface MacTurn {
    seq: number
    role: 'user' | 'assistant'
    text: string
    at: string | null
}

/** One thing the agent did, in the runner's event shape (desktop-app/src/adapters/types.ts AgentEvent). */
export interface MacConversationEvent {
    seq: number
    at: string | null
    event: { type: string } & Record<string, unknown>
}

export interface MacConversationDetail {
    conversation: MacConversation
    turns: MacTurn[]
    events: MacConversationEvent[]
    turnCount: number
    eventCount: number
}

/** An MCP server found in a vendor's config: the env's keys, never its values. */
export interface MacMcpProposal {
    id: string
    vendor: MacVendor
    name: string
    sourcePath: string
    command?: string
    args?: string[]
    envKeys: string[]
    url?: string
    headerKeys: string[]
    /** The connector or local server it became in Unbiase AI, once added. */
    adoptedAs?: string
}

/** What Remove the originals would do for a vendor: the files that go to the Trash, and the ones that stay. */
export interface MacRemovalPlan {
    id: string
    vendor: MacVendor
    madeAt: string
    offered: boolean
    reason?: string
    goes: { path: string; bytes: number; kind: string }[]
    stays: { path: string; reason: string }[]
    bytes: number
}

export interface MacRemovalResult {
    trashed: number
    bytes: number
    failed: { path: string; reason: string }[]
}

export interface MacNote {
    path: string
    name: string
    description: string
    source: string | null
    modifiedAt: string
    bytes: number
}

/**
 * How far the Mac app's download is: the bytes so far, the whole when the server said, and
 * whether the app is checking the downloaded file (the bytes are all in). Mac apps up to 0.2.9
 * report none.
 */
export interface DownloadProgress {
    received: number
    total: number | null
    verifying: boolean
}

/** Where the Mac app is with its own updates. */
export type UpdateState =
    | { kind: 'idle'; currentVersion: string }
    | { kind: 'up-to-date'; currentVersion: string }
    | { kind: 'available'; currentVersion: string; version: string; notes: string; dismissed: boolean }
    /**
     * The release is for another kind of Mac (`arch`: an Apple silicon release on an Intel Mac), or,
     * with `minimumMacOS` (from Mac app 0.4), for a later macOS; this Mac stays on its version. From Mac app 0.2.5.
     */
    | { kind: 'unsupported'; currentVersion: string; version: string; arch: string; minimumMacOS?: string }
    | { kind: 'downloading'; currentVersion: string; version: string; progress?: DownloadProgress }
    /** `afterImport` comes from Mac app versions after 0.2.0; earlier ones wait for coding jobs only. */
    | { kind: 'ready'; currentVersion: string; version: string; afterJob: boolean; afterImport?: boolean; onQuit: boolean }
    | { kind: 'failed'; currentVersion: string; version: string; dismissed: boolean }
    /** `unsupported` (from Mac app 0.2.5): the release to update to is for another kind of Mac, so there is nothing to download. */
    | { kind: 'update-required'; currentVersion: string; minimumVersion: string; version?: string; downloading: boolean; progress?: DownloadProgress; failed: boolean; unsupported?: true; minimumMacOS?: string }

/** What the person chose on an update toast. */
export type UpdateAction = 'update' | 'update-and-restart' | 'later' | 'restart' | 'install-on-quit' | 'retry' | 'check'

/**
 * The Terminal switch: whether the `claude` and `codex` commands run in Terminal keep their data
 * in the agent data folder, where each tool's copy is, the two export lines that point the
 * commands there, and whether the Mac app has put those lines in the shell file.
 */
export interface MacTerminalSwitchState {
    on: boolean
    /** When the tools' folders were copied into the agent data folder; null before the first time. */
    copiedAt: string | null
    claudeCopy: string
    codexCopy: string
    lines: string[]
    shellFile: string
    inShell: boolean
}

/**
 * What the Mac app gives our site's pages, as `window.unbiaseCode` (desktop-app/src/main/preload.ts).
 * It is there only in the Mac app's window, on our own site. Version 1 has the local servers' secrets
 * and the folders; version 2 adds the agent data folder; version 3 adds who the app is (HostIdentity).
 */
export interface MacBridge {
    version: number
    /** Each local server's secrets on this Mac, by server id. */
    localSecrets(): Promise<Record<string, MacSecretStatus[]>>
    /** Opens the Mac app's own window for typing the value; true when one was kept. */
    setLocalSecret(serverId: string, name: string): Promise<boolean>
    forgetLocalSecret(serverId: string, name: string): Promise<void>
    /** Starts the server with its secrets, lists and reports its tools, and stops it. */
    testLocalServer(serverId: string): Promise<MacTestOutcome>
    /** The local servers this Mac starts without asking. Absent in a Mac app older than the approvals. */
    localServerApprovals?(): Promise<MacLocalServerApproval[]>
    /** Forgets a server's "Always allow", so the Mac app asks again before it starts; true when there was one. Settings only. */
    forgetLocalServerApproval?(serverId: string): Promise<boolean>
    /** The private addresses connectors may reach from this Mac without asking. Absent in a Mac app older than that. */
    connectorAddressApprovals?(): Promise<MacConnectorAddressApproval[]>
    /** Forgets a connector's "Always allow", so the Mac app asks again before it connects; true when there was one. Settings only. */
    forgetConnectorAddressApproval?(connectorId: string): Promise<boolean>
    /** What agents may not use for a while, since a Deny. Absent in a Mac app older than that. */
    agentDenials?(): Promise<MacAgentDenial[]>
    /** Takes a Deny back, so the Mac app asks again the next time an agent wants it; true when there was one. Settings only. */
    askAgain?(kind: MacAgentDenial['kind'], id: string): Promise<boolean>
    /** The names of the connector keys on this Mac that no connector on it uses. Absent in a Mac app older than keys per account. */
    oldConnectorKeys?(): Promise<string[]>
    /** Asks in the Mac app's own window, then deletes those keys; how many went. Settings only. */
    removeOldConnectorKeys?(names: string[]): Promise<number>
    /** This Mac. Absent in a Mac app older than connectors that sync (P-UA-41). */
    device?(): Promise<MacDevice>
    /**
     * Unbiase's connectors and the coding agents' own connections, per agent, with their status
     * (P-UA-57). `refresh` asks the agents again instead of using their answer of the last minute.
     * Settings only. Absent in a Mac app older than that.
     */
    agentConnections?(options?: { refresh?: boolean }): Promise<MacAgentConnections>
    /** Turns one of an agent's connections off for Unbiase runs, or on again, by its id. Settings only. */
    setAgentConnectionOn?(connectionId: string, on: boolean): Promise<{ id: string; on: boolean }>
    /** One tool's Allow, Ask or Off for Unbiase runs, by the connection's id and the tool's name; null takes the edit back. Settings only. */
    setAgentConnectionPermission?(connectionId: string, tool: string, permission: MacToolPermission | null): Promise<{ id: string; tool: string; permission: MacToolPermission | null }>
    folders(): Promise<MacFolder[]>
    /** Opens the Mac's folder picker for that workspace; true when a folder was chosen. */
    changeFolder(name: string): Promise<boolean>
    forgetFolder(name: string): Promise<void>
    /** Updates: only in a Mac app new enough to update itself. */
    updateState?(): Promise<UpdateState>
    /** Calls the handler with each new update state; returns the unsubscribe. */
    onUpdate?(handler: (state: UpdateState) => void): () => void
    updateAction?(action: UpdateAction): Promise<void>
}

/** Version 2 of the bridge: the agent data folder, imported from the coding tools on this Mac. */
export interface MacAgentDataBridge extends MacBridge {
    agentDataSources(): Promise<MacAgentDataSource[]>
    /** Starts an import of these vendors; it runs in the Mac app, and importStatus says how it goes. */
    importAgentData(vendors: MacVendor[]): Promise<void>
    cancelImport(): Promise<void>
    importStatus(): Promise<MacImportStatus>
    agentDataSummary(): Promise<MacAgentDataSummary>
    importedConversations(query: MacConversationQuery): Promise<MacConversationPage>
    /** One conversation with a window of its turns and events; null when it is gone. */
    importedConversation(id: string, window?: { from?: number; to?: number }): Promise<MacConversationDetail | null>
    mcpProposals(): Promise<MacMcpProposal[]>
    /** A folder's notes: its memory, its instructions, and what runs learned there. */
    folderNotes(folderId: string): Promise<{ memory: MacNote[]; instructions: MacNote[]; learned: MacNote[] }>
    deleteNote(path: string): Promise<boolean>
    revealAgentData(): Promise<void>
    /** Deletes what a vendor's imports brought into the agent data folder, and nothing else. */
    removeImported(vendor: MacVendor): Promise<{ files: number; conversations: number }>
    /** What removing a vendor's originals would do now; the plan is good for ten minutes. */
    planRemoveOriginals(vendor: MacVendor): Promise<MacRemovalPlan>
    /** Moves the plan's files to the Trash, each checked again first. */
    removeOriginals(vendor: MacVendor, planId: string): Promise<MacRemovalResult>
    /**
     * Copies a proposal's env values from the vendor's config into the Keychain as the new local
     * server's secrets, on this Mac. The values never reach the page; `stored` says how many were kept.
     */
    adoptProposalSecrets(proposalId: string, serverId: string): Promise<{ stored: number }>
    /**
     * Continues an imported conversation in Build: the Mac app writes a handoff from it and opens
     * /build?handoff=<token> in the window. Absent in a Mac app older than the handoff.
     */
    continueInBuild?(conversationId: string): Promise<void>
    /** The handoff kept under the token, once; null when it was taken, expired, or never existed. */
    takeHandoff?(token: string): Promise<string | null>
    /** The Terminal switch as it stands. Absent in a Mac app older than the switch. */
    terminalSwitch?(): Promise<MacTerminalSwitchState>
    /**
     * On: copies ~/.claude and ~/.codex into the agent data folder once, which can take a while for
     * a large folder, and starts watching them. Off: stops watching; the copies stay.
     */
    setTerminalSwitch?(on: boolean): Promise<MacTerminalSwitchState>
    /** Appends a marked block with the two export lines to the shell file. */
    addTerminalSwitchToShell?(): Promise<MacTerminalSwitchState>
    removeTerminalSwitchFromShell?(): Promise<MacTerminalSwitchState>
    /** Goes up whenever a live import (a Terminal session saved) finished. Absent in an older Mac app. */
    agentDataVersion?(): Promise<number>
    /** Review each run for learnings (UA-404): a Mac-side switch; absent in older Mac apps. */
    reviewRuns?(): Promise<boolean>
    setReviewRuns?(on: boolean): Promise<boolean>
    /**
     * Let runs search past work with the recall tools (UA-477): a folder's switch (its path, as
     * `folders()` lists it), or with no folder the default for folders without one. Absent in a
     * Mac app older than the recall tools.
     */
    recallSetting?(folder?: string | null): Promise<MacRecallSetting>
    /** Sets a folder's switch (null clears it, so the default applies again), or with a null folder the default itself. */
    setRecallSetting?(folder: string | null, on: boolean | null): Promise<MacRecallSetting>
    /**
     * Opens the Mac's folder picker for a Coding agent step's workspace (UA-492): the name the
     * step gets and the folder it stands for, remembered on the Mac; null when nothing was
     * picked. Absent in a Mac app older than local Code agents.
     */
    chooseFolder?(): Promise<MacChosenFolder | null>
    /**
     * Each coding CLI's models as the CLI lists them on this Mac, by agent (UA-561): the step's
     * Model picker shows them. Absent in a Mac app older than the lists.
     */
    codingModels?(): Promise<CodingAgentModels>
}

/** An embedding model installed on the Mac: bundled with the app, downloaded, or built in. */
export interface MacInstalledModel {
    id: string
    dims: number
    maxTokens: number
    documentPrefix: string
    queryPrefix: string
    pooling: 'cls' | 'mean' | 'last'
    origin: 'bundled' | 'downloaded' | 'builtin'
    variant: string
    license: string | null
    active: boolean
}

/** A model the release feed offers for download. */
export interface MacAvailableModel {
    id: string
    version: string
    name: string
    dims: number
    maxTokens: number
    pooling: 'cls' | 'mean' | 'last'
    license: string | null
    documentPrefix: string
    queryPrefix: string
    variants: Record<string, string>
    /** The package's size. */
    bytes: number
    /** How much of a cut-off download is kept for a resume; 0 when none. */
    partialBytes: number
}

/** Where a model's download stands. `failed` carries a message code. */
export type MacModelDownloadState =
    | { id: string; phase: 'downloading'; received: number; total: number }
    | { id: string; phase: 'verifying'; received: number; total: number }
    | { id: string; phase: 'installed' }
    | { id: string; phase: 'cancelled'; received: number; total: number }
    | { id: string; phase: 'failed'; code: string }
    | { id: string; phase: 'removed' }

export interface MacModelListing {
    installed: MacInstalledModel[]
    available: MacAvailableModel[]
    downloads: MacModelDownloadState[]
}

/** The Mac app's embedding models and their downloads (UA-475), within version 3; feature-detected. */
export interface MacModelsBridge {
    models(): Promise<MacModelListing>
    /** Starts a download; onModelDownload says how it goes. A cut-off download resumes. */
    downloadModel(id: string): Promise<void>
    /** Stops a download; what was downloaded is kept for a resume. Whether one was running. */
    cancelModelDownload(id: string): Promise<boolean>
    /** Deletes a downloaded model and any partial download of it; refused while it is the model in use. */
    removeModel(id: string): Promise<void>
    /** Calls the handler with each change of a download; returns the unsubscribe. */
    onModelDownload(handler: (state: MacModelDownloadState) => void): () => void
}

/** The Mac app's models bridge, or null outside the Mac app and in one older than model downloads. */
export function modelsBridge(): MacModelsBridge | null {
    const bridge = macBridge() as (MacBridge & Partial<MacModelsBridge>) | null
    const has = bridge && ['models', 'downloadModel', 'cancelModelDownload', 'removeModel', 'onModelDownload']
        .every(name => typeof bridge[name as keyof MacModelsBridge] === 'function')
    return has ? (bridge as MacBridge & MacModelsBridge) : null
}

/** The recall switch for a folder: what applies, the default, and the folder's own setting when it has one. */
export interface MacRecallSetting {
    on: boolean
    default: boolean
    override: boolean | null
}

/** A folder picked for a workspace: the name a step writes, and the folder on this Mac it means. */
export interface MacChosenFolder {
    name: string
    folder: string
}

/** The folder picker, or null outside the Mac app and in one without it: the field then stays a text field. */
export function folderChooser(): (() => Promise<MacChosenFolder | null>) | null {
    const bridge = (window as { unbiaseCode?: Partial<MacAgentDataBridge> }).unbiaseCode
    return typeof bridge?.version === 'number' && typeof bridge.chooseFolder === 'function' ? () => bridge.chooseFolder!() : null
}

/** The agents' own connections and their switch, or null outside the Mac app and in one older than them; the permission edit only where the app has it. */
export function agentConnectionsBridge(): (Required<Pick<MacBridge, 'agentConnections' | 'setAgentConnectionOn'>> & Pick<MacBridge, 'setAgentConnectionPermission'>) | null {
    const bridge = macBridge()
    if (!bridge || typeof bridge.agentConnections !== 'function' || typeof bridge.setAgentConnectionOn !== 'function') return null
    return {
        agentConnections: bridge.agentConnections.bind(bridge),
        setAgentConnectionOn: bridge.setAgentConnectionOn.bind(bridge),
        ...(typeof bridge.setAgentConnectionPermission === 'function' && { setAgentConnectionPermission: bridge.setAgentConnectionPermission.bind(bridge) }),
    }
}

/** The coding CLIs' model lists on this Mac, or null outside the Mac app and in one without them: the step then keeps its built-in lists. */
export function codingModelsSource(): (() => Promise<CodingAgentModels>) | null {
    const bridge = (window as { unbiaseCode?: Partial<MacAgentDataBridge> }).unbiaseCode
    return typeof bridge?.version === 'number' && typeof bridge.codingModels === 'function' ? () => bridge.codingModels!() : null
}

/** The address parameter a handoff token travels in, from the Mac app to the Build page. */
export const HANDOFF_PARAM = 'handoff'

/** The Mac app's bridge, or null outside the Mac app (a host that announces an identity alone is not the Mac app). */
export function macBridge(): MacBridge | null {
    const bridge = (window as { unbiaseCode?: MacBridge }).unbiaseCode
    return typeof bridge?.version === 'number' && bridge.version >= 1 && typeof bridge.folders === 'function' ? bridge : null
}

/** The bridge with the agent data calls, or null outside the Mac app or in an older Mac app. */
export function agentDataBridge(): MacAgentDataBridge | null {
    const bridge = macBridge()
    return bridge && bridge.version >= 2 && typeof (bridge as MacAgentDataBridge).agentDataSources === 'function' ? (bridge as MacAgentDataBridge) : null
}

/** The account a host has, as the page sees it: the customer id, and what the pages show for it. */
export interface HostUser {
    id: string
    name: string
    email?: string
    picture?: string
}

/**
 * Who the app is, as the host announces it (desktop-app/src/facade/types.ts has the same shape).
 * `none`: the host has no say, and the page signs in as it always has. `local`: this Mac, before
 * any sign-in. `cached`: an account the host remembers while the server can't be reached.
 * `signedIn`: the account, with the host holding its token.
 */
export type HostIdentity =
    | { mode: 'none' }
    | { mode: 'local'; user: { id: 'local'; name: 'This Mac' } }
    | { mode: 'cached'; user: HostUser }
    | { mode: 'signedIn'; user: HostUser }

export type HostIdentityMode = HostIdentity['mode']

/** The identity of this Mac before any sign-in. */
export const LOCAL_IDENTITY: HostIdentity = { mode: 'local', user: { id: 'local', name: 'This Mac' } }

/** What the page's token getter yields under a host identity starts with this; the host swaps it for the real token, or answers locally. */
export const HOST_TOKEN_MARKER = 'host-identity'

/**
 * The token of a call made for this account: the marker and the account's id (desktop-app/src/facade/types.ts makes the
 * same one). The host compares it with the account in use at each try and refuses another one's call (UA-846).
 */
export function hostToken(account: string): string {
    return `${HOST_TOKEN_MARKER}.${encodeURIComponent(account)}`
}

/** Whether it is the token of a call made for a host's account. */
export function isHostToken(token: string): boolean {
    return token.startsWith(`${HOST_TOKEN_MARKER}.`)
}

/**
 * Version 3 of the bridge: who the app is. Any host can announce one, the Mac app beside the rest of
 * its bridge, a test or the local stack with these calls alone; the page asks nothing else of it.
 */
export interface HostIdentityBridge {
    version: number
    identity(): Promise<HostIdentity>
    /** Calls the handler with each new identity; returns the unsubscribe. */
    onIdentityChange(handler: (identity: HostIdentity) => void): () => void
    /** Starts the host's sign-in; the identity change says when it finished. */
    signIn(): Promise<void>
    /** Signs out; a Mac app with UA-636 says how many of the account's keys left this Mac with it. */
    signOut(): Promise<void | MacSignOutResult>
}

/** What a sign-out did on the Mac besides forgetting the account. */
export interface MacSignOutResult {
    keysRemoved: number
}

/** Something the Mac app has to tell the person: a server message code (`serverMessages.<code>`) and its params. */
export interface MacNotice {
    code: string
    params?: Record<string, string>
}

/** The Mac app's notices (UA-633), or null outside the Mac app and in one older than notices. */
export function macNotices(): ((handler: (notice: MacNotice) => void) => () => void) | null {
    const bridge = (window as { unbiaseCode?: Partial<HostIdentityBridge> & { onNotice?: (handler: (notice: MacNotice) => void) => () => void } }).unbiaseCode
    return typeof bridge?.version === 'number' && bridge.version >= 3 && typeof bridge.onNotice === 'function' ? handler => bridge.onNotice!(handler) : null
}

/** The Mac app's bridge with the identity calls (version 3). */
export interface MacIdentityBridge extends MacAgentDataBridge, HostIdentityBridge {}

export type MacSearchPhase = 'idle' | 'indexing' | 'embedding' | 'paused'

/** Why the indexer stands still: the person asked, a coding job runs, or the Mac is on battery. */
export type MacSearchPauseReason = 'user' | 'job' | 'battery'

export type MacSearchChunkKind = 'turn' | 'message' | 'note'

export interface MacSearchModel {
    id: string
    dims: number
    sizeBytes: number
    origin: 'bundled' | 'downloaded' | 'builtin'
    active: boolean
}

/** Where the local search index stands (UA-472), as the Mac app reports it. */
export interface MacSearchStatus {
    phase: MacSearchPhase
    pausedBy: MacSearchPauseReason[]
    chunks: {
        indexed: number
        total: number
        byKind: Record<MacSearchChunkKind, { indexed: number; total: number }>
    }
    /** The active model, and whether its worker is up; null when none is installed. */
    model: (MacSearchModel & { ready: boolean }) | null
    models: MacSearchModel[]
    progress: { done: number; total: number; ratePerMinute: number | null; etaSeconds: number | null } | null
    lastIndexedAt: string | null
    /** A code the page translates, such as SEARCH_MODEL_LOAD_FAILED. */
    lastError: string | null
    /** Whether search goes by meaning too; absent from an older Mac app. */
    semantic?: 'ready' | 'rebuilding' | 'paused_offline'
}

/** The account's "Use my embedding key on this Mac": the switch, and whether this Mac holds a key it could use. */
export interface MacEmbeddingSetting {
    useAccountKey: boolean
    hasKey: boolean
}

/** The Mac app's bridge with the local search calls (UA-472), within version 3; feature-detected. */
export interface MacSearchBridge extends MacBridge {
    searchStatus(): Promise<MacSearchStatus>
    /** Starts a pass over everything; it runs on, and the status events say where it stands. */
    indexNow(): Promise<void>
    pauseIndexing(): Promise<MacSearchStatus>
    resumeIndexing(): Promise<MacSearchStatus>
    /** Makes an installed model the active one; its vectors are made on the next pass. */
    setActiveModel(id: string): Promise<MacSearchStatus>
    /** Null for This Mac, which has no such switch. Both are absent from an older Mac app. */
    getEmbeddingSetting?(): Promise<MacEmbeddingSetting | null>
    setEmbeddingSetting?(useAccountKey: boolean): Promise<MacEmbeddingSetting>
    onSearchStatus(handler: (status: MacSearchStatus) => void): () => void
}

/** The Mac app's search bridge, or null on the website and in a Mac app older than the local search. */
export function searchBridge(): MacSearchBridge | null {
    const bridge = macBridge()
    const calls = bridge as Partial<MacSearchBridge> | null
    const has = bridge && calls && bridge.version >= 3 && ['searchStatus', 'indexNow', 'pauseIndexing', 'resumeIndexing', 'setActiveModel', 'onSearchStatus']
        .every(name => typeof calls[name as keyof MacSearchBridge] === 'function')
    return has ? (bridge as MacSearchBridge) : null
}

/** The host's identity bridge, or null on the website and in a Mac app older than host identities. */
export function hostIdentityBridge(): HostIdentityBridge | null {
    const bridge = (window as { unbiaseCode?: Partial<HostIdentityBridge> }).unbiaseCode
    const announces = typeof bridge?.version === 'number' && bridge.version >= 3
        && typeof bridge.identity === 'function' && typeof bridge.onIdentityChange === 'function'
        && typeof bridge.signIn === 'function' && typeof bridge.signOut === 'function'
    return announces ? (bridge as HostIdentityBridge) : null
}

/** Where the Mac app's sync with the account stands (desktop-app/src/sync/syncEngine.ts SyncPhase). */
export type MacSyncPhase = 'signedOut' | 'idle' | 'syncing' | 'offline' | 'backoff' | 'halted'

/** The first sign-in on a Mac with Build data of its own: attach it to the account, or keep it apart. */
export interface MacAttachOffer {
    account: HostUser
    conversations: number
    agents: number
    jobs: number
    instructions: number
    parts: number
    /** Absent from a Mac app older than connectors that sync (P-UA-41). */
    connectors?: number
    /** The keys that go up once it syncs; absent from a Mac app older than I-9. */
    keys?: MacAttachKey[]
}

/** A key the attach sends up: the connector it is for, and whether it replaces the account's key of that name. */
export interface MacAttachKey {
    name: string
    replaces: boolean
}

export interface MacSyncStatus {
    /** The account being synced, or null as This Mac. */
    account: string | null
    phase: MacSyncPhase
    /** False while the account is cached or the server can't be reached. */
    online: boolean
    lastSyncAt: string | null
    pendingCount: number
    /** The last run's failure as a message code, or null. */
    lastError: string | null
    /** With DESKTOP_UPDATE_REQUIRED: the version to update to; absent from an older Mac app. */
    minimumVersion?: string | null
    nextRetryAt: string | null
    /** What this Mac holds that belongs to no account yet. */
    local: {
        conversations: number; agents: number; jobs: number; instructions: number; parts: number
        /** Remote connectors and Mac-run servers; absent from a Mac app older than connectors that sync (P-UA-41). */
        connectors?: number
        /** Model, search and storage providers' keys; absent from an older Mac app. */
        vendorKeys?: number
    }
    offer: MacAttachOffer | null
    /** The account is gone from the server; its data on this Mac stays until removed. */
    detached: boolean
}

/** An account with Build data on this Mac. */
export interface MacPartition {
    id: string
    displayName: string | null
    attachedAt: string | null
    current: boolean
    /** Null when the Mac app can't say what the account has on this Mac right now. */
    counts: { conversations: number; projects?: number; messages: number; agents: number; localAgents: number; jobs: number; instructions: number; parts: number } | null
    /** How many things of the account the cloud doesn't have; null when the Mac app can't say. Absent in an older Mac app. */
    unsynced?: number | null
}

/** The Mac app's bridge with the sync calls (UA-461), within version 3; feature-detected. */
export interface MacSyncBridge extends HostIdentityBridge {
    syncStatus(): Promise<MacSyncStatus>
    /** Runs a sync now; the status once it is done. */
    syncNow(): Promise<MacSyncStatus>
    /** Brings the attach offer up again (onAttachOffer). Absent in a Mac app older than keys that sync with the data. */
    offerAttach?(): Promise<void>
    /** Attaches this Mac's own Build data to the account, as last offered; how many rows moved. */
    attachLocalData(): Promise<{ rows: number }>
    /** Not now: the offer goes away until the next sign-in. */
    dismissAttachOffer(): Promise<void>
    /** Deletes an account's data from this Mac, that account's alone. `later`: the engine can't start, and its part goes once it does. */
    removeAccountData(accountId: string): Promise<{ later: boolean } | void>
    partitions(): Promise<MacPartition[]>
    /** Calls the handler with each new status; returns the unsubscribe. */
    onSyncStatus(handler: (status: MacSyncStatus) => void): () => void
    /** Calls the handler when a sign-in finds data on this Mac to attach; returns the unsubscribe. */
    onAttachOffer(handler: (offer: MacAttachOffer) => void): () => void
}

/** The Mac app's sync bridge, or null outside the Mac app and in one older than the sync. */
export function syncBridge(): MacSyncBridge | null {
    const bridge = hostIdentityBridge() as Partial<MacSyncBridge> | null
    const has = bridge && ['syncStatus', 'syncNow', 'attachLocalData', 'dismissAttachOffer', 'removeAccountData', 'partitions', 'onSyncStatus', 'onAttachOffer']
        .every(name => typeof bridge[name as keyof MacSyncBridge] === 'function')
    return has ? (bridge as MacSyncBridge) : null
}

/** Whether the identity is one the host announced: the page is then that identity, and never asks Auth0. */
export function isHostIdentity(identity: HostIdentity | null | undefined): identity is Exclude<HostIdentity, { mode: 'none' }> {
    return !!identity && identity.mode !== 'none'
}

/** Whether the identity has no account the server can be asked for: this Mac alone, or an account the server can't reach. */
export function lacksAccount(identity: HostIdentity | null | undefined): boolean {
    return identity?.mode === 'local' || identity?.mode === 'cached'
}

export type MacUpdates = Required<Pick<MacBridge, 'updateState' | 'onUpdate' | 'updateAction'>>

/** The Mac app's updater, or null outside the Mac app and in one too old to update itself. */
export function macUpdates(): MacUpdates | null {
    const bridge = macBridge()
    if (!bridge?.updateState || !bridge.onUpdate || !bridge.updateAction) return null
    const { updateState, onUpdate, updateAction } = bridge
    return { updateState, onUpdate, updateAction }
}

/**
 * Where the Mac app's engine stands (desktop-app/src/engine/supervisor.ts EngineState): `off` in a
 * build without one; `installing` while its package downloads; `starting`, `ready`, `degraded`
 * (restarting); `failed` once it can't run, with a code for the log.
 */
export type MacEngineState =
    | { kind: 'off' }
    | { kind: 'installing'; received: number; total: number | null }
    | { kind: 'starting' }
    /** `removalOpen`: a removed account's data couldn't be deleted when the engine started. */
    | { kind: 'ready'; version: string; removalOpen?: true }
    | { kind: 'degraded'; restarts: number }
    | { kind: 'failed'; code: string }

export interface MacEngineBridge {
    engineState(): Promise<MacEngineState>
    onEngine(handler: (state: MacEngineState) => void): () => void
    /** Zips the logs, keys taken out, where the person picks in the save panel, and shows it in Finder; true when written. */
    exportDiagnostics(): Promise<boolean>
    /** Starts the engine again after a failure a retry can mend (a download, a damaged package, crashes). Missing in Mac apps before it. */
    retryEngine?(): Promise<void>
}

/** The engine's bridge, or null on the website and in a Mac app without an engine. */
export function engineBridge(): MacEngineBridge | null {
    const bridge = macBridge() as (MacBridge & Partial<MacEngineBridge>) | null
    const has = bridge && ['engineState', 'onEngine', 'exportDiagnostics'].every(name => typeof bridge[name as keyof MacEngineBridge] === 'function')
    return has ? (bridge as MacBridge & MacEngineBridge) : null
}

/**
 * Whether this Mac reaches the internet and our cloud, as the Mac app's probe finds it
 * (desktop-app/src/main/connectivity.ts): `internet` false is no internet at all; `cloud` false
 * with the internet up is our cloud alone out of reach, which only pauses sync.
 */
export interface MacConnectivity {
    internet: boolean
    cloud: boolean
}

export interface MacConnectivityBridge {
    connectivity(): Promise<MacConnectivity>
    onConnectivity(handler: (state: MacConnectivity) => void): () => void
}

/** The Mac app's connectivity probe, or null on the website and in a Mac app without one. */
export function connectivityBridge(): MacConnectivityBridge | null {
    const bridge = macBridge() as (MacBridge & Partial<MacConnectivityBridge>) | null
    const has = bridge && typeof bridge.connectivity === 'function' && typeof bridge.onConnectivity === 'function'
    return has ? (bridge as MacBridge & MacConnectivityBridge) : null
}

/** Send crash reports (UA-627): the Mac app's switch, and its way out for the page's own reports. */
export interface MacCrashReportsBridge {
    crashReports(): Promise<boolean>
    setCrashReports(on: boolean): Promise<boolean>
    /** One envelope the page's crash reporting made; the Mac app scrubs it and sends it on while the switch is on. */
    sendCrashReport(envelope: string): Promise<number>
}

/** The crash reports bridge, or null on the website and in a Mac app before it. */
export function crashReportsBridge(): MacCrashReportsBridge | null {
    const bridge = macBridge() as (MacBridge & Partial<MacCrashReportsBridge>) | null
    const has = bridge && ['crashReports', 'setCrashReports', 'sendCrashReport'].every(name => typeof bridge[name as keyof MacCrashReportsBridge] === 'function')
    return has ? (bridge as MacBridge & MacCrashReportsBridge) : null
}

/** Export diagnostics (UA-627): the logs zipped where the person picks; false when they cancel. Null on the website. */
export function diagnosticsBridge(): Pick<MacEngineBridge, 'exportDiagnostics'> | null {
    const bridge = macBridge() as (MacBridge & Partial<MacEngineBridge>) | null
    return bridge && typeof bridge.exportDiagnostics === 'function' ? (bridge as Pick<MacEngineBridge, 'exportDiagnostics'>) : null
}
