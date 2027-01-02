#!/usr/bin/env node
/*
 * Stands in for Claude Code, Codex or OpenCode in tests. It replays a fixture: a JSON Lines
 * file of steps, run in order.
 *
 *   {"stdout": "<line>", "delayMs": 50}       print a line, after an optional wait
 *   {"stderr": "<line>"}                      print a line to stderr
 *   {"write": {"path": "a.txt", "append": "x"}}   append to a file in the working folder
 *   {"spawnChild": true}                      start a child that would outlive this process,
 *                                             and print {"childPid": <pid>}
 *   {"spawnChild": {"pidFile": "child.pid"}}  the same, writing the pid to that file in the
 *                                             working folder instead (output stays the CLI's)
 *   {"spawnChild": {"pidFile": "c.pid", "detached": true}}   the child in a process group of its
 *                                             own, as OpenCode starts its server and commands
 *   {"sleepMs": 60000}                        wait, for Stop and time-limit tests
 *   {"mcpCall": {"server": "github", "tool": "search_code", "arguments": {}, "id": "toolu_1"}}
 *                                             call a tool on a server from the --mcp-config it
 *                                             was given, really, and print the call and its
 *                                             result as Claude Code's stream-json does; ${HOME}
 *                                             in its arguments is this Mac's home folder
 *   {"mcpCall": {..., "format": "opencode"}}   the same from OpenCode's config (the mcp.servers
 *                                             of OPENCODE_CONFIG_CONTENT), printed as OpenCode's
 *                                             run --format json does
 *   {"onStop": {"stdout": ["<line>"], "exit": 143}}   from here on, SIGTERM prints these lines
 *                                             and exits with this code, as the real CLI does
 *   {"exit": 0}                               end with this code
 *
 * Lines starting with // are comments: where the recording came from.
 *
 * OpenCode runs as a server and a client (UA-215), and the fake does too:
 *
 *   serve --stdio --port <n>     listens on 127.0.0.1:<n>, asking for OPENCODE_PASSWORD as OpenCode's
 *                                server does, prints {"url": "http://127.0.0.1:<n>"} and ends when its
 *                                input closes. It does what the client asks of it: its file writes,
 *                                commands (spawnChild) and MCP calls, which OpenCode's server makes,
 *                                not its client.
 *   run --server <url> ...       replays the fixture as the client, sending each write, spawnChild
 *                                and mcpCall step to the server.
 *
 * The fixture comes from FAKE_CLI_FIXTURE. FAKE_CLI_ANSWERS, a JSON object of argument prefixes to
 * fixtures (such as {"--version": "version.jsonl", "auth status": "auth-signed-in.jsonl"}), answers
 * those commands from their own fixtures, for an adapter's check. Every argument it was started
 * with is printed first, on stderr, as {"argv": [...]}, so tests can check the command line an
 * adapter built. No delayMs is longer than FAKE_CLI_LONGEST_DELAY_MS, when set: a recording has the seconds
 * its model thought, which most tests needn't wait for. With FAKE_CLI_SAY_ON_STOP set, an onStop step prints {"onStop": true} on stderr once
 * SIGTERM does what it says, so a test can stop it then, not after a guessed time. With
 * FAKE_CLI_RECORD_INPUT set to a file, every start appends a line to it: {"argv": [...],
 * "appendSystemPrompt": <the --append-system-prompt-file's text, or null>, "mcpConfig": <the
 * --mcp-config file's text, or null>, "env": {...}}, so an end-to-end test can see what the CLI was
 * given after its run's folder is gone.
 *
 * Claude Code's init event lists the MCP servers it started with, and the fake lists them as Claude
 * Code 2.1.352 does: the recorded ones, the --mcp-config servers, the person's own from
 * FAKE_CLI_AGENT_SERVERS (a JSON list of {"name", "scope"}, scope user, local, project, plugin or
 * account; none with --strict-mcp-config or --setting-sources "", only user, plugin and account
 * with --setting-sources user) and claude-in-chrome with --chrome. deniedMcpServers and
 * allowedMcpServers of the --settings and of FAKE_CLI_POLICY (the person's or an organization's
 * settings, as JSON) leave servers out: only entries whose one key is serverName count, as in Claude
 * Code. A server left out of the --mcp-config ones is said on stderr as Claude Code says it.
 */
const { Buffer } = require('buffer');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The server's command from the CLI's MCP setup: Claude Code's --mcp-config, or OpenCode's config. */
function mcpServer(server, format) {
  if (format === 'opencode') {
    const entry = (JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}').mcp?.servers ?? {})[server];
    return entry && { command: entry.command[0], args: entry.command.slice(1), env: entry.environment };
  }
  const argv = process.argv.slice(2);
  return JSON.parse(fs.readFileSync(argv[argv.indexOf('--mcp-config') + 1], 'utf8')).mcpServers[server];
}

/** Calls a tool the way the CLI does: starts the server from the MCP setup and talks MCP to it. */
async function mcpCall({ server, tool, arguments: given = {}, id, format }) {
  const input = JSON.parse(JSON.stringify(given).split('${HOME}').join(os.homedir()));
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
  const config = mcpServer(server, format);
  if (!config) throw new Error(`no MCP server ${server} in the setup`);
  const name = `mcp__${server}__${tool}`;
  const lines = [];
  if (format !== 'opencode') {
    lines.push(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } }));
  }
  const client = new Client({ name: 'fake-cli', version: '1.0.0' });
  const start = Date.now();
  let result;
  try {
    await client.connect(new StdioClientTransport({ command: config.command, args: config.args, env: { ...process.env, ...config.env }, stderr: 'ignore' }));
    result = await client.callTool({ name: tool, arguments: input });
  } catch (error) {
    result = { content: [{ type: 'text', text: String(error.message) }], isError: true };
  } finally {
    await client.close().catch(() => undefined);
  }
  if (format === 'opencode') {
    const text = (result.content ?? []).map((part) => part.text ?? '').join('');
    const time = { start, end: Date.now() };
    const state = result.isError ? { status: 'error', input, error: text, time } : { status: 'completed', input, output: text, title: `${server}_${tool}`, time };
    lines.push(JSON.stringify({ type: 'tool_use', timestamp: time.end, part: { type: 'tool', id, tool: `${server}_${tool}`, state } }));
    return lines;
  }
  lines.push(JSON.stringify({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: id, content: result.content, ...(result.isError && { is_error: true }) }] },
  }));
  return lines;
}

/** Starts a child that would outlive the CLI, as a command left running does. Returns what to print. */
function spawnChild(step) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: step.detached === true });
  if (step.pidFile) {
    fs.writeFileSync(path.resolve(process.cwd(), step.pidFile), String(child.pid));
    return [];
  }
  return [JSON.stringify({ childPid: child.pid })];
}

/** Appends to a file in the working folder, as a CLI's edit tool does. */
function write(step) {
  const target = path.resolve(process.cwd(), step.path);
  if (!target.startsWith(process.cwd() + path.sep)) throw new Error(`refusing to write outside the folder: ${target}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.appendFileSync(target, step.append ?? '');
}

const argv = process.argv.slice(2);
const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);

/** A --settings value: inline JSON or a file. */
function settingsFlag() {
  const value = flag('--settings');
  if (!value) return {};
  try {
    return JSON.parse(value.trim().startsWith('{') ? value : fs.readFileSync(value, 'utf8'));
  } catch {
    return {};
  }
}

const SCOPES_OF_USER_SOURCE = new Set(['user', 'plugin', 'account']);
const byName = (list) => (Array.isArray(list) ? list.filter((rule) => rule && typeof rule === 'object' && Object.keys(rule).length === 1 && typeof rule.serverName === 'string').map((rule) => rule.serverName) : []);

/** The init event's mcp_servers as Claude Code would list them for this start. */
function initServers(recorded) {
  const settings = [settingsFlag(), JSON.parse(process.env.FAKE_CLI_POLICY || '{}')];
  const denied = new Set(settings.flatMap((s) => byName(s.deniedMcpServers)));
  const allowLists = settings.filter((s) => Array.isArray(s.allowedMcpServers)).map((s) => new Set(byName(s.allowedMcpServers)));
  const loads = (name) => !denied.has(name) && allowLists.every((allowed) => allowed.has(name));
  const config = flag('--mcp-config');
  const dynamic = config && fs.existsSync(config) ? Object.keys(JSON.parse(fs.readFileSync(config, 'utf8')).mcpServers ?? {}) : [];
  const sources = flag('--setting-sources');
  const own = argv.includes('--strict-mcp-config') || sources === '' ? [] : JSON.parse(process.env.FAKE_CLI_AGENT_SERVERS || '[]')
    .filter((server) => sources === undefined || (sources.split(',').includes('user') && SCOPES_OF_USER_SOURCE.has(server.scope)) || sources.split(',').includes(server.scope));
  const listed = [...recorded];
  for (const name of dynamic) {
    if (!loads(name)) process.stderr.write(`MCP server blocked by enterprise policy: ${name}\n`);
    else if (!listed.some((s) => s.name === name)) listed.push({ name, status: 'connected', source: 'dynamic' });
  }
  for (const server of own) {
    if (loads(server.name) && !listed.some((s) => s.name === server.name)) listed.push({ name: server.name, status: 'connected', ...(server.scope && { source: server.scope }) });
  }
  if (argv.includes('--chrome')) listed.push({ name: 'claude-in-chrome', status: 'connected' });
  return listed;
}

/** A recorded line, with Claude Code's init event listing this start's MCP servers. */
function replayed(line) {
  if (argv[0] !== '-p' || !line.startsWith('{"type":"system","subtype":"init"')) return line;
  const event = JSON.parse(line);
  return JSON.stringify({ ...event, mcp_servers: initServers(event.mcp_servers ?? []) });
}
const authorized = (request) => request.headers.authorization === `Basic ${Buffer.from(`opencode:${process.env.OPENCODE_PASSWORD}`).toString('base64')}`;

/** OpenCode's server: does the client's writes and MCP calls, for the password only, until its input closes. */
function serve() {
  const port = Number(flag('--port'));
  if (!process.env.OPENCODE_PASSWORD || !port) {
    process.stderr.write('serve needs --port and OPENCODE_PASSWORD\n');
    process.exit(2);
  }
  const server = http.createServer((request, response) => {
    if (!authorized(request)) return response.writeHead(401).end();
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', async () => {
      try {
        const step = JSON.parse(body);
        const lines = step.mcpCall ? await mcpCall(step.mcpCall) : step.spawnChild ? spawnChild(step.spawnChild) : (write(step.write), []);
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ lines }));
      } catch (error) {
        response.writeHead(500).end(String(error.message));
      }
    });
  });
  server.listen(port, '127.0.0.1', () => process.stdout.write(JSON.stringify({ url: `http://127.0.0.1:${port}` }) + '\n'));
  process.stdin.on('end', () => process.exit(0));
  process.stdin.on('close', () => process.exit(0));
  process.stdin.resume();
}

/** A step the server does for the client: what it prints comes back to the client. */
function onServer(step) {
  return new Promise((resolve, reject) => {
    const request = http.request(`${flag('--server')}/fake/step`, {
      method: 'POST',
      headers: { authorization: `Basic ${Buffer.from(`opencode:${process.env.OPENCODE_PASSWORD}`).toString('base64')}` },
    }, (response) => {
      let body = '';
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => (response.statusCode === 200 ? resolve(JSON.parse(body).lines) : reject(new Error(`the server answered ${response.statusCode}`))));
    });
    request.on('error', reject);
    request.end(JSON.stringify(step));
  });
}

/** What this start was given, for FAKE_CLI_RECORD_INPUT. */
function recordInput() {
  const file = flag('--append-system-prompt-file');
  const appendSystemPrompt = file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  const config = flag('--mcp-config');
  const mcpConfig = config && fs.existsSync(config) ? fs.readFileSync(config, 'utf8') : null;
  fs.appendFileSync(process.env.FAKE_CLI_RECORD_INPUT, JSON.stringify({ argv, appendSystemPrompt, mcpConfig, env: process.env }) + '\n');
}

async function main() {
  process.stderr.write(JSON.stringify({ argv: process.argv.slice(2) }) + '\n');
  if (process.env.FAKE_CLI_RECORD_INPUT) recordInput();
  if (argv[0] === 'serve') return serve();
  const viaServer = flag('--server') !== undefined;
  const args = process.argv.slice(2).join(' ');
  const answers = JSON.parse(process.env.FAKE_CLI_ANSWERS || '{}');
  const answer = Object.keys(answers).find((prefix) => args === prefix || args.startsWith(prefix + ' '));
  const fixture = answer ? answers[answer] : process.env.FAKE_CLI_FIXTURE;
  if (!fixture) {
    process.stderr.write('FAKE_CLI_FIXTURE is not set\n');
    process.exit(64);
  }
  const steps = fs
    .readFileSync(fixture, 'utf8')
    .split('\n')
    .filter((line) => line.trim() && !line.trim().startsWith('//'))
    .map((line) => JSON.parse(line));
  const longestDelay = Number(process.env.FAKE_CLI_LONGEST_DELAY_MS || Infinity);

  for (const step of steps) {
    if (step.onStop) {
      process.removeAllListeners('SIGTERM');
      process.on('SIGTERM', () => {
        for (const line of step.onStop.stdout ?? []) process.stdout.write(line + '\n');
        process.exit(step.onStop.exit ?? 143);
      });
      if (process.env.FAKE_CLI_SAY_ON_STOP) process.stderr.write(JSON.stringify({ onStop: true }) + '\n');
    }
    if (step.delayMs) await sleep(Math.min(step.delayMs, longestDelay));
    if (step.stdout !== undefined) process.stdout.write(replayed(step.stdout) + '\n');
    if (step.stderr !== undefined) process.stderr.write(step.stderr + '\n');
    if (step.write) {
      if (viaServer) await onServer({ write: step.write });
      else write(step.write);
    }
    if (step.spawnChild) {
      const options = step.spawnChild === true ? {} : step.spawnChild;
      for (const line of viaServer ? await onServer({ spawnChild: options }) : spawnChild(options)) process.stdout.write(line + '\n');
    }
    if (step.mcpCall) {
      for (const line of viaServer ? await onServer({ mcpCall: step.mcpCall }) : await mcpCall(step.mcpCall)) process.stdout.write(line + '\n');
    }
    if (step.sleepMs) await sleep(step.sleepMs);
    if (step.exit !== undefined) process.exit(step.exit);
  }
  process.exit(0);
}

main().catch((error) => {
  process.stderr.write(String(error && error.stack ? error.stack : error) + '\n');
  process.exit(70);
});
