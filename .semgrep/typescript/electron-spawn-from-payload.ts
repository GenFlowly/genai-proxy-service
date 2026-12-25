import { execFile, spawn } from 'child_process';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export async function connectLocal(server: LocalServer, env: Record<string, string>): Promise<Client> {
    const client = new Client({ name: 'unbiase-code', version: '0.1.0' });
    // ruleid: electron-spawn-from-payload
    await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env, stderr: 'ignore' }));
    return client;
}

export async function connectApproved(approved: ApprovedServer, env: Record<string, string>): Promise<Client> {
    const client = new Client({ name: 'unbiase-code', version: '0.1.0' });
    // ok: electron-spawn-from-payload
    await client.connect(new StdioClientTransport({ command: approved.command, args: approved.args, env }));
    return client;
}

export function runJob(job: Job) {
    // ruleid: electron-spawn-from-payload
    spawn(job.settings.cli, ['--print']);
    // ruleid: electron-spawn-from-payload
    execFile('/bin/sh', ['-c', job.preferences.hook]);
}

export function git(folder: string, args: string[]) {
    // ok: electron-spawn-from-payload
    execFile('git', args, { cwd: folder }, () => undefined);
    // ok: electron-spawn-from-payload
    spawn(resolvedCli, buildArgs(start), { detached: true });
}
