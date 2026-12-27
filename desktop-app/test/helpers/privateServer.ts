import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { IncomingMessage, ServerResponse } from 'http';
import type { RemoteOptions } from '../../src/connectors/mcpRemote';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { startFakeMcpHttp } = require('../fake-mcp/http-server.js') as {
  startFakeMcpHttp(options?: { token?: string; tls?: { key: string; cert: string }; intercept?: (req: IncomingMessage, res: ServerResponse) => boolean }): Promise<{ port: number; calls: { tool: string }[]; headers: Record<string, string>[]; close(): Promise<void> }>;
};

/** The name of the fake server on a private network, and the private address the tests' DNS gives it. No real DNS knows it. */
export const NAS = 'nas.home.arpa';
export const NAS_ADDRESS = '192.168.7.7';

export interface PrivateMcp {
  /** https://nas.home.arpa:<port>/mcp */
  url: string;
  origin: string;
  calls: { tool: string }[];
  headers: Record<string, string>[];
  /** How the code under test reaches it: the tests' DNS and certificate, and its private address dialled as this Mac's loopback. */
  remote: RemoteOptions & { lookup(host: string): Promise<string[]> };
  /** The addresses connections were opened to, in order. */
  dialed: string[];
  /** What the tests' DNS answers from now on. */
  resolvesTo(addresses: string[]): void;
  close(): Promise<void>;
}

/** A certificate of its own for a name. */
export function certificateFor(name: string): { key: string; cert: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'certificate-'));
  try {
    execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'),
      '-subj', `/CN=${name}`, '-days', '1', '-addext', `subjectAltName=DNS:${name}`], { stdio: 'ignore' });
    return { key: fs.readFileSync(path.join(dir, 'k.pem'), 'utf8'), cert: fs.readFileSync(path.join(dir, 'c.pem'), 'utf8') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** An MCP server over https on a private network, as far as the code under test can tell. */
export async function startPrivateMcp(options: { token?: string; intercept?: (req: IncomingMessage, res: ServerResponse) => boolean } = {}): Promise<PrivateMcp> {
  const { key, cert } = certificateFor(NAS);
  const server = await startFakeMcpHttp({ ...options, tls: { key, cert } });
  const dialed: string[] = [];
  let addresses = [NAS_ADDRESS];
  return {
    url: `https://${NAS}:${server.port}/mcp`,
    origin: `https://${NAS}:${server.port}`,
    calls: server.calls,
    headers: server.headers,
    dialed,
    remote: {
      ca: cert,
      timeoutMs: 5_000,
      lookup: async (host) => {
        if (host !== NAS) throw new Error('ENOTFOUND');
        return addresses;
      },
      dial: (address) => {
        dialed.push(address);
        return '127.0.0.1';
      },
    },
    resolvesTo: (next) => {
      addresses = next;
    },
    close: () => server.close(),
  };
}
