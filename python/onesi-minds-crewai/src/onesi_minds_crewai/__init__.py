"""Minds memory for CrewAI.

    from crewai import Agent, Crew
    from crewai.memory.external.external_memory import ExternalMemory
    from onesi_minds_crewai import minds_tools, MindsStorage

    agent = Agent(role="Analyst", goal="...", backstory="...", tools=minds_tools())
    crew = Crew(agents=[agent], tasks=[...], external_memory=ExternalMemory(storage=MindsStorage()))
"""
from __future__ import annotations

import logging
from typing import Any, Dict, List, Optional, Sequence, Type

from crewai.tools import BaseTool
from pydantic import BaseModel, ConfigDict, Field, PrivateAttr

from onesi_minds import Minds, format_context

try:  # CrewAI's Storage interface (ExternalMemory)
    from crewai.memory.storage.interface import Storage as _Storage
except Exception:  # pragma: no cover - older/newer layouts
    _Storage = object  # type: ignore[misc,assignment]

__all__ = ["MindsRememberTool", "MindsRecallTool", "MindsStorage", "minds_tools"]
__version__ = "0.1.0"


class _RememberArgs(BaseModel):
    content: str = Field(..., description="One self-contained fact, decision or event to remember, with names and dates.")
    tags: Optional[List[str]] = Field(None, description="Optional labels such as project or person names.")


class _RecallArgs(BaseModel):
    query: str = Field(..., description="What you need to know, in plain words.")
    limit: int = Field(8, ge=1, le=50)


class MindsRememberTool(BaseTool):
    name: str = "minds_remember"
    description: str = "Save a durable memory to Minds so this crew (and later runs) can recall it."
    args_schema: Type[BaseModel] = _RememberArgs
    model_config = ConfigDict(arbitrary_types_allowed=True)
    _client: Any = PrivateAttr()
    _tags: Sequence[str] = PrivateAttr(default=())

    def __init__(self, client: Any = None, tags: Sequence[str] = (), **kw: Any):
        super().__init__(**kw)
        self._client = client or Minds()
        self._tags = tuple(tags)

    def _run(self, content: str, tags: Optional[List[str]] = None) -> str:
        r = self._client.remember(content[:16000], tags=[*self._tags, *(tags or [])][:16] or None)
        return f"Saved memory {r['id']}."


class MindsRecallTool(BaseTool):
    name: str = "minds_recall"
    description: str = "Search Minds memory for anything relevant before you answer or decide."
    args_schema: Type[BaseModel] = _RecallArgs
    model_config = ConfigDict(arbitrary_types_allowed=True)
    _client: Any = PrivateAttr()
    _tags: Sequence[str] = PrivateAttr(default=())

    def __init__(self, client: Any = None, tags: Sequence[str] = (), **kw: Any):
        super().__init__(**kw)
        self._client = client or Minds()
        self._tags = tuple(tags)

    def _run(self, query: str, limit: int = 8) -> str:
        rows = self._client.recall(query, limit=limit, tags=list(self._tags) or None)
        return format_context(rows) or "No matching memories."


def minds_tools(client: Any = None, tags: Sequence[str] = ()) -> List[BaseTool]:
    """remember + recall tools sharing one client (hosted Minds or LocalMind)."""
    c = client or Minds()
    return [MindsRememberTool(client=c, tags=tags), MindsRecallTool(client=c, tags=tags)]


class MindsStorage(_Storage):  # type: ignore[misc,valid-type]
    """Storage for ``crewai.memory.external.external_memory.ExternalMemory``."""

    def __init__(self, client: Any = None, tags: Sequence[str] = ("crewai",)):
        self.client = client or Minds()
        self.tags = list(tags)

    def save(self, value: Any, metadata: Optional[Dict[str, Any]] = None, *args: Any, **kwargs: Any) -> None:
        text = str(value or "").strip()
        if not text:
            return None
        meta = metadata or {}
        agent = meta.get("agent")
        tags = [*self.tags, *([f"agent:{agent}"[:80]] if agent else [])][:16]
        try:  # ExternalMemory saves in the background of a run; a failed save is logged, never fatal.
            for i in range(0, len(text), 16000):
                self.client.remember(text[i:i + 16000], tags=tags, type="Context")
        except Exception as e:  # noqa: BLE001
            logging.getLogger("onesi_minds_crewai").warning("Minds save failed: %s", e)

    def search(self, query: str, limit: int = 5, score_threshold: float = 0.0, *args: Any, **kwargs: Any) -> List[Dict[str, Any]]:
        rows = self.client.recall(query, limit=limit, tags=self.tags or None)
        return [{"id": r.get("id"), "memory": r.get("content"), "context": r.get("content"), "metadata": {"timestamp": r.get("timestamp"), "tags": r.get("tags")}, "score": 1.0} for r in rows]

    def reset(self) -> None:
        # Hosted memories are removed through Minds forgetting requests, never silently here.
        return None
