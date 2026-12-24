-- The Mac app's Build store at schema 5 (desktop-app/src/store/schema.ts), made by the
-- TypeScript BuildStore and its facade handlers and dumped with `sqlite3 .dump`: the source
-- hosts/mac/build_import.py reads. Partition local, plus one cus_1 conversation.
PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE build_schema_version (version integer not null);
INSERT INTO build_schema_version VALUES(5);
CREATE TABLE build_accounts (
        id text primary key,
        kind text not null,
        display_name text,
        attached_at text,
        detached_at text,
        created_at text not null,
        updated_at text not null
      );
CREATE TABLE build_conversations (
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
      );
INSERT INTO build_conversations VALUES('f8100ab6-b1fe-4458-88e5-a1f176405701','local','Fix the build','476cef0b-473b-4eae-89aa-7585930f2c90','2026-12-22T12:00:11.000Z','2026-12-22T12:00:07.000Z','2026-12-22T12:00:09.000Z',NULL,'build','mac',NULL,'["codex"]','2026-12-22T12:00:02.000Z','2026-12-22T12:00:12.000Z',NULL,1);
INSERT INTO build_conversations VALUES('20c27d96-ae23-446c-8793-5ceaee1e63cf','local',NULL,NULL,NULL,'2026-12-22T12:00:14.000Z',NULL,NULL,'build','mac',NULL,NULL,'2026-12-22T12:00:13.000Z','2026-12-22T12:00:15.000Z',NULL,1);
INSERT INTO build_conversations VALUES('9d3b02dc-003f-4608-88bf-36b7f46ca31e','local','Deleted one',NULL,NULL,'2026-12-22T12:00:17.000Z',NULL,NULL,'build','mac',NULL,NULL,'2026-12-22T12:00:16.000Z','2026-12-22T12:00:19.000Z','2026-12-22T12:00:19.000Z',1);
INSERT INTO build_conversations VALUES('0470d3e9-2bc6-4ae8-a6f8-9ad51ad483f4','cus_1','Signed-in Build chat',NULL,NULL,'2026-12-22T12:00:21.000Z',NULL,NULL,'build','mac',NULL,NULL,'2026-12-22T12:00:20.000Z','2026-12-22T12:00:22.000Z',NULL,1);
CREATE TABLE build_messages (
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
      , error_json text, instruction_id text, instruction_version text);
INSERT INTO build_messages VALUES('8e5461af-4611-4cf8-84d7-aa44ade11604','local','f8100ab6-b1fe-4458-88e5-a1f176405701','user','Fix the build please',NULL,1,NULL,NULL,NULL,NULL,'2026-12-22T12:00:03.000Z',1,NULL,'ins-x','1');
INSERT INTO build_messages VALUES('29703b6d-6944-45d0-9a82-0839cd60f9b9','local','f8100ab6-b1fe-4458-88e5-a1f176405701','assistant','Done: the import was missing.','8e5461af-4611-4cf8-84d7-aa44ade11604',2,'[{"type":"step.start","step_id":"s1","name":"Code"},{"type":"step.end","step_id":"s1"}]','codex','gpt-5-codex',NULL,'2026-12-22T12:00:05.000Z',1,NULL,NULL,NULL);
INSERT INTO build_messages VALUES('2f3545ef-61b1-42b4-8f3c-6479f28b7b75','local','f8100ab6-b1fe-4458-88e5-a1f176405701','user','And the tests?','29703b6d-6944-45d0-9a82-0839cd60f9b9',3,NULL,NULL,NULL,NULL,'2026-12-22T12:00:07.000Z',1,NULL,NULL,NULL);
INSERT INTO build_messages VALUES('33031387-535d-4af6-bbdc-b2325300a774','local','f8100ab6-b1fe-4458-88e5-a1f176405701','assistant','','2f3545ef-61b1-42b4-8f3c-6479f28b7b75',4,NULL,'codex','gpt-5-codex',NULL,'2026-12-22T12:00:09.000Z',1,'{"error":"The coding agent stopped","code":"CODING_AGENT_DISCONNECTED","params":null}',NULL,NULL);
INSERT INTO build_messages VALUES('9e75bfdc-f133-49a9-b4cc-23a2bcf2d23f','local','20c27d96-ae23-446c-8793-5ceaee1e63cf','user','Untitled chat',NULL,1,NULL,NULL,NULL,NULL,'2026-12-22T12:00:14.000Z',1,NULL,NULL,NULL);
INSERT INTO build_messages VALUES('52813ffa-7c2c-4dad-a98c-69ef8080b30a','local','9d3b02dc-003f-4608-88bf-36b7f46ca31e','user','bye',NULL,1,NULL,NULL,NULL,NULL,'2026-12-22T12:00:17.000Z',1,NULL,NULL,NULL);
INSERT INTO build_messages VALUES('7424f12b-2ff9-4c30-8595-1656d0bee249','cus_1','0470d3e9-2bc6-4ae8-a6f8-9ad51ad483f4','user','from the account',NULL,1,NULL,NULL,NULL,NULL,'2026-12-22T12:00:21.000Z',1,NULL,NULL,NULL);
CREATE TABLE build_projects (
        id text primary key,
        account_id text not null,
        name text not null,
        space text not null default 'build',
        created_at text not null,
        updated_at text not null,
        deleted_at text,
        pending_sync integer not null default 1
      );
INSERT INTO build_projects VALUES('476cef0b-473b-4eae-89aa-7585930f2c90','local','Engine work','build','2026-12-22T12:00:01.000Z','2026-12-22T12:00:01.000Z',NULL,1);
INSERT INTO build_projects VALUES('4871d8dc-78f0-4d9b-8e51-850bfa1bc60f','local','Old','build','2026-12-22T12:00:23.000Z','2026-12-22T12:00:24.000Z','2026-12-22T12:00:24.000Z',1);
CREATE TABLE build_jobs (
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
      , instruction_id text, instruction_version text);
CREATE TABLE build_job_events (
        job_id text not null,
        seq integer not null,
        account_id text not null,
        event_json text not null,
        created_at text not null,
        pending_sync integer not null default 1,
        primary key (job_id, seq)
      );
CREATE TABLE build_job_diffs (
        job_id text not null,
        chunk integer not null,
        account_id text not null,
        text text not null,
        created_at text not null,
        pending_sync integer not null default 1,
        primary key (job_id, chunk)
      );
CREATE TABLE build_job_questions (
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
      );
CREATE TABLE build_coding_preferences (
        account_id text not null,
        scope text not null,
        id text not null,
        level text not null,
        mcp_servers_json text not null default '[]',
        set_by text not null,
        set_at text not null,
        updated_at text not null,
        deleted_at text,
        pending_sync integer not null default 1, sync_refused text,
        primary key (account_id, scope, id)
      );
INSERT INTO build_coding_preferences VALUES('local','chat','f8100ab6-b1fe-4458-88e5-a1f176405701','edit','[]','local','2026-12-22T12:00:43.000Z','2026-12-22T12:00:43.000Z',NULL,1,NULL);
INSERT INTO build_coding_preferences VALUES('local','project','476cef0b-473b-4eae-89aa-7585930f2c90','read','[]','local','2026-12-22T12:00:44.000Z','2026-12-22T12:00:44.000Z',NULL,1,NULL);
CREATE TABLE build_local_mcp_servers (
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
      , macs_json text not null default '[]', sync_refused text);
INSERT INTO build_local_mcp_servers VALUES('lms_1c7ac4402684480597cf08b7d7c187d3','local','files','npx','["-y","server-files"]','["GITHUB_TOKEN"]','[{"name":"read_file","description":"Reads a file"}]','2026-12-22T12:00:46.000Z','2026-12-22T12:00:45.000Z','2026-12-22T12:00:46.000Z',NULL,1,'[]',NULL);
CREATE TABLE build_agents (
        id text primary key,
        account_id text not null,
        spec_json text not null,
        origin text not null,
        created_at text not null,
        updated_at text not null,
        deleted_at text,
        pending_sync integer not null default 1
      );
INSERT INTO build_agents VALUES('8566c4ec-16c4-4ce6-bb6e-d1aae1e4becd','local','{"graphId":"8566c4ec-16c4-4ce6-bb6e-d1aae1e4becd","name":"Fix the build, v2","isDefault":false,"entryPoint":"NOD5EE8EADDA29C","maxIterations":1,"edges":"{\"edges\":[{\"from\":\"NOD5EE8EADDA29C\",\"to\":\"__end__\"}],\"conditional_edges\":[]}","nodes":[{"nodeId":"NOD5EE8EADDA29C","nodeType":"CODING_AGENT","name":"Code","config":"{\"agent\":\"codex\",\"workspace\":\"repo\",\"input_template\":\"{original_query}\"}","instructionName":null}],"layout":"{\"positions\":{\"NOD5EE8EADDA29C\":{\"x\":10,\"y\":20},\"__end__\":{\"x\":10,\"y\":200}}}","inputName":null,"isSystem":false,"requestType":null,"category":"CODE","createdAt":"2026-12-24T06:58:18.617Z","updatedAt":"2026-12-24T06:58:18.634Z","version":2,"usageCount":0,"lastUsedAt":null,"isTemplate":false}','local','2026-12-22T12:00:25.000Z','2026-12-24T06:58:18.634Z',NULL,1);
CREATE TABLE build_agent_drafts (
        agent_id text not null,
        account_id text not null,
        draft_json text not null,
        updated_at text not null,
        primary key (account_id, agent_id)
      );
CREATE TABLE build_agent_versions (
        agent_id text not null,
        version integer not null,
        account_id text not null,
        spec_json text not null,
        created_at text not null,
        primary key (agent_id, version)
      );
INSERT INTO build_agent_versions VALUES('8566c4ec-16c4-4ce6-bb6e-d1aae1e4becd',1,'local','{"snapshot":{"name":"Fix the build","category":"CODE","maxIterations":1,"inputName":null,"entryPoint":"NOD5EE8EADDA29C","edges":"{\"edges\":[{\"from\":\"NOD5EE8EADDA29C\",\"to\":\"__end__\"}],\"conditional_edges\":[]}","nodes":[{"nodeId":"NOD5EE8EADDA29C","nodeType":"CODING_AGENT","name":"Code","config":"{\"agent\":\"codex\",\"workspace\":\"repo\",\"input_template\":\"{original_query}\"}"}],"layout":"{\"positions\":{\"NOD5EE8EADDA29C\":{\"x\":10,\"y\":20},\"__end__\":{\"x\":10,\"y\":200}}}"},"reason":"CREATED","message":null,"details":{},"authorId":"local","authorName":"This Mac"}','2026-12-22T12:00:26.000Z');
INSERT INTO build_agent_versions VALUES('8566c4ec-16c4-4ce6-bb6e-d1aae1e4becd',2,'local','{"snapshot":{"name":"Fix the build, v2","category":"CODE","maxIterations":1,"inputName":null,"entryPoint":"NOD5EE8EADDA29C","edges":"{\"edges\":[{\"from\":\"NOD5EE8EADDA29C\",\"to\":\"__end__\"}],\"conditional_edges\":[]}","nodes":[{"nodeId":"NOD5EE8EADDA29C","nodeType":"CODING_AGENT","name":"Code","config":"{\"agent\":\"codex\",\"workspace\":\"repo\",\"input_template\":\"{original_query}\"}"}],"layout":"{\"positions\":{\"NOD5EE8EADDA29C\":{\"x\":10,\"y\":20},\"__end__\":{\"x\":10,\"y\":200}}}"},"reason":"COMMITTED","message":null,"details":{},"authorId":"local","authorName":"This Mac"}','2026-12-22T12:00:28.000Z');
CREATE TABLE build_sync_state (
        account_id text primary key,
        cursor text,
        last_push_at text,
        last_pull_at text,
        last_error text,
        updated_at text not null
      , settings_hash text);
CREATE TABLE build_guard_release (account_id text primary key);
CREATE TABLE build_parts (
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
    );
INSERT INTO build_parts VALUES('5ab12bc7-1bee-4a47-96ab-1ca2e74600e4','local','Tone','{"id":"5ab12bc7-1bee-4a47-96ab-1ca2e74600e4","version":1,"name":"Tone","text":"Be brief and kind.","role":"OWNER","creatorId":"local","creatorName":null,"visibility":"private","createdAt":"2026-12-22T12:00:29.000Z","updatedAt":"2026-12-22T12:00:29.000Z"}','local','OWNER',1,'2026-12-22T12:00:30.000Z','2026-12-22T12:00:30.000Z',NULL,1);
CREATE TABLE build_part_drafts (
      part_id text not null,
      account_id text not null,
      draft_json text not null,
      updated_at text not null,
      primary key (account_id, part_id)
    );
CREATE TABLE build_part_versions (
      part_id text not null,
      version integer not null,
      account_id text not null,
      record_json text not null,
      created_at text not null,
      primary key (account_id, part_id, version)
    );
INSERT INTO build_part_versions VALUES('5ab12bc7-1bee-4a47-96ab-1ca2e74600e4',1,'local','{"snapshot":{"name":"Tone","text":"Be brief and kind."},"reason":"CREATED","message":null,"details":{},"authorId":"local","authorName":"This Mac"}','2026-12-22T12:00:31.000Z');
CREATE TABLE build_instructions (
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
    );
INSERT INTO build_instructions VALUES('7e6a469a-46ec-492f-9625-02bbe4e62f76','local','Reviewer','{"id":"7e6a469a-46ec-492f-9625-02bbe4e62f76","version":1,"name":"Reviewer","instruction":"Review the diff.\n\nBe brief and kind.","icon":null,"color":null,"tags":null,"category":null,"role":"OWNER","createdAt":"2026-12-22T12:00:32.000Z","blocks":[{"type":"text","text":"Review the diff."},{"type":"part","partId":"5ab12bc7-1bee-4a47-96ab-1ca2e74600e4","version":null}],"parts":[{"partId":"5ab12bc7-1bee-4a47-96ab-1ca2e74600e4","name":"Tone","creatorName":null,"visibility":"private","role":"OWNER","version":null,"renderedVersion":1,"latestVersion":1,"unavailable":false,"text":"Be brief and kind."}],"frozen":{"5ab12bc7-1bee-4a47-96ab-1ca2e74600e4":{"name":"Tone","version":1,"text":"Be brief and kind."}}}','local','OWNER',1,'2026-12-22T12:00:33.000Z','2026-12-22T12:00:33.000Z',NULL,1);
INSERT INTO build_instructions VALUES('d9cbbfbb-f452-4e79-a3f1-281410d87074','local','Reviewer','{"id":"d9cbbfbb-f452-4e79-a3f1-281410d87074","version":1,"name":"Reviewer","instruction":"Review the diff carefully.\n\nBe brief and kind.","icon":null,"color":null,"tags":null,"category":null,"role":"OWNER","createdAt":"2026-12-22T12:00:35.000Z","blocks":[{"type":"text","text":"Review the diff carefully."},{"type":"part","partId":"5ab12bc7-1bee-4a47-96ab-1ca2e74600e4","version":null}],"parts":[{"partId":"5ab12bc7-1bee-4a47-96ab-1ca2e74600e4","name":"Tone","creatorName":null,"visibility":"private","role":"OWNER","version":null,"renderedVersion":1,"latestVersion":1,"unavailable":false,"text":"Be brief and kind."}],"frozen":{"5ab12bc7-1bee-4a47-96ab-1ca2e74600e4":{"name":"Tone","version":1,"text":"Be brief and kind."}}}','local','OWNER',1,'2026-12-22T12:00:36.000Z','2026-12-22T12:00:36.000Z',NULL,1);
INSERT INTO build_instructions VALUES('d34998a7-12db-4423-91c9-e2e2dde5045a','local','Half done','{"id":"d34998a7-12db-4423-91c9-e2e2dde5045a","version":0,"name":"Half done","instruction":"","role":"OWNER","createdAt":null,"blocks":[],"parts":[],"frozen":{}}','local','OWNER',0,'2026-12-22T12:00:38.000Z','2026-12-22T12:00:38.000Z',NULL,0);
INSERT INTO build_instructions VALUES('41166aff-e2d2-433f-94f5-6beeb082d6f7','local','Plain','{"id":"41166aff-e2d2-433f-94f5-6beeb082d6f7","version":1,"name":"Plain","instruction":"Answer in French.","icon":null,"color":null,"tags":null,"category":null,"role":"OWNER","createdAt":"2026-12-22T12:00:40.000Z","blocks":[{"type":"text","text":"Answer in French."}],"parts":[],"frozen":{}}','local','OWNER',1,'2026-12-22T12:00:41.000Z','2026-12-22T12:00:41.000Z',NULL,1);
CREATE TABLE build_instruction_drafts (
      instruction_id text not null,
      account_id text not null,
      draft_json text not null,
      updated_at text not null,
      primary key (account_id, instruction_id)
    );
INSERT INTO build_instruction_drafts VALUES('d34998a7-12db-4423-91c9-e2e2dde5045a','local','{"baseVersion":0,"rev":1,"snapshot":{"name":"Half done","instruction":"","frozen":{}},"restoredFrom":null}','2026-12-22T12:00:39.000Z');
CREATE TABLE build_instruction_versions (
      instruction_id text not null,
      version integer not null,
      account_id text not null,
      record_json text not null,
      created_at text not null,
      primary key (account_id, instruction_id, version)
    );
INSERT INTO build_instruction_versions VALUES('7e6a469a-46ec-492f-9625-02bbe4e62f76',1,'local','{"snapshot":{"name":"Reviewer","instruction":"Review the diff.\n\nBe brief and kind.","blocks":[{"type":"text","text":"Review the diff."},{"type":"part","partId":"5ab12bc7-1bee-4a47-96ab-1ca2e74600e4","version":null}],"frozen":{"5ab12bc7-1bee-4a47-96ab-1ca2e74600e4":{"name":"Tone","version":1,"text":"Be brief and kind."}}},"reason":"CREATED","message":null,"details":{},"authorId":"local","authorName":"This Mac"}','2026-12-22T12:00:34.000Z');
INSERT INTO build_instruction_versions VALUES('d9cbbfbb-f452-4e79-a3f1-281410d87074',1,'local','{"snapshot":{"name":"Reviewer","instruction":"Review the diff carefully.\n\nBe brief and kind.","blocks":[{"type":"text","text":"Review the diff carefully."},{"type":"part","partId":"5ab12bc7-1bee-4a47-96ab-1ca2e74600e4","version":null}],"frozen":{"5ab12bc7-1bee-4a47-96ab-1ca2e74600e4":{"name":"Tone","version":1,"text":"Be brief and kind."}}},"reason":"CREATED","message":null,"details":{},"authorId":"local","authorName":"This Mac"}','2026-12-22T12:00:37.000Z');
INSERT INTO build_instruction_versions VALUES('41166aff-e2d2-433f-94f5-6beeb082d6f7',1,'local','{"snapshot":{"name":"Plain","instruction":"Answer in French.","blocks":[{"type":"text","text":"Answer in French."}],"frozen":{}},"reason":"CREATED","message":null,"details":{},"authorId":"local","authorName":"This Mac"}','2026-12-22T12:00:42.000Z');
CREATE TABLE build_part_followers (
        account_id text not null,
        part_id text not null,
        instruction_id text not null,
        mode text not null,
        pinned_version integer,
        updated_at text not null,
        primary key (account_id, part_id, instruction_id)
      );
INSERT INTO build_part_followers VALUES('local','5ab12bc7-1bee-4a47-96ab-1ca2e74600e4','7e6a469a-46ec-492f-9625-02bbe4e62f76','latest',NULL,'2026-12-22T12:00:33.000Z');
INSERT INTO build_part_followers VALUES('local','5ab12bc7-1bee-4a47-96ab-1ca2e74600e4','d9cbbfbb-f452-4e79-a3f1-281410d87074','latest',NULL,'2026-12-22T12:00:36.000Z');
CREATE TABLE build_instruction_usage (
        account_id text not null,
        instruction_id text not null,
        conversation_id text not null,
        first_used_at text not null,
        primary key (account_id, instruction_id, conversation_id)
      );
CREATE TABLE build_connectors (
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
        in_cloud integer not null default 0, sync_refused text,
        primary key (account_id, id)
      );
INSERT INTO build_connectors VALUES('conn-1','local','mcp','Linear','https://mcp.example.test/sse','linear_key','{"Authorization":"Bearer {{credential.linear_key}}"}','[{"name":"list_issues","description":"Lists issues","inputSchema":{"type":"object"}}]','[]','2026-12-22T12:00:47.000Z','2026-12-22T12:00:47.000Z',NULL,1,0,NULL);
INSERT INTO build_connectors VALUES('conn-2','local','openapi','Petstore','https://petstore.example.test/openapi.json','','{}','[]','[{"name":"getPet","description":"Gets a pet","method":"GET","path":"/pets/{id}"}]','2026-12-22T12:00:48.000Z','2026-12-22T12:00:48.000Z',NULL,1,0,NULL);
CREATE TABLE build_job_mcp_calls (
        job_id text not null,
        call integer not null,
        account_id text not null,
        record_json text not null,
        created_at text not null,
        primary key (account_id, job_id, call)
      );
CREATE TRIGGER build_part_versions_no_update before update of part_id, version, record_json, created_at on build_part_versions when not exists (select 1 from build_guard_release where account_id = old.account_id)
      begin select raise(abort, 'build_part_versions is append-only'); end;
CREATE TRIGGER build_part_versions_no_delete before delete on build_part_versions when not exists (select 1 from build_guard_release where account_id = old.account_id)
      begin select raise(abort, 'build_part_versions is append-only'); end;
CREATE TRIGGER build_instruction_versions_no_update before update of instruction_id, version, record_json, created_at on build_instruction_versions when not exists (select 1 from build_guard_release where account_id = old.account_id)
      begin select raise(abort, 'build_instruction_versions is append-only'); end;
CREATE TRIGGER build_instruction_versions_no_delete before delete on build_instruction_versions when not exists (select 1 from build_guard_release where account_id = old.account_id)
      begin select raise(abort, 'build_instruction_versions is append-only'); end;
CREATE TRIGGER build_messages_no_update before update of id, conversation_id, role, content, previous_message_id, sequence, activity_json, ai_vendor, model, forked_from_message_id, created_at, error_json, instruction_id, instruction_version on build_messages when not exists (select 1 from build_guard_release where account_id = old.account_id)
      begin select raise(abort, 'build_messages is append-only'); end;
CREATE TRIGGER build_messages_no_delete before delete on build_messages when not exists (select 1 from build_guard_release where account_id = old.account_id)
      begin select raise(abort, 'build_messages is append-only'); end;
CREATE TRIGGER build_job_events_no_update before update of job_id, seq, event_json, created_at on build_job_events when not exists (select 1 from build_guard_release where account_id = old.account_id)
      begin select raise(abort, 'build_job_events is append-only'); end;
CREATE TRIGGER build_job_events_no_delete before delete on build_job_events when not exists (select 1 from build_guard_release where account_id = old.account_id)
      begin select raise(abort, 'build_job_events is append-only'); end;
CREATE TRIGGER build_job_diffs_no_update before update of job_id, chunk, text, created_at on build_job_diffs when not exists (select 1 from build_guard_release where account_id = old.account_id)
      begin select raise(abort, 'build_job_diffs is append-only'); end;
CREATE TRIGGER build_job_diffs_no_delete before delete on build_job_diffs when not exists (select 1 from build_guard_release where account_id = old.account_id)
      begin select raise(abort, 'build_job_diffs is append-only'); end;
CREATE INDEX build_conversations_updated on build_conversations(account_id, updated_at desc);
CREATE INDEX build_conversations_pinned on build_conversations(account_id, pinned_at desc);
CREATE INDEX build_conversations_project on build_conversations(account_id, project_id, updated_at desc);
CREATE INDEX build_messages_conversation on build_messages(conversation_id, sequence);
CREATE INDEX build_messages_account on build_messages(account_id, pending_sync);
CREATE INDEX build_projects_account on build_projects(account_id, updated_at desc);
CREATE INDEX build_jobs_account on build_jobs(account_id, updated_at desc);
CREATE INDEX build_jobs_conversation on build_jobs(account_id, conversation_id);
CREATE INDEX build_job_questions_job on build_job_questions(job_id, asked_at);
CREATE INDEX build_local_mcp_servers_account on build_local_mcp_servers(account_id);
CREATE INDEX build_agents_account on build_agents(account_id, updated_at desc);
CREATE INDEX build_parts_updated on build_parts(account_id, updated_at desc);
CREATE INDEX build_instructions_updated on build_instructions(account_id, updated_at desc);
CREATE INDEX build_part_followers_instruction on build_part_followers(account_id, instruction_id);
CREATE INDEX build_instruction_usage_conversation on build_instruction_usage(account_id, conversation_id);
CREATE INDEX build_connectors_account on build_connectors(account_id, updated_at desc);
COMMIT;
