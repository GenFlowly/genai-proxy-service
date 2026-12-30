import crypto from 'crypto';
import { PERMISSION_LEVELS, type PermissionLevel } from '../../adapters/types';
import type { HeldConnectors } from '../../connectors/held';
import type { Job, JobMcpServer } from '../../runner/job';
import { LocalJobApi, STOPPED_CODE, type FinishResult, type JobSignal } from '../../runner/localJobApi';
import type { BuildStore, JobQuestion, McpServerRef, Partition } from '../../store/buildStore';
import { forward, needsServer, refuseServerNeed } from '../handlers/agentNeeds';
import { CODING_AGENT_NODE_TYPE, type AgentSpec } from '../handlers/agents';
import { fetchInstruction, pickInstruction, type PickedInstruction } from '../handlers/instructions';
import type { ServerGet } from '../forward';
import { bodyOf, isString, refuse } from '../handlers/replies';
import type { FacadeRequest, HostIdentity } from '../types';
import { ActivityEvent, CodingStepPlan, CodingTurnLog, persistedActivity } from './activity';
import { REPLY_NOT_SAVED, RUNNER_CODES, turnError, type TurnError } from './messages';
import { DoneStatus, errFrame, StreamTimers, TurnStream } from './stream';
import { renderTemplate, type TemplateState } from './template';
import { describeError } from '../../runner/log';

/** coding_agent.DEFAULT_TIME_LIMIT_MINUTES and MAX_TIME_LIMIT_MINUTES */
export const DEFAULT_TIME_LIMIT_MINUTES = 30;
export const MAX_TIME_LIMIT_MINUTES = 60;
/** coding_agent.DEFAULT_OUTPUT_KEY */
export const DEFAULT_OUTPUT_KEY = 'coding_result';
/** llm_node._DIRECT_OUTPUT_KEYS: an output key that is a state field of its own, not scratch. */
const DIRECT_OUTPUT_KEYS = new Set(['generated_response', 'rewritten_query', 'ranked_results']);
/** Where an agent's edges end. */
const END_NODE = '__end__';

export interface OrchestratorOptions {
  store: BuildStore;
  agents: { get(partition: Partition, graphId: string): AgentSpec | null };
  jobs: LocalJobApi;
  /** Ends the CLI of a job the loop is running (JobLoop.stopJobs): Stop, or the time limit. */
  stopJob: (jobId: string) => void;
  /**
   * The sync engine's pull before a local turn on a conversation the server has run turns of
   * (SyncEngine.pullBeforeTurn), called while signed in; without it the turn starts at once.
   */
  pullBeforeTurn?: (conversationId: string) => Promise<void>;
  /** Our API, with the account's token, for what a signed-in turn needs and the store lacks: a picked instruction's version. */
  server?: ServerGet;
  /** The connectors this Mac holds (P-UA-41): a run calls them from the app, so they need no account. */
  connectors?: HeldConnectors;
  now?: () => Date;
  newId?: () => string;
  timers?: StreamTimers;
  keepAliveMs?: number;
  /** How long a step's time limit is in milliseconds; a minute per minute unless a test shortens it. */
  timeLimitMs?: (minutes: number) => number;
  log?: (event: string, fields?: Record<string, string | number | boolean | null | undefined>) => void;
}

/** The generate request's fields the local turn reads (GenerateTextStreamRequest.kt). */
interface GenerateBody {
  aiConfig: { aiVendor: string; model?: string | null };
  /** The instruction picked for the turn and its version; a blank id is none, a blank version v1. */
  prompt: { prompt: string; attachments?: unknown[]; instructionId?: string | null; instructionVersion?: string | number | null };
  conversationId?: string | null;
  agentId?: string | null;
  projectId?: string | null;
  generationId?: string | null;
  client?: string;
  testRun?: boolean;
  /** The Mac web build's folder pick for the turn, when the composer offers one: the bundled agents' workspace. */
  workspace?: string | null;
}

interface Turn {
  runId: string;
  partition: Partition;
  identity: HostIdentity;
  conversationId: string | null;
  responseMessageId: string;
  generationId: string | null;
  prompt: string;
  vendor: string;
  model: string | null;
  stream: TurnStream;
  log: CodingTurnLog;
  events: ActivityEvent[];
  jobId: string | null;
  cancelled: boolean;
  startedAt: number;
}

type StepOutcome =
  | { status: 'finished'; result: FinishResult }
  | { status: 'failed' | 'stopped'; code: string; params: Record<string, string> }
  | { status: 'timeout' };

/** The resolved coding preference (BuildStore.resolvePreference). */
type Preference = ReturnType<BuildStore['resolvePreference']>;

interface CodingStep {
  node: AgentSpec['nodes'][number];
  config: Record<string, unknown>;
}

/** The step's time limit in minutes (coding_agent.time_limit_minutes): 30 by default, 1 to 60. */
export function timeLimitMinutes(config: Record<string, unknown>): number {
  const raw = config.time_limit_minutes;
  const parsed = typeof raw === 'number' ? Math.trunc(raw) : typeof raw === 'string' && raw.trim() ? Number.parseInt(raw, 10) : NaN;
  const minutes = Number.isFinite(parsed) && parsed !== 0 ? parsed : DEFAULT_TIME_LIMIT_MINUTES;
  return Math.max(1, Math.min(MAX_TIME_LIMIT_MINUTES, minutes));
}

/** The same id every time the step's nth run executes (coding_agent.job_id_for). */
export function jobIdFor(runId: string, nodeId: string, runNumber: number): string {
  return `job_${crypto.createHash('sha256').update(`${runId}|${nodeId}|${runNumber}`).digest('hex').slice(0, 32)}`;
}

/**
 * The level a job carries (coding_jobs.capped_preference): the resolved preference, capped by the
 * step's maximum; a capped level says it came from the step. With no level the Mac app asks.
 */
export function cappedPreference(
  preference: { level: string | null; source: string; conversationId: string | null; projectId: string | null; agentId: string | null },
  maxLevel: unknown,
  mcpServers: JobMcpServer[],
): NonNullable<Job['preferences']> {
  let level = preference.level && PERMISSION_LEVELS.includes(preference.level as PermissionLevel) ? (preference.level as PermissionLevel) : null;
  let source = level ? preference.source : 'none';
  if (level && typeof maxLevel === 'string' && PERMISSION_LEVELS.includes(maxLevel as PermissionLevel)
    && PERMISSION_LEVELS.indexOf(level) > PERMISSION_LEVELS.indexOf(maxLevel as PermissionLevel)) {
    level = maxLevel as PermissionLevel;
    source = 'step';
  }
  return { level, source, conversationId: preference.conversationId, projectId: preference.projectId, agentId: preference.agentId, mcpServers };
}

/** The agent's main path: the nodes from its entry point along the first edge out of each, to the end. */
export function mainPath(agent: AgentSpec): AgentSpec['nodes'] {
  let edges: { from?: unknown; to?: unknown }[] = [];
  try {
    const parsed = JSON.parse(agent.edges) as { edges?: unknown };
    if (Array.isArray(parsed?.edges)) edges = parsed.edges as { from?: unknown; to?: unknown }[];
  } catch {
    edges = [];
  }
  const path: AgentSpec['nodes'] = [];
  const seen = new Set<string>();
  let at: string | undefined = agent.entryPoint;
  while (at && at !== END_NODE && !seen.has(at)) {
    seen.add(at);
    const node = agent.nodes.find((n) => n.nodeId === at);
    if (!node) break;
    path.push(node);
    at = edges.find((e) => e.from === at && typeof e.to === 'string')?.to as string | undefined;
  }
  return path;
}

function parseConfig(node: AgentSpec['nodes'][number]): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(node.config || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * The server's part in a coding-only turn, done on the Mac (UA-453, design rules 14-16 and "How a
 * turn goes"): the generate stream route for a Code agent whose steps are all Coding agent steps.
 * It resolves or creates the conversation, writes the user message, renders each step's prompt as
 * the retrieval server does, builds the job in the server's shape and hands it to the local job
 * API for the job loop; the runner's events come back as the proxy's frames, the activity log
 * built as the server's recorder builds a coding step, and the assistant message is written at
 * the end with the log. Questions park the stream as an `ai` frame and are answered on the run's
 * resume route; Stop and the time limit end the job; a reattach replays the frames. An instruction
 * the turn picked is found in the Build store before anything is written (design rule 30): the
 * user message names it, the conversation's use of it is noted, and every job carries its text.
 */
export class LocalOrchestrator {
  private readonly turns = new Map<string, Turn>();
  private readonly byGeneration = new Map<string, Turn>();
  private readonly byConversation = new Map<string, Turn>();
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly timers: StreamTimers;
  private readonly timeLimitMs: (minutes: number) => number;
  private readonly log: NonNullable<OrchestratorOptions['log']>;

  constructor(private readonly options: OrchestratorOptions) {
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? (() => crypto.randomUUID());
    this.timers = options.timers ?? { setTimeout: (fn, ms) => setTimeout(fn, ms).unref(), clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) };
    this.timeLimitMs = options.timeLimitMs ?? ((minutes) => minutes * 60_000);
    this.log = options.log ?? (() => undefined);
  }

  /**
   * The run a conversation is in the middle of, for a history read that wants to reattach, or
   * null: the run, the response message it will write, and the vendor and model it runs under.
   */
  activeRun(conversationId: string): { runId: string; responseMessageId: string; vendor: string; model: string | null } | null {
    const turn = this.byConversation.get(conversationId);
    return turn ? { runId: turn.runId, responseMessageId: turn.responseMessageId, vendor: turn.vendor, model: turn.model } : null;
  }

  /** Whether this run is one the Mac is running now. */
  knowsRun(runId: string): boolean {
    return this.turns.has(runId);
  }

  /** Whether this response message id, or the client's generation id, names a turn the Mac is running now. */
  knowsResponseMessage(id: string): boolean {
    return this.byGeneration.has(id);
  }

  /** POST /generate-text-stream */
  async generate(request: FacadeRequest): Promise<Response> {
    if (request.identity.mode === 'none') return forward();
    const body = (await bodyOf(request)) as GenerateBody | null;
    if (!body || !body.prompt || !isString(body.prompt.prompt) || !body.aiConfig || !isString(body.aiConfig.aiVendor)) return refuse(400, 'INVALID_REQUEST_FORMAT');
    return this.start(request, body);
  }

  /**
   * Try it on a local agent (agentsEdit.ts's StartTestRun): the generate stream for the agent on
   * the prompt with no conversation, as the page's Try it sends it. The vendor is the request's
   * when it names one, else the CLI of the agent's first coding step.
   */
  async testRun(spec: Pick<AgentSpec, 'graphId' | 'nodes'>, prompt: string, request: FacadeRequest): Promise<Response> {
    if (request.identity.mode === 'none') return forward();
    const given = (await bodyOf(request)) ?? {};
    const aiConfig = given.aiConfig && typeof given.aiConfig === 'object' ? (given.aiConfig as { aiVendor?: unknown; model?: unknown }) : {};
    const firstStep = spec.nodes.find((n) => n.nodeType === CODING_AGENT_NODE_TYPE);
    const stepCli = firstStep ? parseConfig(firstStep).agent : null;
    const vendor = isString(aiConfig.aiVendor) && aiConfig.aiVendor ? aiConfig.aiVendor : isString(given.vendor) && given.vendor ? given.vendor : isString(stepCli) && stepCli ? stepCli : 'coding';
    const model = isString(aiConfig.model) ? aiConfig.model : isString(given.model) ? given.model : null;
    return this.start(request, {
      aiConfig: { aiVendor: vendor, model },
      prompt: { prompt, attachments: [] },
      agentId: spec.graphId,
      conversationId: null,
      client: isString(given.client) ? given.client : 'web',
      testRun: true,
    });
  }

  /** The turn, once the request is known to be a generate request (GenerateBody). */
  private async start(request: FacadeRequest, body: GenerateBody): Promise<Response> {
    const { identity, partition } = request;
    if (identity.mode === 'none') return forward();
    const testRun = body.testRun === true;
    const agentId = isString(body.agentId) && body.agentId ? body.agentId : null;
    const agent = agentId ? this.options.agents.get(partition, agentId) : null;
    if (!agent) {
      if (identity.mode === 'signedIn') return forward();
      return refuseServerNeed(identity, agentId ? 'account' : 'steps');
    }
    const conversationId = isString(body.conversationId) && body.conversationId ? body.conversationId : null;
    const projectId = isString(body.projectId) && body.projectId && this.options.store.project(partition, body.projectId) ? body.projectId : null;
    const preference = this.preferenceFor(partition, { conversationId, projectId, agentId: agent.graphId, testRun });
    const need = needsServer(agent, { mcpServers: preference.mcpServers, attachments: body.prompt.attachments ?? [] }, (id) => !!this.options.connectors?.held(partition, id));
    if (need) {
      if (identity.mode === 'signedIn') return forward();
      if (need !== 'connectors') return refuseServerNeed(identity, need);
    }
    const steps: CodingStep[] = mainPath(agent).filter((n) => n.nodeType === CODING_AGENT_NODE_TYPE).map((node) => ({ node, config: parseConfig(node) }));
    if (!steps.length) return identity.mode === 'signedIn' ? forward() : refuseServerNeed(identity, 'steps');
    const instructions = await this.instructionFor(identity, partition, body.prompt);
    if (instructions instanceof Response) return instructions;

    const prompt = body.prompt.prompt;
    const vendor = body.aiConfig.aiVendor;
    const model = isString(body.aiConfig.model) ? body.aiConfig.model : null;
    const generationId = isString(body.generationId) && body.generationId ? body.generationId : null;

    // One job per turn whatever the turn's vendors (coding_jobs turn_key): a second request for the same prompt gets the server's answer.
    const active = conversationId ? this.byConversation.get(conversationId) : null;
    if (active && active.prompt === prompt && !active.stream.isEnded) return this.oneModelAnswer(active, vendor);

    let conversation: { id: string } | null = null;
    let userMessageId: string | null = null;
    if (!testRun) {
      if (conversationId) {
        const found = this.options.store.conversation(partition, conversationId);
        if (!found) return refuse(403, 'ACCESS_DENIED');
        // A conversation the server has run turns of is brought up to date first, while signed in (design rule 15).
        if (found.origin === 'server' && identity.mode === 'signedIn' && this.options.pullBeforeTurn) {
          try {
            await this.options.pullBeforeTurn(found.id);
          } catch (failure) {
            this.log('pull before turn failed', { conversationId: found.id, error: describeError(failure) });
          }
          // Another request for the same prompt may have started the turn while the pull ran.
          const meanwhile = this.byConversation.get(found.id);
          if (meanwhile && meanwhile.prompt === prompt && !meanwhile.stream.isEnded) return this.oneModelAnswer(meanwhile, vendor);
        }
        if (found.agentId !== agent.graphId) this.options.store.updateConversation(partition, found.id, { agentId: agent.graphId });
        conversation = found;
      } else {
        conversation = this.options.store.createConversation(partition, { projectId, agentId: agent.graphId });
        preference.conversationId = conversation.id;
      }
      const previous = this.options.store.messages(partition, conversation.id).at(-1)?.id ?? null;
      userMessageId = this.options.store.appendMessage(partition, {
        conversationId: conversation.id, role: 'user', content: prompt, previousMessageId: previous, instructionId: instructions?.id ?? null, instructionVersion: instructions?.version ?? null,
      }).id;
      if (instructions) this.options.store.noteInstructionUse(partition, instructions.id, conversation.id);
    }

    const runId = `run_${this.newId().replace(/-/g, '')}`;
    const startedAt = Date.now();
    const turn: Turn = {
      runId,
      partition,
      identity,
      conversationId: conversation?.id ?? null,
      responseMessageId: this.newId(),
      generationId,
      prompt,
      vendor,
      model,
      stream: new TurnStream(runId, { timers: this.timers, keepAliveMs: this.options.keepAliveMs, elapsed: () => Date.now() - startedAt }),
      log: new CodingTurnLog(() => Date.now() - startedAt, steps.map((s) => ({ node: s.node.nodeId, name: s.node.name }))),
      events: [],
      jobId: null,
      cancelled: false,
      startedAt,
    };
    this.turns.set(runId, turn);
    this.byGeneration.set(turn.responseMessageId, turn);
    if (generationId) this.byGeneration.set(generationId, turn);
    if (turn.conversationId) this.byConversation.set(turn.conversationId, turn);
    const workspace = this.workspaceFor(turn, body, agent);
    const context: TemplateState = {
      original_query: prompt,
      rewritten_query: null,
      customer_id: partition,
      client: isString(body.client) ? body.client : 'web',
      llm_model: model,
      turn_id: userMessageId,
      scratch: {},
    };
    void this.run(turn, agent, steps, context, { preference, workspace, vendor, model, previousMessageId: userMessageId, instructions });
    return this.withHeaders(turn.stream.response(0), { conversationId: turn.conversationId, messageId: userMessageId, responseMessageId: turn.responseMessageId, vendor });
  }

  /**
   * The instruction the turn picked: from the Build store; signed in, from the server when the
   * store doesn't have that version, kept for later (the Mac answers as the website does while it
   * can reach the server). As This Mac or cached the store's refusal stands.
   */
  private async instructionFor(identity: HostIdentity, partition: Partition, prompt: GenerateBody['prompt']): Promise<PickedInstruction | null | Response> {
    const local = pickInstruction(this.options.store, partition, prompt.instructionId, prompt.instructionVersion);
    if (!(local instanceof Response) || identity.mode !== 'signedIn' || !this.options.server || !isString(prompt.instructionId)) return local;
    try {
      return (await fetchInstruction(this.options.server, this.options.store, partition, prompt.instructionId, prompt.instructionVersion)) ?? local;
    } catch (failure) {
      this.log('instruction not fetched', { error: describeError(failure) });
      return local;
    }
  }

  /** The second request of a multi-vendor turn: the one-model answer, as the server gives it. */
  private oneModelAnswer(active: Turn, vendor: string): Response {
    const taken = new TurnStream(active.runId, { timers: this.timers, keepAliveMs: this.options.keepAliveMs });
    const error = turnError('CODING_AGENT_ONE_MODEL');
    taken.push(errFrame(error));
    taken.end('error', error);
    return this.withHeaders(taken.response(0), { conversationId: active.conversationId, messageId: null, responseMessageId: active.responseMessageId, vendor });
  }

  /** POST /generations/cancel?responseMessageId=: the client's generation id or the response message id. */
  cancel(generationId: string): boolean {
    const turn = this.byGeneration.get(generationId);
    if (!turn || turn.stream.isEnded) return false;
    turn.cancelled = true;
    if (turn.jobId) {
      this.options.jobs.stop(turn.jobId, STOPPED_CODE);
      this.options.stopJob(turn.jobId);
    }
    return true;
  }

  /** GET /runs/:runId/stream?conversationId&fromSeq: the frames after `fromSeq`, then the live ones. Null for a run that isn't active. */
  reattach(runId: string, conversationId: string | null, fromSeq: number): Response | null {
    const turn = this.turns.get(runId);
    if (!turn) return null;
    if (conversationId && turn.conversationId && conversationId !== turn.conversationId) return refuse(403, 'ACCESS_DENIED');
    return turn.stream.response(Math.max(0, fromSeq));
  }

  /**
   * POST /runs/:runId/resume {reply, selections?, request_id?}: answers the coding agent's open
   * question with that request id, or its newest open one. Null for a run that isn't active;
   * false when nothing was open.
   */
  resume(runId: string, answer: { reply: string; selections?: unknown[] | null; requestId?: string | null }): JobQuestion | null | false {
    const turn = this.turns.get(runId);
    if (!turn || !turn.jobId) return null;
    const question = this.options.jobs.answer(turn.jobId, answer.requestId ?? null, answer.reply, answer.selections ?? null);
    return question ?? false;
  }

  /**
   * The level the turn starts from (CodingPreferenceService.resolve, as the proxy calls it once the
   * conversation exists): a chat's preference, else its project's; a new chat has only the project
   * it is created into; a Try it run takes the agent's.
   */
  private preferenceFor(partition: Partition, query: { conversationId: string | null; projectId: string | null; agentId: string; testRun: boolean }): Preference {
    if (query.testRun) return this.options.store.resolvePreference(partition, { conversationId: null, agentId: query.agentId, testRun: true });
    if (query.conversationId) return this.options.store.resolvePreference(partition, { conversationId: query.conversationId });
    const project = query.projectId ? this.options.store.preference(partition, 'project', query.projectId) : null;
    return { level: project?.level ?? null, source: project ? 'project' : 'none', conversationId: null, projectId: query.projectId, agentId: null, mcpServers: project?.mcpServers ?? [] };
  }

  private async run(turn: Turn, agent: AgentSpec, steps: CodingStep[], context: TemplateState, input: {
    preference: Preference; workspace: string; vendor: string; model: string | null; previousMessageId: string | null; instructions: PickedInstruction | null;
  }): Promise<void> {
    const emit = (event: ActivityEvent | null) => {
      if (!event) return;
      turn.events.push(event);
      turn.stream.push({ t: 'ac', v: event });
    };
    let status: DoneStatus = 'ok';
    let error: TurnError | null = null;
    let answer = '';
    const runs = new Map<string, number>();
    const { servers, skipped } = this.serversFor(turn, input.preference.mcpServers);
    try {
      for (const event of turn.log.turnStart()) emit(event);
      for (const step of steps) {
        const { node, config } = step;
        const runNumber = (runs.get(node.nodeId) ?? 0) + 1;
        runs.set(node.nodeId, runNumber);
        const prompt = renderTemplate(isString(config.input_template) ? config.input_template : '', context, this.now());
        const minutes = timeLimitMinutes(config);
        const outputKey = isString(config.output_key) && config.output_key ? config.output_key : DEFAULT_OUTPUT_KEY;
        const named = isString(config.workspace) && config.workspace && !config.workspace.includes('{workspace}') ? config.workspace : null;
        const workspace = named ?? input.workspace;
        const agentCli = isString(config.agent) ? config.agent : '';
        const model = isString(config.model) && config.model ? config.model : null;
        const jobId = jobIdFor(turn.runId, node.nodeId, runNumber);
        const job: Job = {
          jobId,
          runId: turn.runId,
          nodeId: node.nodeId,
          status: 'queued',
          settings: {
            agent: agentCli,
            model,
            workspace,
            maxLevel: isString(config.max_level) && PERMISSION_LEVELS.includes(config.max_level as PermissionLevel) ? (config.max_level as PermissionLevel) : null,
            timeLimitMinutes: minutes,
            outputKey,
            stepName: node.name,
            agentName: agent.name,
          },
          prompt,
          preferences: cappedPreference(input.preference, config.max_level, servers),
          ...(input.instructions && { instructions: input.instructions }),
        };
        // The step shows the workspace the agent names, as the server's recorder does; the key this Mac files a placeholder's folder under is no name.
        const plan: CodingStepPlan = { node: node.nodeId, name: node.name, agent: agentCli, workspace: named ?? '', model, outputKey };
        emit(turn.log.stepStart(plan));
        if (skipped.length) {
          emit(turn.log.coding(skipped.map((left, i) => ({ type: 'message', seq: -2 - i, text: `The connector ${left.name} is left out of this run: ${left.reason}.` }))));
        }
        turn.jobId = jobId;
        const outcome = await this.runJob(turn, job, minutes, emit);
        if (turn.cancelled) {
          emit(turn.log.stepInterrupted());
          status = 'cancelled';
          break;
        }
        if (outcome.status === 'finished') {
          const result = outcome.result;
          answer = isString(result.finalAnswer) ? result.finalAnswer : '';
          emit(turn.log.stepEnd({
            job: jobId,
            agent: agentCli,
            exitStatus: typeof result.exitStatus === 'number' ? result.exitStatus : null,
            filesChanged: Array.isArray(result.filesChanged) ? result.filesChanged : [],
            usage: result.usage && typeof result.usage === 'object' ? result.usage : null,
            diffTruncated: result.diffTruncated === true,
            response: answer,
          }));
          if (DIRECT_OUTPUT_KEYS.has(outputKey)) context[outputKey] = answer;
          else context.scratch = { ...context.scratch, [outputKey]: answer };
          continue;
        }
        if (outcome.status === 'timeout') {
          error = turnError('CODING_AGENT_TIME_LIMIT', { minutes: String(minutes), job: jobId });
        } else {
          const code = RUNNER_CODES.has(outcome.code) ? outcome.code : 'CODING_AGENT_FAILED';
          error = turnError(code, { ...outcome.params, job: jobId });
        }
        turn.stream.push(errFrame(error));
        emit(turn.log.stepFailed(error));
        status = 'error';
        break;
      }
      if (status === 'ok') {
        if (answer) turn.stream.push({ t: 'c', v: answer });
        for (const event of turn.log.turnEnd('completed')) emit(event);
      } else if (status === 'error') {
        for (const event of turn.log.turnEnd('error')) emit(event);
      }
    } catch (failure) {
      this.log('turn failed', { runId: turn.runId, error: describeError(failure) });
      error = turnError('TURN_FAILED');
      status = 'error';
      try {
        turn.stream.push(errFrame(error));
        emit(turn.log.stepFailed(error));
        for (const event of turn.log.turnEnd('error')) emit(event);
      } catch {
        // The stream had already ended.
      }
    }
    if (!this.persist(turn, input, answer, error) && !error) {
      error = turnError(REPLY_NOT_SAVED);
      status = 'error';
    }
    turn.stream.end(status, error);
    this.forget(turn);
  }

  /** Runs one job through the local job API and waits for its end, the time limit or Stop. */
  private runJob(turn: Turn, job: Job, minutes: number, emit: (event: ActivityEvent | null) => void): Promise<StepOutcome> {
    return new Promise<StepOutcome>((resolve) => {
      let settled = false;
      let timer: unknown = null;
      const settle = (outcome: StepOutcome) => {
        if (settled) return;
        settled = true;
        this.timers.clearTimeout(timer);
        unsubscribe();
        turn.stream.questionClosed();
        resolve(outcome);
      };
      const unsubscribe = this.options.jobs.subscribe(job.jobId, (signal: JobSignal) => {
        switch (signal.kind) {
          case 'phase':
            emit(turn.log.coding([{ ...signal.event }]));
            return;
          case 'events':
            emit(turn.log.coding(signal.events as unknown as Record<string, unknown>[]));
            return;
          case 'question':
            turn.stream.push({ t: 'ai', v: this.awaitingInput(turn, job, signal.question) });
            return;
          case 'answered':
            turn.stream.questionClosed();
            return;
          case 'ended':
            if (signal.status === 'finished') settle({ status: 'finished', result: signal.result });
            else if (signal.code === 'CODING_AGENT_TIME_LIMIT') settle({ status: 'timeout' });
            else settle({ status: signal.status, code: signal.code, params: signal.params });
        }
      });
      timer = this.timers.setTimeout(() => {
        this.log('time limit reached', { jobId: job.jobId, minutes });
        if (!this.options.jobs.stop(job.jobId, 'CODING_AGENT_TIME_LIMIT', { minutes: String(minutes) })) return;
        this.options.stopJob(job.jobId);
        settle({ status: 'timeout' });
      }, this.timeLimitMs(minutes));
      this.options.jobs.enqueue(turn.partition, job);
    });
  }

  /** A question as the run's awaiting_input (durable_runtime._publish_coding_question): the request with the run, the node and the job. */
  private awaitingInput(turn: Turn, job: Job, question: JobQuestion): Record<string, unknown> {
    const request = question.request && typeof question.request === 'object' ? (question.request as Record<string, unknown>) : {};
    return { ...request, request_id: question.requestId, run_id: turn.runId, node: job.nodeId, job: job.jobId };
  }

  /**
   * The job's MCP servers: the preference's local servers in full, and the connectors this Mac holds,
   * which the run calls from the app (UA-570); any other connector needs the account, so it is left out and said so.
   */
  private serversFor(turn: Turn, refs: McpServerRef[]): { servers: JobMcpServer[]; skipped: { name: string; reason: string }[] } {
    const servers: JobMcpServer[] = [];
    const skipped: { name: string; reason: string }[] = [];
    const reason = turn.identity.mode === 'cached' ? "you're offline" : 'it needs the account';
    for (const ref of refs) {
      if (ref.kind === 'connector') {
        const held = this.options.connectors?.held(turn.partition, ref.id);
        const kept = held ?? this.options.store.connector(turn.partition, ref.id);
        if (held) servers.push({ kind: 'connector', id: held.id, name: held.label });
        else skipped.push({ name: kept?.label ?? ref.id, reason: kept ? "its key isn't on this Mac" : reason });
        continue;
      }
      const server = this.options.store.localServer(turn.partition, ref.id);
      if (server) servers.push({ kind: 'local', id: server.id, name: server.name, command: server.command, args: server.args, secretNames: server.secretNames });
    }
    return { servers, skipped };
  }

  /**
   * The workspace a bundled agent's `{workspace}` placeholder gets: the composer's folder pick when
   * the request carries one, else the conversation's (its last job's), else a name of the
   * conversation's own, so the runner asks for its folder once and remembers it.
   */
  private workspaceFor(turn: Turn, body: GenerateBody, agent: AgentSpec): string {
    if (isString(body.workspace) && body.workspace.trim()) return body.workspace.trim();
    if (turn.conversationId) {
      const last = this.options.store.jobs(turn.partition, { conversationId: turn.conversationId }).find((j) => j.workspace);
      if (last?.workspace) return last.workspace;
      return `chat:${turn.conversationId}`;
    }
    return `agent:${agent.graphId}`;
  }

  /**
   * The assistant message, with the activity log as the proxy keeps it and, for a failed turn, the
   * error the stream's error frame carried, once the turn ended however it did. False when it couldn't be saved; a test run has nothing to save.
   */
  private persist(turn: Turn, input: { vendor: string; model: string | null; previousMessageId: string | null }, answer: string, error: TurnError | null): boolean {
    if (!turn.conversationId) return true;
    try {
      this.options.store.appendMessage(turn.partition, {
        id: turn.responseMessageId,
        conversationId: turn.conversationId,
        role: 'assistant',
        content: answer,
        previousMessageId: input.previousMessageId,
        activityJson: persistedActivity(turn.events),
        errorJson: error ? JSON.stringify(error) : null,
        aiVendor: input.vendor,
        model: input.model,
      });
      return true;
    } catch (failure) {
      this.log('reply not saved', { runId: turn.runId, error: describeError(failure) });
      return false;
    }
  }

  private forget(turn: Turn): void {
    this.turns.delete(turn.runId);
    this.byGeneration.delete(turn.responseMessageId);
    if (turn.generationId) this.byGeneration.delete(turn.generationId);
    if (turn.conversationId && this.byConversation.get(turn.conversationId) === turn) this.byConversation.delete(turn.conversationId);
  }

  /** The stream's response with the proxy's headers (GenerateTextStreamActivity). */
  private withHeaders(response: Response, ids: { conversationId: string | null; messageId: string | null; responseMessageId: string; vendor: string }): Response {
    const headers = new Headers(response.headers);
    if (ids.conversationId) headers.set('X-Conversation-Id', ids.conversationId);
    if (ids.messageId) headers.set('X-Message-Id', ids.messageId);
    headers.set('X-Response-Message-Id', ids.responseMessageId);
    headers.set('X-Ai-Vendor', ids.vendor);
    return new Response(response.body, { status: response.status, headers });
  }
}
