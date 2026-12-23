/**
 * The messages the cloud's connector code sends, by code, with the English it sends alongside:
 * the retrieval server's (graph_tools/messages.py, graph/messages.py) and the proxy's
 * (ConnectorMessage, ToolMessage). The apps translate each by its code (`serverMessages.<CODE>`),
 * so every code here already has its text in translation.json and Localizable.strings.
 */

interface Message {
  english: string;
  /** Params with fixed values the text quotes literally, as the proxy's enums carry them. */
  literals?: Record<string, string>;
}

export const MESSAGES = {
  // The retrieval server's.
  SPEC_REF_TOO_DEEP: { english: '$ref nesting is too deep' },
  SPEC_REF_NOT_LOCAL: { english: 'Only local $ref is supported, got \'{ref}\'' },
  SPEC_REF_UNRESOLVED: { english: '$ref \'{ref}\' does not resolve' },
  SPEC_REF_NOT_AN_OBJECT: { english: '$ref \'{ref}\' does not point at an object' },
  SPEC_REF_CHAIN_TOO_LONG: { english: '$ref chain is too long' },
  SPEC_NO_SERVER: { english: 'The spec does not say which server to call. Add a servers entry, or define the tool by hand with the base URL.' },
  SPEC_NOT_AN_OBJECT: { english: 'The spec is not a JSON object.' },
  SPEC_NOT_OPENAPI: { english: 'This does not look like an OpenAPI or Swagger document (no openapi or swagger version field).' },
  SPEC_NO_PATHS: { english: 'The spec defines no paths.' },
  SPEC_YAML_UNSUPPORTED: { english: 'That document is not JSON, and YAML specs are not supported here. Link the JSON version of the spec.' },
  SPEC_NOT_JSON_OR_YAML: { english: 'That document is neither valid JSON nor valid YAML.' },
  SPEC_PARSED_NOT_AN_OBJECT: { english: 'The spec did not parse into an object.' },
  TOOL_DEFINITION_NAME_REQUIRED: { english: 'name is required' },
  TOOL_DEFINITION_NO_DESCRIPTION: { english: 'Tool \'{name}\' has no description' },
  TOOL_DEFINITION_URL_REQUIRED: { english: 'request.url is required' },
  TOOL_DEFINITION_URL_NOT_HTTPS: { english: 'request.url must be an https URL' },
  TOOL_DEFINITION_URL_NO_HOST: { english: 'request.url must include a host' },
  TOOL_DEFINITION_URL_TEMPLATED_ORIGIN: { english: 'request.url may not template its scheme or host — the destination is fixed when the tool is defined' },
  TOOL_DEFINITION_PARAMETERS_NOT_A_SCHEMA: { english: 'parameters must be a JSON Schema object' },
  TOOL_DEFINITION_PROPERTIES_NOT_AN_OBJECT: { english: 'parameters.properties must be an object' },
  TOOL_DEFINITION_FIELD_NOT_JSON: { english: '{field} is not valid JSON' },
  TOOL_DEFINITION_FIELD_NOT_AN_OBJECT: { english: '{field} must be an object' },
  TOOL_DEFINITION_METHOD_NOT_ALLOWED: { english: 'Tool \'{name}\' uses method \'{method}\', which is not allowed' },
  TOOL_DEFINITION_BODY_TYPE_INVALID: { english: 'Tool \'{name}\' has bodyType \'{bodyType}\', expected json or form' },
  TOOL_DEFINITION_RESPONSE_MODE_INVALID: { english: 'Tool \'{name}\' has responseTransform.mode \'{mode}\'' },
  TOOL_DEFINITION_JSON_PATH_MISSING: { english: 'Tool \'{name}\' uses json_path but sets no path' },
  TOOL_DEFINITION_UNDECLARED_ARGUMENTS: { english: 'Tool \'{name}\' references undeclared argument(s): {arguments}' },
  UNSAFE_REQUEST_NO_HOST: { english: 'Request has no host' },
  UNSAFE_REQUEST_HOST_UNRESOLVED: { english: 'Could not resolve host \'{host}\'' },
  UNSAFE_REQUEST_HOST_NO_ADDRESSES: { english: 'Host \'{host}\' resolved to no addresses' },
  UNSAFE_REQUEST_HOST_NOT_PUBLIC: { english: 'Host \'{host}\' resolves to a non-public address and cannot be called' },
  UNSAFE_REQUEST_NOT_HTTPS: { english: 'Only https URLs are allowed (got \'{scheme}\')' },
  UNSAFE_REQUEST_NO_SCHEME: { english: 'Only https URLs are allowed (got \'no scheme\')' },
  UNSAFE_REQUEST_URL_NO_HOST: { english: 'URL has no host' },
  UNSAFE_REQUEST_HEADER_NEWLINE: { english: 'Header \'{header}\' contains a newline and would allow header injection' },
  UNSAFE_REQUEST_METHOD_NOT_ALLOWED: { english: 'HTTP method \'{method}\' is not allowed' },
  TEMPLATE_ARGUMENT_MISSING: { english: '\'{name}\' is not present in the call arguments' },
  TEMPLATE_CREDENTIAL_MISSING: { english: '\'{name}\' is not present in the stored credentials' },
  TEMPLATE_VALUE_EMPTY: { english: '\'{name}\' is empty' },
  TEMPLATE_NOT_A_STRING: { english: 'Expected a string template, got {type}' },
  TEMPLATE_UNRESOLVED_PLACEHOLDER: { english: 'Template still contains an unresolved placeholder after rendering — check for a malformed {example} or a value containing \'{opener}\'' },
  TEMPLATE_NAME_NOT_A_STRING: { english: 'Header and query names must be strings' },
  TEMPLATE_NAME_TEMPLATED: { english: '\'{name}\' is not a valid name — names cannot be templated' },
  TEMPLATE_BODY_KEY_NOT_A_STRING: { english: 'JSON body keys must be strings' },
  TEMPLATE_BODY_KEY_TEMPLATED: { english: '\'{key}\' is not a valid body key — keys cannot be templated' },
  TEMPLATE_DESTINATION_MOVED: { english: 'Rendered URL does not match the tool\'s pinned destination' },
  CONNECTOR_PREVIEW_URL_MISSING: { english: 'Enter the URL of the API\'s spec.' },
  CONNECTOR_PREVIEW_FETCH_FAILED: { english: 'Could not fetch that URL' },
  CONNECTOR_PREVIEW_HTTP_STATUS: { english: 'The spec URL returned HTTP {status}.' },
  CONNECTOR_PREVIEW_TOO_LARGE: { english: 'That document is too large to read as a spec.' },
  CONNECTOR_PREVIEW_UNREADABLE: { english: 'That spec could not be read. It may use features we do not support yet.' },
  CONNECTOR_PREVIEW_NO_OPERATIONS: { english: 'No operation in that spec could be turned into a tool.' },
  // The proxy's.
  CONNECTOR_SPEC_URL_MISSING: { english: 'Paste the API\'s OpenAPI document url to see what it offers.' },
  CONNECTOR_IMPORT_SPEC_URL_MISSING: { english: 'The import is missing the spec url the operations came from.' },
  CONNECTOR_IMPORT_NOTHING_SELECTED: { english: 'No operations were selected, so there is nothing to import.' },
  CONNECTOR_IMPORT_TOO_MANY_OPERATIONS: { english: 'You selected {count} operations; at most {max} can be imported at once. Every tool\'s description is placed in the model\'s context, so a long list costs the agent more than it gives it.' },
  CONNECTOR_IMPORT_DUPLICATE_NAMES: { english: 'Nothing was imported: these tool names appear more than once in the selection — {names}. Each tool needs its own name.' },
  CONNECTOR_IMPORT_OPERATION_INVALID: { english: 'Nothing was imported: {failed} of {total} selected operation could not be turned into a tool. {failures}' },
  CONNECTOR_IMPORT_OPERATIONS_INVALID: { english: 'Nothing was imported: {failed} of {total} selected operations could not be turned into a tool. {failures}' },
  CONNECTOR_SERVICE_FAILED: { english: 'The connector service could not read that url ({status}).' },
  TOOL_HEADER_PLAIN_TEXT_SECRET: { english: 'Header \'{header}\' holds a key in plain text, so it would be stored with the tool as it is. Save the key once under a credential name, then write the header as "Bearer {credentialExample}": the key is kept encrypted and filled in only when the call is made.', literals: { credentialExample: '{{credential.some_key}}' } },
  TOOL_NAME_INVALID: { english: 'Tool name \'{name}\' is not valid. Use 3 to 64 characters: start with a lowercase letter, then lowercase letters, digits or underscores (for example: create_linear_issue).' },
  TOOL_NAME_RESERVED: { english: 'Tool name \'{name}\' is reserved by a built-in tool. Built-in names are: {builtInNames}. Please choose a different name.' },
  TOOL_DESCRIPTION_TOO_SHORT: { english: 'Tool description is too short ({length} characters). The model only sees this description, so it must be at least {min} characters explaining when to use the tool.' },
  TOOL_DESCRIPTION_TOO_LONG: { english: 'Tool description is too long ({length} characters). The maximum is {max} characters.' },
  TOOL_PROVIDER_UNSUPPORTED: { english: 'Tool provider \'{provider}\' is not supported. Supported providers: {allowed}.' },
  TOOL_STATUS_INVALID: { english: 'Tool status \'{status}\' is not valid. Use one of: {allowed}.' },
  TOOL_ORIGIN_INVALID: { english: 'Tool origin \'{origin}\' is not valid. Use one of: {allowed}.' },
  TOOL_PARAMETERS_NOT_JSON: { english: 'Tool parameters is not valid JSON' },
  TOOL_PARAMETERS_NOT_JSON_OBJECT: { english: 'Tool parameters must be a JSON object.' },
  TOOL_PARAMETERS_UNKNOWN_FIELDS: { english: 'Tool parameters contain unsupported field(s): {fields}. Only \'type\', \'properties\' and \'required\' are allowed at the top level.' },
  TOOL_PARAMETERS_TYPE_MISSING: { english: 'Tool parameters must have "type": "object" at the top level.' },
  TOOL_PARAMETERS_TYPE_WRONG: { english: 'Tool parameters must have "type": "object" at the top level, not "{type}".' },
  TOOL_PARAMETERS_ADDITIONAL_PROPERTIES: { english: 'Tool parameters may not use an \'additionalProperties\' schema object. Every argument the model may send must be declared in \'properties\'.' },
  TOOL_PARAMETERS_PROPERTIES_MISSING: { english: 'Tool parameters must contain a \'properties\' object listing the arguments the model may send (use an empty object {} for a tool that takes no arguments).' },
  TOOL_PARAMETERS_TOO_MANY: { english: 'Tool parameters declare {count} properties; the maximum is {max}. Consider splitting this into more than one tool.' },
  TOOL_PARAMETERS_REQUIRED_NOT_ARRAY: { english: 'Tool parameters \'required\' must be an array of property names.' },
  TOOL_PARAMETERS_REQUIRED_ENTRY_NOT_STRING: { english: 'Tool parameters \'required\' entry #{index} must be a property name string.' },
  TOOL_PARAMETERS_REQUIRED_UNDECLARED: { english: 'Tool parameters mark \'{name}\' as required, but no such property is declared. Declared properties: {declared}.' },
  TOOL_PARAMETERS_REQUIRED_NONE_DECLARED: { english: 'Tool parameters mark \'{name}\' as required, but no such property is declared. Declared properties: (none).' },
  TOOL_PARAMETER_NAME_INVALID: { english: 'Parameter name \'{name}\' is not valid. Use letters, digits and underscores, starting with a letter or underscore.' },
  TOOL_PARAMETER_NOT_OBJECT: { english: 'Parameter \'{name}\' must be described by an object such as {"type": "string", "description": "..."}.' },
  TOOL_PARAMETER_UNKNOWN_FIELDS: { english: 'Parameter \'{name}\' uses unsupported field(s): {fields}. Only \'type\', \'description\' and \'enum\' are allowed — nested objects, arrays and $ref are not supported.' },
  TOOL_PARAMETER_TYPE_MISSING: { english: 'Parameter \'{name}\' is missing a \'type\'. Use one of: {allowed}.' },
  TOOL_PARAMETER_TYPE_UNSUPPORTED: { english: 'Parameter \'{name}\' has unsupported type \'{type}\'. Use one of: {allowed}.' },
  TOOL_PARAMETER_DESCRIPTION_NOT_TEXT: { english: 'Parameter \'{name}\' has a non-text \'description\'.' },
  TOOL_PARAMETER_ENUM_INVALID: { english: 'Parameter \'{name}\' has an \'enum\' that is not a non-empty array of allowed values.' },
  TOOL_PARAMETER_ENUM_NOT_SCALAR: { english: 'Parameter \'{name}\' has an \'enum\' containing a non-scalar value. Enum values must be plain strings, numbers or booleans.' },
  TOOL_REQUEST_NOT_JSON: { english: 'Tool request is not valid JSON' },
  TOOL_REQUEST_NOT_JSON_OBJECT: { english: 'Tool request must be a JSON object.' },
  TOOL_REQUEST_UNKNOWN_FIELDS: { english: 'Tool request contains unsupported field(s): {fields}. Allowed fields: method, url, headers, query, body, bodyType.' },
  TOOL_REQUEST_METHOD_MISSING: { english: 'Tool request is missing a \'method\'.' },
  TOOL_METHOD_NOT_ALLOWED: { english: 'HTTP method \'{method}\' is not allowed. Use one of: {allowed}.' },
  TOOL_REQUEST_URL_MISSING: { english: 'Tool request is missing a \'url\'.' },
  TOOL_REQUEST_BODY_NOT_OBJECT: { english: 'Tool request \'body\' must be an object of field names to values, or null for no body.' },
  TOOL_REQUEST_BODY_TYPE_INVALID: { english: 'Tool request \'bodyType\' must be one of: {allowed}.' },
  TOOL_URL_NOT_ABSOLUTE: { english: 'Tool request url \'{url}\' is not an absolute URL. It must start with https://' },
  TOOL_URL_NOT_HTTPS: { english: 'Tool request url \'{url}\' must use https. Plain http is not allowed for customer tools.' },
  TOOL_URL_HOST_PLACEHOLDER: { english: 'Tool request url has a placeholder in its scheme or host (\'{authority}\'). The host is fixed when the tool is defined — only the path, query values, header values and body values may be templated.' },
  TOOL_URL_NO_HOST: { english: 'Tool request url \'{url}\' has no host.' },
  TOOL_PLACEHOLDER_INVALID: { english: 'Placeholder \'{placeholder}\' is not valid. Placeholders are spelled {argsExample} or {credentialExample}.', literals: { credentialExample: '{{credential.some_key}}', argsExample: '{{args.some_parameter}}' } },
  TOOL_PLACEHOLDER_UNDECLARED: { english: 'Placeholder \'{placeholder}\' refers to a parameter that is not declared. Declared parameters: {declared}.' },
  TOOL_PLACEHOLDER_NONE_DECLARED: { english: 'Placeholder \'{placeholder}\' refers to a parameter that is not declared. Declared parameters: (none).' },
  TOOL_RESPONSE_TRANSFORM_NOT_JSON: { english: 'Tool response transform is not valid JSON' },
  TOOL_RESPONSE_TRANSFORM_NOT_JSON_OBJECT: { english: 'Tool response transform must be a JSON object.' },
  TOOL_RESPONSE_TRANSFORM_UNKNOWN_FIELDS: { english: 'Tool response transform contains unsupported field(s): {fields}. Allowed fields: mode, path, maxChars.' },
  TOOL_RESPONSE_TRANSFORM_MODE_MISSING: { english: 'Tool response transform is missing a \'mode\'.' },
  TOOL_RESPONSE_TRANSFORM_MODE_INVALID: { english: 'Tool response transform mode \'{mode}\' is not valid. Use one of: {allowed}.' },
  TOOL_RESPONSE_TRANSFORM_PATH_MISSING: { english: 'Tool response transform mode \'json_path\' needs a dotted \'path\', for example data.issueCreate.issue.identifier.' },
  TOOL_RESPONSE_TRANSFORM_MAX_CHARS_NOT_INTEGER: { english: 'Tool response transform \'maxChars\' must be a whole number.' },
  TOOL_RESPONSE_TRANSFORM_MAX_CHARS_OUT_OF_RANGE: { english: 'Tool response transform \'maxChars\' is {value}; it must be between 1 and {max}.' },
  TOOL_REQUEST_FIELD_NOT_OBJECT: { english: 'Tool request \'{field}\' must be an object mapping names to text values.' },
  TOOL_REQUEST_FIELD_VALUE_NOT_TEXT: { english: 'Tool request \'{field}.{key}\' must be a text value — templates such as "{argsLimitExample}" are strings.', literals: { argsLimitExample: '{{args.limit}}' } },
  INVALID_REQUEST_FORMAT: { english: 'Invalid request format' },
} satisfies Record<string, Message>;

export type MessageCode = keyof typeof MESSAGES;

/** The English for `code` with each `{param}` filled in: literals first, then params, as the proxy folds them. */
export function messageText(code: MessageCode, params: Record<string, string> = {}): string {
  const message: Message = MESSAGES[code];
  return Object.entries({ ...message.literals, ...params }).reduce((out, [key, value]) => out.split(`{${key}}`).join(value), message.english);
}

/** A refusal the person reads: its English is the message, and `code` and `params` name it for the apps. */
export class ConnectorError extends Error {
  readonly params: Record<string, string>;

  constructor(readonly code: MessageCode, params: Record<string, string> = {}) {
    super(messageText(code, params));
    this.params = { ...(MESSAGES[code] as Message).literals, ...params };
  }

  /** The proxy's ErrorResponse fields: `error`, `code`, and `params` (null when there are none). */
  get body(): { error: string; code: string; params: Record<string, string> | null } {
    return { error: this.message, code: this.code, params: Object.keys(this.params).length ? this.params : null };
  }
}
