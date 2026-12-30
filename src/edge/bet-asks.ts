/**
 * Asking for bigger bets: when the bets on a goal cannot close its gap, or its number is getting worse with
 * nothing being tried, the strategist is asked to propose new ones.
 *
 * The arithmetic is here and spawn-free, and it is the only copy: the Overview page, the goal's Work tab and the
 * scheduler all read it. What comes back is always a PROPOSED bet. That is held by the server (the agent bet
 * routes), not by the prompt, so an ask can never start work that no person agreed to.
 */
import type { AgentOS } from '../kernel';
import type { TerminalManager } from '../terminal';
import type { Goal } from '../types';
import { trend } from '../state/trend';
import { sameUnit } from '../state/goal-metric';
import { Strategist, type PlanResult } from './strategist';

const DAY = 86_400_000;
/** One ask per goal per fortnight. Time for a person to decide and for a started bet to show something. */
export const BET_ASK_COOLDOWN_MS = 14 * DAY;
/** Each ask is a paid agent run, so the scheduler starts at most this many in 24 hours, across all goals. */
export const BET_ASKS_PER_DAY = 2;
/** The most one ask may leave waiting for a person on one goal. */
export const MAX_ASKED_BETS = 3;
export const BET_ASK_BY = 'automation:bet-asks';

export interface BetGap {
  /** Why more bets are needed: the running ones add up to too little, or the number falls with none running. */
  reason?: 'short' | 'worse';
  /** Distance left to the target and what the running bets promise together, both in the metric's unit. */
  missing: number;
  promised: number;
  running: number;
  /** Proposed bets a person has not decided on yet. */
  proposed: number;
  /** Free live-bet slots. Proposed bets use one too. */
  slots: number;
}

export function betGap(os: AgentOS, goal: Goal, now = Date.now()): BetGap {
  const live = os.bets.list(os.tenant, { goalId: goal.id, state: 'live' });
  const running = live.filter((b) => b.state !== 'proposed');
  // A prediction in the goal's old unit cannot be added to one in its new unit.
  const comparable = running.filter((b) => sameUnit(b.unit, goal.metric?.unit));
  const out: BetGap = {
    missing: 0, promised: comparable.reduce((n, b) => n + Math.abs(b.expectedLift ?? 0), 0),
    running: running.length, proposed: live.length - running.length, slots: Math.max(0, os.bets.maxLiveBets() - live.length),
  };
  const st = os.goals.metricStatus(goal.id, now);
  // An old number is a measuring problem first; a reached target needs nothing.
  if (goal.status !== 'active' || !st?.latest || st.verdict === 'unmeasured' || st.verdict === 'achieved') return out;
  if (st.metric.target !== undefined) out.missing = Math.max(0, (st.metric.target - st.latest.value) * (st.metric.direction === 'down' ? -1 : 1));
  // A bet with no prediction promises an unknown amount, not zero, so it cannot be called too small.
  if (comparable.length === running.length && out.promised > 0 && out.promised < out.missing) out.reason = 'short';
  if (!running.length && !betsBelow(os, goal.id)) {
    const standing = trend(os.goals.readings(goal.id, 2000).filter((r) => r.at >= now - 400 * DAY), st.metric.direction)?.standing;
    if (standing === 'worse' || standing === 'slipping') out.reason = 'worse';
  }
  return out;
}

/** Is a bet running on any goal under this one? A parent's number is moved through its children. */
function betsBelow(os: AgentOS, id: string): boolean {
  const goals = os.goals.active(os.tenant);
  const ids = new Set([id]);
  for (const x of ids) for (const g of goals) if (g.parentId === x) ids.add(g.id);
  ids.delete(id);
  return ids.size > 0 && os.bets.list(os.tenant, { state: 'live', limit: 200 }).some((b) => b.state !== 'proposed' && ids.has(b.goalId));
}

/** When this goal was last asked about, from the audit trail. */
export function lastBetAsk(os: AgentOS, goalId: string): number | undefined {
  return os.db.prepare("SELECT MAX(ts) AS t FROM audit_events WHERE tenant = ? AND type = 'bets.asked' AND data LIKE ?")
    .get<{ t: number | null }>(os.tenant, `%"goalId":"${goalId}"%`)?.t ?? undefined;
}

/** Why asking now would be pointless, in words for the person who pressed the button. Undefined = go ahead. */
export function askBlocked(os: AgentOS, goal: Goal, gap = betGap(os, goal)): string | undefined {
  if (goal.status !== 'active') return 'Only an active goal can get new bets.';
  if (!goal.metric) return 'This goal has no number yet, so nobody could say whether a bet worked.';
  if (os.db.prepare("SELECT 1 FROM term_sessions WHERE spawned_by = ? AND status = 'running' LIMIT 1").get(`bets:${goal.id}`)) return 'An agent is already working on new bets for this goal.';
  if (gap.proposed) return gap.proposed === 1 ? 'A proposed bet is waiting for you. Start or decline it first.' : `${gap.proposed} proposed bets are waiting for you. Start or decline them first.`;
  if (!gap.slots) return 'Every bet slot on this goal is in use. Judge a bet or raise the limit first.';
  return undefined;
}

export async function askForBets(os: AgentOS, tm: TerminalManager, goal: Goal, by: string, runAs?: string): Promise<PlanResult> {
  const gap = betGap(os, goal);
  const blocked = askBlocked(os, goal, gap);
  if (blocked) return { spawned: false, reason: blocked };
  return new Strategist(os, tm).proposeBets(goal, gap, Math.min(MAX_ASKED_BETS, gap.slots), by, runAs);
}

/** The goals the scheduler should ask about now: falling numbers first, then the biggest shortfall. */
export function goalsToAsk(os: AgentOS, now = Date.now()): Goal[] {
  const today = os.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE tenant = ? AND type = 'bets.asked' AND principal = ? AND ts > ?")
    .get<{ n: number }>(os.tenant, BET_ASK_BY, now - DAY)?.n ?? 0;
  if (today >= BET_ASKS_PER_DAY) return [];
  return os.goals.measured(os.tenant)
    .map((goal) => ({ goal, gap: betGap(os, goal, now) }))
    .filter(({ goal, gap }) => gap.reason && !askBlocked(os, goal, gap) && now - (lastBetAsk(os, goal.id) ?? 0) >= BET_ASK_COOLDOWN_MS)
    .sort((a, b) => Number(b.gap.reason === 'worse') - Number(a.gap.reason === 'worse') || a.gap.promised / a.gap.missing - b.gap.promised / b.gap.missing)
    .slice(0, BET_ASKS_PER_DAY - today)
    .map((x) => x.goal);
}
