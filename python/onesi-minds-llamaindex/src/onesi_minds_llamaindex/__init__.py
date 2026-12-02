"""Minds memory for LlamaIndex.

    from llama_index.core.memory import Memory
    from onesi_minds_llamaindex import MindsMemoryBlock, MindsRetriever, minds_tools

    memory = Memory.from_defaults(session_id="riley", memory_blocks=[MindsMemoryBlock()])
    agent = FunctionAgent(llm=llm, tools=minds_tools())
"""
from __future__ import annotations

import asyncio
import logging
from typing import Any, List, Optional, Sequence

from llama_index.core.base.base_retriever import BaseRetriever
from llama_index.core.llms import ChatMessage
from llama_index.core.memory.memory import BaseMemoryBlock
from llama_index.core.schema import NodeWithScore, QueryBundle, TextNode
from llama_index.core.tools import FunctionTool
from pydantic import Field, PrivateAttr

from onesi_minds import Minds, format_context

__all__ = ["MindsMemoryBlock", "MindsRetriever", "minds_tools"]
__version__ = "0.1.0"


def _text(messages: Optional[List[ChatMessage]], role: Optional[str] = None) -> str:
    for m in reversed(messages or []):
        if role is None or str(getattr(m.role, "value", m.role)) == role:
            return (m.content or "").strip()
    return ""


class MindsMemoryBlock(BaseMemoryBlock[str]):
    """Long-term memory block: recalls for the latest user message; stores user messages that leave short-term memory."""

    name: str = Field(default="minds", description="Block name.")
    limit: int = Field(default=6)
    tags: List[str] = Field(default_factory=list)
    _client: Any = PrivateAttr()

    def __init__(self, client: Any = None, **kw: Any):
        super().__init__(**kw)
        self._client = client or Minds()

    async def _aget(self, messages: Optional[List[ChatMessage]] = None, **block_kwargs: Any) -> str:
        q = _text(messages, "user") or _text(messages)
        if not q:
            return ""
        rows = await asyncio.to_thread(self._client.recall, q[:1000], limit=self.limit, tags=self.tags or None)
        return format_context(rows)

    async def _aput(self, messages: List[ChatMessage]) -> None:
        for m in messages:
            text = (m.content or "").strip()
            if str(getattr(m.role, "value", m.role)) != "user" or not text:
                continue
            try:  # memory flushes run inside the agent; a failed save is logged, never fatal.
                for i in range(0, len(text), 16000):
                    await asyncio.to_thread(self._client.remember, text[i:i + 16000], type="Conversation", tags=self.tags or None)
            except Exception as e:  # noqa: BLE001
                logging.getLogger("onesi_minds_llamaindex").warning("Minds save failed: %s", e)


class MindsRetriever(BaseRetriever):
    """Retriever over a Mind: each memory becomes a TextNode with its timestamp and tags as metadata."""

    def __init__(self, client: Any = None, limit: int = 8, tags: Sequence[str] = (), **kw: Any):
        super().__init__(**kw)
        self._client = client or Minds()
        self._limit, self._tags = limit, list(tags)

    def _retrieve(self, query_bundle: QueryBundle) -> List[NodeWithScore]:
        rows = self._client.recall(query_bundle.query_str[:1000], limit=self._limit, tags=self._tags or None)
        n = len(rows)
        return [NodeWithScore(node=TextNode(id_=r.get("id"), text=r.get("content", ""), metadata={"timestamp": r.get("timestamp"), "tags": r.get("tags"), "event_type": r.get("event_type")}),
                              score=(n - i) / n) for i, r in enumerate(rows)]


def minds_tools(client: Any = None, tags: Sequence[str] = ()) -> List[FunctionTool]:
    """remember + recall as LlamaIndex FunctionTools."""
    c = client or Minds()

    def remember(content: str) -> str:
        """Save one durable fact, decision or event (self-contained, with names and dates) to long-term memory."""
        return f"Saved memory {c.remember(content[:16000], tags=list(tags) or None)['id']}."

    def recall(query: str, limit: int = 8) -> str:
        """Search long-term memory for anything relevant to the question."""
        return format_context(c.recall(query, limit=limit, tags=list(tags) or None)) or "No matching memories."

    return [FunctionTool.from_defaults(fn=remember), FunctionTool.from_defaults(fn=recall)]
