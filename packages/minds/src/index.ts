/**
 * @onesi/minds: the TypeScript SDK for Minds, the OneOS memory service.
 *
 * Every call goes through the public OneOS API gateway (https://os.one.ml/api) with an
 * organization API key, the same path every developer gets. No dependencies; runs on
 * Node 18+, Bun, Deno, Cloudflare Workers and browsers (anything with fetch).
 */
import operations from './operations.js';

export const VERSION = '0.1.0';
export const DEFAULT_BASE_URL = 'https://os.one.ml/api';

export type EventType = 'Conversation' | 'Command' | 'Query' | 'Document' | 'Error' | 'Success'
  | 'Learning' | 'Decision' | 'Action' | 'Context' | 'Knowledge';

/** One memory as Minds returns it from recall or get. */
export interface Memory {
  id: string;
  content: string;
  timestamp: string;
  event_type: EventType;
  summary?: string | null;
  tags: string[];
  [extra: string]: unknown;
}

export interface RememberOptions {
  /** Mind to write to; defaults to the client's mind. */
  mind?: string;
  /** Your own event UUID. Sending the same id again lets you match replays; defaults to a new UUID. */
  id?: string;
  /** When the thing happened (ISO 8601). Defaults to now. */
  timestamp?: string | Date;
  type?: EventType;
  summary?: string;
  /** Up to 16 labels, each 1-80 characters. */
  tags?: string[];
  signal?: AbortSignal;
}

export interface Remembered {
  /** Storage id: pass it to memories.get / memories.update. */
  id: string;
  /** The event id you sent (or the one generated for you). */
  eventId: string;
  mind: string;
}

export interface RecallOptions {
  mind?: string;
  /** 1-100, default 10. */
  limit?: number;
  /** Only memories carrying every one of these tags (filtered client side). */
  tags?: string[];
  /** Only memories at or after this instant. */
  since?: string | Date;
  /** Only memories at or before this instant (point-in-time recall). */
  until?: string | Date;
  signal?: AbortSignal;
}

export interface MindsOptions {
  /** Organization API key (minds:read / minds:write / minds:manage). Env: MINDS_API_KEY, then GENESIS_API_KEY. */
  apiKey?: string;
  /** Default Mind id for remember/recall. Env: MINDS_MIND_ID. */
  mind?: string;
  /** Gateway base URL. Env: MINDS_BASE_URL. Default https://os.one.ml/api */
  baseUrl?: string;
  /** Per-request timeout in ms (default 30000). */
  timeoutMs?: number;
  /** Retries for reads and for writes that never reached the server (default 2). */
  maxRetries?: number;
  fetch?: typeof fetch;
  /** Extra headers on every request (for example a user agent suffix). */
  headers?: Record<string, string>;
}

export interface RequestOptions {
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

export interface CallInput {
  path?: Record<string, string | number>;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface Operation {
  id: string;
  method: string;
  path: string;
  params: { in: string; name: string; required: boolean }[];
  body?: { required: boolean };
  summary: string;
}

/** Every Minds operation in the public API (generated from the Genesis OpenAPI document). */
export const OPERATIONS: readonly Operation[] = operations as unknown as Operation[];

/** An error the Minds API answered, or a transport failure (status 0). `code` is the API's own code. */
export class MindsError extends Error {
  readonly status: number;
  readonly code: string;
  readonly type: string;
  readonly requestId?: string;
  readonly operationId?: string;
  /** "unknown" when a write may or may not have happened (reconcile before retrying). */
  readonly outcome?: string;
  readonly body?: unknown;
  constructor(init: { status: number; code: string; type?: string; message: string; requestId?: string; operationId?: string; outcome?: string; body?: unknown }) {
    super(init.message);
    this.name = 'MindsError';
    this.status = init.status;
    this.code = init.code;
    this.type = init.type ?? 'minds_error';
    this.requestId = init.requestId;
    this.operationId = init.operationId;
    this.outcome = init.outcome;
    this.body = init.body;
  }
}

const env = (name: string): string | undefined => {
  const g = globalThis as { process?: { env?: Record<string, string | undefined> }; Deno?: { env?: { get(n: string): string | undefined } } };
  try { return g.process?.env?.[name] ?? g.Deno?.env?.get(name); } catch { return undefined; }
};

export const uuid4 = (): string => {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  const b = new Uint8Array(16); c.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

const iso = (v: string | Date | undefined) => v === undefined ? undefined : typeof v === 'string' ? v : v.toISOString();
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export class Minds {
  readonly baseUrl: string;
  readonly mind?: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly fetchImpl: typeof fetch;
  private readonly extraHeaders: Record<string, string>;

  constructor(options: MindsOptions = {}) {
    this.apiKey = options.apiKey ?? env('MINDS_API_KEY') ?? env('GENESIS_API_KEY');
    this.mind = options.mind ?? env('MINDS_MIND_ID');
    const base = (options.baseUrl ?? env('MINDS_BASE_URL') ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    const u = new URL(base);
    if (u.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) throw new MindsError({ status: 0, code: 'INSECURE_BASE_URL', message: 'baseUrl must be https (http only on localhost).' });
    this.baseUrl = base;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxRetries = options.maxRetries ?? 2;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.extraHeaders = options.headers ?? {};
  }

  private mindId(mind?: string): string {
    const id = mind ?? this.mind;
    if (!id) throw new MindsError({ status: 0, code: 'MIND_REQUIRED', message: 'No Mind given: pass { mind } or set MINDS_MIND_ID (minds.list() shows your Minds).' });
    return id;
  }

  // ---------------------------------------------------------------- memory

  /** Stores one memory. Returns its storage id. */
  async remember(content: string, options: RememberOptions = {}): Promise<Remembered> {
    const mind = this.mindId(options.mind);
    const eventId = options.id ?? uuid4();
    const event: Record<string, unknown> = { id: eventId, content, timestamp: iso(options.timestamp) ?? new Date().toISOString() };
    if (options.type) event.event_type = options.type;
    if (options.summary !== undefined) event.summary = options.summary;
    if (options.tags?.length) event.tags = options.tags;
    const out = await this.call<{ id: string }>('minds_insertEpisodicMemory', { query: { mind }, body: { event }, signal: options.signal });
    return { id: out.id, eventId, mind };
  }

  /** Stores many memories in order. Stops at the first refusal and says which index failed. */
  async rememberMany(items: (string | ({ content: string } & RememberOptions))[], options: { mind?: string; signal?: AbortSignal } = {}): Promise<Remembered[]> {
    const done: Remembered[] = [];
    for (const [i, item] of items.entries()) {
      const { content, ...rest } = typeof item === 'string' ? { content: item } : item;
      try { done.push(await this.remember(content, { mind: options.mind, signal: options.signal, ...rest })); }
      catch (e) { if (e instanceof MindsError) (e as { index?: number }).index = i; throw e; }
    }
    return done;
  }

  /** Finds the memories that best match `query`, most relevant first. */
  async recall(query: string, options: RecallOptions = {}): Promise<Memory[]> {
    const mind = this.mindId(options.mind);
    const filtered = !!(options.tags?.length || options.since || options.until);
    const limit = Math.min(100, Math.max(1, options.limit ?? 10));
    const rows = await this.call<Memory[]>('minds_searchMemory', { query: { mind }, body: { text: query.slice(0, 1000), limit: filtered ? 100 : limit }, signal: options.signal });
    const since = options.since ? Date.parse(iso(options.since)!) : undefined;
    const until = options.until ? Date.parse(iso(options.until)!) : undefined;
    return rows.filter(m => (!options.tags?.length || options.tags.every(t => m.tags?.includes(t)))
      && (since === undefined || Date.parse(m.timestamp) >= since)
      && (until === undefined || Date.parse(m.timestamp) <= until)).slice(0, limit);
  }

  /** Recall formatted as a compact, dated context block for a model prompt. */
  async context(query: string, options: RecallOptions & { maxChars?: number } = {}): Promise<string> {
    const rows = await this.recall(query, options);
    return formatContext(rows, options.maxChars);
  }

  readonly memories = {
    /** Reads one memory by storage id (the API wraps it as { item }; this returns the memory itself). */
    get: async (storageId: string, options: { mind?: string } & RequestOptions = {}): Promise<Memory> => {
      const out = await this.call<{ item?: Memory } & Partial<Memory>>('minds_getEpisodicMemory', { path: { storage_id: storageId }, query: { mind: this.mindId(options.mind) }, signal: options.signal });
      return (out && typeof out === 'object' && 'item' in out && out.item ? out.item : out) as Memory;
    },
    /** Replaces a memory's content in place (same storage id, other metadata kept). */
    update: (storageId: string, input: { content: string } | string, options: { mind?: string } & RequestOptions = {}) =>
      this.call<unknown>('minds_updateEpisodicMemory', { path: { storage_id: storageId }, query: { mind: this.mindId(options.mind) },
        // The API wants event_id equal to the storage id (409 EVENT_ID_MISMATCH otherwise).
        body: { event_id: storageId, content: typeof input === 'string' ? input : input.content }, signal: options.signal }),
  };

  // ---------------------------------------------------------------- Minds (instances)

  private need(mindId: string | undefined, what: string): string {
    if (!mindId) throw new MindsError({ status: 0, code: 'MIND_REQUIRED', message: `${what} needs an explicit Mind id.` });
    return mindId;
  }

  readonly minds = {
    list: async (options: { limit?: number; after?: string } & RequestOptions = {}) =>
      this.call<{ items: MindInfo[]; next_cursor?: string | null; context_sha256?: string }>('minds_listMinds', { query: { limit: options.limit, after: options.after }, signal: options.signal }),
    get: (mindId: string, options: RequestOptions = {}) => this.call<MindInfo>('minds_getMind', { path: { mind_id: mindId }, signal: options.signal }),
    /** Creates a Mind. Reads the creation context for you; poll get() until status is "ready" (or pass wait: true). */
    create: async (name: string, options: { plan?: 'free' | 'pro'; profileId?: 'F1' | 'D1' | 'D2'; services?: string[]; idempotencyKey?: string; wait?: boolean | number } & RequestOptions = {}) => {
      const listing = await this.minds.list({ limit: 1, signal: options.signal });
      if (!listing.context_sha256) throw new MindsError({ status: 0, code: 'NO_CREATION_CONTEXT', message: 'The Minds list did not return context_sha256; this key cannot create Minds.' });
      const body: Record<string, unknown> = { name };
      if (options.plan) body.plan = options.plan;
      if (options.profileId) body.profile_id = options.profileId;
      if (options.services) body.services = options.services;
      const created = await this.call<MindInfo>('minds_createMind', { body, signal: options.signal,
        headers: { 'idempotency-key': options.idempotencyKey ?? uuid4(), 'x-genesis-minds-creation-context': listing.context_sha256 } });
      return options.wait ? this.minds.waitReady(created.mind_id, typeof options.wait === 'number' ? options.wait : 180_000) : created;
    },
    waitReady: async (mindId: string, timeoutMs = 180_000) => {
      const end = Date.now() + timeoutMs;
      for (let delay = 1000; ; delay = Math.min(delay * 1.5, 5000)) {
        const m = await this.minds.get(mindId);
        if (m.status === 'ready' || m.observed_state === 'running') return m;
        if (['failed', 'deleted'].includes(String(m.status))) throw new MindsError({ status: 0, code: 'MIND_NOT_READY', message: `Mind ${mindId} is ${m.status}${m.error_code ? ` (${m.error_code})` : ''}.` });
        if (Date.now() > end) throw new MindsError({ status: 0, code: 'TIMEOUT', message: `Mind ${mindId} was not ready after ${timeoutMs} ms (status ${m.status}).` });
        await sleep(delay);
      }
    },
    resume: async (mindId: string, options: { expectedGeneration?: number; wakeReason?: string; idempotencyKey?: string } & RequestOptions = {}) =>
      this.call<MindInfo>('minds_resumeMind', { path: { mind_id: this.need(mindId, 'This call') }, body: { expected_generation: options.expectedGeneration ?? (await this.minds.get(this.need(mindId, 'This call'))).desired_generation, ...(options.wakeReason ? { wake_reason: options.wakeReason } : {}) },
        headers: { 'idempotency-key': options.idempotencyKey ?? uuid4() }, signal: options.signal }),
    stop: async (mindId: string, options: { expectedGeneration?: number; idempotencyKey?: string } & RequestOptions = {}) =>
      this.call<MindInfo>('minds_stopMind', { path: { mind_id: this.need(mindId, 'This call') }, body: { expected_generation: options.expectedGeneration ?? (await this.minds.get(this.need(mindId, 'This call'))).desired_generation },
        headers: { 'idempotency-key': options.idempotencyKey ?? uuid4() }, signal: options.signal }),
    /** Deletes a Mind. Only the key that created it or an org owner may (otherwise 403 MIND_DELETE_NOT_OWNER). */
    delete: async (mindId: string, options: { expectedGeneration?: number; idempotencyKey?: string } & RequestOptions = {}) =>
      this.call<MindInfo>('minds_deleteMind', { path: { mind_id: this.need(mindId, 'Deleting a Mind') }, query: { expected_generation: options.expectedGeneration ?? (await this.minds.get(this.need(mindId, 'This call'))).desired_generation },
        headers: { 'idempotency-key': options.idempotencyKey ?? uuid4() }, signal: options.signal }),
    resize: async (mindId: string, profileId: 'F1' | 'D1' | 'D2', options: { expectedGeneration?: number; idempotencyKey?: string } & RequestOptions = {}) =>
      this.call<MindInfo>('minds_resizeMind', { path: { mind_id: this.need(mindId, 'This call') }, body: { expected_generation: options.expectedGeneration ?? (await this.minds.get(this.need(mindId, 'This call'))).desired_generation, profile_id: profileId },
        headers: { 'idempotency-key': options.idempotencyKey ?? uuid4() }, signal: options.signal }),
    usage: (options: { from?: string | Date; to?: string | Date } & RequestOptions = {}) =>
      this.call<unknown>('minds_getUsage', { query: { from: iso(options.from), to: iso(options.to) }, signal: options.signal }),
    profiles: (options: RequestOptions = {}) => this.call<unknown>('minds_listProfiles', { signal: options.signal }),
  };

  // ---------------------------------------------------------------- every operation

  /** Lists the Minds operations, optionally filtered by words in the id or summary. */
  operations(search?: string): Operation[] {
    if (!search) return [...OPERATIONS];
    const words = search.toLowerCase().split(/\s+/).filter(Boolean);
    return OPERATIONS.filter(o => words.every(w => `${o.id} ${o.summary} ${o.path}`.toLowerCase().includes(w)));
  }

  /** Calls any Minds operation by its operationId (see OPERATIONS). Throws MindsError with the API's own code. */
  async call<T = unknown>(operationId: string, input: CallInput = {}): Promise<T> {
    const op = OPERATIONS.find(o => o.id === operationId);
    if (!op) throw new MindsError({ status: 0, code: 'UNKNOWN_OPERATION', operationId, message: `Unknown Minds operation "${operationId}". minds.operations("search words") lists them.` });
    const pathValues = { ...(input.path ?? {}) } as Record<string, string | number>;
    let path = op.path.replace(/\{(\w+)\}/g, (_, name: string) => {
      let v = pathValues[name];
      // The default Mind fills {mind_id} only for reads and engine calls, never for lifecycle writes or deletes.
      if (v === undefined && name === 'mind_id' && this.mind && op.method !== 'DELETE' && !LIFECYCLE.has(op.id)) v = this.mind;
      if (v === undefined) throw new MindsError({ status: 0, code: 'INVALID_REQUEST', operationId, message: `${operationId} needs path parameter "${name}".` });
      return encodeURIComponent(String(v));
    });
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(input.query ?? {})) if (v !== undefined && v !== null) qs.set(k, String(v));
    const q = qs.toString();
    if (q) path += `?${q}`;
    if (!this.apiKey) throw new MindsError({ status: 401, code: 'API_KEY_REQUIRED', operationId, message: 'No API key: pass { apiKey } or set MINDS_API_KEY (create one at https://os.one.ml under API keys).' });
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.apiKey}`, accept: 'application/json', 'user-agent': `onesi-minds-ts/${VERSION}`,
      ...this.extraHeaders, ...(input.headers ?? {}),
    };
    const hasBody = input.body !== undefined;
    if (hasBody) headers['content-type'] = 'application/json';
    const write = op.method !== 'GET';
    // Reads retry; of the keyed writes only create may repeat with its key. Resume/stop/delete/resize/scaling never auto-retry (API rule).
    const idempotent = !write || (!!headers['idempotency-key'] && !NO_RETRY.has(op.id));
    for (let attempt = 0; ; attempt++) {
      const ctrl = new AbortController();
      const onAbort = () => ctrl.abort(input.signal?.reason);
      input.signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => ctrl.abort(new Error('timeout')), this.timeoutMs);
      try {
        // 'manual' (not 'error') so Cloudflare Workers accept the request; any redirect is refused below.
        const res = await this.fetchImpl(`${this.baseUrl}${path}`, { method: op.method, headers, body: hasBody ? JSON.stringify(input.body) : undefined, signal: ctrl.signal, redirect: 'manual' });
        if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) throw new MindsError({ status: res.status, code: 'UNEXPECTED_REDIRECT', operationId, message: `${operationId} was redirected; the SDK never follows redirects with your key.` });
        const text = await res.text();
        let value: unknown = undefined;
        if (text) { try { value = JSON.parse(text); } catch { value = text; } }
        if (res.ok) return value as T;
        const err = (value && typeof value === 'object' && 'error' in value ? (value as { error: Record<string, unknown> }).error : undefined) ?? {};
        const retryable = res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504;
        if (retryable && attempt < this.maxRetries && idempotent) { await sleep(retryAfter(res) ?? 400 * 2 ** attempt); continue; }
        throw new MindsError({
          status: res.status, operationId,
          code: typeof err.code === 'string' ? err.code : `HTTP_${res.status}`,
          type: typeof err.type === 'string' ? err.type : undefined,
          message: typeof err.message === 'string' ? `${err.code ?? res.status}: ${err.message}` : `${operationId} answered HTTP ${res.status}.`,
          requestId: typeof err.request_id === 'string' ? err.request_id : res.headers.get('x-request-id') ?? undefined,
          outcome: typeof err.outcome === 'string' ? err.outcome : undefined, body: value,
        });
      } catch (e) {
        if (e instanceof MindsError) throw e;
        if (input.signal?.aborted) throw new MindsError({ status: 0, code: 'ABORTED', type: 'transport_error', operationId, message: `${operationId} was cancelled.` });
        // A write that may have reached the server is not retried blindly.
        // A write is retried only when it provably never reached the server (DNS / connection refused).
        if (attempt < this.maxRetries && (idempotent || neverSent(e))) { await sleep(400 * 2 ** attempt); continue; }
        throw new MindsError({ status: 0, code: 'TRANSPORT_ERROR', type: 'transport_error', operationId, outcome: write ? 'unknown' : undefined,
          message: `${operationId} did not get an answer (${(e as Error)?.message ?? 'network error'})${write ? '; the write may or may not have happened.' : '.'}` });
      } finally { clearTimeout(timer); input.signal?.removeEventListener('abort', onAbort); }
    }
  }
}

export interface MindInfo {
  mind_id: string;
  name: string;
  organization_id: string;
  project_id: string;
  plan: string;
  status: string;
  desired_state: string;
  observed_state: string;
  desired_generation: number;
  observed_generation: number;
  services: string[];
  error_code?: string | null;
  created_at: string;
  updated_at: string;
  [extra: string]: unknown;
}

const NO_RETRY = new Set(['minds_deleteMind', 'minds_resumeMind', 'minds_stopMind', 'minds_resizeMind', 'minds_setScaling']);
const LIFECYCLE = new Set(['minds_createMind', 'minds_deleteMind', 'minds_resumeMind', 'minds_stopMind', 'minds_resizeMind', 'minds_setScaling']);

function neverSent(e: unknown): boolean {
  const code = (e as { cause?: { code?: string } })?.cause?.code ?? (e as { code?: string })?.code;
  return ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'ENETUNREACH'].includes(String(code));
}

function retryAfter(res: Response): number | undefined {
  const v = res.headers.get('retry-after');
  if (!v) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(n * 1000, 10_000) : undefined;
}

/** Formats memories as dated lines a model can cite: "[1] 2026-12-02 (Decision; tags) content". */
export function formatContext(rows: Memory[], maxChars = 6000): string {
  const out: string[] = [];
  let used = 0;
  for (const [i, m] of rows.entries()) {
    const meta = [m.event_type, ...(m.tags ?? [])].filter(Boolean).join('; ');
    const line = `[${i + 1}] ${String(m.timestamp).slice(0, 10)}${meta ? ` (${meta})` : ''} ${m.content.replace(/\s+/g, ' ').trim()}`;
    if (used + line.length > maxChars) break;
    out.push(line); used += line.length + 1;
  }
  return out.join('\n');
}

export default Minds;
