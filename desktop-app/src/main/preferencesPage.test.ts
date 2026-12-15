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

  describe('MCP servers', () => {
    const servers = [{ kind: 'connector' as const, id: 'deepwiki', name: 'DeepWiki' }, { kind: 'local' as const, id: 'lms_1', name: 'Browser' }];
    const withServers = [{ ...prefs[0], mcpServers: [{ kind: 'connector' as const, id: 'deepwiki' }] }, prefs[1]];
    const local = { kind: 'local' as const, id: 'lms_1', name: 'Browser', command: 'npx', args: ['@playwright/mcp'], secretNames: ['TOKEN', 'PROFILE'] };

    it("shows each preference's servers by name, with a link to change them", () => {
      const page = html(preferencesPage({ kind: 'loaded', preferences: withServers, servers }, []));
      expect(page).toMatch(/data-id="C1"[\s\S]*?MCP servers: DeepWiki/);
      expect(page).toMatch(/data-id="P1"[\s\S]*?No MCP servers/);
      expect(page).toContain(`${PREFERENCES_URL}servers?scope=chat&amp;id=C1`);
    });

    it("chooses a preference's servers: every server, the allowed ones ticked, saved with its level", () => {
      const page = html(preferencesPage({ kind: 'loaded', preferences: withServers, servers, choosing: { scope: 'chat', id: 'C1' } }, []));
      expect(page).toContain('MCP servers for Fix &lt;the&gt; build');
      expect(page).toContain('value="connector:deepwiki" checked');
      expect(page).toMatch(/value="local:lms_1">/);
      expect(page).toContain('<input type="hidden" name="level" value="edit">');
      expect(page).not.toContain('data-testid="workspaces"');
    });

    it('lists the local servers, whether each secret is in the Keychain, and the last Test', () => {
      const page = html(preferencesPage({ kind: 'loaded', preferences: [], locals: [
        { server: local, secrets: [{ name: 'TOKEN', set: true }, { name: 'PROFILE', set: false }], test: { tools: ['navigate', 'click'], reported: true } },
      ] }, []));
      expect(page).toContain('<strong>Browser</strong><br><small>npx @playwright/mcp</small>');
      expect(page).toMatch(/data-secret="TOKEN">TOKEN: in the Keychain[\s\S]*?Change…[\s\S]*?Remove/);
      expect(page).toMatch(/data-secret="PROFILE">PROFILE: <strong>not set<\/strong>[\s\S]*?Set…/);
      expect(page).toContain('Test passed: 2 tools (navigate, click), shown in Settings → Connectors.');
      expect(page).toContain(`${PREFERENCES_URL}test?server=lms_1`);
      const failed = html(preferencesPage({ kind: 'loaded', preferences: [], locals: [{ server: local, secrets: [], test: { error: "It didn't start: ENOENT" } }] }, []));
      expect(failed).toContain("Test failed. It didn't start: ENOENT");
    });

    it('reads the server actions, and refuses unknown servers', () => {
      expect(parsePreferencesAction(`${PREFERENCES_URL}servers?scope=chat&id=C1`)).toEqual({ action: 'servers', scope: 'chat', id: 'C1' });
      expect(parsePreferencesAction(`${PREFERENCES_URL}save-servers?scope=chat&id=C1&level=edit&server=connector%3Adeepwiki&server=remote%3Ax`))
        .toEqual({ action: 'save-servers', scope: 'chat', id: 'C1', level: 'edit', servers: [{ kind: 'connector', id: 'deepwiki' }] });
      expect(parsePreferencesAction(`${PREFERENCES_URL}save-servers?scope=chat&id=C1&level=edit`))
        .toEqual({ action: 'save-servers', scope: 'chat', id: 'C1', level: 'edit', servers: [] });
      expect(parsePreferencesAction(`${PREFERENCES_URL}secret?server=lms_1&name=TOKEN`)).toEqual({ action: 'secret', server: 'lms_1', name: 'TOKEN' });
      expect(parsePreferencesAction(`${PREFERENCES_URL}forget-secret?server=lms_1&name=TOKEN`)).toEqual({ action: 'forget-secret', server: 'lms_1', name: 'TOKEN' });
      expect(parsePreferencesAction(`${PREFERENCES_URL}test?server=lms_1`)).toEqual({ action: 'test', server: 'lms_1' });
      expect(parsePreferencesAction(`${PREFERENCES_URL}secret?server=lms_1`)).toBeNull();
    });
  });
});

