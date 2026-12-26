import fs from 'fs';
import os from 'os';
import path from 'path';
import { LOCAL_LEVELS_FILE, LocalLevels } from './localLevels';

describe('the levels chosen on this Mac (UA-689)', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'levels-'));
    file = path.join(dir, LOCAL_LEVELS_FILE);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('covers the level chosen and the ones below it, for that chat or its project, in that folder only', () => {
    const levels = new LocalLevels(file);
    expect(levels.allows('/code/site', { conversationId: 'C1', projectId: 'P1' }, 'edit')).toBe(false);
    levels.remember('/code/site', 'chat', 'C1', 'edit', ['connector:github']);
    expect(levels.allows('/code/site', { conversationId: 'C1' }, 'edit')).toBe(true);
    expect(levels.allows('/code/site', { conversationId: 'C1' }, 'read')).toBe(true);
    expect(levels.allows('/code/site', { conversationId: 'C1' }, 'edit_and_run')).toBe(false);
    expect(levels.allows('/code/site', { conversationId: 'C2' }, 'edit')).toBe(false);
    expect(levels.allows('/code/other', { conversationId: 'C1' }, 'edit')).toBe(false);
    levels.remember('/code/site', 'project', 'P1', 'edit_and_run', ['local:lms_1', 'local:lms_1']);
    expect(levels.allows('/code/site', { conversationId: 'C9', projectId: 'P1' }, 'edit_and_run')).toBe(true);
    expect(levels.allows('/code/site', { conversationId: 'C1', projectId: null }, 'edit_and_run')).toBe(false);
    expect(levels.allows('/code/site', null, 'read')).toBe(false);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ version: 1, folders: { '/code/site': {
      'chat:C1': { level: 'edit', servers: ['connector:github'] }, 'project:P1': { level: 'edit_and_run', servers: ['local:lms_1'] },
    } } });
    // The servers ticked here, for the chat and its project; none elsewhere.
    expect(levels.servers('/code/site', { conversationId: 'C1', projectId: 'P1' })).toEqual(['connector:github', 'local:lms_1']);
    expect(levels.servers('/code/site', { conversationId: 'C1' })).toEqual(['connector:github']);
    expect(levels.servers('/code/other', { conversationId: 'C1', projectId: 'P1' })).toBeNull();
  });

  it('reads a level kept on its own, without servers, as a choice that covers no servers: none was chosen (round 3)', () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, folders: { '/a': { 'chat:C1': 'edit', 'chat:C2': { level: 'edit', servers: [] } } } }));
    const levels = new LocalLevels(file);
    expect(levels.allows('/a', { conversationId: 'C1' }, 'edit')).toBe(true);
    expect(levels.servers('/a', { conversationId: 'C1' })).toBeNull();
    // Servers chosen as none is a choice.
    expect(levels.servers('/a', { conversationId: 'C2' })).toEqual([]);
  });

  it('reads a file it cannot make sense of, or a level it does not know, as nothing chosen', () => {
    const levels = new LocalLevels(file);
    for (const text of ['nope', '[]', JSON.stringify({ version: 2, folders: { '/a': { 'chat:C1': 'edit' } } }), JSON.stringify({ version: 1, folders: { '/a': { 'chat:C1': 'admin' } } })]) {
      fs.writeFileSync(file, text);
      expect(levels.allows('/a', { conversationId: 'C1' }, 'read')).toBe(false);
    }
  });
});
