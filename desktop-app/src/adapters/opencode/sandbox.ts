import fs from 'fs';
import http from 'http';
import net from 'net';
import path from 'path';
import { COMMAND_DOMAINS, commandCacheEnv, commandCacheFolder, commandSandbox } from '../claude-code';

/** macOS's sandbox tool, which Claude Code's own sandbox is built on too. */
export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

/** The shell a sandboxed command finally runs in. */
const REAL_SHELL = '/bin/zsh';

/**
 * Saved credentials a command may not read: Claude Code's list (UA-163), plus OpenCode's own data
 * folder, where it keeps the person's provider sign-ins.
 */
export function credentialPaths(home: string): string[] {
  const claudeCode = commandSandbox(home).sandbox as { filesystem: { denyRead: string[] } };
  return [...claudeCode.filesystem.denyRead, path.join(home, '.local', 'share', 'opencode')];
}

function realPath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return target;
  }
}

const quote = (value: string) => JSON.stringify(value);

/**
 * The macOS sandbox profile every OpenCode command runs in at "Edit files and run commands": the
 * same rules as Claude Code's sandbox there (UA-163). A command writes only in the folder, its own
 * temporary folder and commandCacheFolder; reads no saved credentials; connects only to the run's
 * proxy on this Mac, which lets through package registries and GitHub; and can't ask another app
 * (Terminal, Finder, launchd) to run something outside the sandbox.
 */
export function commandProfile(options: { folder: string; tmp: string; home: string; proxyPort: number }): string {
  const writable = [...new Set([options.folder, realPath(options.folder), options.tmp, realPath(options.tmp), commandCacheFolder(options.home)])];
  return `(version 1)
(allow default)
(deny file-write*
  (require-not (require-any
    ${writable.map((root) => `(subpath ${quote(root)})`).join('\n    ')}
    (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper")
    (literal "/dev/ptmx") (regex #"^/dev/ttys[0-9]+$") (regex #"^/dev/fd/"))))
(deny file-read*
  ${credentialPaths(options.home).map((target) => `(subpath ${quote(target)})`).join('\n  ')})
(deny network-outbound)
(deny network-bind)
(allow network-outbound (remote ip ${quote(`localhost:${options.proxyPort}`)}))
(deny appleevent-send)
(deny lsopen)
(deny mach-lookup
  (global-name "com.apple.coreservices.appleevents")
  (global-name "com.apple.coreservices.launchservicesd")
  (global-name "com.apple.CoreServices.coreservicesd"))
`;
}

/**
 * The shell OpenCode is given (its `shell` setting) at "Edit files and run commands". OpenCode runs
 * each command as `<shell> +o nomatch -c <command>`, so the file is named zsh; it notes the command
 * in `log` (outside the sandbox's reach), points the command's temporary folder, package caches and
 * proxy at the run's own, then runs it in the sandbox. Without the sandbox tool the command fails:
 * it never runs unsandboxed.
 */
export function shellWrapper(options: { tmp: string; home: string; proxyPort: number; profile: string; log: string }): string {
  const proxy = `http://127.0.0.1:${options.proxyPort}`;
  const env: Record<string, string> = {
    TMPDIR: options.tmp,
    ...commandCacheEnv(options.home),
    HTTPS_PROXY: proxy, https_proxy: proxy, HTTP_PROXY: proxy, http_proxy: proxy, ALL_PROXY: proxy, all_proxy: proxy,
  };
  const settings = Object.entries(env).map(([name, value]) => `export ${name}=${shellQuote(value)}`).join('\n');
  return `#!/bin/sh
echo "$$" >> ${shellQuote(options.log)}
${settings}
unset NO_PROXY no_proxy
exec ${SANDBOX_EXEC} -f ${shellQuote(options.profile)} ${REAL_SHELL} "$@"
`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Whether a host is on the list: exact names, or `*.example.com` for any name under it. */
export function hostAllowed(host: string, allowed: readonly string[] = COMMAND_DOMAINS): boolean {
  const name = host.toLowerCase().replace(/\.$/, '');
  return allowed.some((entry) => (entry.startsWith('*.') ? name.endsWith(entry.slice(1)) : name === entry));
}

export interface CommandProxy {
  port: number;
  /** Hosts it turned away, for the run's log. */
  refused: string[];
  close(): Promise<void>;
}

/**
 * The only way out for a sandboxed command: an HTTP proxy on 127.0.0.1 that lets through HTTPS
 * (CONNECT, port 443) and plain HTTP to the allowed hosts, and nothing else. It lives as long as
 * the run.
 */
export function startCommandProxy(allowed: readonly string[] = COMMAND_DOMAINS): Promise<CommandProxy> {
  const refused: string[] = [];
  const sockets = new Set<net.Socket>();
  const track = (socket: net.Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  };
  const server = http.createServer((request, response) => {
    let url: URL;
    try {
      url = new URL(request.url ?? '');
    } catch {
      response.writeHead(400).end();
      return;
    }
    if (url.protocol !== 'http:' || !hostAllowed(url.hostname, allowed)) {
      refused.push(url.hostname);
      response.writeHead(403, { 'content-type': 'text/plain' }).end('Blocked by the Unbiase Code sandbox.\n');
      return;
    }
    const upstream = http.request({ host: url.hostname, port: url.port || 80, path: `${url.pathname}${url.search}`, method: request.method, headers: request.headers }, (reply) => {
      response.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(response);
    });
    upstream.on('error', () => response.headersSent ? response.destroy() : response.writeHead(502).end());
    request.pipe(upstream);
  });
  server.on('connection', track);
  server.on('connect', (request: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    const match = /^\[?([^\]]+?)\]?:(\d+)$/.exec(request.url ?? '');
    const host = match?.[1] ?? '';
    if (!match || match[2] !== '443' || !hostAllowed(host, allowed)) {
      refused.push(host || String(request.url));
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const upstream = net.connect(443, host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    track(upstream);
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      resolve({
        port,
        refused,
        close: () => new Promise((done) => {
          for (const socket of sockets) socket.destroy();
          server.close(() => done());
        }),
      });
    });
  });
}
