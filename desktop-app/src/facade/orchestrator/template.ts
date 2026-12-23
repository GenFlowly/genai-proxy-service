/**
 * The prompt template of a Coding agent step, rendered the way the retrieval server renders it
 * (graph/nodes/llm_node._render_template), for the variables a coding-only turn has. The rules are
 * the server's, so a prompt reads the same whichever side runs the step:
 *
 * - `{name}` is a value from the turn's scratch (an earlier step's output), the state's scalars or
 *   the computed variables; `{name.field}` reads into an object an earlier step wrote. A list or
 *   object renders as JSON in Python's `json.dumps` spelling; a missing value renders as nothing.
 * - `{?name}…{/name}` renders its body only when `name` has a real value.
 * - Computed: `query` (the rewritten query, else the question), `current_date` (UTC, YYYY-MM-DD),
 *   and `context`, `chunks_text` and `web_context`, which a coding-only turn has none of, so they
 *   render the server's placeholder texts and count as absent in a section.
 */

/** The state a coding-only turn renders from: the question, the scratch of earlier steps and the turn's scalars. */
export interface TemplateState {
  original_query: string;
  rewritten_query?: string | null;
  scratch?: Record<string, unknown>;
  [key: string]: unknown;
}

export const NO_CONTEXT = 'No relevant context found.';
export const NO_WEB_CONTEXT = 'No web search results available.';

const SECTION = /\{\?(\w+)\}([\s\S]*?)\{\/\1\}/g;
const PLACEHOLDER = /\{(\w+(?:\.\w+)*)\}/g;

type Scalar = string | number | boolean;

const isScalar = (value: unknown): value is Scalar => typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

function scalars(record: Record<string, unknown>): Record<string, Scalar> {
  return Object.fromEntries(Object.entries(record).filter(([, v]) => isScalar(v))) as Record<string, Scalar>;
}

/** A value as Python's `str()` spells it where it differs from JavaScript's. */
function pythonStr(value: Scalar): string {
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  return String(value);
}

/** A value as Python's `json.dumps(value, ensure_ascii=False)` spells it: `, ` and `: ` separators, lowercase literals. */
export function pythonJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(pythonJson).join(', ')}]`;
  if (typeof value === 'object') return `{${Object.entries(value as Record<string, unknown>).map(([k, v]) => `${JSON.stringify(k)}: ${pythonJson(v)}`).join(', ')}}`;
  return 'null';
}

/** Today in UTC as the server's `current_date`. */
export function currentDate(now: Date): string {
  return now.toISOString().slice(0, 10);
}

export function renderTemplate(template: string, state: TemplateState, now: Date = new Date()): string {
  const scratch = state.scratch ?? {};
  const computed: Record<string, string> = {
    context: NO_CONTEXT,
    query: (typeof state.rewritten_query === 'string' && state.rewritten_query) || state.original_query || '',
    chunks_text: '',
    web_context: NO_WEB_CONTEXT,
    current_date: currentDate(now),
  };
  const all: Record<string, Scalar> = { ...scalars(scratch), ...scalars(state), ...computed };

  const hasValue = (name: string): boolean => {
    if (name === 'context' || name === 'web_context' || name === 'chunks_text') return false;
    const value = name in scratch ? scratch[name] : state[name];
    if (value === null || value === undefined) return name in all && String(all[name]).trim() !== '';
    if (typeof value === 'string') return value.trim() !== '';
    if (Array.isArray(value)) return value.length > 0;
    if (isObject(value)) return Object.keys(value).length > 0;
    return Boolean(value);
  };

  const withSections = template.replace(SECTION, (_match, name: string, body: string) => (hasValue(name) ? body : ''));

  return withSections.replace(PLACEHOLDER, (_match, key: string) => {
    const [head, ...path] = key.split('.');
    let value: unknown = head in all ? all[head] : scratch[head];
    for (const part of path) value = isObject(value) ? value[part] : undefined;
    if (Array.isArray(value) || isObject(value)) return pythonJson(value);
    return value === null || value === undefined ? '' : pythonStr(value as Scalar);
  });
}
