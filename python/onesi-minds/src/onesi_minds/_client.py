from __future__ import annotations

import asyncio
import json
import os
import time
import uuid
from datetime import datetime, timezone
from importlib import resources
from typing import Any, Dict, Iterable, List, Optional, Sequence, Union
from urllib.parse import quote, urlparse

import httpx

VERSION = "0.1.0"
DEFAULT_BASE_URL = "https://os.one.ml/api"

#: Every Minds operation in the public API (generated from the Genesis OpenAPI document).
OPERATIONS: List[Dict[str, Any]] = json.loads(resources.files("onesi_minds").joinpath("operations.json").read_text("utf-8"))
_BY_ID = {o["id"]: o for o in OPERATIONS}
_NO_RETRY = {"minds_deleteMind", "minds_resumeMind", "minds_stopMind", "minds_resizeMind", "minds_setScaling"}
_LIFECYCLE = {"minds_createMind", "minds_deleteMind", "minds_resumeMind", "minds_stopMind", "minds_resizeMind", "minds_setScaling"}

Memory = Dict[str, Any]
When = Union[str, datetime, None]


class MindsError(Exception):
    """An error the Minds API answered (``code`` is the API's own code), or a transport failure (status 0)."""

    def __init__(self, message: str, *, status: int = 0, code: str = "ERROR", type: str = "minds_error",
                 request_id: Optional[str] = None, operation_id: Optional[str] = None, outcome: Optional[str] = None, body: Any = None):
        super().__init__(message)
        self.status, self.code, self.type = status, code, type
        self.request_id, self.operation_id, self.outcome, self.body = request_id, operation_id, outcome, body

    def __repr__(self) -> str:
        return f"MindsError(status={self.status}, code={self.code!r}, message={str(self)!r})"


def _iso(v: When) -> Optional[str]:
    if v is None:
        return None
    if isinstance(v, datetime):
        return (v if v.tzinfo else v.replace(tzinfo=timezone.utc)).isoformat()
    return v


def _ts(v: str) -> float:
    return datetime.fromisoformat(v.replace("Z", "+00:00")).timestamp()


def _item(value: Any) -> Any:
    """The API wraps one memory as {"item": {...}} (Minds.ReadMemory); return the memory itself."""
    return value["item"] if isinstance(value, dict) and isinstance(value.get("item"), dict) else value


def format_context(rows: Sequence[Memory], max_chars: int = 6000) -> str:
    """Memories as dated lines a model can cite: ``[1] 2026-12-02 (Decision; tags) content``."""
    out: List[str] = []
    used = 0
    for i, m in enumerate(rows, 1):
        meta = "; ".join([x for x in [m.get("event_type"), *(m.get("tags") or [])] if x])
        line = f"[{i}] {str(m.get('timestamp', ''))[:10]}{f' ({meta})' if meta else ''} {' '.join(str(m.get('content', '')).split())}"
        if used + len(line) > max_chars:
            break
        out.append(line)
        used += len(line) + 1
    return "\n".join(out)


def _filter(rows: List[Memory], tags: Optional[Sequence[str]], since: When, until: When, limit: int) -> List[Memory]:
    s = _ts(_iso(since)) if since else None
    u = _ts(_iso(until)) if until else None
    out = [m for m in rows
           if (not tags or all(t in (m.get("tags") or []) for t in tags))
           and (s is None or _ts(m["timestamp"]) >= s) and (u is None or _ts(m["timestamp"]) <= u)]
    return out[:limit]


class _Base:
    def __init__(self, api_key: Optional[str] = None, *, mind: Optional[str] = None, base_url: Optional[str] = None,
                 timeout: float = 30.0, max_retries: int = 2, headers: Optional[Dict[str, str]] = None):
        self.api_key = api_key or os.environ.get("MINDS_API_KEY") or os.environ.get("GENESIS_API_KEY")
        self.mind = mind or os.environ.get("MINDS_MIND_ID")
        base = (base_url or os.environ.get("MINDS_BASE_URL") or DEFAULT_BASE_URL).rstrip("/")
        u = urlparse(base)
        if u.scheme != "https" and u.hostname not in ("localhost", "127.0.0.1", "::1"):
            raise MindsError("base_url must be https (http only on localhost).", code="INSECURE_BASE_URL")
        self.base_url, self.timeout, self.max_retries = base, timeout, max_retries
        self._headers = {"accept": "application/json", "user-agent": f"onesi-minds-python/{VERSION}", **(headers or {})}

    # -- helpers
    def _mind(self, mind: Optional[str]) -> str:
        m = mind or self.mind
        if not m:
            raise MindsError("No Mind given: pass mind= or set MINDS_MIND_ID (minds.list_minds() shows your Minds).", code="MIND_REQUIRED")
        return m

    @staticmethod
    def operations(search: Optional[str] = None) -> List[Dict[str, Any]]:
        """Minds operations, optionally filtered by words in the id, summary or path."""
        if not search:
            return list(OPERATIONS)
        words = search.lower().split()
        return [o for o in OPERATIONS if all(w in f"{o['id']} {o['summary']} {o['path']}".lower() for w in words)]

    def _prepare(self, operation_id: str, path: Optional[Dict[str, Any]], query: Optional[Dict[str, Any]], body: Any, headers: Optional[Dict[str, str]]):
        op = _BY_ID.get(operation_id)
        if op is None:
            raise MindsError(f'Unknown Minds operation "{operation_id}". Minds.operations("search words") lists them.', code="UNKNOWN_OPERATION", operation_id=operation_id)
        values = dict(path or {})
        url_path = op["path"]
        for p in [p["name"] for p in op["params"] if p["in"] == "path"]:
            default = self.mind if p == "mind_id" and op["method"] != "DELETE" and op["id"] not in _LIFECYCLE else None
            v = values.get(p, default)
            if v is None:
                raise MindsError(f'{operation_id} needs path parameter "{p}".', code="INVALID_REQUEST", operation_id=operation_id)
            url_path = url_path.replace("{" + p + "}", quote(str(v), safe=""))
        if not self.api_key:
            raise MindsError("No API key: pass api_key= or set MINDS_API_KEY (create one at https://os.one.ml under API keys).", status=401, code="API_KEY_REQUIRED", operation_id=operation_id)
        h = {**self._headers, "authorization": f"Bearer {self.api_key}", **(headers or {})}
        params = {k: (str(v).lower() if isinstance(v, bool) else v) for k, v in (query or {}).items() if v is not None}
        kw: Dict[str, Any] = {"params": params, "headers": h}
        if body is not None:
            kw["json"] = body
        return op, self.base_url + url_path, kw

    @staticmethod
    def _error(op_id: str, res: httpx.Response) -> MindsError:
        try:
            value = res.json()
        except ValueError:
            value = res.text
        err = value.get("error") if isinstance(value, dict) and isinstance(value.get("error"), dict) else {}
        code = err.get("code") or f"HTTP_{res.status_code}"
        msg = f"{code}: {err['message']}" if err.get("message") else f"{op_id} answered HTTP {res.status_code}."
        return MindsError(msg, status=res.status_code, code=code, type=err.get("type", "minds_error"),
                          request_id=err.get("request_id") or res.headers.get("x-request-id"), operation_id=op_id, outcome=err.get("outcome"), body=value)

    @staticmethod
    def _retry_after(res: Optional[httpx.Response], attempt: int) -> float:
        if res is not None:
            try:
                return min(float(res.headers.get("retry-after", "")), 10.0)
            except ValueError:
                pass
        return 0.4 * 2 ** attempt

    def _event(self, content: str, id: Optional[str], timestamp: When, type: Optional[str], summary: Optional[str], tags: Optional[Sequence[str]]):
        ev: Dict[str, Any] = {"id": id or str(uuid.uuid4()), "content": content, "timestamp": _iso(timestamp) or datetime.now(timezone.utc).isoformat()}
        if type:
            ev["event_type"] = type
        if summary is not None:
            ev["summary"] = summary
        if tags:
            ev["tags"] = list(tags)
        return ev


class Minds(_Base):
    """Synchronous Minds client. ``Minds(api_key=..., mind=...)``; both default to MINDS_API_KEY / MINDS_MIND_ID."""

    def __init__(self, api_key: Optional[str] = None, *, http_client: Optional[httpx.Client] = None, **kw: Any):
        super().__init__(api_key, **kw)
        self._http = http_client or httpx.Client(timeout=self.timeout, follow_redirects=False)

    def close(self) -> None:
        self._http.close()

    def __enter__(self) -> "Minds":
        return self

    def __exit__(self, *_: Any) -> None:
        self.close()

    def call(self, operation_id: str, *, path: Optional[Dict[str, Any]] = None, query: Optional[Dict[str, Any]] = None,
             body: Any = None, headers: Optional[Dict[str, str]] = None) -> Any:
        """Calls any Minds operation by its operationId. Raises MindsError with the API's own code."""
        op, url, kw = self._prepare(operation_id, path, query, body, headers)
        idempotent = op["method"] == "GET" or ("idempotency-key" in kw["headers"] and op["id"] not in _NO_RETRY)
        for attempt in range(self.max_retries + 1):
            res = None
            try:
                res = self._http.request(op["method"], url, **kw)
            except httpx.TransportError as e:
                if attempt < self.max_retries and (idempotent or isinstance(e, httpx.ConnectError)):
                    time.sleep(self._retry_after(None, attempt))
                    continue
                raise MindsError(f"{operation_id} did not get an answer ({e}).", code="TRANSPORT_ERROR", type="transport_error",
                                 operation_id=operation_id, outcome=None if op["method"] == "GET" else "unknown") from e
            if res.is_success:
                return res.json() if res.content else None
            if res.status_code in (429, 502, 503, 504) and idempotent and attempt < self.max_retries:
                time.sleep(self._retry_after(res, attempt))
                continue
            raise self._error(operation_id, res)

    # -- memory
    def remember(self, content: str, *, mind: Optional[str] = None, id: Optional[str] = None, timestamp: When = None,
                 type: Optional[str] = None, summary: Optional[str] = None, tags: Optional[Sequence[str]] = None) -> Dict[str, str]:
        """Stores one memory. Returns ``{"id": storage id, "event_id": ..., "mind": ...}``."""
        m = self._mind(mind)
        ev = self._event(content, id, timestamp, type, summary, tags)
        out = self.call("minds_insertEpisodicMemory", query={"mind": m}, body={"event": ev})
        return {"id": out["id"], "event_id": ev["id"], "mind": m}

    def remember_many(self, items: Iterable[Union[str, Dict[str, Any]]], *, mind: Optional[str] = None) -> List[Dict[str, str]]:
        return [self.remember(i, mind=mind) if isinstance(i, str) else self.remember(mind=mind, **i) for i in items]

    def recall(self, query: str, *, mind: Optional[str] = None, limit: int = 10, tags: Optional[Sequence[str]] = None,
               since: When = None, until: When = None) -> List[Memory]:
        """Memories that best match ``query``, most relevant first."""
        filtered = bool(tags or since or until)
        limit = max(1, min(100, limit))
        rows = self.call("minds_searchMemory", query={"mind": self._mind(mind)}, body={"text": query[:1000], "limit": 100 if filtered else limit})
        return _filter(rows, tags, since, until, limit)

    def context(self, query: str, *, max_chars: int = 6000, **kw: Any) -> str:
        return format_context(self.recall(query, **kw), max_chars)

    def get_memory(self, storage_id: str, *, mind: Optional[str] = None) -> Memory:
        return _item(self.call("minds_getEpisodicMemory", path={"storage_id": storage_id}, query={"mind": self._mind(mind)}))

    def update_memory(self, storage_id: str, content: str, *, mind: Optional[str] = None) -> Any:
        """Replaces a memory's content in place (same storage id, other metadata kept)."""
        # The API wants event_id equal to the storage id (409 EVENT_ID_MISMATCH otherwise).
        return self.call("minds_updateEpisodicMemory", path={"storage_id": storage_id}, query={"mind": self._mind(mind)}, body={"event_id": storage_id, "content": content})

    # -- Minds (instances)
    def list_minds(self, *, limit: Optional[int] = None, after: Optional[str] = None) -> Dict[str, Any]:
        return self.call("minds_listMinds", query={"limit": limit, "after": after})

    def get_mind(self, mind_id: str) -> Dict[str, Any]:
        return self.call("minds_getMind", path={"mind_id": mind_id})

    def create_mind(self, name: str, *, plan: Optional[str] = None, profile_id: Optional[str] = None, services: Optional[Sequence[str]] = None,
                    idempotency_key: Optional[str] = None, wait: Union[bool, float] = False) -> Dict[str, Any]:
        """Creates a Mind (reads the creation context for you). ``wait=True`` returns once it is ready."""
        ctx = self.list_minds(limit=1).get("context_sha256")
        if not ctx:
            raise MindsError("The Minds list did not return context_sha256; this key cannot create Minds.", code="NO_CREATION_CONTEXT")
        body: Dict[str, Any] = {"name": name}
        if plan:
            body["plan"] = plan
        if profile_id:
            body["profile_id"] = profile_id
        if services:
            body["services"] = list(services)
        out = self.call("minds_createMind", body=body, headers={"idempotency-key": idempotency_key or str(uuid.uuid4()), "x-genesis-minds-creation-context": ctx})
        return self.wait_ready(out["mind_id"], 180 if wait is True else float(wait)) if wait else out

    def wait_ready(self, mind_id: str, timeout: float = 180) -> Dict[str, Any]:
        end, delay = time.monotonic() + timeout, 1.0
        while True:
            m = self.get_mind(mind_id)
            if m.get("status") == "ready" or m.get("observed_state") == "running":
                return m
            if m.get("status") in ("failed", "deleted"):
                raise MindsError(f"Mind {mind_id} is {m.get('status')} ({m.get('error_code')}).", code="MIND_NOT_READY")
            if time.monotonic() > end:
                raise MindsError(f"Mind {mind_id} was not ready after {timeout}s (status {m.get('status')}).", code="TIMEOUT")
            time.sleep(delay)
            delay = min(delay * 1.5, 5)

    def _lifecycle(self, op: str, mind_id: str, expected_generation: Optional[int], idempotency_key: Optional[str], extra: Optional[Dict[str, Any]] = None):
        if not mind_id:
            raise MindsError(f"{op} needs an explicit Mind id.", code="MIND_REQUIRED")
        gen = expected_generation or self.get_mind(mind_id)["desired_generation"]
        h = {"idempotency-key": idempotency_key or str(uuid.uuid4())}
        if op == "minds_deleteMind":
            return self.call(op, path={"mind_id": mind_id}, query={"expected_generation": gen}, headers=h)
        return self.call(op, path={"mind_id": mind_id}, body={"expected_generation": gen, **(extra or {})}, headers=h)

    def resume_mind(self, mind_id: str, *, expected_generation: Optional[int] = None, wake_reason: Optional[str] = None, idempotency_key: Optional[str] = None):
        return self._lifecycle("minds_resumeMind", mind_id, expected_generation, idempotency_key, {"wake_reason": wake_reason} if wake_reason else None)

    def stop_mind(self, mind_id: str, *, expected_generation: Optional[int] = None, idempotency_key: Optional[str] = None):
        return self._lifecycle("minds_stopMind", mind_id, expected_generation, idempotency_key)

    def delete_mind(self, mind_id: str, *, expected_generation: Optional[int] = None, idempotency_key: Optional[str] = None):
        """Deletes a Mind. Only the key that created it or an org owner may (403 MIND_DELETE_NOT_OWNER otherwise)."""
        return self._lifecycle("minds_deleteMind", mind_id, expected_generation, idempotency_key)

    def resize_mind(self, mind_id: str, profile_id: str, *, expected_generation: Optional[int] = None, idempotency_key: Optional[str] = None):
        return self._lifecycle("minds_resizeMind", mind_id, expected_generation, idempotency_key, {"profile_id": profile_id})

    def usage(self, *, from_: When = None, to: When = None) -> Any:
        return self.call("minds_getUsage", query={"from": _iso(from_), "to": _iso(to)})

    def profiles(self) -> Any:
        return self.call("minds_listProfiles")


class AsyncMinds(_Base):
    """Asynchronous Minds client with the same methods as :class:`Minds` (await them)."""

    def __init__(self, api_key: Optional[str] = None, *, http_client: Optional[httpx.AsyncClient] = None, **kw: Any):
        super().__init__(api_key, **kw)
        self._http = http_client or httpx.AsyncClient(timeout=self.timeout, follow_redirects=False)

    async def aclose(self) -> None:
        await self._http.aclose()

    async def __aenter__(self) -> "AsyncMinds":
        return self

    async def __aexit__(self, *_: Any) -> None:
        await self.aclose()

    async def call(self, operation_id: str, *, path: Optional[Dict[str, Any]] = None, query: Optional[Dict[str, Any]] = None,
                   body: Any = None, headers: Optional[Dict[str, str]] = None) -> Any:
        op, url, kw = self._prepare(operation_id, path, query, body, headers)
        idempotent = op["method"] == "GET" or ("idempotency-key" in kw["headers"] and op["id"] not in _NO_RETRY)
        for attempt in range(self.max_retries + 1):
            try:
                res = await self._http.request(op["method"], url, **kw)
            except httpx.TransportError as e:
                if attempt < self.max_retries and (idempotent or isinstance(e, httpx.ConnectError)):
                    await asyncio.sleep(self._retry_after(None, attempt))
                    continue
                raise MindsError(f"{operation_id} did not get an answer ({e}).", code="TRANSPORT_ERROR", type="transport_error",
                                 operation_id=operation_id, outcome=None if op["method"] == "GET" else "unknown") from e
            if res.is_success:
                return res.json() if res.content else None
            if res.status_code in (429, 502, 503, 504) and idempotent and attempt < self.max_retries:
                await asyncio.sleep(self._retry_after(res, attempt))
                continue
            raise self._error(operation_id, res)

    async def remember(self, content: str, *, mind: Optional[str] = None, id: Optional[str] = None, timestamp: When = None,
                       type: Optional[str] = None, summary: Optional[str] = None, tags: Optional[Sequence[str]] = None) -> Dict[str, str]:
        m = self._mind(mind)
        ev = self._event(content, id, timestamp, type, summary, tags)
        out = await self.call("minds_insertEpisodicMemory", query={"mind": m}, body={"event": ev})
        return {"id": out["id"], "event_id": ev["id"], "mind": m}

    async def recall(self, query: str, *, mind: Optional[str] = None, limit: int = 10, tags: Optional[Sequence[str]] = None,
                     since: When = None, until: When = None) -> List[Memory]:
        filtered = bool(tags or since or until)
        limit = max(1, min(100, limit))
        rows = await self.call("minds_searchMemory", query={"mind": self._mind(mind)}, body={"text": query[:1000], "limit": 100 if filtered else limit})
        return _filter(rows, tags, since, until, limit)

    async def context(self, query: str, *, max_chars: int = 6000, **kw: Any) -> str:
        return format_context(await self.recall(query, **kw), max_chars)

    async def get_memory(self, storage_id: str, *, mind: Optional[str] = None) -> Memory:
        return _item(await self.call("minds_getEpisodicMemory", path={"storage_id": storage_id}, query={"mind": self._mind(mind)}))

    async def update_memory(self, storage_id: str, content: str, *, mind: Optional[str] = None) -> Any:
        return await self.call("minds_updateEpisodicMemory", path={"storage_id": storage_id}, query={"mind": self._mind(mind)}, body={"event_id": storage_id, "content": content})

    async def remember_many(self, items: Iterable[Union[str, Dict[str, Any]]], *, mind: Optional[str] = None) -> List[Dict[str, str]]:
        return [await (self.remember(i, mind=mind) if isinstance(i, str) else self.remember(mind=mind, **i)) for i in items]

    async def list_minds(self, *, limit: Optional[int] = None, after: Optional[str] = None) -> Dict[str, Any]:
        return await self.call("minds_listMinds", query={"limit": limit, "after": after})

    async def get_mind(self, mind_id: str) -> Dict[str, Any]:
        return await self.call("minds_getMind", path={"mind_id": mind_id})

    async def create_mind(self, name: str, *, plan: Optional[str] = None, profile_id: Optional[str] = None, services: Optional[Sequence[str]] = None,
                          idempotency_key: Optional[str] = None, wait: Union[bool, float] = False) -> Dict[str, Any]:
        ctx = (await self.list_minds(limit=1)).get("context_sha256")
        if not ctx:
            raise MindsError("The Minds list did not return context_sha256; this key cannot create Minds.", code="NO_CREATION_CONTEXT")
        body: Dict[str, Any] = {"name": name}
        if plan:
            body["plan"] = plan
        if profile_id:
            body["profile_id"] = profile_id
        if services:
            body["services"] = list(services)
        out = await self.call("minds_createMind", body=body, headers={"idempotency-key": idempotency_key or str(uuid.uuid4()), "x-genesis-minds-creation-context": ctx})
        return await self.wait_ready(out["mind_id"], 180 if wait is True else float(wait)) if wait else out

    async def wait_ready(self, mind_id: str, timeout: float = 180) -> Dict[str, Any]:
        end, delay = time.monotonic() + timeout, 1.0
        while True:
            m = await self.get_mind(mind_id)
            if m.get("status") == "ready" or m.get("observed_state") == "running":
                return m
            if m.get("status") in ("failed", "deleted"):
                raise MindsError(f"Mind {mind_id} is {m.get('status')} ({m.get('error_code')}).", code="MIND_NOT_READY")
            if time.monotonic() > end:
                raise MindsError(f"Mind {mind_id} was not ready after {timeout}s (status {m.get('status')}).", code="TIMEOUT")
            await asyncio.sleep(delay)
            delay = min(delay * 1.5, 5)

    async def _lifecycle(self, op: str, mind_id: str, expected_generation: Optional[int], idempotency_key: Optional[str], extra: Optional[Dict[str, Any]] = None):
        if not mind_id:
            raise MindsError(f"{op} needs an explicit Mind id.", code="MIND_REQUIRED")
        gen = expected_generation or (await self.get_mind(mind_id))["desired_generation"]
        h = {"idempotency-key": idempotency_key or str(uuid.uuid4())}
        if op == "minds_deleteMind":
            return await self.call(op, path={"mind_id": mind_id}, query={"expected_generation": gen}, headers=h)
        return await self.call(op, path={"mind_id": mind_id}, body={"expected_generation": gen, **(extra or {})}, headers=h)

    async def resume_mind(self, mind_id: str, *, expected_generation: Optional[int] = None, wake_reason: Optional[str] = None, idempotency_key: Optional[str] = None):
        return await self._lifecycle("minds_resumeMind", mind_id, expected_generation, idempotency_key, {"wake_reason": wake_reason} if wake_reason else None)

    async def stop_mind(self, mind_id: str, *, expected_generation: Optional[int] = None, idempotency_key: Optional[str] = None):
        return await self._lifecycle("minds_stopMind", mind_id, expected_generation, idempotency_key)

    async def delete_mind(self, mind_id: str, *, expected_generation: Optional[int] = None, idempotency_key: Optional[str] = None):
        """Deletes a Mind. Only the key that created it or an org owner may (403 MIND_DELETE_NOT_OWNER otherwise)."""
        return await self._lifecycle("minds_deleteMind", mind_id, expected_generation, idempotency_key)

    async def resize_mind(self, mind_id: str, profile_id: str, *, expected_generation: Optional[int] = None, idempotency_key: Optional[str] = None):
        return await self._lifecycle("minds_resizeMind", mind_id, expected_generation, idempotency_key, {"profile_id": profile_id})

    async def usage(self, *, from_: When = None, to: When = None) -> Any:
        return await self.call("minds_getUsage", query={"from": _iso(from_), "to": _iso(to)})

    async def profiles(self) -> Any:
        return await self.call("minds_listProfiles")
