/**
 * **The agent scorecard** — layer 1 of `docs/eval-plan.md`: is each agent getting better or worse?
 *
 * Read-only arithmetic over runs already recorded, recomputed on demand. Nothing is snapshotted on
 * purpose: every week is scored by the CURRENT outcome rules (`SCORER_VERSION`), so fixing the scorer
 * re-draws history instead of appearing as a jump in an agent's line. That is not hypothetical: the first
 * look at live data showed two agents "collapsing" that had simply got faster, because `died-early`
 * scored their fast, reporting runs as deaths (fixed in scorer v2).
 *
 * Three rules keep it from teaching people to read noise:
 *
 *  - **Rates carry intervals.** Most agents run 7-15 conversations a week; a weekly rate on that moves
 *    ±25 points by chance. Every rate ships with its Wilson 95% interval and the UI greys thin ones.
 *  - **Like with like.** The verdict compares the last 14 days with the 28 before WITHIN each kind of work
 *    (each automation on its own, then task / poke / goal / …) and combines the differences with
 *    Cochran–Mantel–Haenszel weights, so a fortnight of harder work does not read as a worse agent.
 *  - **It calls a change only on evidence**: ≥ {@link MIN_COMPARABLE} comparable conversations in each
 *    window, a 95% interval that excludes zero, and a difference of at least {@link MIN_EFFECT}.
 *    Everything else is `steady` or `too-few-runs`, said plainly.
 *
 * `noop` (a run that called nothing) is reported beside the success rate, not inside it: an automation
 * that wakes, finds nothing to do and stops is not failing, and one that does nothing every time shows up
 * as a high noop share instead. `waiting` is outside it for the same reason: a slow owner is not a bad agent.
 *
 * `reviewScorecard` is the hourly, spawn-free sweep that raises ONE owner/admin card when an agent turns
 * `degrading` and closes it when it recovers — guarded by the `scorecard.reviewed` audit event, like the
 * goal review, so a restart never re-alarms.
 */
import type { AgentOS } from '../kernel';
import type { TerminalManager } from '../terminal';
import { deriveRunOutcomes, foldConversations, SCORER_VERSION, type ConversationOutcome } from './outcome';

const DAY = 86_400_000;
export const WEEKS = 6;
export const RECENT_DAYS = 14;
export const BASELINE_DAYS = 28;
/** Comparable conversations each window needs before a verdict is called. */
export const MIN_COMPARABLE = 15;
/** The smallest change worth calling, as a fraction (10 points). Smaller real changes exist; they are not
 *  worth a card, and a rule that calls them would mostly be calling noise near the interval's edge. */
export const MIN_EFFECT = 0.1;
const Z = 1.96;

export type ScoreVerdict = 'improving' | 'degrading' | 'steady' | 'too-few-runs';

/** Outcome counts for one window. `rate` = success ÷ (n − noop − waiting), the work that has a result. */
export interface RateCell {
  from: number;
  to: number;
  /** Scorable conversations (abandoned excluded). */
  n: number;
  success: number;
  failure: number;
  /** Its part is done and someone else has the next move: no result yet, so outside the rate. */
  waiting: number;
  partial: number;
  incomplete: number;
  noop: number;
  unknown: number;
  rate: number | null;
  lo: number | null;
  hi: number | null;
}

export interface WindowStats extends RateCell {
  runs: number;
  /** ALL spend in the window ÷ successful conversations: a failed run is paid for too, so an agent that
   *  fails more costs more per thing it gets done. A conversation's cost is the MAX of its runs (cost is
   *  cumulative per transcript; summing would bill a resumed conversation once per resume). */
  costPerSuccess: number | null;
  /** Approvals the gate asked a human for, per run. */
  approvalsPerRun: number | null;
  /** Gate denials per run. */
  deniedPerRun: number | null;
}

export interface TriggerRow {
  trigger: string;
  /** Human label: the automation's name, or the provenance kind. */
  label: string;
  recent: { d: number; success: number };
  baseline: { d: number; success: number };
}

export interface ChangeMark {
  at: number;
  rev: number;
  kind: 'retro' | 'person' | 'self' | 'other-agent' | 'system';
  author: string;
  summary: string;
  /** Model / effort moved in this revision ("sonnet → opus"). */
  tuning?: string;
}

/** Conversations compared on each side of a change (layer 2). Twenty is enough to see a 30-point move and
 *  short enough that the next day's change is usually not inside the window on a busy agent. */
export const EFFECT_N = 20;
/** Comparable conversations each side needs before a change's effect is called at all. Smaller than the
 *  agent verdict's bar because the effect is per change, and a wide interval already says "unclear". */
export const EFFECT_MIN = 8;

export type EffectVerdict = 'better' | 'worse' | 'no-clear-change' | 'too-early' | 'too-few-runs';

/** One day's changes to an agent and what happened around them (layer 2 of docs/eval-plan.md). Changes are
 *  grouped by day because retros apply several at once: they cannot be told apart from outside. */
export interface ChangePoint {
  day: string;
  at: number;
  revs: number[];
  kinds: ChangeMark['kind'][];
  summaries: string[];
  before: { d: number; success: number };
  after: { d: number; success: number };
  /** Mix-adjusted change in success rate, after − before, when both sides had work. */
  diff: number | null;
  lo: number | null;
  hi: number | null;
  verdict: EffectVerdict;
  /** Later change days that fall inside the after-window: the effect is theirs too. */
  overlaps: number;
}

export interface AgentScorecard {
  agent: string;
  weeks: RateCell[];               // oldest → newest
  recent: WindowStats;
  baseline: WindowStats;
  /** Mix-adjusted change in success rate (recent − baseline), with its 95% interval. */
  change: { diff: number; lo: number; hi: number; comparableRecent: number; comparableBaseline: number; coverage: number } | null;
  verdict: ScoreVerdict;
  /** One plain sentence on why the verdict is what it is. */
  why: string;
  triggers: TriggerRow[];
  changes: ChangeMark[];
  /** Each day's changes with a before/after on the same kinds of work, newest first. */
  changePoints: ChangePoint[];
}

export interface Scorecard {
  scorer: number;
  at: number;
  windows: { recentDays: number; baselineDays: number; weeks: number };
  agents: AgentScorecard[];
}

/** Wilson score interval for s successes in d trials. */
export function wilson(s: number, d: number): { lo: number; hi: number } | null {
  if (d <= 0) return null;
  const p = s / d;
  const z2 = Z * Z;
  const den = 1 + z2 / d;
  const mid = (p + z2 / (2 * d)) / den;
  const half = (Z * Math.sqrt((p * (1 - p)) / d + z2 / (4 * d * d))) / den;
  return { lo: Math.max(0, mid - half), hi: Math.min(1, mid + half) };
}

/** Conversations the success rate is a share of. */
const hasResult = (v: ConversationOutcome['verdict']) => v !== 'abandoned' && v !== 'noop' && v !== 'waiting';
const attemptedIn = (c: Pick<RateCell, 'n' | 'noop' | 'waiting'>) => c.n - c.noop - c.waiting;

function cell(convos: ConversationOutcome[], from: number, to: number): RateCell {
  const c: RateCell = { from, to, n: 0, success: 0, failure: 0, waiting: 0, partial: 0, incomplete: 0, noop: 0, unknown: 0, rate: null, lo: null, hi: null };
  for (const x of convos) {
    if (x.at < from || x.at >= to || x.verdict === 'abandoned') continue;
    c.n++;
    c[x.verdict]++;
  }
  const d = attemptedIn(c);
  if (d > 0) {
    c.rate = c.success / d;
    const ci = wilson(c.success, d)!;
    c.lo = ci.lo; c.hi = ci.hi;
  }
  return c;
}

/**
 * Cochran–Mantel–Haenszel risk difference across strata, with an Agresti–Caffo-adjusted variance per
 * stratum (well-behaved at 0% / 100%, which small strata hit constantly). Strata missing from either
 * window are left out: there is nothing to compare them with.
 */
export function stratifiedDiff(strata: Array<{ s1: number; d1: number; s2: number; d2: number }>): { diff: number; lo: number; hi: number; d1: number; d2: number } | null {
  let W = 0, num = 0, varNum = 0, d1 = 0, d2 = 0;
  for (const k of strata) {
    if (k.d1 <= 0 || k.d2 <= 0) continue;
    const w = (k.d1 * k.d2) / (k.d1 + k.d2);
    const p1 = k.s1 / k.d1, p2 = k.s2 / k.d2;
    const a1 = (k.s1 + 1) / (k.d1 + 2), a2 = (k.s2 + 1) / (k.d2 + 2);
    W += w;
    num += w * (p1 - p2);
    varNum += w * w * ((a1 * (1 - a1)) / k.d1 + (a2 * (1 - a2)) / k.d2);
    d1 += k.d1; d2 += k.d2;
  }
  if (!W) return null;
  const diff = num / W;
  const se = Math.sqrt(varNum) / W;
  // Clamped: a difference of proportions lives in [-1, 1], and the normal approximation overshoots on tiny strata.
  return { diff, lo: Math.max(-1, diff - Z * se), hi: Math.min(1, diff + Z * se), d1, d2 };
}

/** The verdict rule, on its own so the test can pin it. */
export function verdictOf(change: AgentScorecard['change']): { verdict: ScoreVerdict; why: string } {
  if (!change || change.comparableRecent < MIN_COMPARABLE || change.comparableBaseline < MIN_COMPARABLE) {
    const r = change?.comparableRecent ?? 0, b = change?.comparableBaseline ?? 0;
    return { verdict: 'too-few-runs', why: `Needs ${MIN_COMPARABLE} comparable conversations in each window to call a change; has ${r} in the last ${RECENT_DAYS} days and ${b} in the ${BASELINE_DAYS} before.` };
  }
  const pts = (x: number) => `${x >= 0 ? '+' : ''}${Math.round(x * 100)}`;
  const span = `${pts(change.diff)} points (95% interval ${pts(change.lo)} to ${pts(change.hi)})`;
  if (change.hi < 0 && change.diff <= -MIN_EFFECT) return { verdict: 'degrading', why: `Success rate is down ${span} against the ${BASELINE_DAYS} days before, on the same kinds of work.` };
  if (change.lo > 0 && change.diff >= MIN_EFFECT) return { verdict: 'improving', why: `Success rate is up ${span} against the ${BASELINE_DAYS} days before, on the same kinds of work.` };
  return { verdict: 'steady', why: `No change bigger than the noise: ${span}.` };
}

interface RunRow { id: string; agent: string; claude_session_id: string | null; spawned_by: string | null; created_at: number; cost_usd: number | null; gov_approvals: number | null; gov_denied: number | null }

function windowStats(c: RateCell, runs: RunRow[]): WindowStats {
  const inWin = runs.filter((r) => r.created_at >= c.from && r.created_at < c.to);
  const costByConvo = new Map<string, number>();
  let approvals = 0, denied = 0;
  for (const r of inWin) {
    const k = r.claude_session_id || r.id;
    costByConvo.set(k, Math.max(costByConvo.get(k) ?? 0, r.cost_usd ?? 0));
    approvals += r.gov_approvals ?? 0;
    denied += r.gov_denied ?? 0;
  }
  let spend = 0;
  for (const v of costByConvo.values()) spend += v;
  return {
    ...c,
    runs: inWin.length,
    costPerSuccess: c.success ? spend / c.success : null,
    approvalsPerRun: inWin.length ? approvals / inWin.length : null,
    deniedPerRun: inWin.length ? denied / inWin.length : null,
  };
}

function changeKind(agent: string, author: string, summary: string): ChangeMark['kind'] {
  if (/^retro\b/i.test(summary)) return 'retro';
  if (author === 'system') return 'system';
  if (author.startsWith('agent:')) return author === `agent:${agent}` ? 'self' : 'other-agent';
  return 'person';
}

/** Every revision of the agent inside the window, oldest first, labelled by who made it. */
function changesOf(os: AgentOS, agent: string, since: number): ChangeMark[] {
  const rows = os.db
    .prepare('SELECT rev, author, summary, model, effort, created_at FROM agent_revisions WHERE agent_id = ? ORDER BY rev')
    .all<{ rev: number; author: string; summary: string | null; model: string | null; effort: string | null; created_at: number }>(agent);
  const out: ChangeMark[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.created_at < since) continue;
    const prev = rows[i - 1];
    const moved: string[] = [];
    if (prev && (prev.model ?? '') !== (r.model ?? '')) moved.push(`model ${prev.model || 'default'} → ${r.model || 'default'}`);
    if (prev && (prev.effort ?? '') !== (r.effort ?? '')) moved.push(`effort ${prev.effort || 'default'} → ${r.effort || 'default'}`);
    const summary = (r.summary ?? '').trim() || 'edited';
    out.push({ at: r.created_at, rev: r.rev, kind: changeKind(agent, r.author, summary), author: r.author, summary: summary.slice(0, 200), ...(moved.length ? { tuning: moved.join(', ') } : {}) });
  }
  return out;
}

/**
 * Before/after for each day an agent's instructions changed: the last {@link EFFECT_N} attempted
 * conversations before against the first {@link EFFECT_N} after, compared inside each kind of work like
 * the agent verdict. Observational: it says what happened around a change, not that the change caused it,
 * and `overlaps` says when later changes share the after-window.
 */
export function changeEffects(list: ConversationOutcome[], changes: ChangeMark[], now = Date.now()): ChangePoint[] {
  const attempted = list.filter((c) => hasResult(c.verdict)).sort((a, b) => a.at - b.at);
  const days = new Map<string, ChangeMark[]>();
  for (const m of [...changes].sort((a, b) => a.at - b.at)) {
    const d = new Date(m.at).toISOString().slice(0, 10);
    days.set(d, [...(days.get(d) ?? []), m]);
  }
  const points = [...days.entries()];
  const out: ChangePoint[] = [];
  for (let i = 0; i < points.length; i++) {
    const [day, marks] = points[i];
    const at = marks[0].at;
    // The whole day's changes are one change point, so "after" starts after its LAST change.
    const end = marks[marks.length - 1].at;
    const before = attempted.filter((c) => c.at < at).slice(-EFFECT_N);
    const after = attempted.filter((c) => c.at >= end).slice(0, EFFECT_N);
    const lastAfter = after.length ? after[after.length - 1].at : end;
    const overlaps = points.slice(i + 1).filter(([, m]) => m[0].at <= lastAfter).length;
    const strata = new Map<string, { s1: number; d1: number; s2: number; d2: number }>();
    for (const [side, rows] of [['after', after], ['before', before]] as const) {
      for (const c of rows) {
        const k = strata.get(c.trigger) ?? { s1: 0, d1: 0, s2: 0, d2: 0 };
        if (side === 'after') { k.d1++; if (c.verdict === 'success') k.s1++; } else { k.d2++; if (c.verdict === 'success') k.s2++; }
        strata.set(c.trigger, k);
      }
    }
    const sd = stratifiedDiff([...strata.values()]);
    let verdict: EffectVerdict;
    if (!sd || sd.d1 < EFFECT_MIN || sd.d2 < EFFECT_MIN) verdict = now - end < 7 * DAY && after.length < EFFECT_N ? 'too-early' : 'too-few-runs';
    else if (sd.hi < 0 && sd.diff <= -MIN_EFFECT) verdict = 'worse';
    else if (sd.lo > 0 && sd.diff >= MIN_EFFECT) verdict = 'better';
    else verdict = 'no-clear-change';
    out.push({
      day, at, revs: marks.map((m) => m.rev), kinds: [...new Set(marks.map((m) => m.kind))], summaries: marks.map((m) => m.summary),
      before: { d: before.length, success: before.filter((c) => c.verdict === 'success').length },
      after: { d: after.length, success: after.filter((c) => c.verdict === 'success').length },
      diff: sd?.diff ?? null, lo: sd?.lo ?? null, hi: sd?.hi ?? null, verdict, overlaps,
    });
  }
  return out.reverse();
}

/** Build the scorecard for every agent with work in the last {@link WEEKS} weeks (or just `agents`). */
export function buildScorecard(os: AgentOS, opts: { now?: number; agents?: string[] } = {}): Scorecard {
  const now = opts.now ?? Date.now();
  const span = Math.max(WEEKS * 7, RECENT_DAYS + BASELINE_DAYS) * DAY;
  const since = now - span;
  const want = opts.agents ? new Set(opts.agents) : undefined;

  // The change-effect windows reach back before the oldest change in the period, so read one extra window.
  const one = opts.agents?.length === 1 ? opts.agents[0] : undefined;
  const convos = foldConversations(deriveRunOutcomes(os, { since: since - EFFECT_N * DAY, until: now, ...(one ? { agent: one } : {}) })).filter((c) => !want || want.has(c.agent));
  const runs = os.db
    .prepare(
      "SELECT id, agent, claude_session_id, spawned_by, created_at, cost_usd, gov_approvals, gov_denied FROM term_sessions " +
        "WHERE created_at >= ? AND created_at < ? AND status NOT IN ('running','paused') " +
        "AND COALESCE(spawned_by,'') NOT LIKE 'chat:%' AND COALESCE(spawned_by,'') NOT LIKE 'retro:%'",
    )
    .all<RunRow>(since, now);
  const autoNames = new Map(
    os.db.prepare('SELECT id, name FROM automations').all<{ id: string; name: string }>().map((a) => [a.id, a.name]),
  );
  const labelOf = (t: string) => (t.startsWith('automation:') ? autoNames.get(t.slice('automation:'.length)) ?? t : t);

  const byAgent = new Map<string, ConversationOutcome[]>();
  for (const c of convos) byAgent.set(c.agent, [...(byAgent.get(c.agent) ?? []), c]);
  const runsBy = new Map<string, RunRow[]>();
  for (const r of runs) runsBy.set(r.agent, [...(runsBy.get(r.agent) ?? []), r]);

  const recentFrom = now - RECENT_DAYS * DAY;
  const baseFrom = recentFrom - BASELINE_DAYS * DAY;
  const agents: AgentScorecard[] = [];
  for (const [agent, list] of byAgent) {
    const weeks: RateCell[] = [];
    for (let i = WEEKS; i >= 1; i--) weeks.push(cell(list, now - i * 7 * DAY, now - (i - 1) * 7 * DAY));
    const agentRuns = runsBy.get(agent) ?? [];
    const recent = windowStats(cell(list, recentFrom, now), agentRuns);
    const baseline = windowStats(cell(list, baseFrom, recentFrom), agentRuns);

    // Per kind of work: attempted (non-noop) conversations and successes in each window.
    const t = new Map<string, TriggerRow>();
    for (const c of list) {
      if (!hasResult(c.verdict) || c.at < baseFrom) continue;
      const row = t.get(c.trigger) ?? { trigger: c.trigger, label: labelOf(c.trigger), recent: { d: 0, success: 0 }, baseline: { d: 0, success: 0 } };
      const side = c.at >= recentFrom ? row.recent : row.baseline;
      side.d++;
      if (c.verdict === 'success') side.success++;
      t.set(c.trigger, row);
    }
    const triggers = [...t.values()].sort((a, b) => b.recent.d + b.baseline.d - (a.recent.d + a.baseline.d));
    const sd = stratifiedDiff(triggers.map((r) => ({ s1: r.recent.success, d1: r.recent.d, s2: r.baseline.success, d2: r.baseline.d })));
    const attempted = attemptedIn(recent);
    const change = sd
      ? { diff: sd.diff, lo: sd.lo, hi: sd.hi, comparableRecent: sd.d1, comparableBaseline: sd.d2, coverage: attempted ? sd.d1 / attempted : 0 }
      : null;
    const { verdict, why } = verdictOf(change);
    const changes = changesOf(os, agent, since);
    agents.push({ agent, weeks, recent, baseline, change, verdict, why, triggers, changes, changePoints: changeEffects(list, changes, now) });
  }
  // Worst news first, then the busiest.
  const order: Record<ScoreVerdict, number> = { degrading: 0, improving: 1, steady: 2, 'too-few-runs': 3 };
  agents.sort((a, b) => order[a.verdict] - order[b.verdict] || b.recent.n + b.baseline.n - (a.recent.n + a.baseline.n));
  return { scorer: SCORER_VERSION, at: now, windows: { recentDays: RECENT_DAYS, baselineDays: BASELINE_DAYS, weeks: WEEKS }, agents };
}

const pct = (x: number | null) => (x == null ? '—' : `${Math.round(x * 100)}%`);

/** The card for an agent that turned `degrading`: the drop, where it is, and what changed just before. */
export function degradingCard(a: AgentScorecard): { title: string; body: string } {
  const worst = a.triggers
    .filter((t) => t.recent.d >= 3 && t.baseline.d >= 3)
    .map((t) => ({ t, drop: t.recent.success / t.recent.d - t.baseline.success / t.baseline.d }))
    .sort((x, y) => x.drop - y.drop)[0];
  const lines = [
    `${a.agent} succeeded in ${pct(a.recent.rate)} of its work over the last ${RECENT_DAYS} days, against ${pct(a.baseline.rate)} in the ${BASELINE_DAYS} days before. ${a.why}`,
  ];
  if (worst && worst.drop < 0) {
    lines.push(`Biggest drop: ${worst.t.label}, ${pct(worst.t.baseline.success / worst.t.baseline.d)} → ${pct(worst.t.recent.success / worst.t.recent.d)} (${worst.t.recent.d} recent conversations).`);
  }
  const recentChanges = a.changes.filter((c) => c.at >= a.recent.from - 7 * DAY).slice(-3);
  if (recentChanges.length) {
    lines.push(`Changes just before or during the drop:\n${recentChanges.map((c) => `• ${new Date(c.at).toISOString().slice(0, 10)} (${c.kind}) ${c.summary}${c.tuning ? ` [${c.tuning}]` : ''}`).join('\n')}`);
  } else {
    lines.push('Its instructions did not change in this period, so look at what it is being asked to do, its connections and the platform.');
  }
  return { title: `${a.agent} is doing worse than it was`, body: lines.join('\n\n') };
}

/** The verdict this agent was last carded with (the once-guard), from the audit trail. */
function lastReviewed(os: AgentOS, agent: string): ScoreVerdict | undefined {
  const row = os.db
    .prepare("SELECT data FROM audit_events WHERE tenant = ? AND type = 'scorecard.reviewed' AND data LIKE ? ORDER BY ts DESC, id DESC LIMIT 1")
    .get<{ data: string }>(os.tenant, `%"agent":${JSON.stringify(agent)}%`);
  if (!row) return undefined;
  try { return (JSON.parse(row.data) as { verdict?: ScoreVerdict }).verdict; } catch { return undefined; }
}

/**
 * The hourly sweep: one card per agent that turns `degrading`, closed when it stops being so. Writes only
 * on a transition into or out of `degrading`, so a steady fleet writes nothing.
 */
export function reviewScorecard(os: AgentOS, tm: TerminalManager, now = Date.now(), card?: Scorecard): Array<{ agent: string; verdict: ScoreVerdict; carded: boolean; closed: boolean }> {
  const sc = card ?? buildScorecard(os, { now });
  const out: Array<{ agent: string; verdict: ScoreVerdict; carded: boolean; closed: boolean }> = [];
  for (const a of sc.agents) {
    const last = lastReviewed(os, a.agent);
    const record = () => os.audit.append({
      ts: now, runId: '-', tenant: os.tenant, principal: 'system', type: 'scorecard.reviewed',
      data: { agent: a.agent, verdict: a.verdict, scorer: sc.scorer, recent: a.recent.rate, baseline: a.baseline.rate, diff: a.change?.diff ?? null, lo: a.change?.lo ?? null, hi: a.change?.hi ?? null },
    });
    let carded = false, closed = false;
    if (a.verdict === 'degrading' && last !== 'degrading') {
      try {
        const { title, body } = degradingCard(a);
        const id = tm.postSystemCard({
          topic: `scorecard-${a.agent}`, type: 'notification', title, body,
          audience: { kind: 'admins' },
          args: { route: 'insights', detail: `scorecard:${a.agent}`, agent: a.agent, verdict: a.verdict },
          link: { page: 'insights', detail: `scorecard:${a.agent}`, label: 'Scorecard' },
        });
        tm.closeSystemCards(`scorecard-${a.agent}`, 'cancelled', id);
        carded = true;
      } catch { /* the audit row is the record */ }
      record();
    } else if (last === 'degrading' && a.verdict !== 'degrading') {
      tm.closeSystemCards(`scorecard-${a.agent}`, 'cancelled');
      closed = true;
      record();
    }
    out.push({ agent: a.agent, verdict: a.verdict, carded, closed });
  }
  return out;
}
