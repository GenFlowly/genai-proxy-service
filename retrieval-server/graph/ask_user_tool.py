"""ask_user: the model stops its loop to ask the person a question.

A Human check step asks at a fixed point; this tool lets the model decide
when, instead of guessing. On a durable run the tool executor pauses the run
with the same interrupt a Human check uses (graph.nodes.human_input): the app
shows "Assistant needs your input", POST /runs/{id}/resume delivers the reply,
and the reply comes back as this call's result. When the resume wait runs
out, the result says no reply came and the model goes on. The executor
handles every ask_user call before any other tool of the round, so a resumed
round never runs a search twice.

Helpers never get it (graph.subagent): only the main agent talks to the
person.
"""
from graph_tools.base import GraphTool, ToolContext, ToolResult

ASK_USER_TOOL = "ask_user"
# What the resume carries when the wait ran out (runs.agent_run).
NO_REPLY = {"no_reply": True}

NO_REPLY_TEXT = (
    "The person didn't reply in time. Go on without their answer: use what you "
    "have, and say plainly what you had to assume."
)
# Added to the system prompt of a step that can call ask_user. Without it, a
# model that reasons still often asks in its reply, which ends the run.
ASK_USER_INSTRUCTION = (
    "When you need something from the person before you can help (which one "
    "they mean, a missing detail, a preference), ask with the ask_user tool. "
    "Never end your reply with a question to them."
)
UNAVAILABLE_TEXT = (
    "Asking the person isn't available in this conversation. Go on without "
    "their answer and say what you had to assume."
)


def reply_text(value) -> str:
    """The person's reply as the call's result: a resume value is the reply
    text, {"reply": text}, or NO_REPLY."""
    if isinstance(value, dict):
        if value.get("no_reply"):
            return NO_REPLY_TEXT
        value = value.get("reply", value.get("value", ""))
    text = str(value or "").strip()
    return f"The person replied: {text}" if text else NO_REPLY_TEXT


class AskUserTool(GraphTool):
    name = ASK_USER_TOOL
    credential_ref = None
    description = (
        "Ask the person a question and wait for their reply. Use it when you "
        "can't answer well without something only they know (which one they "
        "mean, a preference, a missing detail), instead of guessing. Ask one "
        "short, specific question; don't use it for things you can look up."
    )
    parameters = {
        "type": "object",
        "properties": {
            "question": {"type": "string", "description": "The question, as the person will read it."},
        },
        "required": ["question"],
    }

    async def run(self, args: dict, context: ToolContext) -> ToolResult:
        # The tool executor answers ask_user itself on a durable run; reaching
        # here means there is no run to pause.
        return ToolResult(content=UNAVAILABLE_TEXT)
