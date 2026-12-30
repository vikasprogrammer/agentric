/**
 * **Derived run outcome** — Step 1 of `docs/insights-revisit.md`.
 *
 * Everything Insights ever claimed rested on one number the agent wrote about itself. On live northwind
 * that number had no variance and a large hole: **one** reported failure in 329 reports lifetime, and
 * ~40% of terminated runs never called `report` at all. So "success rate" measured whether `report()` was
 * called. Step 0 deleted every channel that broadcast it; this module is the replacement it has to earn.
 *
 * The rules below read only **facts the OS observed itself** — the process crashed, the run made no tool
 * calls, a task closed while this run held it, another run had to pick the same task up afterwards. The
 * agent's own `report` is kept as ONE input among several, never the only one, and a human's 👍/👎
 * outranks everything (it is the only ground truth in the system, and covers 1 run in 512 — which is
 * exactly why it can't be the metric).
 *
 * Two framing choices matter as much as the rules:
 *
 *  - **The unit is a conversation, not a run.** A `poke:`/resume run continues an existing transcript, so
 *    scoring each row separately counts one piece of work several times (the same folding `sessionChain`
 *    does — runs group by `claude_session_id`).
 *  - **Not everything is scorable.** A human who spawns an interactive session and closes it hasn't
 *    produced a failure; they walked away. Those fold to `abandoned` and leave the denominator entirely,
 *    rather than quietly counting as not-success the way the old rate did (45 of 443 conversations on the
 *    live 30-day corpus).
 *
 * **Pure, and evaluated as-of `now`.** Nothing is written or stamped: a task that reopens tomorrow should
 * change yesterday's verdict, and freezing a snapshot at teardown would lock in an answer taken before the
 * evidence existed. Callers that need stability must pass an explicit window.
 *
 * Live 30-day corpus at the time of writing (443 conversations): 259 success · 48 noop · 41 partial ·
 * 10 failure · 5 incomplete · 45 abandoned (unscored) · **35 unknown = 8.8% of the 398 scorable**, against
 * 40% before. Non-success is 26% where the self-report claimed 0.3% — the point of the exercise is that
 * the number can now MOVE.
 */
import fs from 'node:fs';

import type { AgentOS } from '../kernel';
import { findTranscript } from './conversation';

const DAY = 24 * 3_600_000;

/**
 * Names the rules below. Bump it whenever a rule changes what a run is scored, and say why here: the
 * scorecard (`scorecard.ts`) re-scores all of history with the current rules, so a bump re-draws every
 * agent's line, and this is how a reader can tell a scorer change from an agent change.
 *
 *  1 — the rules as first shipped (insights-revisit Step 1/1b).
 *  2 — `died-early` needs the run to have NOT reported (193 fast, reporting, successful runs in six weeks
 *      on one tenant were scored deaths), and `retro:` runs are no longer scored as the agent's work.
 *  3 — a crash or a stop no longer overrides what the run itself recorded: `crashed` needs no report and
 *      no task close of its own, and a run's OWN `task.completed` audit outranks `stopped`. Round-4 blind
 *      labels (scripts/outcome-labels-4.json): 3 of 3 `crashed` and the 1 `stopped-midway` were finished
 *      work — each had closed its task hours or days before a server restart killed its pane.
 *  4 — `waiting` is its own verdict, outside the success rate: the run did its part and the rest depends on
 *      a person, another agent or a set time. About three in four `partial` reports across three tenants
 *      (2026-12) were this, so an agent whose owner is slow to answer scored like one that does half a job.
 *      A `partial` whose own summary says so is read the same way ({@link saysWaiting}), or history would
 *      keep the old meaning and every agent would seem to improve on the day this shipped.
 */
export const SCORER_VERSION = 4;

/** Ordered loosely worst→best; `abandoned` is outside the ordering (it leaves the denominator). */
export type RunVerdict = 'success' | 'waiting' | 'partial' | 'incomplete' | 'noop' | 'failure' | 'abandoned' | 'unknown';

/** Which observed fact decided the verdict. Carried everywhere so a number can always be traced back to
 *  the evidence that produced it — the thing the old success rate could not do. */
export type OutcomeBasis =
  | 'human-rating'      // a person pressed 👍/👎 — ground truth, outranks all
  | 'crashed'           // the pane/process died: infra failure, not a judgement of the work
  | 'died-early'        // an unattended run that "finished" in seconds — it never got going
  | 'no-tool-calls'     // the run took a turn and called nothing: it did no work at all
  | 'reported'          // the agent's own `report` outcome
  | 'stopped-midway'    // a person killed an unattended run while it was working
  | 'task-completed'    // a task closed while this run held it
  | 'task-retried'      // another run had to pick the same task up after this one ended
  | 'human-session'     // a person's own interactive session — the OS has no verdict on it
  // ── read from the transcript, only for runs the fields above can't decide (Step 1b) ──
  | 'runtime-death'     // the transcript ends in a quota / auth error: the runtime killed the run
  | 'interrupted'       // a person interrupted the turn mid-flight
  | 'finished-clean'    // ended with a substantive closing message and no error: the turn landed
  | 'no-evidence';      // nothing observable said anything: honestly unknown

export interface RunOutcome {
  runId: string;
  convoId: string;         // claude_session_id when present — the transcript this run belongs to
  agent: string;
  verdict: RunVerdict;
  basis: OutcomeBasis;
  at: number;              // run start
  taskId?: string;
  /** What started it, as a grouping key: `automation:<id>`, or `task` / `poke` / `goal` / `human` / the
   *  provenance prefix. The scorecard compares like with like inside these groups. */
  trigger: string;
}

export interface ConversationOutcome {
  convoId: string;
  agent: string;
  verdict: RunVerdict;
  basis: OutcomeBasis;
  runs: number;
  at: number;              // first run's start
  /** The first run's trigger: what the conversation was started for. */
  trigger: string;
}

export interface OutcomeSummary {
  /** Conversations with a verdict we can defend — excludes `abandoned` and `waiting`. The denominator. */
  scorable: number;
  success: number;
  partial: number;
  incomplete: number;
  noop: number;
  failure: number;
  /** Excluded from `scorable`: a human walked away from their own interactive session. */
  abandoned: number;
  /** Excluded from `scorable`: its part is done and someone else has the next move, so there is no result yet. */
  waiting: number;
  /** Scorable but undecidable — the honest residual. */
  unknown: number;
  /** success / scorable, or null below `minSample`. Never derived from a denominator that includes
   *  `abandoned`, and never reported without `unknown` beside it. */
  successRate: number | null;
  /** Share of scorable conversations we could not decide. A rate is meaningless if this is large — the
   *  precise failure of the metric this module replaces. */
  unknownShare: number | null;
}

/** Below this many scorable conversations, `successRate` stays null — a rate needs a sample (the standing
 *  lesson from the 2026-07-31 approval-friction correction, applied up front this time). */
export const MIN_SAMPLE = 10;

interface Row {
  id: string; agent: string; status: string; spawned_by: string | null; claude_session_id: string | null;
  rating: string | null; outcome: string | null; tool_calls: number | null; active_ms: number | null;
  created_at: number; ended: number;
}

/**
 * An unattended run that terminated in under this much working time never got going. Not a guess — on the
 * live 30-day corpus, unattended runs split cleanly by wall-clock:
 *
 *     2m+       67 runs, 64 reported an outcome  (96%)
 *     30–120s   50 runs, 42 reported             (84%)
 *     <30s      44 runs,  0 reported             ( 0%)
 *
 * Nothing under 30 seconds has EVER reported. Reading the transcripts explains why: they die on the first
 * API call — `You've hit your weekly limit`, `401 OAuth access token has expired` — which is this fleet's
 * single most common real failure (see the weekly-limit zombie sessions we've chased repeatedly) and is
 * structurally invisible to the agent, since the agent is what stopped existing. The blind labels caught
 * four of these; the first version of these rules scored them `unknown` or `noop`.
 *
 * Two guards, both bought with a wrong answer:
 *  - **Automation runs only.** The statistic above is over `automation:`-spawned runs. Applied to every
 *    unattended run it mislabelled a poke-test ping, an engineer smoke test and a stand-down — task runs
 *    that legitimately finish in seconds — as failures.
 *  - **It must have called something.** A run that died mid-flight had started working; one that called
 *    nothing just answered and stopped (an agent replying "looks like a test message"). Zero tool calls
 *    falls through to `noop`, which is what it is.
 */
const DIED_EARLY_MS = 30_000;

/**
 * **The transcript layer** (Step 1b). Round 2 of the falsifier scored 52% out of sample against a 43%
 * always-success baseline, and 8 of its 11 errors came from two blind spots the session row cannot see:
 * runs the runtime killed (scored `noop`, because a run that dies on its first API call also makes no tool
 * calls) and runs that finished properly but never called `report` (scored `unknown`). Both are legible in
 * the transcript in one line, so this reads it — but only for the runs the observed fields could not
 * already decide, which is ~50 of 477 conversations on the live corpus.
 *
 * What the corpus says, scanning every transcript by current basis:
 *
 *     died-early     17 of 19 carry an auth/quota signature   (the rule was right about what it found)
 *     no-tool-calls  11 of 30 carry one                       (scored `noop`; they are deaths)
 *     no-evidence     0 of 22 carry one — and all 22 end with a 600–3300 char closing summary
 *
 * The last line is the useful surprise: there were no silent runs in the residual at all. Every one of
 * them finished, wrote a real hand-off, and simply never called `report`. That is a success the OS was
 * throwing away, not an unknown.
 *
 * Signatures are matched against the transcript TAIL only — a run that recovered from a rate limit
 * mid-way and carried on must not be called dead because the phrase appears somewhere in its history.
 */
/** The two death classes behave differently downstream and must not be merged: a usage limit means the
 *  credentials are FINE and exhausted (park the account, it self-heals at the reset), while an auth
 *  failure means the token is bad and will never recover on its own (drop the account until a human
 *  replaces it). `src/terminal.ts` already encodes exactly this split — this is the same judgement made
 *  from the durable source. */
export type DeathKind = 'usage' | 'auth';
const RUNTIME_DEATH: [RegExp, DeathKind][] = [
  [/hit your weekly limit/i, 'usage'],
  [/hit your session limit/i, 'usage'],
  [/Credit balance is too low/i, 'usage'],
  [/usage limit reached/i, 'usage'],
  [/OAuth access token has expired/i, 'auth'],
  [/Please run \/login/i, 'auth'],
  [/invalid bearer token/i, 'auth'],
];
const INTERRUPTED = /Request interrupted by user/i;
/** Tail window. Big enough to hold a closing summary (the longest seen is ~3.3KB), small enough that an
 *  error the run recovered from ten turns ago is out of frame. */
const TAIL_BYTES = 8_000;
/** A closing message shorter than this isn't a hand-off — it's an acknowledgement or a stub. */
const SUBSTANTIVE_CHARS = 200;
/** Wider window for the structured API error, which is parsed per record, so a longer look back cannot
 *  pick up stray prose. */
const ERROR_TAIL_BYTES = 64_000;

/** What the transcript says about how a run ended. `undefined` when there is no transcript to read. */
export interface TranscriptEnd {
  died: boolean;
  /** Which kind of death, when one was found — `usage` parks the account, `auth` retires it. */
  deathKind?: DeathKind;
  /** Set only when the LAST assistant record is an error the runtime wrote itself (`isApiErrorMessage`),
   *  never from an agent's own words. `died` matches text and is fine for scoring; anything that acts on
   *  an account must use this. */
  apiError?: { kind?: DeathKind; text: string; at?: number };
  interrupted: boolean;
  closingChars: number;
  /** When this transcript file was last written. A run is only described by evidence written DURING it —
   *  a copy of the same conversation left behind in another credential dir by an earlier run is stale, and
   *  acting on it retires the wrong account (see `findTranscript`). Callers that attribute blame compare
   *  this against the run's own start. */
  mtimeMs: number;
}

/** The runtime's own error, when that is the last thing the assistant side of the transcript says. Any
 *  later assistant record (text or a tool call) means the run got past it. */
function closingApiError(tail: string): TranscriptEnd['apiError'] {
  let last: TranscriptEnd['apiError'];
  for (const line of tail.split('\n')) {
    try {
      const j = JSON.parse(line) as { isApiErrorMessage?: boolean; error?: unknown; timestamp?: string; message?: { role?: string; content?: unknown } };
      if (j.message?.role !== 'assistant') continue;
      if (j.isApiErrorMessage !== true) { last = undefined; continue; }
      const c = j.message.content;
      const text = Array.isArray(c) ? (c as { text?: string }[]).map((x) => x.text ?? '').join(' ').trim() : String(c ?? '');
      const known = RUNTIME_DEATH.filter(([re]) => re.test(text)).map(([, k]) => k);
      const kind: DeathKind | undefined = j.error === 'authentication_failed' || known.includes('auth') ? 'auth'
        : known.includes('usage') || /\bhit your .{0,20}limit\b/i.test(text) ? 'usage' : undefined;
      const at = Date.parse(j.timestamp ?? '');
      last = { text, ...(kind ? { kind } : {}), ...(Number.isFinite(at) ? { at } : {}) };
    } catch { /* partial or non-message line */ }
  }
  return last;
}

/** Read the tail of a conversation's transcript. Never throws: a missing or unreadable transcript is a
 *  normal case (95% coverage on the live box, and none on a machine that didn't run the agent). */
export function readTranscriptEnd(convoId: string, find = findTranscript): TranscriptEnd | undefined {
  const p = find(convoId);
  if (!p) return undefined;
  let tail: string;
  let wide: string;
  let mtimeMs = 0;
  try {
    const fd = fs.openSync(p, 'r');
    try {
      const st = fs.fstatSync(fd);
      const size = st.size;
      mtimeMs = st.mtimeMs;
      const len = Math.min(size, ERROR_TAIL_BYTES);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      wide = buf.toString('utf8');
      tail = buf.subarray(Math.max(0, len - TAIL_BYTES)).toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch { return undefined; }

  // The closing assistant text, for "did it end with a real hand-off". Lines are JSONL; the tail may start
  // mid-line, so a parse failure is expected and skipped rather than treated as absence.
  let closing = '';
  for (const line of tail.split('\n')) {
    try {
      const j = JSON.parse(line) as { message?: { role?: string; content?: unknown } };
      if (j.message?.role !== 'assistant') continue;
      const c = j.message.content;
      const text = Array.isArray(c)
        ? (c as { type?: string; text?: string }[]).filter((x) => x.type === 'text').map((x) => x.text ?? '').join(' ')
        : String(c ?? '');
      if (text.trim()) closing = text.trim();
    } catch { /* partial or non-message line */ }
  }
  // Auth wins a tie: the two banners can appear together ("Please run /login · API Error: 401 …"), and a
  // bad token must not be parked as if it were merely exhausted — parking self-heals at a reset that will
  // never fix it, and the account silently returns to the pool still broken.
  const hits = RUNTIME_DEATH.filter(([re]) => re.test(tail)).map(([, k]) => k);
  const deathKind = hits.includes('auth') ? 'auth' : hits[0];
  const apiError = closingApiError(wide);
  return {
    died: hits.length > 0,
    ...(deathKind ? { deathKind } : {}),
    ...(apiError ? { apiError } : {}),
    interrupted: INTERRUPTED.test(tail),
    closingChars: closing.length,
    mtimeMs,
  };
}

/** A run spawned by chat is conversational Q&A — it answers a person and rarely `report`s, so it is not
 *  work with an outcome. Matches the exclusion `insights.ts` and `measurement.ts` already apply. */
function isChat(spawnedBy: string | null): boolean {
  return (spawnedBy ?? '').startsWith('chat:');
}

/** A person (member id or email) spawned this, as opposed to an automation / task / poke / goal. */
function isHumanSpawned(spawnedBy: string | null): boolean {
  const s = spawnedBy ?? '';
  return s.startsWith('m_') || s.includes('@');
}

/** A retro is the agent reviewing its own day, not doing its job: scoring it would let the review of a bad
 *  day improve the day's numbers. `retro.ts` already left them out of its own packs. */
function isRetro(spawnedBy: string | null): boolean {
  return (spawnedBy ?? '').startsWith('retro:');
}

/** The grouping key for "the same kind of work": each automation on its own (one automation is one job),
 *  everything else by provenance kind. */
export function triggerOf(spawnedBy: string | null): string {
  const s = spawnedBy ?? '';
  if (s.startsWith('automation:')) return s.split(':').slice(0, 2).join(':');
  if (isHumanSpawned(s)) return 'human';
  const kind = s.split(':')[0];
  return kind || 'other';
}

/** The task a run was dispatched for, if any. `task:<id>` is a first attempt, `poke:<id>` a resume. */
function taskIdOf(spawnedBy: string | null): string | undefined {
  const s = spawnedBy ?? '';
  if (s.startsWith('task:')) return s.slice(5);
  if (s.startsWith('poke:')) return s.slice(5);
  return undefined;
}

/** "waiting on Priya", "blocked on the owner's OK", "needs a human to merge", "held for approval". */
const WAITING_SAID = new RegExp([
  "\\b(?:wait(?:s|ing)?|awaits?|awaiting|held|holding|paused|parked|pending|blocked)\\s+(?:on|for|until|behind)\\b",
  "\\b(?:awaits|awaiting|pending)\\s+(?:your|the|a|an|owner|human|founder|approval|review|merge|sign-?off|reply|answer)\\b",
  "\\bneeds?\\s+(?:a|an|the|your|one)?\\s*(?:human|owner|founder|admin)(?:'s)?\\b",
  "\\bneeds?\\s+your\\b",
  "\\b(?:waits?|stays?|remains?|sits?)\\s+(?:unaccepted|unapproved|with\\s+(?:the\\s+)?(?:owner|founder|human))\\b",
  "\\bnot (?:yet )?(?:approved|accepted|merged)\\b",
  "\\b(?:unaccepted|(?:owner|founder|human)-paused)\\b",
  "\\bneeds? to (?:merge|confirm|approve|accept|decide|choose|click|sign off)\\b",
  "\\b(?:owner|founder|human)(?:'s)? (?:action|OK|go|go-ahead|decision)\\b",
].join('|'), 'i');
/** Work that also broke is not merely waiting. */
const ALSO_BROKE = /\b(?:FAIL(?:ED|S)?|INCONCLUSIVE|crashed|errored|ran out of|couldn't|could not|unable to)\b/;

/** Does a `partial` report's own summary say the rest is on someone else? */
export function saysWaiting(summary: string | undefined): boolean {
  return !!summary && WAITING_SAID.test(summary) && !ALSO_BROKE.test(summary);
}

/**
 * Classify every terminated run in the window. First matching rule wins; the order is the point, so it is
 * spelled out rather than scored:
 *
 *  1. a human's verdict, when there is one — nothing we infer outranks a person who looked at the work;
 *  2. the process died — infra, and invisible to the agent, so it can never be self-reported;
 *  3. zero tool calls — the run did nothing. On the live corpus **all 56** such runs also reported nothing,
 *     which is why this sits above the report: there is no report to prefer, and "did nothing" read as
 *     "unknown" is how a broken automation stayed invisible (one agent produced 18 empty runs in 30 days);
 *  4. the agent's own report — trusted where it exists, just no longer alone;
 *  5. a task closed while this run held it — the strongest positive evidence the OS observes itself;
 *  6. another run picked the same task up afterwards — this one didn't finish it (`incomplete`, not
 *     `failure`: not finishing and failing are different, and the old metric conflated them);
 *  7. a person spawned it and closed it — `abandoned`, leaves the denominator;
 *  8. otherwise `unknown`. Honest, and the residual we are trying to shrink.
 */
export function deriveRunOutcomes(
  os: AgentOS,
  opts: { since?: number; until?: number; findTranscript?: typeof findTranscript; agent?: string } = {},
): RunOutcome[] {
  const db = os.db;
  const find = opts.findTranscript ?? findTranscript;
  const seen = new Map<string, TranscriptEnd | null>();   // one read per conversation, not per run
  const until = opts.until ?? Date.now();
  const since = opts.since ?? until - 30 * DAY;

  const rows = db
    .prepare(
      'SELECT id, agent, status, spawned_by, claude_session_id, rating, outcome, tool_calls, active_ms, created_at, ' +
        'COALESCE(updated_at, created_at) AS ended FROM term_sessions ' +
        // `paused` joins `running` in the exclusion: a paused run has not finished, so scoring it would
        // stamp a verdict on work a human explicitly intends to come back to — and the only branch it
        // could land in reads "stopped-midway", which is the opposite of what the status means.
        "WHERE created_at >= ? AND created_at < ? AND status NOT IN ('running','paused')" +
        // One agent's runs only (a retro pack, one scorecard row). Task closes come from the audit, so they are
        // unaffected; the one difference from the fleet view is a task RE-ASSIGNED to another agent, whose
        // later attempt is not seen here, so this agent's earlier run is not marked `task-retried`. Rare.
        (opts.agent ? ' AND agent = ?' : ''),
    )
    .all<Row>(...(opts.agent ? [since, until, opts.agent] : [since, until]));

  // Which runs closed a task, by run id — `task.completed` is the audit the dispatcher writes when an
  // agent closes its own loop, and unlike a `task_events` status row it carries the run that did it
  // (5 of 350 status rows have a session id; attribution has to come from the audit log).
  const closers = new Set<string>();
  for (const r of db.prepare("SELECT DISTINCT run_id FROM audit_events WHERE type = 'task.completed' AND run_id IS NOT NULL AND ts >= ?").all<{ run_id: string }>(since)) {
    closers.add(r.run_id);
  }

  // Task → the closing audit's timestamp, so a run can claim a close only if the task shut while it held
  // it. Without the time check, every earlier attempt on a since-completed task would read as a success.
  const taskDoneAt = new Map<string, number>();
  for (const r of db.prepare("SELECT id, status, updated_at FROM tasks WHERE status = 'done'").all<{ id: string; status: string; updated_at: number }>()) {
    taskDoneAt.set(r.id, r.updated_at);
  }

  // Task → the start of the LAST run dispatched for it. A run that ended before that had to be followed
  // by another attempt, i.e. it didn't finish the job.
  const lastRunFor = new Map<string, number>();
  for (const row of rows) {
    const tid = taskIdOf(row.spawned_by);
    if (!tid) continue;
    lastRunFor.set(tid, Math.max(lastRunFor.get(tid) ?? 0, row.created_at));
  }

  // What each `partial` run said, to tell "half done" from "done, waiting on someone".
  const partialSaid = new Map<string, string>();
  for (const r of db.prepare("SELECT run_id, json_extract(data,'$.summary') AS s FROM audit_events WHERE type = 'session.reported' AND ts >= ? AND json_extract(data,'$.outcome') IN ('partial','progressed')").all<{ run_id: string; s: string | null }>(since)) {
    partialSaid.set(r.run_id, r.s ?? '');
  }

  const out: RunOutcome[] = [];
  for (const r of rows) {
    if (isChat(r.spawned_by) || isRetro(r.spawned_by)) continue;  // not work with an outcome
    const taskId = taskIdOf(r.spawned_by);
    const base = { runId: r.id, convoId: r.claude_session_id || r.id, agent: r.agent, at: r.created_at, taskId, trigger: triggerOf(r.spawned_by) };

    let verdict: RunVerdict, basis: OutcomeBasis;
    const doneAt = taskId ? taskDoneAt.get(taskId) : undefined;
    // 5 minutes of slack: the audit lands as the run tears down, so an exact `<= ended` drops real closes.
    const closedByThisRun = doneAt != null && doneAt >= r.created_at && doneAt <= r.ended + 5 * 60_000;

    const unattended = !isHumanSpawned(r.spawned_by);
    // The run recorded a result of its own. `unknown` is a value agents do send, and it says nothing.
    const reported = !!r.outcome && r.outcome !== 'unknown';
    // This run closed its task: the dispatcher's audit names the run, so this is observed, not inferred.
    const closedOwnTask = closers.has(r.id);

    if (r.rating === 'up') { verdict = 'success'; basis = 'human-rating'; }
    else if (r.rating === 'down') { verdict = 'failure'; basis = 'human-rating'; }
    // A person's own interactive session: they typed, they read, they closed the window. The OS observes
    // no verdict — closing a pane after getting your answer looks identical to walking away, and the blind
    // labels called four such runs successes that v1 scored `abandoned`. Same posture as chat: out of the
    // denominator, not counted as not-success.
    else if (!unattended) { verdict = 'abandoned'; basis = 'human-session'; }
    // A crash is infra and invisible to the agent, so it outranks silence. It does NOT outrank what the run
    // already recorded: a pane killed by a server restart two days after the agent reported and closed its
    // task did its work (scorer v3).
    else if (r.status === 'crashed' && !reported && !closedOwnTask) { verdict = 'failure'; basis = 'crashed'; }
    // Above no-tool-calls: "died on the first API call" is a truer account than "made no tool calls". It
    // must NOT outrank a report: a run that called `report` was alive to the end. When this rule was
    // written no run under 30 s had ever reported (0 of 44); agents then got faster, and 193 runs in six
    // weeks finished in ~25 s with 7-10 tool calls and a reported success, each scored a death (scorer v2).
    else if ((r.spawned_by ?? '').startsWith('automation:') && r.active_ms != null && r.active_ms < DIED_EARLY_MS && (r.tool_calls ?? 0) > 0 && !reported) { verdict = 'failure'; basis = 'died-early'; }
    else if (r.tool_calls === 0) { verdict = 'noop'; basis = 'no-tool-calls'; }
    else if (r.outcome === 'success' || r.outcome === 'completed') { verdict = 'success'; basis = 'reported'; }
    else if (r.outcome === 'waiting') { verdict = 'waiting'; basis = 'reported'; }
    else if (r.outcome === 'partial' || r.outcome === 'progressed') { verdict = saysWaiting(partialSaid.get(r.id)) ? 'waiting' : 'partial'; basis = 'reported'; }
    else if (r.outcome === 'failure' || r.outcome === 'blocked') { verdict = 'failure'; basis = 'reported'; }
    // Killed mid-flight outranks a task close: v1 scored two runs `success` because the task they held
    // shut inside their window, when the transcripts show both were cut off (session limit) and something
    // else closed the task. A run that was stopped did not finish.
    // …but the run's OWN close (its id on the `task.completed` audit) outranks the stop: it finished, and was
    // stopped afterwards (scorer v3). Only the time-window inference loses to a stop.
    else if (closedOwnTask) { verdict = 'success'; basis = 'task-completed'; }
    else if (r.status === 'stopped') { verdict = 'incomplete'; basis = 'stopped-midway'; }
    else if (closedByThisRun) { verdict = 'success'; basis = 'task-completed'; }
    else if (taskId && (lastRunFor.get(taskId) ?? 0) > r.created_at) { verdict = 'incomplete'; basis = 'task-retried'; }
    else { verdict = 'unknown'; basis = 'no-evidence'; }

    // The transcript layer, consulted ONLY where the observed fields gave up (`no-evidence`) or gave an
    // answer they cannot distinguish from a death (`no-tool-calls`: a run killed on its first API call
    // makes no tool calls either). Everything decided above keeps its verdict — a `reported` outcome or a
    // human rating is not second-guessed by prose. Lazy by construction: ~50 file reads, not 500.
    if (basis === 'no-evidence' || basis === 'no-tool-calls') {
      let end = seen.get(base.convoId);
      if (end === undefined) { end = readTranscriptEnd(base.convoId, find) ?? null; seen.set(base.convoId, end); }
      if (end) {
        if (end.died) { verdict = 'failure'; basis = 'runtime-death'; }
        else if (end.interrupted) { verdict = 'incomplete'; basis = 'interrupted'; }
        else if (basis === 'no-evidence' && end.closingChars >= SUBSTANTIVE_CHARS) { verdict = 'success'; basis = 'finished-clean'; }
      }
    }

    out.push({ ...base, verdict, basis });
  }
  return out;
}

/** Worst-wins ordering when a conversation's runs disagree. A resume that ends clean does not erase the
 *  crash before it, but a `noop` run inside a conversation that also did real work is just a quiet turn —
 *  hence `noop` ranks below `unknown` here and only survives when it is all there is. */
const SEVERITY: Record<RunVerdict, number> = { failure: 7, incomplete: 6, partial: 5, waiting: 4, unknown: 3, noop: 2, success: 1, abandoned: 0 };

/**
 * Fold runs into conversations (`claude_session_id`) — one piece of work, however many resumes it took.
 * The verdict is the most severe run verdict, EXCEPT that any explicit success (reported or task-closing)
 * inside the conversation wins over `incomplete`/`noop`/`unknown`: a hand-off that needed three pokes and
 * then finished is a success that took three pokes, not three-quarters of a failure.
 */
export function foldConversations(runs: RunOutcome[]): ConversationOutcome[] {
  const byConvo = new Map<string, RunOutcome[]>();
  for (const r of runs) {
    const a = byConvo.get(r.convoId) ?? [];
    a.push(r);
    byConvo.set(r.convoId, a);
  }
  const out: ConversationOutcome[] = [];
  for (const [convoId, list] of byConvo) {
    list.sort((a, b) => a.at - b.at);
    const succeeded = list.find((r) => r.verdict === 'success');
    const hardFail = list.find((r) => r.verdict === 'failure' || r.verdict === 'partial');
    const worst = list.reduce((acc, r) => (SEVERITY[r.verdict] > SEVERITY[acc.verdict] ? r : acc), list[0]);
    // A conversation that ENDS in success is a success, whatever it took to get there. Without this, a
    // four-run hand-off where the first three attempts each look `incomplete` (each was followed by
    // another run, which is what `task-retried` means) is scored by its struggle instead of its result —
    // one of round 2's errors. A `failure`/`partial` before a later success still wins: that is a real
    // problem the conversation went through, not a bookkeeping artefact of being resumed.
    const last = list[list.length - 1];
    const pick = last.verdict === 'success' && !hardFail ? last : hardFail ?? succeeded ?? worst;
    out.push({ convoId, agent: pick.agent, verdict: pick.verdict, basis: pick.basis, runs: list.length, at: list[0].at, trigger: list[0].trigger });
  }
  return out.sort((a, b) => b.at - a.at);
}

/** Roll conversations up into the headline counts. `abandoned` is excluded from `scorable` by
 *  construction, and `successRate` is withheld below `MIN_SAMPLE` and always accompanied by
 *  `unknownShare` — a success rate sitting next to a 40% unknown share is how we got here. */
export function summarize(convos: ConversationOutcome[]): OutcomeSummary {
  const n = (v: RunVerdict) => convos.filter((c) => c.verdict === v).length;
  const abandoned = n('abandoned');
  const waiting = n('waiting');
  const scorable = convos.length - abandoned - waiting;
  const success = n('success');
  return {
    scorable, success, partial: n('partial'), incomplete: n('incomplete'), noop: n('noop'),
    failure: n('failure'), abandoned, waiting, unknown: n('unknown'),
    successRate: scorable >= MIN_SAMPLE ? Math.round((success / scorable) * 100) : null,
    unknownShare: scorable ? Math.round((n('unknown') / scorable) * 100) : null,
  };
}

/** Convenience: window → summary + the folded conversations behind it. */
export function measureOutcomes(os: AgentOS, opts: { since?: number; until?: number } = {}): { summary: OutcomeSummary; conversations: ConversationOutcome[] } {
  const conversations = foldConversations(deriveRunOutcomes(os, opts));
  return { summary: summarize(conversations), conversations };
}
