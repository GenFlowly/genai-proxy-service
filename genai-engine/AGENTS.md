# genai-engine: contract for the engine (Python, FastAPI)

Read the root `AGENTS.md` first. The engine holds customers' keys (KMS decrypt), runs the model
and its tools, and is reachable only from the proxy, so it must verify who is calling and treat
everything a model or tool returns as hostile. `development.md` is the developer guide.

## Layout

- `engine/`: graph runtime, nodes, LLM factory, tools, streaming, durable runs. A source root:
  import `graph`, `graph_tools`, `streaming`, never `engine.<name>`.
- `engine/graph_tools/tools/` (built-in tools), `engine/graph_tools/providers/` (`safe_client.py`,
  `http_tool.py`, `mcp_tool.py`, `openapi.py`, `template.py`).
- `ports/`: the Protocols a host installs (`ports.install()`); `ports/cloud/` is the cloud side.
- `hosts/cloud/`: the deployed FastAPI app (`app.py`, `routes/*.py`). The Dockerfile copies
  `engine/*` and `hosts/cloud/*` flat into `/app` (`tests/test_dockerfile_copies.py`).
- `hosts/mac/`: the Mac sidecar (`create_app()` in `api.py`, wrapped in `auth.AuthMiddleware`, an
  HMAC per-launch token). `hosts/mac/README.md` is its contract with the Electron app.
- `encoding_library` is the repository's `encoding-library/`: the cloud image installs it from there,
  `requirements.txt` picks its extras, and no cloud requirement or lock names it as a distribution
  (`tools/ci/check-installs.py`). The Mac's lock still names the published package.

## Service identity (F-02)

- Every app that mounts routes installs the service-identity check: an ASGI middleware whose name
  says so (`ServiceAuth...`, `ServiceIdentity...`, the Mac host's `AuthMiddleware`) or
  `include_router(..., dependencies=[Depends(...)])`. Semgrep `fastapi-router-without-identity`
  blocks a router or route added without it. `/health` and `/metrics` stay open.
- `customer_id` comes from the verified identity. Never from a body field, a query parameter or
  an `X-Customer-Id` header the caller could set. Run and job ids are looked up together with
  that customer id, so one customer cannot list, read, resume or cancel another's runs.

## Outbound HTTP (F-08, F-09, F-20)

- A URL that any request, stored customer record, tool argument or model output can influence is
  fetched only through `engine/graph_tools/providers/safe_client.py`: `validate_url()` (https,
  every resolved address public) and `request()` (no redirects, capped body, sanitized headers).
  Semgrep `httpx-outside-safe-client` flags `httpx` calls with a computed URL anywhere else.
- A URL built only from configuration we own (vendor API bases, our API origin, presigned URLs our
  API returned) may use `httpx` directly with `follow_redirects=False`; say so in review.
- The MCP client validates the URL on every call and gets an httpx client that never follows
  redirects. Customer vector-DB endpoints pass `vector_db_clusters.normalize_endpoint`
  (https, allowlisted hosts) and connect with `secure=True`.
- `pisa.CreatePDF` always gets a `link_callback` that allows only `data:` URIs, and model
  markdown is rendered with raw HTML stripped (semgrep `pisa-without-link-callback`).

## Tools and model output

- Built-in tools subclass `GraphTool` (`engine/graph_tools/base.py`): package-pure ones register
  in `default_registry()` (`engine/graph_tools/registry.py`), server-bound ones in
  `tools_runtime.get_registry()`. A new tool is opt-in: add it to `_EXPLICIT_ONLY_TOOLS` unless the
  owner decided otherwise, and set `asks_before_use` for anything that writes outside the engine.
- Tool results, retrieved documents, memories, search results and MCP output are data: wrap them
  in delimiters and never let them choose tools, URLs, recipients or files.
- Secrets reach a tool only through `ToolContext.secrets`, never graph state, env or logs.
  Decrypt only with the encryption context (`customer_key_context` / `platform_key_context` in
  `engine/graph/credentials.py`).
- Forbidden: `eval`, `exec`, `pickle.loads` of untrusted data, `yaml.load` (use `yaml.safe_load`),
  `subprocess` with `shell=True`. Bandit runs on every commit (new findings block).

## Logs

- User content is logged only through `engine/content_logging.py` (the `LOG_USER_CONTENT` gate
  and `redact()`); vendor error text is scrubbed (`engine/turn_semantics/scrub.py`) before a
  customer sees it. No PHI or keys in metric labels or log lines.

## Commands

```sh
# cloud host (Python 3.12, from requirements.lock.txt and ../encoding-library)
python -m unittest discover -s tests -t .
# before a push that changes what the engine asks of Milvus: the stand-in's tests on a real one (Docker, about two minutes; no deploy runs them)
RAG_TEST_MILVUS_REQUIRED=true python -m unittest tests.test_vector_store_contract
flake8 . --count --select=E9,F63,F7,F82,B019 --show-source --statistics
# in Docker, as CI's image builds it (never --network host)
docker build -t gps-engine -f genai-engine/Dockerfile .    # from the repository's root
# Mac host (venv from hosts/mac/requirements.lock.txt)
python -m unittest tests.test_layout -v
python -m unittest discover -s hosts/mac/tests -t .
```

Tests are plain `unittest` (never pytest) and stay on this machine: every Python test package
imports `tools/testing/offline.py` first, which takes the shell's AWS login away and fails a test
that asks for another machine's address. Give the call a stand-in; never lift the guard. A
security fix comes with a test that fails without it: e.g. a request with no or a forged service
identity gets 401, another customer's run id gets 404, a tool URL on a private address is refused.
