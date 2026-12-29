"""Voyage's and OpenAI's Files and Batches endpoints in memory, behind a
core.net.transport.Transport. They hold a request to the vendor's documented
shape and answer in it; a test moves a batch from state to state."""
import json
from typing import Optional

from encoding_library.adapters.memory import hash_vectors
from encoding_library.core.net.transport import HttpResponse
from encoding_library.core.registry import ModelSpec

EXPIRED_LINE = {"code": "batch_expired",
                "message": "This request could not be executed before the completion window expired."}


class Refused(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


def _check(condition, message: str) -> None:
    if not condition:
        raise Refused(400, message)


class FakeBatchVendor:
    """`fail_next(answer)` replaces the vendor's next answers, in order, with a
    response or an exception."""

    vendor: str
    window: str
    endpoints = ("/v1/embeddings",)
    # Entries on a list's one readable page, the newest first.
    page = 20

    def __init__(self, *, dims: int, key: Optional[str] = None, injects_key: bool = False, account: str = ""):
        """`account` is in every id the vendor gives, as no two accounts share one."""
        self.injects_key = injects_key
        self._account = account
        self.requests: list[dict] = []
        self.files: dict[str, bytes] = {}
        self.names: dict[str, str] = {}
        self.batches: dict[str, dict] = {}
        self._dims = dims
        self._key = key
        self._script: list = []
        self._uploads = 0

    # --- what a vendor names -------------------------------------------------
    def read_line(self, line: dict) -> str:
        """The text of a request line; Refused when the vendor would not take it."""
        raise NotImplementedError

    def read_document(self, line: dict) -> Optional[list[str]]:
        """The chunks of a contextual request line, None for any other line."""
        return None

    def read_batch(self, body: dict) -> None:
        raise NotImplementedError

    def result_line(self, custom_id: str, n: int, response: Optional[dict], error: Optional[dict]) -> dict:
        raise NotImplementedError

    # --- the test's side -----------------------------------------------------
    def fail_next(self, *answers) -> None:
        self._script.extend(answers)

    def lines(self, job_id: str) -> list[dict]:
        content = self.files[self.batches[job_id]["input_file_id"]]
        return [json.loads(line) for line in content.split(b"\n")]

    def run(self, job_id: str) -> None:
        self.batches[job_id]["status"] = "in_progress"

    def _embedded(self, line: dict, tokens: Optional[int]) -> dict:
        document = self.read_document(line)
        texts = [self.read_line(line)] if document is None else document
        spec = ModelSpec("m", "fake", "m", self._dims, 1, contextual=document is not None)
        vectors = hash_vectors([text.strip() or "blank" for text in texts], spec, [len(texts)])
        rows = [{"object": "embedding", "index": n, "embedding": [3.0 * x for x in vector]}
                for n, vector in enumerate(vectors)]
        body = {"object": "list", "model": "m",
                "data": rows if document is None else [{"object": "list", "index": 0, "data": rows[::-1]}]}
        if tokens is not None:
            body["usage"] = {"prompt_tokens": tokens * len(texts), "total_tokens": tokens * len(texts)}
        return body

    def finish(self, job_id: str, status: str = "completed", *, errors: Optional[dict] = None,
               reached: Optional[int] = None, lost: tuple = (), tokens: Optional[int] = 3) -> None:
        """Writes the batch's files, last request first. `errors` maps a
        custom id to its (response, error); requests past `reached` were not
        executed in time, those in `lost` are in neither file. Vectors are
        three times the unit length; `tokens` are counted for every text."""
        output, failed = [], []
        for n, line in enumerate(self.lines(job_id)):
            custom_id = line["custom_id"]
            if custom_id in lost:
                continue
            if reached is not None and n >= reached:
                failed.append(self.result_line(custom_id, n, None, dict(EXPIRED_LINE)))
            elif errors and custom_id in errors:
                failed.append(self.result_line(custom_id, n, *errors[custom_id]))
            else:
                response = {"status_code": 200, "request_id": f"r{n}", "body": self._embedded(line, tokens)}
                output.append(self.result_line(custom_id, n, response, None))
        batch = self.batches[job_id]
        batch["status"] = status
        for field, rows in (("output_file_id", output), ("error_file_id", failed)):
            if rows:
                batch[field] = f"file-{field.split('_')[0]}-{job_id}"
                self.files[batch[field]] = b"\n".join(json.dumps(row).encode("utf-8") for row in reversed(rows)) + b"\n"

    def settle(self, job_id: str) -> None:
        if self.batches[job_id]["status"] == "cancelling":
            self.batches[job_id]["status"] = "cancelled"

    # --- the vendor's side ---------------------------------------------------
    def request(self, vendor, method, path, *, headers=None, json=None, files=None, data=None, timeout=60.0):
        self.requests.append({"vendor": vendor, "method": method, "path": path, "headers": dict(headers or {}),
                              "json": json, "files": files, "data": data, "timeout": timeout})
        if self._script:
            answer = self._script.pop(0)
            if isinstance(answer, Exception):
                raise answer
            return answer
        try:
            if vendor != self.vendor:
                raise AssertionError(f"a request for {vendor} reached {self.vendor}")
            if not self.injects_key and (headers or {}).get("Authorization") != f"Bearer {self._key}":
                raise Refused(401, "no such key")
            return self._route(method, path.strip("/").split("/"), json, files, data)
        except Refused as e:
            return self._answer({"error": {"message": str(e)}, "detail": str(e)}, e.status)

    @staticmethod
    def _answer(body: dict, status: int = 200) -> HttpResponse:
        return HttpResponse(status, json.dumps(body).encode("utf-8"), {"content-type": "application/json"})

    def _route(self, method: str, parts: list[str], body, files, data) -> HttpResponse:
        if parts == ["v1", "files"] and method == "POST":
            return self._upload(files, data, body)
        if parts == ["v1", "batches"] and method == "POST":
            return self._create(body)
        if parts in (["v1", "files"], ["v1", "batches"]) and method == "GET":
            listed = [{"id": file_id, "object": "file", "filename": self.names.get(file_id, "output.jsonl")}
                      for file_id in self.files] if parts[1] == "files" else list(self.batches.values())
            return self._answer({"object": "list", "data": listed[::-1][:self.page], "has_more": len(listed) > self.page})
        if parts[:2] == ["v1", "batches"] and parts[2:3] and parts[2] in self.batches:
            batch = self.batches[parts[2]]
            if len(parts) == 3 and method == "GET":
                return self._answer(batch)
            if parts[3:] == ["cancel"] and method == "POST":
                _check(batch["status"] in ("validating", "in_progress"), "the batch cannot be cancelled")
                batch["status"] = "cancelling"
                return self._answer(batch)
        if parts[:2] == ["v1", "files"] and parts[3:] == ["content"] and method == "GET" and parts[2] in self.files:
            return HttpResponse(200, self.files[parts[2]], {"content-type": "text/plain"})
        if parts[:2] == ["v1", "files"] and len(parts) == 3 and method == "DELETE" and parts[2] in self.files:
            del self.files[parts[2]]
            return self._answer({"id": parts[2], "object": "file", "deleted": True})
        raise Refused(404, "not found")

    def _upload(self, files, data, body) -> HttpResponse:
        _check(body is None and data == {"purpose": "batch"} and set(files or {}) == {"file"}, "the form")
        name, content, _ = files["file"]
        _check(name.endswith(".jsonl") and isinstance(content, bytes) and content, "the file")
        seen = set()
        for raw in content.split(b"\n"):
            line = json.loads(raw)
            _check(isinstance(line.get("custom_id"), str) and line["custom_id"] not in seen, "custom_id")
            seen.add(line["custom_id"])
            document = self.read_document(line)
            _check(all(document) if document else self.read_line(line), "an empty input")
        self._uploads += 1
        file_id = f"file-{self._account}{self._uploads}"
        self.files[file_id] = content
        self.names[file_id] = name
        return self._answer({"id": file_id, "object": "file", "purpose": "batch", "bytes": len(content)})

    def _create(self, body) -> HttpResponse:
        _check(isinstance(body, dict) and body.get("input_file_id") in self.files, "input_file_id")
        _check(body.get("endpoint") in self.endpoints and body.get("completion_window") == self.window, "the batch")
        for raw in self.files[body["input_file_id"]].split(b"\n"):
            contextual = self.read_document(json.loads(raw)) is not None
            _check(contextual == (body["endpoint"] == "/v1/contextualizedembeddings"), "lines of another endpoint")
        metadata = body.get("metadata", {})
        _check(isinstance(metadata, dict) and len(metadata) <= 16, "metadata")
        _check(all(isinstance(one, str) and len(one) <= 64 for one in [*metadata, *metadata.values()]), "metadata")
        self.read_batch({field: value for field, value in body.items() if field != "metadata"})
        job_id = f"batch-{self._account}{len(self.batches) + 1}"
        self.batches[job_id] = {"id": job_id, "object": "batch", "status": "validating", "output_file_id": None,
                                "error_file_id": None, "errors": None, **body}
        return self._answer(self.batches[job_id])


class FakeVoyageBatches(FakeBatchVendor):
    """docs.voyageai.com/docs/batch-inference: a line is {custom_id, body},
    the model and the input type are the batch's `request_params`. The body is
    {"input"}, or {"inputs"} for /v1/contextualizedembeddings."""

    vendor = "voyage"
    window = "12h"
    endpoints = ("/v1/embeddings", "/v1/contextualizedembeddings")

    def read_document(self, line):
        _check(set(line) == {"custom_id", "body"}, "the line")
        if set(line["body"]) != {"inputs"}:
            return None
        documents = line["body"]["inputs"]
        _check(isinstance(documents, list) and len(documents) == 1 and documents[0], "inputs")
        _check(all(isinstance(text, str) for text in documents[0]), "inputs")
        return documents[0]

    def read_line(self, line):
        _check(set(line) == {"custom_id", "body"} and set(line["body"]) == {"input"}, "the line")
        texts = line["body"]["input"]
        _check(isinstance(texts, list) and len(texts) == 1 and isinstance(texts[0], str), "input")
        return texts[0]

    def read_batch(self, body):
        _check(set(body) == {"endpoint", "completion_window", "input_file_id", "request_params"}, "the fields")
        _check(isinstance(body["request_params"].get("model"), str), "model")

    def result_line(self, custom_id, n, response, error):
        return {"batch_id": "batch-x", "custom_id": custom_id, "response": response, "error": error}


class FakeOpenAIBatches(FakeBatchVendor):
    """developers.openai.com/api/docs/guides/batch: a line is {custom_id,
    method, url, body}, the body an embeddings request with its model."""

    vendor = "openai"
    window = "24h"

    def read_line(self, line):
        _check(set(line) == {"custom_id", "method", "url", "body"}, "the line")
        _check((line["method"], line["url"]) == ("POST", "/v1/embeddings"), "method and url")
        _check(isinstance(line["body"].get("model"), str) and isinstance(line["body"].get("input"), str), "body")
        return line["body"]["input"]

    def read_batch(self, body):
        _check(set(body) == {"endpoint", "completion_window", "input_file_id"}, "the fields")

    def result_line(self, custom_id, n, response, error):
        return {"id": f"batch_req_{n}", "custom_id": custom_id, "response": response, "error": error}
