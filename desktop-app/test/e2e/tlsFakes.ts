import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { startFakeMcpHttp } = require('../fake-mcp/http-server.js') as {
  startFakeMcpHttp(options?: { token?: string; tls?: { key: string; cert: string } }): Promise<{ url: string; port: number; calls: { tool: string; arguments: unknown }[]; headers: Record<string, string>[]; close(): Promise<void> }>;
};

/**
 * Fake servers over https on this Mac's loopback for the specs that run the real engine, which takes
 * only an https address for a connector (mcp_tool.py): one certificate for 127.0.0.1, its file for
 * the app to trust (GENFLOWLY_TEST_CONNECTOR_CA), the loopback let through by GENFLOWLY_TEST_MCP_HTTP.
 */
export function loopbackCertificate(): { key: string; cert: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loopback-tls-'));
  execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'),
    '-subj', '/CN=127.0.0.1', '-days', '1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  return { key: fs.readFileSync(path.join(dir, 'k.pem'), 'utf8'), cert: fs.readFileSync(path.join(dir, 'c.pem'), 'utf8'), file: path.join(dir, 'c.pem') };
}

/** An MCP server that wants `token`, over https at https://127.0.0.1:<port>/mcp. */
export function startTlsFakeMcp(tls: { key: string; cert: string }, token?: string) {
  return startFakeMcpHttp({ ...(token && { token }), tls: { key: tls.key, cert: tls.cert } });
}
