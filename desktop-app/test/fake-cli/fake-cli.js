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
 *   {"sleepMs": 60000}                        wait, for Stop and time-limit tests
 *   {"onStop": {"stdout": ["<line>"], "exit": 143}}   from here on, SIGTERM prints these lines
 *                                             and exits with this code, as the real CLI does
 *   {"exit": 0}                               end with this code
 *
 * Lines starting with // are comments: where the recording came from.
 *
 * The fixture comes from FAKE_CLI_FIXTURE. Every argument it was started with is printed first,
 * on stderr, as {"argv": [...]}, so tests can check the command line an adapter built.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  process.stderr.write(JSON.stringify({ argv: process.argv.slice(2) }) + '\n');
  const fixture = process.env.FAKE_CLI_FIXTURE;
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
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      process.stdout.write(JSON.stringify({ childPid: child.pid }) + '\n');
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
