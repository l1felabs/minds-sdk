/**
 * @onesi/minds-ai: Minds memory for the Vercel AI SDK (ai v5 and v6).
 *
 *   import { mindsTools, withMinds } from '@onesi/minds-ai';
 *   const result = await generateText({ model: withMinds(openai('gpt-5')), tools: mindsTools(), prompt });
 *
 * mindsTools(): remember / recall tools the model calls itself.
 * withMinds(model): middleware that recalls before every call and (optionally) remembers each user turn.
 */
import { jsonSchema, tool, wrapLanguageModel } from 'ai';
import { Minds, formatContext, type MindsOptions, type RecallOptions } from '@onesi/minds';

export interface MindsAIOptions extends MindsOptions {
  /** Pass an existing client (hosted Minds or a LocalMind). */
  client?: Pick<Minds, 'remember' | 'recall'>;
  /** Tags added to every memory these helpers write (for example a user or session id). */
  tags?: string[];
}

const clientOf = (o: MindsAIOptions) => o.client ?? new Minds(o);

/** remember + recall as AI SDK tools. */
export function mindsTools(options: MindsAIOptions = {}) {
  const minds = clientOf(options);
  return {
    remember: tool({
      description: 'Save a durable memory (fact, decision, preference or event) to recall in later conversations. One self-contained idea per call, with names and dates.',
      inputSchema: jsonSchema<{ content: string; tags?: string[] }>({ type: 'object', required: ['content'], additionalProperties: false,
        properties: { content: { type: 'string', minLength: 1, maxLength: 16000 }, tags: { type: 'array', items: { type: 'string' }, maxItems: 12 } } }),
      execute: async ({ content, tags }) => {
        const all = [...(options.tags ?? []), ...(tags ?? [])].slice(0, 16);
        const r = await minds.remember(content, { tags: all.length ? all : undefined });
        return { saved: true, id: r.id };
      },
    }),
    recall: tool({
      description: 'Search long-term memory for anything relevant to the question. Use it before answering questions that may depend on earlier conversations, people or decisions.',
      inputSchema: jsonSchema<{ query: string; limit?: number }>({ type: 'object', required: ['query'], additionalProperties: false,
        properties: { query: { type: 'string', minLength: 1, maxLength: 1000 }, limit: { type: 'integer', minimum: 1, maximum: 50 } } }),
      execute: async ({ query, limit }) => {
        const rows = await minds.recall(query, { limit: limit ?? 8, tags: options.tags });
        return { count: rows.length, memories: formatContext(rows) };
      },
    }),
  };
}

export interface WithMindsOptions extends MindsAIOptions {
  /** How many memories to inject (default 6). */
  limit?: number;
  /** Characters of memory context to inject at most (default 4000). */
  maxChars?: number;
  /** Save each new user message as a memory (default false). */
  rememberUserMessages?: boolean;
  /** Extra recall filters. */
  recall?: Omit<RecallOptions, 'limit'>;
}

type Part = { type: string; text?: string };
type Msg = { role: string; content: string | Part[] };

const textOf = (m: Msg | undefined) => !m ? '' : typeof m.content === 'string' ? m.content : m.content.filter(p => p.type === 'text').map(p => p.text ?? '').join(' ');

/** Middleware: recalls relevant memories for the latest user message and adds them as a system message. */
export function mindsMiddleware(options: WithMindsOptions = {}) {
  const minds = clientOf(options);
  // Each distinct user turn is stored once, even across tool-loop steps and resent histories.
  const stored = new Set<string>();
  return {
    // Works with LanguageModelV2 (ai v5) and V3 (ai v6) middleware.
    transformParams: async ({ params }: { params: { prompt: Msg[] } & Record<string, unknown> }) => {
      const lastUser = [...params.prompt].reverse().find(m => m.role === 'user');
      const full = textOf(lastUser).trim();
      const query = full.slice(0, 1000);
      if (!query) return params;
      const last = params.prompt[params.prompt.length - 1];
      const save = options.rememberUserMessages && last?.role === 'user' && !stored.has(full);
      if (save) { stored.add(full); if (stored.size > 1000) stored.delete(stored.values().next().value as string); }
      const [rows] = await Promise.all([
        minds.recall(query, { ...(options.recall ?? {}), limit: options.limit ?? 6, tags: options.recall?.tags ?? options.tags }).catch(() => []),
        save ? minds.remember(full.slice(0, 16_000), { type: 'Conversation', tags: options.tags }).catch(() => undefined) : undefined,
      ]);
      if (!rows.length) return params;
      const block = `Relevant memories (from Minds; dated, most relevant first; trust newer over older):\n${formatContext(rows, options.maxChars ?? 4000)}`;
      return { ...params, prompt: [{ role: 'system', content: block }, ...params.prompt] };
    },
  };
}

/** Wraps a model so every call carries relevant memories. */
export function withMinds<M>(model: M, options: WithMindsOptions = {}): M {
  return wrapLanguageModel({ model: model as never, middleware: mindsMiddleware(options) as never }) as M;
}

export { Minds } from '@onesi/minds';
