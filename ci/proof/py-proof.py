"""Live proof for the PyPI packages, run in a clean venv after installing them. Env: MINDS_API_KEY, MINDS_MIND_ID, PROOF_TAG."""
import asyncio, json, os, sys, tempfile, time, traceback

from onesi_minds import AsyncMinds, LocalMind, Minds, MindsError, VERSION

tag = os.environ.get("PROOF_TAG", f"proof-{int(time.time())}")
mind = os.environ["MINDS_MIND_ID"]
results = []


def check(name):
    def wrap(fn):
        t0 = time.time()
        try:
            detail = fn()
            results.append((name, True))
            print(json.dumps({"check": name, "ok": True, "ms": int((time.time() - t0) * 1000), "detail": detail}))
        except Exception as e:  # noqa: BLE001
            results.append((name, False))
            err = {"status": e.status, "code": e.code, "message": str(e)} if isinstance(e, MindsError) else traceback.format_exc()[-1500:]
            print(json.dumps({"check": name, "ok": False, "error": err}))
    return wrap


def until(fn, secs=30):
    end = time.time() + secs
    while True:
        v = fn()
        if v:
            return v
        if time.time() > end:
            raise AssertionError("not found before timeout")
        time.sleep(1.5)


m = Minds()


@check("py.version")
def _():
    return {"version": VERSION}


@check("py.remember_recall")
def _():
    s = m.remember(f"{tag}: the Python SDK remembers that invoices are sent on the 1st.", tags=[tag, "py"], type="Knowledge")
    row = until(lambda: next((r for r in m.recall(f"{tag} invoices sent", limit=20) if tag in r["content"] and "py" in r["tags"]), None))
    got = m.get_memory(s["id"])
    assert tag in got["content"]
    return {"saved": s["id"], "found": row["id"]}


@check("py.async_recall")
def _():
    async def go():
        async with AsyncMinds() as a:
            return await a.recall(f"{tag} invoices sent", limit=20)
    rows = asyncio.run(go())
    assert any(tag in r["content"] for r in rows)
    return {"rows": len(rows)}


@check("py.error_code_surfaced")
def _():
    try:
        m.get_mind("00000000-0000-4000-8000-000000000000")
    except MindsError as e:
        assert e.code and not e.code.startswith("TRANSPORT")
        return {"status": e.status, "code": e.code}
    raise AssertionError("expected a refusal")


@check("py.local")
def _():
    lm = LocalMind(tempfile.mkdtemp())
    lm.remember("Billing moved to Postgres in March", tags=["decision"])
    lm.remember("Lunch was pizza")
    r = lm.recall("billing database")
    assert len(r) == 1, r
    return {"ok": 1}


def _akasha():
    import akasha
    rows = akasha.AkashaClient().recall(f"{tag} invoices sent", limit=20)
    assert any(tag in r["content"] for r in rows), rows
    return {"rows": len(rows), "client": akasha.AkashaClient.__name__}


if not os.environ.get("PROOF_SKIP_AKASHA_SDK"):
    check("site_names.akasha_sdk")(_akasha)


if os.environ.get("PROOF_CREWAI", "1") == "1":
    @check("crewai.tools_and_storage")
    def _():
        from onesi_minds_crewai import MindsStorage, minds_tools
        remember, recall = minds_tools(tags=[tag, "crewai"])
        remember.run(content=f"{tag}: the CrewAI tool remembers that the design review is on Thursdays.")
        out = until(lambda: (lambda x: x if "design review" in x else None)(recall.run(query=f"{tag} design review Thursdays")))
        st = MindsStorage(tags=[tag, "crewai-ext"])
        st.save(f"{tag}: CrewAI external memory saw the launch moved to May.", {"agent": "planner"})
        hits = until(lambda: [h for h in st.search(f"{tag} launch moved May", limit=5) if "May" in h["memory"]])
        return {"tool_recall_chars": len(out), "storage_hits": len(hits)}

if os.environ.get("PROOF_LLAMAINDEX", "1") == "1":
    @check("llamaindex.retriever_block_tools")
    def _():
        from llama_index.core.llms import ChatMessage
        from onesi_minds_llamaindex import MindsMemoryBlock, MindsRetriever, minds_tools
        remember, recall = minds_tools(tags=[tag, "llamaindex"])
        remember.call(content=f"{tag}: the LlamaIndex tool remembers that the on-call rota changes on Mondays.")
        nodes = until(lambda: [n for n in MindsRetriever(tags=[tag, "llamaindex"]).retrieve(f"{tag} on-call rota Mondays") if "rota" in n.node.get_content()])
        block = MindsMemoryBlock(tags=[tag, "llamaindex"])
        ctx = asyncio.run(block.aget([ChatMessage(role="user", content=f"{tag} when does the on-call rota change?")]))
        assert "rota" in ctx, ctx
        return {"nodes": len(nodes), "block_chars": len(ctx), "tool_out": str(recall.call(query=f"{tag} on-call rota"))[:60]}

failed = [n for n, ok in results if not ok]
print(json.dumps({"summary": {"passed": len(results) - len(failed), "failed": failed, "tag": tag, "mind": mind}}))
sys.exit(1 if failed else 0)
