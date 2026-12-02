"""A Mind on your own disk: no account, no network. Same remember / recall surface as :class:`Minds`."""
from __future__ import annotations

import json
import math
import os
import re
import unicodedata
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Sequence

from ._client import Memory, When, _filter, _iso, format_context

_STOP = set("a an and are as at be but by for from has have i in is it its of on or that the this to was were will with you your we our".split())


def _tokens(s: str) -> List[str]:
    s = unicodedata.normalize("NFKD", s.lower())
    return [t for t in re.split(r"[^\w]+", s) if len(t) > 1 and t not in _STOP]


class LocalMind:
    """Memories stored as JSON lines in ``<dir>/memories.jsonl`` (shared format with the ``minds`` CLI)."""

    mind = "local"

    def __init__(self, dir: str = ".minds"):
        self.dir = dir
        self.file = os.path.join(dir, "memories.jsonl")
        os.makedirs(dir, exist_ok=True)
        if not os.path.exists(self.file):
            open(self.file, "w").close()

    def _rows(self) -> List[Dict[str, Any]]:
        by_id: Dict[str, Dict[str, Any]] = {}
        with open(self.file, encoding="utf-8") as f:
            for line in f:
                if line.strip():
                    try:
                        r = json.loads(line)
                        by_id[r["storage_id"]] = r
                    except (ValueError, KeyError):
                        continue
        return [r for r in by_id.values() if not r.get("deleted")]

    def remember(self, content: str, *, mind: Optional[str] = None, id: Optional[str] = None, timestamp: When = None,
                 type: Optional[str] = None, summary: Optional[str] = None, tags: Optional[Sequence[str]] = None) -> Dict[str, str]:
        if not content.strip():
            raise ValueError("content is empty")
        row = {"storage_id": str(uuid.uuid4()), "id": id or str(uuid.uuid4()), "content": content[:16000],
               "timestamp": _iso(timestamp) or datetime.now(timezone.utc).isoformat(), "event_type": type or "Context",
               "summary": summary, "tags": list(tags or [])}
        with open(self.file, "a", encoding="utf-8") as f:
            f.write(json.dumps(row) + "\n")
        return {"id": row["storage_id"], "event_id": row["id"], "mind": self.mind}

    def recall(self, query: str, *, mind: Optional[str] = None, limit: int = 10, tags: Optional[Sequence[str]] = None,
               since: When = None, until: When = None) -> List[Memory]:
        docs = _filter(self._rows(), tags, since, until, 10**9)
        q = list(dict.fromkeys(_tokens(query)))
        toks = [_tokens(f"{d['content']} {d.get('summary') or ''} {' '.join(d.get('tags') or [])}") for d in docs]
        avg = sum(map(len, toks)) / max(1, len(toks))
        n = len(docs)
        df = {t: sum(1 for d in toks if t in d) for t in q}
        scored = []
        for d, tk in zip(docs, toks):
            s = 0.0
            for t in q:
                f = tk.count(t)
                if f:
                    idf = math.log(1 + (n - df[t] + 0.5) / (df[t] + 0.5))
                    s += idf * (f * 2.2) / (f + 1.2 * (0.25 + 0.75 * len(tk) / (avg or 1)))
            if s > 0 or not q:
                scored.append((s, d["timestamp"], d))
        scored.sort(key=lambda x: (x[0], x[1]), reverse=True)
        return [{k: v for k, v in d.items() if k not in ("deleted", "pushed")} for _, _, d in scored[: max(1, min(100, limit))]]

    def context(self, query: str, *, max_chars: int = 6000, **kw: Any) -> str:
        return format_context(self.recall(query, **kw), max_chars)

    def get_memory(self, storage_id: str, *, mind: Optional[str] = None) -> Memory:
        for r in self._rows():
            if r["storage_id"] == storage_id:
                return r
        raise KeyError(storage_id)

    def update_memory(self, storage_id: str, content: str, *, mind: Optional[str] = None) -> Dict[str, str]:
        r = self.get_memory(storage_id)
        with open(self.file, "a", encoding="utf-8") as f:
            f.write(json.dumps({**r, "content": content, "updated_at": datetime.now(timezone.utc).isoformat()}) + "\n")
        return {"id": storage_id}

    def forget(self, storage_id: str) -> Dict[str, Any]:
        kept = [r for r in self._rows() if r["storage_id"] != storage_id]
        tmp = self.file + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            f.writelines(json.dumps(r) + "\n" for r in kept)
        os.replace(tmp, self.file)
        return {"id": storage_id, "deleted": True}

    def push_to(self, client: Any, *, mind: Optional[str] = None) -> List[Dict[str, str]]:
        """Copies every local memory into a hosted Mind (oldest first), keeping event ids and timestamps."""
        target = mind or getattr(client, "mind", None)
        if not target:
            raise ValueError("push_to needs a target Mind (mind= or the client's mind).")
        # Each pushed row records the hosted storage id, so a second run (or a rerun after a failure) skips it.
        rows = sorted([r for r in self._rows() if target not in (r.get("pushed") or {})], key=lambda r: r["timestamp"])
        out = []
        for r in rows:
            done = client.remember(r["content"], mind=target, id=r["id"], timestamp=r["timestamp"], type=r.get("event_type"),
                                   summary=r.get("summary"), tags=r.get("tags") or None)
            with open(self.file, "a", encoding="utf-8") as f:
                f.write(json.dumps({**r, "pushed": {**(r.get("pushed") or {}), target: done["id"]}}) + "\n")
            out.append(done)
        return out
