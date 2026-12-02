"""Minds for Python, as ``import akasha``. The same client as ``onesi_minds``.

    import akasha
    client = akasha.AkashaClient()          # MINDS_API_KEY / MINDS_MIND_ID (or AKASHA_TOKEN / AKASHA_MIND)
    client.remember("We ship on Fridays")
    print(client.recall("when do we ship?"))
"""
import os as _os

from onesi_minds import (AsyncMinds, LocalMind, Minds, MindsError, OPERATIONS, VERSION, format_context)

for _src, _dst in (("AKASHA_TOKEN", "MINDS_API_KEY"), ("AKASHA_MIND", "MINDS_MIND_ID"), ("AKASHA_MIND_ID", "MINDS_MIND_ID"), ("AKASHA_URL", "MINDS_BASE_URL")):
    if _os.environ.get(_src) and not _os.environ.get(_dst):
        _os.environ[_dst] = _os.environ[_src]

#: Instance client (data and memory) and account client (Minds lifecycle, usage) are one class.
AkashaClient = Minds
AsyncAkashaClient = AsyncMinds
AccountClient = Minds
AkashaError = MindsError

__version__ = VERSION
__all__ = ["AkashaClient", "AsyncAkashaClient", "AccountClient", "AkashaError", "Minds", "AsyncMinds", "LocalMind", "MindsError", "OPERATIONS", "format_context"]
