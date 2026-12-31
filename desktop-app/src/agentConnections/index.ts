/*
 * The connections each coding agent on this Mac already holds (P-UA-57): plain Node, no Electron,
 * one reader per agent behind HarnessReader. The agents keep every sign-in: nothing here reads,
 * copies or stores a token, a key or a variable's value.
 */
export { claudeCodeReader, CLAUDE_CODE_MANAGED_DIR } from './claudeCode';
export { codexReader } from './codex';
export { harnessHomes, type HarnessHomes } from './homes';
export { openCodeReader } from './opencode';
export { AgentConnections, type AgentConnectionsDeps } from './service';
export * from './types';
