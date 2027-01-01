/**
 * The Build store's tables, in `agent-data/index.sqlite` beside the history index's (design
 * rules 11-13). Every table is prefixed `build_`: the history index already owns `conversations`
 * and `events` in the same file. Every row carries `account_id`, the partition (`local` before any
 * sign-in, else the customer id), and `updated_at` in UTC; what can be deleted carries a
 * `deleted_at` tombstone; what sync pushes carries `pending_sync`.
 *
 * A migration is a list of statements run in order inside one transaction. A released migration
 * is never edited: the next change is the next version.
 */
export interface Migration {
  version: number;
  statements: string[];
}

/** The columns of an append-only table that may never change once the row is in. */
function appendOnlyGuard(table: string, columns: string[]): string[] {
  return [
    `create trigger if not exists ${table}_no_update before update of ${columns.join(', ')} on ${table}
      begin select raise(abort, '${table} is append-only'); end`,
    `create trigger if not exists ${table}_no_delete before delete on ${table}
      begin select raise(abort, '${table} is append-only'); end`,
  ];
}

/**
 * An append-only guard the store itself stands aside from for one partition, inside one of its
 * transactions, while that partition's id is in `build_guard_release`: removing the partition, and
 * giving its rows the ids the server mapped. Every other change or delete is refused.
 */
function releasableAppendOnlyGuard(table: string, columns: string[]): string[] {
  const held = 'not exists (select 1 from build_guard_release where account_id = old.account_id)';
  return [
    `create trigger if not exists ${table}_no_update before update of ${columns.join(', ')} on ${table} when ${held}
      begin select raise(abort, '${table} is append-only'); end`,
    `create trigger if not exists ${table}_no_delete before delete on ${table} when ${held}
      begin select raise(abort, '${table} is append-only'); end`,
  ];
}

/**
 * An instruction or a part (design rule 27): the proxy's response shape whole in `snapshot_json`
 * (InstructionResponse with `blocks` and `parts`; PartResponse), and `version` 0 while only a
 * draft exists (rule 37).
 */
function itemTable(table: string): string[] {
  return [
    `create table ${table} (
      id text not null,
      account_id text not null,
      name text not null,
      snapshot_json text not null,
      origin text not null,
      role text not null,
      version integer not null default 0,
      created_at text not null,
      updated_at text not null,
      deleted_at text,
      pending_sync integer not null default 1,
      primary key (account_id, id)
    )`,
    `create index ${table}_updated on ${table}(account_id, updated_at desc)`,
  ];
}

/** An item's drafts, one per partition, and its versions, append-only. */
function itemHistoryTables(prefix: string, idColumn: string): string[] {
  return [
    `create table ${prefix}_drafts (
      ${idColumn} text not null,
      account_id text not null,
      draft_json text not null,
      updated_at text not null,
      primary key (account_id, ${idColumn})
    )`,
    `create table ${prefix}_versions (
      ${idColumn} text not null,
      version integer not null,
      account_id text not null,
      record_json text not null,
      created_at text not null,
      primary key (account_id, ${idColumn}, version)
    )`,
    ...releasableAppendOnlyGuard(`${prefix}_versions`, [idColumn, 'version', 'record_json', 'created_at']),
  ];
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    statements: [
      `create table build_accounts (
        id text primary key,
        kind text not null,
        display_name text,
        attached_at text,
        detached_at text,
        created_at text not null,
        updated_at text not null
      )`,
      `create table build_conversations (
        id text primary key,
        account_id text not null,
        title text,
        project_id text,
        pinned_at text,
        last_read_at text,
        last_reply_at text,
        agent_id text,
        space text not null default 'build',
        origin text not null default 'mac',
        parent_conversation_id text,
        vendors text,
        created_at text not null,
        updated_at text not null,
        deleted_at text,
        pending_sync integer not null default 1
      )`,
      `create index build_conversations_updated on build_conversations(account_id, updated_at desc)`,
      `create index build_conversations_pinned on build_conversations(account_id, pinned_at desc)`,
      `create index build_conversations_project on build_conversations(account_id, project_id, updated_at desc)`,
      `create table build_messages (
        id text primary key,
        account_id text not null,
        conversation_id text not null,
        role text not null,
        content text not null,
        previous_message_id text,
        sequence integer not null,
        activity_json text,
        ai_vendor text,
        model text,
        forked_from_message_id text,
        created_at text not null,
        pending_sync integer not null default 1
      )`,
      `create index build_messages_conversation on build_messages(conversation_id, sequence)`,
      `create index build_messages_account on build_messages(account_id, pending_sync)`,
      ...appendOnlyGuard('build_messages', ['id', 'conversation_id', 'role', 'content', 'previous_message_id', 'sequence', 'activity_json', 'ai_vendor', 'model', 'forked_from_message_id', 'created_at']),
      `create table build_projects (
        id text primary key,
        account_id text not null,
        name text not null,
        space text not null default 'build',
        created_at text not null,
        updated_at text not null,
        deleted_at text,
        pending_sync integer not null default 1
      )`,
      `create index build_projects_account on build_projects(account_id, updated_at desc)`,
      `create table build_jobs (
        id text primary key,
        account_id text not null,
        runner_id text,
        agent text,
        agent_id text,
        agent_name text,
        agent_version text,
        model text,
        workspace text,
        folder text,
        level text,
        max_level text,
        resolved_level text,
        resolved_from text,
        approval_json text,
        preferences_json text,
        settings_json text,
        prompt text,
        conversation_id text,
        project_id text,
        run_id text,
        node_id text,
        step_name text,
        time_limit_minutes integer,
        status text not null,
        exit_status integer,
        final_answer text,
        files_changed_json text,
        diff_bytes integer,
        diff_truncated integer,
        usage_json text,
        git_json text,
        error_code text,
        error_params_json text,
        test_run integer not null default 0,
        claimed_at text,
        started_at text,
        ended_at text,
        created_at text not null,
        updated_at text not null,
        pending_sync integer not null default 1
      )`,
      `create index build_jobs_account on build_jobs(account_id, updated_at desc)`,
      `create index build_jobs_conversation on build_jobs(account_id, conversation_id)`,
      `create table build_job_events (
        job_id text not null,
        seq integer not null,
        account_id text not null,
        event_json text not null,
        created_at text not null,
        pending_sync integer not null default 1,
        primary key (job_id, seq)
      )`,
      ...appendOnlyGuard('build_job_events', ['job_id', 'seq', 'event_json', 'created_at']),
      `create table build_job_diffs (
        job_id text not null,
        chunk integer not null,
        account_id text not null,
        text text not null,
        created_at text not null,
        pending_sync integer not null default 1,
        primary key (job_id, chunk)
      )`,
      ...appendOnlyGuard('build_job_diffs', ['job_id', 'chunk', 'text', 'created_at']),
      `create table build_job_questions (
        question_id text primary key,
        account_id text not null,
        job_id text not null,
        request_id text not null,
        request_json text not null,
        status text not null,
        reply text,
        selections_json text,
        asked_at text not null,
        answered_at text,
        updated_at text not null
      )`,
      `create index build_job_questions_job on build_job_questions(job_id, asked_at)`,
      `create table build_coding_preferences (
        account_id text not null,
        scope text not null,
        id text not null,
        level text not null,
        mcp_servers_json text not null default '[]',
        set_by text not null,
        set_at text not null,
        updated_at text not null,
        deleted_at text,
        pending_sync integer not null default 1,
        primary key (account_id, scope, id)
      )`,
      `create table build_local_mcp_servers (
        id text primary key,
        account_id text not null,
        name text not null,
        command text not null,
        args_json text not null default '[]',
        secret_names_json text not null default '[]',
        tools_json text not null default '[]',
        tools_reported_at text,
        created_at text not null,
        updated_at text not null,
        deleted_at text,
        pending_sync integer not null default 1
      )`,
      `create index build_local_mcp_servers_account on build_local_mcp_servers(account_id)`,
      `create table build_agents (
        id text primary key,
        account_id text not null,
        spec_json text not null,
        origin text not null,
        created_at text not null,
        updated_at text not null,
        deleted_at text,
        pending_sync integer not null default 1
      )`,
      `create index build_agents_account on build_agents(account_id, updated_at desc)`,
      `create table build_agent_drafts (
        agent_id text not null,
        account_id text not null,
        draft_json text not null,
        updated_at text not null,
        primary key (account_id, agent_id)
      )`,
      `create table build_agent_versions (
        agent_id text not null,
        version integer not null,
        account_id text not null,
        spec_json text not null,
        created_at text not null,
        primary key (agent_id, version)
      )`,
      `create table build_sync_state (
        account_id text primary key,
        cursor text,
        last_push_at text,
        last_pull_at text,
        last_error text,
        updated_at text not null
      )`,
    ],
  },
  {
    // A failed turn's assistant message carries the turn's error, as the proxy's does (GenerateTextResponse.error).
    version: 2,
    statements: [
      `alter table build_messages add column error_json text`,
      `drop trigger if exists build_messages_no_update`,
      ...appendOnlyGuard('build_messages', ['id', 'conversation_id', 'role', 'content', 'previous_message_id', 'sequence', 'activity_json', 'ai_vendor', 'model', 'forked_from_message_id', 'created_at', 'error_json']),
    ],
  },
  {
    // Instructions and parts as This Mac (design rules 27, 29, 33, 37), and the instruction a turn and its job ran with (rule 30).
    version: 3,
    statements: [
      `create table build_guard_release (account_id text primary key)`,
      ...itemTable('build_parts'),
      ...itemHistoryTables('build_part', 'part_id'),
      ...itemTable('build_instructions'),
      ...itemHistoryTables('build_instruction', 'instruction_id'),
      `create table build_part_followers (
        account_id text not null,
        part_id text not null,
        instruction_id text not null,
        mode text not null,
        pinned_version integer,
        updated_at text not null,
        primary key (account_id, part_id, instruction_id)
      )`,
      `create index build_part_followers_instruction on build_part_followers(account_id, instruction_id)`,
      // One row per conversation an instruction was used in, written on its first turn with it (InstructionUsageSeen).
      `create table build_instruction_usage (
        account_id text not null,
        instruction_id text not null,
        conversation_id text not null,
        first_used_at text not null,
        primary key (account_id, instruction_id, conversation_id)
      )`,
      `create index build_instruction_usage_conversation on build_instruction_usage(account_id, conversation_id)`,
      `alter table build_messages add column instruction_id text`,
      `alter table build_messages add column instruction_version text`,
      `alter table build_jobs add column instruction_id text`,
      `alter table build_jobs add column instruction_version text`,
      // Removing a partition deletes its messages, events and diff chunks, which v1's guards refused.
      ...['build_messages', 'build_job_events', 'build_job_diffs'].flatMap((table) => [`drop trigger if exists ${table}_no_update`, `drop trigger if exists ${table}_no_delete`]),
      ...releasableAppendOnlyGuard('build_messages', ['id', 'conversation_id', 'role', 'content', 'previous_message_id', 'sequence', 'activity_json', 'ai_vendor', 'model', 'forked_from_message_id', 'created_at', 'error_json', 'instruction_id', 'instruction_version']),
      ...releasableAppendOnlyGuard('build_job_events', ['job_id', 'seq', 'event_json', 'created_at']),
      ...releasableAppendOnlyGuard('build_job_diffs', ['job_id', 'chunk', 'text', 'created_at']),
    ],
  },
  {
    // Remote connectors without an account (P-UA-41): an MCP server by its address, or an OpenAPI
    // spec's operations; their keys are the vault's. And the calls a local job made to them itself.
    version: 4,
    statements: [
      `create table build_connectors (
        id text not null,
        account_id text not null,
        kind text not null,
        label text not null,
        ref text not null,
        credential_ref text not null default '',
        headers_json text not null default '{}',
        tools_json text not null default '[]',
        operations_json text not null default '[]',
        created_at text not null,
        updated_at text not null,
        deleted_at text,
        pending_sync integer not null default 1,
        in_cloud integer not null default 0,
        primary key (account_id, id)
      )`,
      `create index build_connectors_account on build_connectors(account_id, updated_at desc)`,
      `create table build_job_mcp_calls (
        job_id text not null,
        call integer not null,
        account_id text not null,
        record_json text not null,
        created_at text not null,
        primary key (account_id, job_id, call)
      )`,
    ],
  },
  {
    // Connectors, Mac-run servers and coding preferences sync (UA-573): the snapshot the last pull
    // applied, the Macs holding a server's secrets as the account knows them, and the refusal of a
    // row the server won't take, which keeps it on this Mac when a snapshot doesn't name it.
    version: 5,
    statements: [
      `alter table build_sync_state add column settings_hash text`,
      `alter table build_local_mcp_servers add column macs_json text not null default '[]'`,
      ...['build_connectors', 'build_local_mcp_servers', 'build_coding_preferences'].map((table) => `alter table ${table} add column sync_refused text`),
    ],
  },
  {
    // Whether an agent asks before it uses a Mac-run server's tools (UA-626): null until the person
    // chooses, which means on for a server that holds secrets.
    version: 6,
    statements: [`alter table build_local_mcp_servers add column ask_before_agent_use integer`],
  },
  {
    // What the person changed about a coding agent's own connection for Unbiase runs (P-UA-57,
    // UA-943): turned off, and per-tool permissions. A connection nobody changed has no row: the
    // agent's connections are on by default. Never synced: the connection ids are this Mac's.
    version: 7,
    statements: [
      `create table build_agent_connection_changes (
        account_id text not null,
        connection_id text not null,
        off integer not null default 0,
        permissions_json text not null default '{}',
        updated_at text not null,
        primary key (account_id, connection_id)
      )`,
    ],
  },
];

export const BUILD_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

/** The tables whose rows sync pushes, with their id column(s), in the order a push sends them. */
export const SYNCED_TABLES = {
  build_parts: ['id'],
  build_instructions: ['id'],
  build_agents: ['id'],
  build_projects: ['id'],
  build_conversations: ['id'],
  build_messages: ['id'],
  build_jobs: ['id'],
  build_job_events: ['job_id', 'seq'],
  build_job_diffs: ['job_id', 'chunk'],
  build_coding_preferences: ['scope', 'id'],
  build_local_mcp_servers: ['id'],
  build_connectors: ['id'],
} as const;

export type SyncedTable = keyof typeof SYNCED_TABLES;

/** Every table that carries `account_id`, for attaching a partition. */
export const PARTITIONED_TABLES = [
  'build_conversations',
  'build_messages',
  'build_projects',
  'build_jobs',
  'build_job_events',
  'build_job_diffs',
  'build_job_questions',
  'build_coding_preferences',
  'build_local_mcp_servers',
  'build_connectors',
  'build_job_mcp_calls',
  'build_agents',
  'build_agent_drafts',
  'build_agent_versions',
  'build_parts',
  'build_part_drafts',
  'build_part_versions',
  'build_instructions',
  'build_instruction_drafts',
  'build_instruction_versions',
  'build_part_followers',
  'build_instruction_usage',
  'build_sync_state',
  'build_agent_connection_changes',
] as const;
