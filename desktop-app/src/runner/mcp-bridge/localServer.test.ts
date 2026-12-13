import path from 'path';
import type { ApiReply } from '../api';
import { MemorySecrets } from '../secrets';
import { testLocalServer } from './localServer';

const FAKE_SERVER = path.join(__dirname, '../../../test/fake-mcp/server.js');
const server = { kind: 'local' as const, id: 'lms_1', name: 'Fake local', command: process.execPath, args: [FAKE_SERVER], secretNames: ['FAKE_TOKEN'] };

function setup() {
  const secrets = new MemorySecrets();
  const report = jest.fn(async (): Promise<ApiReply> => ({ status: 200, body: {} }));
  return { secrets, report, options: { secrets, env: { PATH: process.env.PATH }, report } };
}

describe("Preferences' Test of a local MCP server", () => {
  it('starts it with its secret, lists its tools, reports them, and stops it', async () => {
    const t = setup();
    await t.secrets.set('lms_1', 'FAKE_TOKEN', 'tok_test_value');
    const outcome = await testLocalServer(server, t.options);
    expect(outcome).toEqual({ tools: ['secret_present', 'echo', 'fail'], reported: true });
    expect(t.report).toHaveBeenCalledWith('lms_1', [
      { name: 'secret_present', description: 'Says whether FAKE_TOKEN is set.' },
      { name: 'echo', description: 'Returns its text.' },
      { name: 'fail', description: 'Always fails.' },
    ]);
  });

  it('says a missing secret is missing, and starts nothing', async () => {
    const t = setup();
    expect(await testLocalServer(server, t.options)).toEqual({ error: "FAKE_TOKEN isn't in the Keychain yet. Set it first." });
    expect(t.report).not.toHaveBeenCalled();
  });

  it("shows the error when the server doesn't start", async () => {
    const t = setup();
    const outcome = await testLocalServer({ ...server, secretNames: [], command: '/nonexistent/mcp-server' }, t.options);
    expect('error' in outcome && outcome.error).toMatch(/^It didn't start: /);
  });

  it("still lists the tools when our app couldn't take the report", async () => {
    const t = setup();
    t.report.mockResolvedValueOnce({ status: 503, body: null });
    expect(await testLocalServer({ ...server, secretNames: [] }, t.options)).toEqual({ tools: ['secret_present', 'echo', 'fail'], reported: false });
  });
});
