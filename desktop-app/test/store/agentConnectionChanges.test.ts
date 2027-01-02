import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { BuildStore, LOCAL_PARTITION } from '../../src/store/buildStore';
import { PARTITIONED_TABLES, SYNCED_TABLES } from '../../src/store/schema';

describe("the person's changes to the coding agents' connections (P-UA-57, UA-943)", () => {
  let dir: string;
  let file: string;
  let store: BuildStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-conn-store-'));
    file = path.join(dir, 'index.sqlite');
    store = new BuildStore(file);
  });
  afterEach(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps a turned-off connection and per-tool edits, and nothing once they are taken back', () => {
    expect(store.agentConnectionChanges('cus_a')).toEqual([]);
    expect(store.setAgentConnectionOff('cus_a', 'claude-code:user:grafana', true)).toMatchObject({ connectionId: 'claude-code:user:grafana', off: true, permissions: {} });
    expect(store.setAgentConnectionPermission('cus_a', 'claude-code:user:grafana', 'search_dashboards', 'ask')).toMatchObject({ off: true, permissions: { search_dashboards: 'ask' } });
    expect(store.setAgentConnectionPermission('cus_a', 'codex:user:docs', 'write', 'off')).toMatchObject({ off: false, permissions: { write: 'off' } });
    expect(store.agentConnectionChanges('cus_a').map(({ connectionId, off, permissions }) => ({ connectionId, off, permissions }))).toEqual([
      { connectionId: 'claude-code:user:grafana', off: true, permissions: { search_dashboards: 'ask' } },
      { connectionId: 'codex:user:docs', off: false, permissions: { write: 'off' } },
    ]);
    expect(store.setAgentConnectionOff('cus_a', 'claude-code:user:grafana', false)).toMatchObject({ off: false, permissions: { search_dashboards: 'ask' } });
    expect(store.setAgentConnectionPermission('cus_a', 'claude-code:user:grafana', 'search_dashboards', null)).toBeNull();
    expect(store.setAgentConnectionPermission('cus_a', 'codex:user:docs', 'write', null)).toBeNull();
    expect(store.agentConnectionChanges('cus_a')).toEqual([]);
    expect(new DatabaseSync(file).prepare('select count(*) as n from build_agent_connection_changes').get()).toEqual({ n: 0 });
  });

  it('survives a reopen', () => {
    store.setAgentConnectionOff(LOCAL_PARTITION, 'claude-code:account:claude.ai Gmail', true);
    store.close();
    store = new BuildStore(file);
    expect(store.agentConnectionChanges(LOCAL_PARTITION)).toEqual([expect.objectContaining({ connectionId: 'claude-code:account:claude.ai Gmail', off: true })]);
  });

  it("gives another account on this Mac none of the first one's edits", () => {
    store.setAgentConnectionOff('cus_a', 'claude-code:user:grafana', true);
    store.setAgentConnectionPermission('cus_a', 'claude-code:user:grafana', 'query', 'allow');
    expect(store.agentConnectionChanges('cus_b')).toEqual([]);
    expect(store.agentConnectionChanges(LOCAL_PARTITION)).toEqual([]);
    store.setAgentConnectionOff('cus_b', 'claude-code:user:grafana', true);
    store.setAgentConnectionOff('cus_b', 'claude-code:user:grafana', false);
    expect(store.agentConnectionChanges('cus_a')).toEqual([expect.objectContaining({ off: true, permissions: { query: 'allow' } })]);
  });

  it("goes with the account's data, and moves with This Mac's data when it syncs to an account, the account's own edit winning", () => {
    store.setAgentConnectionOff(LOCAL_PARTITION, 'claude-code:user:grafana', true);
    store.setAgentConnectionOff(LOCAL_PARTITION, 'claude-code:user:docs', true);
    store.setAgentConnectionPermission('cus_a', 'claude-code:user:grafana', 'query', 'allow');
    store.attachPartition(LOCAL_PARTITION, 'cus_a');
    expect(store.agentConnectionChanges(LOCAL_PARTITION)).toEqual([]);
    expect(store.agentConnectionChanges('cus_a').map(({ connectionId, off, permissions }) => ({ connectionId, off, permissions }))).toEqual([
      { connectionId: 'claude-code:user:docs', off: true, permissions: {} },
      { connectionId: 'claude-code:user:grafana', off: false, permissions: { query: 'allow' } },
    ]);
    store.removePartition('cus_a');
    expect(store.agentConnectionChanges('cus_a')).toEqual([]);
  });

  it('is partitioned and never synced: the connection ids are this Mac\'s', () => {
    expect(PARTITIONED_TABLES).toContain('build_agent_connection_changes');
    expect(Object.keys(SYNCED_TABLES)).not.toContain('build_agent_connection_changes');
  });

  it('reads a stored edit it does not know as no edit', () => {
    store.setAgentConnectionPermission('cus_a', 'x', 'tool', 'ask');
    const db = new DatabaseSync(file);
    db.prepare(`update build_agent_connection_changes set permissions_json = '{"tool":"run-anything","other":"allow"}'`).run();
    expect(store.agentConnectionChanges('cus_a')[0].permissions).toEqual({ other: 'allow' });
    db.prepare(`update build_agent_connection_changes set permissions_json = 'not json'`).run();
    expect(store.agentConnectionChanges('cus_a')[0].permissions).toEqual({});
    db.close();
  });
});
