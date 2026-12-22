import { APP_SERVER, ASK_TOOL, ASK_USER_TOOL } from '../runner/mcp-bridge/host';

/**
 * A call to our server's question tools, as Codex and OpenCode report it (UA-490): ask_user is the
 * one they're told to use, approval_prompt (Claude Code's prompt tool) takes the same questions
 * under `input` and answers with the prompt tool's JSON, and a model may pick it anyway.
 */
export function isAskCall(server: string, tool: string): boolean {
  return server === APP_SERVER && (tool === ASK_USER_TOOL || tool === ASK_TOOL);
}

type Json = Record<string, unknown>;

/** The questions asked, joined for the record. */
export function questionsAsked(args: Json | undefined): string {
  const input = args?.input && typeof args.input === 'object' ? (args.input as Json) : args;
  const questions = Array.isArray(input?.questions) ? (input!.questions as Json[]) : [];
  return questions.map((q) => (typeof q?.question === 'string' ? q.question : '')).filter(Boolean).join(' · ');
}

/**
 * The answers alone: out of 'The person answered: "Q" = "A"; …' (host.ts answersText), or out of
 * the prompt tool's JSON ({behavior, updatedInput: {answers}}); the whole text when it reads differently.
 */
export function answersGiven(content: string): string {
  try {
    const parsed = JSON.parse(content) as { behavior?: string; message?: string; updatedInput?: { answers?: Record<string, unknown> } };
    if (parsed && typeof parsed === 'object' && parsed.behavior) {
      const answers = Object.values(parsed.updatedInput?.answers ?? {}).map(String);
      return answers.length ? answers.join(', ') : parsed.message ?? content;
    }
  } catch {
    // Not JSON: the words of ask_user.
  }
  const answers = [...content.matchAll(/"((?:[^"\\]|\\.)*)" = "((?:[^"\\]|\\.)*)"/g)].map((m) => m[2]);
  return answers.length ? answers.join(', ') : content;
}
