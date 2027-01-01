/**
 * The Goals plane — the strategic layer the fleet's work ladders up to (Goal → Task → Session).
 *
 * Where a Task is a durable *unit of work*, a Goal is the *direction* above it: a human-owned,
 * tenant-wide, persistent object the whole fleet orients to. Agents READ goals (goal_list/goal_get) and
 * PROPOSE drafts (goal_propose); only humans activate/edit them — strategy is a steering-wheel concern.
 *
 * Governance mirrors Tasks/KB, not the gateway: goal EDITS are auto-apply + audited (the safety net is
 * the append-only `goal_events` log, not a human gate). Slice 2 links a Task up via `tasks.goal_id` and
 * derives progress from linked-task status; v1 is the object plus its own timeline.
 *
 * DB-only, like TaskStore: a goal is structured state, not a document to co-author on disk, so there's
 * no `<home>/…` markdown mirror and the constructor is just `(db)`.
 */
import { recentChange } from './trend';
import { newId } from '../id';
import { Db } from './db';
import { DEFAULT_EVERY_DAYS, describeMetric, metricChanges, metricOf, sameUnit } from './goal-metric';
import { Goal, GoalCreateInput, GoalEvent, GoalEventTask, GoalMetric, GoalMetricStatus, GoalProgress, GoalQuery, GoalReading, GoalStatus, GoalUpdateInput, TaskStatus } from '../types';

/** How close a task NOTE has to sit to a status transition to be read as that transition's reason.
 *  `TaskStore.update` writes both rows inside one call, so in practice they share a millisecond; the
 *  window only tolerates a slow write, never an unrelated later comment.
 *
 *  The lookup that uses this orders by the comment's OWN columns, never by a correlated expression over
 *  the outer row (`ABS(c.created_at - e.created_at)`): older SQLite builds — including the one bundled with
 *  the Node that CI runs — reject a correlated reference inside a subquery's ORDER BY with a bare
 *  "no such column", while newer ones accept it. Inside a 2s window "newest in the window" and "closest to
 *  the transition" are the same row anyway. */
const NOTE_WINDOW_MS = 2_000;

/** Readings needed before a movement verdict is allowed — a sample, not a single data point. */
export const MIN_READINGS = 3;
/** Movement smaller than this share of the distance to target reads as no movement. Real metrics wobble;
 *  exact equality would never fire and a 1-unit threshold would fire on noise. */
export const FLAT_BAND = 0.05;
/** How far back a verdict looks. */
const RECENT_DAYS = 30;

/** The metric columns, in the order {@link metricColumns} fills them. */
const METRIC_COLUMNS = [
  'metric', 'metric_unit', 'metric_target', 'metric_baseline', 'metric_direction', 'metric_every_days',
  'metric_source', 'metric_baseline_at', 'metric_baseline_by',
];
/** Absent metric → all NULL. */
function metricColumns(m?: GoalMetric): (string | number | null)[] {
  if (!m) return METRIC_COLUMNS.map(() => null);
  return [
    m.name, m.unit ?? null, m.target ?? null, m.baseline ?? null, m.direction, m.everyDays,
    m.source ?? null, m.baselineAt ?? null, m.baselineBy ?? null,
  ];
}

/** Trim a reading for display: integers stay integers, fractions keep two places. */
function formatValue(v: number): string {
  return Number.isInteger(v) ? String(v) : v.toFixed(2);
}

interface GoalRow {
  id: string; tenant: string; title: string; body: string; status: string;
  target: string | null; owner: string | null; parent_id: string | null; labels: string;
  due_at: number | null; created_by: string; created_at: number; updated_at: number; updated_by: string;
  metric: string | null; metric_unit: string | null; metric_target: number | null;
  metric_baseline: number | null; metric_direction: string | null; metric_every_days: number | null;
  metric_source: string | null; metric_baseline_at: number | null; metric_baseline_by: string | null;
  rank?: number;
}
interface ReadingRow {
  id: string; goal_id: string; value: number; at: number; source: string; note: string | null; created_at: number; unit: string | null;
}
interface EventRow {
  id: string; goal_id: string; kind: string; body: string | null; author: string; created_at: number;
}
/** One linked-task event joined to its task — the raw shape {@link GoalStore.timeline} derives from. */
interface TaskEventRow {
  id: string; kind: string; body: string | null; author: string; created_at: number;
  session_id: string | null; task_id: string; task_title: string; task_status: string; note: string | null;
}

/**
 * Normalise a task event to the goal timeline's verb, or null when it isn't a milestone.
 *
 * Two paths mean "work started" and only one of them is a status row: `markDispatched` moves the task to
 * `doing` with a bare UPDATE + a `dispatch` event (no status row), while a human dragging the card writes
 * `todo→doing`. Both collapse to `started`. Everything else with an arrow in its body maps by destination;
 * a status row WITHOUT one (a due-date change, the overdue mark, a stranded-run marker) is not a milestone.
 */
function milestoneVerb(kind: string, body: string | null): GoalEventTask['verb'] | null {
  if (kind === 'dispatch') return 'started';
  const to = /→(\w+)$/.exec(body ?? '')?.[1];
  switch (to) {
    // '→todo' = created; 'proposed→todo' = a proposal accepted (filed, as far as the goal cares); 'done→todo' = reopened
    case 'todo': return body?.startsWith('→') || body?.startsWith('proposed→') ? 'filed' : 'reopened';
    case 'doing': return 'started';
    case 'blocked': return 'blocked';
    case 'done': return 'done';
    case 'cancelled': return 'cancelled';
    default: return null;
  }
}

const STATUSES: readonly GoalStatus[] = ['draft', 'active', 'achieved', 'abandoned'];

/**
 * What the {@link GoalStore} notifier sink receives on a meaningful goal change. The store stays db-only
 * and layer-clean — it fires a domain event; the edge wiring (tenant-registry) decides whether it merits
 * an inbox card, resolves the receiver via an `Audience`, and DMs them. Mirrors {@link TaskStore}'s notice.
 * `by` is the actor (member id | `agent:<id>`) so the wiring can suppress self-notification.
 */
export interface GoalNotice {
  goal: Goal;
  kind: 'created' | 'status' | 'proposed' | 'ready';
  by: string;
  detail?: string;
}

export class GoalStore {
  constructor(private readonly db: Db) {}

  private notifier?: (n: GoalNotice) => void;
  /** Register the sink fired on goal create / status change / proposal. Best-effort, post-construction
   *  (wired in tenant-registry), like the other notifier sinks. */
  setNotifier(fn: (n: GoalNotice) => void): void { this.notifier = fn; }
  private notify(n: GoalNotice): void { try { this.notifier?.(n); } catch { /* notifications are advisory */ } }

  /** Create a goal, log its opening `status` event, and (for a sub-goal) `link` it on the parent. */
  create(input: GoalCreateInput): Goal {
    const now = Date.now();
    const id = newId('goal');
    const labels = input.labels ?? [];
    const status: GoalStatus = input.status && STATUSES.includes(input.status) ? input.status : 'active';
    const metric = input.metric?.name.trim() ? metricOf({ ...input.metric, baselineBy: input.metric.baselineBy ?? input.createdBy }) : undefined;
    this.db
      .prepare(`INSERT INTO goals
        (id, tenant, title, body, status, target, owner, parent_id, labels, due_at,
         created_by, created_at, updated_at, updated_by,
         ${METRIC_COLUMNS.join(', ')})
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${METRIC_COLUMNS.map(() => '?').join(', ')})`)
      .run(
        id, input.tenant, input.title.trim() || 'Untitled goal', input.body ?? '', status,
        input.target ?? null, input.owner ?? null, input.parentId ?? null, JSON.stringify(labels),
        input.dueAt ?? null, input.createdBy, now, now, input.createdBy,
        ...metricColumns(metric),
      );
    this.addEvent(id, 'status', `→${status}`, input.createdBy);
    if (input.parentId && this.get(input.parentId)) this.addEvent(input.parentId, 'link', `goal:${id}`, input.createdBy);
    this.recordBaseline(id, input.createdBy);
    const goal = this.get(id)!;
    this.notify({ goal, kind: status === 'draft' ? 'proposed' : 'created', by: input.createdBy });
    return goal;
  }

  get(id: string): Goal | undefined {
    const r = this.db.prepare('SELECT * FROM goals WHERE id = ?').get<GoalRow>(id);
    return r ? toGoal(r) : undefined;
  }

  /** A goal + its full activity timeline (oldest first) — {@link timeline}, so the goal's own history and
   *  the milestones of the work under it read as ONE story. */
  withEvents(id: string): { goal: Goal; events: GoalEvent[] } | undefined {
    const goal = this.get(id);
    if (!goal) return undefined;
    return { goal, events: this.timeline(id) };
  }

  /** Just the goal's OWN events (no task milestones) — the raw `goal_events` rows. */
  events(id: string): GoalEvent[] {
    return this.db
      .prepare('SELECT * FROM goal_events WHERE goal_id = ? ORDER BY created_at ASC, id ASC')
      .all<EventRow>(id)
      .map(toEvent);
  }

  /**
   * The goal's activity timeline: its own `goal_events` MERGED with the milestones of every task linked to
   * it, oldest first.
   *
   * A goal whose only stored events are "→draft" and "draft→active" reads as dead even while eight tasks
   * are being planned, dispatched, blocked and finished underneath it — the work IS the goal's story, and
   * it was all one table away. Task milestones are therefore DERIVED here, not copied into `goal_events`
   * on write: nothing can drift out of sync, and a goal that predates this code gets its whole history
   * retroactively (which is what an empty Activity tab on a busy goal actually needed).
   *
   * "Milestone" is deliberately narrow — filed / started / blocked / done / cancelled / reopened, plus a
   * dispatch (a run starting). Comments, assignments, attachments, dependency edits and due-date changes
   * stay on the task where they belong; a goal timeline that mirrored the whole board would be unreadable.
   * The exception is the NOTE that came with a blocked/done transition (same author, same instant): that
   * note is the *reason*, which is the one thing a person reading the goal wants, so it rides along as the
   * entry's body.
   */
  timeline(id: string): GoalEvent[] {
    const own = this.events(id);
    const rows = this.db
      .prepare(
        `SELECT e.id AS id, e.kind AS kind, e.body AS body, e.author AS author, e.created_at AS created_at,
                e.session_id AS session_id, t.id AS task_id, t.title AS task_title, t.status AS task_status,
                (SELECT c.body FROM task_events c
                  WHERE c.task_id = e.task_id AND c.kind = 'comment' AND c.author = e.author
                    AND c.created_at >= e.created_at - ${NOTE_WINDOW_MS}
                    AND c.created_at <= e.created_at + ${NOTE_WINDOW_MS}
                  ORDER BY c.created_at DESC, c.id DESC LIMIT 1) AS note
           FROM task_events e JOIN tasks t ON t.id = e.task_id
          WHERE t.goal_id = ? AND (e.kind = 'dispatch' OR (e.kind = 'status' AND e.body LIKE '%→%'))
          ORDER BY e.created_at ASC, e.id ASC`,
      )
      .all<TaskEventRow>(id);
    const derived: GoalEvent[] = [];
    for (const r of rows) {
      const verb = milestoneVerb(r.kind, r.body);
      if (!verb) continue; // a non-milestone status row (due date, overdue mark, stranded marker)
      derived.push({
        id: `task:${r.id}`, // namespaced so it can't collide with a goal_events id in a React key
        goalId: id,
        kind: 'task',
        // The reason, when the mover left one. Only for the states where "why" is the point — a `filed`
        // or `started` entry with a stray note attached would just repeat the task title.
        body: (verb === 'blocked' || verb === 'done' || verb === 'cancelled') && r.note ? r.note : undefined,
        author: r.author,
        createdAt: r.created_at,
        task: {
          id: r.task_id, title: r.task_title, status: r.task_status as TaskStatus, verb,
          sessionId: r.session_id ?? undefined,
        },
      });
    }
    return [...own, ...derived].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  /**
   * List query. FTS (bm25) when `query` is set, else ordered by status (draft < active < achieved <
   * abandoned), then most-recently updated. status/owner/parent filter in SQL/JS. Mirrors TaskStore.list.
   */
  list(q: GoalQuery): Goal[] {
    const limit = Math.max(1, Math.min(q.limit ?? 200, 500));
    const match = toFtsQuery(q.query);
    const fetchN = q.status || q.ownerId || q.parentId ? limit * 5 : limit;
    let rows: GoalRow[];
    if (match) {
      rows = this.db
        .prepare(`SELECT g.*, bm25(goals_fts) AS rank FROM goals_fts JOIN goals g ON g.rowid = goals_fts.rowid
                   WHERE goals_fts MATCH ? AND g.tenant = ? ORDER BY rank LIMIT ?`)
        .all<GoalRow>(match, q.tenant, fetchN);
    } else {
      rows = this.db
        .prepare(`SELECT * FROM goals WHERE tenant = ?
                   ORDER BY (CASE status WHEN 'draft' THEN 0 WHEN 'active' THEN 1 WHEN 'achieved' THEN 2
                             ELSE 3 END), updated_at DESC LIMIT ?`)
        .all<GoalRow>(q.tenant, fetchN);
    }
    let goals = rows.map(toGoal);
    if (q.status) goals = goals.filter((g) => g.status === q.status);
    if (q.ownerId) goals = goals.filter((g) => g.owner === q.ownerId);
    if (q.parentId) goals = goals.filter((g) => g.parentId === q.parentId);
    return goals.slice(0, limit);
  }

  /** Just the currently-active goals, most-recently-updated first — the set injected into agent prompts. */
  active(tenant: string): Goal[] {
    return this.db
      .prepare("SELECT * FROM goals WHERE tenant = ? AND status = 'active' ORDER BY updated_at DESC")
      .all<GoalRow>(tenant)
      .map(toGoal);
  }

  /**
   * The auto-planner's trigger set: active goals with **no work filed at all** (never planned, or every
   * linked task cancelled) that haven't been edited within `graceMs` — so a goal you're still writing
   * isn't grabbed. Oldest-idle first.
   *
   * Deliberately EXCLUDES a goal whose filed work is all *done*: that isn't stalled, it's finished and
   * waiting on a human to sign it off ({@link readyToClose}). Planning it would invent fresh work for a
   * completed goal, which is what the old "no OPEN task" predicate did.
   */
  stuck(tenant: string, graceMs: number, now: number): Goal[] {
    return this.db
      .prepare(
        `SELECT * FROM goals g WHERE g.tenant = ? AND g.status = 'active' AND g.updated_at < ?
           AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.goal_id = g.id AND t.status != 'cancelled')
         ORDER BY g.updated_at ASC`,
      )
      .all<GoalRow>(tenant, now - graceMs)
      .map(toGoal);
  }

  /**
   * Goals whose work is COMPLETE but whose status still says `active` — every leaf task linked to them is
   * done (and there's at least one), matching {@link progress}'s 100%. Completion is *derived*; the goal
   * does NOT self-close, because "all the filed tasks are done" is not the same claim as "the outcome was
   * achieved" — the plan may simply have been incomplete. So this is a proposal set: the console flags it
   * and the owner confirms (or plans the gap). Oldest-idle first.
   *
   * ⚠ A MEASURED goal is excluded unless its number says `achieved`. Task completion is the weakest
   * evidence a measured goal has, and offering to close one on it reads as the product contradicting
   * itself: live on the instapods clicks goal, "Ready to close" sat beside a metric panel reading
   * "59 of 100 · Not moving", and the same rule had already carded the owner that the goal was finished.
   * A goal that bothered to say what number it is about is judged on that number — which is the whole
   * reason `metric` exists (see {@link metricStatus}).
   */
  readyToClose(tenant: string, now = Date.now()): Goal[] {
    return this.db
      .prepare(
        `SELECT * FROM goals g WHERE g.tenant = ? AND g.status = 'active'
           AND EXISTS (SELECT 1 FROM tasks t WHERE t.goal_id = g.id AND t.status != 'cancelled'
                        AND NOT EXISTS (SELECT 1 FROM tasks c WHERE c.parent_id = t.id))
           AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.goal_id = g.id AND t.status NOT IN ('done','cancelled')
                        AND NOT EXISTS (SELECT 1 FROM tasks c WHERE c.parent_id = t.id))
         ORDER BY g.updated_at ASC`,
      )
      .all<GoalRow>(tenant)
      .map(toGoal)
      .filter((g) => !g.metric || this.metricStatus(g.id, now)?.verdict === 'achieved');
  }

  /**
   * Announce that a goal's work is complete — append the `ready` timeline event and fire the notifier, so
   * the owner learns their goal finished instead of having to notice a full progress bar. Idempotent per
   * *completion streak*: returns false when a `ready` event already sits newer than the most recently
   * touched linked task. If more work is later filed under the goal and finished, that task's `updated_at`
   * moves past the old event and the goal announces again — one notice per time it actually completes.
   */
  announceReady(goalId: string, by = 'system'): boolean {
    const goal = this.get(goalId);
    if (!goal) return false;
    const last = this.db
      .prepare(
        `SELECT (SELECT MAX(created_at) FROM goal_events WHERE goal_id = ? AND kind = 'ready') AS announced,
                (SELECT MAX(updated_at) FROM tasks WHERE goal_id = ?) AS worked`,
      )
      .get<{ announced: number | null; worked: number | null }>(goalId, goalId);
    if (last?.announced && last.announced >= (last.worked ?? 0)) return false; // already announced this streak
    const { done, archived } = this.progress(goalId);
    this.addEvent(goalId, 'ready', archived ? `no work left: ${done} done, ${archived} archived unfinished` : 'all linked work is done — ready to close', by);
    this.notify({ goal, kind: 'ready', by });
    return true;
  }

  /**
   * The one mutating path for edits. Apply changed fields, bump updated_*, and append one goal_event per
   * meaningful change: a `status` event on transition, a `comment` for a note, an `edit` otherwise.
   */
  update(id: string, input: GoalUpdateInput): Goal | null {
    const g = this.get(id);
    if (!g) return null;
    const now = Date.now();
    const sets: string[] = [];
    const vals: unknown[] = [];
    let edited = false, restated = false;

    if (input.title !== undefined && input.title.trim() && input.title.trim() !== g.title) {
      sets.push('title = ?'); vals.push(input.title.trim()); edited = true;
    }
    if (input.body !== undefined && input.body !== g.body) { sets.push('body = ?'); vals.push(input.body); edited = true; }
    if (input.target !== undefined && (input.target ?? null) !== (g.target ?? null)) {
      sets.push('target = ?'); vals.push(input.target ?? null); edited = true;
    }
    if (input.owner !== undefined && (input.owner ?? null) !== (g.owner ?? null)) {
      sets.push('owner = ?'); vals.push(input.owner ?? null); edited = true;
    }
    if (input.parentId !== undefined && (input.parentId ?? null) !== (g.parentId ?? null)) {
      sets.push('parent_id = ?'); vals.push(input.parentId ?? null); edited = true;
    }
    if (input.metric !== undefined) {
      let next: GoalMetric | undefined;
      if (input.metric?.name.trim()) {
        next = metricOf(input.metric);
        // The baseline keeps its author until someone actually changes it: a human who only corrects the
        // target of an agent's proposal has not vouched for the agent's number.
        const same = g.metric?.baseline === next.baseline && g.metric?.baselineAt === next.baselineAt;
        if (next.baseline !== undefined) next.baselineBy = same ? g.metric?.baselineBy : (input.metric.baselineBy ?? input.by);
      }
      const changes = next ? metricChanges(g.metric, next) : [];
      if (changes.length || (!next && g.metric)) {
        sets.push(...METRIC_COLUMNS.map((c) => `${c} = ?`));
        vals.push(...metricColumns(next));
        // In a new unit the record starts over, so a baseline restated with it may open it. One left as it
        // was is still a number in the old unit.
        restated = !!next && !sameUnit(g.metric?.unit, next.unit) && next.baseline !== g.metric?.baseline;
        // Its own event, not a bare "edited": readings on either side of a redefinition may not be
        // comparable, and this is the only record of where the line falls.
        this.addEvent(id, 'metric', !next ? 'removed' : g.metric ? `changed: ${changes.join(', ')}` : `set: ${describeMetric(next)}`, input.by);
      }
    }
    if (input.labels !== undefined) { sets.push('labels = ?'); vals.push(JSON.stringify(input.labels)); edited = true; }
    if (input.dueAt !== undefined && (input.dueAt ?? null) !== (g.dueAt ?? null)) {
      sets.push('due_at = ?'); vals.push(input.dueAt ?? null); edited = true;
    }
    let statusChange: string | undefined;
    if (input.status && input.status !== g.status && STATUSES.includes(input.status)) {
      sets.push('status = ?'); vals.push(input.status);
      statusChange = `${g.status}→${input.status}`;
      this.addEvent(id, 'status', statusChange, input.by);
    }
    if (input.note && input.note.trim()) this.addEvent(id, 'comment', input.note.trim(), input.by);
    // Record a plain `edit` event only when a non-status field changed and there's no other event carrying it.
    if (edited && !statusChange && !(input.note && input.note.trim())) this.addEvent(id, 'edit', 'edited', input.by);

    if (!sets.length && !statusChange && !(input.note && input.note.trim())) return g; // nothing changed
    sets.push('updated_at = ?'); vals.push(now);
    sets.push('updated_by = ?'); vals.push(input.by);
    this.db.prepare(`UPDATE goals SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
    this.recordBaseline(id, input.by, restated);
    const goal = this.get(id)!;
    if (statusChange) this.notify({ goal, kind: 'status', by: input.by, detail: statusChange });
    return goal;
  }

  /**
   * Hard delete + cascade the activity log. Detaches (never deletes) related work: child GOALS lose their
   * parent_id, and linked TASKS lose their goal_id — a task is real work that may still be valid, so
   * deleting its goal unlinks it (leaving it on the board) rather than destroying it. Each detached task
   * gets a timeline note so the unlink is traceable.
   */
  remove(id: string): boolean {
    const res = this.db.prepare('DELETE FROM goals WHERE id = ?').run(id);
    if (res.changes === 0) return false;
    this.db.prepare('DELETE FROM goal_events WHERE goal_id = ?').run(id);
    this.db.prepare('UPDATE goals SET parent_id = NULL WHERE parent_id = ?').run(id);
    for (const t of this.db.prepare('SELECT id FROM tasks WHERE goal_id = ?').all<{ id: string }>(id)) {
      this.db
        .prepare('INSERT INTO task_events (id, task_id, kind, body, author, session_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(newId('goalEvent'), t.id, 'link', 'goal deleted — detached', 'system', null, Date.now());
    }
    this.db.prepare('UPDATE tasks SET goal_id = NULL WHERE goal_id = ?').run(id);
    return true;
  }

  /** Per-status counts for the Goals page headers. */
  counts(tenant: string): Record<GoalStatus, number> {
    const out = { draft: 0, active: 0, achieved: 0, abandoned: 0 } as Record<GoalStatus, number>;
    for (const r of this.db
      .prepare('SELECT status, COUNT(*) AS n FROM goals WHERE tenant = ? GROUP BY status')
      .all<{ status: GoalStatus; n: number }>(tenant)) {
      if (r.status in out) out[r.status] = r.n;
    }
    return out;
  }

  /**
   * Derive a goal's progress from the tasks linked to it (tasks.goal_id) — never a hand-maintained number,
   * so it can't rot. `percent` = done ÷ (non-cancelled linked tasks); 0 when nothing is linked yet.
   */
  progress(goalId: string): GoalProgress {
    const byStatus = { proposed: 0, todo: 0, doing: 0, blocked: 0, done: 0, cancelled: 0 } as Record<TaskStatus, number>;
    let archived = 0;
    // Count LEAF linked tasks only — a task that has sub-tasks is a grouping/umbrella (its children carry
    // the real work), so counting both it and its children would double-count and lag the bar.
    for (const r of this.db
      .prepare(`SELECT status, COUNT(*) AS n, SUM(t.archived_at IS NOT NULL AND t.archived_from IS NOT 'done') AS archived FROM tasks t WHERE t.goal_id = ?
                 AND NOT EXISTS (SELECT 1 FROM tasks c WHERE c.parent_id = t.id) GROUP BY status`)
      .all<{ status: TaskStatus; n: number; archived: number }>(goalId)) {
      if (r.status in byStatus) byStatus[r.status] = r.n;
      if (r.status === 'cancelled') archived = r.archived;
    }
    const total = Object.values(byStatus).reduce((a, b) => a + b, 0);
    // Cancelled work doesn't count against the goal, and neither does a proposal nobody has accepted yet.
    const counted = total - byStatus.cancelled - byStatus.proposed;
    const done = byStatus.done;
    const percent = counted > 0 ? Math.round((done / counted) * 100) : 0;
    return { total, done, counted, percent, byStatus, archived };
  }

  // ── metric readings ─────────────────────────────────────────────────────────
  //
  // The outcome record. `goal_events` says work happened; these say whether the number moved. Kept
  // apart on purpose: a goal can be busy and failing, or quiet and succeeding, and one log cannot say
  // both. Readings are append-only — see the schema note.

  /** Record one measured value. `at` defaults to now but may predate it (a Monday reading filed Tuesday).
   *  Returns undefined for an unknown goal or a non-finite value — a NaN reading would poison every
   *  verdict downstream, and silently storing it is worse than refusing it. */
  addReading(goalId: string, value: number, source: string, opts: { at?: number; note?: string } = {}): GoalReading | undefined {
    if (!Number.isFinite(value)) return undefined;
    const g = this.get(goalId);
    if (!g) return undefined;
    const now = Date.now();
    const id = newId('goalReading');
    this.db
      .prepare('INSERT INTO goal_readings (id, goal_id, value, at, source, note, created_at, unit) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, goalId, value, opts.at ?? now, source, opts.note?.trim() || null, now, g.metric?.unit ?? null);
    // A reading IS goal activity — without this a goal whose number is being tracked diligently but whose
    // task list is quiet would still be reported "stuck" by the activity sweep.
    const unit = g.metric?.unit ? ` ${g.metric.unit}` : '';
    this.addEvent(goalId, 'comment', `measured ${formatValue(value)}${unit}${opts.note?.trim() ? ` — ${opts.note.trim()}` : ''}`, source);
    const row = this.db.prepare('SELECT * FROM goal_readings WHERE id = ?').get<ReadingRow>(id);
    return row ? toReading(row) : undefined;
  }

  /**
   * File a dated baseline as the metric's first reading, so progress is measured from where the number
   * actually stood instead of from whenever somebody next looked. Runs after every create/update, which is
   * what makes it cover each way a goal becomes active (console, approved proposal) without any of them
   * knowing about it. Only on an ACTIVE goal, because a draft's metric is still a suggestion, and only into
   * an empty record: once readings exist, a changed baseline must not insert itself into the history. The one
   * exception is `restated`, a baseline given along with a new unit.
   */
  private recordBaseline(goalId: string, by: string, restated = false): void {
    const g = this.get(goalId);
    const m = g?.metric;
    if (g?.status !== 'active' || m?.baseline === undefined || m.baselineAt === undefined) return;
    if (this.readings(goalId, 1).length || (!restated && this.setAside(goalId))) return;
    this.addReading(goalId, m.baseline, m.baselineBy ?? by, { at: m.baselineAt, note: `baseline${m.source ? ` (${m.source})` : ''}` });
  }

  /** The readings that count, newest first: those in the metric's current unit. Dollars and percentages on
   *  one line are not a trend. The rest stay in the table and on the timeline, and count again if the unit
   *  is changed back. */
  readings(goalId: string, limit = 60): GoalReading[] {
    const other = this.otherUnits(goalId).map((u) => u.unit);
    return this.db
      .prepare(`SELECT * FROM goal_readings WHERE goal_id = ?${other.length ? ` AND (unit IS NULL OR unit NOT IN (${other.map(() => '?').join(', ')}))` : ''}
                ORDER BY at DESC, created_at DESC LIMIT ?`)
      .all<ReadingRow>(goalId, ...other, limit)
      .map(toReading);
  }

  private otherUnits(goalId: string): Array<{ unit: string; count: number; last: number }> {
    const unit = this.get(goalId)?.metric?.unit;
    if (!unit) return [];
    return this.db
      .prepare('SELECT unit, COUNT(*) AS count, MAX(created_at) AS last FROM goal_readings WHERE goal_id = ? AND unit IS NOT NULL GROUP BY unit')
      .all<{ unit: string; count: number; last: number }>(goalId)
      .filter((r) => !sameUnit(r.unit, unit));
  }

  /** What a unit change left out of the record. Undefined when nothing was. */
  private setAside(goalId: string): { count: number; units: string[]; last: number } | undefined {
    const rows = this.otherUnits(goalId);
    return rows.length ? { count: rows.reduce((n, r) => n + r.count, 0), units: rows.map((r) => r.unit), last: Math.max(...rows.map((r) => r.last)) } : undefined;
  }

  /**
   * The deterministic performance review of ONE goal's metric.
   *
   * Every verdict needs a denominator and a sample, so nothing is called failing on thin evidence:
   * `flat`/`regressing` need at least {@link MIN_READINGS} readings spanning at least the metric's own
   * expected interval, and "no movement" means movement smaller than {@link FLAT_BAND} of the distance
   * to target (or of the baseline when there's no target) — never exact equality, which real numbers
   * essentially never satisfy.
   *
   * Movement is judged on the last 30 days (or one interval, for a number read less often), not since the
   * first reading: a number that fell for two months and has climbed for one is moving the right way, and
   * calling it failing until it passes its oldest value hides the work that turned it round.
   *
   * `unmeasured` outranks the movement verdicts: if nobody has taken a reading lately, no claim about
   * whether the work is working can be honest.
   */
  metricStatus(goalId: string, now = Date.now()): GoalMetricStatus | undefined {
    const g = this.get(goalId);
    if (!g?.metric) return undefined;
    const metric = g.metric;
    const rows = this.readings(goalId, 200);
    const latest = rows[0];
    const first = rows[rows.length - 1];
    const aside = this.setAside(goalId);
    const base = { metric, latest, first, readings: rows.length, ...(aside ? { setAside: { count: aside.count, units: aside.units } } : {}) };
    if (!latest) {
      // A metric defined but never measured is only a finding once a reading was actually due.
      const dueAfter = Math.max(g.createdAt, aside?.last ?? 0) + metric.everyDays * 86_400_000;
      return { ...base, verdict: now > dueAfter ? 'unmeasured' : 'new' };
    }
    const staleDays = Math.floor((now - latest.at) / 86_400_000);
    const from = first?.value ?? metric.baseline;
    const moved = from !== undefined ? latest.value - from : undefined;
    const recent = rows.length > 1 ? recentChange(rows, Math.max(RECENT_DAYS, metric.everyDays)) : undefined;
    const better = (a: number, b: number) => (metric.direction === 'down' ? a < b : a > b);

    let percent: number | undefined;
    const anchor = metric.baseline ?? first?.value;
    if (metric.target !== undefined && anchor !== undefined && anchor !== metric.target) {
      percent = Math.max(0, Math.min(100, Math.round(((latest.value - anchor) / (metric.target - anchor)) * 100)));
    }

    // Target reached wins outright — a hit goal is not "flat" just because it stopped climbing.
    if (metric.target !== undefined && !better(metric.target, latest.value)) return { ...base, moved, recent, percent, staleDays, verdict: 'achieved' };
    // Nobody is measuring: say that rather than guessing at movement from a stale number.
    if (staleDays > metric.everyDays * 2) return { ...base, moved, recent, percent, staleDays, verdict: 'unmeasured' };
    if (rows.length < MIN_READINGS || !recent) return { ...base, moved, recent, percent, staleDays, verdict: 'new' };
    // Enough readings, but do they span enough TIME? Three readings in one afternoon prove nothing.
    const spanDays = (latest.at - (first?.at ?? latest.at)) / 86_400_000;
    if (spanDays < metric.everyDays) return { ...base, moved, recent, percent, staleDays, verdict: 'new' };

    const scale = Math.abs((metric.target !== undefined && anchor !== undefined ? metric.target - anchor : anchor ?? latest.value)) || Math.abs(latest.value) || 1;
    const band = scale * FLAT_BAND;
    if (Math.abs(recent.change) < band) return { ...base, moved, recent, percent, staleDays, verdict: 'flat' };
    return { ...base, moved, recent, percent, staleDays, verdict: better(recent.change, 0) ? 'measuring' : 'regressing' };
  }

  /** Active goals WITH a metric — the review sweep's input. */
  measured(tenant: string): Goal[] {
    return this.db
      .prepare("SELECT * FROM goals WHERE tenant = ? AND status = 'active' AND metric IS NOT NULL ORDER BY created_at")
      .all<GoalRow>(tenant)
      .map(toGoal);
  }

  /** Append one row to the append-only activity log. */
  private addEvent(goalId: string, kind: GoalEvent['kind'], body: string, author: string): void {
    this.db
      .prepare('INSERT INTO goal_events (id, goal_id, kind, body, author, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(newId('goalEvent'), goalId, kind, body, author, Date.now());
  }
}

/** Word tokens ORed as quoted FTS5 terms (quoting neutralises operator chars). '' → caller uses recency. */
function toFtsQuery(query?: string): string {
  if (!query) return '';
  const tokens = query.toLowerCase().match(/[a-z0-9]+/g);
  if (!tokens || !tokens.length) return '';
  return [...new Set(tokens)].map((t) => `"${t}"`).join(' OR ');
}

function toGoal(r: GoalRow): Goal {
  return {
    id: r.id, tenant: r.tenant, title: r.title, body: r.body, status: r.status as GoalStatus,
    target: r.target ?? undefined, metric: toMetric(r), owner: r.owner ?? undefined, parentId: r.parent_id ?? undefined,
    labels: JSON.parse(r.labels) as string[], dueAt: r.due_at ?? undefined,
    createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at, updatedBy: r.updated_by,
  };
}

/** The metric half of a goals row → {@link GoalMetric}. `metric` (the name) is the presence flag: no
 *  name, no metric, whatever the other columns hold. */
function toMetric(r: GoalRow): GoalMetric | undefined {
  if (!r.metric) return undefined;
  return {
    name: r.metric,
    unit: r.metric_unit ?? undefined,
    target: r.metric_target ?? undefined,
    baseline: r.metric_baseline ?? undefined,
    direction: r.metric_direction === 'down' ? 'down' : 'up',
    everyDays: r.metric_every_days ?? DEFAULT_EVERY_DAYS,
    source: r.metric_source ?? undefined,
    baselineAt: r.metric_baseline_at ?? undefined,
    baselineBy: r.metric_baseline_by ?? undefined,
  };
}

function toReading(r: ReadingRow): GoalReading {
  return { id: r.id, goalId: r.goal_id, value: r.value, at: r.at, source: r.source, note: r.note ?? undefined, createdAt: r.created_at };
}

/** A stored `goal_events` row → the shared {@link GoalEvent} shape (no `task`; that's timeline-derived). */
function toEvent(r: EventRow): GoalEvent {
  return {
    id: r.id, goalId: r.goal_id, kind: r.kind as GoalEvent['kind'], body: r.body ?? undefined,
    author: r.author, createdAt: r.created_at,
  };
}
