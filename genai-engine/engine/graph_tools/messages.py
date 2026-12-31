"""Every message the tool runtime shows a person, by code, and the machinery the
host's own catalog (graph/messages.py) shares. The apps translate a message by
its code (`serverMessages.<CODE>`) and fill in each `{param}`; the English here
goes out alongside as the fallback, and str() of a coded exception is that
English, so a tool result the model reads is unchanged."""

ENGLISH: dict[str, str] = {
    # An OpenAPI document isn't a usable spec.
    "SPEC_REF_TOO_DEEP": "$ref nesting is too deep",
    "SPEC_REF_NOT_LOCAL": "Only local $ref is supported, got '{ref}'",
    "SPEC_REF_UNRESOLVED": "$ref '{ref}' does not resolve",
    "SPEC_REF_NOT_AN_OBJECT": "$ref '{ref}' does not point at an object",
    "SPEC_REF_CHAIN_TOO_LONG": "$ref chain is too long",
    "SPEC_NO_SERVER": (
        "The spec does not say which server to call. Add a servers entry, or "
        "define the tool by hand with the base URL."
    ),
    "SPEC_NOT_AN_OBJECT": "The spec is not a JSON object.",
    "SPEC_NOT_OPENAPI": (
        "This does not look like an OpenAPI or Swagger document (no openapi or swagger version field)."
    ),
    "SPEC_NO_PATHS": "The spec defines no paths.",
    "SPEC_YAML_UNSUPPORTED": (
        "That document is not JSON, and YAML specs are not supported here. Link the JSON version of the spec."
    ),
    "SPEC_NOT_JSON_OR_YAML": "That document is neither valid JSON nor valid YAML.",
    "SPEC_PARSED_NOT_AN_OBJECT": "The spec did not parse into an object.",
    # A stored tool record isn't a usable tool definition.
    "TOOL_DEFINITION_NAME_REQUIRED": "name is required",
    "TOOL_DEFINITION_NO_DESCRIPTION": "Tool '{name}' has no description",
    "KEY_NAME_INVALID": "The key's name has an invisible character in it that can't be used. Type the name again.",
    "TOOL_DEFINITION_URL_REQUIRED": "request.url is required",
    "TOOL_DEFINITION_URL_NOT_HTTPS": "request.url must be an https URL",
    "TOOL_DEFINITION_URL_NO_HOST": "request.url must include a host",
    "TOOL_DEFINITION_URL_TEMPLATED_ORIGIN": (
        "request.url may not template its scheme or host — the destination is fixed when the tool is defined"
    ),
    "TOOL_DEFINITION_PARAMETERS_NOT_A_SCHEMA": "parameters must be a JSON Schema object",
    "TOOL_DEFINITION_PROPERTIES_NOT_AN_OBJECT": "parameters.properties must be an object",
    "TOOL_DEFINITION_FIELD_NOT_JSON": "{field} is not valid JSON",
    "TOOL_DEFINITION_FIELD_NOT_AN_OBJECT": "{field} must be an object",
    "TOOL_DEFINITION_METHOD_NOT_ALLOWED": "Tool '{name}' uses method '{method}', which is not allowed",
    "TOOL_DEFINITION_BODY_TYPE_INVALID": "Tool '{name}' has bodyType '{bodyType}', expected json or form",
    "TOOL_DEFINITION_RESPONSE_MODE_INVALID": "Tool '{name}' has responseTransform.mode '{mode}'",
    "TOOL_DEFINITION_JSON_PATH_MISSING": "Tool '{name}' uses json_path but sets no path",
    "TOOL_DEFINITION_UNDECLARED_ARGUMENTS": "Tool '{name}' references undeclared argument(s): {arguments}",
    "TOOL_DEFINITION_MCP_URL_MISSING": "MCP tool '{name}' has no server url",
    "TOOL_DEFINITION_MCP_URL_NOT_HTTPS": "MCP tool '{name}' must use an https server url",
    "TOOL_DEFINITION_MCP_URL_TEMPLATED": "MCP tool '{name}' may not template its server url",
    "TOOL_DEFINITION_MCP_MANIFEST_MALFORMED": "MCP tool '{name}' has a malformed discoveredTools manifest",
    "TOOL_DEFINITION_MCP_MANIFEST_NOT_A_LIST": "MCP tool '{name}' discoveredTools must be a list",
    # An outbound request was refused before anything left the process.
    "UNSAFE_REQUEST_NO_HOST": "Request has no host",
    "UNSAFE_REQUEST_HOST_UNRESOLVED": "Could not resolve host '{host}'",
    "UNSAFE_REQUEST_LOOKUPS_BUSY": "Too many addresses are being looked up right now. Try again in a moment.",
    "UNSAFE_REQUEST_HOST_NO_ADDRESSES": "Host '{host}' resolved to no addresses",
    "UNSAFE_REQUEST_HOST_NOT_PUBLIC": "Host '{host}' resolves to a non-public address and cannot be called",
    "UNSAFE_REQUEST_NOT_HTTPS": "Only https URLs are allowed (got '{scheme}')",
    "UNSAFE_REQUEST_NO_SCHEME": "Only https URLs are allowed (got 'no scheme')",
    "UNSAFE_REQUEST_URL_NO_HOST": "URL has no host",
    "UNSAFE_REQUEST_HEADER_NEWLINE": "Header '{header}' contains a newline and would allow header injection",
    "UNSAFE_REQUEST_METHOD_NOT_ALLOWED": "HTTP method '{method}' is not allowed",
    # A stored key was asked for by a request it isn't for.
    "TOOL_KEY_NOT_FOR_ADDRESS": (
        "This connector's address is {address}, and the saved key '{credentialRef}' isn't for that address. "
        "If the address is right, type the key again. If you don't know it, remove the connector."
    ),
    "TOOL_KEY_NO_ADDRESS": "A saved key is sent only to an https address with a host name, such as https://crm.example.com.",
    "TOOL_KEY_PLACE_NOT_ALLOWED": (
        "{placeholder} stands where a key can't go. Put it in a header, or in a query parameter named for a key, such as api_key."
    ),
    # The Mac app's connector gateway didn't make the call (hosts/mac/connector_net.py).
    "CONNECTOR_ADDRESS_NOT_ALLOWED": (
        "{address} leads to a private address and wasn't allowed on this Mac. "
        "Try again, and choose Allow in the window the Mac app opens."
    ),
    "CONNECTOR_KEY_NOT_ALLOWED": (
        "The connector's key wasn't sent to {address}, because that wasn't allowed on this Mac. "
        "Try again, and choose Allow in the window the Mac app opens."
    ),
    "CONNECTOR_ADDRESS_DENIED": (
        "The person at this Mac chose Deny for {address}, so they aren't asked about it again until {until}. "
        "They can choose \"Ask again\" in Settings › Connectors on this Mac before then."
    ),
    "CONNECTOR_KEY_DENIED": (
        "The person at this Mac chose Deny for sending this connector's key to {address}, so they aren't asked "
        "about it again until {until}. They can choose \"Ask again\" in Settings › Connectors on this Mac before then."
    ),
    "CONNECTOR_KEY_NOT_ON_MAC": (
        "This connector's key isn't on this Mac, or it changed while the call was made. "
        "Add it again in Settings › Connectors, then try again."
    ),
    "CONNECTOR_ACCOUNT_NOT_IN_USE": "The connector wasn't called: the app is no longer signed in to the account it belongs to.",
    # A tool's request template couldn't be rendered.
    "TEMPLATE_ARGUMENT_MISSING": "'{name}' is not present in the call arguments",
    "TEMPLATE_CREDENTIAL_MISSING": "'{name}' is not present in the stored credentials",
    "TEMPLATE_VALUE_EMPTY": "'{name}' is empty",
    "TEMPLATE_NOT_A_STRING": "Expected a string template, got {type}",
    "TEMPLATE_UNRESOLVED_PLACEHOLDER": (
        "Template still contains an unresolved placeholder after rendering — "
        "check for a malformed {example} or a value containing '{opener}'"
    ),
    "TEMPLATE_NAME_NOT_A_STRING": "Header and query names must be strings",
    "TEMPLATE_NAME_TEMPLATED": "'{name}' is not a valid name — names cannot be templated",
    "TEMPLATE_BODY_KEY_NOT_A_STRING": "JSON body keys must be strings",
    "TEMPLATE_BODY_KEY_TEMPLATED": "'{key}' is not a valid body key — keys cannot be templated",
    "TEMPLATE_DESTINATION_MOVED": "Rendered URL does not match the tool's pinned destination",
}

def text(code: str, params: dict | None = None) -> str:
    out = ENGLISH[code]
    for key, value in (params or {}).items():
        out = out.replace("{" + key + "}", str(value))
    return out


def payload(code: str, params: dict | None = None, detail: str | None = None) -> dict:
    """The fields an error event or body carries for a message: the English
    text, its code and params, and `detail` (text the server didn't write,
    shown after the message as it is)."""
    shown = {key: str(value) for key, value in (params or {}).items()}
    english = text(code, shown) + (f": {detail}" if detail else "")
    out = {"error": english, "code": code}
    if shown:
        out["params"] = shown
    if detail:
        out["detail"] = detail
    return out


class CodedMessage:
    """Mixin for an exception a person reads: str(e) is its English text, and
    `code` and `params` name it for the apps."""

    def __init__(self, code: str, **params):
        self.code = code
        self.params = {key: str(value) for key, value in params.items()}
        super().__init__(text(code, self.params))
