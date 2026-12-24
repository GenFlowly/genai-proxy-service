import { json } from './respond';
import type { Handler, HostIdentity } from './types';

/** The display fields of the page's profile under a host identity: This Mac, or the cached account. */
function profileOf(identity: HostIdentity, partition: string): { customerId: string; name: string; email?: string; picture?: string } {
  const user = identity.mode === 'none' ? { id: partition, name: 'This Mac' } : identity.user;
  return { customerId: user.id, name: user.name, ...('email' in user && user.email && { email: user.email }), ...('picture' in user && user.picture && { picture: user.picture }) };
}

/**
 * The local answers the page's AuthContext, Settings and a Build turn need as This Mac or with a
 * cached account, so nothing shows a refusal (design rules 8 and 9): a local profile with onboarding
 * done and no consent to ask for, and empty or zero answers for the turn's side calls. The web
 * app's own shapes (its services) are kept.
 */
export function emptyHandlers(): Record<string, Handler> {
  const ok: Handler = async () => json({});
  return {
    'onboard.post': async (request) => json({
      customerId: request.partition,
      aiConfigPreferences: {},
      aiVendorAPIKeyStatusList: [],
      vectorDBConfigStatusList: [],
      onboardingCompleted: true,
      aiDataConsentRequired: false,
      customerName: profileOf(request.identity, request.partition).name,
      ...(profileOf(request.identity, request.partition).picture && { customerPicture: profileOf(request.identity, request.partition).picture }),
      cacheVersions: null,
    }),
    'profile.get': async (request) => json({ ...profileOf(request.identity, request.partition), isDiscoverable: false }),
    'empties.ok': ok,
    'empties.learnedFacts': async () => json({ status: 'done', facts: [] }),
    'empties.aiUsage': async () => json({ inputTokens: 0, outputTokens: 0, totalTokens: 0, tokensReadFromCache: 0, costUsd: 0, usageByModel: null }),
    'empties.usage': async () => json({ totalCostUsd: 0, byVendor: [], byModel: [], byDay: [] }),
    'empties.models': async () => json({ aiVendorModelList: [] }),
    'empties.providers': async () => json({ providers: [] }),
    'empties.requestAgents': async () => json({ entries: [] }),
    'empties.helpers': async () => json({ helpers: [] }),
    'empties.blocks': async () => json([]),
    'empties.conversations': async () => json({ conversations: [], lastEvaluatedKey: null }),
    'empties.projects': async () => json({ projects: [] }),
  };
}
