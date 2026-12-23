import type { LocalOrchestrator } from '../orchestrator/orchestrator';
import type { Handler } from '../types';
import { bodyOf, isString, json, param, refuse, stringList } from './replies';

/** The proxy's run messages (GenerationMessage.kt), for the runs the Mac answers. */
const RUN_MESSAGES = {
  GENERATION_RUN_NOT_ACTIVE: 'run is not active for this conversation',
} as const;

function refuseRun(status: number, code: keyof typeof RUN_MESSAGES): Response {
  return json({ error: RUN_MESSAGES[code], code, params: null }, status);
}

/**
 * A local run's reattach and resume (UA-453): the frames replayed from a sequence and followed
 * live, and the coding agent's question answered. A run the Mac isn't running answers 404, as the
 * proxy does for a run that isn't the conversation's: the page then reads the saved reply.
 */
export function runHandlers(orchestrator: LocalOrchestrator): Record<string, Handler> {
  return {
    /** GET /runs/:runId/stream?conversationId=&fromSeq= */
    'runs.reattach': async (request, params) => {
      const runId = param(request, params, 'runId');
      if (!runId) return refuse(400, 'MISSING_PARAMETER', { name: 'runId' });
      const fromSeq = Number.parseInt(request.query.get('fromSeq') ?? request.query.get('from_seq') ?? '0', 10);
      const response = orchestrator.reattach(runId, request.query.get('conversationId'), Number.isFinite(fromSeq) ? fromSeq : 0);
      return response ?? refuseRun(404, 'GENERATION_RUN_NOT_ACTIVE');
    },

    /** POST /runs/:runId/resume {reply, selections?, request_id?}: the proxy's `{resumed}`. */
    'runs.resume': async (request, params) => {
      const runId = param(request, params, 'runId');
      if (!runId) return refuse(400, 'MISSING_PARAMETER', { name: 'runId' });
      const body = await bodyOf(request);
      if (!body || !isString(body.reply)) return refuse(400, 'INVALID_REQUEST_FORMAT');
      const answered = orchestrator.resume(runId, {
        reply: body.reply,
        selections: stringList(body.selections),
        requestId: isString(body.request_id) ? body.request_id : null,
      });
      if (answered === null) return refuseRun(404, 'GENERATION_RUN_NOT_ACTIVE');
      return json({ resumed: answered !== false }, answered === false ? 409 : 200);
    },
  };
}
