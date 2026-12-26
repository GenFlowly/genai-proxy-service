/**
 * Shared router worker for the genflowly domains.
 *
 * Routes requests by URL path: /api goes to the backend API, everything
 * else to the static site on Cloudflare Pages. This one source serves all
 * four routers (react app + admin panel, dev + prod); the hostnames come
 * from per-environment vars in react-app.toml and admin-panel.toml.
 *
 * For the react app (CONVERSATION_PREVIEWS="true"), /chat/:id pages get
 * their <title> and og:title rewritten with the real conversation title so
 * link unfurls (iMessage, Slack, ...) show it instead of the hardcoded
 * index.html title. The title comes from the unauthenticated /chat/meta
 * endpoint, which only answers for publicly shared conversations — private
 * ones 403 and keep the generic title.
 *
 * The API answers its own CORS, preflights included: the worker passes /api
 * requests and responses through untouched, but for the client-address headers
 * the API's own edge sets (Fly-*, X-Forwarded-*, X-Real-IP, Forwarded), which a
 * client's request never carries on to it: the API keys its per-client budget by
 * them. A conversation page is never indexed, and the log names the path only (a
 * query string can carry search terms).
 */

const CHAT_PATH_RE =
  /^\/chat\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

const NOT_INDEXED_RE = /^\/(chat|build)(\/|$)/;

/** Request headers that name the client's address; only the API's own edge may set them. */
const CLIENT_ADDRESS_HEADER_RE = /^(fly-|x-forwarded-)|^(x-real-ip|forwarded)$/i;

/** [headers] without any a client sent to name its own address ([CLIENT_ADDRESS_HEADER_RE]). */
function withoutClientAddressHeaders(headers) {
  const out = new Headers(headers);
  for (const name of [...out.keys()]) {
    if (CLIENT_ADDRESS_HEADER_RE.test(name)) out.delete(name);
  }
  return out;
}

/**
 * The path as the app's router reads it: escapes decoded, repeated slashes
 * collapsed, letters lowercased, so /CHAT/<id>, /%63hat/<id> and //chat/<id>
 * are all a share page to every check below.
 */
function routePath(pathname) {
  let path = pathname;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    // A malformed escape: the path as written
  }
  return path.replace(/\/{2,}/g, "/").toLowerCase();
}

/**
 * Title of a publicly shared conversation, or null for anything else
 * (private, unknown, no title yet, API slow/down). Never throws — a
 * failed lookup must degrade to the generic HTML, not break the page.
 */
async function fetchPublicConversationTitle(conversationId, env) {
  try {
    const res = await fetch(
      `https://${env.API_HOST}/api/v1/chat/meta?conversationId=${conversationId}`,
      { signal: AbortSignal.timeout(2000) }
    );
    if (!res.ok) return null;
    const meta = await res.json();
    return typeof meta.title === "string" && meta.title.trim() ? meta.title : null;
  } catch (e) {
    console.log({ conversationMetaLookupFailed: String(e) });
    return null;
  }
}

function withConversationTitle(response, title, pageUrl) {
  return new HTMLRewriter()
    .on("title", {
      element(el) {
        el.setInnerContent(title);
      },
    })
    .on('meta[property="og:title"]', {
      element(el) {
        el.setAttribute("content", title);
      },
    })
    .on("head", {
      element(el) {
        el.append(
          `<meta property="og:url" content="${pageUrl.origin}${pageUrl.pathname}" />`,
          { html: true }
        );
      },
    })
    .transform(response);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Plain-HTTP requests must stay on our domain; without this, the Pages
    // origin answers http with a 301 to its own pages.dev hostname.
    if (url.protocol === "http:") {
      url.protocol = "https:";
      return Response.redirect(url.toString(), 301);
    }

    const isApi = url.pathname.startsWith("/api");
    const route = routePath(url.pathname);
    const targetUrl = new URL(request.url);
    targetUrl.hostname = isApi ? env.API_HOST : env.STATIC_HOST;
    targetUrl.protocol = "https:";

    console.log({ path: url.pathname, upstream: targetUrl.hostname });

    // Kick off the title lookup before fetching the page so the two run in
    // parallel and the rewrite adds no extra latency.
    const chatMatch =
      !isApi && env.CONVERSATION_PREVIEWS === "true" && request.method === "GET"
        ? route.match(CHAT_PATH_RE)
        : null;
    const titlePromise = chatMatch
      ? fetchPublicConversationTitle(chatMatch[1], env)
      : null;

    const response = await fetch(
      new Request(targetUrl.toString(), {
        method: request.method,
        headers: isApi ? withoutClientAddressHeaders(request.headers) : request.headers,
        body: request.body,
        redirect: "manual",
      })
    );

    if (isApi) return response;

    let page = response;
    if (titlePromise) {
      const title = await titlePromise;
      const contentType = response.headers.get("content-type") || "";
      if (title && contentType.includes("text/html")) {
        page = withConversationTitle(response, title, url);
      }
    }

    if (!NOT_INDEXED_RE.test(route)) return page;
    const notIndexed = new Response(page.body, page);
    notIndexed.headers.set("X-Robots-Tag", "noindex, nofollow");
    return notIndexed;
  },
};
