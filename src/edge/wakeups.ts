/**
 * The agent WAKE QUEUE — one durable place where "something this agent was waiting on has happened"
 * turns into a delivered message.
 *
 * ## Why this exists
 *
 * The completion poke used to decide, INLINE at fire time, how to reach the caller: type into its pane,
 * or `--resume` its transcript in a new run. Four bugs came out of that one decision, each the same
 * shape — the lane was chosen from whichever liveness question the author happened to ask:
 *
 *  - v0.307.0 — it hung off a task transition the delegate had to volunteer, so a delegate that died
 *    without `task_update` stranded 14% of hand-offs (fixed with a lifecycle sweep, which then became a
 *    SECOND caller of the same inline decision).
 *  - v0.334.1 — the lane was chosen on the row's `status`, which is not liveness; a caller that had
 *    `report`ed was read as dead and got a second claude on a transcript the first still held.
 *  - v0.334.2 — `isAlive` (status-folding) vs `reachable` (the pane): all ten call sites were wrong.
 *  - v0.354.1 — liveness was asked of the caller's TRANSCRIPT, never of the AGENT, so a poke resumed a
 *    2-day-old conversation while that agent was mid-run under another one. Both runs then worked the
 *    same support ticket (northwind, `check-resolve-tickets`, 2026-08-16).
 *
 * Each fix was correct and none of them fixed the class, because the class is "delivery is a decision
 * made once, in the dark, with no memory". So: **producers enqueue, one deliverer decides.**
 *
 * ## The contract
 *
 *  - **Enqueue is durable.** A wake-up is a row. If it cannot be delivered now it stays `pending` and the
 *    scheduler retries it — nothing is dropped because the destination was momentarily unreachable.
 *  - **Delivery is per AGENT, never per transcript.** All of an agent's sessions run out of ONE workspace
 *    folder, so the queue serialises on the agent: at most one claude per agent comes out of a wake-up.
 *  - **One priority order, in one function** ({@link WakeupQueue.deliver}):
 *      1. a live session on the wake-up's OWN transcript — the caller continues its own plan;
 *      2. any other live session of that agent — the message carries the task id, title and the
 *         delegate's note, so it needs no transcript context, and it beats starting a rival claude;
 *      3. nothing of this agent is live → `--resume` the transcript in a fresh `poke:` run.
 *  - **Pending wake-ups for one agent COALESCE.** Three delegates finishing while the caller is down wake
 *    it once, with all three results, instead of racing three resumes onto one transcript.
 *  - **Immediate, not tick-latent.** {@link WakeupQueue.enqueue} attempts delivery synchronously; the tick
 *    is the retry, not the schedule. A poke still lands in the same second it fires.
 *  - **Failure is visible.** After {@link MAX_ATTEMPTS} tries (or {@link MAX_AGE_MS}) a wake-up expires
 *    with an inbox card to the human who owns the run — a queue that silently drops is the bug we started
 *    from wearing a different hat.
 *
 * Deliberate difference from the v0.354.1 stopgap: when an inject into a SIBLING session fails, the
 * wake-up stays pending for the next tick instead of falling through to a resume. The fall-through was
 * only there because there was nowhere to keep the message; now there is, and "late" beats "a second
 * claude in a live workspace".
 *
 * ## Not every wake-up is worth a claude ({@link WAKE_KIND_DONE})
 *
 * The three lanes are not equally priced. Injecting into a live pane is free and in-context: the caller
 * reads the result inside the plan that produced the hand-off. RESUMING a cold caller is neither — it
 * costs a session, and the woken agent comes back with a fresh context in which it re-derives the whole
 * situation and re-decides what to tell the human. Measured on northwind over 14 days: 140 wake-ups, 71
 * injected (~free) and 69 resumed (~$11.60 marginal each, 6.2 turns), and 21 of those 69 filed a NEW task
 * — which dispatches a run, which wakes a caller, which files a task. The loop is self-feeding.
 *
 * So the resume lane now asks what the wake-up is FOR:
 *
 *  - `poke-done` — the delegate finished. Nobody is stuck. The result is already durable in the task
 *    (`task_get`) and the human already has the `task.notified` card, so a cold caller is left cold and
 *    the wake-up is **dropped**, audited `agent.poke.skipped`. 45 of those 69 resumes were this.
 *  - `poke-blocked` / `poke-stranded` — the delegate handed the work BACK, or its run died without
 *    closing. There the caller is the only one who can move it, and a resume is what it costs. Kept.
 *
 * A `poke-done` still injects into a live pane — cheap, in-context, exactly what it was built for. What
 * goes away is resurrecting an agent to tell it good news. Any other `kind` (the legacy `poke`, a future
 * `approval`) keeps the full ladder: this narrows on an explicit declaration, never by default.
 *
 * ## "A live pane is free" is only true while the run is unfinished (2026-08-27)
 *
 * The resume lane was suppressed successfully — 14 of 289 deliveries on live globex over 7 days. But the
 * cost moved rather than vanished. Sessions that received an inject ran **78 API calls against 42**, at
 * **381k context per call against 277k**, costing **93% more per run** ($24.62 vs $12.74) — 14% of runs
 * consuming 24% of spend. The per-CALL price is identical; injects simply cause many more calls, on a
 * transcript that keeps growing, and each call re-reads all of it. That is the latency, not the gate
 * (measured at 1ms p50 over 32,515 samples).
 *
 * And 55% of injects landed in a run that had ALREADY reported. `reachable` is the pane, not the run:
 * `report` is the agent saying it is finished, and injecting good news there resurrects it in place —
 * precisely what {@link dropDone} refuses to spawn a claude for. The archetype was a support-ops run that
 * reported success at +152 SECONDS and was then held open 6.5 hours by ten injects.
 *
 * So {@link WakeupQueue.deliver} now reads `session.reported` as well as `reachable`:
 *  - a **done-only** batch treats a finished run as no target at all (it drops, as it would for a cold
 *    caller — the result is durable in the task and the human already has the card);
 *  - any other batch merely PREFERS a still-working session, because when somebody is stuck an inject
 *    into a finished pane still beats spending a resume.
 *
 * Measured against the same week: 131 of 275 injects were `poke-done` into a finished run and stop
 * happening; the 21 stranded/blocked ones that also targeted a finished run still deliver, so this costs
 * no extra resumes.
 *
 * ## A sibling is a different CONVERSATION, not a cheaper caller (2026-09-03)
 *
 * Every fix above asked whether a destination was live and whether it was worth a claude. None asked who
 * ends up READING the answer. Lane 2 was written on the premise that the message "carries the task id,
 * title and the delegate's note, so it needs no transcript context" — true of the reading, false of the
 * replying. The sibling is the same agent mid-work on something else, for someone else, and it answers
 * into ITS audience: its `report` card goes to its own session owner, its `slack_reply` into its own
 * thread. That is the user report *"in some cases it sends data back to the wrong caller"*.
 *
 * Measured on live globex, 30 days: 369 of 1532 pokes took the sibling lane, and of the 251 that could
 * be joined to their task, **64 (25%) landed in a run acting as a different member than the task owner**
 * — one person's task body and result inside a run accountable to someone else. So lane 2 now asks two
 * questions about the recipient before it will speak there ({@link WakeupQueue.acceptsSibling}): the
 * run-as identity must match every pending row, and the session must have no outward thread/DM binding of
 * its own. A rejected sibling is not a held wake-up — the batch simply falls through to the resume lane,
 * which is the caller's own transcript and was always the right destination.
 *
 * And {@link WAKE_KIND_DONE} gives up the sibling lane entirely. The cheapness that justified it was
 * "in-context"; in a sibling it is by definition out of context, so what is left is good news delivered
 * to the wrong conversation. A completion reaches its OWN pane or it stands on the task.
 *
 * ## A drop must leave a mark (same day)
 *
 * `poke-done` at a cold caller is a decision, but from the board it is indistinguishable from a poke that
 * got lost — which is exactly how it was reported. {@link WakeupQueue.dropDone} now writes one `status`
 * line onto the task ("… was not woken — it had no live run, so the result stands here"). Not a card and
 * not a DM: the owner already has the `task.notified` DM for the completion itself, and a second ping
 * about the plumbing is the noise this lane exists to avoid.
 *
 * ## An answer is addressed to ONE conversation ({@link WAKE_KIND_ANSWER}, 2026-10-23)
 *
 * A late answer to a durable `ask` rode this queue as an ordinary wake-up, and the per-agent design sent it
 * somewhere other than the session that asked, in two ways. The sibling lane typed it into whatever other
 * run of that agent was live, and coalescing merged it with other pending wake-ups and then delivered the
 * whole batch to ONE of their transcripts, the newest. The result was an answer like "apply the hotfix"
 * arriving in a run that never asked the question, which takes it as an instruction.
 *
 * So an `answer` wake-up is pinned. It is batched only with other answers to the SAME transcript, never
 * with pokes, and it reaches its own live pane or resumes its own transcript, never a sibling. Its batches
 * are delivered first, and a batch that resumes still ends the pass, so the agent still gets at most one
 * new claude per delivery.
 */
import { newId } from '../id';
import { AgentOS } from '../kernel';
import { Db } from '../state/db';
import { TerminalManager } from '../terminal';

/** How many delivery attempts before a wake-up is given up on (and surfaced to a human). */
export const MAX_ATTEMPTS = 5;
/** How old a pending wake-up may get before it expires, whatever its attempt count. */
export const MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Most agents woken in one sweep — bounds a backlog's blast radius on any single tick. */
export const MAX_AGENTS_PER_SWEEP = 10;
/**
 * The wake class that is NOT worth spawning a claude for: a delegate finished and nobody is stuck (see the
 * module header). Injects like any other wake-up; refuses only the resume lane.
 */
export const WAKE_KIND_DONE = 'poke-done';
/**
 * A human's (or a deadline default's) answer to a durable question, addressed to the conversation that
 * asked it. Pinned to its transcript: never coalesced with other wake-ups, never injected into a sibling
 * (see the module header).
 */
export const WAKE_KIND_ANSWER = 'answer';

export interface WakeupInput {
  /** Caller agent id (bare, no `agent:` prefix). */
  agent: string;
  /** The caller's pinned claude transcript — the resume target of last resort. */
  transcript: string;
  /** Member the run acts as (identity passthrough from the hand-off). */
  runAs?: string;
  /** The message the agent will read. Must stand on its own: a sibling session has no shared context. */
  message: string;
  /** What woke it — a task id today. `(agent, source, kind)` is the dedupe key. */
  source: string;
  /**
   * Wake-up class. Also the resume lane's admission test: {@link WAKE_KIND_DONE} injects but never spawns
   * (see the module header); `poke-blocked` / `poke-stranded` / anything else keeps the full ladder.
   */
  kind?: string;
  /** Session title for the resume lane. */
  title?: string;
}

export type WakeupDelivery =
  | { ok: true; sessionId: string; tmux: string; via: 'inject' | 'inject-sibling' | 'resume' }
  | { ok: false; reason: string; queued: boolean };

interface Row {
  id: string;
  agent: string;
  source: string;
  kind: string;
  transcript: string;
  run_as: string | null;
  title: string | null;
  message: string;
  attempts: number;
  created_at: number;
}

export class WakeupQueue {
  constructor(private os: AgentOS, private tm: TerminalManager, private db: Db) {}

  /**
   * Record a wake-up and try to deliver it right now. Re-enqueuing the same `(agent, source, kind)` while
   * one is still pending REPLACES its message rather than stacking a second — a delegate that flips
   * done→blocked→done should wake its caller once, with the latest truth.
   */
  enqueue(input: WakeupInput, opts: { budget?: number } = {}): WakeupDelivery {
    const agent = input.agent.startsWith('agent:') ? input.agent.slice('agent:'.length) : input.agent;
    if (!this.os.agents.has(agent)) return { ok: false, reason: `unknown caller agent: ${agent}`, queued: false };
    if (!input.transcript) return { ok: false, reason: 'no caller transcript to resume', queued: false };
    const kind = input.kind ?? 'poke';
    const now = Date.now();
    const existing = this.db
      .prepare("SELECT id FROM agent_wakeups WHERE agent = ? AND source = ? AND kind = ? AND status = 'pending'")
      .get<{ id: string }>(agent, input.source, kind);
    const id = existing?.id ?? newId('wakeup');
    if (existing) {
      this.db
        .prepare('UPDATE agent_wakeups SET message = ?, title = ?, transcript = ?, run_as = ?, updated_at = ? WHERE id = ?')
        .run(input.message, input.title ?? null, input.transcript, input.runAs ?? null, now, id);
    } else {
      this.db
        .prepare(`INSERT INTO agent_wakeups (id, tenant, agent, source, kind, transcript, run_as, title, message, status, attempts, created_at, updated_at)
                  VALUES (?,?,?,?,?,?,?,?,?,'pending',0,?,?)`)
        .run(id, this.os.tenant, agent, input.source, kind, input.transcript, input.runAs ?? null, input.title ?? null, input.message, now, now);
    }
    return this.deliver(agent, { ...opts, forRow: id });
  }

  /** Has a human PAUSED the session that owns this transcript? The resume lane's veto — see its use
   *  below. Matches on the pinned claude id, which is what `--resume` would reopen; a transcript with no
   *  paused session (the ordinary case) costs one indexed lookup. */
  private pausedTranscript(claudeSessionId: string): boolean {
    return this.db
      .prepare("SELECT 1 FROM term_sessions WHERE claude_session_id = ? AND status = 'paused' LIMIT 1")
      .get(claudeSessionId) != null;
  }

  /**
   * Deliver every pending wake-up for ONE agent. Answers go first, one batch per transcript they are
   * pinned to; everything else is coalesced into one batch after them. A batch that RESUMES ends the
   * pass, so the agent still gets at most one new claude per call and the rest wait for the next tick.
   * Undelivered work stays pending (attempts bumped) — never dropped, never doubled.
   *
   * Returns the outcome for the batch holding `forRow` (enqueue's own wake-up) when given, else the
   * last batch attempted.
   */
  deliver(agentId: string, opts: { budget?: number; forRow?: string } = {}): WakeupDelivery {
    const pending = this.pending(agentId);
    if (!pending.length) return { ok: false, reason: 'nothing pending', queued: false };
    let mine: WakeupDelivery | undefined;
    let last: WakeupDelivery = { ok: false, reason: 'nothing pending', queued: false };
    for (const batch of this.batches(pending)) {
      last = this.deliverBatch(agentId, batch.rows, { budget: opts.budget, pinned: batch.pinned });
      if (opts.forRow && batch.rows.some((r) => r.id === opts.forRow)) mine = last;
      if (last.ok && last.via === 'resume') break;
    }
    if (opts.forRow && !mine) return { ok: false, reason: 'another wake-up for this agent resumed first — queued for the next tick', queued: true };
    return mine ?? last;
  }

  /** When the newest hand-off in this batch was made — the source task's creation time. A caller whose
   *  last `report` is OLDER than this dispatched the work after reporting, so it is still waiting on it
   *  (see `deliverBatch`). 0 when no source is a task we know: then any report counts, as before. */
  private dispatchedAt(pending: Row[]): number {
    let at = 0;
    for (const p of pending) {
      const t = this.db.prepare('SELECT created_at FROM tasks WHERE id = ?').get<{ created_at: number }>(p.source)?.created_at;
      if (t) at = Math.max(at, t);
    }
    return at;
  }

  /** Split an agent's pending wake-ups into delivery batches: one PINNED batch per transcript that has
   *  answers waiting, then every other wake-up together. Answers never coalesce with anything addressed
   *  elsewhere (see "An answer is addressed to ONE conversation" in the module header). */
  private batches(pending: Row[]): Array<{ rows: Row[]; pinned: boolean }> {
    const answers = new Map<string, Row[]>();
    const rest: Row[] = [];
    for (const r of pending) {
      if (r.kind !== WAKE_KIND_ANSWER) { rest.push(r); continue; }
      const group = answers.get(r.transcript);
      if (group) group.push(r); else answers.set(r.transcript, [r]);
    }
    const out = [...answers.values()].map((rows) => ({ rows, pinned: true }));
    if (rest.length) out.push({ rows: rest, pinned: false });
    return out;
  }

  /**
   * Deliver ONE batch, coalesced, down the highest-priority reachable lane. A `pinned` batch may only
   * reach its own transcript: its own live pane, else a resume of it. It never takes the sibling lane.
   */
  private deliverBatch(agentId: string, pending: Row[], opts: { budget?: number; pinned: boolean }): WakeupDelivery {
    const newest = pending[pending.length - 1];
    const message = this.coalesce(pending);
    const principal = newest.run_as ? `member:${newest.run_as}` : 'system';
    // Does this batch justify a claude if nothing is live? Only if at least ONE wake-up is somebody being
    // stuck. Good news alone rides the inject lanes or not at all — the news is already in the task and
    // the human already has the card. A mixed batch resumes and carries the completions along for free.
    const doneOnly = pending.every((p) => p.kind === WAKE_KIND_DONE);

    // Lane 1 + 2 — a live pane. Prefer one bound to a pending wake-up's own transcript (the caller
    // continues its own plan); otherwise any live session of this agent. Liveness is `reachable` (the
    // PANE), never the row's `status`: a session that called `report` still has the REPL we type into.
    const transcripts = new Set(pending.map((p) => p.transcript));
    const live = this.db
      .prepare('SELECT id, tmux, claude_session_id AS cs, run_as AS runAs FROM term_sessions WHERE agent = ? ORDER BY created_at DESC LIMIT 50')
      .all<{ id: string; tmux: string; cs: string | null; runAs: string | null }>(agentId)
      .filter((r) => this.tm.reachable(r.id));
    // A run that has REPORTED is finished — it said so. Its pane is still reachable (that is the whole
    // point of the attachable lane), which made it look like a free delivery target, and 55% of injects
    // measured on live globex landed in one. For GOOD NEWS that is a resurrection in place: the same
    // thing `dropDone` already refuses to spawn a claude for, done to a run that merely hasn't been torn
    // down yet. It is not free either — an injected session ran 78 API calls against 42, at 381k context
    // per call against 277k, costing 93% more per run, because the message lands in a transcript that
    // then keeps growing. So a done-only batch treats a finished run as no target at all, and every
    // batch prefers a still-working session over a finished one.
    //
    // "Finished" is measured against THIS hand-off, though. A run that dispatched the work AFTER its last
    // `report` is plainly still waiting for it — it reported once early in a long human-driven session and
    // kept going. globex, 2026-10: one engineer conversation handed QA off 28 times after an early report,
    // 26 of the results were dropped here as `done-no-own-pane`, and the human typed "did QA complete?" 75
    // times. Fleet-wide that was 206 dropped completions in 30 days whose caller was an interactive
    // session. So a run counts as finished only when its last report POSTDATES the hand-off, and never
    // while a person is attached to its terminal.
    const dispatchedAt = this.dispatchedAt(pending);
    const finished = new Set<string>(
      live.length
        ? this.db
            .prepare(`SELECT run_id, MAX(ts) AS at FROM audit_events WHERE type = 'session.reported' AND run_id IN (${live.map(() => '?').join(',')}) GROUP BY run_id`)
            .all<{ run_id: string; at: number }>(...live.map((r) => r.id))
            .filter((r) => r.at > dispatchedAt && !this.tm.humanAttached(r.run_id))
            .map((r) => r.run_id)
        : [],
    );
    // Ordering, not exclusion, for anything that isn't good news: when somebody is STUCK, injecting into a
    // finished-but-live pane still beats spending a resume — it just goes to the bottom of the list.
    const pool = live.filter((r) => !finished.has(r.id));
    if (!doneOnly) pool.push(...live.filter((r) => finished.has(r.id)));
    const own = pool.find((r) => r.cs && transcripts.has(r.cs));
    // The SIBLING lane is not the caller — it is the same agent in a different conversation, and that
    // difference is the whole bug (see "A sibling is a different conversation" in the module header). It
    // is offered a wake-up only when there is something for it to DO (never good news alone) and only
    // when speaking there cannot put one person's work in front of another: same run-as identity, and no
    // outward thread/DM binding of its own to answer into.
    const dest = own ?? (doneOnly || opts.pinned ? undefined : pool.find((r) => this.acceptsSibling(r, pending)));
    if (dest) {
      const via = own ? 'inject' : 'inject-sibling';
      const injected = this.tm.injectToSession(dest.id, message, true, principal);
      this.audit(dest.id, agentId, pending, { via, ok: injected.ok, principal });
      if (injected.ok) {
        this.settle(pending, 'delivered', via, dest.id);
        return { ok: true, sessionId: dest.id, tmux: dest.tmux, via };
      }
      this.bump(pending);
      // A wedged pane on the wake-up's OWN transcript is a dead end — that conversation can only be
      // continued by resuming it, so end the wedged run first (exactly as `chatSend` does) and fall
      // through. A wedged SIBLING is someone else's live work: leave it alone and retry next tick.
      if (!own) return { ok: false, reason: 'sibling session did not accept the wake-up — queued for retry', queued: true };
      // …unless a resume was never on the table: killing a wedged run only to drop the news would cost
      // the run and deliver nothing. Leave it alone and settle.
      if (doneOnly) return this.dropDone(agentId, pending, 'done-wedged-caller');
      this.tm.stopSession(dest.id, 'system');
    }

    // Lane 3 — nothing this batch may speak into. Resume the transcript in a fresh `poke:` run. One
    // session for ALL pending wake-ups: they were coalesced above, so N completions cost one claude, not N.
    if (doneOnly) return this.dropDone(agentId, pending, live.length ? 'done-no-own-pane' : 'done-cold-caller');
    // …unless a human PAUSED the conversation this lane would resume. Lanes 1 and 2 can't reach a paused
    // run (`reachable` refuses it), but this one doesn't type into a session — it starts a fresh claude on
    // the transcript, which is precisely the pause being undone by a delegate finishing its work. Keep the
    // wake-up PENDING rather than dropping it: resuming the session is what should deliver it, so the news
    // is waiting in the queue the moment somebody presses Resume.
    if (this.pausedTranscript(newest.transcript)) {
      this.bump(pending);
      return { ok: false, reason: 'the caller session is paused — queued until it is resumed', queued: true };
    }
    if (opts.budget !== undefined && opts.budget <= 0) {
      this.bump(pending);
      return { ok: false, reason: 'at the concurrency cap — queued for the next tick', queued: true };
    }
    const s = this.tm.createSession(
      agentId,
      newest.title ?? `Poke ← ${newest.source}`,
      message,
      `poke:${newest.source}`,
      true,
      undefined,
      undefined,
      newest.run_as ?? undefined,
      newest.transcript,
    );
    this.audit(s.id, agentId, pending, { via: 'resume', ok: true, principal });
    this.settle(pending, 'delivered', 'resume', s.id);
    return { ok: true, sessionId: s.id, tmux: s.tmux, via: 'resume' };
  }

  /**
   * The scheduler pass: retry every agent with pending wake-ups, and expire the ones that have run out of
   * road. `budget` is the whole-box concurrency headroom — the resume lane spends it, the inject lanes
   * don't. Returns how many resume sessions were spawned so the tick can debit its own budget.
   */
  sweep(budget: number = Infinity): number {
    let spawned = 0;
    try {
      this.expire();
      const agents = this.db
        .prepare("SELECT DISTINCT agent FROM agent_wakeups WHERE status = 'pending' ORDER BY agent LIMIT ?")
        .all<{ agent: string }>(MAX_AGENTS_PER_SWEEP)
        .map((r) => r.agent);
      for (const agent of agents) {
        const r = this.deliver(agent, { budget: budget - spawned });
        if (r.ok && r.via === 'resume') spawned++;
      }
    } catch {
      // never let the wake queue take down the automation scheduler
    }
    return spawned;
  }

  /** Pending wake-ups for an agent, oldest first. */
  pending(agentId: string): Row[] {
    return this.db
      .prepare("SELECT id, agent, source, kind, transcript, run_as, title, message, attempts, created_at FROM agent_wakeups WHERE agent = ? AND status = 'pending' ORDER BY created_at ASC")
      .all<Row>(agentId);
  }

  /**
   * One message from N wake-ups. A single wake reads exactly as it always did (no wrapper, so an agent's
   * prompt-matching on "Really done" keeps working); several get a header that says how many, because an
   * agent woken with three results must not act on only the first.
   */
  private coalesce(rows: Row[]): string {
    if (rows.length === 1) return rows[0].message;
    if (rows.every((r) => r.kind === WAKE_KIND_ANSWER)) {
      return `${rows.length} things you were waiting on have come in (answers, decisions, waits) — all of them, in order:\n\n` +
        rows.map((r, i) => `— ${i + 1} of ${rows.length} —\n${r.message}`).join('\n\n');
    }
    return `You have ${rows.length} updates waiting on work you handed off — all of them, in order:\n\n` +
      rows.map((r, i) => `— ${i + 1} of ${rows.length} —\n${r.message}`).join('\n\n') +
      `\n\nHandle every one of them before you pick your own work back up.`;
  }

  /**
   * Settle a batch of pure `poke-done` wake-ups that found no live pane. Not a failure and not a retry —
   * a DECISION, so the row closes `dropped` rather than sitting pending until it expires into an inbox
   * card. (Expiry means "we could not reach the caller and someone should know"; this means "there was
   * nothing here worth reaching it for".) Audited so the count is visible next to the pokes that did fire.
   */
  private dropDone(agentId: string, rows: Row[], reason: string = 'done-cold-caller'): WakeupDelivery {
    this.settle(rows, 'dropped', 'none', null);
    // Leave the trace on the TASK. A drop is a decision, but from the board it is indistinguishable from
    // a poke that got lost — which is how this lane was read as a bug for weeks. One `status` line, no
    // card and no DM: the owner already has the `task.notified` DM for the completion itself, and a
    // second ping about the plumbing is the noise this whole lane exists to avoid.
    for (const r of rows) {
      try {
        if (this.os.tasks.get(r.source)) this.os.tasks.markWakeDropped(r.source, agentId);
      } catch {
        // the audit event below is the record; the task line is the courtesy
      }
    }
    this.os.audit.append({
      ts: Date.now(),
      runId: '-',
      tenant: this.os.tenant,
      principal: 'system',
      type: 'agent.poke.skipped',
      data: {
        caller: agentId,
        source: rows[rows.length - 1].source,
        sources: rows.length > 1 ? rows.map((r) => r.source) : undefined,
        reason,
        kind: WAKE_KIND_DONE,
      },
    });
    return { ok: false, reason: 'caller is cold and the hand-off is done — the result stands in the task', queued: false };
  }

  /**
   * May this batch be typed into a live session that is NOT its own transcript?
   *
   * Two conditions, both about WHO ends up reading the answer rather than about liveness:
   *
   *  - **same run-as.** A sibling run acts as a different member often enough to matter (64 of 251
   *    sibling injects on live globex over 30 days), and injecting there puts one person's task body,
   *    title and result inside a run accountable to somebody else.
   *  - **no outward binding.** A session bound to a Slack/Discord/Telegram/ClickUp thread or a DM has a
   *    conversation it answers into. Anything typed there is liable to be replied to THAT audience — the
   *    "sent the result back to the wrong caller" report. Its own transcript may be chat-bound (that is
   *    the caller's own conversation); a sibling's may not.
   *
   * A mixed batch is held to the strictest reading: one identity across every pending row, or no sibling.
   */
  private acceptsSibling(dest: { id: string; runAs: string | null }, pending: Row[]): boolean {
    const owners = new Set(pending.map((p) => p.run_as ?? ''));
    if (owners.size !== 1) return false;
    if ((dest.runAs ?? '') !== [...owners][0]) return false;
    return !this.boundToConversation(dest.id);
  }

  /** Does this session answer into an outward thread or DM of its own? One query over every binding table
   *  the chat lanes write (`terminal.ts` binds each on ingress; `session_dms` on an outbound DM). */
  private boundToConversation(sessionId: string): boolean {
    const row = this.db
      .prepare(`SELECT 1 AS x FROM slack_threads WHERE session_id = ?
                UNION ALL SELECT 1 FROM discord_threads WHERE session_id = ?
                UNION ALL SELECT 1 FROM telegram_threads WHERE session_id = ?
                UNION ALL SELECT 1 FROM clickup_threads WHERE session_id = ?
                UNION ALL SELECT 1 FROM session_dms WHERE session_id = ?
                LIMIT 1`)
      .get<{ x: number }>(sessionId, sessionId, sessionId, sessionId, sessionId);
    return !!row;
  }

  private settle(rows: Row[], status: 'delivered' | 'expired' | 'dropped', via: string, sessionId: string | null): void {
    const now = Date.now();
    for (const r of rows) {
      this.db
        .prepare('UPDATE agent_wakeups SET status = ?, delivered_via = ?, delivered_session = ?, updated_at = ? WHERE id = ?')
        .run(status, via, sessionId, now, r.id);
    }
  }

  private bump(rows: Row[]): void {
    const now = Date.now();
    for (const r of rows) this.db.prepare('UPDATE agent_wakeups SET attempts = attempts + 1, updated_at = ? WHERE id = ?').run(now, r.id);
  }

  /**
   * Give up on wake-ups that have exhausted their attempts or aged out — and TELL SOMEONE. A queue whose
   * failure mode is a silent row is the same silence this whole plane was built to end, so each one posts
   * an inbox card to the run's owner with the message that never landed.
   */
  private expire(): void {
    const cutoff = Date.now() - MAX_AGE_MS;
    const dead = this.db
      .prepare("SELECT id, agent, source, kind, transcript, run_as, title, message, attempts, created_at FROM agent_wakeups WHERE status = 'pending' AND (attempts >= ? OR created_at < ?)")
      .all<Row>(MAX_ATTEMPTS, cutoff);
    for (const r of dead) {
      this.settle([r], 'expired', 'none', null);
      this.os.audit.append({
        ts: Date.now(),
        runId: '-',
        tenant: this.os.tenant,
        principal: 'system',
        type: 'agent.wakeup.expired',
        data: { agent: r.agent, source: r.source, kind: r.kind, attempts: r.attempts },
      });
      try {
        this.tm.postWakeupExpired(r.agent, r.source, r.run_as ?? null, r.message);
      } catch {
        // the card is the courtesy; the audit event above is the record
      }
    }
  }

  private audit(runId: string, agent: string, rows: Row[], d: { via: string; ok: boolean; principal: string }): void {
    this.os.audit.append({
      ts: Date.now(),
      runId,
      tenant: this.os.tenant,
      principal: d.principal,
      // Unchanged event type: `agent.poked` is what every dashboard, doc and test in the fleet reads.
      type: 'agent.poked',
      data: {
        caller: agent,
        source: rows[rows.length - 1].source,
        sources: rows.length > 1 ? rows.map((r) => r.source) : undefined,
        runAs: rows[rows.length - 1].run_as ?? null,
        via: d.via,
        transcript: rows[rows.length - 1].transcript,
        ok: d.ok,
      },
    });
  }
}
