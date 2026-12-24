import { ConnectorError } from '../../src/connectors/messages';
import { importOperations, labelFor, MAX_IMPORTED_OPERATIONS, previewSpec, slugFor, SpecOperation } from '../../src/connectors/openapi';
import { fakeFetch, lookup } from './fakeNetwork';

/** The proxy's ConnectorsImportTest, with its inputs, plus the exact messages its code produces. */

const specUrl = 'https://api.example.com/openapi.json';

function operation(overrides: Record<string, unknown> = {}) {
  return {
    name: 'list_issues',
    description: "List the issues in the customer's tracker.",
    method: 'GET',
    path: '/v1/issues',
    parameters: { type: 'object', properties: { limit: { type: 'integer' } }, required: [] },
    request: {
      method: 'GET',
      url: 'https://api.example.com/v1/issues',
      headers: { Authorization: 'Bearer {{credential.api_key}}' },
      query: { limit: '{{args.limit}}' },
      body: null,
    },
    responseTransform: { mode: 'json', maxChars: 8000 },
    ...overrides,
  };
}

function refusal(run: () => unknown): ConnectorError {
  try {
    run();
  } catch (e) {
    if (e instanceof ConnectorError) return e;
    throw e;
  }
  throw new Error('expected a refusal');
}

describe('importOperations validates as the proxy does', () => {
  it('refuses a batch with bad operations whole, naming each one and why', () => {
    const e = refusal(() => importOperations(specUrl, 'EXAMPLE', [
      operation(),
      operation({ name: 'close_issue', request: { method: 'GET', url: 'http://api.example.com/v1/close' } }),
      operation({ name: 'Create Issue', path: '/v1/issues' }),
      operation({ name: 'short_desc', description: 'too short' }),
    ]));
    expect(e.code).toBe('CONNECTOR_IMPORT_OPERATIONS_INVALID');
    expect(e.params.failed).toBe('3');
    expect(e.params.total).toBe('4');
    expect(e.message).toBe(
      'Nothing was imported: 3 of 4 selected operations could not be turned into a tool. '
      + "close_issue (GET /v1/issues) — Tool request url 'http://api.example.com/v1/close' must use https. Plain http is not allowed for customer tools. "
      + "Create Issue (GET /v1/issues) — Tool name 'Create Issue' is not valid. Use 3 to 64 characters: start with a lowercase letter, then lowercase letters, digits or underscores (for example: create_linear_issue). "
      + 'short_desc (GET /v1/issues) — Tool description is too short (9 characters). The model only sees this description, so it must be at least 10 characters explaining when to use the tool.',
    );
    expect(e.message).not.toContain('list_issues');
    expect(e.body).toEqual({ error: e.message, code: e.code, params: e.params });
  });

  it('turns a valid batch into openapi drafts pointing back at the spec', () => {
    const result = importOperations(specUrl, ' EXAMPLE ', [operation(), operation({ name: 'close_issue' })]);
    expect(result.connectorId).toBe('api-example-com-openapi-json-1b2b05bd');
    expect(result.label).toBe('api.example.com');
    expect(result.ref).toBe(specUrl);
    expect(result.credentialRef).toBe('EXAMPLE');
    expect(result.rows.map((r) => r.name)).toEqual(['list_issues', 'close_issue']);
    for (const row of result.rows) {
      expect(row).toMatchObject({ status: 'draft', origin: 'openapi', originRef: specUrl, provider: 'http', credentialRef: 'EXAMPLE', lastDryRunAt: '' });
      expect(JSON.parse(row.request)).toEqual(operation().request);
      expect(JSON.parse(row.parameters)).toEqual(operation().parameters);
    }
  });

  it('refuses two operations with the same name', () => {
    const e = refusal(() => importOperations(specUrl, '', [operation(), operation({ name: ' list_issues ' })]));
    expect(e.code).toBe('CONNECTOR_IMPORT_DUPLICATE_NAMES');
    expect(e.params).toEqual({ names: 'list_issues' });
  });

  it('refuses an empty selection, a selection past the cap, and a missing spec url', () => {
    expect(refusal(() => importOperations(specUrl, '', [])).code).toBe('CONNECTOR_IMPORT_NOTHING_SELECTED');
    expect(refusal(() => importOperations(specUrl, '', undefined)).code).toBe('CONNECTOR_IMPORT_NOTHING_SELECTED');
    const tooMany = refusal(() => importOperations(specUrl, '', Array.from({ length: MAX_IMPORTED_OPERATIONS + 1 }, (_, i) => operation({ name: `tool_${i + 1}` }))));
    expect(tooMany.code).toBe('CONNECTOR_IMPORT_TOO_MANY_OPERATIONS');
    expect(tooMany.params).toEqual({ count: '21', max: '20' });
    expect(refusal(() => importOperations('  ', '', [operation()])).code).toBe('CONNECTOR_IMPORT_SPEC_URL_MISSING');
  });

  it('names one failing operation in the singular', () => {
    const e = refusal(() => importOperations(specUrl, '', [operation({ name: 'web_search' })]));
    expect(e.code).toBe('CONNECTOR_IMPORT_OPERATION_INVALID');
    expect(e.message).toBe(
      'Nothing was imported: 1 of 1 selected operation could not be turned into a tool. '
      + "web_search (GET /v1/issues) — Tool name 'web_search' is reserved by a built-in tool. Built-in names are: generate_pdf, web_search. Please choose a different name.",
    );
  });

  it('reads the body as the proxy does: unknown fields and missing names are malformed', () => {
    expect(refusal(() => importOperations(specUrl, '', [{ ...operation(), provider: 'http' }])).code).toBe('INVALID_REQUEST_FORMAT');
    expect(refusal(() => importOperations(specUrl, '', [{ description: 'no name at all here' }])).code).toBe('INVALID_REQUEST_FORMAT');
    expect(refusal(() => importOperations(specUrl, '', 'x')).code).toBe('INVALID_REQUEST_FORMAT');
    expect(refusal(() => importOperations(specUrl, '', [operation({ description: null })])).code).toBe('INVALID_REQUEST_FORMAT');
  });

  it('reports each validator message with its literals filled in', () => {
    const cases: [Record<string, unknown>, string, string][] = [
      [{ parameters: null }, 'TOOL_PARAMETERS_NOT_JSON', 'Tool parameters is not valid JSON'],
      [{ parameters: [] }, 'TOOL_PARAMETERS_NOT_JSON_OBJECT', 'Tool parameters must be a JSON object.'],
      [{ parameters: { type: 'object', properties: { 'a-b': { type: 'string' } } } }, 'TOOL_PARAMETER_NAME_INVALID', "Parameter name 'a-b' is not valid. Use letters, digits and underscores, starting with a letter or underscore."],
      [{ parameters: { type: 'object', properties: { a: { type: 'array' } } } }, 'TOOL_PARAMETER_TYPE_UNSUPPORTED', "Parameter 'a' has unsupported type 'array'. Use one of: boolean, integer, number, string."],
      [{ parameters: { type: 'object', properties: { a: { type: 'string', enum: [null] } } } }, 'TOOL_PARAMETER_ENUM_NOT_SCALAR', "Parameter 'a' has an 'enum' containing a non-scalar value. Enum values must be plain strings, numbers or booleans."],
      [{ parameters: { type: 'object', properties: {}, required: ['x'] } }, 'TOOL_PARAMETERS_REQUIRED_NONE_DECLARED', "Tool parameters mark 'x' as required, but no such property is declared. Declared properties: (none)."],
      [{ request: { method: 'GET', url: 'https://api.example.com/{{args.limit}}', query: { a: '{{ args.nope }}' } } }, 'TOOL_PLACEHOLDER_UNDECLARED', "Placeholder '{{args.nope}}' refers to a parameter that is not declared. Declared parameters: limit."],
      [{ request: { method: 'GET', url: 'https://api.example.com', query: { a: '{{arg.limit}}' } } }, 'TOOL_PLACEHOLDER_INVALID', "Placeholder '{{arg.limit}}' is not valid. Placeholders are spelled {{args.some_parameter}} or {{credential.some_key}}."],
      [{ request: { method: 'GET', url: 'https://{{args.limit}}.example.com/x' } }, 'TOOL_URL_HOST_PLACEHOLDER', "Tool request url has a placeholder in its scheme or host ('https://{{args.limit}}.example.com'). The host is fixed when the tool is defined — only the path, query values, header values and body values may be templated."],
      [{ request: { method: 'GET', url: '/api/v3/pet' } }, 'TOOL_URL_NOT_ABSOLUTE', "Tool request url '/api/v3/pet' is not an absolute URL. It must start with https://"],
      [{ request: { method: 'GET', url: 'https://x.example.com', query: { a: 5 } } }, 'TOOL_REQUEST_FIELD_VALUE_NOT_TEXT', 'Tool request \'query.a\' must be a text value — templates such as "{{args.limit}}" are strings.'],
      [{ request: { method: 'TRACE', url: 'https://x.example.com' } }, 'TOOL_METHOD_NOT_ALLOWED', "HTTP method 'TRACE' is not allowed. Use one of: DELETE, GET, PATCH, POST, PUT."],
      [{ request: { method: 'GET', url: 'https://x.example.com', headers: { 'X-API-Key': '{{args.limit}}' } } }, 'TOOL_HEADER_PLAIN_TEXT_SECRET', 'Header \'X-API-Key\' holds a key in plain text, so it would be stored with the tool as it is. Save the key once under a credential name, then write the header as "Bearer {{credential.some_key}}": the key is kept encrypted and filled in only when the call is made.'],
      [{ responseTransform: { mode: 'json', maxChars: 40000 } }, 'TOOL_RESPONSE_TRANSFORM_MAX_CHARS_OUT_OF_RANGE', "Tool response transform 'maxChars' is 40000; it must be between 1 and 32000."],
      [{ responseTransform: { mode: 'json_path', path: ' ' } }, 'TOOL_RESPONSE_TRANSFORM_PATH_MISSING', "Tool response transform mode 'json_path' needs a dotted 'path', for example data.issueCreate.issue.identifier."],
    ];
    for (const [overrides, code, english] of cases) {
      const e = refusal(() => importOperations(specUrl, '', [operation(overrides)]));
      expect(e.message).toBe(`Nothing was imported: 1 of 1 selected operation could not be turned into a tool. list_issues (GET /v1/issues) — ${english}`);
      expect(code).toMatch(/^TOOL_/);
    }
  });

  it('refuses a header that spells a key out, and never repeats the key', () => {
    const key = ['sk', 'proj', 'Ab3'.repeat(9)].join('-');
    const jwt = [`eyJ${'h'.repeat(10)}`, 'p'.repeat(12), 's'.repeat(12)].join('.');
    for (const value of [key, `Bearer ${key}`, `token=${'v'.repeat(16)}`, jwt]) {
      const e = refusal(() => importOperations(specUrl, '', [operation({ request: { method: 'GET', url: 'https://x.example.com', headers: { 'X-Thing': value } } })]));
      expect(e.message).toContain("Header 'X-Thing' holds a key in plain text");
      expect(e.message).not.toContain(value);
    }
    expect(() => importOperations(specUrl, '', [operation({ request: { method: 'GET', url: 'https://x.example.com', headers: { 'X-Request-Id': '3f2b8c1e-9a4d-4c7b-8e2f-1a2b3c4d5e6f' } } })])).not.toThrow();
  });
});

describe('a previewed spec imports as the proxy would import it', () => {
  async function preview(file: string, url: string): Promise<SpecOperation[]> {
    const { fetch } = fakeFetch({ status: 200, headers: { 'content-type': 'application/yaml' }, file });
    const reply = await previewSpec(url, { fetch, lookup });
    expect(reply.ok).toBe(true);
    return reply.operations;
  }

  it('refuses the petstore3 operations, whose server is relative, as the proxy would', async () => {
    const url = 'https://petstore3.swagger.io/api/v3/openapi.json';
    const operations = await preview('specs/petstore3.json', url);
    const e = refusal(() => importOperations(url, '', JSON.parse(JSON.stringify(operations.slice(0, 2)))));
    expect(e.code).toBe('CONNECTOR_IMPORT_OPERATIONS_INVALID');
    expect(e.message).toBe(
      'Nothing was imported: 2 of 2 selected operations could not be turned into a tool. '
      + "findpetsbystatus (GET /pet/findByStatus) — Tool request url '/api/v3/pet/findByStatus' is not an absolute URL. It must start with https:// "
      + "findpetsbytags (GET /pet/findByTags) — Tool request url '/api/v3/pet/findByTags' is not an absolute URL. It must start with https://",
    );
  });

  it('refuses an operation whose spec declares an Authorization header parameter', async () => {
    const operations = await preview('edge/edge.json', 'https://api.example.com/edge.json');
    const listItems = operations.find((op) => op.name === 'listitems')!;
    const e = refusal(() => importOperations('https://api.example.com/edge.json', '', [JSON.parse(JSON.stringify(listItems))]));
    expect(e.message).toContain("Header 'Authorization' holds a key in plain text");
  });
});

describe('connector ids and labels', () => {
  it('slugs a spec url the way the proxy does', () => {
    expect(slugFor('https://api.example.com/openapi.json')).toBe('api-example-com-openapi-json-1b2b05bd');
    expect(slugFor('  https://api.example.com/openapi.json \n')).toBe('api-example-com-openapi-json-1b2b05bd');
    expect(slugFor('https://petstore3.swagger.io/api/v3/openapi.json')).toBe('petstore3-swagger-io-api-v3-openapi-json-715e581e');
    expect(slugFor('https://:::/')).toBe('spec-e3643860');
    const long = 'https://api.example.com/some/very/long/path/that/goes/on/and/on/';
    expect(slugFor(`${long}alpha.json`)).not.toBe(slugFor(`${long}beta.json`));
  });

  it('labels a spec by its host', () => {
    expect(labelFor('https://www.example.com:8443/openapi.json')).toBe('example.com');
    expect(labelFor('https://user@api.example.com/x')).toBe('api.example.com');
    expect(labelFor('api.example.com/x')).toBe('api.example.com');
  });
});
