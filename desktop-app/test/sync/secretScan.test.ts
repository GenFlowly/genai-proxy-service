import { buildHandlers } from '../../src/facade/handlers';
import { mcpSecrets, MemoryVault } from '../../src/runner/secrets';
import type { PushBody } from '../../src/sync/syncClient';
import { call } from '../facade/handlers/fakeRequest';
import { plant, scan } from '../helpers/secretScan';
import { Harness, harness, synced, USER } from './harness';

const P = USER.id;
const SERVER = 'lms_0123456789abcdef0123456789abcdef';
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
    await secrets.set(SERVER, 'GITHUB_TOKEN', dialog.token);
    await secrets.set(SERVER, 'API_KEY', dialog.key);
    await vault.set('app', 'auth0.refreshToken', dialog.password);
    h.store.createLocalServer(P, { id: SERVER, name: 'GitHub', command: 'npx', args: ['server'], secretNames: ['GITHUB_TOKEN', 'API_KEY'] });
    const mine = h.store.createConversation(P, { title: 'Typed' });
    const prompt = h.store.appendMessage(P, { conversationId: mine.id, role: 'user', content: `use ${typed.token} and ${typed.key}, password ${typed.password}` });
    h.store.appendMessage(P, { conversationId: mine.id, role: 'assistant', content: 'done', previousMessageId: prompt.id });

    h.engine.start();
    await synced(h);

    expect(h.server.pushes.length).toBeGreaterThan(0);
    const captures = Object.fromEntries(h.server.pushes.map((push, i) => [`sync push ${i + 1}`, JSON.stringify(push)]));
    expect(scan([dialog, typed], { captures, allow: [{ decoy: 'typed', where: /^sync push \d+$/ }] })).toEqual([]);
    expect(scan(typed, { captures }).map((hit) => hit.kind).sort()).toEqual(['key', 'password', 'token']);
    // The Mac-run server goes up with its secrets' names (contract v1), never a value.
    expect(h.server.pushes.flatMap((push) => (push as PushBody).localMcpServers ?? [])).toEqual([expect.objectContaining({ id: SERVER, secretNames: ['GITHUB_TOKEN', 'API_KEY'] })]);
    expect(h.server.localServers.get(SERVER)).toMatchObject({ secretNames: ['GITHUB_TOKEN', 'API_KEY'] });
    expect(scan(dialog, { captures: { 'log lines': JSON.stringify(h.log.mock.calls) } })).toEqual([]);
  });

  it('carries an instruction\'s and a part\'s text as content (UA-549): a decoy typed into them is in the sync body alone, never in a log line', async () => {
    h = await harness({ identity: SIGNED_IN });
    const typed = plant('typed');
    const handlers = buildHandlers(h.store);
    const as = { identity: SIGNED_IN, partition: P };
    const part = (await call(handlers['parts.create'], { ...as, method: 'POST', body: { name: 'Keys', text: `deploy key ${typed.key}` } })).body as { id: string };
    const ins = (await call(handlers['instructions.draft'], { ...as, method: 'POST', body: { name: 'Ops', blocks: [{ type: 'text', text: `token ${typed.token}, password ${typed.password}` }, { type: 'part', partId: part.id, version: null }] } })).body as { id: string };
    await call(handlers['versioning.commit'], { ...as, method: 'POST', body: { rev: 1 } }, { type: 'instructions', entityId: ins.id });

    h.engine.start();
    await synced(h);

    const captures = Object.fromEntries(h.server.pushes.map((push, i) => [`sync push ${i + 1}`, JSON.stringify(push)]));
    // The part's text goes with the part and again in the instruction's frozen text and rendered text.
    expect([...new Set(scan(typed, { captures }).map((hit) => hit.kind))].sort()).toEqual(['key', 'password', 'token']);
    expect(scan(typed, { captures, allow: [{ decoy: 'typed', where: /^sync push \d+$/ }] })).toEqual([]);
    expect(scan(typed, { captures: { 'log lines': JSON.stringify(h.log.mock.calls) } })).toEqual([]);
  });
});
