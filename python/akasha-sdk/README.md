# akasha-sdk

The Minds Python SDK as `import akasha` (Python 3.10+, httpx, typed, sync and async). It re-exports [onesi-minds](https://pypi.org/project/onesi-minds/): `AkashaClient` is `onesi_minds.Minds`.

```python
import akasha
client = akasha.AkashaClient()  # MINDS_API_KEY, MINDS_MIND_ID
client.remember("Riley prefers email")
print(client.context("how should I contact Riley?"))
```

Apache-2.0. © L1fe AI, Inc.
