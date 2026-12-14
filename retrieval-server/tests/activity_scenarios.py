"""Scripted turns for the activity recorder, and the golden logs they produce.

Each scenario is a timeline of hand-built LangGraph `astream_events` v2 events
on a fake clock. Running it through ActivityRecorder yields the activity log
written to tests/fixtures/activity/<name>.json; the component library and the
iOS app test their reducers against copies of those files, so these scenarios
are the shared contract. The numbers follow the design 6 boards.

Regenerate after a deliberate contract change:
    REGENERATE_ACTIVITY_FIXTURES=1 .venv/bin/python -m unittest tests.test_activity_recorder
"""
import json
import pathlib
from dataclasses import dataclass, field

from langchain_core.messages import AIMessage, AIMessageChunk, HumanMessage, SystemMessage, ToolMessage

from activity import ActivityRecorder
from activity.recorder import attach_step_order
from activity.schema import BRANCH_FINISHED_EVENT, CALL_FINISHED_EVENT, STEP_DETAIL, TURN_COMPLETED, TURN_ERROR, step_coding
from graph.route import result_key

FIXTURE_DIR = pathlib.Path(__file__).parent / "fixtures" / "activity"

MEMORY, AGENT, TOOLS, INPUT = "NODMEMORY01", "NODAGENT001", "NODTOOLS001", "NODINPUT001"
FOR_EACH, BRANCH_STEP, REPORT, REVIEWER, REVISE = "NODFOREACH1", "NODANSWER01", "NODREPORT01", "NODREVIEW01", "NODREVISE01"
ROUTE = "NODROUTE001"
PLAN, CODER, SUMMARY = "NODPLAN0001", "NODCODER001", "NODSUMMARY1"
DRAFT, APPROVAL = "NODDRAFT001", "NODAPPROVE1"
NODE_TYPES = {MEMORY: "MEMORY", AGENT: "RESPONSE_GENERATOR", TOOLS: "TOOL_EXECUTOR", INPUT: "HUMAN_INPUT",
              FOR_EACH: "FOR_EACH", BRANCH_STEP: "QUERY_ANALYZER", REPORT: "RESPONSE_GENERATOR",
              REVIEWER: "QUERY_ANALYZER", REVISE: "RESPONSE_GENERATOR", ROUTE: "ROUTE",
              PLAN: "GENERATION", CODER: "CODING_AGENT", SUMMARY: "GENERATION",
              DRAFT: "GENERATION", APPROVAL: "APPROVAL"}
NODE_NAMES = {MEMORY: "Memory", AGENT: "Agent", TOOLS: "Tools", INPUT: "Ask the user",
              FOR_EACH: "Each vendor answers", BRANCH_STEP: "Answer + claims", REPORT: "Report",
              REVIEWER: "Reviewer", REVISE: "Revise", ROUTE: "Verdict?",
              PLAN: "Plan the fix", CODER: "Fix it on the Mac", SUMMARY: "Tell them what changed",
              DRAFT: "Draft", APPROVAL: "Approval"}
STREAMING = {AGENT, DRAFT}
PERSONA = "You are a careful research assistant."
CLAIMS_OUTPUT = [{"key": "answer", "label": "Answer", "type": "text"},
                 {"key": "claims", "type": "list", "fields": [
                     {"key": "claim", "type": "text"},
                     {"key": "confidence", "label": "Confidence", "type": "choice", "choices": ["high", "medium", "low"]},
                     {"key": "source", "type": "text"}]}]
BRANCH_TEMPLATE = "{original_query}\n\nAnswer as {item.vendor} would, then list your claims."
NODE_CONFIGS = {
    AGENT: {"output_key": "generated_response"},
    FOR_EACH: {"steps": [BRANCH_STEP], "saves": "answers"},
    BRANCH_STEP: {"input_template": BRANCH_TEMPLATE, "output": json.dumps(CLAIMS_OUTPUT)},
    REPORT: {"input_template": "Question: {original_query}\n\nAnswers:\n{answers}", "output_key": "generated_response"},
    REVIEWER: {"input_template": "Review this report:\n{generated_response}",
               "output": [{"key": "verdict", "type": "choice", "choices": ["approved", "fixable"]},
                          {"key": "issues", "type": "text"}]},
    REVISE: {"input_template": "{generated_response}\n\nFix: {issues}", "output_key": "generated_response"},
    ROUTE: {"paths": [{"id": "fixable"}, {"id": "approved"}]},
    PLAN: {"input_template": "{original_query}", "output_key": "plan"},
    CODER: {"agent": "claude-code", "workspace": "website", "input_template": "Carry out this plan:\n{plan}",
            "time_limit_minutes": 30, "output_key": "coding_result"},
    SUMMARY: {"input_template": "Tell the person what changed:\n{coding_result}", "output_key": "generated_response"},
    DRAFT: {"output_key": "generated_response"},
    APPROVAL: {"show": DRAFT, "question": "Send this email?", "send_back": DRAFT, "max_rounds": 3},
}
# The graphs the scenarios run, as their records store them.
AGENT_GRAPH = {"entryPoint": MEMORY, "edges": json.dumps({
    "edges": [{"from": MEMORY, "to": AGENT}, {"from": TOOLS, "to": AGENT}],
    "conditional_edges": [{"from": AGENT, "condition_type": "tool_route",
                           "routes": {"builtin": TOOLS, "none": "__end__"}}]})}
FE_GRAPH = {"entryPoint": FOR_EACH, "edges": json.dumps({
    "edges": [{"from": FOR_EACH, "to": REPORT}, {"from": REPORT, "to": REVIEWER}, {"from": REVISE, "to": "__end__"}],
    "conditional_edges": [{"from": REVIEWER, "condition_key": "verdict", "condition_type": "value",
                           "routes": {"approved": "__end__", "fixable": REVISE}}]})}
RT_GRAPH = {"entryPoint": REVIEWER, "edges": json.dumps({
    "edges": [{"from": REVIEWER, "to": ROUTE}, {"from": REVISE, "to": "__end__"}],
    "conditional_edges": [{"from": ROUTE, "condition_type": "rules",
                           "routes": {"approved": "__end__", "fixable": REVISE, "__default__": "__end__"}}]})}


AP_GRAPH = {"entryPoint": DRAFT, "edges": json.dumps({
    "edges": [{"from": DRAFT, "to": APPROVAL}],
    "conditional_edges": [{"from": APPROVAL, "condition_type": "approval",
                           "routes": {"approved": "__end__", "changes": DRAFT, "not_approved": "__end__"}}]})}


CD_GRAPH = {"entryPoint": PLAN, "edges": json.dumps({
    "edges": [{"from": PLAN, "to": CODER}, {"from": CODER, "to": SUMMARY}, {"from": SUMMARY, "to": "__end__"}],
    "conditional_edges": []})}


def configs_for(graph_record: dict) -> dict:
    """NODE_CONFIGS as a run of `graph_record` holds them (with their step order)."""
    configs = {k: dict(v) for k, v in NODE_CONFIGS.items()}
    attach_step_order(graph_record, configs)
    return configs


class FakeClock:
    def __init__(self, start: float = 1000.0):
        self.t = start

    def __call__(self) -> float:
        return self.t


def _meta(node: str, nested: bool = False) -> dict:
    ns = f"{TOOLS}:task-1|subagent_generator:task-9" if nested else f"{node}:task"
    return {"langgraph_node": node, "langgraph_checkpoint_ns": ns}


def start(node: str, run: str, nested: bool = False) -> dict:
    return {"event": "on_chain_start", "name": node, "run_id": run, "metadata": _meta(node, nested), "data": {}}


def end(node: str, run: str, output: dict, nested: bool = False) -> dict:
    return {"event": "on_chain_end", "name": node, "run_id": run, "metadata": _meta(node, nested),
            "data": {"output": output}}


def stream(node: str, text: str, nested: bool = False) -> dict:
    return {"event": "on_chat_model_stream", "name": "ChatOpenAI", "run_id": "llm",
            "metadata": _meta(node, nested), "data": {"chunk": AIMessageChunk(content=text)}}


def calling(node: str, nested: bool = False) -> dict:
    """The first streamed piece of a tool call."""
    chunk = AIMessageChunk(content="", tool_call_chunks=[{"name": "web_search", "args": "", "id": "call", "index": 0}])
    return {"event": "on_chat_model_stream", "name": "ChatOpenAI", "run_id": "llm",
            "metadata": _meta(node, nested), "data": {"chunk": chunk}}


def model_start(node: str, system: str, prompt, before: tuple = (), after: tuple = (), nested: bool = False,
                metadata: dict | None = None, parents: list | None = None) -> dict:
    """A model call of `node`'s step: its system message, the conversation
    `before` the prompt, the prompt (text or content blocks) and what follows
    it (a tool loop's replayed rounds and round line)."""
    messages = [SystemMessage(content=system), *before, HumanMessage(content=prompt), *after]
    return {"event": "on_chat_model_start", "name": "ChatOpenAI", "run_id": "llm",
            "metadata": metadata or _meta(node, nested), "parent_ids": parents or [],
            "data": {"input": {"messages": [messages]}}}


def call_done(node: str, facts: dict, nested: bool = False) -> dict:
    return {"event": "on_custom_event", "name": CALL_FINISHED_EVENT, "run_id": "custom",
            "metadata": _meta(node, nested), "data": facts}


def trace(prompt: str, response: str = "", round_no: int | None = None, max_rounds: int | None = None) -> list:
    entry = {"node": "RESPONSE_GENERATOR", "prompt": prompt, "response": response}
    if round_no is not None:
        entry.update({"round": round_no, "max_rounds": max_rounds})
    return [entry]


def tool_call(call_id: str, query: str, purpose: str, topic: str = "general") -> dict:
    args = {"purpose": purpose, "query": query}
    if topic != "general":
        args["topic"] = topic
    return {"id": call_id, "name": "web_search", "args": args}


def source(index: int, title: str, url: str, date: str = "") -> dict:
    domain = url.split("/")[2]
    entry = {"index": index, "title": title, "url": url, "favicon": f"https://{domain}/favicon.ico"}
    if date:
        entry["published_date"] = date
    return entry


def call_entry(call: dict, seq: int, mode: str, duration_ms: int, sources: list,
               excerpt: str = "", error=None, details=None) -> dict:
    entry = {
        "id": call["id"], "seq": seq, "name": call["name"], "args": call["args"], "mode": mode,
        "duration_ms": duration_ms,
        "result_count": None if error else len(sources),
        "result_excerpt": None if error else (excerpt or f"Web search results for '{call['args']['query']}'."),
        "sources": sources, "artifacts": [], "error": error,
    }
    if details:
        entry["details"] = details
    return entry


def facts_of(entry: dict) -> dict:
    """What the tool executor reports the moment one call finishes."""
    return {k: entry[k] for k in ("id", "seq", "name", "mode", "duration_ms", "result_count", "error")}


def tools_output(entries: list, budget: dict | None = None, all_sources: list | None = None) -> dict:
    trace_entry = {"node": "TOOL_EXECUTOR", "calls": entries}
    if budget:
        trace_entry["budget"] = budget
    out = {"trace": [trace_entry], "tool_calls": None, "generated_response": None}
    if all_sources:
        out["tool_sources"] = all_sources
    return out


CORE_MEMORIES = [
    "Works as a software engineer.",
    "Prefers free and open-source tools.",
    "Asked not to treat past topics as a chosen direction.",
    "Wants claims backed by measured data, not inference.",
    "Prefers short answers with the evidence linked.",
    "Is exploring ideas for a small software business.",
    "Has no interest in consumer social apps.",
    "Prefers bootstrapping over raising venture money.",
    "Can build web and iOS apps alone.",
    "Has limited time on weekday evenings.",
    "Prefers markets where buyers already pay for software.",
    "Distrusts vendor-funded market reports.",
    "Likes comparisons laid out as tables.",
    "Writes in US English.",
]
RECALLED_MEMORIES = [
    "Rejected three earlier wedge ideas for lacking buyer data.",
    "Asked last week which industries underuse their software budgets.",
]


def memory_output(core: list, recalled: list) -> dict:
    lines = ["## What you know about this user", "intro:"] + [f"- {m}" for m in core]
    if recalled:
        lines += ["", "## Possibly relevant background for this message", "intro:"] + [f"- {m}" for m in recalled]
    return {
        "memories_block": "\n".join(lines),
        "scratch": {"memories": "\n".join(lines), "memory_stats": {"core": len(core), "recalled": len(recalled)}},
    }


USER_PROMPT = "Those three wedges were guesses. Which of them actually have buyer data?"
REASON_1 = ("Those three wedges were inferences, not measured markets. I'm pulling actual "
            "adoption and funding data before naming anything.")
REASON_2 = ("The last pass was inference. I'm checking measured gaps — unused Medicare billing "
            "and similar hard numbers — and whether startups already own them.")
ANSWER = ("You're right to reject those. Two of the three had no buyer data, and \"no search "
          "results\" is not evidence of a gap. What the measured data does show: Chronic Care "
          "Management billing is used by under 5% of eligible practices [1], the unbilled dollars "
          "sit in practices with fewer than five physicians [3], and the two funded startups in "
          "that space sell to groups of ten or more [26] [27]. Legal aid has demand data [12] and "
          "labor-cost data [21] but no willingness-to-pay signal.")

R1 = [
    tool_call("call_a1", "US small business technology adoption by industry, Census ABS 2024-2025",
              "Find measured technology adoption by industry for small firms."),
    tool_call("call_a2", "industries lowest software spend highest labor cost small firms NAICS data",
              "Find industries that spend little on software but a lot on labor."),
    tool_call("call_a3", "best pre-seed funds for technology-driven startups 2026",
              "Check which investors fund this kind of small software business."),
]
R2 = [
    tool_call("call_b1", "Chronic Care Management software startups funding Series A TimeDoc ChartSpan ThoroughCare",
              "Check whether funded startups already own the CCM billing gap.", topic="news"),
    tool_call("call_b2", "unused CCM billing eligible practices percent",
              "Measure how much eligible CCM billing goes unused."),
    tool_call("call_b3", "ChartSpan ThoroughCare customers practice size",
              "See which practice sizes the funded vendors sell to."),
]

_R1_TITLES = [
    [("Evaluation of the Diffusion and Impact of the Chronic Care Management (CCM) Services", "https://www.cms.gov/priorities/innovation/data-and-reports/ccm-evaluation", "2023-06-01"),
     ("Connected Care Toolkit", "https://www.cms.gov/about-cms/agency-information/omh/connected-care-toolkit", ""),
     ("Chronic Care Management Reimbursement: Pitfalls & Potential", "https://www.ncbi.nlm.nih.gov/pmc/articles/PMC9000001/", "2022-03-14"),
     ("Annual Business Survey: Technology Characteristics", "https://www.census.gov/programs-surveys/abs/data/tables.html", "2025-01-30"),
     ("Small Business Technology Adoption, 2024", "https://www.census.gov/library/stories/2025/small-business-tech.html", "2025-02-11"),
     ("Digital Adoption by Firm Size", "https://www.oecd.org/digital/sme/adoption-2024.htm", "2024-11-05"),
     ("Technology Use by Industry Tables", "https://www.census.gov/data/tables/2024/econ/abs/tech-use.html", "2024-12-02"),
     ("AI and Software Use Among Small Employers", "https://www.nfib.com/surveys/technology-2025/", "2025-04-18"),
     ("The State of Small Business Software", "https://www.sba.gov/advocacy/state-small-business-software", "2024-09-23")],
    [("Justice Gap Research", "https://www.lsc.gov/initiatives/justice-gap-research", "2024-04-25"),
     ("Labor Productivity by Detailed Industry", "https://www.bls.gov/productivity/tables/detailed-industries.htm", "2025-03-27"),
     ("Employer Costs for Employee Compensation", "https://www.bls.gov/news.release/ecec.toc.htm", "2025-06-13"),
     ("Information Technology Spending by Industry", "https://www.census.gov/programs-surveys/ictu.html", "2024-08-20"),
     ("Legal Services Industry Profile", "https://www.bls.gov/iag/tgs/iag5411.htm", "2025-02-28"),
     ("Small Law Firm Technology Survey", "https://www.americanbar.org/groups/law_practice/resources/tech-survey/", "2024-10-10"),
     ("Home Health Care Services Wages", "https://www.bls.gov/oes/current/naics4_621600.htm", "2025-04-02"),
     ("Productivity and Costs by Industry: Selected Service-Providing Industries", "https://www.bls.gov/news.release/prin2.toc.htm", "2025-05-15")],
    [("Pre-seed funds to know in 2026", "https://techcrunch.com/2026/01/12/pre-seed-funds-2026/", "2026-01-12"),
     ("The best pre-seed investors, ranked", "https://www.crunchbase.com/lists/pre-seed-investors-2026", "2026-02-03"),
     ("How pre-seed rounds changed in 2025", "https://www.axios.com/pro/2025/12/18/pre-seed-rounds", "2025-12-18"),
     ("Seed investing report Q4 2025", "https://pitchbook.com/news/reports/q4-2025-seed", "2026-01-20"),
     ("A guide to pre-seed fundraising", "https://www.ycombinator.com/library/pre-seed-guide", ""),
     ("Micro VC funds focused on vertical software", "https://www.signal.nfx.com/lists/vertical-software", "2025-11-30"),
     ("Who funds health-care software at pre-seed", "https://www.fiercehealthcare.com/health-tech/pre-seed-2026", "2026-01-28"),
     ("Pre-seed valuations by sector", "https://carta.com/data/pre-seed-valuations-2025/", "2025-12-05")],
]
_R2_TITLES = [
    [("ThoroughCare raises Series A to expand care-management platform", "https://www.thoroughcare.net/news/series-a", "2026-03-04"),
     ("ChartSpan Medical Technologies: customers and pricing", "https://www.chartspan.com/customers", "2026-01-15"),
     ("TimeDoc Health: funding, investors", "https://www.crunchbase.com/organization/timedoc-health", "2025-10-01"),
     ("Care-management startups draw new money", "https://www.fiercehealthcare.com/health-tech/ccm-funding-2026", "2026-02-20")],
    [("CCM uptake among eligible beneficiaries remains low", "https://www.ncbi.nlm.nih.gov/pmc/articles/PMC9100002/", "2025-07-08"),
     ("Medicare Physician Fee Schedule: CCM utilization", "https://www.cms.gov/medicare/payment/fee-schedules/physician/ccm-utilization", "2025-11-01")],
    [],
]


def _numbered(groups: list, base: int) -> list:
    out, n = [], base
    for group in groups:
        rows = []
        for title, url, date in group:
            n += 1
            rows.append(source(n, title, url, date))
        out.append(rows)
    return out


R1_SOURCES = _numbered(_R1_TITLES, 0)
R2_SOURCES = _numbered(_R2_TITLES, 25)
ALL_SOURCES = [s for g in R1_SOURCES + R2_SOURCES for s in g]
CITED = [s for s in ALL_SOURCES if s["index"] in (1, 3, 12, 21, 26, 27)]

R1_ENTRIES = [
    call_entry(R1[0], 1, "run", 4600, R1_SOURCES[0]),
    call_entry(R1[1], 2, "run", 3900, R1_SOURCES[1]),
    call_entry(R1[2], 3, "run", 4200, R1_SOURCES[2]),
]
R2_ENTRIES = [
    call_entry(R2[0], 1, "run", 2400, R2_SOURCES[0]),
    call_entry(R2[1], 2, "run", 4600, R2_SOURCES[1]),
    call_entry(R2[2], 3, "run", 4900, R2_SOURCES[2], excerpt="No web results found for 'ChartSpan ThoroughCare customers practice size'."),
]


EARLIER_TURNS = (HumanMessage(content="Give me three wedge ideas for a small software business."),
                 AIMessage(content="1. Home-health scheduling. 2. Legal-aid intake. 3. Care-management billing."))


def _completed_timeline() -> list:
    system = f"{PERSONA}\n\n{memory_output(CORE_MEMORIES, RECALLED_MEMORIES)['memories_block']}"
    r1 = (AIMessage(content=REASON_1, tool_calls=[{**c, "type": "tool_call"} for c in R1]),
          *(ToolMessage(content=e["result_excerpt"], tool_call_id=e["id"]) for e in R1_ENTRIES))
    return [
        (0.00, start(MEMORY, "m1")),
        (0.40, end(MEMORY, "m1", memory_output(CORE_MEMORIES, RECALLED_MEMORIES))),
        (0.40, start(AGENT, "a1")),
        (0.40, model_start(AGENT, system, USER_PROMPT, EARLIER_TURNS)),
        (1.20, stream(AGENT, "Those three wedges were inferences, ")),
        (1.30, stream(AGENT, "not measured markets.")),
        (1.50, calling(AGENT)),
        (3.50, end(AGENT, "a1", {"generated_response": REASON_1, "tool_calls": R1,
                                 "trace": trace(USER_PROMPT, REASON_1)})),
        (3.50, start(TOOLS, "t1")),
        (7.60, call_done(TOOLS, facts_of(R1_ENTRIES[1]))),
        (7.90, call_done(TOOLS, facts_of(R1_ENTRIES[2]))),
        (8.30, call_done(TOOLS, facts_of(R1_ENTRIES[0]))),
        (8.30, end(TOOLS, "t1", tools_output(R1_ENTRIES, {"used": 3, "max": 6}, ALL_SOURCES[:25]))),
        (8.30, start(AGENT, "a2")),
        (8.30, model_start(AGENT, system, USER_PROMPT, EARLIER_TURNS, r1)),
        (9.10, stream(AGENT, "The last pass was inference.")),
        (9.40, calling(AGENT)),
        (11.20, end(AGENT, "a2", {"generated_response": REASON_2, "tool_calls": R2,
                                  "trace": trace(USER_PROMPT, REASON_2)})),
        (11.20, start(TOOLS, "t2")),
        (13.80, call_done(TOOLS, facts_of(R2_ENTRIES[0]))),
        (16.00, call_done(TOOLS, facts_of(R2_ENTRIES[1]))),
        (16.30, call_done(TOOLS, facts_of(R2_ENTRIES[2]))),
        (16.40, end(TOOLS, "t2", tools_output(R2_ENTRIES, {"used": 6, "max": 6}, ALL_SOURCES))),
        (16.40, start(AGENT, "a3")),
        (20.00, stream(AGENT, "You're right to reject those. ")),
        (20.10, stream(AGENT, "Two of the three had no buyer data.")),
        (21.00, stream(AGENT, ANSWER[65:])),
        (22.00, end(AGENT, "a3", {"generated_response": ANSWER, "trace": trace(USER_PROMPT, ANSWER)})),
    ]


# ----- denied searches: soft budget 3, hard cap 5 --------------------------------

D1 = [tool_call(f"call_d1{i}", q, p) for i, (q, p) in enumerate([
    ("open source CRM self-hosted 2026", "Find self-hosted CRMs that are actively maintained."),
    ("Twenty CRM release notes", "Check how active the leading open-source CRM is."),
    ("SuiteCRM vs EspoCRM comparison", "Compare the two older open-source CRMs."),
    ("open source CRM GitHub stars ranking", "Gauge community size."),
], start=1)]
D2 = [tool_call(f"call_d2{i}", q, p) for i, (q, p) in enumerate([
    ("Twenty CRM self-hosting requirements", "Check what self-hosting Twenty needs."),
    ("EspoCRM pricing extensions", "Check which EspoCRM features cost money."),
    ("SuiteCRM 8 performance", "Check whether SuiteCRM 8 is usable."),
], start=1)]
D3 = [tool_call(f"call_d3{i}", q, p) for i, (q, p) in enumerate([
    ("Twenty CRM docker compose memory", "Confirm Twenty's memory footprint."),
    ("EspoCRM docker image size", "Compare EspoCRM's footprint."),
], start=1)]

_D_SRC = [
    source(1, "Twenty: the open-source CRM", "https://github.com/twentyhq/twenty", "2026-10-30"),
    source(2, "Best open-source CRMs in 2026", "https://www.zdnet.com/article/best-open-source-crm-2026/", "2026-03-02"),
    source(3, "Twenty release notes", "https://twenty.com/releases", "2026-11-10"),
    source(4, "SuiteCRM vs EspoCRM", "https://www.g2.com/compare/suitecrm-vs-espocrm", ""),
    source(5, "Self-hosting Twenty", "https://twenty.com/developers/self-hosting", "2026-09-01"),
    source(6, "Twenty docker compose", "https://github.com/twentyhq/twenty/blob/main/packages/twenty-docker/docker-compose.yml", ""),
]
_SKIP = ("Web search skipped — this turn has already used 3 web search(es). Review the results you "
         "already have before searching again.")
_EXHAUSTED = ("Web search is no longer available this turn: the per-message search limit (5) has been "
              "reached. Do not call web_search again.")
DENIED_R1 = [
    call_entry(D1[0], 1, "run", 2100, [_D_SRC[0], _D_SRC[1]]),
    call_entry(D1[1], 2, "run", 1800, [_D_SRC[2]]),
    call_entry(D1[2], 3, "run", 2300, [_D_SRC[3]]),
    call_entry(D1[3], 4, "skip", 0, [], excerpt=_SKIP),
]
DENIED_R2 = [
    call_entry(D2[0], 1, "note", 1900, [_D_SRC[4]]),
    call_entry(D2[1], 2, "skip", 0, [], excerpt=_SKIP.replace("3 web", "4 web")),
    call_entry(D2[2], 3, "skip", 0, [], excerpt=_SKIP.replace("3 web", "4 web")),
]
DENIED_R3 = [
    call_entry(D3[0], 1, "note", 1700, [_D_SRC[5]]),
    call_entry(D3[1], 2, "exhausted", 0, [], excerpt=_EXHAUSTED),
]


def _denied_timeline() -> list:
    crm_q = "Which open-source CRM can I self-host on a small VPS?"
    return [
        (0.00, start(MEMORY, "m1")),
        (0.20, end(MEMORY, "m1", memory_output(CORE_MEMORIES[:3], []))),
        (0.20, start(AGENT, "a1")),
        (1.10, calling(AGENT)),
        (2.00, end(AGENT, "a1", {"generated_response": "", "tool_calls": D1, "trace": trace(crm_q)})),
        (2.00, start(TOOLS, "t1")),
        (2.00, call_done(TOOLS, facts_of(DENIED_R1[3]))),
        (3.80, call_done(TOOLS, facts_of(DENIED_R1[1]))),
        (4.10, call_done(TOOLS, facts_of(DENIED_R1[0]))),
        (4.30, call_done(TOOLS, facts_of(DENIED_R1[2]))),
        (4.40, end(TOOLS, "t1", tools_output(DENIED_R1, {"used": 3, "max": 5}, _D_SRC[:4]))),
        (4.40, start(AGENT, "a2")),
        (5.30, calling(AGENT)),
        (6.10, end(AGENT, "a2", {"generated_response": "I need the self-hosting requirements next.",
                                 "tool_calls": D2, "trace": trace(crm_q)})),
        (6.10, start(TOOLS, "t2")),
        (6.10, call_done(TOOLS, facts_of(DENIED_R2[1]))),
        (6.10, call_done(TOOLS, facts_of(DENIED_R2[2]))),
        (8.00, call_done(TOOLS, facts_of(DENIED_R2[0]))),
        (8.10, end(TOOLS, "t2", tools_output(DENIED_R2, {"used": 4, "max": 5}, _D_SRC[:5]))),
        (8.10, start(AGENT, "a3")),
        (8.90, calling(AGENT)),
        (9.40, end(AGENT, "a3", {"generated_response": "", "tool_calls": D3, "trace": trace(crm_q)})),
        (9.40, start(TOOLS, "t3")),
        (9.40, call_done(TOOLS, facts_of(DENIED_R3[1]))),
        (11.10, call_done(TOOLS, facts_of(DENIED_R3[0]))),
        (11.20, end(TOOLS, "t3", tools_output(DENIED_R3, {"used": 5, "max": 5}, _D_SRC))),
        (11.20, start(AGENT, "a4")),
        (12.60, stream(AGENT, "Twenty is the one to try first [1]")),
        (14.00, end(AGENT, "a4", {"generated_response": "Twenty is the one to try first [1] [5].",
                                  "trace": trace(crm_q, "Twenty is the one to try first [1] [5].")})),
    ]


# ----- error: a failing call, then the provider fails the next round -------------

E1 = [tool_call("call_e1", "Medicare CCM eligible practices count 2025", "Count eligible practices."),
      tool_call("call_e2", "CCM billing code 99490 rate 2026", "Check the current payment rate.")]
ERROR_R1 = [
    call_entry(E1[0], 1, "run", 1500, [source(1, "CCM eligibility", "https://www.cms.gov/ccm-eligibility", "2025-05-01")]),
    call_entry(E1[1], 2, "run", 900, [], error="TimeoutError: search provider did not answer within 30s"),
]


def _error_timeline() -> list:
    q = "How many practices could bill CCM today?"
    return [
        (0.00, start(MEMORY, "m1")),
        (0.30, end(MEMORY, "m1", {})),
        (0.30, start(AGENT, "a1")),
        (1.20, calling(AGENT)),
        (1.90, end(AGENT, "a1", {"generated_response": "Two numbers decide this: eligible practices and the rate.",
                                 "tool_calls": E1, "trace": trace(q)})),
        (1.90, start(TOOLS, "t1")),
        (2.80, call_done(TOOLS, facts_of(ERROR_R1[1]))),
        (3.40, call_done(TOOLS, facts_of(ERROR_R1[0]))),
        (3.50, end(TOOLS, "t1", tools_output(ERROR_R1, {"used": 2, "max": 5}, ERROR_R1[0]["sources"]))),
        (3.50, start(AGENT, "a2")),
    ]


# ----- subagent: a spawned agent whose own graph events must not become steps -----

S1 = [{"id": "call_s1", "name": "spawn_agent",
       "args": {"purpose": "Compare the two funded CCM vendors on price and practice size.",
                "prompt": "Compare ChartSpan and ThoroughCare: pricing model, minimum practice size, "
                          "and who their typical customer is. Cite sources."}}]
_S_SRC = [source(1, "ChartSpan Medical Technologies: customers and pricing", "https://www.chartspan.com/customers", "2026-01-15"),
          source(2, "ThoroughCare pricing", "https://www.thoroughcare.net/pricing", "2026-02-01")]
SUB_ENTRY = call_entry(S1[0], 1, "run", 9400, _S_SRC,
                       excerpt="ChartSpan sells a done-for-you service to groups of 10+ physicians [1]; "
                               "ThoroughCare licenses software per practice [2].",
                       details={"subagent": "general", "subagent_trace": [
                           {"node": "RESPONSE_GENERATOR", "prompt": "Compare ChartSpan and ThoroughCare", "response": ""},
                           {"node": "TOOL_EXECUTOR", "calls": [{"name": "web_search", "args": {"query": "ChartSpan pricing"}}]},
                       ]})
SUB_ENTRY["result_count"] = 2


def _subagent_timeline() -> list:
    q = "Which of the two CCM vendors would sell to a three-doctor practice?"
    sub_call = tool_call("call_child1", "ChartSpan pricing", "child purpose")
    return [
        (0.00, start(MEMORY, "m1")),
        (0.30, end(MEMORY, "m1", memory_output(CORE_MEMORIES[:2], RECALLED_MEMORIES[:1]))),
        (0.30, start(AGENT, "a1")),
        (0.30, model_start(AGENT, PERSONA, q)),
        (1.60, calling(AGENT)),
        (2.10, end(AGENT, "a1", {"generated_response": "This needs a side-by-side, so I'll delegate the comparison.",
                                 "tool_calls": S1, "trace": trace(q)})),
        (2.10, start(TOOLS, "t1")),
        (2.20, start("subagent_generator", "c1", nested=True)),
        (2.20, model_start("subagent_generator", "You are a subagent.", S1[0]["args"]["prompt"], nested=True)),
        (3.00, stream("subagent_generator", "Searching vendor pages.", nested=True)),
        (3.20, calling("subagent_generator", nested=True)),
        (3.40, end("subagent_generator", "c1", {"tool_calls": [sub_call]}, nested=True)),
        (3.40, start("subagent_tools", "c2", nested=True)),
        (5.00, call_done("subagent_tools", facts_of(call_entry(sub_call, 1, "run", 1600, [])), nested=True)),
        (5.10, end("subagent_tools", "c2", tools_output([]), nested=True)),
        (11.50, call_done(TOOLS, facts_of(SUB_ENTRY))),
        (11.50, end(TOOLS, "t1", tools_output([SUB_ENTRY], None, _S_SRC))),
        (11.50, start(AGENT, "a2")),
        (13.00, stream(AGENT, "ThoroughCare.")),
        (14.20, end(AGENT, "a2", {"generated_response": "ThoroughCare would [2]; ChartSpan wants 10+ physicians [1].",
                                  "trace": trace(q)})),
    ]


def _memory_only_timeline() -> list:
    q = "Give me a one-line summary of what you know about my preferences."
    answer = "You like open-source tools, measured evidence, and short answers."
    return [
        (0.00, start(MEMORY, "m1")),
        (0.20, end(MEMORY, "m1", memory_output(CORE_MEMORIES[1:3], []))),
        (0.20, start(AGENT, "a1")),
        (0.80, stream(AGENT, "You like open-source tools, ")),
        (2.10, end(AGENT, "a1", {"generated_response": answer, "trace": trace(q, answer)})),
    ]


# ----- a tool loop that reaches its round cap ------------------------------------

LOOP_Q = "Compare the 2026 Mars rover missions and their launch dates."
LOOP_MAX = 4


def kb_call(call_id: str, query: str) -> dict:
    return {"id": call_id, "name": "search_knowledge_base", "args": {"query": query}}


L1 = [kb_call("call_l11", "Mars rover missions")]
L2 = [kb_call("call_l21", "Mars rover launch schedule 2026")]
L3 = [tool_call("call_l31", "2026 Mars rover launch window", "Find this year's launch windows."),
      tool_call("call_l32", "Rosalind Franklin rover launch date", "Check the European rover's date.")]
_L_SRC = [
    source(1, "Mars missions overview", "https://notes.example.com/mars-missions"),
    source(2, "Rover program notes", "https://notes.example.com/rover-program"),
    source(3, "Launch schedule 2026", "https://notes.example.com/launch-schedule-2026"),
    source(4, "Mars launch windows", "https://www.planetary.org/articles/mars-launch-windows", "2026-02-11"),
    source(5, "Rosalind Franklin rover", "https://www.esa.int/rosalind-franklin", "2026-05-20"),
    source(6, "ExoMars timeline", "https://en.wikipedia.org/wiki/ExoMars", ""),
]
LOOP_R1 = [call_entry(L1[0], 1, "run", 500, _L_SRC[0:2], excerpt="2 notes about Mars missions.")]
LOOP_R2 = [call_entry(L2[0], 1, "run", 600, _L_SRC[2:3], excerpt="1 note about the 2026 schedule.")]
LOOP_R3 = [call_entry(L3[0], 1, "run", 1200, _L_SRC[3:4]), call_entry(L3[1], 2, "run", 1500, _L_SRC[4:6])]
LOOP_REASON_2 = "The notes name the missions but not their dates; searching the schedule instead."
LOOP_ANSWER = ("Two rovers have 2026 launch windows: Rosalind Franklin in late 2026 [5] and a NASA "
               "sample-return lander in the same window [4]. Dates beyond that aren't confirmed.")


def _round_cap_timeline() -> list:
    def agent_end(run: str, round_no: int, out: dict) -> tuple:
        response = out.get("generated_response") or ""
        return end(AGENT, run, {**out, "trace": trace(LOOP_Q, response, round_no, LOOP_MAX)})

    def call(round_no: int) -> dict:
        replayed = tuple(m for entries in (LOOP_R1, LOOP_R2, LOOP_R3)[:round_no - 1] for m in (
            AIMessage(content="", tool_calls=[{"id": e["id"], "name": e["name"], "args": e["args"], "type": "tool_call"}
                                              for e in entries]),
            *(ToolMessage(content=e["result_excerpt"], tool_call_id=e["id"]) for e in entries)))
        return model_start(AGENT, f"{PERSONA}\n\n{memory_output(CORE_MEMORIES, RECALLED_MEMORIES)['memories_block']}",
                           LOOP_Q, after=replayed + (HumanMessage(content=f"This is round {round_no} of {LOOP_MAX}."),))
    return [
        (0.00, start(MEMORY, "m1")),
        (0.10, end(MEMORY, "m1", memory_output(CORE_MEMORIES, RECALLED_MEMORIES))),
        (0.10, start(AGENT, "a1")),
        (0.10, call(1)),
        (0.60, calling(AGENT)),
        (0.70, agent_end("a1", 1, {"generated_response": "", "tool_calls": L1})),
        (0.70, start(TOOLS, "t1")),
        (1.20, call_done(TOOLS, facts_of(LOOP_R1[0]))),
        (1.20, end(TOOLS, "t1", tools_output(LOOP_R1, None, _L_SRC[0:2]))),
        (1.20, start(AGENT, "a2")),
        (1.20, call(2)),
        (1.70, stream(AGENT, LOOP_REASON_2)),
        (1.80, calling(AGENT)),
        (1.90, agent_end("a2", 2, {"generated_response": LOOP_REASON_2, "tool_calls": L2})),
        (1.90, start(TOOLS, "t2")),
        (2.50, call_done(TOOLS, facts_of(LOOP_R2[0]))),
        (2.50, end(TOOLS, "t2", tools_output(LOOP_R2, None, _L_SRC[0:3]))),
        (2.50, start(AGENT, "a3")),
        (3.30, calling(AGENT)),
        (3.40, agent_end("a3", 3, {"generated_response": "", "tool_calls": L3})),
        (3.40, start(TOOLS, "t3")),
        (4.60, call_done(TOOLS, facts_of(LOOP_R3[0]))),
        (4.90, call_done(TOOLS, facts_of(LOOP_R3[1]))),
        (4.90, end(TOOLS, "t3", tools_output(LOOP_R3, {"used": 2, "max": 6}, _L_SRC))),
        (4.90, start(AGENT, "a4")),
        (4.90, call(4)),
        (5.80, stream(AGENT, LOOP_ANSWER[:60])),
        (6.90, agent_end("a4", 4, {"generated_response": LOOP_ANSWER})),
    ]


# ----- a For each over two vendors, then a report the reviewer approves ---------

FE_Q = "How tall is the Eiffel Tower, and when was it built?"
FE_LABELS = ["OpenAI · gpt-5.4-nano", "xAI · grok-4.3"]
FE_ANSWERS = [
    {"answer": "About 330 m; built 1887–1889.",
     "claims": [{"claim": "The Eiffel Tower is about 330 m tall.", "confidence": "high", "source": "general knowledge"},
                {"claim": "The Eiffel Tower was built from 1887 to 1889.", "confidence": "high",
                 "source": "general knowledge"}]},
    {"answer": "324 m including antennas; completed in 1889.",
     "claims": [{"claim": "The Eiffel Tower is 324 m tall including antennas.", "confidence": "medium",
                 "source": "general knowledge"},
                {"claim": "The Eiffel Tower was completed in 1889.", "confidence": "high",
                 "source": "general knowledge"}]},
]
FE_REPORT = "**Short answer:** about 330 m, built 1887–1889. xAI gives 324 m; OpenAI's 330 m is the current height."
FE_ROUTES = {REVIEWER: {"key": "verdict", "type": "value", "routes": {"approved": "__end__", "fixable": REVISE}}}


def _branch_meta(node: str, branch: int) -> dict:
    return {"langgraph_node": node, "langgraph_checkpoint_ns": f"{FOR_EACH}:task|{node}:task",
            "for_each": FOR_EACH, "for_each_branch": branch, "for_each_label": FE_LABELS[branch - 1]}


def branch_start(branch: int) -> dict:
    return {"event": "on_chain_start", "name": BRANCH_STEP, "run_id": f"b{branch}",
            "metadata": _branch_meta(BRANCH_STEP, branch), "data": {}}


def branch_call(branch: int) -> dict:
    vendor = ("openai", "xai")[branch - 1]
    prompt = BRANCH_TEMPLATE.replace("{original_query}", FE_Q).replace("{item.vendor}", vendor)
    return model_start(BRANCH_STEP, "Answer, then list each factual claim you made.", prompt,
                       metadata=_branch_meta(BRANCH_STEP, branch), parents=[f"b{branch}"])


def branch_text(branch: int, text: str) -> dict:
    return {"event": "on_chat_model_stream", "name": "ChatOpenAI", "run_id": "llm",
            "metadata": _branch_meta(BRANCH_STEP, branch), "parent_ids": [f"b{branch}"],
            "data": {"chunk": AIMessageChunk(content=text)}}


def branch_end(branch: int) -> dict:
    out = {**FE_ANSWERS[branch - 1], "trace": trace(FE_Q, json.dumps(FE_ANSWERS[branch - 1]))}
    return {"event": "on_chain_end", "name": BRANCH_STEP, "run_id": f"b{branch}",
            "metadata": _branch_meta(BRANCH_STEP, branch), "data": {"output": out}}


def branch_done(branch: int, duration_ms: int) -> dict:
    return {"event": "on_custom_event", "name": BRANCH_FINISHED_EVENT, "run_id": "custom",
            "metadata": _meta(FOR_EACH),
            "data": {"branch": branch, "label": FE_LABELS[branch - 1], "status": "ok", "duration_ms": duration_ms}}


def _for_each_timeline() -> list:
    review = {"scratch": {"verdict": "approved", "issues": ""},
              "trace": trace(f"Review this report:\n{FE_REPORT}", '{"verdict": "approved", "issues": ""}')}
    first = json.dumps(FE_ANSWERS[0], ensure_ascii=False)
    report_prompt = f"Question: {FE_Q}\n\nAnswers:\n{json.dumps(FE_ANSWERS, ensure_ascii=False)}"
    return [
        (0.00, start(FOR_EACH, "f1")),
        (0.05, branch_start(1)),
        (0.05, branch_start(2)),
        (0.05, branch_call(1)),
        (0.05, branch_call(2)),
        (1.00, branch_text(1, first[:40])),
        (1.20, branch_text(1, first[40:80])),
        (1.60, branch_text(1, first[80:])),
        (2.70, branch_end(1)),
        (2.70, branch_done(1, 2650)),
        (6.70, branch_end(2)),
        (6.70, branch_done(2, 6650)),
        (6.70, end(FOR_EACH, "f1", {"scratch": {"answers": FE_ANSWERS}})),
        (6.70, start(REPORT, "r1")),
        (6.70, model_start(REPORT, PERSONA, report_prompt)),
        (10.30, end(REPORT, "r1", {"generated_response": FE_REPORT, "trace": trace(report_prompt, FE_REPORT)})),
        (10.30, start(REVIEWER, "v1")),
        (10.30, model_start(REVIEWER, "You review reports for accuracy.", f"Review this report:\n{FE_REPORT}")),
        (11.60, end(REVIEWER, "v1", review)),
    ]


RT_ROUTES = {ROUTE: {"key": "", "type": "rules",
                     "routes": {"approved": "__end__", "fixable": REVISE, "__default__": "__end__"}}}
RT_REVISED = "**Short answer:** 330 m including antennas (2022 measurement), built 1887–1889."


def _route_timeline() -> list:
    review = {"verdict": "fixable", "issues": "The height lacks its year.",
              "trace": trace(FE_REPORT, '{"verdict": "fixable"}')}
    revise_prompt = f"{FE_REPORT}\n\nFix: {review['issues']}"
    return [
        (0.00, start(REVIEWER, "v1")),
        (0.00, model_start(REVIEWER, "You review reports for accuracy.", f"Review this report:\n{FE_REPORT}")),
        (1.30, end(REVIEWER, "v1", review)),
        (1.30, start(ROUTE, "g1")),
        (1.30, end(ROUTE, "g1", {"scratch": {result_key(ROUTE): "fixable"}})),
        (1.30, start(REVISE, "e1")),
        (1.30, model_start(REVISE, PERSONA, revise_prompt)),
        (4.10, end(REVISE, "e1", {"generated_response": RT_REVISED, "trace": trace(revise_prompt, RT_REVISED)})),
    ]


CD_Q = "The pricing page test fails after the plan rename. Fix it."
CD_PLAN = "Update the test's expected label from 'Pro' to 'Team', then run the tests."
CD_ANSWER = "The test still expected the old 'Pro' label. I changed it to 'Team'; all 214 tests pass."
CD_SUMMARY = "Fixed: the pricing test expected the old plan name. One line changed in pricing.test.ts."
CD_CODING = {"agent": "claude-code", "exit_status": 0,
             "files_changed": [{"path": "src/pricing.test.ts", "added": 1, "removed": 1}],
             "usage": {"inputTokens": 18200, "outputTokens": 950, "costUsd": 0.06},
             "diff_truncated": False, "response": CD_ANSWER}
HOLD = {"_hold": True}


def _published(step_id: str, node: str, events: list) -> dict:
    """An event the coding job's listener publishes into the run, not the recorder's."""
    return {"_published": step_coding(None, step_id, node, events)}


def _coding_timeline() -> list:
    coder_prompt = f"Carry out this plan:\n{CD_PLAN}"
    summary_prompt = f"Tell the person what changed:\n{CD_ANSWER}"
    return [
        (0.00, start(PLAN, "p1")),
        (0.00, model_start(PLAN, PERSONA, CD_Q)),
        (1.40, end(PLAN, "p1", {"scratch": {"plan": CD_PLAN}, "trace": trace(CD_Q, CD_PLAN)})),
        (1.40, start(CODER, "c1")),
        (1.40, HOLD),
        (2.10, _published(f"{CODER}:1", CODER, [
            {"seq": 1, "at": "2026-12-12T10:00:02Z", "type": "message", "text": "Looking at the failing test."},
            {"seq": 2, "at": "2026-12-12T10:00:03Z", "type": "file_read", "path": "src/pricing.test.ts"}])),
        (6.30, _published(f"{CODER}:1", CODER, [
            {"seq": 3, "at": "2026-12-12T10:00:06Z", "type": "file_edit", "path": "src/pricing.test.ts"},
            {"seq": 4, "at": "2026-12-12T10:00:07Z", "type": "command", "command": "npm test", "exitCode": 0,
             "durationMs": 3900}])),
        (11.20, start(CODER, "c2")),
        (11.20, end(CODER, "c2", {"scratch": {"coding_result": CD_ANSWER, "coding": CD_CODING},
                                  "trace": trace(coder_prompt, CD_ANSWER), "coding_runs": {CODER: 1}})),
        (11.20, start(SUMMARY, "s1")),
        (11.20, model_start(SUMMARY, PERSONA, summary_prompt)),
        (12.90, end(SUMMARY, "s1", {"generated_response": CD_SUMMARY, "trace": trace(summary_prompt, CD_SUMMARY)})),
    ]


# A real gpt-5.4-nano draft and its rewrite after the note (dev account, 2026-12-13).
AP_Q = ("Draft a short email to Sam Patel at Cedar Fence Co. asking to move the fence-painting quote visit "
        "from Tuesday to Thursday this week. Keep it friendly.")
AP_DRAFT1 = ("Subject: Fence-painting quote visit — Thursday?\n\nHi Sam Patel,  \n\nHope you’re doing well! I’m "
             "writing about the fence-painting quote visit currently scheduled for Tuesday. Would it be possible "
             "to move it to Thursday this week instead?  \n\nThanks so much—please let me know what time works "
             "best for you.  \n\nBest regards,  \n[Your Name]")
AP_DRAFT2 = ("Subject: Fence painting quote visit — Thursday?\n\nHi Sam,  \nHope you’re doing well! Would it be "
             "possible to move our fence-painting quote visit from Tuesday to **10:00 AM Thursday** this week?  "
             "\n\nThanks so much—looking forward to it.  \nBest,  \n[Your Name]")
AP_NOTE = "Suggest 10am on Thursday, and make it a bit shorter."
PAUSE, RESUME = {"_pause": True}, {"_resume": True}


def _decided(decision: str, round_: int, note: str | None = None) -> dict:
    """What the Approval step's node returns once the person has answered."""
    outcome = {"decision": decision, "round": round_, "max_rounds": 3, "question": "Send this email?", "shown": "Draft"}
    if note:
        outcome["note"] = note
    if decision == "changes":
        outcome["sent_back"] = "Draft"
    scratch = {f"approval:{APPROVAL}": outcome, "approval": outcome}
    if decision == "approve":
        scratch["approved"] = AP_DRAFT2 if round_ == 2 else AP_DRAFT1
    if decision == "changes":
        scratch[f"feedback:{DRAFT}"] = {"response": AP_DRAFT1, "note": note}
    return {"scratch": scratch}


def _draft(run: str, at: float, text: str, after: tuple = ()) -> list:
    """The Draft step writing `text` from `at`, streamed in two pieces over 3 s."""
    cut = len(text) // 2
    return [
        (at, start(DRAFT, run)),
        (at, model_start(DRAFT, PERSONA, AP_Q, after=after)),
        (at + 0.9, stream(DRAFT, text[:cut])),
        (at + 2.6, stream(DRAFT, text[cut:])),
        (at + 3.0, end(DRAFT, run, {"generated_response": text, "trace": trace(AP_Q, text)})),
    ]


def _asked(run: str, at: float) -> list:
    """The Approval step starts and the run pauses on it."""
    return [(at, start(APPROVAL, run)), (at, PAUSE)]


def _answered(run: str, at: float, decided: dict) -> list:
    """The person answers: the run resumes and the step runs again to its end."""
    return [(at, RESUME), (at, start(APPROVAL, run)), (at, end(APPROVAL, run, decided))]


def _approval_changes_timeline() -> list:
    rewrite_context = (AIMessage(content=AP_DRAFT1), HumanMessage(content=f"Please change this: {AP_NOTE}"))
    return [
        *_draft("d1", 0.00, AP_DRAFT1),
        *_asked("a1", 3.00),
        *_answered("a2", 41.00, _decided("changes", 1, AP_NOTE)),
        *_draft("d2", 41.00, AP_DRAFT2, after=rewrite_context),
        *_asked("a3", 44.00),
        *_answered("a4", 52.00, _decided("approve", 2)),
    ]


def _approval_answered_timeline(decision: str, answered_at: float) -> list:
    return [*_draft("d1", 0.00, AP_DRAFT1), *_asked("a1", 3.00), *_answered("a2", answered_at, _decided(decision, 1))]


def _approval_stopped_timeline() -> list:
    return [*_draft("d1", 0.00, AP_DRAFT1), *_asked("a1", 3.00)]



# ----- "Ask before using": calls asked one at a time before any of them run ------
# The queries are from real gpt-5.4-nano runs on the dev account (2026-12-13).
TA_Q = "What does a gallon of exterior paint for an old cedar fence cost at Home Depot right now? Search the web."
TA_NOTE = "Search homedepot.com only, and look for solid-color stain, not paint."
TA_A = tool_call("call_ta1", "Home Depot 1 gallon exterior paint price today cedar fence",
                 "Find current Home Depot price for a gallon of exterior paint suitable for wood/cedar fences.", topic="news")
TA_C = tool_call("call_ta2", "best exterior paint for old cedar fence", "Check which paint holds up on weathered cedar.")
TA_B = tool_call("call_ta3", "site:homedepot.com 1-gal exterior solid color stain price",
                 "Get current Home Depot price per gallon for exterior stain suitable for cedar fences.", topic="news")
_TA_SRC = [source(1, "Maximum 1 gal. Solid Color Exterior Stain and Sealer", "https://www.homedepot.com/p/325323758"),
           source(2, "Solid Color Exterior Wood Stain, 1 gal.", "https://www.homedepot.com/p/312044716")]


def _asked_entry(call: dict, seq: int, decision: str, text: str, note: str | None = None) -> dict:
    """A gated call the person didn't approve: it never ran, so no results."""
    entry = call_entry(call, seq, "run", 0, [], excerpt=text)
    entry["result_count"] = None
    entry["asked"] = {"decision": decision, **({"note": note} if note else {})}
    return entry


def _ran_entry(call: dict, seq: int, duration_ms: int, sources: list) -> dict:
    entry = call_entry(call, seq, "run", duration_ms, sources)
    entry["asked"] = {"decision": "approve"}
    return entry


def _facts(entry: dict) -> dict:
    return {**facts_of(entry), "asked": entry["asked"]}


def _tool_approval_timeline() -> list:
    changed = _asked_entry(TA_A, 1, "changes", "The person didn't run this and asked for changes: " + TA_NOTE, TA_NOTE)
    rejected = _asked_entry(TA_C, 2, "reject", "The person rejected this call. Don't try it again; carry on without it.")
    approved = _ran_entry(TA_B, 1, 3100, _TA_SRC)
    answer = "Home Depot lists a 1-gallon solid-color exterior stain at about $45 [1][2]."
    return [
        (0.00, start(AGENT, "a1")),
        (0.00, model_start(AGENT, PERSONA, TA_Q)),
        (1.20, calling(AGENT)),
        (1.60, end(AGENT, "a1", {"tool_calls": [TA_A, TA_C], "trace": trace(TA_Q)})),
        (1.60, start(TOOLS, "t1")), (1.60, PAUSE),
        (9.60, RESUME), (9.60, start(TOOLS, "t2")), (9.60, PAUSE),
        (14.60, RESUME), (14.60, start(TOOLS, "t3")),
        (14.60, call_done(TOOLS, _facts(changed))),
        (14.60, call_done(TOOLS, _facts(rejected))),
        (14.60, end(TOOLS, "t3", tools_output([changed, rejected]))),
        (14.60, start(AGENT, "a2")),
        (16.10, calling(AGENT)),
        (16.40, end(AGENT, "a2", {"tool_calls": [TA_B], "trace": trace(TA_Q)})),
        (16.40, start(TOOLS, "t4")), (16.40, PAUSE),
        (21.40, RESUME), (21.40, start(TOOLS, "t5")),
        (24.50, call_done(TOOLS, _facts(approved))),
        (24.50, end(TOOLS, "t5", tools_output([approved], None, _TA_SRC))),
        (24.50, start(AGENT, "a3")),
        (25.30, stream(AGENT, "Home Depot lists ")),
        (27.00, end(AGENT, "a3", {"generated_response": answer, "trace": trace(TA_Q, answer)})),
    ]

def _stopped_timeline() -> list:
    return [e for e in _completed_timeline() if e[0] <= 7.9]


@dataclass
class Scenario:
    name: str
    description: str
    timeline: list
    end_at: float | None
    outcome: str | None
    web_sources: list = field(default_factory=list)
    cited: list | None = None
    routes: dict | None = None
    graph: dict = field(default_factory=lambda: AGENT_GRAPH)
    stopped: bool = False


SCENARIOS = [
    Scenario("completed_six_searches", "Design 6 done boards: two search rounds, 22 s, 31 sources, 6 cited.",
             _completed_timeline(), 22.00, TURN_COMPLETED, CITED, [s["index"] for s in CITED]),
    Scenario("live_mid_turn", "Design 6 live board: the same turn at 14.3 s, second search round running.",
             [e for e in _completed_timeline() if e[0] <= 14.3], None, None, ALL_SOURCES[:25]),
    Scenario("denied_searches", "Soft budget 3, hard cap 5: run, note, skip and exhausted calls.",
             _denied_timeline(), 14.00, TURN_COMPLETED, [_D_SRC[0], _D_SRC[4]], [1, 5]),
    Scenario("error_turn", "A call fails, then the provider fails the next round; the turn ends in error.",
             _error_timeline(), 4.20, TURN_ERROR, ERROR_R1[0]["sources"]),
    Scenario("subagent_call", "A spawn_agent call; the child graph's events never become steps.",
             _subagent_timeline(), 14.20, TURN_COMPLETED, _S_SRC, [1, 2]),
    Scenario("memory_only", "No tools: memory, then the answer.", _memory_only_timeline(), 2.10, TURN_COMPLETED, []),
    Scenario("stopped_turn", "The user pressed Stop while the first search round ran; no turn.end.",
             _stopped_timeline(), None, None, []),
    Scenario("round_cap_loop", "A tool loop capped at 4 rounds: two knowledge searches, two web searches, "
             "then the last round answers without tools.",
             _round_cap_timeline(), 7.00, TURN_COMPLETED, [_L_SRC[3], _L_SRC[4]], [4, 5]),
    Scenario("for_each_branches", "A For each over two vendors, Report, then the Reviewer routes by its verdict.",
             _for_each_timeline(), 11.70, TURN_COMPLETED, [], routes=FE_ROUTES, graph=FE_GRAPH),
    Scenario("route_step", "The Reviewer, then a Route step sends the run down its fixable path to Revise.",
             _route_timeline(), 4.20, TURN_COMPLETED, [], routes=RT_ROUTES, graph=RT_GRAPH),
    Scenario("coding_step", "Plan, then a Coding agent step: the run waits on the Mac app with the step open, "
             "the runner's events go into it, and the resumed step ends with the agent's answer; then Summary.",
             _coding_timeline(), 13.00, TURN_COMPLETED, [], graph=CD_GRAPH),
    Scenario("approval_changes_then_approved", "Draft, then an Approval step: the person asks for changes, "
             "Draft rewrites with the note after its last response, and round 2 is approved. The waits "
             "(38 s and 8 s) aren't the agent's time.",
             _approval_changes_timeline(), 52.00, TURN_COMPLETED, [], graph=AP_GRAPH),
    Scenario("approval_rejected", "Draft, then an Approval step the person rejects in round 1.",
             _approval_answered_timeline("reject", 20.00), 20.00, TURN_COMPLETED, [], graph=AP_GRAPH),
    Scenario("approval_no_reply", "Draft, then an Approval step nobody answers: after the run's wait limit "
             "it goes down Not approved.",
             _approval_answered_timeline("no_reply", 3603.00), 3603.00, TURN_COMPLETED, [], graph=AP_GRAPH),
    Scenario("approval_stopped_while_waiting", "Draft, then the person presses Stop while the Approval step "
             "waits; no turn.end.",
             _approval_stopped_timeline(), None, None, [], graph=AP_GRAPH, stopped=True),
    Scenario("tool_approval_mixed", "A Web search flagged \"Ask before using\": round 1 asks its two calls one at a "
             "time before either runs (the first gets Ask for changes with a note, the second is rejected; neither "
             "runs); round 2's rewritten call is approved and runs; round 3 answers. The waits aren't agent time.",
             _tool_approval_timeline(), 27.00, TURN_COMPLETED, _TA_SRC, [1, 2]),
]


def run(scenario: Scenario) -> list:
    clock = FakeClock()
    recorder = ActivityRecorder(node_type_map=NODE_TYPES, node_name_map=NODE_NAMES,
                                streaming_nodes=STREAMING, started_at=clock.t, clock=clock,
                                routes=scenario.routes, node_configs=configs_for(scenario.graph))
    base = clock.t
    events: list = []
    for t, event in scenario.timeline:
        clock.t = base + t
        if event.get("_hold"):
            recorder.hold()
        elif event.get("_pause"):
            events.extend(recorder.pause())
        elif event.get("_resume"):
            recorder.resume()
        elif "_published" in event:
            events.append(event["_published"])
        else:
            events.extend(recorder.observe(event))
    if scenario.outcome is not None:
        clock.t = base + scenario.end_at
        if scenario.cited is not None:
            recorder.cite(scenario.cited)
        events.extend(recorder.finish(scenario.outcome))
    return events


def fixture(scenario: Scenario) -> dict:
    """The scenario's log as clients get it: without step.detail, which the
    proxy keeps for the author and never relays."""
    return {
        "name": scenario.name,
        "description": scenario.description,
        "live": scenario.outcome is None and not (scenario.stopped or scenario.name == "stopped_turn"),
        "stop_reason": "cancelled" if scenario.stopped or scenario.name == "stopped_turn" else None,
        "events": [e for e in run(scenario) if e["type"] != STEP_DETAIL],
        "web_sources": scenario.web_sources,
    }


def write_all() -> None:
    FIXTURE_DIR.mkdir(parents=True, exist_ok=True)
    for scenario in SCENARIOS:
        path = FIXTURE_DIR / f"{scenario.name}.json"
        path.write_text(json.dumps(fixture(scenario), indent=2, ensure_ascii=False) + "\n")
