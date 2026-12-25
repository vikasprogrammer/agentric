/**
 * The performance review — the deterministic half of "is this goal working?".
 *
 * `sweepStuckGoals` already asks whether a goal has been ACTIVE lately, and that is the wrong question:
 * a goal can be busy and failing, or quiet and succeeding. This pass asks whether its NUMBER moved
 * ({@link GoalStore.metricStatus}) and raises one inbox card per goal when the answer is actionable.
 *
 * Three deliberate constraints, all learned from surfaces that turned into noise:
 *
 *   - **It spawns nothing.** A review that costs a session every tick would bill a tenant for the
 *     privilege of being told nothing changed. The judgement here is arithmetic; the RESPONSE (re-plan,
 *     retire, adjust the target) is the human's, and reaches an agent through the existing Plan button.
 *   - **One card per goal, superseded, and only on a CHANGE of verdict.** A card closes when its goal
 *     recovers, and a verdict about movement holds for a week before another one about movement replaces
 *     it, so a number sitting on the line between "flat" and "falling" is not a card a day. A goal that has
 *     been flat for a month is one standing card, not thirty. The guard is the `goal.reviewed` audit event, so a
 *     restart never re-alarms and the history of a goal's verdicts is queryable after the fact.
 *   - **It never claims a goal is failing on thin evidence.** Every "not working" verdict needs a
 *     sample and a time span (see MIN_READINGS / FLAT_BAND in the store); "nobody is measuring this"
 *     is reported as its own finding rather than dressed up as failure.
 */
import type { AgentOS } from '../kernel';
import type { TerminalManager } from '../terminal';
import type { Goal, GoalMetricStatus } from '../types';
import { heartbeat, heartbeatLines, heartbeatTitle, type Heartbeat } from './goal-heartbeat';

/** Verdicts read off the direction of a moving window, so the ones a wobbling number can flip between. */
const MOVEMENT = new Set<string>(['measuring', 'flat', 'regressing']);
const HOLD_MS = 7 * 86_400_000;
/** Verdicts worth a human's attention. `measuring` and `new` are the quiet, healthy states. */
const ACTIONABLE = new Set<GoalMetricStatus['verdict']>(['flat', 'regressing', 'unmeasured', 'achieved']);

function fmt(v: number): string {
  return Number.isInteger(v) ? v.toLocaleString('en-US') : v.toFixed(2);
}

/** The card's headline + body for one verdict. Written as what the reader should DO, not as a status. */
function compose(goal: Goal, st: GoalMetricStatus, hb?: Heartbeat): { title: string; body: string } {
  const m = st.metric;
  const unit = m.unit ? ` ${m.unit}` : '';
  const now = st.latest ? `${fmt(st.latest.value)}${unit}` : '—';
  const target = m.target !== undefined ? `${fmt(m.target)}${unit}` : 'no target set';
  const since = st.recent?.days ? `${st.recent.change >= 0 ? '+' : ''}${fmt(st.recent.change)}${unit} in the last ${st.recent.days} day${st.recent.days === 1 ? '' : 's'}` : 'no movement to compare';

  switch (st.verdict) {
    case 'unmeasured': {
      // The heartbeat (goal-heartbeat.ts) turns this from a symptom into an instruction: it names the
      // mechanical reason the runner stopped and what the owner does about it. When it can't tell, the
      // original symptom wording stands — a confident wrong cause is worse than no cause.
      const why = hb ? heartbeatLines(hb) : '';
      const body = st.latest
        ? `${m.name} was last measured ${st.staleDays} days ago at ${now}; a reading was due every ${m.everyDays}.\n\n`
          + `Until it is measured again, nothing can say whether the work under this goal is working.`
        : `This goal has a metric (${m.name}) but no reading has ever been taken, and one was due ${m.everyDays} days after it was set.\n\n`
          + `A goal with an unmeasured metric is judged on activity alone — which is what having a metric was meant to fix.`;
      return {
        title: (hb && heartbeatTitle(goal, hb)) || `Nobody is measuring "${goal.title}"`,
        body: why ? `${body}\n\n${why}` : `${body}\n\nTake a reading, or have an agent post one with \`goal_measure\`.`,
      };
    }
    case 'flat':
      return {
        title: `"${goal.title}" is not moving`,
        body: `${m.name} is ${now} against a target of ${target} — ${since}, across ${st.readings} readings.\n\n`
          + `The work is running; the number is not responding. Worth deciding between a different approach, a different target, or retiring the goal — rather than continuing to pay for the current one.`,
      };
    case 'regressing':
      return {
        title: `"${goal.title}" is going the wrong way`,
        body: `${m.name} is ${now}, ${since}, against a target of ${target}.\n\n`
          + `This is the case for looking before the next cycle of work is filed.`,
      };
    case 'achieved':
      return {
        title: `"${goal.title}" hit its target`,
        body: `${m.name} reached ${now} against a target of ${target}.\n\n`
          + `Close the goal, or raise the target — and consider whether the automations feeding it should keep running.`,
      };
    default:
      return { title: goal.title, body: '' };
  }
}

/** The verdict + cause this goal was last carded with, from the audit trail (the once-guard). A stall
 *  whose CAUSE changes (expired login → parked session) re-cards: the verdict is the same but the fix
 *  is not, and the owner acted on the old one. */
function lastCarded(os: AgentOS, goalId: string): { key: string; at: number } | undefined {
  const row = os.db
    .prepare("SELECT data, ts FROM audit_events WHERE tenant = ? AND type = 'goal.reviewed' AND data LIKE ? ORDER BY ts DESC, id DESC LIMIT 1")
    .get<{ data: string; ts: number }>(os.tenant, `%"goalId":"${goalId}"%`);
  if (!row) return undefined;
  try {
    const d = JSON.parse(row.data) as { verdict?: unknown; cause?: unknown };
    return { key: `${String(d.verdict ?? '')}${d.cause ? `:${String(d.cause)}` : ''}`, at: row.ts };
  } catch { return undefined; }
}

export interface ReviewOutcome {
  goalId: string;
  title: string;
  verdict: GoalMetricStatus['verdict'];
  carded: boolean;
  /** Why the runner stopped, when the verdict is `unmeasured` (see goal-heartbeat.ts). */
  cause?: Heartbeat['cause'];
}

/**
 * Review every active goal that has a metric. Returns what each one's verdict was and whether this run
 * raised a card for it — the shape a console "review now" route and the test both read.
 */
export function reviewGoals(os: AgentOS, tm: TerminalManager, now = Date.now()): ReviewOutcome[] {
  const out: ReviewOutcome[] = [];
  for (const goal of os.goals.measured(os.tenant)) {
    let st: GoalMetricStatus | undefined;
    try { st = os.goals.metricStatus(goal.id, now); } catch { continue; }
    if (!st) continue;
    const verdict = st.verdict;
    let carded = false;
    // Only a stall needs diagnosing, and the query is a couple of indexed reads, so it stays off the
    // path of every healthy goal.
    const hb = verdict === 'unmeasured' ? heartbeat(os, goal, now) : undefined;
    const key = `${verdict}${hb ? `:${hb.cause}` : ''}`;
    // Re-card only when the verdict (or a stall's cause) CHANGES. A goal that recovers and lapses again
    // is worth saying twice; a goal that has been flat since last month is not.
    const last = lastCarded(os, goal.id);
    const held = !!last && MOVEMENT.has(last.key) && MOVEMENT.has(verdict) && now - last.at < HOLD_MS;
    const record = (): void => {
      os.audit.append({
        ts: now, runId: '-', tenant: os.tenant, principal: 'system', type: 'goal.reviewed',
        data: { goalId: goal.id, title: goal.title, verdict, value: st.latest?.value ?? null, readings: st.readings, moved: st.moved ?? null, recent: st.recent ?? null, ...(hb ? { cause: hb.cause, runner: hb.runner ?? null, evidence: hb.evidence } : {}) },
      });
    };
    if (verdict === 'measuring' && last && last.key !== key && !held) {
      // Recovered: the open card is no longer true, and recording it is what lets a later fall card again.
      tm.closeSystemCards(`goal-review-${goal.id}`, 'cancelled');
      record();
    } else if (ACTIONABLE.has(verdict) && last?.key !== key && !held) {
      try {
        const { title, body } = compose(goal, st, hb);
        const id = tm.postSystemCard({
          topic: `goal-review-${goal.id}`,
          type: 'notification',
          title,
          body,
          // The person accountable for the goal, falling back to the admins when nobody owns it — an
          // unowned failing goal is precisely the one that needs someone told.
          audience: goal.owner ? { kind: 'member', id: goal.owner } : { kind: 'admins' },
          args: { goalId: goal.id, verdict, value: st.latest?.value, readings: st.readings, ...(hb ? { cause: hb.cause, runner: hb.runner } : {}) },
          link: { page: 'goals', detail: goal.id, label: 'Goals' },
        });
        tm.closeSystemCards(`goal-review-${goal.id}`, 'cancelled', id);
        carded = true;
      } catch { /* a card is a convenience; the audit row below is the record */ }
      record();
    }
    out.push({ goalId: goal.id, title: goal.title, verdict, carded, ...(hb ? { cause: hb.cause } : {}) });
  }
  return out;
}
