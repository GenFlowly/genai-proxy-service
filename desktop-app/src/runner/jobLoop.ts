import fs from 'fs';
import os from 'os';
import path from 'path';
import { Adapter, AgentConnectionsForRun, AgentEvent, AgentRun, CheckResult, McpStdioServer, PERMISSION_LEVELS, PermissionLevel, RunResult } from '../adapters/types';
import { ApiReply, RunnerApi, Unreachable } from './api';
import { EventSender, heldBy, inFolder, JobEnded } from './events';
import { GitSnapshot, outcome, snapshot } from './git';
import { isJob, Job, JobMcpServer } from './job';
import { JsonFile } from './jsonFile';
import type { LocalLevelRecord } from './localLevels';
import { guardedWorkspace, judgePaths, PathScope } from './pathPolicy';
import { describeError, LogFields } from './log';
import type { AskReply, AskRequest, LeftOut } from './mcp-bridge/host';
import { type AskedBy, TooLongToShow } from './mcp-bridge/questions';
import { McpServerOption, serverKey } from './mcpServers';
import { REVIEW_MAX_TURNS, reviewPrompt } from './reviewRun';
import { folderExists, Workspaces } from './workspaces';

/** How long one long poll for the next job waits on the server (its most is 25 s). */
export const NEXT_JOB_WAIT_SEC = 25;
/** Waits between polls after the server couldn't be reached or answered with an error. */
export const POLL_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];
/** How long one poll for a question's answer waits on the server (its most is 25 s). */
export const ANSWER_WAIT_SEC = 25;
/** A question's arguments shown to the person, at most. */
const ASK_ARGS_CHARS = 300;
/** How long quitting waits for a job to stop and be reported. */
export const QUIT_WAIT_MS = 3_000;

export type Remember = 'chat' | 'project' | 'run';

/** An instruction as the run dialog shows it. */
export interface PickedInstruction {
  /** Null where the job doesn't say. */
  name: string | null;
  text: string;
}

/** The instruction the job's coding agent gets, wherever the job came from: what the run dialog shows and what the run is given are this. */
function pickedInstruction(job: Job): PickedInstruction | null {
  const { name, text } = job.instructions ?? {};
  if (typeof text !== 'string' || !text.trim()) return null;
  return { name: typeof name === 'string' && name.trim() ? name : null, text };
}

export interface ApprovalRequest {
  agentName: string | null;
  stepName: string | null;
  /** The coding agent: Claude Code, Codex or OpenCode. */
  cli: string;
  folder: string;
  /** The whole prompt: the person allows what they can read. */
  prompt: string;
  /** The instruction the coding agent gets with it, whole. */
  instruction?: PickedInstruction;
  /** The levels the step allows and the coding agent can run, lowest first. */
  levels: PermissionLevel[];
  /** What a level lets this coding agent do, where it differs from the app's own wording. */
  levelDetails?: Partial<Record<PermissionLevel, string>>;
  /** The levels at which a ticked local server's secrets can be read by the run's commands. */
  serverSecretsReadableAt?: readonly PermissionLevel[];
  /** Why the coding agent offers fewer levels than the step allows. */
  note?: string;
  suggested: PermissionLevel;
  remember: Remember[];
  /** The account's MCP servers the agent may be allowed; none ticked, but for the saved ones of a level the dialog confirms. */
  servers: McpServerOption[];
  /**
   * The level came saved in the account (a chat's or project's preference, synced from the cloud)
   * but wasn't chosen on this Mac for this folder (UA-689): the dialog is filled in with it and asks.
   */
  saved?: { level: PermissionLevel; source: string };
}

export interface Approval {
  level: PermissionLevel;
  remember: Remember;
  /** The servers ticked, of those offered. */
  servers: { kind: 'connector' | 'local'; id: string }[];
}

/**
 * The native dialogs a job may need. Each resolves null when the person cancels, and when `signal`
 * aborts: the job ended (a Stop from the server, or the app quitting) while it waited. `shown` is
 * called once the dialog is up: it may wait for another one first. One whose text is longer than a
 * dialog can show rejects with TooLongToShow.
 */
export interface JobDialogs {
  chooseFolder(request: { workspace: string; agentName: string | null; stepName: string | null }, signal?: AbortSignal): Promise<string | null>;
  approve(request: ApprovalRequest, signal?: AbortSignal, shown?: () => void): Promise<Approval | null>;
  /** Whether the coding agent may read or change this one path outside the job's folder (UA-681); null when nobody answers. */
  allowPath(request: PathRequest, signal: AbortSignal, shown?: () => void): Promise<'allow' | 'deny' | null>;
}

/** A coding agent's request for one path outside the job's folder, as this Mac's dialog shows it. */
export interface PathRequest {
  cli: string;
  tool: string;
  access: 'read' | 'write';
  path: string;
  folder: string;
  by?: AskedBy;
}

/** How long this Mac's dialog for a path outside the folder waits before the request is refused. */
export const PATH_ASK_MS = 5 * 60_000;

/** How long the run dialog waits before the job ends, so one unanswered dialog never holds the runner's next job. */
export const APPROVAL_ASK_MS = 5 * 60_000;

/**
 * What a job ends with when its run needs the person on this Mac and nobody answers, or nobody is
 * there (UA-689): no level from the cloud is carried in for them, so they open the run once here.
 */
export const APPROVAL_NEEDED_CODE = 'CODING_AGENT_APPROVAL_NEEDED';

/** What a job ends with when its run needs the person's leave and its prompt is too long to show them. */
export const PROMPT_TOO_LONG_CODE = 'CODING_AGENT_PROMPT_TOO_LONG';

/** The run dialog's note when only the MCP servers are asked: the level runs here without asking. */
export const SERVERS_ONLY_NOTE = 'It runs at this level without asking. Choose the MCP servers it may use on this Mac.';

/** What a job ends with when its folder holds the app's own data or saved credentials (the home folder, Library): no run works there. */
export const WORKSPACE_REFUSED_CODE = 'CODING_AGENT_WORKSPACE_REFUSED';

/** What the coding agent hears when a path request is refused; never the cloud's to answer. */
export const PATH_REFUSALS = {
  app: 'This run may not read or change the Unbiase Code app\'s own data.',
  credentials: 'This run may not read or change saved credentials.',
  workspace: "This run may not change the folder's git data, tool settings, hooks or CI workflows.",
  loop: "This path's links go round in a loop.",
  changed: 'This path led somewhere else by the time the person on this Mac allowed it.',
  outside: 'The person on this Mac did not allow this path outside the folder.',
} as const;

/** The context pack a run gets from the agent data folder (UA-391), with the line its record starts with. */
export interface ContextForRun {
  text: string;
  description: string;
}

/** The learned notes folder for a run (UA-396): where it is, what is there before, what the run left. */
export interface LearnedNotes<Snapshot = unknown> {
  dir(folder: string): string;
  instruction(dir: string): string;
  snapshot(dir: string): Snapshot;
  /** Checks what the run wrote: one line for the run's record, which names the notes, and how many there are; null when it wrote nothing. */
  check(dir: string, before: Snapshot, jobId: string): { text: string; kept: number; setAside: number } | null;
}

/** The Mac's own copy of a run's record, kept next to the imports (UA-396). */
export interface RunRecord {
  push(event: AgentEvent): void;
  finish(result: RunResult): void;
}

/**
 * What the MCP host is told about the run besides the job: its folder, whether it gets the recall
 * tools (UA-477), its level, and the levels at which the CLI's commands can read a local server's
 * secrets (the adapter's serverSecretsReadableAt, UA-571).
 */
export interface McpRunContext {
  folder: string;
  recallOn: boolean;
  level: PermissionLevel;
  secretsReadableAt: readonly PermissionLevel[];
}

/** A job's MCP servers, offered to its CLI for the run (mcp-bridge/host.ts). */
export interface McpRun {
  dir: string;
  servers: McpStdioServer[];
  /** The server and tool the CLI's questions go through, when the host serves them (UA-480). */
  ask?: { server: string; tool: string };
  /** Servers left out of the run, and why. */
  skipped: LeftOut[];
  close(): Promise<void>;
}

export interface JobLoopOptions {
  api: Pick<RunnerApi, 'nextJob' | 'sendEvents' | 'finish' | 'fail' | 'savePreference' | 'startJob' | 'askQuestion' | 'questionAnswer'>;
  runnerId: string;
  adapters: { get(id: string): Adapter | undefined; check(id: string, fresh?: boolean): Promise<CheckResult> };
  workspaces: Workspaces;
  dialogs: JobDialogs;
  /** The levels the person chose in the run dialog on this Mac; a saved level above Read only runs without asking only when it is one of them (UA-689). */
  localLevels: LocalLevelRecord;
  /** The app's own data folders (its profile): no run may read or change them, and no answer from the cloud lets it. */
  appDirs: readonly string[];
  /** The home folder the credential paths are in; the person's by default. */
  home?: string;
  pathAskMs?: number;
  approvalAskMs?: number;
  /**
   * Whether someone is at this Mac to answer a dialog (not idle, not locked). When nobody is, a run
   * that needs the run dialog ends at once with APPROVAL_NEEDED_CODE and a path outside the folder
   * is refused, instead of waiting. Someone is, when absent.
   */
  attended?: () => boolean;
  /** Where the running job's id is kept, so the next launch can report a job a crash cut off. */
  currentJobPath: string;
  log: (event: string, fields?: LogFields) => void;
  onJob?: (job: { job: Job; cli: string } | null) => void;
  /**
   * Sets up the job's MCP servers before its CLI starts; closed when the run ends. `signal` aborts
   * when the job ends while it asks for a secret. `ask` answers the CLI's questions to the person.
   * `run` says which folder it is and whether the recall tools go with it.
   */
  mcp?: (job: Job, signal: AbortSignal, ask: (request: AskRequest) => Promise<AskReply>, run: McpRunContext) => Promise<McpRun>;
  /** The account's MCP servers the run dialog offers, when nothing is saved. */
  serverOptions?: () => Promise<McpServerOption[]>;
  /**
   * The folder's memory and instructions for the run, within the CLI's budget, chosen for its
   * prompt; null when there are none. `recallOn` adds the header's line about search_memory.
   */
  contextPack?: (folder: string, budget: number | undefined, prompt: string, recallOn: boolean) => ContextForRun | null | Promise<ContextForRun | null>;
  /** Whether runs in a folder get the recall tools, search_memory and read_memory (UA-477); none do when absent. */
  recall?: (folder: string) => boolean;
  learned?: LearnedNotes;
  /** The Mac's record of a run; with `review`, of the review pass that followed the job's run. */
  recordRun?: (job: Job, folder: string, agent: string, review?: { prompt: string }) => RunRecord;
  /** Whether a finished run is followed by a review pass that keeps learned notes (UA-404). */
  reviewRuns?: () => boolean;
  /** The skills the run gets, the folder's first, then the global ones: each a folder with a SKILL.md. */
  skillsFor?: (folder: string) => { name: string; source: string }[];
  sleep?: (ms: number) => Promise<void>;
  waitSec?: number;
  /** What a run in a folder takes from the person's own coding agent (P-UA-57); nothing of theirs when absent. */
  agentConnections?: (agent: string, folder: string, jobId: string) => AgentConnectionsForRun | undefined;
  /** The MCP tools a run's agent loaded (P-UA-57), for the Connectors page: names only. */
  agentTools?: (agent: string, tools: string[]) => void;
}

type Ending = 'server' | 'quit' | null;

interface Current {
  job: Job;
  run: AgentRun | null;
  ending: Ending;
  /** Aborts when the job ends, so a dialog it is waiting on closes and the loop moves on. */
  ended: AbortController;
}

/** Claude Code's command tools, which only Edit files and run commands gives. */
const COMMAND_TOOLS = new Set(['Bash', 'BashOutput', 'KillShell']);
/** Claude Code's edit tools, which Read only never gives. */
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/**
 * Why a permission request for this tool is refused at this level without asking the person: the
 * level's tool list is the run's, and no answer to a question widens it (UA-465). Null when the
 * tool is within the level, so the person is asked.
 */
export function outsideLevel(toolName: string, level: PermissionLevel): string | null {
  if (level !== 'edit_and_run' && COMMAND_TOOLS.has(toolName)) return "This run's level doesn't allow commands.";
  if (level === 'read' && EDIT_TOOLS.has(toolName)) return "This run is read only: it doesn't allow edits.";
  return null;
}

/** The levels up to the step's most, and of those the ones the coding agent can run, lowest first. */
export function allowedLevels(max: PermissionLevel | null | undefined, offered?: readonly PermissionLevel[]): PermissionLevel[] {
  const top = max && PERMISSION_LEVELS.includes(max) ? PERMISSION_LEVELS.indexOf(max) : PERMISSION_LEVELS.length - 1;
  return PERMISSION_LEVELS.slice(0, top + 1).filter((level) => !offered || offered.includes(level));
}

/** The promise's value, or null as soon as `signal` aborts: a native dialog that can't be closed is left behind, not waited for. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise<T | null>((resolve, reject) => {
    const onAbort = () => resolve(null);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** Narrows the job's MCP servers to the ones the person chose on this Mac (`kind:id` keys); it never adds one. */
function keepServers(job: Job, chosen: ReadonlySet<string>): void {
  if (!job.preferences?.mcpServers?.length) return;
  job.preferences = { ...job.preferences, mcpServers: job.preferences.mcpServers.filter((server) => chosen.has(serverKey(server))) };
}

function stringParams(params: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]));
}

/** A failed run's params as they leave this Mac: the CLI itself can name the reason and its version, and only a short name of either is kept. */
function failureParams(params: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(stringParams(params)).filter(([key, value]) => (key !== 'reason' && key !== 'version') || /^[A-Za-z0-9_.-]{1,64}$/.test(value)));
}

/**
 * The runner's jobs, one at a time: it long-polls for the next one, finds the workspace's folder
 * (asking the first time), gets the permission level (asking when our app has none), runs the
 * coding agent there, streams its events, and reports the result with the git details and the
 * diff. A second job waits in the server's queue until this one ends.
 */
export class JobLoop {
  private active = false;
  private generation = 0;
  private attempt = 0;
  private current: Current | null = null;
  private readonly marker: JsonFile<{ jobId?: string }>;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: JobLoopOptions) {
    this.marker = new JsonFile(options.currentJobPath, () => ({}));
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  get running(): Job | null {
    return this.current?.job ?? null;
  }

  /** Starts taking jobs, after reporting one the last session left running. */
  start(): void {
    if (this.active) return;
    this.active = true;
    const generation = ++this.generation;
    void this.recover().then(() => this.poll(generation));
  }

  /** Stops taking new jobs; a job already running carries on. */
  pause(): void {
    this.active = false;
    this.generation++;
  }

  /**
   * The server stopped these jobs (from the heartbeat): the CLI ends within 2 s, and a dialog the
   * job still waits on (folder, run approval, a server's secret) closes, so the loop takes the next job.
   */
  stopJobs(jobIds: string[]): void {
    const current = this.current;
    if (!current || !jobIds.includes(current.job.jobId) || current.ending) return;
    this.options.log('job stopped by the server', { jobId: current.job.jobId });
    this.end(current, 'server');
  }

  private end(current: Current, ending: Exclude<Ending, null>): void {
    current.ending = ending;
    current.ended.abort();
    void current.run?.stop();
  }

  /** Quitting: stops the CLI and reports the job as stopped, waiting at most QUIT_WAIT_MS. */
  async quit(): Promise<void> {
    this.pause();
    const current = this.current;
    if (!current) return;
    if (!current.ending) this.end(current, 'quit');
    const report = (async () => {
      await current.run?.stop();
      if (current.ending === 'quit') await this.fail(current.job, 'CODING_AGENT_STOPPED', {});
    })();
    await Promise.race([report, this.sleep(QUIT_WAIT_MS)]);
  }

  private async recover(): Promise<void> {
    const { jobId } = this.marker.read();
    if (!jobId) return;
    this.options.log('reporting a job the last session left running', { jobId });
    try {
      await this.options.api.fail(this.options.runnerId, jobId, 'CODING_AGENT_DISCONNECTED', {});
    } catch {
      // The server can't be reached: the step's time limit ends that job.
    }
    this.marker.remove();
  }

  private async poll(generation: number): Promise<void> {
    while (this.active && generation === this.generation) {
      let reply;
      try {
        reply = await this.options.api.nextJob(this.options.runnerId, this.options.waitSec ?? NEXT_JOB_WAIT_SEC);
      } catch (error) {
        if (!(error instanceof Unreachable)) this.options.log('job poll error', { error: describeError(error) });
        await this.backoff();
        continue;
      }
      if (generation !== this.generation) return;
      if (reply.status === 200 && isJob(reply.body)) {
        this.attempt = 0;
        await this.runJob(reply.body);
      } else if (reply.status === 204) {
        this.attempt = 0;
      } else {
        this.options.log(`job poll: ${reply.status}`);
        await this.backoff();
      }
    }
  }

  private async backoff(): Promise<void> {
    await this.sleep(POLL_BACKOFF_MS[Math.min(this.attempt++, POLL_BACKOFF_MS.length - 1)]);
  }

  private async runJob(job: Job): Promise<void> {
    const current: Current = { job, run: null, ending: null, ended: new AbortController() };
    this.current = current;
    this.marker.write({ jobId: job.jobId });
    this.options.log('job started', { jobId: job.jobId, agent: job.settings.agent });
    try {
      await this.execute(current);
    } catch (error) {
      this.options.log('job error', { jobId: job.jobId, error: describeError(error) });
      await this.fail(job, 'CODING_AGENT_FAILED', {});
    } finally {
      this.marker.remove();
      this.current = null;
      this.options.onJob?.(null);
      this.options.log('job ended', { jobId: job.jobId });
    }
  }

  private async execute(current: Current): Promise<void> {
    const { job } = current;
    const { settings } = job;
    const adapter = this.options.adapters.get(settings.agent);
    if (!adapter) return this.fail(job, 'CODING_AGENT_CLI_MISSING', { agent: settings.agent });
    this.options.onJob?.({ job, cli: adapter.name });
    const check = await this.options.adapters.check(adapter.id, true);
    if (!check.installed) return this.fail(job, 'CODING_AGENT_CLI_MISSING', { agent: adapter.name });
    if (check.signedIn === false) return this.fail(job, 'CODING_AGENT_CLI_SIGNED_OUT', { agent: adapter.name });

    const folder = await this.folderFor(job, current.ended.signal);
    if (current.ending) return;
    if (!folder) return this.fail(job, 'CODING_AGENT_WORKSPACE_MISSING', { workspace: settings.workspace });
    if (this.guardedFolder(folder)) {
      this.options.log('workspace refused', { jobId: job.jobId, why: this.guardedFolder(folder)! });
      return this.fail(job, WORKSPACE_REFUSED_CODE, { workspace: settings.workspace });
    }

    const approved = await this.levelFor(job, adapter, folder, current.ended.signal);
    if (current.ending) return;
    if (approved === 'needed here') return this.fail(job, APPROVAL_NEEDED_CODE, {});
    if (approved === 'too long') return this.fail(job, PROMPT_TOO_LONG_CODE, {});
    if (!approved) return this.fail(job, 'CODING_AGENT_NOT_APPROVED', {});
    const { level, approval } = approved;
    const ticked = approved.servers ?? [];
    // Answered in the run dialog: the run's servers are the ones ticked there, never more than the cloud's answer has.
    const tickedKeys = new Set(ticked.map(serverKey));
    if (approved.servers) keepServers(job, tickedKeys);
    try {
      const started = await this.options.api.startJob(this.options.runnerId, job.jobId, {
        folder,
        agentVersion: check.version,
        model: settings.model ?? undefined,
        level,
        approval,
        ...(ticked.length && { mcpServers: ticked }),
      });
      const allowed = (started.body as { mcpServers?: JobMcpServer[] } | null)?.mcpServers;
      if (ticked.length && started.status === 200 && Array.isArray(allowed)) {
        job.preferences = { level, source: 'dialog', ...job.preferences, mcpServers: allowed.filter((server) => tickedKeys.has(serverKey(server))) };
      } else if (ticked.length) {
        this.options.log('mcp servers not allowed', { jobId: job.jobId, status: started.status });
      }
    } catch {
      this.options.log('job start not recorded', { jobId: job.jobId });
    }

    const before = await snapshot(folder);
    const sender = new EventSender({ send: (events) => this.options.api.sendEvents(this.options.runnerId, job.jobId, events) });
    const ended = (error: unknown) => {
      if (!(error instanceof JobEnded) || current.ending) return;
      this.end(current, 'server');
    };
    const recallOn = this.recallFor(job, folder);
    const learnedDir = level !== 'read' && this.options.learned ? this.options.learned.dir(folder) : null;
    const scope: PathScope = { folder, extra: learnedDir ? [learnedDir] : [], home: this.options.home ?? os.homedir(), appDirs: this.options.appDirs };
    const mcp = await this.mcpFor(job, current.ended.signal, adapter, { folder, recallOn, level, secretsReadableAt: adapter.serverSecretsReadableAt ?? [] }, scope);
    if (current.ending) {
      await mcp?.close().catch(() => this.options.log('mcp close failed', { jobId: job.jobId }));
      return;
    }
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-run-'));
    const context = await this.contextFor(job, folder, adapter, learnedDir, runDir, job.prompt, recallOn);
    const skills = this.skillsInto(job, folder, runDir);
    const learnedBefore = learnedDir ? this.options.learned!.snapshot(learnedDir) : null;
    const record = this.recordFor(job, folder, adapter.name);
    const happened: AgentEvent[] = [];
    const ours = new Set((mcp?.servers ?? []).map((server) => server.name));
    const push = (raw: AgentEvent) => {
      const event = heldBy(raw, ours);
      sender.push(event);
      record?.push(event);
      happened.push(event);
    };
    let result;
    try {
      for (const left of mcp?.skipped ?? []) {
        push(left.message
          ? { type: 'message', text: left.message.text, code: left.message.code, params: left.message.params }
          : { type: 'message', text: `The MCP server ${left.name} is left out of this run: ${left.reason}.` });
      }
      if (context?.description) push({ type: 'message', text: context.description });
      if (skills) push({ type: 'message', text: `Skills from the agent data folder: ${skills.names.join(', ')}.` });
      const instructions = this.instructionsInto(job, runDir);
      const connections = this.options.agentConnections?.(adapter.id, folder, job.jobId);
      const run = await adapter.start({
        prompt: job.prompt, folder, model: settings.model ?? undefined, level,
        ...(mcp && { mcp: { dir: mcp.dir, servers: mcp.servers } }),
        ...(mcp?.ask && { ask: mcp.ask }),
        ...(instructions && { instructions }),
        ...(context && { context: { dir: context.dir, file: context.file, text: context.text } }),
        ...(learnedDir && { learnedDir }),
        ...(skills && { skills }),
        ...(connections && { agentConnections: connections }),
        ...(this.options.agentTools && { onAgentTools: (tools: string[]) => this.options.agentTools!(adapter.id, tools) }),
      });
      current.run = run;
      if (current.ending) await run.stop();
      for await (const event of run.events) {
        push(inFolder(event, folder));
        sender.flush().catch(ended);
      }
      result = await run.result;
    } finally {
      // The CLI's MCP setup, the sockets and the local servers go with the run, however it ended.
      await mcp?.close().catch(() => this.options.log('mcp close failed', { jobId: job.jobId }));
      fs.rmSync(runDir, { recursive: true, force: true });
    }
    if (learnedDir && learnedBefore !== null) {
      try {
        const said = this.options.learned!.check(learnedDir, learnedBefore, job.jobId);
        if (said) push({ type: 'message', text: said.text });
      } catch (error) {
        this.options.log('learned notes check failed', { jobId: job.jobId, error: describeError(error) });
      }
    }
    try {
      record?.finish(result);
    } catch (error) {
      this.options.log('run record failed', { jobId: job.jobId, error: describeError(error) });
    }
    await sender.flush().catch(ended);
    await this.report(current, result, folder, before);
    await this.review(current, adapter, folder, settings.model ?? undefined, result, happened);
  }

  /**
   * The review pass (UA-404), when it is on: after a finished run, the same CLI reads the folder and
   * what happened and keeps notes in the learned folder, which is the only place it may write. Its
   * record goes next to the run's. The server hears nothing of it; it is the Mac's own.
   */
  private async review(current: Current, adapter: Adapter, folder: string, model: string | undefined, result: RunResult, happened: AgentEvent[]): Promise<void> {
    const { job } = current;
    if (!this.options.reviewRuns?.() || !this.options.learned || current.ending || result.status !== 'finished') return;
    if (!adapter.reviews) return this.options.log('review skipped', { jobId: job.jobId, agent: adapter.id, reason: 'no learned folder for this CLI' });
    const learnedDir = this.options.learned.dir(folder);
    const prompt = reviewPrompt({ task: job.prompt, result, events: happened });
    const record = this.recordFor(job, folder, adapter.name, { prompt });
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-review-'));
    const context = await this.contextFor(job, folder, adapter, learnedDir, runDir, prompt, false);
    const before = this.options.learned.snapshot(learnedDir);
    this.options.log('review started', { jobId: job.jobId, agent: adapter.id });
    try {
      const run = await adapter.start({
        prompt, folder, model, level: 'read', review: true, learnedDir, maxTurns: REVIEW_MAX_TURNS,
        ...(context && { context: { dir: context.dir, file: context.file, text: context.text } }),
      });
      current.run = run;
      if (current.ending) await run.stop();
      for await (const event of run.events) record?.push(inFolder(event, folder));
      const outcome = await run.result;
      let notes: ReturnType<LearnedNotes['check']> = null;
      try {
        notes = this.options.learned.check(learnedDir, before, `${job.jobId}-review`);
      } catch (error) {
        this.options.log('learned notes check failed', { jobId: job.jobId, error: describeError(error) });
      }
      if (notes) record?.push({ type: 'message', text: notes.text });
      record?.finish(outcome);
      this.options.log('review finished', { jobId: job.jobId, status: outcome.status, notesKept: notes?.kept ?? 0, notesSetAside: notes?.setAside ?? 0 });
    } catch (error) {
      this.options.log('review failed', { jobId: job.jobId, error: describeError(error) });
    } finally {
      fs.rmSync(runDir, { recursive: true, force: true });
    }
  }

  /** The workspace's folder on this Mac: asked for the first time, then remembered. */
  private async folderFor(job: Job, signal: AbortSignal): Promise<string | null> {
    const { workspace } = job.settings;
    const known = this.options.workspaces.folder(workspace);
    if (known) return folderExists(known) ? known : null;
    const chosen = await untilAborted(this.options.dialogs.chooseFolder({ workspace, agentName: job.settings.agentName ?? null, stepName: job.settings.stepName ?? null }, signal), signal);
    if (!chosen || !folderExists(chosen)) return null;
    // A folder that holds the app's data or saved credentials is never kept as a workspace: the run refuses it.
    if (this.guardedFolder(chosen)) return chosen;
    this.options.workspaces.set(workspace, chosen);
    this.options.log('workspace folder chosen', { workspace });
    return chosen;
  }

  /**
   * The level our app resolved, kept within the step's most. It runs without asking at Read only,
   * or when the person chose at least that level for the chat or project in this folder on this
   * Mac (UA-689): a level saved in the account is synced from the cloud and never widens a run on
   * its own. Otherwise the person picks one, the dialog filled in with the saved level and its
   * servers when there is one; a remembered answer is kept on this Mac and saved in our app.
   */
  private async levelFor(job: Job, adapter: Adapter, folder: string, signal: AbortSignal):
    Promise<{ level: PermissionLevel; approval: object; servers?: Approval['servers'] } | 'needed here' | 'too long' | null> {
    const stepLevels = allowedLevels(job.settings.maxLevel);
    const levels = allowedLevels(job.settings.maxLevel, adapter.levels);
    if (!levels.length) return null;
    const resolved = job.preferences?.level;
    let saved: { level: PermissionLevel; source: string } | null = null;
    // A saved level chosen here whose servers weren't (Read only, or a choice kept before servers were): the dialog asks for those.
    let serversUnchosen = false;
    const attended = !this.options.attended || this.options.attended();
    if (resolved && PERMISSION_LEVELS.includes(resolved)) {
      const level = levels.includes(resolved) ? resolved : levels[levels.length - 1];
      const approval = { source: job.preferences?.source ?? 'saved', ...(level !== resolved && { cappedFrom: resolved }) };
      if (level === 'read' || this.options.localLevels.allows(folder, job.preferences, level)) {
        // Without the dialog, the run's servers are those the person ticked here for this chat or project, of the ones the cloud sends.
        const chosen = this.options.localLevels.servers(folder, job.preferences);
        if (chosen !== null || !job.preferences?.mcpServers?.length || !attended) {
          if (chosen === null && job.preferences?.mcpServers?.length) this.options.log('servers not chosen on this Mac, left out', { jobId: job.jobId });
          keepServers(job, new Set(chosen ?? []));
          return { level, approval };
        }
        serversUnchosen = true;
      }
      saved = { level, source: job.preferences?.source ?? 'saved' };
      if (!serversUnchosen) this.options.log('saved level not chosen on this Mac', { jobId: job.jobId, level, source: saved.source });
    }
    if (!attended) {
      this.options.log('run dialog needed, nobody at this Mac', { jobId: job.jobId });
      return 'needed here';
    }
    const remember: Remember[] = [
      ...(job.preferences?.conversationId ? (['chat'] as const) : []),
      ...(job.preferences?.projectId ? (['project'] as const) : []),
      'run',
    ];
    // A saved level's servers are the preference's own, offered ticked: the answer can only narrow them.
    const carried = saved ? (job.preferences?.mcpServers ?? []) : [];
    const servers = saved
      ? carried.map((server): McpServerOption => ({ kind: server.kind, id: server.id, name: server.name, ticked: true, ...(server.kind === 'local' && server.secretNames.length > 0 && { hasSecrets: true }) }))
      : await untilAborted((this.options.serverOptions?.() ?? Promise.resolve([])).catch((): McpServerOption[] => []), signal) ?? [];
    if (signal.aborted) return null;
    const asking = new AbortController();
    const onEnd = () => asking.abort();
    signal.addEventListener('abort', onEnd, { once: true });
    const instruction = pickedInstruction(job);
    let timedOut = false;
    let tooLong = false;
    let timer: NodeJS.Timeout | undefined;
    const shown = () => {
      timer ??= setTimeout(() => {
        timedOut = true;
        asking.abort();
      }, this.options.approvalAskMs ?? APPROVAL_ASK_MS);
    };
    const answer = await untilAborted(this.options.dialogs.approve({
      agentName: job.settings.agentName ?? null,
      stepName: job.settings.stepName ?? null,
      cli: adapter.name,
      folder,
      prompt: job.prompt,
      ...(instruction && { instruction }),
      ...(serversUnchosen && saved ? { levels: [saved.level], suggested: saved.level, note: SERVERS_ONLY_NOTE } : {
        levels,
        ...(levels.length < stepLevels.length && adapter.levelsNote && { note: adapter.levelsNote }),
        // The lowest level: a level saved in the account is said in the dialog, not chosen in it.
        suggested: levels[0],
        ...(saved && { saved }),
      }),
      ...(adapter.levelDetails && { levelDetails: adapter.levelDetails }),
      ...(adapter.serverSecretsReadableAt && { serverSecretsReadableAt: adapter.serverSecretsReadableAt }),
      remember,
      servers,
    }, asking.signal, shown).catch((error: unknown) => {
      if (!(error instanceof TooLongToShow)) throw error;
      tooLong = true;
      return null;
    }), asking.signal).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onEnd);
    });
    if (tooLong) {
      this.options.log('prompt too long to show', { jobId: job.jobId, characters: job.prompt.length + (instruction?.text.length ?? 0) });
      return 'too long';
    }
    if (timedOut && !signal.aborted) {
      this.options.log('run dialog not answered in time', { jobId: job.jobId });
      return 'needed here';
    }
    if (!answer || !levels.includes(answer.level) || (serversUnchosen && answer.level !== saved?.level)) return null;
    const id = answer.remember === 'chat' ? job.preferences?.conversationId : answer.remember === 'project' ? job.preferences?.projectId : null;
    if (id && answer.remember !== 'run') {
      try {
        this.options.localLevels.remember(folder, answer.remember, id, answer.level, answer.servers.map(serverKey));
      } catch (error) {
        this.options.log('level not kept on this Mac', { scope: answer.remember, error: describeError(error) });
      }
      try {
        const saved = await this.options.api.savePreference(answer.remember, id, answer.level, answer.servers);
        this.options.log('preference saved', { scope: answer.remember, status: saved.status });
      } catch {
        this.options.log('preference not saved', { scope: answer.remember });
      }
    }
    if (saved) {
      const kept = new Set(answer.servers.map(serverKey));
      job.preferences = { ...job.preferences!, mcpServers: carried.filter((server) => kept.has(serverKey(server))) };
      return { level: answer.level, approval: { source: 'dialog', remember: answer.remember } };
    }
    return { level: answer.level, approval: { source: 'dialog', remember: answer.remember }, servers: answer.servers };
  }

  /**
   * The context pack, and at the levels that may write, the note about keeping learned notes, in a
   * folder of the run's own; null when there is nothing to give or it can't be built.
   */
  private async contextFor(job: Job, folder: string, adapter: Adapter, learnedDir: string | null, dir: string, prompt: string, recallOn: boolean): Promise<(ContextForRun & { dir: string; file: string }) | null> {
    try {
      const pack = (await this.options.contextPack?.(folder, adapter.contextBudget, prompt, recallOn)) ?? null;
      const learned = learnedDir ? this.options.learned!.instruction(learnedDir) : null;
      if (!pack && !learned) return null;
      const text = [pack?.text.trimEnd(), learned].filter(Boolean).join('\n\n') + '\n';
      const file = path.join(dir, 'context.md');
      fs.writeFileSync(file, text, { mode: 0o600 });
      this.options.log('context pack written', { jobId: job.jobId, characters: text.length, learned: !!learned });
      return { text, description: pack?.description ?? '', dir, file };
    } catch (error) {
      this.options.log('context pack failed', { jobId: job.jobId, error: describeError(error) });
      return null;
    }
  }

  /**
   * The instruction the job was picked with, written to the run's own folder for the adapter to
   * hand over ahead of the context pack (design rule 30); null when it has none. A write that fails
   * fails the job rather than run it without. Its text is never logged.
   */
  private instructionsInto(job: Job, dir: string): { dir: string; file: string; text: string } | null {
    const text = pickedInstruction(job)?.text;
    if (!text) return null;
    const file = path.join(dir, 'instructions.md');
    fs.writeFileSync(file, text, { mode: 0o600 });
    this.options.log('instructions written', { jobId: job.jobId, instructionId: job.instructions!.id, version: job.instructions!.version, characters: text.length });
    return { dir, file, text };
  }

  /** The run's skills, copied into the run folder in a plugin layout, so a run can't change the store's copy. */
  private skillsInto(job: Job, folder: string, runDir: string): { dir: string; names: string[] } | null {
    try {
      const found = this.options.skillsFor?.(folder) ?? [];
      if (!found.length) return null;
      const dir = path.join(runDir, 'plugin', 'skills');
      const names: string[] = [];
      for (const skill of found) {
        if (names.includes(skill.name) || !/^[A-Za-z0-9][\w.-]{0,63}$/.test(skill.name)) continue;
        fs.cpSync(skill.source, path.join(dir, skill.name), { recursive: true, dereference: false, filter: (source) => !fs.lstatSync(source).isSymbolicLink() });
        names.push(skill.name);
      }
      return names.length ? { dir, names } : null;
    } catch (error) {
      this.options.log('skills not copied', { jobId: job.jobId, error: describeError(error) });
      return null;
    }
  }

  /** The Mac's copy of the run's record, or null when it can't be started. */
  private recordFor(job: Job, folder: string, agent: string, review?: { prompt: string }): RunRecord | null {
    if (!this.options.recordRun) return null;
    try {
      return this.options.recordRun(job, folder, agent, review);
    } catch (error) {
      this.options.log('run record not started', { jobId: job.jobId, error: describeError(error) });
      return null;
    }
  }

  /** Whether this run gets the recall tools: the folder's switch, read through the app; off when it can't be read. */
  private recallFor(job: Job, folder: string): boolean {
    try {
      return this.options.recall?.(folder) ?? false;
    } catch (error) {
      this.options.log('recall setting not read', { jobId: job.jobId, error: describeError(error) });
      return false;
    }
  }

  /** The job's MCP servers and the ask tool for its run, or null when they couldn't be set up. */
  private async mcpFor(job: Job, signal: AbortSignal, adapter: Adapter, run: McpRunContext, scope: PathScope): Promise<McpRun | null> {
    if (!this.options.mcp) return null;
    try {
      return await this.options.mcp(job, signal, this.asker(job, signal, adapter.name, run.level, scope), run);
    } catch (error) {
      this.options.log('mcp setup failed', { jobId: job.jobId, error: describeError(error) });
      return null;
    }
  }

  /**
   * Answers the CLI's prompt-tool calls (UA-480). An AskUserQuestion is put to the person one
   * question at a time, in the chat; the replies go back as the tool's answers. Any other tool is
   * asked about with Allow / Deny. No answer, because the job ended, is a refusal.
   */
  private asker(job: Job, signal: AbortSignal, cli: string, level: PermissionLevel, scope: PathScope): (request: AskRequest) => Promise<AskReply> {
    const unanswered: AskReply = { behavior: 'deny', message: "The person didn't answer." };
    return async (request) => {
      const id = request.toolUseId || `ask_${Date.now()}`;
      // A tool the level doesn't give is refused before anyone is asked: an Allow can't widen the run (UA-465).
      const outside = outsideLevel(request.toolName, level);
      if (outside) {
        this.options.log('permission refused by level', { jobId: job.jobId, tool: request.toolName, level });
        return { behavior: 'deny', message: outside };
      }
      const byPath = this.byPath(job, signal, cli, request, scope);
      if (byPath) return byPath;
      if (request.toolName === 'AskUserQuestion') {
        const questions = (Array.isArray(request.input.questions) ? request.input.questions : []) as Record<string, unknown>[];
        const answers: Record<string, string> = {};
        for (const [index, question] of questions.entries()) {
          const prompt = typeof question.question === 'string' ? question.question : '';
          const answer = await this.askPerson(job, signal, {
            type: 'coding_question', request_id: `${id}:${index}`, prompt, tool: request.toolName,
            ...(typeof question.header === 'string' && { header: question.header }),
            ...(Array.isArray(question.options) && { options: question.options }),
            multiSelect: question.multiSelect === true,
          });
          if (!answer) return unanswered;
          answers[prompt] = answer.selections?.length ? answer.selections.join(', ') : answer.reply;
        }
        return { behavior: 'allow', updatedInput: { ...request.input, answers } };
      }
      const args = JSON.stringify(request.input);
      const answer = await this.askPerson(job, signal, {
        type: 'coding_question', request_id: id, tool: request.toolName, input: request.input,
        prompt: `${cli} wants to use ${request.toolName}: ${args.length > ASK_ARGS_CHARS ? `${args.slice(0, ASK_ARGS_CHARS)}…` : args}`,
        options: [{ label: 'Allow' }, { label: 'Deny' }],
      });
      if (!answer) return unanswered;
      // Judged again on the answer: a link put in the path's place while the person was asked is judged where it now leads.
      if (answer.reply.trim().toLowerCase() === 'allow') return (await this.byPath(job, signal, cli, request, scope)) ?? { behavior: 'allow' };
      return { behavior: 'deny', message: answer.reply.trim().toLowerCase() === 'deny' ? 'The person said no.' : answer.reply };
    };
  }

  /**
   * Where a file tool's request goes by its paths, or null when the cloud's question decides it (a
   * path inside the folder, or no file tool): a file outside the folder is this Mac's to allow,
   * never the cloud's; the app's data and credentials no one's (UA-681).
   */
  private byPath(job: Job, signal: AbortSignal, cli: string, request: AskRequest, scope: PathScope): Promise<AskReply> | null {
    const paths = judgePaths(request, scope);
    if (paths?.kind === 'refused') {
      this.options.log('permission refused by path', { jobId: job.jobId, tool: request.toolName, why: paths.why });
      return Promise.resolve({ behavior: 'deny', message: PATH_REFUSALS[paths.why] });
    }
    if (paths?.kind === 'outside') {
      const asked: PathRequest = { cli, tool: request.toolName, access: paths.access, path: paths.path, folder: scope.folder, by: { agentName: job.settings.agentName ?? null, stepName: job.settings.stepName ?? null } };
      return this.askPathHere(job, signal, asked).then((reply) => (reply.behavior === 'allow' ? this.stillAllowed(job, signal, cli, request, scope, asked) : reply));
    }
    return null;
  }

  /**
   * An Allow on this Mac holds for the path the dialog showed: judged again on the answer, a link
   * put in its place while the dialog was open is refused when it now leads to what no run may
   * reach, asked about anew when it leads elsewhere outside the folder, and refused when it now
   * leads into the folder, which the person was never asked about.
   */
  private async stillAllowed(job: Job, signal: AbortSignal, cli: string, request: AskRequest, scope: PathScope, asked: PathRequest): Promise<AskReply> {
    const now = judgePaths(request, scope);
    if (now?.kind === 'outside' && now.path === asked.path && now.access === asked.access) return { behavior: 'allow' };
    this.options.log('path changed while asked', { jobId: job.jobId, tool: request.toolName, now: now?.kind ?? 'none' });
    const again = now?.kind === 'outside' || now?.kind === 'refused' ? await this.byPath(job, signal, cli, request, scope) : null;
    return again ?? { behavior: 'deny', message: PATH_REFUSALS.changed };
  }

  /** Why a folder can't be a run's: it holds, or is inside, the app's own data or saved credentials; null when neither. */
  private guardedFolder(folder: string): 'app' | 'credentials' | null {
    return guardedWorkspace(folder, { home: this.options.home ?? os.homedir(), appDirs: this.options.appDirs });
  }

  /** Asks on this Mac about one path outside the folder; no answer within PATH_ASK_MS, or the job ending, is a refusal. */
  private async askPathHere(job: Job, signal: AbortSignal, request: PathRequest): Promise<AskReply> {
    if (this.options.attended && !this.options.attended()) {
      this.options.log('path outside the folder', { jobId: job.jobId, tool: request.tool, access: request.access, answer: 'nobody here' });
      return { behavior: 'deny', message: PATH_REFUSALS.outside };
    }
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    let timer: NodeJS.Timeout | undefined;
    const shown = () => { timer ??= setTimeout(() => controller.abort(), this.options.pathAskMs ?? PATH_ASK_MS); };
    try {
      const answer = await untilAborted(this.options.dialogs.allowPath(request, controller.signal, shown).catch(() => null), controller.signal);
      this.options.log('path outside the folder', { jobId: job.jobId, tool: request.tool, access: request.access, answer: answer ?? 'none' });
      return answer === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: PATH_REFUSALS.outside };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** Puts one question to the person through the server and waits for the reply; null when the job ends first, or the server won't take it. */
  private async askPerson(job: Job, signal: AbortSignal, request: object): Promise<{ reply: string; selections?: string[] } | null> {
    const { runnerId } = this.options;
    let asked: ApiReply;
    try {
      asked = await this.options.api.askQuestion(runnerId, job.jobId, request);
    } catch {
      this.options.log('question not asked', { jobId: job.jobId, reason: 'unreachable' });
      return null;
    }
    const questionId = (asked.body as { questionId?: unknown } | null)?.questionId;
    if (asked.status !== 200 || typeof questionId !== 'string') {
      this.options.log('question not asked', { jobId: job.jobId, status: asked.status });
      return null;
    }
    this.options.log('question asked', { jobId: job.jobId, questionId });
    let attempt = 0;
    while (!signal.aborted) {
      let reply: ApiReply | null;
      try {
        reply = await untilAborted(this.options.api.questionAnswer(runnerId, job.jobId, questionId, ANSWER_WAIT_SEC), signal);
      } catch {
        await this.sleep(POLL_BACKOFF_MS[Math.min(attempt++, POLL_BACKOFF_MS.length - 1)]);
        continue;
      }
      if (reply === null) break;
      if (reply.status === 204) continue;
      if (reply.status === 200) {
        const body = (reply.body ?? {}) as { reply?: unknown; selections?: unknown };
        const selections = Array.isArray(body.selections) ? body.selections.filter((s): s is string => typeof s === 'string') : undefined;
        const text = typeof body.reply === 'string' ? body.reply : selections?.join(', ') ?? '';
        this.options.log('question answered', { jobId: job.jobId, questionId });
        return { reply: text, ...(selections?.length && { selections }) };
      }
      this.options.log('question withdrawn', { jobId: job.jobId, questionId, status: reply.status });
      return null;
    }
    this.options.log('question dropped', { jobId: job.jobId, questionId });
    return null;
  }

  private async report(current: Current, result: RunResult, folder: string, before: GitSnapshot): Promise<void> {
    const { job } = current;
    if (current.ending === 'server') return;
    if (current.ending === 'quit' || result.status === 'stopped') {
      if (current.ending !== 'quit') await this.fail(job, 'CODING_AGENT_STOPPED', {});
      return;
    }
    if (result.status === 'failed') {
      return this.fail(job, result.error?.code ?? 'CODING_AGENT_FAILED', failureParams(result.error?.params ?? {}));
    }
    const git = await outcome(folder, before);
    const reply = await this.options.api.finish(this.options.runnerId, job.jobId, {
      finalAnswer: result.finalAnswer ?? '',
      exitStatus: result.exitCode,
      ...git,
      ...(result.usage && { usage: result.usage }),
    }).catch((error: Error) => ({ status: 0, body: error.message }));
    this.options.log('job finished', { jobId: job.jobId, status: reply.status, files: git.filesChanged.length });
  }

  private async fail(job: Job, code: string, params: Record<string, string>): Promise<void> {
    this.options.log('job failed', { jobId: job.jobId, code });
    try {
      await this.options.api.fail(this.options.runnerId, job.jobId, code, params);
    } catch {
      // The server can't be reached: the step's time limit ends the job.
    }
  }
}
