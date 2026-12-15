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
 *                                             result as Claude Code's stream-json does
 *   {"mcpCall": {..., "format": "opencode"}}   the same from OpenCode's config (the mcp.servers
 *                                             of OPENCODE_CONFIG_CONTENT), printed as OpenCode's
 *                                             run --format json does
 *   {"shell": "git status"}                   run a command the way OpenCode does: with the shell
 *                                             its config names (OPENCODE_CONFIG_CONTENT's shell, the
 *                                             sandboxed one), as `<shell> +o nomatch -c <command>`
 *   {"onStop": {"stdout": ["<line>"], "exit": 143}}   from here on, SIGTERM prints these lines
 *                                             and exits with this code, as the real CLI does
 *   {"exit": 0}                               end with this code
 *
 * Lines starting with // are comments: where the recording came from.
 *
 * The fixture comes from FAKE_CLI_FIXTURE. FAKE_CLI_ANSWERS, a JSON object of argument prefixes to
 * fixtures (such as {"--version": "version.jsonl", "auth status": "auth-signed-in.jsonl"}), answers
 * those commands from their own fixtures, for an adapter's check. Every argument it was started
 * with is printed first, on stderr, as {"argv": [...]}, so tests can check the command line an
 * adapter built.
 */
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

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
async function mcpCall({ server, tool, arguments: input = {}, id, format }) {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
  const config = mcpServer(server, format);
  if (!config) throw new Error(`no MCP server ${server} in the setup`);
  const name = `mcp__${server}__${tool}`;
  if (format !== 'opencode') {
    process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } }) + '\n');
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
    process.stdout.write(JSON.stringify({ type: 'tool_use', timestamp: time.end, part: { type: 'tool', id, tool: `${server}_${tool}`, state } }) + '\n');
    return;
  }
  process.stdout.write(JSON.stringify({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: id, content: result.content, ...(result.isError && { is_error: true }) }] },
  }) + '\n');
}

async function main() {
  process.stderr.write(JSON.stringify({ argv: process.argv.slice(2) }) + '\n');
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

  for (const step of steps) {
    if (step.onStop) {
      process.removeAllListeners('SIGTERM');
      process.on('SIGTERM', () => {
        for (const line of step.onStop.stdout ?? []) process.stdout.write(line + '\n');
        process.exit(step.onStop.exit ?? 143);
      });
    }
    if (step.delayMs) await sleep(step.delayMs);
    if (step.stdout !== undefined) process.stdout.write(step.stdout + '\n');
    if (step.stderr !== undefined) process.stderr.write(step.stderr + '\n');
    if (step.write) {
      const target = path.resolve(process.cwd(), step.write.path);
      if (!target.startsWith(process.cwd() + path.sep)) throw new Error(`refusing to write outside the folder: ${target}`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.appendFileSync(target, step.write.append ?? '');
    }
    if (step.spawnChild) {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: step.spawnChild.detached === true });
      if (step.spawnChild.pidFile) fs.writeFileSync(path.resolve(process.cwd(), step.spawnChild.pidFile), String(child.pid));
      else process.stdout.write(JSON.stringify({ childPid: child.pid }) + '\n');
    }
    if (step.mcpCall) await mcpCall(step.mcpCall);
    if (step.shell !== undefined) {
      const shell = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}').shell;
      if (!shell) throw new Error('no shell in the OpenCode config');
      spawnSync(shell, ['+o', 'nomatch', '-c', step.shell], { stdio: 'ignore', timeout: 30000 });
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
