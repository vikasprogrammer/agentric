/**
 * Which inbox cards are a DECISION still waiting on a person — the ONE definition of "needs you". The feed
 * stamps it on each card as `needsYou`, and everything that counts or lists decisions reads that stamp:
 * the bell, the tab title, the Inbox (section and badge) and the daily Decisions digest.
 *
 * Open `notification` cards are never decisions: a session waiting for input ({@link isWaitingCard}) and a
 * system alert are shown beside them, uncounted, and age out of the feed like any other activity.
 */
import { canApprove, type ApprovalLevel, type Role } from '../types';
import type { FeedMessage } from '../terminal';

/** Proposals and requests that change nothing until someone approves or rejects them. Mirrors the
 *  console's `REVIEW_KINDS`, which maps each to the page that resolves it. */
export const REVIEW_KINDS: ReadonlySet<string> = new Set([
  'skill.proposed', 'skill.request', 'host.proposed', 'connection.request', 'connection.expired', 'policy.proposal',
  'secret.request', 'automation.proposed', 'agent.update.proposed', 'retro.findings', 'goal.update.proposed', 'app.proposed', 'bet.proposed',
]);

/** `Task.blockedOn` values that ask nothing of a person: another agent, its own scheduled run, or something outside (a date, a
 *  build, a vendor). Such a block is news, not a decision. One with no stated cause still counts. */
const MACHINE_WAITS: ReadonlySet<string> = new Set(['agent', 'external', 'scheduled']);

export type OpenDecisionKind = 'approval' | 'question' | 'proposed' | 'blocked' | 'review';

/** The kind of decision a (hydrated) feed card is waiting for, or null when nothing is. */
export function openDecisionKind(m: FeedMessage): OpenDecisionKind | null {
  if (m.type === 'approval') return m.status === 'pending' ? 'approval' : null;
  if (m.type === 'question') return m.status === 'pending' ? 'question' : null;
  if (m.status !== 'open') return null;
  if (m.type === 'task.proposed') return 'proposed';
  if (m.type === 'task') {
    const a = (m.args ?? {}) as { event?: string; taskStatus?: string; blockedOn?: string };
    return a.event === 'blocked' && a.taskStatus === 'blocked' && !MACHINE_WAITS.has(a.blockedOn ?? '') ? 'blocked' : null;
  }
  return REVIEW_KINDS.has(m.type) ? 'review' : null;
}

/** The decision `m` is asking of someone with `role`, or null. An approval only an owner can clear is not
 *  waiting on the member whose run raised it, or on an admin: they see the card, but as activity. */
export function decisionFor(m: FeedMessage, role: Role): OpenDecisionKind | null {
  const kind = openDecisionKind(m);
  return kind === 'approval' && !(m.level && canApprove(role, m.level as ApprovalLevel)) ? null : kind;
}

/** Title prefix of the card `TerminalManager.notify` posts when a session waits for input. It is what tells
 *  that card from a system alert, which shares its `notification` type. */
export const WAITING_TITLE = 'Waiting — ';

/** A live session waiting for its person to type something (not an alert). */
export const isWaitingCard = (m: FeedMessage): boolean =>
  m.type === 'notification' && m.status === 'open' && m.title.startsWith(WAITING_TITLE);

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
           AND COALESCE(t.blocked_on, '') NOT IN (${[...MACHINE_WAITS].map((k) => `'${k}'`).join(', ')})
  UNION SELECT m.id FROM messages m
         WHERE m.status = 'open' AND m.type IN ('task.proposed', ${[...REVIEW_KINDS].map((k) => `'${k}'`).join(', ')})`;
