import http from 'http';
import type { AddressInfo } from 'net';

/** One call the fake vendor took: never a key in a test's output, only whether it was the one expected. */
export interface VendorCall {
  method: string;
  url: string;
  authorization: string | undefined;
  body: string;
}

export interface FakeOpenAiOptions {
  /** The reply's words, streamed one per tick; the call is given, so a reply can depend on what was asked. */
  words?: (call: VendorCall) => string[];
  tickMs?: () => number;
  /** A tool to call instead of answering in words, for a streamed call that offers it and has no result of it yet. */
  tool?: (call: VendorCall) => { name: string; arguments: Record<string, unknown> } | null;
}

/** The result of the last tool call a request carries, as the model reads it; null when it carries none. */
export function toolResultIn(call: VendorCall): string | null {
  const { input = [], messages = [] } = JSON.parse(call.body) as { input?: { type?: string; output?: unknown }[]; messages?: { role?: string; content?: unknown }[] };
  const result = input.filter((item) => item.type === 'function_call_output').at(-1)?.output ?? messages.filter((m) => m.role === 'tool').at(-1)?.content;
  return result === undefined || result === null ? null : typeof result === 'string' ? result : JSON.stringify(result);
}

/**
 * A fake OpenAI on loopback for the real sidecar's turns (the gateway is pointed at it with
 * GENFLOWLY_GATEWAY_OPENAI_URL and GENFLOWLY_TEST_GATEWAY_HTTP=1): `/v1/responses` streams the
 * Responses API's events, `/v1/chat/completions` the chat completions' chunks (either one the whole
 * reply as JSON when the call doesn't stream, as a title or the memory extraction asks), `/v1/models`
 * lists one model (the key check), and the Realtime client secret and WebRTC offer answer as
 * OpenAI's do. Nothing reaches a real vendor.
 */
export class FakeOpenAi {
  readonly calls: VendorCall[] = [];
  private server: http.Server | null = null;

  constructor(private readonly options: FakeOpenAiOptions = {}) {}

  get url(): string {
    return `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }

  async start(): Promise<this> {
    this.server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const call: VendorCall = { method: req.method ?? '', url: req.url ?? '', authorization: req.headers.authorization, body };
        this.calls.push(call);
        this.answer(call, res);
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', () => resolve()));
    return this;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private answer(call: VendorCall, res: http.ServerResponse): void {
    const { url } = call;
    const words = this.options.words?.(call) ?? ['Hel', 'lo ', 'from ', 'the ', 'fake.'];
    const tickMs = this.options.tickMs?.() ?? 20;
    // The key check (hosts/mac/models.py): one cheap call on the staged key.
    if (url.startsWith('/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'gpt-5.4-nano', object: 'model', owned_by: 'fake' }] }));
      return;
    }
    let streaming = true;
    try {
      streaming = (JSON.parse(call.body) as { stream?: unknown }).stream === true;
    } catch {
      // Not JSON: streamed, as before.
    }
    const usage = { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 };
    // A call without `stream` (a title, the memory extraction) gets the whole reply as JSON, as OpenAI answers one.
    if (url.startsWith('/v1/chat/completions') && !streaming) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'c1', object: 'chat.completion', created: 1, model: 'gpt-5.4-nano', choices: [{ index: 0, message: { role: 'assistant', content: words.join('') }, finish_reason: 'stop' }], usage }));
      return;
    }
    if (url.startsWith('/v1/responses') && !streaming) {
      const text = words.join('');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'resp_1', object: 'response', created_at: 1, model: 'gpt-5.4-nano', status: 'completed', output: [{ id: 'msg_1', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }], usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } }));
      return;
    }
    const tool = /^\/v1\/(chat\/completions|responses)/.test(url) && toolResultIn(call) === null ? this.options.tool?.(call) ?? null : null;
    const called = tool && { name: tool.name, arguments: JSON.stringify(tool.arguments), id: `call_${this.calls.length}` };
    if (called && url.startsWith('/v1/chat/completions')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'gpt-5.4-nano', choices: [{ index: 0, delta, finish_reason: finish }], ...(finish && { usage }) })}\n\n`;
      res.write(chunk({ role: 'assistant', content: null, tool_calls: [{ index: 0, id: called.id, type: 'function', function: { name: called.name, arguments: called.arguments } }] }, null));
      res.end(`${chunk({}, 'tool_calls')}data: [DONE]\n\n`);
      return;
    }
    if (url.startsWith('/v1/chat/completions')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const word of words) res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'gpt-5.4-nano', choices: [{ index: 0, delta: { content: word }, finish_reason: null }] })}\n\n`);
      res.end(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'gpt-5.4-nano', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })}\n\ndata: [DONE]\n\n`);
      return;
    }
    if (url.startsWith('/v1/realtime/client_secrets')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ value: 'ek_fake_secret', expires_at: 1999999999 }));
      return;
    }
    if (url.startsWith('/v1/realtime/calls')) {
      res.writeHead(201, { 'content-type': 'application/sdp', location: '/v1/realtime/calls/rtc_fake1' });
      res.end('v=0 fake answer');
      return;
    }
    if (!url.startsWith('/v1/responses')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"not faked"}}');
      return;
    }
    let seq = 0;
    const send = (type: string, fields: Record<string, unknown>) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...fields })}\n\n`);
    const base = { id: 'resp_1', object: 'response', created_at: 1, model: 'gpt-5.4-nano', output: [], parallel_tool_calls: true, tool_choice: 'auto', tools: [] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    send('response.created', { response: { ...base, status: 'in_progress' } });
    const spent = { input_tokens: 5, output_tokens: 5, total_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
    if (called) {
      const item = { id: 'fc_1', type: 'function_call', status: 'completed', call_id: called.id, name: called.name, arguments: called.arguments };
      send('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', arguments: '' } });
      send('response.function_call_arguments.delta', { item_id: 'fc_1', output_index: 0, delta: called.arguments });
      send('response.function_call_arguments.done', { item_id: 'fc_1', output_index: 0, arguments: called.arguments });
      send('response.output_item.done', { output_index: 0, item });
      send('response.completed', { response: { ...base, status: 'completed', output: [item], usage: spent } });
      res.end();
      return;
    }
    send('response.output_item.added', { output_index: 0, item: { id: 'msg_1', type: 'message', status: 'in_progress', role: 'assistant', content: [] } });
    send('response.content_part.added', { item_id: 'msg_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
    let i = 0;
    const tick = setInterval(() => {
      if (i < words.length) {
        send('response.output_text.delta', { item_id: 'msg_1', output_index: 0, content_index: 0, delta: words[i++], logprobs: [] });
        return;
      }
      clearInterval(tick);
      const text = words.join('');
      const item = { id: 'msg_1', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] };
      send('response.output_text.done', { item_id: 'msg_1', output_index: 0, content_index: 0, text, logprobs: [] });
      send('response.content_part.done', { item_id: 'msg_1', output_index: 0, content_index: 0, part: item.content[0] });
      send('response.output_item.done', { output_index: 0, item });
      send('response.completed', { response: { ...base, status: 'completed', output: [item], usage: spent } });
      res.end();
    }, tickMs);
    res.on('close', () => clearInterval(tick));
  }
}
