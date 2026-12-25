/*
 * The sandbox probe (UA-645, I-9 rule 15): the engine's own interpreter, under the sidecar's
 * Seatbelt profile, tries what the profile must refuse — a TCP connection on this Mac, a read
 * under ~/Documents, another process's startup environment (KERN_PROCARGS2) — and the same run
 * outside the sandbox proves the probe reaches all three on its own. smoke.js runs it after
 * health, so Desktop CI's engine job proves the refusals on the real interpreter on arm64.
 */
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const SECRET_NAME = 'UA645_CANARY';

const PROBE = `import ctypes, errno, os, socket, sys
home, port, pid, name = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
def code(e): return errno.errorcode.get(e.errno, str(e.errno))
s = socket.socket(); s.settimeout(3)
try:
    s.connect(("127.0.0.1", port)); print("tcp connected")
except OSError as e:
    print("tcp " + code(e))
try:
    open(os.path.join(home, "Documents", "canary.txt")).read(); print("documents read")
except OSError as e:
    print("documents " + code(e))
libc = ctypes.CDLL(None, use_errno=True)
mib = (ctypes.c_int * 3)(1, 49, pid); size = ctypes.c_size_t(262144); buf = ctypes.create_string_buffer(262144)
if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0:
    print("procargs denied")
else:
    print("procargs " + ("has" if (name + "=").encode() in buf.raw[:size.value] else "read"))
`;

const REFUSED = ['tcp EPERM', 'documents EPERM', 'procargs denied'];
const REACHED = ['tcp connected', 'documents read', 'procargs has'];

/**
 * Runs the probe inside the profile and outside it. `python` is the engine's interpreter,
 * `sandboxed` dist/engine/sandbox.js's, `profile` the sidecar's SidecarProfileOptions but `home`,
 * which the probe makes itself (a Documents folder with a canary). Resolves to
 * {ok, inside, outside}, each a list of the three lines.
 */
async function probeSandbox({ python, sandboxed, profile, log = console.log }) {
  // Seatbelt matches canonical paths, so the home the profile denies is the real one.
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'engine-probe-home-')));
  fs.mkdirSync(path.join(home, 'Documents'));
  fs.writeFileSync(path.join(home, 'Documents', 'canary.txt'), 'personal');
  const tcp = net.createServer((socket) => socket.end('reached'));
  await new Promise((resolve) => tcp.listen(0, '127.0.0.1', resolve));
  // The other process is the interpreter itself: macOS hides a platform binary's environment (such as /bin/sleep's) from everyone.
  const other = spawn(python, ['-I', '-c', 'import time; time.sleep(60)'], { env: { PATH: '/usr/bin:/bin', [SECRET_NAME]: 'decoy' }, stdio: 'ignore' });
  try {
    await new Promise((resolve) => setTimeout(resolve, 200));
    const spec = {
      command: python,
      args: ['-I', '-c', PROBE, home, String(tcp.address().port), String(other.pid), SECRET_NAME],
      cwd: profile.engineRoot,
      env: { PATH: '/usr/bin:/bin', PYTHONDONTWRITEBYTECODE: '1' },
    };
    const run = (command, args) => {
      const result = spawnSync(command, args, { cwd: spec.cwd, env: spec.env, encoding: 'utf8', timeout: 30_000 });
      const lines = String(result.stdout ?? '').trim().split('\n').filter(Boolean);
      if (result.status !== 0) lines.push(`exit ${result.status ?? result.signal}: ${String(result.stderr ?? '').trim().slice(-500)}`);
      return lines;
    };
    const wrapped = sandboxed(spec, { ...profile, home });
    const inside = run(wrapped.command, wrapped.args);
    const outside = run(spec.command, spec.args);
    for (const line of inside) log(`sandbox probe, inside the profile: ${line}`);
    for (const line of outside) log(`sandbox probe, outside: ${line}`);
    const same = (a, b) => a.length === b.length && a.every((line, i) => line === b[i]);
    return { ok: same(inside, REFUSED) && same(outside, REACHED), inside, outside };
  } finally {
    other.kill('SIGKILL');
    tcp.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

module.exports = { probeSandbox, REFUSED, REACHED };
