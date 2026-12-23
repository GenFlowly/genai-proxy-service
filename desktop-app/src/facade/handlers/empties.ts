import type { Handler } from '../types';
import { json, refuse, success } from './replies';

/**
 * The calls the page makes around a turn that the server would answer from the account, answered
 * here with the proxy's shapes and nothing in them (UA-451, design rule 8): a turn as This Mac
 * never shows a refusal where a list or a number would be.
 */
export function emptyHandlers(): Record<string, Handler> {
  return {
    /** GET /conversation/learned-facts: Build learns no memories (UA-368 canceled); `done` with none stops the page's polling. */
    'empties.learnedFacts': async () => json({ status: 'done', facts: [] }),

    /** GET /usage/llm|embedding|vector-db|web-search?from&to: the proxy's summaries at zero. */
    'empties.usage': async (request) => {
      const kind = request.path.split('?')[0].split('/').filter(Boolean).pop();
      switch (kind) {
        case 'vector-db': return json({ breakdown: [] });
        case 'web-search': return json({ totalCostUsd: 0, isEstimate: true, breakdown: [] });
        default: return json({ totalCostUsd: 0, byVendor: [], byModel: [], byDay: [] });
      }
    },

    /** GET /message/usage?conversationId&messageId: a coding turn has no token usage to report. */
    'empties.aiUsage': async () => json({
      inputTokens: null, outputTokens: null, totalTokens: null, tokensReadFromCache: null, reasoningTokens: null, costUsd: null, reasoningCostUsd: null, usageByModel: null,
    }),

    /**
     * The moderation routes: nothing is shared from a Mac, so there are no blocked users, no shared
     * item has an owner to look up, and a report or a block is taken and goes nowhere.
     */
    'empties.moderation': async (request) => {
      const route = request.path.split('?')[0];
      if (route.endsWith('/shared-item/owner')) return refuse(404, 'CONVERSATION_NOT_FOUND');
      if (request.method === 'GET') return json([]);
      return success();
    },

    /** GET /models?vendors=a,b: each vendor asked for, with no models. */
    'empties.models': async (request) => {
      const vendors = (request.query.get('vendors') ?? '').split(',').map((v) => v.trim()).filter(Boolean);
      return json({ aiVendorModelList: vendors.map((aiVendor) => ({ aiVendor, modelsList: [] })) });
    },

    /** GET /providers */
    'empties.providers': async () => json({ providers: [] }),

    /** GET /request-agents */
    'empties.requestAgents': async () => json({ entries: [] }),

    /** GET /helpers */
    'empties.helpers': async () => json({ helpers: [] }),
  };
}
