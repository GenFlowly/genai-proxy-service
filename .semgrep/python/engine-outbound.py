import httpx
from xhtml2pdf import pisa

_TAVILY_URL = "https://api.tavily.com/search"


async def post_webhook(control, payload, headers):
    async with httpx.AsyncClient(timeout=15) as client:
        # ruleid: httpx-outside-safe-client
        response = await client.post(control.webhook_url, json=payload, headers=headers)
        return response.json()


async def validate(base, api_key):
    # ruleid: httpx-follow-redirects
    async with httpx.AsyncClient(timeout=15, follow_redirects=True) as client:
        url = f"{base.rstrip('/')}/models"
        # ruleid: httpx-outside-safe-client
        return await client.get(url, headers={"Authorization": f"Bearer {api_key}"})


async def search(query):
    async with httpx.AsyncClient(timeout=30) as client:
        # ok: httpx-outside-safe-client
        literal = await client.post("https://api.openai.com/v1/realtime/client_secrets", json={})
        # ok: httpx-outside-safe-client
        constant = await client.post(_TAVILY_URL, json={"query": query})
        return literal, constant


async def call_cluster(client: httpx.AsyncClient, base, path, body):
    # ruleid: httpx-outside-safe-client
    return await client.request("POST", f"{base}{path}", json=body)


def fetch(url):
    # ruleid: httpx-outside-safe-client
    return httpx.get(url)


async def fetch_by_keyword(url):
    async with httpx.AsyncClient(timeout=10) as client:
        # ruleid: httpx-outside-safe-client
        return await client.get(url=url)


def fetch_module_keyword(url):
    # ruleid: httpx-outside-safe-client
    return httpx.post(url=url, json={})


class Fetcher:
    def __init__(self, timeout):
        # ruleid: httpx-follow-redirects
        self._client = httpx.AsyncClient(timeout=timeout, follow_redirects=True)
        self._fixed = "https://api.tavily.com/search"

    async def fetch(self, url):
        # ruleid: httpx-outside-safe-client
        response = await self._client.get(url)
        return response.text

    async def fetch_fixed(self):
        # ok: httpx-outside-safe-client
        return await self._client.get("https://api.tavily.com/search")


async def fetch_no_redirects(url):
    # ok: httpx-follow-redirects
    async with httpx.AsyncClient(timeout=10, follow_redirects=False) as client:
        # ruleid: httpx-follow-redirects
        return await client.get("https://api.openai.com/v1/models", follow_redirects=True)


def fetch_fixed():
    # ok: httpx-outside-safe-client
    return httpx.get("https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices.json")


async def tool_fetch(url, headers):
    # ok: httpx-outside-safe-client
    return await safe_client.request("GET", url, headers=headers)


def render(document):
    buffer = io.BytesIO()
    # ruleid: pisa-without-link-callback
    result = pisa.CreatePDF(document, dest=buffer, encoding="utf-8")
    return result


def render_safely(document):
    buffer = io.BytesIO()
    # ok: pisa-without-link-callback
    result = pisa.CreatePDF(document, dest=buffer, encoding="utf-8", link_callback=data_uri_only)
    return result
