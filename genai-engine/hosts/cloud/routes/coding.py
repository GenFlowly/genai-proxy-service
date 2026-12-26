"""
Coding job API, called only by the proxy, which authenticates the person and passes
their customer_id. A Mac app's runner talks to the proxy; see coding_jobs.py. The
customer and the runner are the signed X-Customer-Id and X-Runner-Id (service_auth):
a customer_id or runner_id in the body or query must be those.

  POST /coding/runners/register                 register or update a runner
  POST /coding/runners/heartbeat                mark it online; jobs it should stop
  GET  /coding/runners/next-job                 long poll for the runner's next job
  GET  /coding/jobs/{job_id}                    a job's state
  POST /coding/jobs/{job_id}/events             a numbered batch of the CLI's events
  POST /coding/jobs/{job_id}/finish             the result; resumes the run
  POST /coding/jobs/{job_id}/fail               a failure code; resumes the run
  POST /coding/mcp/tools                        the tools of the connectors a job may use
  POST /coding/jobs/{job_id}/mcp/call           one connector call for a running job (mcp_bridge.py)
  POST /coding/jobs/{job_id}/servers            the MCP servers the run dialog chose, for this run
  POST /coding/jobs/{job_id}/start              the person approved the run; the CLI is starting
  POST /coding/jobs/{job_id}/questions          the coding agent asks the person something
  GET  /coding/jobs/{job_id}/questions/{id}     long poll for the person's answer
  POST /coding/delete-conversation-jobs         delete chats' jobs, whoever ran them
  POST /coding/delete-run-jobs                  delete an account's jobs of some runs (test runs)
  POST /coding/delete-customer                  delete an account's jobs and runners

The deletions are the proxy's purges (ContentDeletionService, AccountDeletionService): each is
idempotent, and a failure answers 5xx so the purge retries it.
"""
import logging
import re
from typing import Any, Optional

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field

import coding_jobs
import durable_runtime
import mcp_bridge
from service_auth import require_customer, require_runner

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/coding")

# The proxy's request to next-job must outlast this.
MAX_WAIT_SEC = 25
MAX_EVENTS_PER_BATCH = 500
# The most chats or runs one deletion names; the proxy sends more in several.
MAX_IDS_PER_DELETE = 500
# The ids the proxy generates and deletes by (AccountDeletionService.isDeletableCustomerId).
_CUSTOMER_ID = re.compile(r"[A-Za-z0-9-]{1,64}")


class RunnerBody(BaseModel):
    customer_id: str
    runner_id: str
    device_name: Optional[str] = None
    app_version: Optional[str] = None
    adapters: Optional[list[dict[str, Any]]] = None
    # The job the runner holds (null for none); left out by app builds that don't say.
    job_id: Optional[str] = None


class EventsBody(BaseModel):
    customer_id: str
    runner_id: str
    events: list[dict[str, Any]] = Field(default_factory=list)


class FinishBody(BaseModel):
    customer_id: str
    runner_id: str
    result: dict[str, Any] = Field(default_factory=dict)


class FailBody(BaseModel):
    customer_id: str
    runner_id: str
    code: str
    params: Optional[dict[str, Any]] = None


class StartBody(BaseModel):
    customer_id: str
    runner_id: str


class QuestionBody(BaseModel):
    customer_id: str
    runner_id: str
    request: dict[str, Any]


def _require_ready() -> None:
    if not durable_runtime.is_ready():
        raise HTTPException(status_code=503, detail="coding jobs need durable runs, which are not available")


def _not_found(job_id: str) -> HTTPException:
    return HTTPException(status_code=404, detail={"error": "job not found", "job_id": job_id})


def _signed(request: Request, body) -> tuple[str, str]:
    return require_customer(request, body.customer_id), require_runner(request, body.runner_id)


@router.post("/runners/register")
async def register_runner(body: RunnerBody, request: Request):
    customer_id, runner_id = _signed(request, body)
    _require_ready()
    return await coding_jobs.register_runner(
        customer_id, runner_id, body.device_name, body.app_version, body.adapters or [])


@router.post("/runners/heartbeat")
async def heartbeat(body: RunnerBody, request: Request):
    customer_id, runner_id = _signed(request, body)
    _require_ready()
    holding = {"holding": body.job_id} if "job_id" in body.model_fields_set else {}
    reply = await coding_jobs.heartbeat(customer_id, runner_id, body.adapters, **holding)
    if reply is None:
        raise HTTPException(status_code=404, detail={"error": "runner not registered"})
    return reply


@router.get("/runners/next-job")
async def next_job(customer_id: str, runner_id: str, request: Request, wait: float = MAX_WAIT_SEC):
    customer_id, runner_id = require_customer(request, customer_id), require_runner(request, runner_id)
    _require_ready()
    if not await coding_jobs.is_registered(customer_id, runner_id):
        raise HTTPException(status_code=404, detail={"error": "runner not registered"})
    job = await coding_jobs.wait_for_job(customer_id, runner_id, min(max(wait, 0.0), MAX_WAIT_SEC))
    if job is None:
        return Response(status_code=204)
    logger.info("Runner %s took job %s (run %s)", runner_id, job["jobId"], job["runId"])
    await coding_jobs.publish_events(job, [coding_jobs.phase_event("claimed")])
    return job


@router.get("/jobs/{job_id}")
async def get_job(job_id: str, customer_id: str, request: Request, runner_id: Optional[str] = None):
    customer_id = require_customer(request, customer_id)
    runner_id = require_runner(request, runner_id) if runner_id is not None else None
    _require_ready()
    row = await coding_jobs.get_job(customer_id, job_id, runner_id)
    if row is None:
        raise _not_found(job_id)
    return coding_jobs.job_view(row)


@router.post("/jobs/{job_id}/events")
async def accept_events(job_id: str, body: EventsBody, request: Request):
    customer_id, runner_id = _signed(request, body)
    _require_ready()
    if len(body.events) > MAX_EVENTS_PER_BATCH:
        raise HTTPException(status_code=413, detail={"error": "too many events", "max": MAX_EVENTS_PER_BATCH})
    if any(not isinstance(e.get("seq"), int) or e["seq"] < 1 for e in body.events):
        raise HTTPException(status_code=422, detail={"error": "every event needs a positive integer seq"})
    try:
        job, fresh = await coding_jobs.accept_events(customer_id, runner_id, job_id, body.events)
    except coding_jobs.JobNotFound:
        raise _not_found(job_id)
    except coding_jobs.JobNotRunning as e:
        raise HTTPException(status_code=409, detail={"error": "job not running", "status": e.status})
    except coding_jobs.EventGap as e:
        raise HTTPException(status_code=409, detail={"error": "event gap", "expected_seq": e.expected_seq})
    await coding_jobs.publish_events(job, fresh)
    return {"jobId": job_id, "lastSeq": job["lastSeq"], "accepted": len(fresh)}


@router.post("/jobs/{job_id}/finish")
async def finish_job(job_id: str, body: FinishBody, request: Request):
    customer_id, runner_id = _signed(request, body)
    _require_ready()
    try:
        return await coding_jobs.finish_job(customer_id, runner_id, job_id, body.result)
    except coding_jobs.JobNotFound:
        raise _not_found(job_id)
    except coding_jobs.InvalidTransition as e:
        raise HTTPException(status_code=409, detail={"error": "job already ended", "status": e.current})


@router.post("/jobs/{job_id}/fail")
async def fail_job(job_id: str, body: FailBody, request: Request):
    customer_id, runner_id = _signed(request, body)
    _require_ready()
    try:
        return await coding_jobs.fail_job(customer_id, job_id, body.code, body.params, runner_id=runner_id)
    except coding_jobs.JobNotFound:
        raise _not_found(job_id)
    except coding_jobs.InvalidTransition as e:
        raise HTTPException(status_code=409, detail={"error": "job already ended", "status": e.current})


class BridgeToolsBody(BaseModel):
    customer_id: str
    connectors: list[str] = Field(default_factory=list)


class BridgeCallBody(BaseModel):
    customer_id: str
    runner_id: str
    connector: str
    # The connector's name, as the thinking panel shows the call.
    server: str = ""
    tool: str
    arguments: dict[str, Any] = Field(default_factory=dict)
    # Where the call sits among the job's events (after the runner's last one).
    seq: float
    # Set by the proxy when it refused the call: it is recorded, not made.
    refused_code: Optional[str] = None


@router.post("/mcp/tools")
async def bridge_tools(body: BridgeToolsBody, request: Request):
    """No server is called: the tools are the manifests approved when each connector was connected."""
    return await mcp_bridge.list_tools(require_customer(request, body.customer_id), body.connectors)


@router.post("/jobs/{job_id}/mcp/call")
async def bridge_call(job_id: str, body: BridgeCallBody, request: Request):
    customer_id, runner_id = _signed(request, body)
    _require_ready()
    try:
        return await mcp_bridge.bridge_call(
            customer_id, runner_id, job_id, connector=body.connector, server=body.server,
            tool=body.tool, arguments=body.arguments, seq=body.seq, refused_code=body.refused_code,
        )
    except coding_jobs.JobNotFound:
        raise _not_found(job_id)
    except coding_jobs.JobNotRunning as e:
        raise HTTPException(status_code=409, detail={"error": "job not running", "status": e.status})


class ServersBody(BaseModel):
    customer_id: str
    runner_id: str
    mcp_servers: list[dict[str, Any]] = Field(default_factory=list)


@router.post("/jobs/{job_id}/servers")
async def allow_servers(job_id: str, body: ServersBody, request: Request):
    customer_id, runner_id = _signed(request, body)
    _require_ready()
    try:
        return await coding_jobs.allow_servers(customer_id, runner_id, job_id, body.mcp_servers)
    except coding_jobs.JobNotFound:
        raise _not_found(job_id)
    except coding_jobs.JobNotRunning as e:
        raise HTTPException(status_code=409, detail={"error": "job not running", "status": e.status})
    except coding_jobs.ServersAlreadySaved:
        raise HTTPException(status_code=409, detail={"error": "servers already saved"})


class DeleteConversationJobsBody(BaseModel):
    # The owner of the chats, who asked to delete them.
    customer_id: str
    conversation_ids: list[str] = Field(default_factory=list)


class DeleteRunJobsBody(BaseModel):
    customer_id: str
    run_ids: list[str] = Field(default_factory=list)


class DeleteCustomerBody(BaseModel):
    customer_id: str


def _may_have_rows(customer_id: str, ids: Optional[list[str]] = None) -> bool:
    """Checks a deletion and says whether there can be anything to delete: with no run database
    configured nothing was ever kept. One that is configured but not up answers 503, so the
    proxy's purge retries."""
    if not _CUSTOMER_ID.fullmatch(customer_id or ""):
        raise HTTPException(status_code=400, detail={"error": "a valid customer_id is required"})
    if ids is not None and len(ids) > MAX_IDS_PER_DELETE:
        raise HTTPException(status_code=413, detail={"error": "too many ids", "max": MAX_IDS_PER_DELETE})
    if not durable_runtime.config_present():
        return False
    _require_ready()
    return True



@router.post("/jobs/{job_id}/start", status_code=204)
async def start_job(job_id: str, body: StartBody, request: Request):
    customer_id, runner_id = _signed(request, body)
    _require_ready()
    try:
        job = await coding_jobs.start_job(customer_id, runner_id, job_id)
    except coding_jobs.JobNotFound:
        raise _not_found(job_id)
    except coding_jobs.JobNotRunning as e:
        raise HTTPException(status_code=409, detail={"error": "job not running", "status": e.status})
    await coding_jobs.publish_events(job, [coding_jobs.phase_event("started")])
    return Response(status_code=204)


@router.post("/jobs/{job_id}/questions")
async def ask_question(job_id: str, body: QuestionBody, request: Request):
    customer_id, runner_id = _signed(request, body)
    _require_ready()
    try:
        job, question = await coding_jobs.ask_question(customer_id, runner_id, job_id, body.request)
    except coding_jobs.JobNotFound:
        raise _not_found(job_id)
    except coding_jobs.JobNotRunning as e:
        raise HTTPException(status_code=409, detail={"error": "job not running", "status": e.status})
    await coding_jobs.publish_question(job, {**body.request, "request_id": question["requestId"]})
    logger.info("Job %s asks the person (question %s, run %s)", job_id, question["questionId"], job["runId"])
    return {"questionId": question["questionId"], "requestId": question["requestId"]}


@router.get("/jobs/{job_id}/questions/{question_id}")
async def question_answer(job_id: str, question_id: str, customer_id: str, runner_id: str, request: Request,
                          wait: float = 0.0):
    """200 with the answer, 204 while the person hasn't answered, 410 once the job ended first."""
    customer_id, runner_id = require_customer(request, customer_id), require_runner(request, runner_id)
    _require_ready()
    question = await coding_jobs.wait_for_answer(customer_id, runner_id, job_id, question_id, min(max(wait, 0.0), MAX_WAIT_SEC))
    if question is None:
        raise HTTPException(status_code=404, detail={"error": "question not found", "question_id": question_id})
    if question["status"] == coding_jobs.QUEUED:
        return Response(status_code=204)
    if question["status"] == coding_jobs.WITHDRAWN:
        raise HTTPException(status_code=410, detail={"error": "question withdrawn", "question_id": question_id})
    return {"questionId": question["questionId"], "reply": question["reply"], "selections": question["selections"]}

@router.post("/delete-conversation-jobs")
async def delete_conversation_jobs(body: DeleteConversationJobsBody, request: Request):
    """The jobs of the chats the owner deleted, theirs and those of anyone they shared a chat with
    to edit."""
    customer_id = require_customer(request, body.customer_id)
    if not _may_have_rows(customer_id, body.conversation_ids):
        return {"deleted": 0}
    deleted = await coding_jobs.delete_conversation_jobs(body.conversation_ids)
    logger.info("Deleted %d coding job(s) of %d chat(s) of %s", deleted, len(body.conversation_ids), customer_id)
    return {"deleted": deleted}


@router.post("/delete-run-jobs")
async def delete_run_jobs(body: DeleteRunJobsBody, request: Request):
    customer_id = require_customer(request, body.customer_id)
    if not _may_have_rows(customer_id, body.run_ids):
        return {"deleted": 0}
    deleted = await coding_jobs.delete_run_jobs(customer_id, body.run_ids)
    logger.info("Deleted %d coding job(s) of %d run(s) of %s", deleted, len(body.run_ids), customer_id)
    return {"deleted": deleted}


@router.post("/delete-customer")
async def delete_customer(body: DeleteCustomerBody, request: Request):
    customer_id = require_customer(request, body.customer_id)
    if not _may_have_rows(customer_id):
        return {"jobs": 0, "runners": 0}
    deleted = await coding_jobs.delete_customer(customer_id)
    logger.info("Deleted %d coding job(s) and %d runner(s) of %s", deleted["jobs"], deleted["runners"], customer_id)
    return deleted
