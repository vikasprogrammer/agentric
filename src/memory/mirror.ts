/**
 * MirroredMemoryProvider — the decoupling seam that lets a non-SQLite recall backend (automem /
 * libsql) coexist with the OS's own SQL-level machinery.
 *
 * The problem: parts of the OS read the local `memories` table DIRECTLY, not through the
 * MemoryProvider interface — the Dreaming pass (`src/edge/dreaming.ts`) scans episodes, the
 * consolidation gardener (`src/edge/consolidation.ts`) scans episodes + lessons, and the Memory-hub
 * overview counts (`GET /api/memory/overview`) tally memories/episodes/lessons/shared. If the recall
 * backend is anything other than SQLite, those writes land in the external store and the local table
 * is empty — so the whole self-learning loop goes dark.
 *
 * The fix (no rewrite of every reader): keep RECALL on the real backend (its whole point — better
 * hybrid/graph retrieval), but MIRROR every write into the local `memories` table via a bare
 * SqliteMemoryProvider. The self-learning loop and console counts then work under any backend, while
 * agents still recall from the upgraded store. When the backend already IS SQLite the provider *is*
 * the local table, so the factory skips the wrapper entirely (no double-writes).
 *
 * **When the backend is down, nothing is lost.** A write the backend could not take is kept in the local
 * table and queued in `memory_outbox`; `flushPending()` sends it once the backend answers again, and recall
 * falls back to the local table meanwhile. Before this a store went to the backend FIRST and to the mirror only
 * on success, so an outage lost the memory from both: live northwind, 2026-12-23 to 12-29, a stopped container
 * runtime cost 500+ episodes and lessons, and nothing said so. A write the backend REJECTED (a 4xx) is not an
 * outage: retrying cannot help, so it still throws.
 *
 * The mirror is best-effort: a mirror failure never fails the underlying store/recall. Ids and
 * timestamps are preserved (we mirror the record the backend RETURNS, not the input), so revise/forget
 * stay aligned by id. Maintenance prunes the local mirror with the same policy the backend self-applies.
 */
import {
  DeleteInput, MemoryMaintenance, MemoryMaintenanceResult, MemoryProvider, MemoryRecord,
  RecallQuery, StoreInput, UpdateInput,
} from '../types';
import { newId } from '../id';
import { SqliteMemoryProvider } from './sqlite-provider';

/** Did the backend refuse this write for what it says (so a retry cannot help), rather than fail to take it?
 *  401/403 (a stale token), 408 and 429 pass once someone or something recovers, so they count as an outage. */
function isRejection(e: unknown): boolean {
  const code = Number(/→ (\d{3})\b/.exec(e instanceof Error ? e.message : String(e))?.[1]);
  return code >= 400 && code < 500 && ![401, 403, 408, 429].includes(code);
}

export class MirroredMemoryProvider implements MemoryProvider {
  private flushing = false;
  constructor(private readonly backend: MemoryProvider, private readonly mirror: SqliteMemoryProvider) {}

  async store(input: StoreInput): Promise<MemoryRecord> {
    let rec: MemoryRecord;
    try {
      rec = await this.backend.store(input);
    } catch (e) {
      if (isRejection(e)) throw e;
      return this.mirror.storePending(
        { ...input, id: newId('memory'), tags: input.tags ?? [], ts: Date.now(), scope: input.scope ?? 'agent' },
        e instanceof Error ? e.message : String(e),
      );
    }
    try { this.mirror.insertRecord(rec); } catch { /* mirror is best-effort */ }
    return rec;
  }

  /**
   * Recall is the backend's job — the reason to run a non-SQLite store at all. But the reinforcement
   * signal (recall_count/last_recalled_at) lands only in the external store, while the OS's SQL-level
   * machinery — prune, Dreaming, consolidation, the Memory-hub counts — reads the local mirror table.
   * So we mirror the usage bump too: reinforce the returned ids in the mirror (same gate as the sqlite
   * provider — a real query with results, not a blank recency listing). Without this the mirror shows
   * EVERY memory as never-recalled forever, and `maintain()`'s prune (`WHERE recall_count = 0`) could
   * delete memories recalled hundreds of times in the backend. Best-effort: never fail a recall.
   */
  async recall(q: RecallQuery): Promise<MemoryRecord[]> {
    let out: MemoryRecord[];
    try { out = await this.backend.recall(q); }
    catch { return this.mirror.recall(q); } // backend down: keyword recall over the local copy beats none
    if (q.query && out.length) {
      try { this.mirror.reinforce(out.map((r) => r.id)); } catch { /* mirror is best-effort */ }
    }
    return this.withCanonicalContent(out);
  }

  /**
   * The backend RANKS; the mirror is the record of what the agent actually wrote.
   *
   * A recall backend is free to transform the text it was handed, and automem does: over
   * `MEMORY_CONTENT_SOFT_LIMIT` (500 chars by default) with an LLM configured, `MEMORY_AUTO_SUMMARIZE`
   * replaces `content` with a ~300-char LLM summary and DISCARDS the original. On the live instawp
   * tenant — average memory 1305 chars — that hit most of the store: 81% of sampled recall hits existed
   * nowhere in the mirror, and the specifics that made them useful were gone. What an agent stored as
   *
   *   "Bunny edge-rule QA cannot be done on a *.instawp.site sandbox — it resolves to the PPU/OVH origin
   *    and never traverses Bunny's edge, so every probe returns 200 …"
   *
   * came back as "Bunny edge-rule QA limitations. Testing on *.instawp.site fails…". Same id, same
   * ranking, no `.env` names, no exact commands. Worse, the two stores then disagreed: Dreaming, the
   * consolidation gardener and the Memory-hub all read the mirror's original while agents recalled the
   * paraphrase.
   *
   * So content is served from the mirror whenever the mirror has that id. Ranking, ordering and score
   * stay entirely the backend's — this restores fidelity without touching retrieval quality (the
   * embedding is computed over whatever the backend holds either way). A row the mirror doesn't know
   * (stored before mirroring, or written directly to the backend) keeps the backend's own copy, so this
   * can only ever add fidelity, never drop a result. Best-effort: a mirror failure returns the backend's
   * records unchanged.
   */
  private withCanonicalContent(out: MemoryRecord[]): MemoryRecord[] {
    if (!out.length) return out;
    try {
      const canonical = this.mirror.contentByIds(out.map((r) => r.id));
      if (!canonical.size) return out;
      return out.map((r) => {
        const content = canonical.get(r.id);
        return content != null && content !== r.content ? { ...r, content } : r;
      });
    } catch {
      return out; // mirror is best-effort — never fail a recall over it
    }
  }

  /**
   * Send what an outage held back, oldest first. Stops at the first failure that is not a rejection: the
   * backend is still down, and one attempt per pass is enough to find that out. A row the backend rejects is
   * dropped from the queue but stays in the local table. Safe to call on a timer; overlapping calls no-op.
   */
  async flushPending(limit = 100): Promise<{ sent: number; rejected: number; remaining: number }> {
    if (this.flushing) return { sent: 0, rejected: 0, remaining: this.mirror.pendingCount() };
    this.flushing = true;
    let sent = 0, rejected = 0;
    try {
      for (const rec of this.mirror.pendingRecords(limit)) {
        try {
          const stored = await this.backend.store({
            tenant: rec.tenant, agentId: rec.agentId, content: rec.content, tags: rec.tags, type: rec.type,
            importance: rec.importance, metadata: rec.metadata, scope: rec.scope, ts: rec.ts,
          });
          // Deleted locally while it was in flight: the delete wins, on both sides.
          if (!this.mirror.settlePending(rec.id, stored.id)) {
            await this.backend.delete({ tenant: rec.tenant, agentId: rec.agentId, id: stored.id, admin: true });
            continue;
          }
          sent++;
        } catch (e) {
          if (!isRejection(e)) { this.mirror.notePendingError(rec.id, e instanceof Error ? e.message : String(e)); break; }
          this.mirror.settlePending(rec.id, null);
          rejected++;
        }
      }
    } finally { this.flushing = false; }
    return { sent, rejected, remaining: this.mirror.pendingCount() };
  }

  async update(input: UpdateInput): Promise<MemoryRecord | null> {
    if (this.mirror.isPending(input.id)) return this.mirror.update(input); // the backend has never seen it
    const rec = await this.backend.update(input);
    if (rec) { try { this.mirror.insertRecord(rec); } catch { /* best-effort */ } }
    return rec;
  }

  async delete(input: DeleteInput): Promise<boolean> {
    if (this.mirror.isPending(input.id)) {
      const gone = await this.mirror.delete(input);
      if (gone) this.mirror.settlePending(input.id, null);
      return gone;
    }
    const ok = await this.backend.delete(input);
    if (ok) { try { this.mirror.removeRecord(input.tenant, input.id); } catch { /* best-effort */ } }
    return ok;
  }

  async forgetAgent(tenant: string, agentId: string): Promise<number> {
    const n = this.backend.forgetAgent ? await this.backend.forgetAgent(tenant, agentId) : 0;
    try { await this.mirror.forgetAgent?.(tenant, agentId); } catch { /* best-effort */ }
    return n;
  }

  health(): Promise<{ ok: boolean; backend: string; detail?: string }> {
    return this.backend.health();
  }

  /** Report the EXTERNAL backend's count (what the drift banner compares the local mirror against). */
  count(tenant: string): Promise<number | null> {
    return this.backend.count ? this.backend.count(tenant) : Promise.resolve(null);
  }

  /**
   * Upkeep across BOTH stores. The local mirror decides what to drop — it is the only side that holds the
   * SQL-level signals prune and dedupe key off (age, `recall_count`, importance, exact-content grouping)
   * — and every id it removed is then deleted from the external backend, so the two stay in step.
   *
   * This used to trust the backend to look after itself ("automem self-maintains") and prune the mirror
   * silently alongside. Neither half held: automem's enrichment/consolidation does NOT remove exact
   * duplicates (a live tenant carried the SAME episode 177 times, 7% of its whole store, and it ranked in
   * recall probes), and because the result came from the backend, the API reported `pruned: 0` while rows
   * really did vanish from the mirror. So enabling upkeep on an external backend made the two stores
   * diverge — agents kept recalling exactly what the console had been told was pruned.
   *
   * Order is mirror-first, backend-second: the backend delete is per-id over the network and some of them
   * can fail, and a mirror row left behind for a backend row that IS gone is the worse failure (the local
   * ledger, which Dreaming and the hub counts read, would claim memories that recall can never return).
   * Failures are counted into `backendFailures` rather than swallowed.
   */
  async maintain(opts: MemoryMaintenance): Promise<MemoryMaintenanceResult> {
    const backendRes = this.backend.maintain ? await this.backend.maintain(opts) : { pruned: 0, merged: 0 };
    let local: MemoryMaintenanceResult = { pruned: 0, merged: 0 };
    try { local = (await this.mirror.maintain?.(opts)) ?? local; } catch { /* best-effort */ }

    let backendFailures = 0;
    for (const r of local.removed ?? []) {
      // `admin` bypasses the author guard: upkeep is the workspace's own housekeeping, not one agent
      // reaching into another agent's memories.
      try {
        const ok = await this.backend.delete({ tenant: r.tenant, agentId: r.agentId, id: r.id, admin: true });
        if (!ok) backendFailures++;
      } catch { backendFailures++; }
    }

    return {
      pruned: local.pruned + backendRes.pruned,
      merged: local.merged + backendRes.merged,
      removed: local.removed,
      backendFailures,
    };
  }
}
