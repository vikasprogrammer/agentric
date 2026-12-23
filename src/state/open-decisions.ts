/**
 * Which inbox cards are a DECISION still waiting on a person — the one server-side definition, shared by
 * the feed query (`TerminalManager.listMessages`), "dismiss all", and the daily Decisions digest. The
 * console's `isActionRequired` (web/src/App.tsx) is its twin, plus open `notification` cards: those are
 * live "the session is idle" pings, not decisions, so they age out of the feed like any other activity.
 */
import type { FeedMessage } from '../terminal';

/** Proposals and requests that change nothing until someone approves or rejects them. Mirrors the
 *  console's `REVIEW_KINDS`. */
export const REVIEW_KINDS: ReadonlySet<string> = new Set([
  'skill.proposed', 'skill.request', 'host.proposed', 'connection.request', 'connection.expired', 'policy.proposal',
  'secret.request', 'automation.proposed', 'agent.update.proposed', 'retro.findings', 'goal.update.proposed', 'app.proposed',
]);

export type OpenDecisionKind = 'approval' | 'question' | 'proposed' | 'blocked' | 'review';

/** The kind of decision a (hydrated) feed card is waiting for, or null when nothing is. */
export function openDecisionKind(m: FeedMessage): OpenDecisionKind | null {
  if (m.type === 'approval') return m.status === 'pending' ? 'approval' : null;
  if (m.type === 'question') return m.status === 'pending' ? 'question' : null;
  if (m.status !== 'open') return null;
  if (m.type === 'task.proposed') return 'proposed';
  if (m.type === 'task') {
    const a = (m.args ?? {}) as { event?: string; taskStatus?: string };
    return a.event === 'blocked' && a.taskStatus === 'blocked' ? 'blocked' : null;
  }
  return REVIEW_KINDS.has(m.type) ? 'review' : null;
}

/**
 * SQL selecting the ids of every open decision in the tenant, whatever its age (no parameters). Each arm
 * starts from the small side — the pending approvals, the blocked tasks — so its cost follows the number
 * of open items, not the size of the inbox history. ⚠ The `CROSS JOIN`s and the `+` signs guarantee that:
 * SQLite never reorders a CROSS JOIN, and `+` stops it reading every card of a type instead of the one it
 * was asked for. Without them it did both, and one poll took seconds on a tenant with 59k cards. Approvals and questions read their live status from
 * their own table: `messages.status` is not updated when they resolve.
 */
export const OPEN_DECISION_IDS_SQL = `
  SELECT m.id FROM approvals a CROSS JOIN messages m ON m.approval_id = a.id WHERE a.status = 'pending' AND +m.type = 'approval'
  UNION SELECT m.id FROM questions q CROSS JOIN messages m ON m.question_id = q.id WHERE q.status = 'pending' AND +m.type = 'question'
  UNION SELECT m.id FROM tasks t CROSS JOIN messages m ON m.session_id = 'task:' || t.id
         WHERE t.status = 'blocked' AND +m.type = 'task' AND +m.status = 'open' AND m.args LIKE '%"event":"blocked"%'
  UNION SELECT m.id FROM messages m
         WHERE m.status = 'open' AND m.type IN ('task.proposed', ${[...REVIEW_KINDS].map((k) => `'${k}'`).join(', ')})`;
