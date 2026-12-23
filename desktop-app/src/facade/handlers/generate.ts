import type { LocalOrchestrator } from '../orchestrator/orchestrator';
import type { Handler } from '../types';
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

    /** POST /generations/cancel?responseMessageId=: the proxy's `{cancelled}`; false when nothing of that id runs here. */
    'generate.cancel': async (request, params) => {
      const id = param(request, params, 'responseMessageId') ?? param(request, params, 'generationId');
      if (!id) return refuse(400, 'MISSING_PARAMETER', { name: 'responseMessageId' });
      return json({ cancelled: orchestrator.cancel(id) });
    },
  };
}
