import { CodexRollout, patchPaths } from './codexRollout';

const line = (type: string, payload: unknown, timestamp = '2026-12-20T10:00:00.000Z') => ({ timestamp, type, payload });

describe('Codex rollouts', () => {
  it('reads the person and the agent from response items, skipping Codex’s own framing', () => {
    const rollout = new CodexRollout();
    rollout.record(line('session_meta', { id: 't-1', cwd: '/p', cli_version: '0.177.4' }, '2026-12-20T09:59:00.000Z'));
    rollout.record(line('response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are Codex.' }] }));
    rollout.record(line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n<cwd>/p</cwd>\n</environment_context>' }] }));
    rollout.record(line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Say <b>hi</b> please' }] }));
    rollout.record(line('turn_context', { cwd: '/p', model: 'gpt-6.3-astra' }));
    rollout.record(line('response_item', { type: 'reasoning', summary: [{ type: 'summary_text', text: 'thinking' }] }));
    rollout.record(line('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hi' }], phase: 'final_answer' }, '2026-12-20T10:00:05.000Z'));
    rollout.record(line('event_msg', { type: 'task_complete', last_agent_message: 'hi' }, '2026-12-20T10:00:06.000Z'));
    const record = rollout.toRecord('codex:t-1', 't-1', 'f', null);
    expect(rollout.folder).toBe('/p');
    expect(rollout.id).toBe('t-1');
    expect(record.turns).toEqual([
      { role: 'user', text: 'Say <b>hi</b> please', at: '2026-12-20T10:00:00.000Z' },
      { role: 'assistant', text: 'hi', at: '2026-12-20T10:00:05.000Z' },
    ]);
    expect(record.conversation).toMatchObject({ title: 'Say <b>hi</b> please', model: 'gpt-6.3-astra', startedAt: '2026-12-20T09:59:00.000Z', endedAt: '2026-12-20T10:00:06.000Z' });
  });

  it('takes commands, patches and MCP calls from the items newer Codex records, and ignores the exec wrapper', () => {
    const rollout = new CodexRollout();
    rollout.record(line('event_msg', { type: 'item_completed', item: { type: 'UserMessage', id: 'u', content: [{ type: 'text', text: 'go' }] } }));
    rollout.record(line('response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'c1', input: 'text(await tools.exec_command({cmd:"ls"}))' }));
    rollout.record(line('event_msg', { type: 'item_started', item: { type: 'CommandExecution', id: 'e1', command: ['/bin/zsh', '-lc', 'ls'], status: 'inProgress' } }));
    rollout.record(line('event_msg', { type: 'item_completed', item: { type: 'CommandExecution', id: 'e1', command: ['/bin/zsh', '-lc', 'ls'], status: 'completed', exit_code: 0, aggregated_output: 'a\nb\n' } }));
    rollout.record(line('event_msg', { type: 'item_completed', item: { type: 'CommandExecution', id: 'e2', command: ['/bin/zsh', '-lc', 'rm -rf /'], status: 'declined', aggregated_output: '' } }));
    rollout.record(line('event_msg', { type: 'item_completed', item: { type: 'CommandExecution', id: 'e3', command: ['/bin/zsh', '-lc', 'false'], status: 'failed' } }));
    rollout.record(line('event_msg', { type: 'item_completed', item: { type: 'FileChange', id: 'f1', changes: { '/p/a.txt': { type: 'add' }, '/p/b.txt': { type: 'update' } }, status: 'completed' } }));
    rollout.record(line('event_msg', { type: 'item_completed', item: { type: 'FileChange', id: 'f2', changes: { '/p/c.txt': { type: 'add' } }, status: 'declined' } }));
    rollout.record(line('event_msg', { type: 'item_completed', item: { type: 'McpToolCall', id: 'm1', server: 'grafana', tool: 'query', arguments: { q: 'up' }, status: 'completed', result: { content: [{ type: 'text', text: '1' }] } } }));
    rollout.record(line('event_msg', { type: 'item_completed', item: { type: 'McpToolCall', id: 'm2', server: 'grafana', tool: 'query', arguments: {}, status: 'failed', error: { message: 'down' } } }));
    rollout.record(line('event_msg', { type: 'item_completed', item: { type: 'WebSearch', id: 'w1', query: 'codex rollout format' } }));
    rollout.record(line('event_msg', { type: 'item_completed', item: { type: 'Reasoning', id: 'r1', text: 'hmm' } }));
    rollout.record(line('response_item', { type: 'custom_tool_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'a\nb\n' }] }));
    rollout.record(line('response_item', { type: 'function_call', name: 'shell', call_id: 'late', arguments: '{"command":["ls"]}' }));
    expect(rollout.toRecord('codex:x', 'x', 'f', null).events.map((e) => e.event)).toEqual([
      { type: 'command', status: 'started', id: 'e1', command: 'ls' },
      { type: 'command', status: 'finished', id: 'e1', command: 'ls', exitCode: 0, output: 'a\nb\n' },
      { type: 'command', status: 'started', id: 'e2', command: 'rm -rf /' },
      { type: 'command', status: 'refused', id: 'e2', command: 'rm -rf /', text: 'Codex declined to run it.' },
      { type: 'command', status: 'started', id: 'e3', command: 'false' },
      { type: 'command', status: 'finished', id: 'e3', command: 'false', exitCode: 1, output: '' },
      { type: 'file_edit', path: '/p/a.txt' },
      { type: 'file_edit', path: '/p/b.txt' },
      { type: 'tool', status: 'refused', tool: 'apply_patch', text: '/p/c.txt' },
      { type: 'mcp_call', status: 'used', server: 'grafana', tool: 'mcp__grafana__query', arguments: '{"q":"up"}', text: '1' },
      { type: 'mcp_call', status: 'failed', server: 'grafana', tool: 'mcp__grafana__query', arguments: '{}', text: 'down' },
      { type: 'tool', status: 'used', tool: 'web_search', text: 'codex rollout format' },
    ]);
  });

  it('reads the function calls of an older rollout, with their outputs in either shape', () => {
    const rollout = new CodexRollout();
    rollout.record(line('response_item', { type: 'function_call', name: 'shell', call_id: 's1', arguments: JSON.stringify({ command: ['bash', '-lc', "echo 'x'"] }) }));
    rollout.record(line('response_item', { type: 'function_call_output', call_id: 's1', output: JSON.stringify({ output: 'x\n', metadata: { exit_code: 0, duration_seconds: 0.1 } }) }));
    rollout.record(line('response_item', { type: 'local_shell_call', call_id: 's2', action: { type: 'exec', command: ['bash', '-lc', 'false'] } }));
    rollout.record(line('response_item', { type: 'function_call_output', call_id: 's2', output: 'Exit code: 1\nWall time: 0.2 seconds\nOutput:\nnope' }));
    rollout.record(line('response_item', { type: 'custom_tool_call', name: 'apply_patch', call_id: 'p1', input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** Delete File: old.txt\n*** End Patch' }));
    rollout.record(line('response_item', { type: 'custom_tool_call_output', call_id: 'p1', output: 'Success.' }));
    rollout.record(line('response_item', { type: 'function_call', name: 'grafana__query', call_id: 'm1', arguments: '{"q":"up"}' }));
    rollout.record(line('response_item', { type: 'function_call_output', call_id: 'm1', output: '{"content":[{"type":"text","text":"1"}]}' }));
    rollout.record(line('response_item', { type: 'function_call', name: 'update_plan', call_id: 'u1', arguments: '{"plan":[]}' }));
    rollout.record(line('response_item', { type: 'function_call_output', call_id: 'u1', output: 'Plan updated' }));
    rollout.record(line('response_item', { type: 'function_call', name: 'web_search', call_id: 'w1', arguments: '{"query":"toml"}' }));
    rollout.record(line('response_item', { type: 'function_call_output', call_id: 'w1', output: 'results' }));
    rollout.record(line('response_item', { type: 'function_call_output', call_id: 'unknown', output: 'orphan' }));
    expect(rollout.toRecord('codex:x', 'x', 'f', null).events.map((e) => e.event)).toEqual([
      { type: 'command', status: 'started', id: 's1', command: "echo 'x'" },
      { type: 'command', status: 'finished', id: 's1', command: "echo 'x'", exitCode: 0, output: 'x\n' },
      { type: 'command', status: 'started', id: 's2', command: 'false' },
      { type: 'command', status: 'finished', id: 's2', command: 'false', exitCode: 1, output: 'nope' },
      { type: 'file_edit', path: 'src/a.ts' },
      { type: 'file_edit', path: 'old.txt' },
      { type: 'mcp_call', status: 'used', server: 'grafana', tool: 'mcp__grafana__query', arguments: '{"q":"up"}', text: '{"content":[{"type":"text","text":"1"}]}' },
      { type: 'tool', status: 'used', tool: 'web_search', text: '{"query":"toml"}' },
    ]);
  });

  it('prefers what the threads table knows over what the rollout says, and says when nothing was said', () => {
    const rollout = new CodexRollout();
    expect(rollout.empty).toBe(true);
    rollout.record(line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello there' }] }));
    expect(rollout.empty).toBe(false);
    const record = rollout.toRecord('codex:x', 'x', 'f', '/raw', { title: 'Named by hand', startedAt: '2026-01-01T00:00:00.000Z', endedAt: null, model: 'm' });
    expect(record.conversation).toEqual({ id: 'codex:x', vendor: 'codex', vendorId: 'x', folderId: 'f', title: 'Named by hand', startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-12-20T10:00:00.000Z', model: 'm', rawPath: '/raw' });
    expect(rollout.toRecord('codex:x', 'x', 'f', null, { title: '  ' }).conversation.title).toBe('Hello there');
    expect(new CodexRollout().toRecord('codex:x', 'x', 'f', null).conversation.title).toBe('Untitled conversation');
    rollout.record(null);
    rollout.record('text');
    rollout.record({ type: 'event_msg' });
  });

  it('lists the files a patch touches', () => {
    expect(patchPaths('*** Begin Patch\n*** Add File: a.txt\n+hi\n*** Update File: src/b.ts\n@@\n*** Delete File: c\n*** End Patch')).toEqual(['a.txt', 'src/b.ts', 'c']);
    expect(patchPaths('nothing')).toEqual([]);
  });
});
