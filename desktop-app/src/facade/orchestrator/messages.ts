import { FACADE_CODES, type Feature } from '../types';

/** The reply is whole on the screen, and stored nowhere (TurnMessage.kt). */
export const REPLY_NOT_SAVED = 'TURN_REPLY_NOT_SAVED';

/**
 * The messages a coding-only turn can end with, as the servers word them: the retrieval server's
 * step failures (graph/messages.py), the proxy's turn failure (TurnMessage.kt) and the facade's own
 * refusals (FACADE_CODES). The apps translate by code; the English is the fallback they show.
 */
export const TURN_MESSAGES: Record<string, string> = {
  CODING_AGENT_NO_RUNNER: 'Open the Mac app to run this step.',
  CODING_AGENT_CLI_MISSING: "{agent} isn't installed on this Mac.",
  CODING_AGENT_CLI_SIGNED_OUT: "{agent} isn't signed in on this Mac.",
  CODING_AGENT_NOT_APPROVED: "The coding agent's run wasn't approved on the Mac.",
  CODING_AGENT_APPROVAL_NEEDED: 'Nobody answered on the Mac. Open this run once on the Mac and choose what the coding agent may do there.',
  CODING_AGENT_PROMPT_TOO_LONG: 'The prompt is too long to show on the Mac, so nobody there can allow this run. Make it shorter.',
  CODING_AGENT_WORKSPACE_MISSING: "This Mac has no folder for the workspace '{workspace}'.",
  CODING_AGENT_WORKSPACE_REFUSED: "The folder for the workspace '{workspace}' holds the app's own data or saved credentials, so no coding agent runs there. Choose the project's own folder in Settings.",
  CODING_AGENT_FAILED: 'The coding agent stopped with an error.',
  CODING_AGENT_MODEL_UNKNOWN: "{agent} doesn't know the model '{model}'. Choose another model in the step.",
  CODING_AGENT_UNSUPPORTED_VERSION: "This version of {agent} isn't supported yet. Update Unbiase Code, or use a version it supports.",
  CODING_AGENT_STOPPED: 'The coding agent was stopped on the Mac.',
  CODING_AGENT_APPROVAL_TOOL_BLOCKED: "{agent}'s settings or a policy blocked Unbiase Code's own MCP server, so the run was stopped before it could act without asking you. Allow the unbiase server in {agent}, then try again.",
  CODING_AGENT_ONE_MODEL: "This message's Coding agent step is already running for another model. A coding agent runs on one model at a time.",
  CODING_AGENT_DISCONNECTED: 'The Mac app stopped responding while the coding agent worked.',
  CODING_AGENT_TIME_LIMIT: "The coding agent didn't finish within its {minutes}-minute time limit.",
  TURN_FAILED: 'Generation failed',
  [REPLY_NOT_SAVED]: 'This response may not be saved. Copy it if you want to keep it: it might not be here the next time you open this chat.',
  [FACADE_CODES.LOGIN_REQUIRED]: 'Sign in to use this agent: it needs the account for {feature}.',
  [FACADE_CODES.OFFLINE]: "You're offline: this agent needs our server for {feature}.",
};

/** The codes the Mac app's runner fails a job with (coding_agent.RUNNER_CODES); any other becomes CODING_AGENT_FAILED. */
export const RUNNER_CODES = new Set([
  'CODING_AGENT_CLI_MISSING', 'CODING_AGENT_CLI_SIGNED_OUT', 'CODING_AGENT_NOT_APPROVED', 'CODING_AGENT_APPROVAL_NEEDED', 'CODING_AGENT_PROMPT_TOO_LONG', 'CODING_AGENT_WORKSPACE_MISSING', 'CODING_AGENT_WORKSPACE_REFUSED',
  'CODING_AGENT_DISCONNECTED', 'CODING_AGENT_FAILED', 'CODING_AGENT_MODEL_UNKNOWN', 'CODING_AGENT_UNSUPPORTED_VERSION', 'CODING_AGENT_STOPPED',
  'CODING_AGENT_APPROVAL_TOOL_BLOCKED',
]);

/** A failure as the stream carries it: the English with its params filled in, the code and the params. */
export interface TurnError {
  error: string;
  code: string;
  params: Record<string, string>;
}

export function turnError(code: string, params: Record<string, string> = {}): TurnError {
  const text = TURN_MESSAGES[code] ?? TURN_MESSAGES.TURN_FAILED;
  return { error: text.replace(/\{(\w+)\}/g, (hole, name: string) => params[name] ?? hole), code, params };
}

/** The refusal of a turn that needs the server (design rule 16), by identity. */
export function refusalError(code: typeof FACADE_CODES.LOGIN_REQUIRED | typeof FACADE_CODES.OFFLINE, feature: Feature): TurnError {
  return turnError(code, { feature });
}
