"""
The durable LLM step under DBOS's own retry loop, on DBOS over SQLite, for
tests/test_llm_rate_limit_wait.py. Not a test module.

    python tests/rate_limit_child.py <sqlite file>

The model's first call fails the way OpenAI's Responses stream does when a
rate limit is hit ("Please try again in 0.6s."), the second answers "ok".
Prints "<attempts> <seconds between them> <answer>".
"""
import asyncio
import os
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

os.environ["DATABASE_URL"] = f"sqlite:///{sys.argv[1]}"
os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")

import hosts.cloud  # noqa: E402,F401  puts the engine and cloud roots on sys.path
import durable_runtime  # noqa: E402,F401  constructs DBOS on the SQLite file
import httpx  # noqa: E402
import openai  # noqa: E402
from dbos import DBOS  # noqa: E402
from langchain_core.messages import AIMessage  # noqa: E402

import graph.nodes.llm_node as llm_node  # noqa: E402

calls: list[float] = []


class _RateLimitedOnce:
    async def ainvoke(self, messages):
        calls.append(time.monotonic())
        if len(calls) == 1:
            message = "Rate limit reached for gpt-6-sol on tokens per min (TPM). Please try again in 0.6s."
            raise openai.APIError(message, httpx.Request("POST", "https://api.openai.com/v1/responses"),
                                  body={"message": message, "code": "rate_limit_exceeded"})
        return AIMessage(content="ok")


llm_node.platform_key_credentials = lambda *args, **kwargs: {}
llm_node.resolve_credentials = lambda *args, **kwargs: {"openai_api_key": "test"}
llm_node._build_llm_and_structured = lambda *args, **kwargs: (_RateLimitedOnce(), None)


@DBOS.workflow(name="rate_limit_run")
async def rate_limit_run() -> str:
    out = await llm_node._durable_llm_invoke("openai", "c", "gpt-6-sol", 100, [], False, [], None, None, [])
    return out["response"].content


async def main():
    DBOS.launch()
    try:
        handle = await DBOS.start_workflow_async(rate_limit_run)
        answer = await handle.get_result()
        print(len(calls), f"{calls[1] - calls[0]:.3f}" if len(calls) > 1 else "-", answer)
    finally:
        DBOS.destroy()


asyncio.run(main())
