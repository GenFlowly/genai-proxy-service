"""Every message the retrieval server shows a person. The apps translate one by
its code — `serverMessages.<CODE>` in the web's en.json and in the iOS
Localizable.strings — and fill in each `{param}`; the English here goes out
alongside as the fallback. These codes join the tool runtime's
(graph_tools/messages.py) in one catalog, and codes are unique across it and
the proxy's `messages` package."""

from graph_tools.messages import ENGLISH, CodedMessage, payload, text  # noqa: F401

_HOST: dict[str, str] = {
    # A Coding agent step needs the Mac app that started the run, online.
    "CODING_AGENT_NO_RUNNER": "Open the Mac app to run this step.",
    # The Mac app's runner failed the coding job with one of these codes.
    "CODING_AGENT_CLI_MISSING": "{agent} isn't installed on this Mac.",
    "CODING_AGENT_CLI_SIGNED_OUT": "{agent} isn't signed in on this Mac.",
    "CODING_AGENT_NOT_APPROVED": "The coding agent's run wasn't approved on the Mac.",
    # Nobody answered the run's dialog on the Mac (or the Mac is unattended), so nothing ran.
    "CODING_AGENT_APPROVAL_NEEDED": "Nobody answered on the Mac. Open this run once on the Mac and choose what the coding agent may do there.",
    "CODING_AGENT_PROMPT_TOO_LONG": "The prompt is too long to show on the Mac, so nobody there can allow this run. Make it shorter.",
    "CODING_AGENT_WORKSPACE_MISSING": "This Mac has no folder for the workspace '{workspace}'.",
    "CODING_AGENT_WORKSPACE_REFUSED": "The folder for the workspace '{workspace}' holds the app's own data or saved credentials, so no coding agent runs there. Choose the project's own folder in Settings.",
    "CODING_AGENT_FAILED": "The coding agent stopped with an error.",
    "CODING_AGENT_MODEL_UNKNOWN": "{agent} doesn't know the model '{model}'. Choose another model in the step.",
    "CODING_AGENT_UNSUPPORTED_VERSION": "This version of {agent} isn't supported yet. Update Unbiase Code, or use a version it supports.",
    # The Mac app went quiet for 2 minutes while the coding agent worked.
    "CODING_AGENT_STOPPED": "The coding agent was stopped on the Mac.",
    "CODING_AGENT_ONE_MODEL": "This message's Coding agent step is already running for another model. A coding agent runs on one model at a time.",
    "CODING_AGENT_DISCONNECTED": "The Mac app stopped responding while the coding agent worked.",
    # The step's time limit ran out; the Mac app is told to stop the agent.
    "CODING_AGENT_TIME_LIMIT": "The coding agent didn't finish within its {minutes}-minute time limit.",
    # A call to a Mac-run server's tool that asks first wasn't approved; {tool} is "<server> · <tool>".
    "TOOL_CALL_DENIED": "This step stopped because {tool} wasn't approved.",
    # The Mac host has no route for an /api path (yet): the page shows it rather than a blank.
    "ENGINE_ROUTE_UNKNOWN": "This isn't available on this Mac yet.",
    # A turn or an agent step needs a vendor this Mac has no key for; Settings has the keys.
    "MAC_VENDOR_KEY_MISSING": "This needs a {vendor} key on this Mac. Add it in Settings.",
    # A key pulled from the account replaced one set on this Mac (UA-634): where and when the newer one was set.
    "KEY_REPLACED_ELSEWHERE": "Your {vendor} key was replaced on {setOn} ({replacedAt}). The newer key is the one in use.",
    # The cloud couldn't re-wrap the account's keys for this Mac; the pull runs again later.
    "KEY_STORE_UNAVAILABLE": "Keys can't be read right now. Try again shortly.",
    # The account's collection holds vectors of another revision or size of the model (UA-637), which the
    # Mac's can't be compared with: it takes none of them, and nothing rebuilds it.
    "VECTORS_COLLECTION_STALE": "Your search index was made with another version of the embedding model, so new items can't be added to it.",
    # The Mac's gateway couldn't reach the vendor (no network, DNS, connect timeout, TLS).
    "VENDOR_UNREACHABLE": "Your model provider couldn't be reached. Check the connection and try again.",
    # The vendor refused the Mac's WebRTC offer for a voice call, or answered no call.
    "VOICE_CALL_FAILED": "The voice call couldn't be started. Try again.",
    # A live voice session's connection to the vendor broke; the vendor's own words stay in the log.
    "VOICE_SESSION_FAILED": "The voice session stopped with an error. Try again.",
    # A call's sideband was asked to post the model's function calls to a URL: the engine posts nowhere
    # a caller names; tool outputs go back as conversation.item.create events.
    "VOICE_WEBHOOK_UNSUPPORTED": "Voice calls don't post to a tool webhook. Send tool outputs as call events instead.",
    # A request failed inside the engine; the body names the code, never the exception's text.
    "ENGINE_REQUEST_FAILED": "The request couldn't be completed. Try again.",
    "ENGINE_GRAPH_FAILED": "The agent couldn't finish this request. Try again.",
    # Search can't run until the account has these set up.
    "SEARCH_EMBEDDING_KEY_MISSING": "Search needs an embedding provider key. Add one in Settings.",
    "SEARCH_VECTOR_DB_NOT_CONFIGURED": "Search needs a vector database. Set one up in Settings.",
    # The account's own vector DB address isn't a public https address on port 443 or 19530.
    "VECTOR_DB_ENDPOINT_REFUSED": "Your vector database's address ({host}) can't be used: it must be a public https address on port 443 or 19530.",
    # A turn's model call failed; the provider's own words follow as the detail.
    "TURN_RATE_LIMIT": "Rate limit or quota exceeded ({provider})",
    "TURN_KEY_REJECTED": "API key rejected by the provider ({provider})",
    "TURN_CONTEXT_TOO_LONG": "Input exceeds the model's context window ({provider})",
    "TURN_MODEL_NOT_FOUND": "Model not found or unavailable ({provider})",
    "TURN_PROVIDER_ERROR": "The provider returned an error ({provider})",
    # An LLM step's reply broke its output contract on the retry too; the
    # validator's own words follow as the detail.
    "STEP_OUTPUT_INVALID": "Its response doesn't match its fields, twice: {path}",
    # A step on a vendor of its own (or running as a helper on one) names no model.
    "STEP_VENDOR_NO_MODEL": "Step '{step}' runs on {vendor} but names no model.",
    # A For each step can't run as configured; it stops before any call.
    "FOR_EACH_ITEMS_NOT_A_LIST": "Step '{step}' runs once per item of '{key}', which isn't a list.",
    "FOR_EACH_TOO_MANY_ITEMS": "Step '{step}' has {count} items; it runs at most {max}.",
    "FOR_EACH_TOO_FEW_KEYED_VENDORS": "Step '{step}' needs answers from at least {needed} vendors with a key.",
    # A run's For each step needs answers from more vendors with a key than the
    # account has, so the run stops before any call. {keyed} lists the vendors
    # it has a key for, {missing} the step's vendors it has none for.
    "FOR_EACH_NEEDS_KEYS": (
        "Step '{step}' needs answers from at least {needed} vendors with a key; this account has {count}: "
        "{keyed}. Add a key for {missing} in Settings, or change the step's vendors."
    ),
    "FOR_EACH_NEEDS_KEYS_NONE_KEYED": (
        "Step '{step}' needs answers from at least {needed} vendors with a key; this account has 0. "
        "Add a key for {missing} in Settings, or change the step's vendors."
    ),
    "FOR_EACH_NEEDS_KEYS_ANOTHER_VENDOR": (
        "Step '{step}' needs answers from at least {needed} vendors with a key; this account has {count}: "
        "{keyed}. Add a key for another vendor in Settings, or change the step's vendors."
    ),
    "FOR_EACH_NEEDS_KEYS_NONE_KEYED_ANOTHER_VENDOR": (
        "Step '{step}' needs answers from at least {needed} vendors with a key; this account has 0. "
        "Add a key for another vendor in Settings, or change the step's vendors."
    ),
    # A durable run stopped before it finished.
    "RUN_RESUME_LIMIT": "run exceeded the resume-cycle limit",
    "RUN_INPUT_TIMEOUT": "timed out waiting for input",
    # The Mac's engine: an account's data can't be moved or removed while runs go on.
    "PARTITION_BUSY": "Runs are still going on this Mac. Let them finish or stop them, then try again.",
    # The Mac's engine asked for an account's session, and the Mac isn't signed in to that account.
    "ACCOUNT_NOT_SIGNED_IN": "This Mac isn't signed in to that account.",
    # The Mac slept mid-run: the run stopped at its last checkpoint and went on after the wake. The
    # thinking panel shows the two as a step's name and its detail (activity.schema.run_notice).
    "RUN_PAUSED_FOR_SLEEP": "Paused while this Mac slept",
    "RUN_RESUMED_AFTER_SLEEP": "Picking up where it left off.",
    # The Mac's engine learns from chats with the person's own key; without one, the Memory page and
    # a reply's learned facts say so instead of showing nothing.
    "MEMORY_NEEDS_KEY": "Memory needs an API key on this Mac to learn from your chats. Add one in Settings.",
    # An attached image couldn't be prepared for the model.
    "ATTACHMENT_EMPTY": "The attached file is empty.",
    "ATTACHMENT_EMPTY_DECLARED": "The attached file is empty (declared {mediaType}).",
    "ATTACHMENT_IMAGE_TOO_LARGE": (
        "The attached image is too large to process ({sizeMb} MB; the limit is {limitMb} MB). "
        "Please export a smaller version and try again."
    ),
    "ATTACHMENT_IMAGE_TOO_MANY_PIXELS": (
        "The attached image is too large to process ({width}x{height} = {megapixels} megapixels). "
        "Please export a smaller version and try again."
    ),
    "ATTACHMENT_IMAGE_OVER_FORMAT_LIMIT": (
        "The attached image is too large to process ({width}x{height} = {megapixels} megapixels; "
        "the limit for {format} images is {limitMegapixels} megapixels). "
        "Please export a smaller version and try again."
    ),
    "ATTACHMENT_IMAGE_OVER_PIXEL_GUARD": (
        "The attached image is too large to process (more than {megapixels} megapixels). "
        "Please export a smaller version."
    ),
    "ATTACHMENT_IMAGE_OUT_OF_MEMORY": "The attached image is too large to process. Please export a smaller version.",
    "ATTACHMENT_IMAGE_SERVER_BUSY": (
        "The attached image ({width}x{height}) couldn't be processed because the server is short on memory "
        "right now. Please try again later."
    ),
    "ATTACHMENT_IMAGE_NOT_COMPRESSIBLE": (
        "The attached image could not be compressed enough for the model. "
        "Please export a smaller version and try again."
    ),
    "ATTACHMENT_IMAGE_CORRUPT": (
        "The attached image could not be decoded ({format}): the file appears to be corrupt or truncated."
    ),
    "ATTACHMENT_IMAGE_CORRUPT_UNKNOWN": (
        "The attached image could not be decoded: the file appears to be corrupt or truncated."
    ),
    "ATTACHMENT_IMAGE_COLOUR_FORMAT": (
        "The attached image uses a colour format that couldn't be converted ({format}, {mode}). "
        "Export it as PNG or JPEG and try again."
    ),
    "ATTACHMENT_NOT_AN_IMAGE_VECTOR": (
        "The attached file isn't a supported image ({found}). "
        "Vector graphics and PDFs aren't supported as image attachments — export it as PNG or JPEG."
    ),
    "ATTACHMENT_NOT_AN_IMAGE_RAW": (
        "The attached file isn't a supported image ({found}). "
        "This camera RAW file couldn't be read — export it as JPEG, PNG or HEIC."
    ),
    "ATTACHMENT_NOT_AN_IMAGE_VIDEO": (
        "The attached file isn't a supported image ({found}). Videos aren't supported as image attachments."
    ),
    "ATTACHMENT_NOT_AN_IMAGE": (
        "The attached file isn't a supported image ({found}). Export it as PNG or JPEG and try again."
    ),
    "ATTACHMENT_RAW_UNREADABLE": (
        "The attached {rawKind} file couldn't be read. Export it as JPEG, PNG or HEIC and try again."
    ),
    "ATTACHMENT_RAW_UNREADABLE_DECLARED": (
        "The attached {rawKind} file couldn't be read (declared {mediaType}). "
        "Export it as JPEG, PNG or HEIC and try again."
    ),
    "ATTACHMENT_RAW_TOO_LARGE": (
        "The attached camera RAW file is too large to process. Export it as JPEG and try again."
    ),
    "ATTACHMENT_RAW_TOO_SLOW": (
        "The attached camera RAW file took too long to process. Export it as JPEG and try again."
    ),
    "ATTACHMENT_IMAGE_UNAVAILABLE": "An attached image could not be loaded right now. Please try again.",
    "ATTACHMENT_IMAGE_GONE": "An attached image is no longer available. Please attach it again.",
    # An attached PDF couldn't be read.
    "ATTACHMENT_PDF_TOO_LARGE": "This PDF is too large to read (the limit is {limitMb} MB).",
    "ATTACHMENT_PDF_GONE": "An attached PDF is no longer available. Please attach it again.",
    "ATTACHMENT_PDF_UNAVAILABLE": "An attached PDF could not be loaded right now. Please try again.",
    "ATTACHMENT_PDF_TOO_SLOW": "This PDF took too long to process. Try a smaller or simpler file.",
    "ATTACHMENT_PDF_UNREADABLE": "This PDF could not be read. It may be corrupt, encrypted, or unsupported.",
    "ATTACHMENT_PDF_NOT_SUPPORTED": "This model cannot read PDFs directly.",
    "ATTACHMENT_PDF_NO_PAGES": "This PDF has no renderable pages.",
    # The Macs signed in to an account (UA-633): the proxy answers these; the engine
    # on a Mac shows DEVICE_REVOKED when the account removed that Mac.
    "DEVICE_REVOKED": "This Mac was removed from the account. It gets no more keys for it.",
    "DEVICE_NOT_FOUND": "No Mac '{deviceId}' is registered on this account.",
    "DEVICE_INVALID": "A Mac registers with its name (at most {maxName} characters), its P-256 public key and the app's version.",
    # An API spec couldn't be previewed.
    "CONNECTOR_PREVIEW_URL_MISSING": "Enter the URL of the API's spec.",
    "CONNECTOR_PREVIEW_FETCH_FAILED": "Could not fetch that URL",
    "CONNECTOR_PREVIEW_HTTP_STATUS": "The spec URL returned HTTP {status}.",
    "CONNECTOR_PREVIEW_TOO_LARGE": "That document is too large to read as a spec.",
    "CONNECTOR_PREVIEW_UNREADABLE": "That spec could not be read. It may use features we do not support yet.",
    "CONNECTOR_PREVIEW_NO_OPERATIONS": "No operation in that spec could be turned into a tool.",
    # An MCP server's tools couldn't be listed.
    "CONNECTOR_DISCOVER_URL_MISSING": "Enter the MCP server's URL.",
    "CONNECTOR_DISCOVER_CREDENTIALS_UNREADABLE": "Could not read the stored credentials. Try again.",
    "CONNECTOR_DISCOVER_NO_CREDENTIALS": (
        "No credentials are stored for this connector yet. Save the key first, then connect."
    ),
    "CONNECTOR_DISCOVER_UNREACHABLE": (
        "Could not reach that MCP server, or it refused the credentials. Check the URL and the key."
    ),
    "CONNECTOR_DISCOVER_NO_TOOLS": "That server is reachable but offers no tools.",
    # A tool's dry run didn't prove it.
    "DRY_RUN_CREDENTIALS_UNREADABLE": "Could not read the stored credentials for this tool. Try again.",
    "DRY_RUN_NO_CREDENTIALS": (
        "No credentials are stored for '{credentialRef}'. Connect the tool's key first, then run this again."
    ),
    "DRY_RUN_UNREACHABLE": "Could not reach {origin}",
    "DRY_RUN_HTTP_STATUS": "Upstream returned HTTP {status}",
    "DRY_RUN_MCP_NOT_APPROVED": (
        "This server has no approved tool list yet. Connect it again and approve the tools it offers."
    ),
    "DRY_RUN_MCP_CREDENTIALS_UNREADABLE": "Could not read the stored credentials. Try again.",
    "DRY_RUN_MCP_NO_CREDENTIALS": (
        "No credentials are stored for '{credentialRef}'. Connect the key first, then run this again."
    ),
    "DRY_RUN_MCP_UNREACHABLE": "Could not reach that MCP server, or it refused the credentials.",
    "DRY_RUN_MCP_TOOLS_CHANGED_MISSING": (
        "The server's tools have changed since you approved them (no longer offered: {missing}). "
        "Re-connect it to approve the current list."
    ),
    "DRY_RUN_MCP_TOOLS_CHANGED_ADDED": (
        "The server's tools have changed since you approved them (newly offered (not approved): {added}). "
        "Re-connect it to approve the current list."
    ),
    "DRY_RUN_MCP_TOOLS_CHANGED_REWORDED": (
        "The server's tools have changed since you approved them (description changed: {reworded}). "
        "Re-connect it to approve the current list."
    ),
    "DRY_RUN_MCP_TOOLS_CHANGED_MISSING_ADDED": (
        "The server's tools have changed since you approved them (no longer offered: {missing}; "
        "newly offered (not approved): {added}). Re-connect it to approve the current list."
    ),
    "DRY_RUN_MCP_TOOLS_CHANGED_MISSING_REWORDED": (
        "The server's tools have changed since you approved them (no longer offered: {missing}; "
        "description changed: {reworded}). Re-connect it to approve the current list."
    ),
    "DRY_RUN_MCP_TOOLS_CHANGED_ADDED_REWORDED": (
        "The server's tools have changed since you approved them (newly offered (not approved): {added}; "
        "description changed: {reworded}). Re-connect it to approve the current list."
    ),
    "DRY_RUN_MCP_TOOLS_CHANGED_MISSING_ADDED_REWORDED": (
        "The server's tools have changed since you approved them (no longer offered: {missing}; "
        "newly offered (not approved): {added}; description changed: {reworded}). "
        "Re-connect it to approve the current list."
    ),
}
assert all(ENGLISH.get(k, v) == v for k, v in _HOST.items()), sorted(k for k in _HOST if ENGLISH.get(k, _HOST[k]) != _HOST[k])
ENGLISH.update(_HOST)


def of_failure(e: BaseException, provider: str) -> dict:
    """The message fields (see payload) of a failure inside a step, read the
    way a failed turn's is (streaming.user_facing_llm_error)."""
    from streaming import user_facing_llm_error

    return user_facing_llm_error(e, provider)[1]


def vendor_reason(words, *secrets) -> str | None:
    """A vendor's own words as a caller may see them: redact(strict=True), which
    masks key-shaped tokens (and `secrets`), collapses whitespace and caps the
    length; None when nothing is left."""
    if words is None:
        return None
    from encoding_library.observability import redact

    return redact(str(words), *secrets, strict=True)


def vendor_failure_text(status, words, *secrets) -> str:
    """"<status>: <vendor reason>" for a vendor reply that refused us."""
    reason = vendor_reason(words, *secrets)
    head = str(status) if status is not None else "error"
    return f"{head}: {reason}" if reason else head


def safe_detail(e: BaseException | None = None, fallback: str = "ENGINE_REQUEST_FAILED", *,
                vendor_text=None, secrets=()) -> dict:
    """The `detail` of a failed request (see payload): a message code and its
    English, never the exception's text, which can quote a key, a URL with its
    query string, or a prompt. An exception that is a CodedMessage of this
    catalog keeps its own code and params (the engine wrote those for a person);
    anything else is `fallback`. `vendor_text`, a vendor's own reason, goes out
    only through vendor_reason. Log `e` before calling this; it is not returned."""
    code, params = fallback, {}
    if isinstance(e, CodedMessage) and getattr(e, "code", None) in ENGLISH:
        code, params = e.code, dict(getattr(e, "params", {}) or {})
    return payload(code, params, detail=vendor_reason(vendor_text, *secrets) if vendor_text else None)
