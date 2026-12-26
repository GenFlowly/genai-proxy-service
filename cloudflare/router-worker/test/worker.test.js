import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";

const ENV = {
  API_HOST: "api.example.test",
  STATIC_HOST: "pages.example.test",
  CONVERSATION_PREVIEWS: "true",
};
const CHAT_ID = "3f0c9a52-8d1e-4b7a-9c6f-2e5d7a1b4c90";
const PAGE = '<html><head><title>App</title><meta property="og:title" content="App" /></head><body></body></html>';

// The Workers runtime's HTMLRewriter, as far as the worker uses it: set a title, set an attribute, append to <head>.
class FakeHTMLRewriter {
  constructor() {
    this.handlers = [];
  }
  on(selector, handler) {
    this.handlers.push([selector, handler]);
    return this;
  }
  transform(response) {
    const rewrite = async () => {
      let html = await response.text();
      for (const [selector, { element }] of this.handlers) {
        element({
          setInnerContent: (text) => (html = html.replace(/<title>.*?<\/title>/, `<title>${text}</title>`)),
          setAttribute: (_name, value) => (html = html.replace(/(<meta property="og:title" content=")[^"]*/, `$1${value}`)),
          append: (markup) => (html = html.replace("</head>", `${markup}</head>`)),
          selector,
        });
      }
      return html;
    };
    const body = new ReadableStream({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode(await rewrite()));
        controller.close();
      },
    });
    return new Response(body, response);
  }
}

let calls;
let sentHeaders;
let logs;
let upstream;

beforeEach(() => {
  calls = [];
  sentHeaders = [];
  logs = [];
  upstream = () => new Response("ok", { status: 200, headers: { "content-type": "text/plain" } });
  globalThis.HTMLRewriter = FakeHTMLRewriter;
  globalThis.fetch = async (input) => {
    const request = input instanceof Request ? input : new Request(input);
    calls.push({ url: request.url, method: request.method });
    sentHeaders.push(Object.fromEntries(request.headers));
    return upstream(request);
  };
  console.log = (entry) => logs.push(entry);
});

const originalLog = console.log;
afterEach(() => {
  console.log = originalLog;
});

const run = (url, init) => worker.fetch(new Request(url, init), ENV, {});

describe("the router worker", () => {
  test("logs the path only, never the query string", async () => {
    await run("https://genflowly.test/api/v1/search?q=hepatitis%20C%20for%20J.%20Doe");
    const logged = JSON.stringify(logs);
    assert.ok(!logged.includes("hepatitis"), logged);
    assert.ok(!logged.includes("?"), logged);
    assert.deepEqual(logs, [{ path: "/api/v1/search", upstream: "api.example.test" }]);
  });

  test("forwards a CORS preflight to the API and returns its answer as is", async () => {
    upstream = () =>
      new Response(null, {
        status: 204,
        headers: { "Access-Control-Allow-Origin": "https://genflowly.test", Vary: "Origin" },
      });
    const response = await run("https://genflowly.test/api/v1/chat", {
      method: "OPTIONS",
      headers: { Origin: "https://evil.test", "Access-Control-Request-Method": "POST" },
    });
    assert.deepEqual(calls, [{ url: "https://api.example.test/api/v1/chat", method: "OPTIONS" }]);
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("access-control-allow-origin"), "https://genflowly.test");
  });

  test("an API request reaches the API without the client's own address headers", async () => {
    await run("https://genflowly.test/api/v1/models", {
      headers: {
        authorization: "Bearer t",
        "fly-client-ip": "203.0.113.9",
        "Fly-Forwarded-Port": "443",
        "x-forwarded-for": "198.51.100.1",
        "X-Forwarded-Proto": "http",
        "x-real-ip": "192.0.2.4",
        forwarded: "for=192.0.2.5",
        "x-request-id": "rid-1",
      },
    });
    assert.equal(calls.length, 1);
    const sent = sentHeaders[0];
    for (const name of ["fly-client-ip", "fly-forwarded-port", "x-forwarded-for", "x-forwarded-proto", "x-real-ip", "forwarded"]) {
      assert.ok(!(name in sent), `${name} was forwarded: ${JSON.stringify(sent)}`);
    }
    assert.equal(sent.authorization, "Bearer t");
    assert.equal(sent["x-request-id"], "rid-1");
  });

  test("adds no CORS header of its own to an API response", async () => {
    const response = await run("https://genflowly.test/api/v1/chat?conversationId=x");
    assert.equal(response.headers.get("access-control-allow-origin"), null);
    assert.equal(await response.text(), "ok");
  });

  test("a conversation page is never indexed, and keeps its preview title", async () => {
    upstream = (request) =>
      request.url.includes("/api/v1/chat/meta")
        ? Response.json({ title: "Shared title" })
        : new Response(PAGE, { status: 200, headers: { "content-type": "text/html" } });
    const response = await run(`https://genflowly.test/chat/${CHAT_ID}`);
    assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
    const html = await response.text();
    assert.ok(html.includes("<title>Shared title</title>"), html);
    assert.ok(html.includes(`<meta property="og:url" content="https://genflowly.test/chat/${CHAT_ID}" />`), html);
  });

  test("without CONVERSATION_PREVIEWS no title is looked up, and the page is still not indexed", async () => {
    upstream = () => new Response(PAGE, { status: 200, headers: { "content-type": "text/html" } });
    const response = await worker.fetch(new Request(`https://genflowly.test/chat/${CHAT_ID}`), { ...ENV, CONVERSATION_PREVIEWS: "false" }, {});
    assert.deepEqual(calls.map((c) => c.url), [`https://pages.example.test/chat/${CHAT_ID}`]);
    assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
    assert.ok((await response.text()).includes("<title>App</title>"));
  });

  test("a share page spelled another way is still never indexed", async () => {
    upstream = (request) =>
      request.url.includes("/api/v1/chat/meta")
        ? Response.json({ title: "Shared title" })
        : new Response(PAGE, { status: 200, headers: { "content-type": "text/html" } });
    const spellings = [
      `/CHAT/${CHAT_ID.toUpperCase()}`,
      `/Chat/${CHAT_ID}`,
      `/%63hat/${CHAT_ID}`,
      `/%43HAT/${CHAT_ID}`,
      `//chat/${CHAT_ID}`,
      `/chat/${CHAT_ID}/`,
      "/BUILD/b-1",
      "/chat/%E0%A4%A",
    ];
    for (const path of spellings) {
      const response = await run(`https://genflowly.test${path}`);
      assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow", path);
    }
  });

  test("the preview title looks up the conversation however its path is spelled", async () => {
    upstream = (request) =>
      request.url.includes("/api/v1/chat/meta")
        ? Response.json({ title: "Shared title" })
        : new Response(PAGE, { status: 200, headers: { "content-type": "text/html" } });
    const response = await run(`https://genflowly.test/%43HAT/${CHAT_ID.toUpperCase()}`);
    assert.ok(calls.some((c) => c.url === `https://api.example.test/api/v1/chat/meta?conversationId=${CHAT_ID}`), JSON.stringify(calls));
    assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
  });

  test("a path that only starts like a share page is indexed as usual", async () => {
    upstream = () => new Response(PAGE, { status: 200, headers: { "content-type": "text/html" } });
    for (const path of ["/chatroom", "/builder", "/privacy-policy"]) {
      const response = await run(`https://genflowly.test${path}`);
      assert.equal(response.headers.get("x-robots-tag"), null, path);
    }
  });

  test("other pages pass through unchanged", async () => {
    upstream = () => new Response(PAGE, { status: 200, headers: { "content-type": "text/html" } });
    const response = await run("https://genflowly.test/privacy-policy");
    assert.equal(response.headers.get("x-robots-tag"), null);
    assert.equal(await response.text(), PAGE);
  });

  test("plain HTTP is sent to HTTPS on the same host", async () => {
    const response = await run("http://genflowly.test/chat?x=1");
    assert.equal(response.status, 301);
    assert.equal(response.headers.get("location"), "https://genflowly.test/chat?x=1");
    assert.deepEqual(calls, []);
  });
});
