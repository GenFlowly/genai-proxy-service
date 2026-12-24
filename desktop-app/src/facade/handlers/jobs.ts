import type { BuildStore, Job } from '../../store/buildStore';
import type { Handler } from '../types';
import { json, param } from './replies';

/** The most events one read answers (CodingJobRecordActivity MAX_EVENTS_PAGE). */
export const MAX_EVENTS_PAGE = 500;

/** The proxy's CODING_JOB_NOT_FOUND (CodingMessage.kt). */
function notFound(jobId: string): Response {
  return json({ error: `There's no coding job '${jobId}' in your account.`, code: 'CODING_JOB_NOT_FOUND', params: { jobId } }, 404);
}

/**
 * The job as the proxy's record route serializes it: the audit record's attributes
 * (CodingAuditRepository recordClaim, recordStart, recordEnd), only those the job has.
 */
export function jobRecord(job: Job): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    customerId: job.accountId,
    jobId: job.id,
    runnerId: job.runnerId,
    status: job.status,
    claimedAt: job.claimedAt,
    runId: job.runId,
    nodeId: job.nodeId,
    prompt: job.prompt,
    agent: job.agent,
    model: job.model,
    workspace: job.workspace,
    maxLevel: job.maxLevel,
    stepName: job.stepName,
    agentName: job.agentName,
    timeLimitMinutes: job.timeLimitMinutes,
    conversationId: job.conversationId,
    projectId: job.projectId,
    agentId: job.agentId,
    resolvedLevel: job.resolvedLevel,
    resolvedFrom: job.resolvedFrom,
    startedAt: job.startedAt,
    folder: job.folder,
    agentVersion: job.agentVersion,
    level: job.level,
    approval: job.approval,
    endedAt: job.endedAt,
    errorCode: job.errorCode,
    errorParams: job.errorParams,
    finalAnswer: job.finalAnswer,
    exitStatus: job.exitStatus,
    usage: job.usage,
    git: job.git,
    filesChanged: job.filesChanged,
    diffTruncated: job.diffTruncated,
    diffBytes: job.diffBytes,
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null && value !== undefined));
}

/**
 * A coding job's record and diff from the Build store (UA-455), in the proxy's shapes
 * (CodingJobRecordActivity.kt): the job, a page of its events after `?after`, the connector calls the
 * app made for it (UA-570), and its diff as text.
 * 404 unless the job is the partition's.
 */
export function jobHandlers(store: BuildStore): Record<string, Handler> {
  return {
    /** GET /coding-jobs/:jobId?after=&limit= */
    'jobs.record': async (request, params) => {
      const jobId = param(request, params, 'jobId') ?? '';
      const job = store.job(request.partition, jobId);
      if (!job) return notFound(jobId);
      const after = Math.max(0, Number.parseInt(request.query.get('after') ?? '0', 10) || 0);
      const limit = Math.min(MAX_EVENTS_PAGE, Math.max(1, Number.parseInt(request.query.get('limit') ?? '', 10) || MAX_EVENTS_PAGE));
      const page = store.jobEvents(request.partition, jobId, after + 1).slice(0, limit + 1);
      const events = page.slice(0, limit);
      return json({
        job: jobRecord(job),
        events: events.map((e) => e.event),
        nextAfter: page.length > limit ? events[events.length - 1].seq : null,
        mcpCalls: store.jobMcpCalls(request.partition, jobId),
      });
    },

    /** GET /coding-jobs/:jobId/diff */
    'jobs.diff': async (request, params) => {
      const jobId = param(request, params, 'jobId') ?? '';
      if (!store.job(request.partition, jobId)) return notFound(jobId);
      return new Response(store.jobDiff(request.partition, jobId), { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    },
  };
}
