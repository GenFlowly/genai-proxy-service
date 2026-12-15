#!/usr/bin/env node
/*
 * Records a real coding CLI run for the fake CLI's fixtures: every stdout and stderr line with
 * its time, and how the run ended. With a stop time it sends SIGTERM then, as the Stop button does.
 *
 *   node test/fake-cli/record.js <out.json> <cwd> <stopAfterMs|0> <limitMs> -- <command> [args...]
 *
 * Then turn the recording into a fixture with toFixture.js. Keep real runs small: one-line tasks
 * on the cheapest model.
 */
const { spawn } = require('child_process');
const fs = require('fs');

const [out, cwd, stopAfter, limit, , command, ...args] = process.argv.slice(2);
const started = Date.now();
const lines = [];
const at = () => Date.now() - started;
const child = spawn(command, args, { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
for (const stream of ['stdout', 'stderr']) {
  let buffer = '';
  child[stream].on('data', (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      lines.push({ t: at(), stream, line: buffer.slice(0, end) });
      buffer = buffer.slice(end + 1);
    }
  });
  child[stream].on('end', () => buffer && lines.push({ t: at(), stream, line: buffer }));
}
const timers = [setTimeout(() => child.kill('SIGKILL'), Number(limit))];
if (Number(stopAfter) > 0) {
  timers.push(setTimeout(() => {
    lines.push({ t: at(), stream: 'note', line: 'SIGTERM sent' });
    child.kill('SIGTERM');
  }, Number(stopAfter)));
}
child.on('error', (error) => lines.push({ t: at(), stream: 'note', line: `spawn error ${error.code}` }));
child.on('close', (code, signal) => {
  timers.forEach(clearTimeout);
  fs.writeFileSync(out, JSON.stringify({ command: [command, ...args], ms: at(), code, signal, lines }, null, 1));
  console.log(`exit ${code} signal ${signal} in ${at()} ms, ${lines.length} lines -> ${out}`);
});
