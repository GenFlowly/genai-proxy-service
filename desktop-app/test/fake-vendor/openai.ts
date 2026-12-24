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
  /** The reply's words, streamed one per tick. */
  words?: () => string[];
  tickMs?: () => number;
}

/**
 * A fake OpenAI on loopback for the real sidecar's turns (the gateway is pointed at it with
 * GENFLOWLY_GATEWAY_OPENAI_URL and GENFLOWLY_TEST_GATEWAY_HTTP=1): `/v1/responses` streams the
 * Responses API's events, `/v1/chat/completions` the chat completions' chunks, and the Realtime
 * client secret and WebRTC offer answer as OpenAI's do. Nothing reaches a real vendor.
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
        this.calls.push({ method: req.method ?? '', url: req.url ?? '', authorization: req.headers.authorization, body });
        this.answer(req.url ?? '', res);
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

  private answer(url: string, res: http.ServerResponse): void {
    const words = this.options.words?.() ?? ['Hel', 'lo ', 'from ', 'the ', 'fake.'];
    const tickMs = this.options.tickMs?.() ?? 20;
    if (url.startsWith('/v1/chat/completions')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const word of words) res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'gpt-5.4-nano', choices: [{ index: 0, delta: { content: word }, finish_reason: null }] })}\n\n`);
      res.end(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'gpt-5.4-nano', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } })}\n\ndata: [DONE]\n\n`);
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
      send('response.completed', { response: { ...base, status: 'completed', output: [item], usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
      res.end();
    }, tickMs);
    res.on('close', () => clearInterval(tick));
  }
}
