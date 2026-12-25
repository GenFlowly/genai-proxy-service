import httpx
from xhtml2pdf import pisa

_TAVILY_URL = "https://api.tavily.com/search"


async def post_webhook(control, payload, headers):
    async with httpx.AsyncClient(timeout=15) as client:
        # ruleid: httpx-outside-safe-client
        response = await client.post(control.webhook_url, json=payload, headers=headers)
        return response.json()


async def validate(base, api_key):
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
