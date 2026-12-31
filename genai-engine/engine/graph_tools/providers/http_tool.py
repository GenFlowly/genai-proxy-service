"""HttpTool: one generic GraphTool that executes a stored request template.

A customer's tool is a RECORD, not code. This class is the interpreter for that
record, so adding a tool costs a row rather than a deploy. The record holds no
secret: the credential is named by reference and resolved per request by the
host, arriving through `context.secrets`.

The record shape is fixed by the Phase 1 contract:

    {
      "name": "create_linear_issue",
      "description": "Create an issue in Linear...",
      "parameters": {"type": "object", "properties": {...}, "required": [...]},
      "request": {"method": "POST", "url": "https://api.linear.app/...",
                  "headers": {...}, "query": {...}, "body": {...},
                  "bodyType": "json"},
      "credentialRef": "LINEAR",
      "responseTransform": {"mode": "json_path", "path": "data.id"}
    }

The destination host is pinned when the tool is DEFINED. `{{args.*}}` may
appear in the path, query, headers and body, never in the scheme or host, and
the resolved URL's origin is re-checked before the call. That is what makes it
structurally impossible for a prompt-injected argument to point this somewhere
else — the strongest property this tier has, so it is enforced in two places
rather than one.
"""
import dataclasses
import json
import logging
from urllib.parse import urlsplit, urlunsplit

from content_logging import describe_error
from graph_tools.messages import CodedMessage
from graph_tools.base import GraphTool, ToolContext, ToolResult
from graph_tools.providers.keys import KeyRefusedError, render_headers, secret_values
from graph_tools.providers import safe_client, template
from graph_tools.providers.template import TemplateError
from ports.connector_net import Via, passing

logger = logging.getLogger(__name__)

DEFAULT_MAX_CHARS = 8000
MAX_MAX_CHARS = 32000

_ALLOWED_BODY_TYPES = frozenset({"json", "form"})

# Goes with an answer that a stored value was taken out of. The model may repeat it anywhere, so it
# names neither the value nor the field it is stored under.
REDACTED_NOTE = f"{safe_client.MARKER} stands for a value stored with this connector's key."


class ToolDefinitionError(CodedMessage, ValueError):
    """The stored record is not a usable tool definition. str(e) is a
    user-readable sentence, and `code` and `params` name it for the apps
    (graph_tools/messages.py)."""


def key_name(credential_ref) -> str | None:
    """The name a definition gives its key, None without one. One with U+0085 in it is refused, as the
    proxy does on save (ConnectorKeyAddresses.requireOwnName): strip() takes that off an end and the
    proxy's trim doesn't, so the two would read different names. tests/fixtures/key_names.json has the cases."""
    name = credential_ref or ""
    if "\x85" in name:
        raise ToolDefinitionError("KEY_NAME_INVALID")
    return name.strip() or None


def pin_origin(url_template: str) -> tuple[str, str]:
    """Split a URL template into its literal origin and its templated remainder.

    Raises when the scheme or host contains a placeholder: those must be fixed
    at definition time so no runtime value can move the request.
    """
    if not url_template or not isinstance(url_template, str):
        raise ToolDefinitionError("TOOL_DEFINITION_URL_REQUIRED")
    parts = urlsplit(url_template)
    if parts.scheme != "https":
        raise ToolDefinitionError("TOOL_DEFINITION_URL_NOT_HTTPS")
    if not parts.netloc:
        raise ToolDefinitionError("TOOL_DEFINITION_URL_NO_HOST")
    if template.has_placeholder(parts.scheme) or template.has_placeholder(parts.netloc):
        raise ToolDefinitionError("TOOL_DEFINITION_URL_TEMPLATED_ORIGIN")
    origin = urlunsplit((parts.scheme, parts.netloc, "", "", ""))
    remainder = urlunsplit(("", "", parts.path, parts.query, ""))
    return origin, remainder


def _validate_parameters(parameters) -> dict:
    if not isinstance(parameters, dict) or parameters.get("type") != "object":
        raise ToolDefinitionError("TOOL_DEFINITION_PARAMETERS_NOT_A_SCHEMA")
    properties = parameters.get("properties")
    if not isinstance(properties, dict):
        raise ToolDefinitionError("TOOL_DEFINITION_PROPERTIES_NOT_AN_OBJECT")
    return parameters


def as_dict(value, field: str) -> dict:
    """Records arrive with JSON-encoded attributes from DynamoDB, or already
    decoded from an API payload. Accept both."""
    if value is None or value == "":
        return {}
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except json.JSONDecodeError as e:
            raise ToolDefinitionError("TOOL_DEFINITION_FIELD_NOT_JSON", field=field) from e
    if not isinstance(value, dict):
        raise ToolDefinitionError("TOOL_DEFINITION_FIELD_NOT_AN_OBJECT", field=field)
    return value


def _truncate(text: str, limit: int) -> tuple[str, bool]:
    if len(text) <= limit:
        return text, False
    return text[:limit], True


def _rendered(data) -> str:
    return data if isinstance(data, str) else json.dumps(data, indent=2, default=str)


def _shows_a_marker(text: str, answer: str) -> bool:
    """Whether `text`, the start of the cleaned `answer`, has a marker in it that `answer` hasn't:
    a server may write the same word itself, and what was cut off is of no use to anyone."""
    last = text.rfind(safe_client.MARKER)
    return last >= 0 and not answer.startswith(text[:last + len(safe_client.MARKER)])


def _walk_path(data, path: str):
    """Resolve a dotted path. Integer segments index into lists."""
    current = data
    for segment in path.split("."):
        if segment == "":
            continue
        if isinstance(current, list):
            try:
                current = current[int(segment)]
            except (ValueError, IndexError):
                return None
        elif isinstance(current, dict):
            if segment not in current:
                return None
            current = current[segment]
        else:
            return None
    return current


class HttpTool(GraphTool):
    """A customer-defined tool backed by a single HTTP request."""

    def __init__(self, record: dict):
        name = (record.get("name") or "").strip()
        if not name:
            raise ToolDefinitionError("TOOL_DEFINITION_NAME_REQUIRED")
        description = (record.get("description") or "").strip()
        if not description:
            raise ToolDefinitionError("TOOL_DEFINITION_NO_DESCRIPTION", name=name)

        self.name = name
        self.description = description
        self.parameters = _validate_parameters(as_dict(record.get("parameters"), "parameters"))
        self.credential_ref = key_name(record.get("credentialRef"))

        request = as_dict(record.get("request"), "request")
        self.method = (request.get("method") or "GET").upper()
        if self.method not in safe_client.ALLOWED_METHODS:
            raise ToolDefinitionError(
                "TOOL_DEFINITION_METHOD_NOT_ALLOWED", method=self.method, name=name
            )
        self.origin, self.path_template = pin_origin(request.get("url"))
        self.header_templates = request.get("headers") or {}
        self.query_templates = request.get("query") or {}
        self.body_template = request.get("body")
        self.body_type = (request.get("bodyType") or "json").lower()
        if self.body_type not in _ALLOWED_BODY_TYPES:
            raise ToolDefinitionError(
                "TOOL_DEFINITION_BODY_TYPE_INVALID", name=name, bodyType=self.body_type
            )

        transform = as_dict(record.get("responseTransform"), "responseTransform")
        self.response_mode = (transform.get("mode") or "text").lower()
        if self.response_mode not in ("text", "json", "json_path"):
            raise ToolDefinitionError(
                "TOOL_DEFINITION_RESPONSE_MODE_INVALID", name=name, mode=self.response_mode
            )
        self.response_path = transform.get("path") or ""
        if self.response_mode == "json_path" and not self.response_path:
            raise ToolDefinitionError("TOOL_DEFINITION_JSON_PATH_MISSING", name=name)
        try:
            self.max_chars = int(transform.get("maxChars") or DEFAULT_MAX_CHARS)
        except (TypeError, ValueError):
            self.max_chars = DEFAULT_MAX_CHARS
        self.max_chars = max(100, min(self.max_chars, MAX_MAX_CHARS))

        self._verify_argument_references()
        # What a host with a connector net (ports/connector_net.py) sends the call for; None in the cloud.
        self.via: Via | None = None

    def _verify_argument_references(self) -> None:
        """Every {{args.x}} must name a declared parameter, so a definition
        cannot depend on an argument the model is never told about."""
        declared = set(self.parameters.get("properties", {}))
        referenced: set[str] = set()
        for text in [self.path_template, *self.header_templates.values(),
                     *self.query_templates.values()]:
            if isinstance(text, str):
                referenced |= template.arg_names(text)
        referenced |= self._body_arg_names(self.body_template)
        unknown = sorted(referenced - declared)
        if unknown:
            raise ToolDefinitionError(
                "TOOL_DEFINITION_UNDECLARED_ARGUMENTS", arguments=", ".join(unknown), name=self.name
            )

    def _body_arg_names(self, body) -> set[str]:
        if isinstance(body, str):
            return template.arg_names(body)
        if isinstance(body, dict):
            names: set[str] = set()
            for value in body.values():
                names |= self._body_arg_names(value)
            return names
        if isinstance(body, list):
            names = set()
            for item in body:
                names |= self._body_arg_names(item)
            return names
        return set()

    @property
    def templates(self) -> dict:
        """What the request is rendered from, for StoredKey.values_for to see where a key would stand."""
        return {
            "url": self.path_template, "headers": self.header_templates,
            "query": self.query_templates, "body": self.body_template,
        }

    def build_request(self, args: dict, credentials: dict) -> dict:
        """Render the template into a concrete request.

        Separated from `run` so a dry run can show the caller exactly what would
        be sent without sending it.
        """
        # Path values are percent-encoded so an argument cannot escape its
        # segment; header, query and body values are not (their transports
        # encode them).
        path = template.render(self.path_template, args, credentials, encode=True)
        url = self.origin + (path if path.startswith("/") or not path else "/" + path)

        # Belt and braces: the origin is literal by construction, but re-check
        # the assembled URL so any future change to path rendering cannot
        # quietly move the destination.
        assembled = urlsplit(url)
        if urlunsplit((assembled.scheme, assembled.netloc, "", "", "")) != self.origin:
            raise TemplateError("TEMPLATE_DESTINATION_MOVED")

        return {
            "method": self.method,
            "url": url,
            "headers": render_headers(self.header_templates, args, credentials),
            "query": template.render_mapping(self.query_templates, args, credentials),
            "body": template.render_body(self.body_template, args, credentials),
            "bodyType": self.body_type,
        }

    def transform_response(self, response: safe_client.HttpResponse, credentials: dict) -> str:
        """Turn the HTTP response into the string the model will read, without the secrets the
        request was made with; REDACTED_NOTE says so where one was in it. JSON is read first and
        cleaned then: a key that is a number would take the text apart, and JSON may spell any
        character of one as an escape."""
        secrets = secret_values(credentials)
        if self.response_mode == "text":
            return self._shown(safe_client.redact(response.text, secrets, cut_off=response.truncated), response.text, response.truncated)

        try:
            data = json.loads(response.text) if response.text.strip() else None
        except ValueError:
            return (
                "The response was not valid JSON. Raw body:\n"
                + self._shown(safe_client.redact(response.text, secrets, cut_off=response.truncated), response.text)
            )

        if self.response_mode == "json_path":
            value = _walk_path(data, self.response_path)
            if value is None:
                return (
                    f"The response did not contain '{self.response_path}'. "
                    "The call succeeded but returned nothing at that location."
                )
            data = value

        cleaned = safe_client.redact_all(data, secrets)
        rendered = _rendered(cleaned)
        return self._shown(rendered, rendered if cleaned == data else _rendered(data), response.truncated)

    def _shown(self, cleaned: str, answer: str, truncated: bool = False) -> str:
        """As much of `cleaned` as the model gets, and what there is to say of it. `answer` is the
        same before the stored values were taken out."""
        text, cut = _truncate(cleaned, self.max_chars)
        return (
            text
            + ("\n\n[truncated]" if cut or truncated else "")
            + (f"\n\n{REDACTED_NOTE}" if _shows_a_marker(text, answer) else "")
        )

    def via_for(self, context: ToolContext) -> Via | None:
        """`via` with the name of the agent that calls, None where there is none."""
        if self.via is None:
            return None
        return dataclasses.replace(self.via, agent=(context.runtime or {}).get("agent_name") or None)

    async def run(self, args: dict, context: ToolContext) -> ToolResult:
        try:
            credentials = context.secrets(self.credential_ref, self.origin, self.templates) if self.credential_ref else {}
        except KeyRefusedError as e:
            logger.warning("HttpTool %s: refused its key for %s — %s", self.name, self.origin, e.code)
            return ToolResult(content=f"'{self.name}' could not be called: {e}")
        if self.credential_ref and not credentials:
            return ToolResult(content=(
                f"'{self.name}' is not connected yet — no credentials are stored for it. "
                "Tell the user to connect it in Settings, then try again."
            ))

        try:
            prepared = self.build_request(args or {}, credentials or {})
        except (TemplateError, ToolDefinitionError) as e:
            # An author or argument problem. The model can often fix it by
            # calling again with different arguments, so say what was wrong.
            return ToolResult(content=f"Could not build the request for '{self.name}': {e}")

        logger.info(
            "HttpTool %s: customer=%s %s %s",
            self.name, context.customer_id, prepared["method"], self.origin,
        )
        try:
            response = await safe_client.request(
                prepared["method"],
                prepared["url"],
                customer_id=context.customer_id,
                headers=prepared["headers"],
                params=prepared["query"] or None,
                json_body=prepared["body"] if self.body_type == "json" else None,
                form_body=prepared["body"] if self.body_type == "form" else None,
                **passing(self.via_for(context)),
            )
        except safe_client.UnsafeRequestError as e:
            logger.warning("HttpTool %s: refused — %s", self.name, e)
            return ToolResult(content=f"'{self.name}' could not be called: {e}")
        except Exception as e:
            # An upstream error can quote the credential, and what was sent, back at us.
            logger.error("HttpTool %s: request failed — %s", self.name, describe_error(e))
            return ToolResult(content=(
                f"'{self.name}' failed to reach {self.origin}. "
                "Try again, or answer without it and say the call did not go through."
            ))

        if not response.ok:
            body = safe_client.redact(response.text, secret_values(credentials), cut_off=response.truncated)
            body, _ = _truncate(body, 1000)
            return ToolResult(content=(
                f"'{self.name}' returned HTTP {response.status_code}.\n{body}"
            ))

        return ToolResult(content=self.transform_response(response, credentials))
