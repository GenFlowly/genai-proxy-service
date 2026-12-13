import { parsePreferencesAction, PREFERENCES_URL, preferencesPage } from './preferencesPage';

const html = (url: string) => decodeURIComponent(url.replace('data:text/html;charset=utf-8,', ''));
const prefs = [
  { scope: 'chat' as const, id: 'C1', level: 'edit' as const, setAt: '2026-12-12T10:00:00Z', name: 'Fix <the> build' },
  { scope: 'project' as const, id: 'P1', level: 'read' as const, setAt: '2026-12-11T10:00:00Z', name: 'Website' },
];

describe('the Preferences window', () => {
  it('lists the coding preferences by group, each with its level selected, when it was set, Save and Clear', () => {
    const page = html(preferencesPage({ kind: 'loaded', preferences: prefs }, []));
    expect(page.indexOf('<h3>Projects</h3>')).toBeLessThan(page.indexOf('<h3>Chats</h3>'));
    expect(page).toContain('<strong>Fix &lt;the&gt; build</strong>');
    expect(page).toContain('Set Dec 12, 2026');
    expect(page).toMatch(/data-id="C1"[\s\S]*?<option value="edit" selected>Edit files<\/option>/);
    expect(page).toMatch(/data-id="P1"[\s\S]*?<option value="read" selected>Read only<\/option>/);
    expect(page).toContain(`${PREFERENCES_URL}clear?scope=chat&amp;id=C1`);
    expect(page).toContain(`action="${PREFERENCES_URL}set"`);
  });

  it('says why there is no list when signed out, when loading failed, or when none are saved', () => {
    expect(html(preferencesPage({ kind: 'signed-out' }, []))).toContain('Sign in to Unbiase AI in the main window');
    expect(html(preferencesPage({ kind: 'failed' }, []))).toContain(`${PREFERENCES_URL}reload`);
    expect(html(preferencesPage({ kind: 'loaded', preferences: [] }, []))).toContain('None saved yet.');
  });

  it('lists the workspaces on this Mac with Change and Forget', () => {
    const page = html(preferencesPage({ kind: 'loaded', preferences: [] }, [{ name: 'web site', folder: '/Users/a/site' }]));
    expect(page).toContain('<strong>web site</strong>');
    expect(page).toContain(`${PREFERENCES_URL}change?name=web%20site`);
    expect(page).toContain(`${PREFERENCES_URL}forget?name=web%20site`);
    expect(html(preferencesPage({ kind: 'loaded', preferences: [] }, []))).toContain('No folders yet');
  });

  it('reads each action, and refuses anything else', () => {
    expect(parsePreferencesAction(`${PREFERENCES_URL}set?scope=chat&id=C1&level=edit_and_run`)).toEqual({ action: 'set', scope: 'chat', id: 'C1', level: 'edit_and_run' });
    expect(parsePreferencesAction(`${PREFERENCES_URL}clear?scope=project&id=P1`)).toEqual({ action: 'clear', scope: 'project', id: 'P1' });
    expect(parsePreferencesAction(`${PREFERENCES_URL}forget?name=web%20site`)).toEqual({ action: 'forget', name: 'web site' });
    expect(parsePreferencesAction(`${PREFERENCES_URL}change?name=site`)).toEqual({ action: 'change', name: 'site' });
    expect(parsePreferencesAction(`${PREFERENCES_URL}reload`)).toEqual({ action: 'reload' });
    expect(parsePreferencesAction(`${PREFERENCES_URL}set?scope=chat&id=C1&level=root`)).toBeNull();
    expect(parsePreferencesAction(`${PREFERENCES_URL}set?scope=folder&id=C1&level=edit`)).toBeNull();
    expect(parsePreferencesAction(`${PREFERENCES_URL}clear?scope=chat`)).toBeNull();
    expect(parsePreferencesAction('https://example.com/set?scope=chat&id=C1&level=edit')).toBeNull();
  });
});
