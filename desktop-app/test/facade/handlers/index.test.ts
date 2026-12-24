import { buildHandlers } from '../../../src/facade/handlers';
import { fakeRequest, tempStore } from './fakeRequest';

describe('buildHandlers', () => {
  it('names every local handler once, for the route table to register in one call', () => {
    const t = tempStore();
    try {
      const handlers = buildHandlers(t.store);
      expect(Object.keys(handlers).sort()).toEqual([
        'agents.check', 'agents.create', 'agents.delete', 'agents.export', 'agents.fork', 'agents.get', 'agents.import', 'agents.list', 'agents.spec', 'agents.specValidate', 'agents.testRun', 'agents.update', 'agents.validation',
        'connectors.delete', 'connectors.list', 'connectors.mcpConnect', 'connectors.mcpDiscover', 'connectors.openapiImport', 'connectors.openapiPreview', 'connectors.tools',
        'conversations.delete', 'conversations.fork', 'conversations.get', 'conversations.list', 'conversations.listPinned', 'conversations.markRead', 'conversations.pin', 'conversations.setTitle', 'conversations.unpin',
        'credentials.delete', 'credentials.embeddingKey', 'credentials.list', 'credentials.sealingKey', 'credentials.store', 'credentials.vectorDb', 'credentials.vendorKey',
        'empties.aiUsage', 'empties.helpers', 'empties.learnedFacts', 'empties.models', 'empties.moderation', 'empties.providers', 'empties.requestAgents', 'empties.usage',
        'instructions.create', 'instructions.delete', 'instructions.draft', 'instructions.list', 'instructions.recent', 'instructions.templates', 'instructions.usage', 'instructions.version',
        'mcp.create', 'mcp.delete', 'mcp.get', 'mcp.list', 'mcp.setTools', 'mcp.update',
        'onboard.post',
        'parts.create', 'parts.delete', 'parts.draft', 'parts.followers', 'parts.get', 'parts.list', 'parts.version',
        'preferences.clear', 'preferences.get', 'preferences.list', 'preferences.save',
        'projects.assign', 'projects.create', 'projects.delete', 'projects.list', 'projects.listConversations', 'projects.rename', 'projects.unassign',
        'versioning.commit', 'versioning.draftDelete', 'versioning.draftGet', 'versioning.draftPut', 'versioning.restore', 'versioning.version', 'versioning.versions',
      ]);
      for (const handler of Object.values(handlers)) expect(typeof handler).toBe('function');
    } finally {
      t.cleanup();
    }
  });

  it('names a bundled agent for a preference through the catalog', async () => {
    const t = tempStore();
    try {
      const handlers = buildHandlers(t.store);
      const response = await handlers['preferences.save'](fakeRequest({ method: 'PUT', body: { level: 'edit' } }), { scope: 'agent', id: 'bundled:claude-code' });
      expect(await response.json()).toMatchObject({ name: 'Claude Code', level: 'edit' });
    } finally {
      t.cleanup();
    }
  });
});
