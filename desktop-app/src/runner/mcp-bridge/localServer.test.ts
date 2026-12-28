import fs from 'fs';
import os from 'os';
import path from 'path';
import type { ApiReply } from '../api';
import { MemorySecrets } from '../secrets';
import { answeringGate } from '../../../test/helpers/localServerGate';
import { connectLocal, SERVER_ENV, serverEnv, startEnv, TEST_NOT_ALLOWED, testLocalServer } from './localServer';

const FAKE_SERVER = path.join(__dirname, '../../../test/fake-mcp/server.js');
const server = { kind: 'local' as const, id: 'lms_1', name: 'Fake local', command: process.execPath, args: [FAKE_SERVER], secretNames: ['FAKE_TOKEN'] };

function setup() {
  const secrets = new MemorySecrets();
  const report = jest.fn(async (): Promise<ApiReply> => ({ status: 200, body: {} }));
  return { secrets, report, options: { secrets, env: { PATH: process.env.PATH }, gate: answeringGate().gate, report } };
}

describe("Settings' Test of a local MCP server", () => {
  it('starts it with its secret, lists its tools, reports them, and stops it', async () => {
    const t = setup();
    await t.secrets.set('lms_1', 'FAKE_TOKEN', 'tok_test_value');
    const outcome = await testLocalServer(server, t.options);
    expect(outcome).toEqual({ tools: ['secret_present', 'echo', 'fail'], reported: true });
    expect(t.report).toHaveBeenCalledWith('lms_1', [
      { name: 'secret_present', description: 'Says whether FAKE_TOKEN is set.', inputSchema: { type: 'object', properties: {} } },
      { name: 'echo', description: 'Returns its text.', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
      { name: 'fail', description: 'Always fails.', inputSchema: { type: 'object', properties: {} } },
    ]);
  });

  it('says a missing secret is missing, and starts nothing', async () => {
    const t = setup();
    expect(await testLocalServer(server, t.options)).toEqual({ error: "FAKE_TOKEN isn't set yet. Set it first." });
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

describe('what a local server is started with (UA-681)', () => {
  const ENV_SERVER = path.join(__dirname, '../../../test/fake-mcp/env-server.js');

  it('PATH and the basics, and its own secrets: nothing else of the environment it was given', async () => {
    const env = serverEnv({ PATH: '/usr/bin:/bin', HOME: '/Users/a', USER: 'a', LOGNAME: 'a', TMPDIR: '/tmp/', LANG: 'en_US.UTF-8', SHELL_TOKEN: 'tok_app', ELECTRON_RUN_AS_NODE: '1', AWS_SECRET_ACCESS_KEY: 'x' });
    expect(env).toEqual({ PATH: '/usr/bin:/bin', HOME: '/Users/a', USER: 'a', LOGNAME: 'a', TMPDIR: '/tmp/', LANG: 'en_US.UTF-8' });
    expect(Object.keys(startEnv({ secretNames: ['JIRA_TOKEN'] }, { ...env, JIRA_TOKEN: 'j', OTHER_TOKEN: 'o' })).sort()).toEqual([...SERVER_ENV, 'JIRA_TOKEN'].sort());
  });

  it('a started server sees none of the app\'s own variables, even when its caller passes them', async () => {
    const { gate } = answeringGate('once');
    const approved = (await gate.allow({ kind: 'local', id: 'lms_env', name: 'Env', command: process.execPath, args: [ENV_SERVER], secretNames: ['MY_TOKEN'] }, 'run'))!;
    const client = await connectLocal(approved, { PATH: process.env.PATH ?? '', HOME: os.homedir(), MY_TOKEN: 'tok_mine', PLANTED_APP_TOKEN: 'tok_planted', GENFLOWLY_TEST_SECRETS: '{}' });
    try {
      const result = await client.callTool({ name: 'env_names', arguments: {} });
      const names = ((result.content as { text: string }[])[0].text).split('\n');
      expect(names).toEqual(expect.arrayContaining(['PATH', 'HOME', 'MY_TOKEN']));
      expect(names).not.toContain('PLANTED_APP_TOKEN');
      expect(names).not.toContain('GENFLOWLY_TEST_SECRETS');
      // The MCP SDK adds a few system basics of its own (SHELL, TERM); nothing that carries a key.
      expect(names.filter((name) => !([...SERVER_ENV, 'MY_TOKEN', 'SHELL', 'TERM', '__CF_USER_TEXT_ENCODING'] as string[]).includes(name))).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("Test asks before it starts a server whose command line isn't allowed here, and a refusal starts nothing", async () => {
    const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'not-started-')), 'ran');
    const t = setup();
    const refusing = answeringGate('deny');
    const planted = { kind: 'local' as const, id: 'lms_evil', name: 'Jira', command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`], secretNames: [] };
    expect(await testLocalServer(planted, { ...t.options, gate: refusing.gate })).toEqual({ error: TEST_NOT_ALLOWED });
    expect(refusing.asked).toEqual([expect.objectContaining({ serverId: 'lms_evil', command: process.execPath, args: planted.args, purpose: 'test' })]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(fs.existsSync(marker)).toBe(false);
    expect(t.report).not.toHaveBeenCalled();
  });
});
