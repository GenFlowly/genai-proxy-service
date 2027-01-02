import crypto from 'crypto';
import type { HeldConnectors } from '../connectors/held';
import { cappedPreference, DEFAULT_TIME_LIMIT_MINUTES, MAX_TIME_LIMIT_MINUTES } from '../facade/orchestrator/orchestrator';
import { PERMISSION_LEVELS, PermissionLevel } from '../adapters/types';
import type { Job, JobMcpServer } from '../runner/job';
import { LocalJobApi, STOPPED_CODE } from '../runner/localJobApi';
import type { LocalServer } from '../runner/mcpServers';
import type { ApprovedServer, LocalServerGate } from '../runner/mcp-bridge/localApproval';
import { deniedText, type Refused } from '../runner/mcp-bridge/questions';
import type { Secrets, SecretStore, VendorKeyNamespace } from '../runner/secrets';
import type { BuildStore, McpServerRef } from '../store/buildStore';
import { STAGED_KEY_SUFFIX } from './gateway';
import { ItemSource, storeItems } from './items';
import type { CodingPort, KeysPort, McpCallResult, McpPort, PortJobEnd, StoredKeyName } from './hostServer';

const ENDED = new Set(['finished', 'failed', 'stopped']);
const AGENTS = new Set(['claude-code', 'codex', 'opencode']);

const MAX_PROMPT = 200_000;
const MAX_NAME = 200;

function text(value: unknown, max = MAX_NAME): string | null {
  return typeof value === 'string' && value.trim() && value.length <= max ? value : null;
}

/**
 * Where a job's level and servers are looked up: the saved levels and the Mac-run servers in `items`
 * (the engine's item layer while it runs, engine/items.ts; the Build store when left out), the
 * connectors this Mac holds, and the Build store's job records for the folder.
 */
export interface JobSources {
  store: BuildStore;
  items?: Pick<ItemSource, 'localServer' | 'preference' | 'resolvePreference'>;
  connectors?: Pick<HeldConnectors, 'held'>;
}

/**
 * The servers a preference names, as a job carries them: a Mac-run server in full from the Build
 * store, a connector only while this Mac holds it (the orchestrator's serversFor).
 */
function serversFrom(sources: JobSources, partition: string, refs: McpServerRef[]): JobMcpServer[] {
  const servers: JobMcpServer[] = [];
  for (const ref of refs) {
    if (ref.kind === 'connector') {
      const held = sources.connectors?.held(partition, ref.id);
      if (held) servers.push({ kind: 'connector', id: held.id, name: held.label });
      continue;
    }
    const server = (sources.items ?? sources.store).localServer(partition, ref.id);
    if (server) servers.push({ kind: 'local', id: server.id, name: server.name, command: server.command, args: server.args, secretNames: server.secretNames });
  }
  return servers;
}

/** A bundled agent's step names no folder of its own: `{workspace}` is the turn's. */
export const WORKSPACE_PLACEHOLDER = '{workspace}';

/**
 * The folder a step whose agent says `{workspace}` works in, as the local orchestrator chose it:
 * the composer's pick for the turn, else the conversation's (its last job's), else a name of the
 * conversation's own, or of the agent's for a Try it run, so the runner asks for its folder once
 * and remembers it.
 */
export function workspaceFor(store: Pick<BuildStore, 'jobs'>, partition: string, picked: string | null, conversationId: string | null, agentId: string | null): string {
  if (picked?.trim()) return picked.trim();
  if (conversationId) {
    const last = store.jobs(partition, { conversationId }).find((job) => job.workspace && !job.workspace.includes(WORKSPACE_PLACEHOLDER));
    return last?.workspace ?? `chat:${conversationId}`;
  }
  return `agent:${agentId ?? 'run'}`;
}

/**
 * A job the sidecar asks for (the coding port). Only what describes the step is taken from the
 * body: the run, node, prompt, CLI, model, workspace, time limit and names, and the step's
 * maxLevel, which can only narrow the levels on offer (allowedLevels). Nothing in the body decides
 * a permission or what is started: the level and the MCP servers come from the person's saved
 * preference in the Build store, for the conversation, project or agent the body names (`context`,
 * or the ids in its `preferences`; the way
 * the local orchestrator resolves them, capped by the step's maximum), and with none saved the run
 * dialog asks. A body's own preferences, servers and instruction text are ignored: it only names an
 * instruction (`instructionId`, `instructionVersion`), whose text localCodingPort reads from the items.
 */
export function jobFrom(body: unknown, partition: string, sources: JobSources, newId: () => string = () => crypto.randomUUID()): Job | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const given = body as Record<string, unknown>;
  const settings = (given.settings && typeof given.settings === 'object' ? given.settings : {}) as Record<string, unknown>;
  const prompt = text(given.prompt, MAX_PROMPT);
  const agent = typeof settings.agent === 'string' && AGENTS.has(settings.agent) ? settings.agent : null;
  const named = text(settings.workspace);
  const runId = text(given.runId);
  const nodeId = text(given.nodeId);
  if (!prompt || !agent || !named || !runId || !nodeId) return null;
  const maxLevel = typeof settings.maxLevel === 'string' && PERMISSION_LEVELS.includes(settings.maxLevel as PermissionLevel) ? (settings.maxLevel as PermissionLevel) : null;
  const minutes = typeof settings.timeLimitMinutes === 'number' && Number.isFinite(settings.timeLimitMinutes) ? Math.max(1, Math.min(MAX_TIME_LIMIT_MINUTES, Math.trunc(settings.timeLimitMinutes))) : DEFAULT_TIME_LIMIT_MINUTES;
  // The conversation, project or agent the step runs for: `context`, or the ids in the record's
  // `preferences` as the Mac host sends it (coding_jobs.job_view). Only the ids are read from it.
  const holder = [given.context, given.preferences].find((value) => value && typeof value === 'object');
  const context = (holder ?? {}) as Record<string, unknown>;
  const conversationId = text(context.conversationId);
  const projectId = text(context.projectId);
  const agentId = text(context.agentId);
  const { store } = sources;
  const items = sources.items ?? store;
  // The conversation is the sidecar's now (UA-614): its saved level is looked up by id, and its project's when it has none.
  const saved = conversationId
    ? (() => {
      const chat = items.resolvePreference(partition, { conversationId });
      const project = chat.source === 'none' && projectId ? items.preference(partition, 'project', projectId) : null;
      return project
        ? { level: project.level, source: 'project' as const, conversationId, projectId, agentId: null, mcpServers: project.mcpServers }
        : { ...chat, projectId: chat.projectId ?? projectId };
    })()
    : projectId && items.preference(partition, 'project', projectId)
      ? (() => {
        const project = items.preference(partition, 'project', projectId)!;
        return { level: project.level, source: 'project' as const, conversationId: null, projectId, agentId: null, mcpServers: project.mcpServers };
      })()
      : items.resolvePreference(partition, { conversationId: null, agentId });
  const workspace = named.includes(WORKSPACE_PLACEHOLDER) ? workspaceFor(store, partition, text(context.workspace), conversationId, agentId) : named;
  const jobId = typeof given.jobId === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(given.jobId) ? given.jobId : newId();
  return {
    jobId,
    runId,
    nodeId,
    status: 'queued',
    settings: {
      agent,
      model: text(settings.model),
      workspace,
      maxLevel,
      timeLimitMinutes: minutes,
      ...(text(settings.outputKey) && { outputKey: text(settings.outputKey)! }),
      stepName: text(settings.stepName),
      agentName: text(settings.agentName),
    },
    prompt,
    preferences: cappedPreference(saved, maxLevel, serversFrom(sources, partition, saved.mcpServers)),
  };
}

/**
 * The coding port over the Mac's own job queue: the job loop takes what is queued here, as it takes
 * the local orchestrator's. A job's level and servers are read from `items` (loaded first), the job
 * records from the Build store.
 */
export function localCodingPort(deps: { jobs: LocalJobApi; store: BuildStore; items?: ItemSource; connectors?: Pick<HeldConnectors, 'held'>; stopJob(jobId: string): void; newId?: () => string }): CodingPort {
  const { jobs, store } = deps;
  const owned = (partition: string, jobId: string) => !!store.job(partition, jobId);
  return {
    async start(partition, body) {
      await deps.items?.load(partition);
      const job = jobFrom(body, partition, { store, ...(deps.items && { items: deps.items }), connectors: deps.connectors }, deps.newId);
      if (!job) return { status: 400, code: 'INVALID_INPUT' };
      if (jobs.knows(job.jobId)) return { status: 409, code: 'CODING_JOB_EXISTS' };
      const { instructionId, instructionVersion } = body as { instructionId?: unknown; instructionVersion?: unknown };
      if (text(instructionId)) {
        const instructions = await (deps.items ?? storeItems(store)).instruction(partition, text(instructionId)!, text(instructionVersion) ?? '');
        // Never without the instruction the person picked.
        if (!instructions) return { status: 404, code: 'INSTRUCTION_NOT_FOUND' };
        job.instructions = instructions;
      }
      jobs.enqueue(partition, job);
      return { jobId: job.jobId };
    },
    get(partition, jobId) {
      const record = store.job(partition, jobId);
      return record ? { record, diff: store.jobDiff(partition, jobId) } : null;
    },
    events(partition, jobId, fromSeq) {
      if (!owned(partition, jobId)) return null;
      return store.jobEvents(partition, jobId, fromSeq).map(({ seq, event }) => ({ seq, event }));
    },
    ended(partition, jobId): PortJobEnd | null {
      const record = store.job(partition, jobId);
      if (!record || !ENDED.has(record.status)) return null;
      if (record.status === 'finished') {
        const diff = store.jobDiff(partition, jobId);
        return {
          status: 'finished',
          result: {
            finalAnswer: record.finalAnswer, exitStatus: record.exitStatus, git: record.git, filesChanged: record.filesChanged,
            diff, diffTruncated: record.diffTruncated === true, usage: record.usage,
          },
        };
      }
      const params = record.errorParams && typeof record.errorParams === 'object'
        ? Object.fromEntries(Object.entries(record.errorParams as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
        : {};
      return { status: record.status === 'stopped' ? 'stopped' : 'failed', code: record.errorCode ?? (record.status === 'stopped' ? STOPPED_CODE : 'CODING_AGENT_FAILED'), params };
    },
    questions(partition, jobId) {
      if (!owned(partition, jobId)) return [];
      return jobs.openQuestions(jobId).map((question) => ({ requestId: question.requestId, request: question.request }));
    },
    watch(jobId, listener) {
      return jobs.subscribe(jobId, () => listener());
    },
    answer(partition, jobId, body) {
      if (!owned(partition, jobId)) return false;
      const { requestId, reply, selections } = (body ?? {}) as { requestId?: unknown; reply?: unknown; selections?: unknown };
      if (typeof reply !== 'string') return false;
      return !!jobs.answer(jobId, typeof requestId === 'string' ? requestId : null, reply, Array.isArray(selections) ? selections : null);
    },
    stop(partition, jobId) {
      if (!owned(partition, jobId)) return false;
      const stopped = jobs.stop(jobId);
      deps.stopJob(jobId);
      return stopped;
    },
  };
}

/** Runs one tool of a Mac-run server: started over stdio with its secrets, called, stopped. */
export type LocalToolCall = (server: ApprovedServer, env: Record<string, string>, tool: string, args: Record<string, unknown>) => Promise<McpCallResult>;

/** What an agent's call to a Mac-run server answers when the person didn't allow its command line here (UA-681). */
function notAllowedResult(name: string, refused?: Refused): McpCallResult {
  const text = refused?.why === 'denied' ? deniedText(name, refused.until)
    : refused?.why === 'too long' ? `The command line of ${name} is too long to show, so it can't be allowed on this Mac.` : `${name} wasn't allowed to start on this Mac.`;
  return { content: [{ type: 'text', text }], isError: true };
}

/**
 * The MCP port over the partition's Mac-run servers, their secrets from the vault: from `items` (the
 * engine's item layer while it runs, loaded before each call), else the Build store. A server's
 * definition is synced from the cloud, so it starts only once the person allowed its command line
 * on this Mac (`gate`).
 */
export function localMcpPort(deps: {
  store?: BuildStore;
  items?: Pick<ItemSource, 'load' | 'localServer'>;
  secrets: SecretStore;
  env(): Promise<Record<string, string>>;
  gate: Pick<LocalServerGate, 'allow'>;
  call: LocalToolCall;
}): Pick<McpPort, 'call'> {
  const items = deps.items ?? storeItems(deps.store!);
  return {
    async call(partition, serverId, tool, args, { caller, by } = {}) {
      await items.load(partition);
      const stored = items.localServer(partition, serverId);
      if (!stored) return null;
      const server: LocalServer = { kind: 'local', id: stored.id, name: stored.name, command: stored.command, args: stored.args, secretNames: stored.secretNames };
      let why: Refused | undefined;
      const approved = await deps.gate.allow(server, 'agent', { signal: caller, by, refused: (given) => { why = given; } });
      // The person's answer may take longer than the sidecar waits: a tool nobody waits for isn't run.
      caller?.throwIfAborted();
      if (!approved) return notAllowedResult(server.name, why);
      const env = { ...(await deps.env()) };
      for (const name of stored.secretNames) {
        const value = await deps.secrets.get(stored.id, name);
        if (value === null) return { content: [{ type: 'text', text: `${name} isn't set on this Mac.` }], isError: true };
        env[name] = value;
      }
      return deps.call(approved, env, tool, args);
    },
  };
}

const VENDOR_KEY_NAMESPACES: readonly VendorKeyNamespace[] = ['llm', 'embedding', 'vectordb', 'search'];

/**
 * The keys port over the vault (UA-615): each key under `<partition>/<vendor>` in its namespace, the
 * staged one under `<partition>/<vendor>#staged`. `kept` hears every value set, for the log's scrub list.
 */
export function vaultKeysPort(vault: Secrets, kept: (value: string) => void = () => undefined): KeysPort {
  const name = (partition: string, vendor: string, staged = false) => `${partition}/${vendor}${staged ? STAGED_KEY_SUFFIX : ''}`;
  return {
    async set(namespace, partition, vendor, value, staged) {
      kept(value);
      await vault.set(namespace, name(partition, vendor, staged), value);
    },
    async promote(namespace, partition, vendor) {
      const value = await vault.get(namespace, name(partition, vendor, true));
      if (value === null) return false;
      await vault.set(namespace, name(partition, vendor), value);
      // The key is in its place: an error now would say that the one before it still is. The next one is staged over this copy.
      await vault.delete(namespace, name(partition, vendor, true)).catch(() => undefined);
      return true;
    },
    async delete(namespace, partition, vendor, staged) {
      // The staged copy first: left behind, a removed key could still be promoted.
      if (!staged) await vault.delete(namespace, name(partition, vendor, true));
      await vault.delete(namespace, name(partition, vendor, staged));
    },
    list(partition): StoredKeyName[] {
      const prefix = `${partition}/`;
      return VENDOR_KEY_NAMESPACES.flatMap((namespace) => vault.names(namespace)
        .filter((key) => key.startsWith(prefix) && !key.endsWith(STAGED_KEY_SUFFIX))
        .map((key) => ({ namespace, vendor: key.slice(prefix.length) }))
        .filter((entry) => entry.vendor && !entry.vendor.includes('/')))
        .sort((a, b) => `${a.namespace}/${a.vendor}`.localeCompare(`${b.namespace}/${b.vendor}`));
    },
  };
}
