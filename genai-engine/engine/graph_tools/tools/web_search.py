"""web_search: search the web for current information.

Backend-executed tool bound to the response generator: the model decides when
to search, writes its own query, and picks the recency window — unlike a fixed
graph node that searches on every turn with a static query.

Provider: Tavily (a plain HTTPS call, independent of which LLM provider the
request resolves to). The API key is the customer's own, resolved per request
by the host and delivered through context.secrets (credential_ref
"WEB_SEARCH"); there is deliberately no platform-wide fallback key — a
customer without a stored key has no web search. A missing key or an upstream
failure degrades to a plain message the model can act on (it may answer from
its own knowledge or retry), never an exception that aborts the turn.

Self-contained: imports only stdlib, httpx and the host's gateway port (lazily in run(), like
the other tools import their renderers), so the package stays extractable.
"""
import logging
import re
import time

from content_logging import redact
from graph_tools.base import UNAVAILABLE_TOOLS_KEY, GraphTool, Source, ToolContext, ToolResult

logger = logging.getLogger(__name__)

_TAVILY_URL = "https://api.tavily.com/search"
_REQUEST_TIMEOUT_SECONDS = 15.0
_DEFAULT_MAX_RESULTS = 5
# Results beyond ~5 are rarely cited and mostly inflate the context the model
# re-reads every loop round, so the cap equals the default and max_results is
# no longer advertised in the schema (still accepted and clamped if passed).
_MAX_RESULTS_CAP = 5
_DEFAULT_NEWS_DAYS = 7
_DEFAULT_SEARCH_DEPTH = "basic"
# Tavily bills 'advanced' at 2x 'basic' — see https://docs.tavily.com pricing.
# Cost and Usage's Web Search page prices on these exact counts (see
# record_web_search_usage).
_CREDITS_PER_SEARCH_DEPTH = {"basic": 1, "advanced": 2}
# Tavily answers a longer query with 400 "Query is too long. Max query length
# is 400 characters." (help.tavily.com, "Optimizing Your Query"). Only steers
# the model via the schema: the API is the authority on the limit, and its
# reason reaches the model when it rejects a request (see _provider_reason).
_QUERY_CHAR_GUIDE = 400
# Statuses Tavily uses for a request it refuses as malformed. Re-sending the
# same request cannot succeed; changing what the reason names can.
_INVALID_REQUEST_STATUSES = (400, 422)
# The include/exclude_domains forms Tavily's 400 names as the only accepted
# ones — 'example.com', 'api.example.com', '*.example.com',
# 'example.com/blog/*' — matched per part by _clean_domains.
_DOMAIN_HOST = re.compile(r"(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+", re.ASCII)
_DOMAIN_PATH = re.compile(r"[A-Za-z0-9._~%*/-]+", re.ASCII)
_DOMAIN_SEPARATORS = re.compile(r"[,;\s]+")
_URL_SCHEME = re.compile(r"^[a-z][a-z0-9+.-]*://", re.IGNORECASE)


def _count_search(status: str, elapsed: float | None = None) -> None:
    """web_search_total counts calls that reached (or tried to reach) the
    search provider — never results served from a pool — so it is the number
    to watch for spend. Imported lazily and best-effort to keep the package
    extractable."""
    try:
        from encoding_library.observability import count, observe
        count("web_search_total", status=status)
        if elapsed is not None:
            observe("web_search_duration_seconds", elapsed, status=status)
    except Exception:
        logger.debug("web_search: metrics unavailable", exc_info=True)


def _clean_domains(value) -> tuple[list[str], int]:
    """Reduce a model-supplied domain list to entries Tavily accepts, and
    count the entries that had nothing usable. Non-lists become [].

    Tavily takes a domain, subdomain, '*.' wildcard or domain path and fails
    the WHOLE search with 400 on any other entry ("Query strings, fragments,
    and regex are not supported"). Models pass page URLs, comma-joined lists,
    site names and regex, so each entry loses its scheme/'site:', query,
    fragment, port and trailing slash; a path Tavily could not read falls
    back to its site; and what is still not a domain is dropped."""
    if not isinstance(value, list):
        return [], 0
    out: list[str] = []
    dropped = 0
    for item in value:
        usable = False
        for token in _DOMAIN_SEPARATORS.split(item) if isinstance(item, str) else []:
            d = _URL_SCHEME.sub("", token.removeprefix("site:"))
            d = d.split("?", 1)[0].split("#", 1)[0].rstrip("/")
            host, _, path = d.partition("/")
            host = host.split(":", 1)[0].rstrip(".").lower()
            if not _DOMAIN_HOST.fullmatch(host):
                continue
            usable = True
            d = f"{host}/{path}" if path and _DOMAIN_PATH.fullmatch(path) else host
            if d not in out:
                out.append(d)
        if not usable and (not isinstance(item, str) or item.strip()):
            dropped += 1
    return out, dropped


def _https_url(value) -> str:
    """Only https icon URLs reach clients: an http image is blocked (iOS App
    Transport Security) or downgrades the page (mixed content on the web)."""
    url = value.strip() if isinstance(value, str) else ""
    return url if url.startswith("https://") else ""


def _provider_reason(exc: Exception) -> str:
    """Tavily's own explanation of a failed call, from its error body —
    {"detail": {"error": "..."}}, or FastAPI's {"detail": [{"loc", "msg"}]} on
    a 422 (the rejected input values are left out). "" when there is none: a
    transport error, an empty or non-JSON body. httpx's exception text only
    names the status and URL, so without this the reason is lost."""
    try:
        detail = exc.response.json().get("detail")
    except Exception:
        return ""
    if isinstance(detail, dict):
        reason = detail.get("error")
    elif isinstance(detail, list):
        reason = "; ".join(
            f"{'.'.join(str(p) for p in (d.get('loc') or [])[1:])}: {d.get('msg')}"
            for d in detail if isinstance(d, dict)
        )
    else:
        reason = detail
    return str(reason or "").strip()[:300]


def _payload_shape(payload: dict) -> str:
    """What was sent, for the FAILED log line: sizes and settings only, never
    the query text — production logs carry no user content (content_logging)."""
    return (
        f"query_chars={len(payload['query'])} topic={payload['topic']} "
        f"search_depth={payload['search_depth']} days={payload.get('days', '-')} "
        f"include_domains={len(payload.get('include_domains') or [])} "
        f"exclude_domains={len(payload.get('exclude_domains') or [])}"
    )


def _sources_from_data(data: dict) -> list[Source]:
    """Map Tavily's payload into structured Source objects. Publish dates
    (populated by Tavily on the "news" topic) are surfaced so the model can
    prefer the most recent sources and flag stale information. The host owns
    numbering, so nothing here carries an index."""
    return [
        Source(
            title=(r.get("title") or "").strip(),
            url=(r.get("url") or "").strip(),
            content=(r.get("content") or "").strip(),
            published_date=(r.get("published_date") or "").strip(),
            favicon=_https_url(r.get("favicon")),
        )
        for r in (data.get("results") or [])
    ]


class WebSearchTool(GraphTool):
    name = "web_search"
    # Sort key under which the proxy stores this tool's credentials in
    # CustomerToolCredentials (see the table comment in the CDK).
    credential_ref = "WEB_SEARCH"
    shareable = True
    description = (
        "Search the web for current, recent, or factual information. Call this "
        "whenever answering well depends on information that may have changed "
        "since your training, or that you are not certain about: news and current "
        "events, prices, schedules, releases, people's current roles, sports "
        "results, weather, or anything the user frames as 'latest', 'current', "
        "'today', or 'recent'. Prefer searching over guessing. Write a focused, "
        "keyword query, and for time-sensitive topics set topic='news'. To limit "
        "the search to specific sites, pass include_domains (e.g. "
        "['docs.anthropic.com']) rather than a 'site:' operator inside the query "
        "— the query is matched as plain text, so 'site:' there does not work. "
        "One well-chosen search is usually enough. Search again only if the "
        "results come back empty or clearly off-target — and then refine the "
        "query rather than re-running variations of it. Avoid issuing several "
        "overlapping searches for the same question."
    )
    parameters = {
        "type": "object",
        "properties": {
            "purpose": {
                "type": "string",
                "description": (
                    "One short sentence for the user: what this search should "
                    "establish and why you need it, e.g. 'Check whether the funded "
                    "startups in this space sell to small practices'."
                ),
            },
            "query": {
                "type": "string",
                "description": (
                    "The search query. Make it specific and keyword-focused rather "
                    "than a full sentence, e.g. 'Anthropic Claude latest model release'. "
                    f"Keep it under {_QUERY_CHAR_GUIDE} characters — it is a search "
                    "query, not the task description."
                ),
            },
            "topic": {
                "type": "string",
                "enum": ["general", "news"],
                "description": (
                    "Use 'news' for time-sensitive / current-events queries — results "
                    "are ranked by recency and carry publish dates. Use 'general' "
                    "(default) for evergreen or reference questions."
                ),
            },
            "days": {
                "type": "integer",
                "description": (
                    "For topic='news' only: how many days back to search "
                    f"(default {_DEFAULT_NEWS_DAYS}). Lower it for breaking news, "
                    "raise it for slower-moving stories."
                ),
            },
            "search_depth": {
                "type": "string",
                "enum": ["basic", "advanced"],
                "description": (
                    "Use 'advanced' for queries needing deeper, more thorough results — "
                    "technical research, comparisons, or anything 'basic' came back thin "
                    "or off-target for. 'advanced' costs more search credits, so reach for "
                    "it only when a query genuinely needs the extra depth. Use 'basic' "
                    "(default) for most lookups."
                ),
            },
            # max_results is deliberately NOT advertised: models asked for the
            # cap whenever offered one. run() still clamps a value a model
            # passes anyway.
            "include_domains": {
                "type": "array",
                "items": {"type": "string"},
                "description": (
                    "Restrict results to these domains, e.g. ['docs.anthropic.com', "
                    "'github.com']. Use this instead of a 'site:' operator in the query. "
                    "One bare domain per entry — not a page URL or a site's name."
                ),
            },
            "exclude_domains": {
                "type": "array",
                "items": {"type": "string"},
                "description": "Drop results from these domains.",
            },
        },
        "required": ["purpose", "query"],
    }

    async def run(self, args: dict, context: ToolContext) -> ToolResult:
        query = (args.get("query") or "").strip()
        if not query:
            return ToolResult(content="Error: query is empty — pass a search query.")

        credentials = context.secrets(self.credential_ref, _TAVILY_URL, {}) or {}
        api_key = credentials.get("api_key")
        if not api_key:
            logger.warning(
                "web_search: customer=%s has no stored Tavily key", context.customer_id
            )
            _count_search("missing_key")
            return ToolResult(
                content=(
                    "Web search is unavailable right now (search is not configured). "
                    "Answer from your own knowledge if you can, and tell the user the "
                    "information may not be current."
                )
            )

        topic = args.get("topic") if args.get("topic") in ("general", "news") else "general"
        search_depth = args.get("search_depth") if args.get("search_depth") in _CREDITS_PER_SEARCH_DEPTH \
            else _DEFAULT_SEARCH_DEPTH
        try:
            max_results = int(args.get("max_results") or _DEFAULT_MAX_RESULTS)
        except (TypeError, ValueError):
            max_results = _DEFAULT_MAX_RESULTS
        max_results = max(1, min(max_results, _MAX_RESULTS_CAP))

        payload: dict = {
            "query": query,
            "max_results": max_results,
            "search_depth": search_depth,
            "topic": topic,
            "include_answer": False,
            # Each result's site icon, shown next to the source in the client's
            # activity panel so readers can tell where a result came from.
            "include_favicon": True,
        }
        if topic == "news":
            try:
                days = int(args.get("days") or _DEFAULT_NEWS_DAYS)
            except (TypeError, ValueError):
                days = _DEFAULT_NEWS_DAYS
            payload["days"] = max(1, days)
        # Domain scoping is a first-class Tavily param; the model should reach
        # for these rather than a 'site:' operator, which Tavily matches as
        # literal query text and returns junk for.
        for field in ("include_domains", "exclude_domains"):
            domains, dropped = _clean_domains(args.get(field))
            if domains:
                payload[field] = domains
            if dropped:
                # Counts only: the entries can name what the user asked about.
                logger.warning(
                    "web_search: dropped %d of %d %s entries that are not domains",
                    dropped, len(args[field]), field,
                )

        logger.info(
            "web_search: customer=%s topic=%s search_depth=%s max_results=%d query='%s'",
            context.customer_id, topic, search_depth, max_results, redact(query, 100),
        )
        started = time.perf_counter()
        try:
            data = await self._search(payload, api_key)
            # Tavily bills the call itself, not the result count — record usage
            # as soon as the request succeeds, even if 0 results come back.
            self._record_usage(context.customer_id, search_depth)
            _count_search("ok", time.perf_counter() - started)
        except Exception as e:
            _count_search("error", time.perf_counter() - started)
            status = getattr(getattr(e, "response", None), "status_code", None)
            reason = _provider_reason(e)
            # Production logs only WARNING and up, so this line has to name the
            # customer itself: the INFO line above never reaches them.
            logger.error(
                "web_search: FAILED for customer=%s — %s%s [%s]",
                context.customer_id, e, f" — provider says: {redact(reason)}" if reason else "",
                _payload_shape(payload), exc_info=True,
            )
            # Tavily's auth/quota statuses are terminal for the whole turn —
            # retrying with a new query cannot succeed, so say that outright
            # instead of inviting the retry loop the generic message allows,
            # and mark the tool unavailable so the host stops calling Tavily
            # for the rest of the turn (later rounds and subagents included).
            # 432 = key/plan limit exceeded, 433 = pay-as-you-go cap, per
            # https://docs.tavily.com (401 = invalid key).
            if status in (432, 433):
                return self._unavailable(
                    "Web search is unavailable: the search provider account for "
                    "the connected API key is out of credits or "
                    "over its plan limit. Retrying will not help, with another "
                    "query or through a subagent. Answer from "
                    "your own knowledge, note it may not be current, and tell "
                    "the user their web-search credits are exhausted."
                )
            if status == 401:
                return self._unavailable(
                    "Web search is unavailable: the connected "
                    "search API key was rejected as invalid. "
                    "Retrying will not help, with another query or through a "
                    "subagent. Answer from your own knowledge, "
                    "note it may not be current, and tell the user their "
                    "web-search API key needs to be corrected in settings."
                )
            # A malformed request (e.g. an over-long query) fails the same way
            # however often it is re-sent, and "try a different query" alone
            # had the model re-sending near-copies of it — so pass Tavily's
            # reason through for the model to fix the request.
            if status in _INVALID_REQUEST_STATUSES:
                return ToolResult(
                    content=(
                        "Web search rejected the request as invalid"
                        + (f": {reason.rstrip('.')}." if reason else f" (HTTP {status}).")
                        + " Sending the same request again will fail the same way. "
                        "Fix what it names — e.g. shorten the query to a few "
                        f"keywords (under {_QUERY_CHAR_GUIDE} characters), or drop "
                        "or simplify include_domains/exclude_domains — and search "
                        "again, or answer from your own knowledge and note that it "
                        "may not be current."
                    )
                )
            return ToolResult(
                content=(
                    f"Web search failed for '{query}'. Try again with a different "
                    "query, or answer from your own knowledge and note that it may "
                    "not be current."
                )
            )

        sources = _sources_from_data(data)
        logger.info("web_search: returned %d result(s)", len(sources))
        if not sources:
            return ToolResult(content=f"No web results found for '{query}'.")
        # A short preamble only — the host appends the numbered source list and
        # the citation instruction, so numbering stays consistent across calls.
        preamble = (
            f"Web search results for '{query}' (topic: {topic}). Base your answer "
            "on the sources below, preferring the most recent, and note when "
            "information may be outdated."
        )
        return ToolResult(content=preamble, sources=sources)

    def _unavailable(self, message: str) -> ToolResult:
        return ToolResult(content=message, state_patch={UNAVAILABLE_TOOLS_KEY: {self.name: message}})

    @staticmethod
    def _record_usage(customer_id: str, search_depth: str) -> None:
        """Best-effort: never let a usage-recording failure affect a
        successful search. See encoding_library.utils.usage_tracking —
        record_web_search_usage writes raw credit counts only (no pricing
        here); genai-proxy-server's UsageSummaryService prices them at read
        time against the admin rate card, same as Vector DB."""
        import ports

        if ports.installed("gateway") is not None:
            return
        try:
            from encoding_library.utils.usage_tracking import record_web_search_usage
            credits = _CREDITS_PER_SEARCH_DEPTH[search_depth]
            record_web_search_usage(customer_id, search_depth, credits)
        except Exception:
            logger.warning(
                "web_search: failed to record usage for customer=%s", customer_id, exc_info=True
            )

    async def _search(self, payload: dict, api_key: str) -> dict:
        """POST to Tavily with a light retry on transient network errors — the
        model can also retry by calling the tool again, so this stays minimal."""
        import httpx

        import ports

        gateway = ports.installed("gateway")
        last_exc: Exception | None = None
        for attempt in range(2):
            try:
                client = (gateway.async_http_client("tavily", timeout=_REQUEST_TIMEOUT_SECONDS) if gateway
                          else httpx.AsyncClient(timeout=_REQUEST_TIMEOUT_SECONDS))
                async with client:
                    response = await client.post(
                        gateway.base_url("tavily") + "/search" if gateway else _TAVILY_URL,
                        json=payload,
                        headers={"Authorization": f"Bearer {api_key}"},
                    )
                    response.raise_for_status()
                    return response.json()
            except (httpx.TransportError, httpx.TimeoutException) as e:
                last_exc = e
                logger.warning("web_search: transient error (attempt %d) — %s", attempt + 1, e)
        raise last_exc  # type: ignore[misc]
