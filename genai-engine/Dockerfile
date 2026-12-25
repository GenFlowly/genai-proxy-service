## Stage 1: compile Python packages that need C extensions
FROM python:3.11-slim AS builder
WORKDIR /build
RUN apt-get update && apt-get install -y --no-install-recommends build-essential \
    && rm -rf /var/lib/apt/lists/*
# Install from the exact-pin lock (compiled from requirements.txt by
# scripts/compile-python-locks.sh) so a rebuild can never silently
# re-resolve dependencies.
COPY requirements.lock.txt .
RUN pip install --no-cache-dir --prefix=/install -r requirements.lock.txt

## Stage 2: lean runtime image
FROM python:3.11-slim
WORKDIR /app

COPY --from=builder /install /usr/local
# The source tree keeps the engine, the cloud host and the ports apart
# (engine/, hosts/cloud/, ports/); the image copies both source roots flat into
# /app, so every module keeps its top-level name, as before the split.
COPY hosts/cloud/app.py .
COPY hosts/cloud/coding_jobs.py .
COPY hosts/cloud/durable_runtime.py .
COPY hosts/cloud/mcp_bridge.py .
COPY hosts/cloud/run_cleanup.py .
COPY hosts/cloud/run_events.py .
COPY hosts/cloud/service_auth.py .
COPY hosts/cloud/turn_store.py .
COPY hosts/cloud/routes/ ./routes/
COPY engine/content_logging.py .
COPY engine/models.py .
COPY engine/price_map.py .
COPY engine/runs.py .
COPY engine/streaming.py .
COPY engine/turn_setup.py .
COPY engine/turn_semantics/ ./turn_semantics/
COPY engine/activity/ ./activity/
COPY engine/graph/ ./graph/
COPY engine/graph_tools/ ./graph_tools/
COPY engine/items/ ./items/
COPY engine/reference/ ./reference/
COPY engine/voice/ ./voice/
COPY ports/ ./ports/

# Price from the map bundled with the pinned litellm: no GitHub fetch at import
# (price_map.py refuses to start otherwise).
ENV LITELLM_LOCAL_MODEL_COST_MAP=True

EXPOSE 5001

HEALTHCHECK --interval=30s --timeout=10s --start-period=90s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://localhost:5001/health')" || exit 1

# python app.py, not the uvicorn CLI: the app builds a dual-stack (v4+v6)
# socket itself — `uvicorn --host ::` is IPv6-only, which breaks Fly's
# IPv4 metrics scrape (see app.py __main__).
CMD ["python", "app.py"]

