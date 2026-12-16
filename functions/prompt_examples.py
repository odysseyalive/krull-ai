"""
Open WebUI Inlet Filter: Examples in the Prompt
Shows the approved training examples from the Autopoiesis page to the
model as worked examples before it answers, the same way Krull Home's
research chat, Claude Code and OpenCode get them.

Open WebUI talks to the engine directly and cannot read data/grow, so the
selection is not done here: this filter asks the sse-proxy's /examples
endpoint, which reads data/grow read-only (grow.json's
settings.promptExamples is the switch, training/approved.jsonl the pool)
and returns the ready system message, or nothing. One copy of the
selection (proxy/sse_patch.py, itself copied from
krull-home/server/lib/growExamples.ts) serves every path.

The block goes in as one system message right before the user's
question. It does not touch the question's text, so the Library, web and
fetch filters that prepend to it are unaffected.
"""

from pydantic import BaseModel, Field
from typing import Optional


def _text(content) -> str:
    """The text of a plain-string or multimodal (list-of-parts) message."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(
            p.get("text", "")
            for p in content
            if isinstance(p, dict) and p.get("type") == "text"
        )
    return ""


class Filter:
    class Valves(BaseModel):
        priority: int = Field(
            default=4,
            description=(
                "Filter priority (lower runs first). Runs after the Library, "
                "web and fetch filters; it reads the user's original question, "
                "not what they prepended."
            ),
        )
        proxy_url: str = Field(
            default="http://krull-sse-proxy:8081",
            description="sse-proxy base URL (the /examples endpoint is appended)",
        )
        timeout_seconds: float = Field(
            default=5.0, description="How long to wait for the proxy"
        )
        enabled: bool = Field(
            default=True,
            description=(
                "Enable/disable. The Autopoiesis page's switch (grow.json "
                "settings.promptExamples) still decides whether any are shown."
            ),
        )

    def __init__(self):
        self.valves = self.Valves()

    async def inlet(self, body: dict, __user__: Optional[dict] = None) -> dict:
        if not self.valves.enabled:
            return body
        messages = body.get("messages", [])
        if not messages or messages[-1].get("role") != "user":
            return body

        # The user's own words, as web_search.py and web_fetch.py read them.
        query = body.get("_krull_original_query")
        if query is None:
            query = _text(messages[-1].get("content", ""))
            body["_krull_original_query"] = query
        if not isinstance(query, str) or not query.strip():
            return body

        try:
            import aiohttp
        except ImportError:
            return body
        block = ""
        try:
            async with aiohttp.ClientSession() as session:
                async with session.post(
                    f"{self.valves.proxy_url.rstrip('/')}/examples",
                    json={"query": query},
                    timeout=aiohttp.ClientTimeout(total=self.valves.timeout_seconds),
                ) as resp:
                    if resp.status == 200:
                        data = await resp.json(content_type=None)
                        if isinstance(data, dict) and isinstance(data.get("block"), str):
                            block = data["block"]
        except Exception:
            # No examples is the old behaviour; never fail the chat over them.
            return body
        if block:
            messages.insert(len(messages) - 1, {"role": "system", "content": block})
            body["messages"] = messages
        return body
