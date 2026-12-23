/**
 * The **Decisions digest** — once a day, each person gets ONE message listing everything waiting on THEM.
 *
 * Why (fleet review 2026-12-05): most `partial` outcomes across the fleet were an agent waiting on a person
 * — green PRs waiting on a merge, a campaign waiting three days on one marketer, a connector request nobody
 * saw for thirteen days. Every one of those had already been pinged ONCE, the moment it was raised, and
 * then sank under the day's other pings. Questions took 7–35 h on average to answer. What was missing was
 * not another real-time ping but a standing list: "here is what is still on you, oldest first".
 *
 * What counts is exactly what the console's bell and Inbox "Needs you" show the person: every card the feed
 * stamps `needsYou` in their `mine` scope (`src/state/open-decisions.ts`). A session waiting for input is
 * not one: it is a transient "the TUI is idle" ping, stale by morning.
 *
 * Below that, **what finished**: tasks (and runs) this person chose to hear about once a day instead of one
 * DM each. "Task done" is held here by default ({@link finishedFor}). Finished work alone is enough to send.
 *
 * Noise rules (it is a DM to a human — the cost of a wrong one is someone muting the bot):
 *  - decisions trigger it only when at least one has waited {@link MIN_WAIT_MS} but less than {@link STALE_MS} (a
 *    fresh item already got its own ping; an ancient one is backlog, shown as one cleanup line);
 *  - at most once per person per server-local day, at/after `decisionsDigestHour` (guarded on the
 *    `decisions.digest.sent` / `.undeliverable` audit, so a restart never re-sends);
 *  - a person with no linked chat account is recorded once a day and skipped — never retried hourly.
 *
 * It also reports each person's own **time to decide** (median, last 30 days, from `approvals.resolved_by`
 * + `questions.answered_by`) — a number about them, shown to them; owners/admins additionally get one line
 * per teammate with something waiting. Deterministic, no model call.
 */
import type { AgentOS } from '../kernel';
import type { FeedMessage, TerminalManager } from '../terminal';
import type { Member } from '../types';
import { chatLink, consolePage, type ChatPlatform } from '../governance/chat-links';
import type { OpenDecisionKind } from '../state/open-decisions';
import { localDayBounds } from './digest';
import { prWaitsFor } from './waits';

/** An item must have waited this long to earn a place in a digest that is otherwise empty. */
export const MIN_WAIT_MS = 4 * 3_600_000;
/** Items older than this are listed as one "probably stale" count, never itemised, and never trigger a DM:
 *  live inboxes hold open cards months old (138 days on one tenant), and leading with — or nagging daily
 *  about — that backlog is what would get the bot muted. */
export const STALE_MS = 14 * 24 * 3_600_000;
/** Window for the time-to-decide stat. */
export const STATS_WINDOW_MS = 30 * 24 * 3_600_000;
/** Most items listed in one message (overflow → "+N more"). */
const MAX_ITEMS = 10;

export type DecisionKind = OpenDecisionKind | 'merge';

export interface DecisionItem {
  id: string;
  kind: DecisionKind;
  agent: string;
  title: string;
  createdAt: number;
}

export interface DecisionStats {
  /** Decisions this person made in the window (approvals resolved + questions answered). */
  decided: number;
  /** Median hours from asked → decided; null when nothing was decided. */
  medianHours: number | null;
}

export interface TeamLine { member: Member; waiting: number; oldestAt: number; stats: DecisionStats }

/**
 * What a person must act on, oldest first. `mine`-scoped (addressed to them), like the Inbox default. With
 * `os`, also every PR an agent is `wait_for`-ing a merge on where this person is the one to merge it
 * (edge/waits.ts) — one item per PR, however many agents wait on it.
 */
export function decisionsFor(tm: TerminalManager, member: Member, os?: AgentOS): DecisionItem[] {
  const out: DecisionItem[] = [];
  for (const m of tm.listMessages(member, 'mine')) {
    const kind = m.needsYou;
    if (!kind) continue;
    out.push({ id: m.id, kind, agent: m.agent || '', title: titleOf(m, kind), createdAt: m.createdAt });
  }
  if (os) {
    const seen = new Set<string>();
    for (const w of prWaitsFor(os.db, member)) {
      if (seen.has(w.target)) continue;
      seen.add(w.target);
      const [repo, num] = w.target.split('#');
      out.push({ id: w.id, kind: 'merge', agent: w.agent, title: `PR ${w.target} — https://github.com/${repo}/pull/${num}`, createdAt: w.created_at });
    }
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

function titleOf(m: FeedMessage, kind: DecisionKind): string {
  const brief = (m.args as { brief?: { headline?: string } } | undefined)?.brief;
  const task = (m.args as { taskTitle?: string } | undefined)?.taskTitle;
  const raw = kind === 'approval' ? (brief?.headline || m.title)
    : kind === 'question' ? (m.body || m.title)
    : kind === 'blocked' ? (task ? `Blocked: ${task}` : m.title)
    : kind === 'proposed' ? `${m.title}${m.body ? ` — ${m.body.split('\n')[0]}` : ''}`
    : m.title;
  return oneLine(raw);
}

export interface FinishedItem { id: string; kind: 'task' | 'run'; title: string; agent: string; at: number }

/** How far back the finished list reaches when the last digest is older than that (or never went out). */
export const FINISHED_WINDOW_MS = 3 * 24 * 3_600_000;
const MAX_FINISHED = 8;

/**
 * Work that finished since this person's last digest and was HELD for it: the notifiers put the member's id
 * in `daily` on the audit row instead of sending a DM (tenant-registry.ts `byDmChoice`), so this list is
 * exactly the DMs that didn't go out. Newest first; a task finished twice counts once, and a run that did a
 * listed task is not listed again.
 */
export function finishedFor(os: AgentOS, member: Member, now = Date.now()): FinishedItem[] {
  const last = os.db
    .prepare("SELECT MAX(ts) AS ts FROM audit_events WHERE type = 'decisions.digest.sent' AND ts >= ? AND json_extract(data, '$.member') = ?")
    .get<{ ts: number | null }>(now - FINISHED_WINDOW_MS, member.id)?.ts;
  const rows = os.db
    .prepare(`SELECT ts, type, run_id, data FROM audit_events
              WHERE type IN ('task.notified','session.event.notified') AND ts > ? AND data LIKE ? ORDER BY ts DESC`)
    .all<{ ts: number; type: string; run_id: string; data: string }>(last ?? now - FINISHED_WINDOW_MS, `%"daily":[%"${member.id}"%`);
  const taskRow = os.db.prepare('SELECT title, assignee, status FROM tasks WHERE id = ?');
  const runRow = os.db.prepare('SELECT title, agent, spawned_by FROM term_sessions WHERE id = ?');
  const out: FinishedItem[] = [];
  const seen = new Set<string>();
  const runs: { item: FinishedItem; task?: string }[] = [];
  for (const r of rows) {
    if (r.type === 'task.notified') {
      const id = (JSON.parse(r.data) as { id?: string }).id ?? '';
      const t = taskRow.get<{ title: string; assignee: string | null; status: string }>(id);
      if (!t || t.status !== 'done' || seen.has(id)) continue; // reopened since: not finished any more
      seen.add(id);
      out.push({ id, kind: 'task', title: oneLine(t.title), agent: t.assignee?.startsWith('agent:') ? t.assignee.slice(6) : '', at: r.ts });
    } else {
      const s = runRow.get<{ title: string; agent: string; spawned_by: string | null }>(r.run_id);
      if (!s || seen.has(r.run_id)) continue;
      seen.add(r.run_id);
      runs.push({ item: { id: r.run_id, kind: 'run', title: oneLine(s.title), agent: s.agent, at: r.ts }, task: s.spawned_by?.startsWith('task:') ? s.spawned_by.slice(5) : undefined });
    }
  }
  for (const r of runs) if (!r.task || !seen.has(r.task)) out.push(r.item);
  return out.sort((a, b) => b.at - a.at);
}

function oneLine(s: string): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > 140 ? `${one.slice(0, 139)}…` : one;
}

/** A person's own decision speed over the last 30 days. */
export function decisionStats(os: AgentOS, member: Member, now = Date.now()): DecisionStats {
  const since = now - STATS_WINDOW_MS;
  const rows = os.db
    .prepare(`SELECT resolved_at - created_at AS d FROM approvals WHERE resolved_by = ? AND status IN ('approved','rejected') AND resolved_at >= ?
              UNION ALL
              SELECT answered_at - created_at AS d FROM questions WHERE answered_by = ? AND status = 'answered' AND answered_at >= ?`)
    .all<{ d: number | null }>(member.email, since, member.email, since)
    .map((r) => r.d)
    .filter((d): d is number => typeof d === 'number' && d >= 0)
    .sort((a, b) => a - b);
  if (!rows.length) return { decided: 0, medianHours: null };
  const mid = Math.floor(rows.length / 2);
  const median = rows.length % 2 ? rows[mid] : (rows[mid - 1] + rows[mid]) / 2;
  return { decided: rows.length, medianHours: Math.round((median / 3_600_000) * 10) / 10 };
}

/** One line per OTHER active teammate with something waiting on them, slowest-oldest first. */
export function teamLines(os: AgentOS, tm: TerminalManager, self: Member, now = Date.now()): TeamLine[] {
  const out: TeamLine[] = [];
  for (const m of os.team.listMembers()) {
    if (m.id === self.id || m.status !== 'active') continue;
    const items = decisionsFor(tm, m, os).filter((i) => now - i.createdAt < STALE_MS);
    if (!items.length) continue;
    out.push({ member: m, waiting: items.length, oldestAt: items[0].createdAt, stats: decisionStats(os, m, now) });
  }
  return out.sort((a, b) => a.oldestAt - b.oldestAt);
}

export function ago(ms: number): string {
  const h = ms / 3_600_000;
  if (h < 1) return `${Math.max(1, Math.round(ms / 60_000))}m`;
  if (h < 48) return `${Math.round(h)}h`;
  return `${Math.round(h / 24)}d`;
}

const ICON: Record<DecisionKind, string> = { approval: '🟡', question: '❓', proposed: '📝', blocked: '⛔', review: '🔎', merge: '🔀' };
const NOUN: Record<DecisionKind, string> = { approval: 'approve', question: 'answer', proposed: 'accept or dismiss', blocked: 'unblock', review: 'review', merge: 'merge or close' };

/** The DM text, in one platform's markup. Pure. */
export function renderDecisions(
  platform: ChatPlatform,
  items: DecisionItem[],
  stats: DecisionStats,
  team: TeamLine[],
  origin: string,
  now = Date.now(),
  finished: FinishedItem[] = [],
): string {
  const b = (s: string) => (platform === 'slack' ? `*${s}*` : platform === 'discord' ? `**${s}**` : s);
  const stale = items.filter((i) => now - i.createdAt >= STALE_MS);
  items = items.filter((i) => now - i.createdAt < STALE_MS);
  const lines: string[] = [];
  const done = finishedLines(platform, finished, origin, b);
  if (!items.length && done.length) return done.join('\n'); // nothing to decide: just the news
  const oldest = items[0] ? ago(now - items[0].createdAt) : '';
  lines.push(`${b(`${items.length} ${items.length === 1 ? 'decision is' : 'decisions are'} waiting on you`)}${oldest ? ` — the oldest for ${oldest}` : ''}.`);
  for (const it of items.slice(0, MAX_ITEMS)) {
    lines.push(`${ICON[it.kind]} ${it.title}${it.agent ? ` — ${it.agent}` : ''} · ${NOUN[it.kind]} · ${ago(now - it.createdAt)}`);
  }
  if (items.length > MAX_ITEMS) lines.push(`…and ${items.length - MAX_ITEMS} more.`);
  if (stale.length) lines.push(`Plus ${stale.length} older item${stale.length === 1 ? '' : 's'} (up to ${ago(now - stale[0].createdAt)} old) — probably stale; answer or dismiss ${stale.length === 1 ? 'it' : 'them'} so this list stays honest.`);
  lines.push('', chatLink(platform, consolePage(origin, 'inbox'), 'Open your Inbox → Needs you'));
  if (stats.medianHours !== null) {
    lines.push(`Your median time to decide over the last 30 days: ${stats.medianHours}h (${stats.decided} decision${stats.decided === 1 ? '' : 's'}). Agents wait that long on each one.`);
  }
  if (team.length) {
    lines.push('', b('Waiting on your team'));
    for (const t of team.slice(0, 6)) {
      const speed = t.stats.medianHours !== null ? `, usually decides in ${t.stats.medianHours}h` : '';
      lines.push(`• ${t.member.name || t.member.email}: ${t.waiting} waiting, oldest ${ago(now - t.oldestAt)}${speed}`);
    }
    if (team.length > 6) lines.push(`• …and ${team.length - 6} more people.`);
  }
  if (done.length) lines.push('', ...done);
  return lines.join('\n');
}

function finishedLines(platform: ChatPlatform, finished: FinishedItem[], origin: string, b: (s: string) => string): string[] {
  if (!finished.length) return [];
  const tasks = finished.filter((f) => f.kind === 'task').length;
  const runs = finished.length - tasks;
  const count = [tasks ? `${tasks} task${tasks === 1 ? '' : 's'}` : '', runs ? `${runs} run${runs === 1 ? '' : 's'}` : ''].filter(Boolean).join(' and ');
  const lines = [b(`Finished since your last digest: ${count}`)];
  for (const f of finished.slice(0, MAX_FINISHED)) lines.push(`✅ ${f.title}${f.agent ? ` — ${f.agent}` : ''}`);
  if (finished.length > MAX_FINISHED) lines.push(`…and ${finished.length - MAX_FINISHED} more.`);
  lines.push(chatLink(platform, consolePage(origin, tasks ? 'tasks' : 'sessions'), tasks ? 'Open Tasks' : 'Open Sessions'));
  return lines;
}

export interface DecisionsSendResult { member: string; outcome: 'sent' | 'undeliverable' | 'nothing' | 'fresh' | 'stale' | 'already' }

/**
 * The scheduled hook (hourly upkeep tick). For every active member, once per server-local day at/after the
 * configured hour: build their list, skip when nothing in it has waited {@link MIN_WAIT_MS} and no held
 * finished work is due, otherwise deliver one DM via `deliver` (returns how many platforms it reached). Owners/admins get the
 * team lines too. Audited per member (`decisions.digest.sent` / `.undeliverable`).
 */
export async function maybeSendDecisions(
  os: AgentOS,
  tm: TerminalManager,
  deliver: (member: Member, text: (platform: ChatPlatform) => string) => Promise<number>,
  origin: string,
  now = new Date(),
  opts: { force?: boolean } = {},
): Promise<DecisionsSendResult[]> {
  if (!opts.force && (!os.settings.decisionsDigestEnabled() || now.getHours() < os.settings.decisionsDigestHour())) return [];
  const { start, iso } = localDayBounds(now);
  const t = now.getTime();
  const done = new Set(
    os.db.prepare("SELECT data FROM audit_events WHERE type IN ('decisions.digest.sent','decisions.digest.undeliverable') AND ts >= ?")
      .all<{ data: string }>(start)
      .map((r) => { try { return (JSON.parse(r.data) as { member?: string }).member ?? ''; } catch { return ''; } }),
  );
  const out: DecisionsSendResult[] = [];
  for (const member of os.team.listMembers()) {
    if (member.status !== 'active') continue;
    if (done.has(member.id)) { out.push({ member: member.id, outcome: 'already' }); continue; }
    const items = decisionsFor(tm, member, os);
    const finished = finishedFor(os, member, t);
    const current = items.filter((i) => t - i.createdAt < STALE_MS);
    if (!finished.length) {
      if (!items.length) { out.push({ member: member.id, outcome: 'nothing' }); continue; }
      if (!current.length) { out.push({ member: member.id, outcome: 'stale' }); continue; }
      if (t - current[0].createdAt < MIN_WAIT_MS) { out.push({ member: member.id, outcome: 'fresh' }); continue; }
    }
    const stats = decisionStats(os, member, t);
    const team = member.role === 'owner' || member.role === 'admin' ? teamLines(os, tm, member, t) : [];
    let reached = 0;
    try { reached = await deliver(member, (p) => renderDecisions(p, items, stats, team, origin, t, finished)); } catch { reached = 0; }
    const data = { member: member.id, iso, items: current.length, stale: items.length - current.length, finished: finished.length, oldestHours: current[0] ? Math.round((t - current[0].createdAt) / 3_600_000) : 0, byKind: countKinds(current), medianHours: stats.medianHours };
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: 'system', type: reached ? 'decisions.digest.sent' : 'decisions.digest.undeliverable', data });
    out.push({ member: member.id, outcome: reached ? 'sent' : 'undeliverable' });
  }
  return out;
}

function countKinds(items: DecisionItem[]): Record<string, number> {
  const c: Record<string, number> = {};
  for (const i of items) c[i.kind] = (c[i.kind] ?? 0) + 1;
  return c;
}
