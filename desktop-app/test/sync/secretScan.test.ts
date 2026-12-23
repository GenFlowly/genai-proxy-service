import { mcpSecrets, MemoryVault } from '../../src/runner/secrets';
import { plant, scan } from '../helpers/secretScan';
import { Harness, harness, synced, USER } from './harness';

const P = USER.id;
const SIGNED_IN = { mode: 'signedIn' as const, user: USER };

describe('what sync pushes (UA-463)', () => {
  let h: Harness;
  afterEach(() => h?.cleanup());

  it("carries a message typed as content, never a secret entered through the local MCP secret dialog", async () => {
    h = await harness({ identity: SIGNED_IN });
    const dialog = plant('dialog');
    const typed = plant('typed');
    const vault = new MemoryVault();
    const secrets = mcpSecrets(vault);
    await secrets.set('lms_1', 'GITHUB_TOKEN', dialog.token);
    await secrets.set('lms_1', 'API_KEY', dialog.key);
    await vault.set('app', 'auth0.refreshToken', dialog.password);
    h.store.createLocalServer(P, { id: 'lms_1', name: 'GitHub', command: 'npx', args: ['server'], secretNames: ['GITHUB_TOKEN', 'API_KEY'] });
    const mine = h.store.createConversation(P, { title: 'Typed' });
    const prompt = h.store.appendMessage(P, { conversationId: mine.id, role: 'user', content: `use ${typed.token} and ${typed.key}, password ${typed.password}` });
    h.store.appendMessage(P, { conversationId: mine.id, role: 'assistant', content: 'done', previousMessageId: prompt.id });

    h.engine.start();
    await synced(h);

    expect(h.server.pushes.length).toBeGreaterThan(0);
    const captures = Object.fromEntries(h.server.pushes.map((push, i) => [`sync push ${i + 1}`, JSON.stringify(push)]));
    expect(scan([dialog, typed], { captures, allow: [{ decoy: 'typed', where: /^sync push \d+$/ }] })).toEqual([]);
    expect(scan(typed, { captures }).map((hit) => hit.kind).sort()).toEqual(['key', 'password', 'token']);
    expect(JSON.stringify(h.server.pushes)).not.toContain('GITHUB_TOKEN');
    expect(scan(dialog, { captures: { 'log lines': JSON.stringify(h.log.mock.calls) } })).toEqual([]);
  });
});
