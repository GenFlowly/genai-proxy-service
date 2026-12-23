import fs from 'fs';
import os from 'os';
import path from 'path';
import { JsonFile } from '../runner/jsonFile';
import { APPEARANCES, AppearanceSetting, isAppearance } from './appearance';

describe('AppearanceSetting', () => {
  let dir: string;
  let theme: { themeSource: 'light' | 'dark' | 'system' };
  const setting = () => new AppearanceSetting(new JsonFile<{ appearance?: unknown }>(path.join(dir, 'appearance.json'), () => ({})), theme);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'appearance-'));
    theme = { themeSource: 'system' };
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('offers Light, Dark and System, in that order', () => {
    expect(APPEARANCES.map(({ id, label, value }) => [id, label, value])).toEqual([
      ['appearance-light', 'Light', 'light'],
      ['appearance-dark', 'Dark', 'dark'],
      ['appearance-system', 'System', 'system'],
    ]);
    expect(['light', 'dark', 'system'].every(isAppearance)).toBe(true);
    expect(isAppearance('auto')).toBe(false);
    expect(isAppearance(undefined)).toBe(false);
  });

  it('is System until a choice is kept, and applies it at launch', () => {
    theme.themeSource = 'dark';
    expect(setting().current).toBe('system');
    setting().apply();
    expect(theme.themeSource).toBe('system');
  });

  it('keeps a choice across launches and puts it into effect at once', () => {
    setting().set('dark');
    expect(theme.themeSource).toBe('dark');
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'appearance.json'), 'utf8'))).toEqual({ appearance: 'dark' });

    theme.themeSource = 'system';
    const next = setting();
    expect(next.current).toBe('dark');
    next.apply();
    expect(theme.themeSource).toBe('dark');
  });

  it('falls back to System when the file holds something else', () => {
    fs.writeFileSync(path.join(dir, 'appearance.json'), JSON.stringify({ appearance: 'sepia' }));
    expect(setting().current).toBe('system');
    fs.writeFileSync(path.join(dir, 'appearance.json'), 'not json');
    expect(setting().current).toBe('system');
  });
});
