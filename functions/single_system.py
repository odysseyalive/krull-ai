"""
Open WebUI Inlet Filter: Single System Message
Crucible, the engine for Mistral 5 Nano, takes one system message, first, and
refuses a chat with more. Krull's other filters each add their own, so this one
runs last and joins them. It does nothing on the other engines.
"""

import os
from pydantic import BaseModel, Field
from typing import Optional


# _QUESTION_TAGS in proxy/sse_patch.py.
_QUESTION_TAGS = ("[Krull Lookup]", "[Krull Worked Examples]")


def _text(content) -> str:
    """The text of a plain-string or multimodal (list-of-parts) message."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(p.get("text", "") if isinstance(p, dict) else str(p) for p in content)
    return str(content) if content is not None else ""


def one_system_message(messages: list) -> list:
    """As one_system_message in proxy/sse_patch.py, which says why; keep the
    two alike (proxy/test_sse_patch.py compares them)."""
    front, waiting, out = [], [], []
    for m in messages:
        if m.get("role") == "system":
            text = _text(m.get("content"))
            if not text.strip():
                continue
            if not out and not text.startswith(_QUESTION_TAGS):
                front.append(text)
            else:
                waiting.append({"role": "user", "content": f"<system-reminder>\n{text}\n</system-reminder>"})
            continue
        if m.get("role") != "tool":
            out += waiting
            waiting = []
        out.append(m)
    head = [{"role": "system", "content": "\n\n".join(front)}] if front else []
    return head + out + waiting


class Filter:
    class Valves(BaseModel):
        priority: int = Field(
            default=100,
            description="Filter priority (lower runs first). Must run after every filter that adds a system message.",
        )
        enabled: bool = Field(
            default=True, description="Enable/disable. Chat on Crucible fails without it."
        )

    def __init__(self):
        self.valves = self.Valves()

    async def inlet(self, body: dict, __user__: Optional[dict] = None) -> dict:
        # docker-compose.yml gives Open WebUI the engine's address here.
        if self.valves.enabled and "//krull-crucible:" in os.environ.get("OPENAI_API_BASE_URL", ""):
            body["messages"] = one_system_message(body.get("messages", []))
        return body
