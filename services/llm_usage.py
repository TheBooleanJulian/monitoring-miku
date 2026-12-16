"""
Client for the tbj-llm usage summary API (GET /v1/usage/summary).

Needs LLM_GATEWAY_URL and LLM_GATEWAY_KEY. The key is a tbj-llm service key
(mint with tbj-llm's scripts/new-service-key.mjs); the service name encoded in
it must be listed in the gateway's USAGE_READERS variable.
"""

import httpx

import config


class UsageError(RuntimeError):
    """A failure with a message that is safe and useful to show in chat."""


async def fetch_summary(days: int = 30) -> dict:
    """Fetch the usage summary for the last `days` UTC days (gateway clamps to 1-90)."""
    if not config.LLM_GATEWAY_KEY:
        raise UsageError(
            "LLM_GATEWAY_KEY is not set — add a tbj-llm service key to the bot's env "
            "and list that service in the gateway's USAGE_READERS variable."
        )
    url = f"{config.LLM_GATEWAY_URL.rstrip('/')}/v1/usage/summary"
    headers = {
        "Authorization": f"Bearer {config.LLM_GATEWAY_KEY}",
        "Accept": "application/json",
    }
    try:
        async with httpx.AsyncClient(timeout=15) as client:
            res = await client.get(url, params={"days": days}, headers=headers)
    except httpx.HTTPError as e:
        raise UsageError(f"could not reach tbj-llm ({type(e).__name__})") from e

    if res.status_code == 401:
        raise UsageError("tbj-llm rejected the service key (401) — check LLM_GATEWAY_KEY.")
    if res.status_code == 403:
        raise UsageError(
            "this service may not read usage (403) — add its name to USAGE_READERS on the gateway."
        )
    if res.status_code != 200:
        raise UsageError(f"tbj-llm returned HTTP {res.status_code}.")
    try:
        return res.json()
    except ValueError as e:
        raise UsageError("tbj-llm returned a non-JSON response.") from e
