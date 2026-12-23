import { emptyHandlers } from '../../../src/facade/handlers/empties';
import { call, expectShape, proxyShape } from './fakeRequest';

describe('the empty answers around a turn', () => {
  const h = emptyHandlers();

  it('answer every side call with the proxy\'s shape and nothing in it', async () => {
    const facts = await call(h['empties.learnedFacts'], { path: '/v1/conversation/learned-facts', query: { conversationId: 'c', messageId: 'm' } });
    expectShape(facts.body, proxyShape('learnedFacts'));
    expect(facts.body).toEqual({ status: 'done', facts: [] });

    for (const kind of ['llm', 'embedding']) {
      const usage = await call(h['empties.usage'], { path: `/v1/usage/${kind}`, query: { from: '2026-12-01', to: '2026-12-22' } });
      expectShape(usage.body, proxyShape('usageSummary'));
      expect(usage.body).toEqual({ totalCostUsd: 0, byVendor: [], byModel: [], byDay: [] });
    }
    const vectors = await call(h['empties.usage'], { path: '/v1/usage/vector-db', query: { from: 'a', to: 'b' } });
    expectShape(vectors.body, proxyShape('usageVectorDb'));
    const search = await call(h['empties.usage'], { path: '/v1/usage/web-search', query: { from: 'a', to: 'b' } });
    expectShape(search.body, proxyShape('usageEstimate'));
    expect(search.body).toMatchObject({ isEstimate: true, totalCostUsd: 0 });

    const ai = await call(h['empties.aiUsage'], { path: '/v1/message/usage', query: { conversationId: 'c', messageId: 'm' } });
    expectShape(ai.body, proxyShape('aiUsage'));
    expect(ai.body).toMatchObject({ costUsd: null, usageByModel: null });

    const models = await call(h['empties.models'], { path: '/v1/models', query: { vendors: 'OPENAI, anthropic,,' } });
    expectShape(models.body, proxyShape('models'));
    expect(models.body).toEqual({ aiVendorModelList: [{ aiVendor: 'OPENAI', modelsList: [] }, { aiVendor: 'anthropic', modelsList: [] }] });
    expect((await call(h['empties.models'], { path: '/v1/models' })).body).toEqual({ aiVendorModelList: [] });

    const providers = await call(h['empties.providers'], { path: '/v1/providers' });
    expectShape(providers.body, proxyShape('providers'));
    const requestAgents = await call(h['empties.requestAgents'], { path: '/v1/request-agents' });
    expectShape(requestAgents.body, proxyShape('requestAgents'));
    const helpers = await call(h['empties.helpers'], { path: '/v1/helpers' });
    expectShape(helpers.body, proxyShape('helpers'));
    expect(helpers.body).toEqual({ helpers: [] });
  });

  it('moderation: no blocked users, no shared owner, and a report or a block is taken', async () => {
    expect((await call(h['empties.moderation'], { method: 'GET', path: '/v1/blocks' })).body).toEqual([]);
    const owner = await call(h['empties.moderation'], { method: 'GET', path: '/v1/shared-item/owner', query: { entityType: 'CONVERSATION', entityId: 'c' } });
    expect(owner.status).toBe(404);
    expectShape(owner.body, proxyShape('error'));
    const report = await call(h['empties.moderation'], { method: 'POST', path: '/v1/reports', body: { entityType: 'CONVERSATION', entityId: 'c', reason: 'SPAM' } });
    expectShape(report.body, proxyShape('status'));
    expect((await call(h['empties.moderation'], { method: 'DELETE', path: '/v1/blocks/x' })).body).toEqual({ status: 'success' });
  });
});
