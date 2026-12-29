import schema from '../streamSchema.json';
import { AgentCatalog, loadBundledAgents, normalizeAgent, type AgentSpec } from '../../../src/facade/handlers/agents';
import { generateHandlers } from '../../../src/facade/handlers/generate';
import { jobHandlers } from '../../../src/facade/handlers/jobs';
import { runHandlers } from '../../../src/facade/handlers/runs';
import { LocalOrchestrator, type OrchestratorOptions } from '../../../src/facade/orchestrator/orchestrator';
import type { FacadeRequest, Handler, HostIdentity } from '../../../src/facade/types';
import type { Job } from '../../../src/runner/job';
import { HeldConnectors } from '../../../src/connectors/held';
import { LocalJobApi } from '../../../src/runner/localJobApi';
import type { ConnectorKeys } from '../../../src/connectors/keys';
import type { BuildStore, Partition } from '../../../src/store/buildStore';
import { fakeRequest, LOCAL_IDENTITY, tempStore, type FakeRequestInit } from '../handlers/fakeRequest';
import { assertValid } from '../validateSchema';

export const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const CACHED_IDENTITY: HostIdentity = { mode: 'cached', user: { id: 'cust_1', name: 'Ada' } };
export const SIGNED_IN_IDENTITY: HostIdentity = { mode: 'signedIn', user: { id: 'cust_1', name: 'Ada' } };

/** Polls until the condition holds, within `ms`. */
export async function until(condition: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await wait(5);
  }
}

export type Frame = Record<string, unknown> & { t: string };

/** Reads a stream's frames as they come; each is checked against the stream schema. */
export function readFrames(response: Response) {
  const frames: Frame[] = [];
  let ended = false;
  let failure: Error | null = null;
  const done = (async () => {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { done: finished, value } = await reader.read();
        if (finished) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const frame = JSON.parse(trimmed) as Frame;
          assertValid(frame, schema as Record<string, unknown>);
          frames.push(frame);
        }
      }
    } catch (error) {
      failure = error as Error;
    } finally {
      ended = true;
    }
  })();
  return {
    frames,
    done,
    get ended() {
      return ended;
    },
    get failure() {
      return failure;
    },
    async until(predicate: (frames: Frame[]) => boolean, ms = 5_000): Promise<void> {
      const end = Date.now() + ms;
      while (!predicate(frames)) {
        if (failure) throw failure;
        if (ended) throw new Error(`the stream ended without it; frames: ${JSON.stringify(frames)}`);
        if (Date.now() > end) throw new Error(`timed out; frames: ${JSON.stringify(frames)}`);
        await wait(5);
      }
    },
    /** The frames of one kind. */
    of(t: string): Frame[] {
      return frames.filter((f) => f.t === t);
    },
    /** The activity events relayed, in order. */
    activity(): Record<string, unknown>[] {
      return frames.filter((f) => f.t === 'ac').map((f) => f.v as Record<string, unknown>);
    },
  };
}

/** A Code agent whose steps are the nodes given, chained in order from the first (the proxy's AgentResponse shape). */
export function agentSpec(graphId: string, nodes: { nodeId: string; nodeType?: string; name?: string; config?: Record<string, unknown> }[], name = graphId): Required<AgentSpec> {
  const edges = nodes.map((n, i) => ({ from: n.nodeId, to: nodes[i + 1]?.nodeId ?? '__end__' }));
  return normalizeAgent({
    graphId,
    name,
    isDefault: false,
    entryPoint: nodes[0].nodeId,
    maxIterations: 1,
    edges: JSON.stringify({ edges }),
    nodes: nodes.map((n) => ({ nodeId: n.nodeId, nodeType: n.nodeType ?? 'CODING_AGENT', name: n.name ?? n.nodeId, config: JSON.stringify(n.config ?? { agent: 'fake', workspace: 'demo', input_template: '{original_query}' }) })),
  });
}

export interface Harness {
  store: BuildStore;
  local: LocalJobApi;
  catalog: AgentCatalog;
  orchestrator: LocalOrchestrator;
  handlers: Record<string, Handler>;
  /** The jobs the orchestrator asked the loop to stop. */
  stopped: string[];
  /** Puts a Code agent in the store as a local one. */
  addAgent(partition: Partition, agent: AgentSpec): void;
  /** A generate request for the agent, as the page sends it. */
  generate(init: {
    agentId: string; prompt: string; conversationId?: string | null; identity?: HostIdentity; partition?: string; vendor?: string; generationId?: string; projectId?: string; workspace?: string;
    testRun?: boolean; attachments?: unknown[]; instructionId?: string; instructionVersion?: string;
  }): Promise<Response>;
  /** The runner's side: takes the next queued job (the loop's nextJob). */
  take(runnerId?: string): Promise<Job>;
  request(init: FakeRequestInit): FacadeRequest;
  cleanup(): void;
}

/** The orchestrator over a temporary store; with `keys`, the connectors whose keys they hold are this Mac's (P-UA-41). */
export function harness(options: Partial<OrchestratorOptions> = {}, keys?: ConnectorKeys): Harness {
  const temp = tempStore();
  const stopped: string[] = [];
  const connectors = keys ? new HeldConnectors(temp.store, keys) : undefined;
  const local = new LocalJobApi(temp.store, { sleep: (ms) => wait(Math.min(ms, 10)), connectors });
  const catalog = new AgentCatalog(temp.store, loadBundledAgents());
  const orchestrator = new LocalOrchestrator({
    store: temp.store,
    agents: catalog,
    jobs: local,
    connectors,
    stopJob: (jobId) => stopped.push(jobId),
    keepAliveMs: 60_000,
    ...options,
  });
  const handlers = { ...generateHandlers(orchestrator), ...runHandlers(orchestrator), ...jobHandlers(temp.store) };
  return {
    store: temp.store,
    local,
    catalog,
    orchestrator,
    handlers,
    stopped,
    addAgent: (partition, agent) => void temp.store.putAgent(partition, { id: agent.graphId, spec: agent, origin: 'local' }),
    generate: (init) => handlers['generate.stream'](fakeRequest({
      method: 'POST',
      path: '/v1/generate-text-stream',
      identity: init.identity ?? LOCAL_IDENTITY,
      partition: init.partition ?? (init.identity && init.identity.mode !== 'none' && init.identity.mode !== 'local' ? init.identity.user.id : 'local'),
      body: {
        aiConfig: { aiVendor: init.vendor ?? 'OPENAI', model: 'gpt-5.4-nano' },
        prompt: {
          prompt: init.prompt, attachments: init.attachments ?? [],
          ...(init.instructionId !== undefined && { instructionId: init.instructionId, instructionVersion: init.instructionVersion ?? '' }),
        },
        conversationId: init.conversationId ?? null,
        agentId: init.agentId,
        client: 'web',
        ...(init.generationId && { generationId: init.generationId }),
        ...(init.projectId && { projectId: init.projectId }),
        ...(init.workspace && { workspace: init.workspace }),
        ...(init.testRun && { testRun: true }),
      },
    }), {}),
    take: async (runnerId = 'r-1') => {
      const reply = await local.nextJob(runnerId, 1);
      if (reply.status !== 200) throw new Error(`no job: ${reply.status}`);
      return reply.body as Job;
    },
    request: fakeRequest,
    cleanup: temp.cleanup,
  };
}
