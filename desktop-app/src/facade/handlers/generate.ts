import { REPLY_NOT_SAVED } from '../orchestrator/messages';
import type { LocalOrchestrator } from '../orchestrator/orchestrator';
import type { Handler } from '../types';
import { isForward } from './agentNeeds';
import { json, param, refuse } from './replies';

/**
 * The generate stream and its cancel, answered on the Mac for a coding-only agent (UA-453,
 * design rules 14-16). `generate.stream` answers the FORWARD sentinel (agentNeeds.ts) when the
 * server is to run the turn, and a refusal before any row is written when it can't be run here.
 */
export function generateHandlers(orchestrator: LocalOrchestrator): Record<string, Handler> {
  return {
    /** POST /generate-text-stream */
    'generate.stream': async (request) => orchestrator.generate(request),

    /** POST /generate-text: the same turn, answered whole once it ended, as the proxy's GenerateTextResponse. */
    'generate.text': async (request) => {
      const streamed = await orchestrator.generate(request);
      if (isForward(streamed) || !streamed.ok || !streamed.body) return streamed;
      const { text, done, stopped } = await readTurn(streamed);
      const notSaved = done?.c === REPLY_NOT_SAVED;
      if (done && done.status !== 'ok' && (stopped || !notSaved)) {
        return json({ error: done.m ?? 'The turn failed.', code: done.c ?? 'TURN_FAILED', params: done.p ?? null }, stopped ? 409 : 500);
      }
      return json({
        text,
        aiVendor: streamed.headers.get('X-Ai-Vendor'),
        model: null,
        conversationId: streamed.headers.get('X-Conversation-Id'),
        messageId: streamed.headers.get('X-Response-Message-Id'),
        inFlight: false,
        runId: null,
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        tokensReadFromCache: null,
        reasoningTokens: null,
        costUsd: null,
        reasoningCostUsd: null,
        usageByModel: null,
        stopReason: null,
        error: null,
        ...(notSaved && { code: REPLY_NOT_SAVED }),
      });
    },

    /** POST /generations/cancel?responseMessageId=: the proxy's `{cancelled}`; false when nothing of that id runs here. */
    'generate.cancel': async (request, params) => {
      const id = param(request, params, 'responseMessageId') ?? param(request, params, 'generationId');
      if (!id) return refuse(400, 'MISSING_PARAMETER', { name: 'responseMessageId' });
      return json({ cancelled: orchestrator.cancel(id) });
    },
  };
}

interface DoneFrame {
  status: string;
  m?: string;
  c?: string;
  p?: Record<string, string> | null;
}

/** Reads a turn's stream to its end: the reply's text (the `c` frames), the `done` frame, and whether it was stopped, which its step says when the `done` frame names a reply that wasn't saved. */
async function readTurn(response: Response): Promise<{ text: string; done: DoneFrame | null; stopped: boolean }> {
  let stopped = false;
  let text = '';
  let done: DoneFrame | null = null;
  for (const line of (await response.text()).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let frame: { t?: string; v?: unknown; status?: string; m?: string; c?: string; p?: Record<string, string> | null };
    try {
      frame = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (frame.t === 'c' && typeof frame.v === 'string') text += frame.v;
    else if (frame.t === 'ac' && (frame.v as { interrupted?: boolean } | null)?.interrupted) stopped = true;
    else if (frame.t === 'done' && typeof frame.status === 'string') done = { status: frame.status, m: frame.m, c: frame.c, p: frame.p };
  }
  return { text, done, stopped: stopped || done?.status === 'cancelled' };
}
