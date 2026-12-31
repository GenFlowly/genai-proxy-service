# Built from the repository's root, because the image installs encoding-library/
# from there: docker build -t gps-engine -f genai-engine/Dockerfile .
# (.dockerignore there keeps the context to what the images copy.)
# Both stages build from one base image, pinned by its multi-arch index digest
# so a rebuild can never pick up a different image under the same tag. Bump it
# deliberately: docker buildx imagetools inspect python:3.12-slim
## Stage 1: the packages, from wheels only: nothing is compiled
FROM python:3.12-slim@sha256:df5f432ededef71dda688441d1e57f631b2427541ac6cce5cf65da41745d3f76 AS builder
WORKDIR /build
# Install from the exact-pin, hash-pinned lock (its header says how it is
# compiled) so a rebuild can never re-resolve dependencies or take bytes the
# index serves under a pinned version.
COPY genai-engine/requirements.lock.txt .
RUN pip install --no-cache-dir --require-hashes --no-deps --only-binary=:all: --prefix=/install -r requirements.lock.txt
# The repository's library, built from the checkout with its own hash-pinned
# backend: nothing here comes from an index unchecked.
COPY encoding-library/ ./encoding-library/
RUN pip install --no-cache-dir --require-hashes --no-deps --only-binary=:all: -r encoding-library/requirements-build.lock.txt \
    && pip install --no-cache-dir --no-index --no-build-isolation --no-deps --prefix=/install ./encoding-library

## Stage 2: lean runtime image
FROM python:3.12-slim@sha256:df5f432ededef71dda688441d1e57f631b2427541ac6cce5cf65da41745d3f76
WORKDIR /app

# The server runs unprivileged: the code under /app and the packages are
# root's and read-only to it; it writes only to /tmp and its own home (caches).
RUN groupadd --system --gid 10001 engine \
    && useradd --system --uid 10001 --gid engine --create-home --home-dir /home/engine \
       --shell /usr/sbin/nologin engine

COPY --from=builder /install /usr/local

# The encoding the library's chunker counts tokens with, for RAG_TIKTOKEN_CACHE_DIR.
# It must load here, checked against its manifest, with no network. Without the
# variable tiktoken would download it in the middle of a chat.
COPY encoding-library/tiktoken_cache/ /opt/tiktoken_cache/
ENV RAG_TIKTOKEN_CACHE_DIR=/opt/tiktoken_cache
RUN --network=none PYTHONDONTWRITEBYTECODE=1 python -c "from encoding_library.core.chunk.recursive import encoding; assert encoding(cache_dir='/opt/tiktoken_cache').encode_ordinary('hello world') == [31373, 995]"

# The source tree keeps the engine, the cloud host and the ports apart
# (engine/, hosts/cloud/, ports/); the image copies both source roots flat into
# /app, so every module keeps its top-level name, as before the split.
COPY genai-engine/hosts/cloud/app.py .
COPY genai-engine/hosts/cloud/coding_jobs.py .
COPY genai-engine/hosts/cloud/durable_runtime.py .
COPY genai-engine/hosts/cloud/mcp_bridge.py .
COPY genai-engine/hosts/cloud/replies_due.py .
COPY genai-engine/hosts/cloud/run_cleanup.py .
COPY genai-engine/hosts/cloud/run_events.py .
COPY genai-engine/hosts/cloud/service_auth.py .
COPY genai-engine/hosts/cloud/storable.py .
COPY genai-engine/hosts/cloud/turn_store.py .
COPY genai-engine/hosts/cloud/routes/ ./routes/
COPY genai-engine/engine/connectors_discovery.py .
COPY genai-engine/engine/content_logging.py .
COPY genai-engine/engine/models.py .
COPY genai-engine/engine/price_map.py .
COPY genai-engine/engine/runs.py .
COPY genai-engine/engine/streaming.py .
COPY genai-engine/engine/turn_setup.py .
COPY genai-engine/engine/event_writer.py .
COPY genai-engine/engine/turn_semantics/ ./turn_semantics/
COPY genai-engine/engine/activity/ ./activity/
COPY genai-engine/engine/graph/ ./graph/
COPY genai-engine/engine/graph_tools/ ./graph_tools/
COPY genai-engine/engine/items/ ./items/
COPY genai-engine/engine/reference/ ./reference/
COPY genai-engine/engine/voice/ ./voice/
COPY genai-engine/ports/ ./ports/

# Price from the map bundled with the pinned litellm: no GitHub fetch at import
# (price_map.py refuses to start otherwise).
ENV LITELLM_LOCAL_MODEL_COST_MAP=True

EXPOSE 5001

USER engine

HEALTHCHECK --interval=30s --timeout=10s --start-period=90s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://localhost:5001/health')" || exit 1

# python app.py, not the uvicorn CLI: the app builds a dual-stack (v4+v6)
# socket itself — `uvicorn --host ::` is IPv6-only, which breaks Fly's
# IPv4 metrics scrape (see app.py __main__).
CMD ["python", "app.py"]

