"""A vendor's batch embeddings over a Files and a Batches endpoint: upload a
JSONL file of requests, create the batch, poll it, download its output and
error files. Voyage and OpenAI share the flow; each names its request line,
its batch body and its limits.

Ids and files a vendor returns are its output, not ours: an id is used in a
path only when it is a plain token, and a line of a result file becomes a
BatchResult or a counted, skipped line. No message or metric holds a line.

The vendor knows a job by a name made from its id (core.pipeline.ids.job_name):
the request file's name and the batch's metadata. A job whose submit was cut
short is found by it in the vendor's lists, of which only the first page can be
read: no transport takes a query.
"""
import hmac
import io
import json
import re
import time
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from typing import Any, Iterable, Iterator, Mapping, Optional, Sequence

from encoding_library.adapters._hosted import (
    DEFAULT_BACKOFF_SECONDS, DEFAULT_RETRIES, DEFAULT_TIMEOUT_SECONDS, LEAST_SECONDS_LONG, UNREADABLE, Refusal, VendorCalls,
    model_check,
    token_count, vectors_of, wire_text,
)
from encoding_library.core import metrics
from encoding_library.core.embed.batching import jsonl
from encoding_library.core.embed.protocol import (
    EXTRA_ACCOUNT, BatchInput, BatchJob, BatchLimits, BatchResult, BatchState, EmbedderUnavailable, EmbeddingError,
)
from encoding_library.core.net.time_limit import OutOfTime
from encoding_library.core.net.transport import HttpResponse, Transport
from encoding_library.core.pipeline.ids import job_name, key_mark
from encoding_library.core.registry import ModelSpec

DEFAULT_TRANSFER_TIMEOUT_SECONDS = 300.0
MAX_CUSTOM_ID_LENGTH = 64
FILE_TYPE = "application/jsonl"
FILE_PURPOSE = "batch"
EXTRA_BATCH = "batch_id"
EXTRA_INPUT_FILE = "input_file_id"
METADATA_JOB = "job"
RESULT_FILES = ("output_file_id", "error_file_id")

CANCELLING = "cancelling"
# `cancelling` ends in `cancelled`: the job is polled until then.
STATES: Mapping[str, BatchState] = {
    "validating": BatchState.QUEUED,
    "in_progress": BatchState.RUNNING,
    "finalizing": BatchState.RUNNING,
    CANCELLING: BatchState.RUNNING,
    "completed": BatchState.COMPLETED,
    "failed": BatchState.FAILED,
    "cancelled": BatchState.FAILED,
    "expired": BatchState.EXPIRED,
}

# Answers that say a request was not carried out. After any other failure it may have been.
_NOT_DONE = frozenset({"key_missing", "key_rejected", "quota_exhausted", "rate_limited", "bad_request", "not_found",
                       "unsupported_model", "input_too_large", "batch_too_large", "redirected", "unsafe_request"})

_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
_CODE = re.compile(r"[a-z0-9_.-]{1,48}")
LINE_FAILED = "failed"
LINE_BAD_RESPONSE = "bad_response"


def window(limits: BatchLimits) -> str:
    hours = limits.completion_window_hours
    if hours < 1 or hours != int(hours):
        raise ValueError("a vendor's completion window is a whole number of hours")
    return f"{int(hours)}h"


def file_name(job_id: str) -> str:
    return f"{job_name(job_id)}.jsonl"


@dataclass(frozen=True)
class Line:
    """A line of an output or error file: a request's answer, or its error."""
    custom_id: str
    body: Any = field(default=None, repr=False)
    error: Optional[str] = None


def line_of(raw: bytes) -> Optional[Line]:
    """None when the line names no request. A request's error is the vendor's
    code when it is a plain word, `http_<status>` for a refused request, never
    its message."""
    try:
        record = json.loads(raw)
    except ValueError:
        return None
    custom_id = record.get("custom_id") if isinstance(record, dict) else None
    if not isinstance(custom_id, str) or not custom_id:
        return None
    error, response = record.get("error"), record.get("response")
    if error:
        code = error.get("code") if isinstance(error, dict) else None
        return Line(custom_id, error=code if isinstance(code, str) and _CODE.fullmatch(code) else LINE_FAILED)
    if not isinstance(response, dict):
        return Line(custom_id, error=LINE_BAD_RESPONSE)
    status = response.get("status_code")
    if status != 200:
        return Line(custom_id, error=f"http_{status}" if type(status) is int else LINE_BAD_RESPONSE)
    return Line(custom_id, response.get("body"))


def result_of(line: Line) -> BatchResult:
    """The result of a request that carried one input."""
    if line.error is not None:
        return BatchResult(line.custom_id, error=line.error)
    try:
        vector = vectors_of(line.body, 1)[0]
    except UNREADABLE:
        return BatchResult(line.custom_id, error=LINE_BAD_RESPONSE)
    return BatchResult(line.custom_id, vector, None, token_count(line.body))


class HostedBatch:
    """core.embed.protocol.BatchEmbedder over POST /v1/files, POST /v1/batches,
    GET /v1/batches/{id}, GET /v1/files/{id}/content,
    POST /v1/batches/{id}/cancel, DELETE /v1/files/{id}, GET /v1/batches and
    GET /v1/files. One request line per input; a custom id goes out and comes
    back untouched.

    `results` reads the output file and the error file, so a request the
    vendor refused or did not reach is a BatchResult with an `error`. An input
    in neither file has no result. A completed job that names neither file is
    EmbeddingError("bad_response"); one whose files are gone (discarded, or
    past the vendor's own retention) has no results, and that is counted.

    The files hold customers' texts and vectors. They are deleted by `discard`
    and by nothing before it: until then a reader that stopped can start over."""

    name: str
    contextual = False
    files_path = "/v1/files"
    batches_path = "/v1/batches"
    endpoint = "/v1/embeddings"

    def __init__(self, transport: Transport, *, limits: BatchLimits, clock=time.time, retries: int = DEFAULT_RETRIES,
                 backoff: float = DEFAULT_BACKOFF_SECONDS, timeout: float = DEFAULT_TIMEOUT_SECONDS,
                 transfer_timeout: float = DEFAULT_TRANSFER_TIMEOUT_SECONDS, refusal: Optional[Refusal] = None):
        if limits.max_inputs < 1 or limits.max_bytes < 1:
            raise ValueError("max_inputs and max_bytes must be at least 1")
        self._window = window(limits)
        self.limits = limits
        self.adapter = f"{self.name}_batch"
        self._calls = VendorCalls(transport, self.name, retries=retries, backoff=backoff, refusal=refusal,
                                  operation="embedding_batch")
        self._clock = clock
        self._timeout = float(timeout)
        self._transfer_timeout = float(transfer_timeout)

    # --- what a vendor names -------------------------------------------------
    def _line(self, item: BatchInput, spec: ModelSpec) -> dict:
        raise NotImplementedError

    def _batch(self, file_id: str, spec: ModelSpec) -> dict:
        raise NotImplementedError

    def _facts(self, spec: ModelSpec) -> Mapping[str, str]:
        """What `_read` needs to know of a job besides its lines (BatchJob.extra)."""
        return {}

    def _lines(self, inputs: Sequence[BatchInput], spec: ModelSpec) -> Iterable[dict]:
        return (self._line(item, spec) for item in inputs)

    def _read(self, job: BatchJob, lines: Iterable[Line]) -> Iterator[BatchResult]:
        return (result_of(line) for line in lines)

    # --- shared --------------------------------------------------------------
    @contextmanager
    def _counted(self, operation: str):
        try:
            yield
        except EmbeddingError as e:
            metrics.count(metrics.ADAPTER_ERRORS, adapter=self.adapter, operation=operation, code=e.code)
            raise
        except Exception as e:
            metrics.count(metrics.ADAPTER_ERRORS, adapter=self.adapter, operation=operation, code=type(e).__name__)
            raise
        else:
            metrics.count(metrics.ADAPTER_CALLS, adapter=self.adapter, operation=operation)

    def _failed(self, operation: str, code: str) -> None:
        metrics.count(metrics.ADAPTER_ERRORS, adapter=self.adapter, operation=operation, code=code)

    def _bad_response(self, what: str) -> EmbeddingError:
        return EmbeddingError("bad_response", f"{self.name} {what}: an answer without the expected fields")

    def _object(self, response: HttpResponse, what: str) -> dict:
        try:
            body = response.json()
        except ValueError:
            raise self._bad_response(what) from None
        if not isinstance(body, dict):
            raise self._bad_response(what)
        return body

    def _id(self, value: Any, what: str) -> str:
        if not isinstance(value, str) or not _ID.fullmatch(value):
            raise self._bad_response(what)
        return value

    def _batch_id(self, job: BatchJob) -> str:
        if job.vendor != self.name:
            raise ValueError(f"not a {self.name} job")
        batch_id = job.extra.get(EXTRA_BATCH)
        if not isinstance(batch_id, str) or not _ID.fullmatch(batch_id):
            raise ValueError("not a batch id")
        return batch_id

    def _check_inputs(self, inputs: Sequence[BatchInput]) -> None:
        if not inputs:
            raise ValueError("a batch job needs inputs")
        if len(inputs) > self.limits.max_inputs:
            raise EmbeddingError("batch_too_large", f"{self.name} batches: more inputs than a job takes")
        seen: set[str] = set()
        for item in inputs:
            custom_id = item.custom_id
            if not isinstance(custom_id, str) or not 0 < len(custom_id) <= MAX_CUSTOM_ID_LENGTH or custom_id in seen:
                raise ValueError(f"a custom id is a unique string of at most {MAX_CUSTOM_ID_LENGTH} characters")
            seen.add(custom_id)

    def _described(self, job: BatchJob, key: Optional[str]) -> dict:
        path = f"{self.batches_path}/{self._batch_id(job)}"
        return self._object(self._calls.call("GET", path, key=key, what="batches", timeout=self._timeout), "batches")

    def _state(self, batch: dict) -> BatchState:
        status = batch.get("status")
        state = STATES.get(status) if isinstance(status, str) else None
        if state is None:
            raise self._bad_response("batches")
        return state

    @contextmanager
    def _creating(self):
        """Around a request that creates something at the vendor."""
        try:
            yield
        except EmbeddingError as e:
            # Without a key, or the time for it, nothing was sent, whatever the code.
            e.unsure = e.cut if isinstance(e, OutOfTime) else (
                e.code not in _NOT_DONE and not isinstance(e, EmbedderUnavailable))
            raise

    # --- BatchEmbedder -------------------------------------------------------
    def submit(self, inputs: Sequence[BatchInput], *, spec: ModelSpec, key: Optional[str], job_id: str) -> BatchJob:
        """Uploads the request file, then creates the batch. Both are tried
        again only after a rate limit: after any other failure the file or the
        batch may exist, a second batch would be billed twice and a second
        file named by nobody. The file of a batch that was not created is deleted."""
        with self._counted("submit"):
            model_check(spec, self.name, self.contextual)
            inputs = list(inputs)
            self._check_inputs(inputs)
            prefix = spec.document_prefix or ""
            payload = jsonl(self._lines([replace(item, text=wire_text(prefix + item.text)) for item in inputs], spec))
            if len(payload) > self.limits.max_bytes:
                raise EmbeddingError("batch_too_large", f"{self.name} batches: a request file over the size limit")
            with self._creating():
                uploaded = self._calls.call("POST", self.files_path, key=key, what="files",
                                            files={"file": (file_name(job_id), payload, FILE_TYPE)},
                                            data={"purpose": FILE_PURPOSE}, timeout=self._transfer_timeout,
                                            repeatable=False, least=LEAST_SECONDS_LONG)
                file_id = self._id(self._object(uploaded, "files").get("id"), "files")
            body = {**self._batch(file_id, spec), "metadata": {METADATA_JOB: job_name(job_id)}}
            try:
                with self._creating():
                    created = self._calls.call("POST", self.batches_path, key=key, what="batches", json=body,
                                               timeout=self._timeout, repeatable=False, least=LEAST_SECONDS_LONG)
                    batch_id = self._id(self._object(created, "batches").get("id"), "batches")
            except Exception as e:
                if not self._delete([file_id], key) and isinstance(e, EmbeddingError):
                    e.unsure = True
                raise
            return BatchJob(self.name, job_id, spec.id, self._clock(), len(inputs),
                            {EXTRA_BATCH: batch_id, EXTRA_INPUT_FILE: file_id, **self._facts(spec)})

    def status(self, job: BatchJob, *, key: Optional[str]) -> BatchState:
        with self._counted("status"):
            if job.answered or not job.extra:
                return self._state(self._described(job, key))
            mine, _ = self._named(job, key)
            if not mine:
                raise EmbeddingError("not_found", f"{self.name} batches: not listed")
            return self._state(mine[0])

    def results(self, job: BatchJob, *, key: Optional[str]) -> Iterator[BatchResult]:
        with self._counted("results"):
            batch = self._described(job, key)
            files = [self._id(batch[field], "batches") for field in RESULT_FILES if batch.get(field)]
            if not files and self._state(batch) == BatchState.COMPLETED:
                raise self._bad_response("batches")
            yield from self._read(job, self._result_lines(files, key))

    def _result_lines(self, files: Sequence[str], key: Optional[str]) -> Iterator[Line]:
        for file_id in files:
            path = f"{self.files_path}/{file_id}/content"
            try:
                content = self._calls.call("GET", path, key=key, what="files", timeout=self._transfer_timeout,
                                           least=LEAST_SECONDS_LONG).content
            except EmbeddingError as e:
                if e.code != "not_found":
                    raise
                self._failed("results", "results_gone")
                continue
            for raw in io.BytesIO(content):
                if not raw.strip():
                    continue
                line = line_of(raw)
                if line is None:
                    self._failed("results", "bad_line")
                    continue
                yield line

    def cancel(self, job: BatchJob, *, key: Optional[str]) -> None:
        """Asks the vendor to stop the job. A refusal for a job that has
        ended or is already being cancelled is not an error: there is nothing
        left to stop."""
        with self._counted("cancel"):
            try:
                self._cancel(self._batch_id(job), key)
            except EmbeddingError as e:
                if e.code != "bad_request":
                    raise
                batch = self._described(job, key)
                if batch.get("status") != CANCELLING and not self._state(batch).terminal:
                    raise

    def _cancel(self, batch_id: str, key: Optional[str]) -> None:
        self._calls.call("POST", f"{self.batches_path}/{batch_id}/cancel", key=key, what="batches", timeout=self._timeout)

    def discard(self, job: BatchJob, *, key: Optional[str]) -> bool:
        """Deletes the job's input, output and error files at the vendor: True
        when none is left. What fails is counted (operation `discard`).

        A batch this key's account does not have may be another account's,
        with its files: that is no success, and neither is a batch that has not
        come to its end and may still write a file. The vendor deletes what
        nobody could after `limits.retention_days`."""
        try:
            if job.vendor != self.name:
                raise ValueError(f"not a {self.name} job")
            return self._discard(job, key) if job.answered else self._discard_by_name(job, key)
        except EmbeddingError as e:
            self._failed("discard", e.code)
        except Exception as e:
            self._failed("discard", type(e).__name__)
        return False

    def _discard(self, job: BatchJob, key: Optional[str]) -> bool:
        files = [job.extra.get(EXTRA_INPUT_FILE)]
        self._batch_id(job)
        try:
            batch = self._described(job, key)
        except EmbeddingError:
            self._delete(files, key)
            raise
        return self._clear(batch, files, key)

    def _discard_by_name(self, job: BatchJob, key: Optional[str]) -> bool:
        """What a submit without an answer has left: the batch, by its
        metadata, and the request file, by its name. That neither is listed
        says something only of the account the job was sent to: another key may
        be another account's."""
        mine, all_batches = self._named(job, key)
        files, all_files = self._listed(self.files_path, key, "files")
        inputs = [file.get("id") for file in files if file.get("filename") == file_name(job.job_id)]
        asked_there = bool(mine or inputs) or bool(key) and hmac.compare_digest(
            job.extra.get(EXTRA_ACCOUNT, ""), key_mark(job.job_id, key))
        gone = asked_there and bool(mine or all_batches) and bool(mine or inputs or all_files)
        if not gone:
            self._failed("discard", "not_listed")
        for batch in mine:
            gone = self._clear(batch, [batch.get(EXTRA_INPUT_FILE)], key) and gone
        return self._delete(inputs, key) and gone

    def _named(self, job: BatchJob, key: Optional[str]) -> tuple[list[dict], bool]:
        """The batches that carry the job's name, and whether every batch of the account was looked at."""
        name = job_name(job.job_id)
        batches, all_batches = self._listed(self.batches_path, key, "batches")
        return [batch for batch in batches
                if isinstance(batch.get("metadata"), dict) and batch["metadata"].get(METADATA_JOB) == name], all_batches

    def _listed(self, path: str, key: Optional[str], what: str) -> tuple[list[dict], bool]:
        """The first page of a vendor's list, and whether it is all of it."""
        body = self._object(self._calls.call("GET", path, key=key, what=what, timeout=self._timeout), what)
        entries = body.get("data")
        if not isinstance(entries, list):
            raise self._bad_response(what)
        return [entry for entry in entries if isinstance(entry, dict)], body.get("has_more") is False

    def _clear(self, batch: dict, files: Sequence[Any], key: Optional[str]) -> bool:
        """Stops a batch that is still running and deletes its files, `files` with them."""
        ended = self._state(batch).terminal
        if not ended and batch.get("status") != CANCELLING:
            self._cancel(self._id(batch.get("id"), "batches"), key)
        files = dict.fromkeys(file_id for file_id in [*files, *(batch.get(field) for field in RESULT_FILES)] if file_id)
        return self._delete(list(files), key) and ended

    def _delete(self, files: Sequence[str], key: Optional[str]) -> bool:
        """Whether none of the files is left."""
        gone = True
        for file_id in files:
            try:
                path = f"{self.files_path}/{self._id(file_id, 'files')}"
                answer = self._object(self._calls.call("DELETE", path, key=key, what="files", timeout=self._timeout), "files")
                if answer.get("deleted") is False:
                    raise self._bad_response("files")
            except EmbeddingError as e:
                # Asked of an account that has the batch, or for a file just created: a file that is not there is gone.
                if e.code != "not_found":
                    self._failed("discard", e.code)
                    gone = False
            except Exception as e:
                self._failed("discard", type(e).__name__)
                gone = False
            else:
                metrics.count(metrics.ADAPTER_CALLS, adapter=self.adapter, operation="discard")
        return gone
