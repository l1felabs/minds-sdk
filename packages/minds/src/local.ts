/**
 * @onesi/minds/local: a Mind on your own disk, with no account and no network.
 *
 * Same remember / recall / memories surface as the hosted client, stored as JSON lines in
 * `<dir>/memories.jsonl`. `minds push` (CLI) or `pushToHosted()` later copies it into a hosted Mind.
 * Node 18+ only (uses node:fs).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { formatContext, uuid4, type Memory, type RecallOptions, type RememberOptions, type Remembered, Minds } from './index.js';

interface Row extends Memory { storage_id: string; deleted?: boolean; pushed?: Record<string, string> }

const STOP = new Set('a an and are as at be but by for from has have i in is it its of on or that the this to was were will with you your we our'.split(' '));
const tokens = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(t => t.length > 1 && !STOP.has(t));

export class LocalMind {
  readonly dir: string;
  readonly mind = 'local';
  private readonly file: string;

  constructor(dir = '.minds') {
    this.dir = dir;
    this.file = join(dir, 'memories.jsonl');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    if (!existsSync(this.file)) writeFileSync(this.file, '');
  }

  private rows(): Row[] {
    const byId = new Map<string, Row>();
    for (const line of readFileSync(this.file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { const r = JSON.parse(line) as Row; byId.set(r.storage_id, r); } catch { /* skip a torn last line */ }
    }
    return [...byId.values()].filter(r => !r.deleted);
  }

  async remember(content: string, options: RememberOptions = {}): Promise<Remembered> {
    if (!content.trim()) throw new Error('content is empty');
    const row: Row = {
      storage_id: uuid4(), id: options.id ?? uuid4(), content: content.slice(0, 16_000),
      timestamp: options.timestamp ? new Date(options.timestamp).toISOString() : new Date().toISOString(),
      event_type: options.type ?? 'Context', summary: options.summary ?? null, tags: options.tags ?? [],
    };
    appendFileSync(this.file, JSON.stringify(row) + '\n');
    return { id: row.storage_id, eventId: row.id, mind: this.mind };
  }

  /** BM25 keyword recall with a small recency tie-break. */
  async recall(query: string, options: RecallOptions = {}): Promise<Memory[]> {
    const limit = Math.min(100, Math.max(1, options.limit ?? 10));
    const since = options.since ? Date.parse(new Date(options.since).toISOString()) : -Infinity;
    const until = options.until ? Date.parse(new Date(options.until).toISOString()) : Infinity;
    const docs = this.rows().filter(r => (!options.tags?.length || options.tags.every(t => r.tags.includes(t)))
      && Date.parse(r.timestamp) >= since && Date.parse(r.timestamp) <= until);
    const q = [...new Set(tokens(query))];
    const toks = docs.map(d => tokens(`${d.content} ${d.summary ?? ''} ${d.tags.join(' ')}`));
    const avg = toks.reduce((a, t) => a + t.length, 0) / Math.max(1, toks.length);
    const df = new Map(q.map(t => [t, toks.filter(d => d.includes(t)).length]));
    const N = docs.length, k1 = 1.2, b = 0.75;
    const scored = docs.map((d, i) => {
      let s = 0;
      for (const t of q) {
        const f = toks[i].filter(x => x === t).length;
        if (!f) continue;
        const idf = Math.log(1 + (N - df.get(t)! + 0.5) / (df.get(t)! + 0.5));
        s += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * toks[i].length / (avg || 1)));
      }
      return { d, s: s + Date.parse(d.timestamp) / 1e15 };
    });
    return scored.filter(x => q.length === 0 || x.s >= 1e-3 + Date.parse(x.d.timestamp) / 1e15)
      .sort((a, b2) => b2.s - a.s).slice(0, limit).map(({ d }) => publicRow(d));
  }

  async context(query: string, options: RecallOptions & { maxChars?: number } = {}): Promise<string> {
    return formatContext(await this.recall(query, options), options.maxChars);
  }

  readonly memories = {
    get: async (storageId: string) => {
      const r = this.rows().find(x => x.storage_id === storageId);
      if (!r) throw Object.assign(new Error(`No memory ${storageId}`), { status: 404, code: 'NOT_FOUND' });
      return publicRow(r);
    },
    update: async (storageId: string, input: { content: string } | string) => {
      const content = typeof input === 'string' ? input : input.content;
      const r = this.rows().find(x => x.storage_id === storageId);
      if (!r) throw Object.assign(new Error(`No memory ${storageId}`), { status: 404, code: 'NOT_FOUND' });
      appendFileSync(this.file, JSON.stringify({ ...r, content, updated_at: new Date().toISOString() }) + '\n');
      return { id: storageId };
    },
    /** Deletes a memory for good (the file is compacted). */
    delete: async (storageId: string) => {
      const kept = this.rows().filter(x => x.storage_id !== storageId);
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, kept.map(r => JSON.stringify(r)).join('\n') + (kept.length ? '\n' : ''));
      renameSync(tmp, this.file);
      return { id: storageId, deleted: true };
    },
    list: async () => this.rows().map(publicRow),
  };

  /**
   * Copies local memories into a hosted Mind, oldest first, keeping event ids and timestamps.
   * Each pushed row records the hosted storage id, so running it again (or after a failure) skips what is already there.
   */
  async pushToHosted(client: Minds, options: { mind?: string; onProgress?: (done: number, total: number) => void } = {}): Promise<Remembered[]> {
    const target = options.mind ?? client.mind;
    if (!target) throw new Error('pushToHosted needs a target Mind (options.mind or the client\'s mind).');
    const rows = this.rows().filter(r => !r.pushed?.[target]).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    const out: Remembered[] = [];
    for (const r of rows) {
      const done = await client.remember(r.content, { mind: target, id: r.id, timestamp: r.timestamp, type: r.event_type, summary: r.summary ?? undefined, tags: r.tags.length ? r.tags : undefined });
      appendFileSync(this.file, JSON.stringify({ ...r, pushed: { ...(r.pushed ?? {}), [target]: done.id } }) + '\n');
      out.push(done);
      options.onProgress?.(out.length, rows.length);
    }
    return out;
  }
}

function publicRow(r: Row): Memory & { storage_id: string } {
  const { deleted: _d, pushed: _p, ...rest } = r;
  return rest;
}
