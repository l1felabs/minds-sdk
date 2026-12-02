"""Minds, the OneOS memory service, for Python.

    from onesi_minds import Minds
    minds = Minds()                       # MINDS_API_KEY, MINDS_MIND_ID from the environment
    minds.remember("We ship on Fridays", tags=["process"])
    for m in minds.recall("when do we ship?"):
        print(m["timestamp"], m["content"])

No account yet? ``from onesi_minds import LocalMind`` gives the same surface on your own disk.
"""
from ._client import (AsyncMinds, Minds, MindsError, OPERATIONS, VERSION, DEFAULT_BASE_URL, format_context)
from ._local import LocalMind

__version__ = VERSION
__all__ = ["Minds", "AsyncMinds", "LocalMind", "MindsError", "OPERATIONS", "format_context", "VERSION", "DEFAULT_BASE_URL"]
