import { ApprovalRequest } from '../runner/jobLoop';
import { APPROVE_URL, approvalPage, parseApproval } from './jobDialogs';

const REQUEST: ApprovalRequest = {
  agentName: 'Site <fixer>', stepName: 'Fix the build', cli: 'Claude Code', folder: '/Users/a/site',
  prompt: 'Fix "this" & that', levels: ['read', 'edit'], suggested: 'edit', remember: ['chat', 'run'],
};

const html = (url: string) => decodeURIComponent(url.replace('data:text/html;charset=utf-8,', ''));

describe('the run dialog', () => {
  it('names the agent, step, coding agent and folder, shows the Prompt, and suggests Edit files', () => {
    const page = html(approvalPage(REQUEST));
    expect(page).toContain('<title>Run Claude Code?</title>');
    expect(page).toContain('<dd>Site &lt;fixer&gt;</dd>');
    expect(page).toContain('<dd>Fix the build</dd>');
    expect(page).toContain('<dd>/Users/a/site</dd>');
    expect(page).toContain('Fix "this" &amp; that');
    expect(page).toMatch(/value="edit" checked/);
    expect(page).not.toContain('value="edit_and_run"');
    expect(page).toMatch(/value="chat" checked/);
    expect(page).not.toContain('value="project"');
    expect(page).toContain('content="default-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;; form-action https://approve.unbiase.invalid/"');
  });

  it('reads the answer, and refuses one the dialog did not offer', () => {
    expect(parseApproval(`${APPROVE_URL}run?level=edit&remember=chat`, REQUEST)).toEqual({ level: 'edit', remember: 'chat' });
    expect(parseApproval(`${APPROVE_URL}run?level=edit_and_run&remember=chat`, REQUEST)).toBeNull();
    expect(parseApproval(`${APPROVE_URL}run?level=edit&remember=project`, REQUEST)).toBeNull();
    expect(parseApproval(`${APPROVE_URL}cancel`, REQUEST)).toBeNull();
    expect(parseApproval('https://example.com/run?level=edit&remember=chat', REQUEST)).toBeNull();
  });
});
