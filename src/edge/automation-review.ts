/**
 * **The weekly automation review, part 1: the numbers pass** (`docs/insights-plan.md` § Automation review).
 *
 * Scheduled and triggered automations are where most of a tenant's spend is, and nothing looked at them on
 * a schedule: the one big waste found on a live tenant (an ads check running every 2 hours at ~$17 a day)
 * was caught only because its own agent happened to propose a cut. This is server arithmetic over what was
 * recorded, with no agent run: for each automation, the last 7 days against the 7 before.
 *
 * Like the scorecard it is recomputed on demand and never snapshotted, so a fix to the outcome rules
 * re-draws the history instead of reading as a change in the automation. Three rules keep the numbers honest:
 *
 *  - **A conversation is the unit.** A run resumed later (a poke, a wake-up) continues the same transcript,
 *    so spend is the MAX of a conversation's runs (cost is cumulative per transcript) and its outcome is the
 *    folded one from `outcome.ts`, never the agent's own report.
 *  - **Firings are judged against the schedule that was in force.** Expected occurrences are counted only
 *    since the last edit to the schedule or the on/off switch (`automation.updated`, an approved edit, or
 *    creation), so a schedule changed mid-week does not read as a misfire.
 *  - **A flag needs a sample and says why in words.** Rate flags need at least {@link MIN_CONVOS}
 *    conversations; each flag carries a sentence a person can act on.
 *
 * Known gap: `did-nothing` means a run that made no tool calls, which an automation almost never does. A sweep
 * that checks and finds nothing to do reports `success`, and `gov_actions` counts reads too, so "found nothing"
 * is not yet observable. It needs either a report outcome for it or the grader's side-effect signals
 * (`docs/insights-plan.md` step 3).
 *
 * `postAutomationReview` is the weekly, spawn-free sweep: one admin card listing what is flagged, guarded by
 * the `automation.review.posted` audit event so a restart never posts twice.
 */
import type { AgentOS } from '../kernel';
import type { TerminalManager } from '../terminal';
import { cronMatches, parseCron, type CronSpec } from './automations';
import { deriveRunOutcomes, foldConversations, SCORER_VERSION, type RunVerdict } from './outcome';

const DAY = 86_400_000;
export const REVIEW_DAYS = 7;
/** An event trigger that has not fired in this long is flagged `quiet`. */
export const QUIET_DAYS = 14;
/** Rate flags (did nothing, failing, needs people, refused) need at least this many conversations. */
export const MIN_CONVOS = 3;
/** `cost-up`: spend at least this much HIGHER than the week before, and this many times it. The absolute floor
 *  keeps a once-a-week automation whose single run cost $6 one week and $12 the next (run-to-run variation,
 *  seen on the first live pass) from being called a rise. */
export const COST_UP_MIN_DELTA_USD = 10;
export const COST_UP_RATIO = 1.5;
/** How often the weekly card may be posted. */
const POST_EVERY_MS = 7 * DAY;

export type AutomationFlagKind = 'did-nothing' | 'failing' | 'cost-up' | 'off-schedule' | 'needs-people' | 'refused' | 'quiet';
export interface AutomationFlag { kind: AutomationFlagKind; why: string }

export interface AutomationWeek {
  from: number;
  to: number;
  /** Sessions started (a resumed conversation counts each run). */
  runs: number;
  /** Conversations started in the window. */
  conversations: number;
  spendUsd: number;
  outcomes: Record<RunVerdict, number>;
  /** Approvals asked of a person, and gate refusals, across its runs. */
  approvals: number;
  refused: number;
  /** Scheduler events: fired (includes "Run now"), skipped by the pre-check, skipped because the previous run was still going. */
  fired: number;
  precheckSkipped: number;
  busySkipped: number;
  /** Cron only: occurrences the schedule in force implies for the part of the window it was in force; null otherwise. */
  expected: number | null;
  /** Cron only: firings + pre-check skips + busy skips over that same part of the window (what `expected` is judged against). */
  startedInForce: number | null;
}

export interface AutomationReviewRow {
  id: string;
  name: string;
  agent: string;
  type: string;
  schedule: string | null;
  enabled: boolean;
  precheck: boolean;
  /** When the schedule / on-off switch last changed (or creation), so a reader can discount a fresh edit. */
  scheduleSince: number;
  lastFiredAt: number | null;
  week: AutomationWeek;
  prior: AutomationWeek;
  flags: AutomationFlag[];
}

export interface AutomationReview {
  scorer: number;
  at: number;
  days: number;
  spendUsd: number;
  priorSpendUsd: number;
  flagged: number;
  automations: AutomationReviewRow[];
}

const VERDICTS: RunVerdict[] = ['success', 'waiting', 'partial', 'incomplete', 'noop', 'failure', 'abandoned', 'unknown'];
const zeroOutcomes = (): Record<RunVerdict, number> => Object.fromEntries(VERDICTS.map((v) => [v, 0])) as Record<RunVerdict, number>;

interface AutoRow { id: string; agent_id: string; name: string; type: string; schedule: string | null; enabled: number; precheck: string | null; created_at: number; last_fired_at: number | null }
interface RunRow { id: string; claude_session_id: string | null; spawned_by: string | null; created_at: number; cost_usd: number | null; gov_approvals: number | null; gov_denied: number | null }

const money = (x: number) => (x >= 100 ? `$${Math.round(x)}` : `$${x.toFixed(2)}`);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Cron occurrences of `spec` in [from, to), minute-grained like the scheduler tick. */
export function cronOccurrences(spec: CronSpec, from: number, to: number): number {
  if (to <= from) return 0;
  const start = new Date(from);
  start.setSeconds(0, 0);
  let t = start.getTime();
  if (t < from) t += 60_000;
  let n = 0;
  for (; t < to; t += 60_000) if (cronMatches(spec, new Date(t))) n++;
  return n;
}

function parseData(raw: string): Record<string, unknown> {
  try { const d = JSON.parse(raw); return d && typeof d === 'object' ? d as Record<string, unknown> : {}; } catch { return {}; }
}

/** The flags for one automation's week, each with the sentence that explains it. Exported for the test. */
export function flagsFor(row: Pick<AutomationReviewRow, 'type' | 'enabled' | 'precheck' | 'lastFiredAt' | 'scheduleSince'> & { createdAt: number }, week: AutomationWeek, prior: AutomationWeek, now: number): AutomationFlag[] {
  const flags: AutomationFlag[] = [];
  const o = week.outcomes;
  const n = week.conversations;
  if (n >= MIN_CONVOS && o.noop / n >= 0.5) {
    flags.push({ kind: 'did-nothing', why: `${o.noop} of ${n} runs did nothing. ${row.precheck ? 'Its pre-check lets them through; tighten it or run it less often.' : 'A pre-check could skip those runs, or it could run less often.'}` });
  }
  const attempted = n - o.noop - o.waiting - o.abandoned;
  const bad = o.failure + o.incomplete;
  if (attempted >= MIN_CONVOS && bad >= 2 && bad / attempted >= 0.3) {
    flags.push({ kind: 'failing', why: `${bad} of ${attempted} runs that tried something failed or stopped before finishing.` });
  }
  if (prior.spendUsd > 0 && week.spendUsd - prior.spendUsd >= COST_UP_MIN_DELTA_USD && week.spendUsd >= COST_UP_RATIO * prior.spendUsd) {
    const changed = row.scheduleSince > prior.from ? ' Its schedule or switch changed in that time.' : '';
    flags.push({ kind: 'cost-up', why: `Cost ${money(week.spendUsd)} this week, up from ${money(prior.spendUsd)} the week before.${changed}` });
  }
  if (row.type === 'cron' && row.enabled && week.expected != null) {
    const started = week.startedInForce ?? week.fired + week.precheckSkipped + week.busySkipped;
    const gap = started - week.expected;
    if (Math.abs(gap) >= Math.max(2, Math.ceil(0.25 * week.expected))) {
      flags.push({
        kind: 'off-schedule',
        why: gap > 0
          ? `Fired ${started} times; its schedule implies ${week.expected}. The extra runs are manual runs or something firing it off-schedule.`
          : `${plural(-gap, 'scheduled run')} of ${week.expected} never started${week.busySkipped ? ` (${week.busySkipped} skipped because the previous run was still going)` : ''}. Runs are dropped when the box is at its run limit or restarting.`,
      });
    }
  }
  if (week.runs >= MIN_CONVOS && week.approvals >= week.runs) {
    flags.push({ kind: 'needs-people', why: `Asked a person to approve ${plural(week.approvals, 'time')} in ${plural(week.runs, 'run')}. If those approvals are always given, the policy may be too strict for this work.` });
  }
  if (week.runs >= MIN_CONVOS && week.refused >= week.runs) {
    flags.push({ kind: 'refused', why: `The gate refused ${plural(week.refused, 'action')} in ${plural(week.runs, 'run')}. The task asks for something the policy does not allow.` });
  }
  if (row.type !== 'cron' && row.enabled && now - row.createdAt >= QUIET_DAYS * DAY && (row.lastFiredAt == null || now - row.lastFiredAt >= QUIET_DAYS * DAY)) {
    flags.push({ kind: 'quiet', why: `Has not fired in ${QUIET_DAYS} days. Its trigger may no longer happen, or its filter may be too narrow.` });
  }
  return flags;
}

/**
 * The numbers for every non-one-shot automation that is enabled or ran in the last two weeks: this week
 * against the week before, with flags. Flagged automations first, then by this week's spend.
 */
export function buildAutomationReview(os: AgentOS, opts: { now?: number; days?: number } = {}): AutomationReview {
  const now = opts.now ?? Date.now();
  const days = opts.days ?? REVIEW_DAYS;
  const weekFrom = now - days * DAY;
  const priorFrom = weekFrom - days * DAY;

  const autos = os.db
    .prepare("SELECT id, agent_id, name, type, schedule, enabled, precheck, created_at, last_fired_at FROM automations WHERE type != 'once'")
    .all<AutoRow>();
  const byId = new Map(autos.map((a) => [a.id, a]));

  // Runs: which conversation each belongs to, and which automation started that conversation.
  const runs = os.db
    .prepare('SELECT id, claude_session_id, spawned_by, created_at, cost_usd, gov_approvals, gov_denied FROM term_sessions WHERE created_at >= ? AND created_at < ? ORDER BY created_at')
    .all<RunRow>(priorFrom, now);
  const convoOf = (r: RunRow) => r.claude_session_id || r.id;
  const convoAuto = new Map<string, { auto: string; at: number }>();
  for (const r of runs) {
    const sb = r.spawned_by ?? '';
    if (!sb.startsWith('automation:')) continue;
    const auto = sb.slice('automation:'.length);
    if (!byId.has(auto)) continue;
    const k = convoOf(r);
    if (!convoAuto.has(k)) convoAuto.set(k, { auto, at: r.created_at });
  }

  const blank = (from: number, to: number): AutomationWeek => ({ from, to, runs: 0, conversations: 0, spendUsd: 0, outcomes: zeroOutcomes(), approvals: 0, refused: 0, fired: 0, precheckSkipped: 0, busySkipped: 0, expected: null, startedInForce: null });
  const weeks = new Map<string, { week: AutomationWeek; prior: AutomationWeek }>();
  const sideOf = (auto: string, at: number): AutomationWeek | undefined => {
    if (at < priorFrom || at >= now) return undefined;
    let w = weeks.get(auto);
    if (!w) { w = { week: blank(weekFrom, now), prior: blank(priorFrom, weekFrom) }; weeks.set(auto, w); }
    return at >= weekFrom ? w.week : w.prior;
  };

  // Spend, runs and the governance counts, attributed to the window the conversation STARTED in.
  const convoCost = new Map<string, number>();
  for (const r of runs) {
    const k = convoOf(r);
    const c = convoAuto.get(k);
    if (!c) continue;
    const side = sideOf(c.auto, c.at);
    if (!side) continue;
    side.runs++;
    side.approvals += r.gov_approvals ?? 0;
    side.refused += r.gov_denied ?? 0;
    convoCost.set(k, Math.max(convoCost.get(k) ?? 0, r.cost_usd ?? 0));
  }
  for (const [k, cost] of convoCost) {
    const c = convoAuto.get(k)!;
    const side = sideOf(c.auto, c.at);
    if (side) side.spendUsd += cost;
  }

  // Outcomes, folded per conversation by the same rules as the scorecard.
  const convos = foldConversations(deriveRunOutcomes(os, { since: priorFrom, until: now }));
  const seen = new Set<string>();
  for (const c of convos) {
    if (!c.trigger.startsWith('automation:')) continue;
    const auto = c.trigger.slice('automation:'.length);
    if (!byId.has(auto)) continue;
    const side = sideOf(auto, c.at);
    if (!side) continue;
    side.conversations++;
    side.outcomes[c.verdict]++;
    seen.add(c.convoId);
  }
  // A conversation still running has no folded outcome yet; it still counts as started.
  for (const [k, c] of convoAuto) {
    if (seen.has(k)) continue;
    const side = sideOf(c.auto, c.at);
    if (side) side.conversations++;
  }

  // Scheduler events and schedule edits.
  const events = os.db
    .prepare("SELECT type, ts, data FROM audit_events WHERE tenant = ? AND ts >= ? AND type IN ('automation.fired','automation.precheck.skipped','automation.skipped','automation.updated','automation.edit.approved')")
    .all<{ type: string; ts: number; data: string }>(os.tenant, priorFrom);
  const scheduleSince = new Map<string, number>();
  const startedAt = new Map<string, number[]>();   // when each firing / skip happened, per automation
  const checkedDue = new Set<string>();             // a pre-check re-run for the same occurrence (after a restart) counts once
  for (const e of events) {
    const d = parseData(e.data);
    if (e.type === 'automation.updated' || e.type === 'automation.edit.approved') {
      const id = String(d.automation ?? d.id ?? '');
      const fields = (Array.isArray(d.fields) ? d.fields : Array.isArray(d.changes) ? d.changes : []) as unknown[];
      if (byId.has(id) && fields.some((f) => f === 'schedule' || f === 'enabled')) scheduleSince.set(id, Math.max(scheduleSince.get(id) ?? 0, e.ts));
      continue;
    }
    const id = String(d.automation ?? '');
    if (!byId.has(id)) continue;
    if (e.type === 'automation.precheck.skipped' && d.due != null) {
      const key = `${id}@${String(d.due)}`;
      if (checkedDue.has(key)) continue;
      checkedDue.add(key);
    }
    const busy = e.type === 'automation.skipped' && /still running/.test(String(d.reason ?? ''));
    if (e.type === 'automation.skipped' && !busy) continue;
    const side = sideOf(id, e.ts);
    if (!side) continue;
    if (e.type === 'automation.fired') side.fired++;
    else if (e.type === 'automation.precheck.skipped') side.precheckSkipped++;
    else side.busySkipped++;
    startedAt.set(id, [...(startedAt.get(id) ?? []), e.ts]);
  }

  const rows: AutomationReviewRow[] = [];
  for (const a of autos) {
    const w = weeks.get(a.id) ?? { week: blank(weekFrom, now), prior: blank(priorFrom, weekFrom) };
    const active = a.enabled === 1 || w.week.runs + w.prior.runs + w.week.fired + w.prior.fired > 0;
    if (!active) continue;
    const since = Math.max(a.created_at, scheduleSince.get(a.id) ?? 0);
    if (a.type === 'cron' && a.schedule && a.enabled === 1) {
      try {
        const spec = parseCron(a.schedule);
        const ts = startedAt.get(a.id) ?? [];
        const inForce = (from: number, to: number) => ts.filter((t) => t >= from && t < to).length;
        w.week.expected = cronOccurrences(spec, Math.max(weekFrom, since), now);
        w.week.startedInForce = inForce(Math.max(weekFrom, since), now);
        if (since <= priorFrom) {
          w.prior.expected = cronOccurrences(spec, priorFrom, weekFrom);
          w.prior.startedInForce = inForce(priorFrom, weekFrom);
        }
      } catch { /* an unparseable schedule never fires; leave expected unknown */ }
    }
    const base = { type: a.type, enabled: a.enabled === 1, precheck: !!a.precheck, lastFiredAt: a.last_fired_at, scheduleSince: since };
    rows.push({
      id: a.id, name: a.name, agent: a.agent_id, schedule: a.schedule, ...base,
      week: w.week, prior: w.prior,
      flags: flagsFor({ ...base, createdAt: a.created_at }, w.week, w.prior, now),
    });
  }
  rows.sort((x, y) => (y.flags.length ? 1 : 0) - (x.flags.length ? 1 : 0) || y.week.spendUsd - x.week.spendUsd || y.prior.spendUsd - x.prior.spendUsd);
  const sum = (f: (r: AutomationReviewRow) => number) => rows.reduce((s, r) => s + f(r), 0);
  return {
    scorer: SCORER_VERSION, at: now, days,
    spendUsd: sum((r) => r.week.spendUsd),
    priorSpendUsd: sum((r) => r.prior.spendUsd),
    flagged: rows.filter((r) => r.flags.length).length,
    automations: rows,
  };
}

const FLAG_LABEL: Record<AutomationFlagKind, string> = {
  'did-nothing': 'did nothing', failing: 'failing', 'cost-up': 'cost up', 'off-schedule': 'off schedule',
  'needs-people': 'needs people', refused: 'refused', quiet: 'quiet',
};

/** The weekly card's title and body. */
export function reviewCard(r: AutomationReview): { title: string; body: string } {
  const flagged = r.automations.filter((a) => a.flags.length);
  const title = `Automations this week: ${money(r.spendUsd)} spent, ${plural(flagged.length, 'automation')} to look at`;
  const lines = flagged.slice(0, 8).map((a) => `- **${a.name}** (${a.agent}, ${money(a.week.spendUsd)}): ${a.flags.map((f) => `${FLAG_LABEL[f.kind]}. ${f.why}`).join(' ')}`);
  const more = flagged.length > 8 ? `\n\n…and ${flagged.length - 8} more.` : '';
  const body = `The week before cost ${money(r.priorSpendUsd)}.\n\n${lines.join('\n')}${more}`;
  return { title, body };
}

/**
 * The weekly sweep: at most one card a week, posted only when something is flagged, and it replaces last
 * week's card. The audit row is written either way, so a quiet week is not re-checked every hour.
 */
export function postAutomationReview(os: AgentOS, tm: TerminalManager, now = Date.now(), review?: AutomationReview): { posted: boolean; flagged: number } | null {
  const last = os.db
    .prepare("SELECT ts FROM audit_events WHERE tenant = ? AND type = 'automation.review.posted' ORDER BY ts DESC LIMIT 1")
    .get<{ ts: number }>(os.tenant);
  if (last && now - last.ts < POST_EVERY_MS) return null;
  const r = review ?? buildAutomationReview(os, { now });
  let posted = false;
  if (r.flagged) {
    try {
      const { title, body } = reviewCard(r);
      const id = tm.postSystemCard({
        topic: 'automation-review', type: 'notification', title, body,
        audience: { kind: 'admins' },
        args: { route: 'insights', detail: 'automations', flagged: r.flagged, spendUsd: r.spendUsd },
        link: { page: 'insights', detail: 'automations', label: 'Insights → Automations' },
      });
      tm.closeSystemCards('automation-review', 'cancelled', id);
      posted = true;
    } catch { /* the audit row is the record */ }
  } else {
    tm.closeSystemCards('automation-review', 'cancelled');
  }
  os.audit.append({
    ts: now, runId: '-', tenant: os.tenant, principal: 'system', type: 'automation.review.posted',
    data: { posted, flagged: r.flagged, spendUsd: Math.round(r.spendUsd * 100) / 100, priorSpendUsd: Math.round(r.priorSpendUsd * 100) / 100, flags: r.automations.filter((a) => a.flags.length).map((a) => ({ id: a.id, flags: a.flags.map((f) => f.kind) })) },
  });
  return { posted, flagged: r.flagged };
}
