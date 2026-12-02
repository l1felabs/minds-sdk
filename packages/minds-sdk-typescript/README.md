# @minds-sdk/typescript

The Minds TypeScript SDK (ESM and CommonJS, Node 18+). It re-exports [@onesi/minds](https://www.npmjs.com/package/@onesi/minds).

```ts
import { Minds } from '@minds-sdk/typescript';
const minds = new Minds({ apiKey: process.env.MINDS_API_KEY, mind: process.env.MINDS_MIND_ID });
await minds.remember('Riley prefers email');
const rows = await minds.recall('how should I contact Riley?');
```

Apache-2.0. © L1fe AI, Inc.
