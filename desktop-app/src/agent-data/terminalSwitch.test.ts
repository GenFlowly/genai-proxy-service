import fs from 'fs';
import os from 'os';
import path from 'path';
import { FakeHome, layClaudeCodeHome } from '../../test/agent-data/fakeHomes';
import { layCodexHome } from '../../test/agent-data/fakeCodexHome';
import { vendorHomes } from './paths';
import { AgentDataStore } from './store';
import { SHELL_BLOCK_END, SHELL_BLOCK_START, SwitchBusy, TerminalSwitch } from './terminalSwitch';

const NOW = new Date('2026-12-21T12:00:00.000Z');

describe('the Terminal switch', () => {
  let home: FakeHome;
  let root: string;
  let store: AgentDataStore;
  let shellFile: string;
  let log: jest.Mock;
  let importRunning: boolean;
  let toggle: TerminalSwitch;

  const make = () => new TerminalSwitch({ store, homes: () => vendorHomes({}, home.root, home.root), shellFile, importRunning: () => importRunning, log, now: () => NOW });

  beforeEach(() => {
    home = new FakeHome();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'switch-'));
    store = new AgentDataStore(path.join(root, 'agent-data'));
    shellFile = path.join(home.root, '.zshrc');
    log = jest.fn();
    importRunning = false;
    toggle = make();
  });
  afterEach(() => {
    store.close();
    home.remove();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('starts off, with the two export lines pointing at the copies by absolute path', () => {
    const state = toggle.state();
    expect(state).toMatchObject({ on: false, copiedAt: null, inShell: false, shellFile });
    expect(state.claudeCopy).toBe(path.join(root, 'agent-data', 'vendors', 'claude-code'));
    expect(state.codexCopy).toBe(path.join(root, 'agent-data', 'vendors', 'codex'));
    expect(state.lines).toEqual([`export CLAUDE_CONFIG_DIR="${state.claudeCopy}"`, `export CODEX_HOME="${state.codexCopy}"`]);
    expect(path.isAbsolute(state.claudeCopy) && path.isAbsolute(state.codexCopy)).toBe(true);
  });

  it('turning on copies both vendor folders whole: nested folders, never-read files and sign-ins included, links skipped', async () => {
    layClaudeCodeHome(home);
    layCodexHome(home);
    home.file('.claude/linked-target.txt', 'real');
    fs.symlinkSync(path.join(home.root, '.claude', 'linked-target.txt'), path.join(home.root, '.claude', 'link.txt'));
    fs.symlinkSync(path.join(home.root, 'code'), path.join(home.root, '.claude', 'code-link'));

    const state = await toggle.turnOn();

    expect(state).toMatchObject({ on: true, copiedAt: NOW.toISOString() });
    const claude = state.claudeCopy;
    expect(fs.readFileSync(path.join(claude, 'CLAUDE.md'), 'utf8')).toBe('# Global rules\n\nAlways run the tests.\n');
    expect(fs.existsSync(path.join(claude, 'skills', 'probe', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(claude, '.credentials.json'))).toBe(true);
    expect(fs.existsSync(path.join(claude, 'paste-cache', 'abc.txt'))).toBe(true);
    expect(fs.existsSync(path.join(claude, 'shell-snapshots', 'snap.sh'))).toBe(true);
    expect(fs.readdirSync(path.join(claude, 'projects')).length).toBe(2);
    expect(fs.existsSync(path.join(claude, 'link.txt'))).toBe(false);
    expect(fs.existsSync(path.join(claude, 'code-link'))).toBe(false);
    expect(fs.existsSync(path.join(claude, 'linked-target.txt'))).toBe(true);
    const codex = state.codexCopy;
    expect(fs.existsSync(path.join(codex, 'auth.json'))).toBe(true);
    expect(fs.existsSync(path.join(codex, 'state_5.sqlite'))).toBe(true);
    expect(fs.existsSync(path.join(codex, 'sessions', '2026', '12', '20'))).toBe(true);
    expect(fs.existsSync(path.join(codex, 'skills', 'deploy', 'scripts', 'deploy.sh'))).toBe(true);
    expect(fs.statSync(claude).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(claude, 'skills')).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(claude, 'CLAUDE.md')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(codex, 'auth.json')).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(path.join(home.root, '.claude', 'CLAUDE.md'))).toBe(true);
    expect(log).toHaveBeenCalledWith('vendor folder copied', expect.objectContaining({ vendor: 'claude-code', to: claude }));
    expect(log).toHaveBeenCalledWith('vendor folder copied', expect.objectContaining({ vendor: 'codex', to: codex }));
  });

  it('a copy that already exists is kept, not overwritten, and a vendor folder that is not there is skipped', async () => {
    layClaudeCodeHome(home);
    const existing = store.paths.vendorCopy('claude-code');
    fs.mkdirSync(existing, { recursive: true });
    fs.writeFileSync(path.join(existing, 'CLAUDE.md'), 'the copy, edited in Terminal');

    const state = await toggle.turnOn();

    expect(fs.readFileSync(path.join(existing, 'CLAUDE.md'), 'utf8')).toBe('the copy, edited in Terminal');
    expect(fs.existsSync(path.join(existing, 'skills'))).toBe(false);
    expect(fs.existsSync(state.codexCopy)).toBe(false);
    expect(log).toHaveBeenCalledWith('vendor copy kept', { vendor: 'claude-code', path: existing });
    expect(log).toHaveBeenCalledWith('vendor folder missing, not copied', { vendor: 'codex', path: path.join(home.root, '.codex') });
    expect(state.on).toBe(true);
  });

  it("gives the copy Claude Code's .claude.json, which it reads inside CLAUDE_CONFIG_DIR, and keeps the copy's own (UA-991)", async () => {
    layClaudeCodeHome(home);
    home.file('.claude.json', JSON.stringify({ mcpServers: { grafana: { command: 'docker' } }, projects: {} }));
    const first = await toggle.turnOn();
    const copied = path.join(first.claudeCopy, '.claude.json');
    expect(JSON.parse(fs.readFileSync(copied, 'utf8'))).toEqual({ mcpServers: { grafana: { command: 'docker' } }, projects: {} });
    expect(fs.statSync(copied).mode & 0o777).toBe(0o600);
    expect(log).toHaveBeenCalledWith('vendor config copied', { vendor: 'claude-code', from: path.join(home.root, '.claude.json'), to: first.claudeCopy });

    fs.writeFileSync(copied, '{"edited": "in Terminal"}');
    await toggle.turnOff();
    await toggle.turnOn();
    expect(fs.readFileSync(copied, 'utf8')).toBe('{"edited": "in Terminal"}');

    fs.rmSync(copied);
    await toggle.turnOff();
    await toggle.turnOn();
    expect(fs.existsSync(copied)).toBe(true);
  });

  it('turning off keeps the copies and the date they were made; turning on again copies nothing', async () => {
    layClaudeCodeHome(home);
    layCodexHome(home);
    await toggle.turnOn();
    const off = await toggle.turnOff();
    expect(off).toMatchObject({ on: false, copiedAt: NOW.toISOString() });
    expect(fs.existsSync(path.join(off.claudeCopy, 'CLAUDE.md'))).toBe(true);
    fs.writeFileSync(path.join(home.root, '.claude', 'CLAUDE.md'), 'changed after the copy');
    const later = new TerminalSwitch({ store, homes: () => vendorHomes({}, home.root, home.root), shellFile, log, now: () => new Date('2027-01-01T00:00:00.000Z') });
    const on = await later.turnOn();
    expect(on.copiedAt).toBe(NOW.toISOString());
    expect(fs.readFileSync(path.join(on.claudeCopy, 'CLAUDE.md'), 'utf8')).toBe('# Global rules\n\nAlways run the tests.\n');
  });

  it('the state round-trips through store.json', async () => {
    layClaudeCodeHome(home);
    await toggle.turnOn();
    expect(JSON.parse(fs.readFileSync(store.paths.storeFile, 'utf8')).terminalSwitch).toEqual({ on: true, copiedAt: NOW.toISOString() });
    const reopened = new TerminalSwitch({ store: new AgentDataStore(path.join(root, 'agent-data')), homes: () => vendorHomes({}, home.root, home.root), shellFile, log });
    expect(reopened.state()).toMatchObject({ on: true, copiedAt: NOW.toISOString() });
  });

  it('refuses to turn on while an import runs', async () => {
    importRunning = true;
    await expect(toggle.turnOn()).rejects.toBeInstanceOf(SwitchBusy);
    expect(toggle.state().on).toBe(false);
    expect(fs.existsSync(store.paths.vendorCopy('claude-code'))).toBe(false);
  });

  it('adds the marked block to the shell file once, and removes exactly it', () => {
    const before = '# my zshrc\nexport PATH="$HOME/bin:$PATH"\nalias ll="ls -l"\n';
    fs.writeFileSync(shellFile, before);
    const { lines } = toggle.state();

    const added = toggle.addToShell();
    const expected = `${before}${SHELL_BLOCK_START}\n${lines[0]}\n${lines[1]}\n${SHELL_BLOCK_END}\n`;
    expect(fs.readFileSync(shellFile, 'utf8')).toBe(expected);
    expect(added.inShell).toBe(true);

    toggle.addToShell();
    expect(fs.readFileSync(shellFile, 'utf8')).toBe(expected);

    fs.appendFileSync(shellFile, 'eval "$(starship init zsh)"\n');
    const removed = toggle.removeFromShell();
    expect(fs.readFileSync(shellFile, 'utf8')).toBe(`${before}eval "$(starship init zsh)"\n`);
    expect(removed.inShell).toBe(false);

    toggle.removeFromShell();
    expect(fs.readFileSync(shellFile, 'utf8')).toBe(`${before}eval "$(starship init zsh)"\n`);
  });

  it('creates a missing shell file, ends an unterminated last line first, and replaces a block whose paths changed', () => {
    expect(fs.existsSync(shellFile)).toBe(false);
    toggle.addToShell();
    expect(fs.readFileSync(shellFile, 'utf8')).toBe(`${SHELL_BLOCK_START}\n${toggle.state().lines.join('\n')}\n${SHELL_BLOCK_END}\n`);
    toggle.removeFromShell();
    expect(fs.readFileSync(shellFile, 'utf8')).toBe('');

    fs.writeFileSync(shellFile, 'export A=1');
    toggle.addToShell();
    expect(fs.readFileSync(shellFile, 'utf8')).toBe(`export A=1\n${SHELL_BLOCK_START}\n${toggle.state().lines.join('\n')}\n${SHELL_BLOCK_END}\n`);

    const elsewhere = new TerminalSwitch({ store: new AgentDataStore(path.join(root, 'moved')), homes: () => vendorHomes({}, home.root, home.root), shellFile, log });
    fs.appendFileSync(shellFile, 'export B=2\n');
    elsewhere.addToShell();
    expect(fs.readFileSync(shellFile, 'utf8')).toBe(`export A=1\n${SHELL_BLOCK_START}\n${elsewhere.state().lines.join('\n')}\n${SHELL_BLOCK_END}\nexport B=2\n`);
    expect(toggle.state().inShell).toBe(true);
  });

  it('homes() swaps the two folders for the copies only while the switch is on', async () => {
    layClaudeCodeHome(home);
    const real = vendorHomes({}, home.root, home.root);
    expect(toggle.homes()).toEqual(real);
    await toggle.turnOn();
    expect(toggle.homes()).toEqual({ ...real, claudeCode: store.paths.vendorCopy('claude-code'), claudeJson: path.join(store.paths.vendorCopy('claude-code'), '.claude.json'), codex: store.paths.vendorCopy('codex') });
    await toggle.turnOff();
    expect(toggle.homes()).toEqual(real);
  });
});
