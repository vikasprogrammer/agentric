/**
 * **Auto-archive old sessions** off the scheduler tick: a settled run is soft-archived (`archived_at`; the
 * row + transcript survive and one click restores it) once it is older than the tenant's floor, and a
 * stopped or crashed one waits `FAILED_ARCHIVE_FACTOR` times longer. Never touches a running run or one
 * blocked on a human (pending ask/approval). The manual preview/apply tile that used to sit beside this on
 * the old Insights page was retired in v0.514.0; nobody had used it.
 */
import type { AgentOS } from '../kernel';

const DAY = 86_400_000;




// Blocked-on-a-human rows are never clutter, even if old — exclude any with a pending ask/approval.
const NOT_BLOCKED =
  "id NOT IN (SELECT run_id FROM questions WHERE status = 'pending') " +
  "AND id NOT IN (SELECT run_id FROM approvals WHERE status = 'pending')";

/** A stopped or crashed run stays listed this many times longer than a clean one before it is auto-archived. */
export const FAILED_ARCHIVE_FACTOR = 3;

// The session a conversation would RESUME is not clutter however old it is: archiving it makes the next
// message start a fresh session with a recap instead of picking the same transcript back up.
const NOT_A_CONVERSATION =
  "id NOT IN (SELECT session_id FROM chat_participants WHERE session_id IS NOT NULL) " +
  "AND id NOT IN (SELECT session_id FROM chat_rooms WHERE session_id IS NOT NULL)";

/**
 * AUTO-ARCHIVE — the standing version of the tidy above, run off the scheduler tick.
 *
 * The manual tile only helps a tenant whose owner clicks it; one that never did reached 12,753 listed
 * sessions, and every list the console builds scales with that number (a 4.2 MB payload and 1.5–2.3 s of
 * blocked event loop per build). So the list is bounded by AGE instead: a cleanly `done` session older
 * than `afterDays` is archived, and a `stopped`/`crashed` one after FAILED_ARCHIVE_FACTOR times that — a
 * failure may still be worth a look, so it lingers, but it cannot linger forever or the list still grows
 * without bound. Age is measured from the LAST activity (`updated_at`), not creation: a long-lived
 * session that was used yesterday is not old. Never touches running, blocked-on-a-human, or a
 * conversation's current session. Same soft-archive as the tile: reversible, audited, nothing deleted.
 */
export function autoArchiveSessions(os: AgentOS, tm: { archiveSession(id: string, now?: number): boolean }, afterDays: number, now = Date.now()): { archived: number } {
  if (!(afterDays > 0)) return { archived: 0 };
  const rows = os.db
    .prepare(`SELECT id FROM term_sessions WHERE archived_at IS NULL AND ${NOT_BLOCKED} AND ${NOT_A_CONVERSATION}
              AND ((status = 'done' AND COALESCE(updated_at, created_at) < ?) OR (status IN ('stopped','crashed') AND COALESCE(updated_at, created_at) < ?))`)
    .all<{ id: string }>(now - afterDays * DAY, now - afterDays * FAILED_ARCHIVE_FACTOR * DAY);
  let archived = 0;
  for (const r of rows) if (tm.archiveSession(r.id, now)) archived++;
  if (archived) os.audit.append({ ts: now, runId: '-', tenant: os.tenant, principal: 'system', type: 'sessions.tidied', data: { archived, via: 'auto', afterDays, failedAfterDays: afterDays * FAILED_ARCHIVE_FACTOR } });
  return { archived };
}
