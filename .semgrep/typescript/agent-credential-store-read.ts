import { execFile, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

export function claudeSignIn(home: string) {
    // ruleid: agent-credential-store-read
    fs.readFileSync(path.join(home, '.claude', '.credentials.json'), 'utf8');
    // ruleid: agent-credential-store-read
    execFile('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w']);
    // ruleid: agent-credential-store-read
    spawn('/usr/bin/security', ['find-generic-password', '-s', 'Claude Code-credentials']);
}

export function codexSignIn() {
    // ruleid: agent-credential-store-read
    fs.createReadStream(`${os.homedir()}/.codex/auth.json`);
    // ruleid: agent-credential-store-read
    fs.promises.readFile(path.join(os.homedir(), '.local', 'share', 'opencode', 'mcp-auth.json'));
    // ruleid: agent-credential-store-read
    readConfig(path.join(os.homedir(), '.config', 'opencode', 'service.json'));
}

export function connectionLists(home: string) {
    // ok: agent-credential-store-read
    fs.readFileSync(path.join(home, '.claude.json'), 'utf8');
    // ok: agent-credential-store-read
    readConfig(path.join(home, '.codex', 'config.toml'));
    // ok: agent-credential-store-read
    execFile('claude', ['mcp', 'list']);
    // ok: agent-credential-store-read
    const neverOpened = new Set(['.credentials.json', 'auth.json', 'mcp-auth.json']);
    return neverOpened;
}
