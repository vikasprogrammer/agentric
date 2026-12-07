/**
 * **Event-driven waits** — "resume this conversation when X happens", checked by the server for free.
 *
 * Why (fleet review 2026-12-05): an agent blocked on something only a person or GitHub can do had two
 * options, both bad. It could end and hope (a PR "awaiting founder merge" was reported 127 times in 14
 * days, and nothing ever told the agent it merged, so the follow-up verification it promised never ran),
 * or it could `schedule` itself to come back and look. 452 self-scheduled check-back runs fired in the same
 * window and 203 of them (45%) reported some version of "still blocked, no change" — a full LLM session,
 * cold-started on its transcript, to read one status. One agent checked a Google Ads connection daily for
 * thirteen days while the request card sat unseen.
 *
 * A wait is a row the scheduler re-evaluates with plain code (a GitHub API read, a Composio account list,
 * a task row, a vault row). Nothing spawns until the condition is true; then ONE wake-up is enqueued,
 * pinned to the waiting transcript ({@link WAKE_KIND_ANSWER}), so the conversation that asked picks its
 * own plan back up — never a sibling run of the same agent.
 *
 * Conditions (`kind` → `target`):
 *  - `pr`         `owner/repo#n`        → merged, or closed without merging (both end the wait; the message
 *                                          says which). Read with the run-as member's GitHub token, then
 *                                          the App bot token, then anonymously (public repos).
 *  - `connection` `<toolkit>`           → an ACTIVE Composio account for it on the shelf the request named:
 *                                          the company entity or the run-as member's. A dismissed
 *                                          `connection.request` card ends it as `dismissed`.
 *  - `task`       `tsk_…`               → `done` (default): the task is done or cancelled; `accepted`: it
 *                                          left `proposed`.
 *  - `secret`     `KEY`                 → the vault row the agent can read (its own principal or `*`) was
 *                                          written after the wait began; a dismissed `secret.request` card
 *                                          ends it as `dismissed`.
 *
 * Outcomes are `met` / `dismissed` / `expired` (deadline, default {@link DEFAULT_DAYS} days) / `cancelled`
 * (the agent's own `wait_cancel`). met, dismissed and expired each wake the agent once — an expiry is
 * still news ("nothing happened in 14 days: escalate, re-wait or drop it"), and it replaces the 14 daily
 * runs that would have said the same thing. Audited `wait.created` / `wait.met` / `wait.dismissed` /
 * `wait.expired` / `wait.cancelled`.
 *
 * Governance posture: read-only and spawn-free until resolution. The checks read metadata with tokens the
 * workspace already holds and write nothing back; the wake-up is the same governed resume a durable answer
 * uses, acting as the same run-as identity.
 */
import { newId } from '../id';
import type { AgentOS } from '../kernel';
import type { TerminalManager } from '../terminal';
import type { Member } from '../types';
import { WAKE_KIND_ANSWER, type WakeupQueue } from './wakeups';
import { pullRequest, type PullRequestInfo } from '../connectors/github';
import { listConnectedAccounts, serviceUserId } from '../connectors/composio';
import { GithubIdentity } from './github-identity';

export type WaitKind = 'pr' | 'connection' | 'task' | 'secret';
export type WaitStatus = 'waiting' | 'met' | 'dismissed' | 'expired' | 'cancelled';

/** Default deadline, and the bounds an agent may pick from. */
export const DEFAULT_DAYS = 14;
export const MAX_DAYS = 30;
/** Most open waits one agent may hold — a runaway loop filing waits is bounded like `schedule`. */
export const MAX_WAITING_PER_AGENT = 25;
/** How often a network-backed condition is re-read. Local ones (task, secret) are read every sweep. */
export const RECHECK_MS: Record<WaitKind, number> = { pr: 10 * 60_000, connection: 5 * 60_000, task: 0, secret: 0 };
/** Most waits evaluated in one sweep — bounds a backlog's cost on any single tick. */
const MAX_PER_SWEEP = 100;

export interface WaitRow {
  id: string;
  agent: string;
  session_id: string;
  transcript: string;
  run_as: string | null;
  kind: WaitKind;
  target: string;
  scope: string | null;
  until_state: string | null;
  then_text: string;
  label: string;
  status: WaitStatus;
  origin: string;
  checks: number;
  last_error: string | null;
  detail: string | null;
  created_at: number;
  expires_at: number;
  next_check_at: number;
  resolved_at: number | null;
}

export interface WaitSpec {
  kind: WaitKind;
  target: string;
  scope?: 'company' | 'personal';
  until?: 'done' | 'accepted';
  /** Human-readable name of the thing, e.g. "PR acme/api#12". */
  label: string;
}

/** What a check found. `pending` = keep waiting; anything else resolves the wait. */
export type WaitVerdict =
  | { state: 'pending'; error?: string }
  | { state: 'met' | 'dismissed'; detail: string };

/** Network reads, injectable so tests never touch GitHub or Composio. */
export interface WaitDeps {
  pr(owner: string, repo: string, number: number, runAs: string | null): Promise<PullRequestInfo | { error: string }>;
  connections(entity: string): Promise<Array<{ toolkit: string; status: string }>>;
}

const PR_URL_RE = /github\.com\/([A-Za-z0-9][\w.-]*)\/([A-Za-z0-9][\w.-]*)\/pulls?\/(\d+)/;
const PR_SHORT_RE = /^([A-Za-z0-9][\w.-]*)\/([A-Za-z0-9][\w.-]*)#(\d+)$/;

/** Parse what the agent passed into one condition, or say plainly what was wrong. Pure. */
export function parseWaitSpec(input: {
  pr?: unknown; connection?: unknown; scope?: unknown; task?: unknown; until?: unknown; secret?: unknown;
}): { ok: true; spec: WaitSpec } | { ok: false; error: string } {
  const given = (['pr', 'connection', 'task', 'secret'] as const).filter((k) => input[k] != null && String(input[k]).trim() !== '');
  if (given.length !== 1) {
    return { ok: false, error: 'give exactly ONE of pr, connection, task or secret — e.g. wait_for({ pr: "acme/api#12", then: "verify the fix on staging" })' };
  }
  const kind = given[0];
  const raw = String(input[kind]).trim();
  if (kind === 'pr') {
    const m = raw.match(PR_URL_RE) ?? raw.match(PR_SHORT_RE);
    if (!m) return { ok: false, error: 'pr must be a GitHub PR URL or "owner/repo#123"' };
    const target = `${m[1]}/${m[2]}#${Number(m[3])}`;
    return { ok: true, spec: { kind, target, label: `PR ${target}` } };
  }
  if (kind === 'connection') {
    const toolkit = raw.toLowerCase();
    if (!/^[a-z0-9_-]{1,64}$/.test(toolkit)) return { ok: false, error: 'connection must be a Composio toolkit slug, e.g. "gmail" or "googleads"' };
    const scope = input.scope === 'personal' ? 'personal' : input.scope === 'company' ? 'company' : undefined;
    return { ok: true, spec: { kind, target: toolkit, scope, label: `the ${toolkit} connection` } };
  }
  if (kind === 'task') {
    if (!/^tsk_[\w-]{4,64}$/.test(raw)) return { ok: false, error: 'task must be a task id like "tsk_0123abcd"' };
    const until = input.until === 'accepted' ? 'accepted' : 'done';
    return { ok: true, spec: { kind, target: raw, until, label: `task ${raw}` } };
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(raw)) return { ok: false, error: 'secret must be a vault key name like "STRIPE_API_KEY"' };
  return { ok: true, spec: { kind: 'secret', target: raw, label: `the secret ${raw}` } };
}

/** The default network reads: GitHub (member token → bot token → anonymous) and Composio. */
export function defaultWaitDeps(os: AgentOS): WaitDeps {
  return {
    async pr(owner, repo, number, runAs) {
      const gh = new GithubIdentity(os);
      const tokens: string[] = [];
      if (runAs) {
        const mine = await gh.ensureFresh(runAs).catch(() => undefined);
        if (mine?.token && !gh.isExpired(mine)) tokens.push(mine.token);
      }
      const bot = await gh.ensureBotToken(Date.now(), 'system', owner).catch(() => undefined);
      if (bot?.token) tokens.push(bot.token);
      let last: { error: string } = { error: 'lookup failed' };
      for (const t of tokens.length ? tokens : [undefined]) {
        const info = await pullRequest(t, owner, repo, number);
        if (!('error' in info)) return info;
        last = info;
        if (!/\b40[34]\b/.test(info.error)) break;
      }
      return last;
    },
    async connections(entity) {
      const key = os.settings.composioApiKey();
      return key ? listConnectedAccounts(key, entity) : [];
    },
  };
}

export class AgentWaits {
  private sweeping = false;

  constructor(
    private readonly os: AgentOS,
    private readonly tm: TerminalManager,
    private readonly wakeups: WakeupQueue,
    private readonly deps: WaitDeps = defaultWaitDeps(os),
  ) {}

  /**
   * Start waiting. Checks the condition FIRST: something already true is answered on the spot
   * (`already`) and stores nothing. An identical open wait from the same agent (same kind + target) is
   * refreshed — new instruction, new deadline, the newest transcript — rather than stacked. "Identical" includes
   * the task `until` and the connection scope: waiting for a task to be accepted and for it to be done are
   * two different things.
   */
  async create(input: {
    agent: string; sessionId: string; transcript: string; runAs?: string | null;
    spec: WaitSpec; then: string; days?: number; origin?: 'tool' | 'auto';
  }, now = Date.now()): Promise<
    | { ok: true; status: 'waiting' | 'updated'; id: string; expiresAt: number }
    | { ok: true; status: 'already'; detail: string }
    | { ok: false; error: string }
  > {
    const { agent, spec } = input;
    const then = input.then.trim().slice(0, 2000);
    if (!then) return { ok: false, error: 'say what to do when it happens (`then`) — the resumed run reads it as its next instruction' };
    if (!input.transcript) return { ok: false, error: 'this session has no resumable conversation (non-claude runtime?) — use schedule instead' };
    const days = Math.min(MAX_DAYS, Math.max(1 / 24, Number.isFinite(input.days) ? Number(input.days) : DEFAULT_DAYS));
    const expiresAt = now + Math.round(days * 86_400_000);
    const scope = spec.kind === 'connection' ? (spec.scope ?? (input.runAs ? 'personal' : 'company')) : null;
    if (spec.kind === 'connection' && scope === 'personal' && !input.runAs) {
      return { ok: false, error: 'this run has no personal identity — wait on scope:"company" instead' };
    }
    const probe = this.rowFor({ ...input, then, scope, expiresAt, now, origin: input.origin ?? 'tool' });
    const verdict = await this.evaluate(probe);
    if (verdict.state !== 'pending') return { ok: true, status: 'already', detail: verdict.detail };

    const existing = this.os.db
      .prepare("SELECT id FROM agent_waits WHERE agent = ? AND kind = ? AND target = ? AND IFNULL(until_state,'') = ? AND IFNULL(scope,'') = ? AND status = 'waiting'")
      .get<{ id: string }>(agent, spec.kind, spec.target, spec.until ?? '', scope ?? '');
    if (existing) {
      this.os.db
        .prepare("UPDATE agent_waits SET session_id = ?, transcript = ?, run_as = ?, then_text = ?, expires_at = ?, origin = CASE WHEN ? = 'auto' THEN 'auto' ELSE origin END, updated_at = ? WHERE id = ?")
        .run(input.sessionId, input.transcript, input.runAs ?? null, then, expiresAt, input.origin ?? 'tool', now, existing.id);
      this.audit(input.sessionId, agent, 'wait.updated', { id: existing.id, kind: spec.kind, target: spec.target, expiresAt });
      return { ok: true, status: 'updated', id: existing.id, expiresAt };
    }
    const open = this.os.db
      .prepare("SELECT COUNT(*) AS n FROM agent_waits WHERE agent = ? AND status = 'waiting'")
      .get<{ n: number }>(agent)?.n ?? 0;
    if (open >= MAX_WAITING_PER_AGENT) {
      return { ok: false, error: `you already have ${open} open waits (max ${MAX_WAITING_PER_AGENT}) — cancel some with wait_cancel first` };
    }
    const id = newId('wait');
    this.os.db
      .prepare(`INSERT INTO agent_waits (id, tenant, agent, session_id, transcript, run_as, kind, target, scope, until_state, then_text, label,
                  status, origin, checks, last_error, detail, created_at, updated_at, expires_at, next_check_at, resolved_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'waiting',?,1,?,NULL,?,?,?,?,NULL)`)
      .run(id, this.os.tenant, agent, input.sessionId, input.transcript, input.runAs ?? null, spec.kind, spec.target, scope,
        spec.until ?? null, then, spec.label, input.origin ?? 'tool', verdict.state === 'pending' ? verdict.error ?? null : null,
        now, now, expiresAt, now + RECHECK_MS[spec.kind]);
    this.audit(input.sessionId, agent, 'wait.created', { id, kind: spec.kind, target: spec.target, scope, until: spec.until, expiresAt, origin: input.origin ?? 'tool' });
    return { ok: true, status: 'waiting', id, expiresAt };
  }

  /** The agent drops one of its own open waits. */
  cancel(id: string, agent: string, sessionId = '-', now = Date.now()): boolean {
    const r = this.os.db
      .prepare("UPDATE agent_waits SET status = 'cancelled', resolved_at = ?, updated_at = ? WHERE id = ? AND agent = ? AND status = 'waiting'")
      .run(now, now, id, agent);
    if (r.changes) this.audit(sessionId, agent, 'wait.cancelled', { id });
    return r.changes > 0;
  }

  /** Open waits — one agent's, or every agent's. Newest first. */
  open(agent?: string): WaitRow[] {
    return agent
      ? this.os.db.prepare("SELECT * FROM agent_waits WHERE status = 'waiting' AND agent = ? ORDER BY created_at DESC").all<WaitRow>(agent)
      : this.os.db.prepare("SELECT * FROM agent_waits WHERE status = 'waiting' ORDER BY created_at DESC").all<WaitRow>();
  }

  /**
   * The scheduler pass. Expires overdue waits, re-reads every due condition (deduping network reads within
   * the pass), and resolves what changed. Re-entrancy guarded: a slow GitHub read never stacks sweeps.
   */
  async sweep(now = Date.now()): Promise<{ checked: number; resolved: number; expired: number }> {
    if (this.sweeping) return { checked: 0, resolved: 0, expired: 0 };
    this.sweeping = true;
    let checked = 0;
    let resolved = 0;
    let expired = 0;
    try {
      const due = this.os.db
        .prepare("SELECT * FROM agent_waits WHERE status = 'waiting' AND (next_check_at <= ? OR expires_at <= ?) ORDER BY next_check_at LIMIT ?")
        .all<WaitRow>(now, now, MAX_PER_SWEEP);
      const memo = new Map<string, Promise<WaitVerdict>>();
      for (const w of due) {
        let verdict: WaitVerdict;
        try {
          const key = `${w.kind}|${w.target}|${w.scope ?? ''}|${w.until_state ?? ''}|${w.run_as ?? ''}|${w.agent}`;
          let p = memo.get(key);
          if (!p) { p = this.evaluate(w); memo.set(key, p); }
          verdict = await p;
        } catch (e) {
          verdict = { state: 'pending', error: e instanceof Error ? e.message : String(e) };
        }
        checked++;
        if (verdict.state !== 'pending') {
          if (this.resolve(w, verdict.state, verdict.detail, now)) resolved++;
          continue;
        }
        if (w.expires_at <= now) {
          if (this.resolve(w, 'expired', this.expiredDetail(w, now), now)) expired++;
          continue;
        }
        this.os.db
          .prepare('UPDATE agent_waits SET checks = checks + 1, last_error = ?, next_check_at = ?, updated_at = ? WHERE id = ?')
          .run(verdict.error ?? null, now + Math.max(RECHECK_MS[w.kind], 30_000), now, w.id);
      }
    } finally {
      this.sweeping = false;
    }
    return { checked, resolved, expired };
  }

  // ── internals ─────────────────────────────────────────────────────────────

  private rowFor(x: { agent: string; sessionId: string; transcript: string; runAs?: string | null; spec: WaitSpec; then: string; scope: string | null; expiresAt: number; now: number; origin: string }): WaitRow {
    return {
      id: '-', agent: x.agent, session_id: x.sessionId, transcript: x.transcript, run_as: x.runAs ?? null,
      kind: x.spec.kind, target: x.spec.target, scope: x.scope, until_state: x.spec.until ?? null, then_text: x.then,
      label: x.spec.label, status: 'waiting', origin: x.origin, checks: 0, last_error: null, detail: null,
      created_at: x.now, expires_at: x.expiresAt, next_check_at: x.now, resolved_at: null,
    };
  }

  /** Read one condition. Never throws for an expected miss; a transport failure is `pending` + error. */
  async evaluate(w: WaitRow): Promise<WaitVerdict> {
    switch (w.kind) {
      case 'pr': {
        const m = w.target.match(PR_SHORT_RE);
        if (!m) return { state: 'pending', error: 'unparseable PR target' };
        const info = await this.deps.pr(m[1], m[2], Number(m[3]), w.run_as);
        if ('error' in info) return { state: 'pending', error: info.error };
        const title = info.title ? ` "${info.title}"` : '';
        if (info.merged) return { state: 'met', detail: `${w.label}${title} was MERGED${info.mergedAt ? ` at ${iso(info.mergedAt)}` : ''}.` };
        if (info.state === 'closed') return { state: 'met', detail: `${w.label}${title} was CLOSED WITHOUT MERGING${info.updatedAt ? ` (${iso(info.updatedAt)})` : ''}.` };
        return { state: 'pending' };
      }
      case 'connection': {
        if (this.cardStatus('connection.request', w, '$.toolkit', 'rejected')) {
          return { state: 'dismissed', detail: `A human DISMISSED your request to connect ${w.target} — it will not be connected.` };
        }
        const entity = w.scope === 'personal' && w.run_as
          ? this.os.team.getMember(w.run_as)?.email ?? ''
          : serviceUserId(this.os.tenant);
        if (!entity) return { state: 'pending', error: 'the member this connection is for no longer exists' };
        const accounts = await this.deps.connections(entity);
        const live = accounts.some((a) => a.toolkit.toLowerCase() === w.target && a.status.toUpperCase() === 'ACTIVE');
        return live
          ? { state: 'met', detail: `${w.target} is now CONNECTED (${w.scope ?? 'company'}). This resumed session was launched after it connected, so its tools are available to you now.` }
          : { state: 'pending' };
      }
      case 'task': {
        const t = this.os.tasks.get(w.target);
        if (!t) return { state: 'dismissed', detail: `${w.label} no longer exists.` };
        const name = `${w.label} "${t.title}"`;
        if (w.until_state === 'accepted') {
          if (t.status === 'cancelled') return { state: 'dismissed', detail: `${name} was DISMISSED (cancelled) instead of accepted.` };
          if (t.status !== 'proposed') return { state: 'met', detail: `${name} was ACCEPTED — it is now ${t.status}.` };
          return { state: 'pending' };
        }
        if (t.status === 'done' || t.status === 'cancelled') {
          const note = this.lastTaskNote(t.id);
          return { state: 'met', detail: `${name} is now ${t.status.toUpperCase()}.${note ? ` Last note: ${note}` : ''} (task_get "${t.id}" for the full record.)` };
        }
        return { state: 'pending' };
      }
      case 'secret': {
        const row = this.os.db
          .prepare('SELECT MAX(updated_at) AS at FROM secrets WHERE tenant = ? AND key = ? AND principal IN (?, \'*\')')
          .get<{ at: number | null }>(this.os.tenant, w.target, w.agent);
        if ((row?.at && row.at >= w.created_at) || this.cardStatus('secret.request', w, '$.key', 'fulfilled')) {
          return { state: 'met', detail: `${w.target} was provided for you — secret_get "${w.target}" to use it (or it is a shell env var in this resumed session, if it was injected).` };
        }
        if (this.cardStatus('secret.request', w, '$.key', 'rejected')) {
          return { state: 'dismissed', detail: `A human DISMISSED your request for ${w.target} — it will not be provided.` };
        }
        return { state: 'pending' };
      }
    }
  }

  /**
   * The state of this agent's NEWEST request card for the wait's target — only for a wait the request
   * itself started (`origin: 'auto'`). Newest, not "any": an agent that re-asks after a dismissal has a
   * fresh open card, and the old rejection must not end the new wait. A hand-made `wait_for` ignores cards
   * entirely, so an old dismissal of a request it never made cannot answer it.
   */
  private cardStatus(type: string, w: WaitRow, path: '$.key' | '$.toolkit', status: 'rejected' | 'fulfilled'): boolean {
    if (w.origin !== 'auto') return false;
    const row = this.os.db
      .prepare(`SELECT status FROM messages WHERE type = ? AND agent = ? AND lower(json_extract(args, '${path}')) = lower(?) ORDER BY created_at DESC LIMIT 1`)
      .get<{ status: string }>(type, w.agent, w.target);
    return row?.status === status;
  }

  private lastTaskNote(taskId: string): string {
    const one = (this.os.tasks.latestNote(taskId) ?? '').replace(/\s+/g, ' ').trim();
    return one.length > 400 ? `${one.slice(0, 399)}…` : one;
  }

  private expiredDetail(w: WaitRow, now: number): string {
    const days = Math.max(1, Math.round((now - w.created_at) / 86_400_000));
    return `Stopped waiting on ${w.label} after ${days} day${days === 1 ? '' : 's'} — it never happened.`;
  }

  /** Settle a wait and wake the conversation that asked. Returns false if another pass got there first. */
  private resolve(w: WaitRow, status: 'met' | 'dismissed' | 'expired', detail: string, now: number): boolean {
    const r = this.os.db
      .prepare("UPDATE agent_waits SET status = ?, detail = ?, resolved_at = ?, updated_at = ? WHERE id = ? AND status = 'waiting'")
      .run(status, detail, now, now, w.id);
    if (!r.changes) return false;
    this.audit(w.session_id, w.agent, `wait.${status}`, { id: w.id, kind: w.kind, target: w.target, waitedHours: Math.round((now - w.created_at) / 360_000) / 10, checks: w.checks });
    const next = status === 'met'
      ? `You asked to be resumed with: ${w.then_text}`
      : status === 'dismissed'
        ? `You had planned: ${w.then_text}\nThat can't happen now. Decide what to do instead, and say so in your report.`
        : `You had planned: ${w.then_text}\nDecide now: wait again (wait_for), tell the person who can unblock it (notify), or drop it — and say which in your report.`;
    try {
      this.wakeups.enqueue({
        agent: w.agent,
        source: `wait:${w.id}`,
        kind: WAKE_KIND_ANSWER,
        transcript: w.transcript,
        runAs: w.run_as ?? undefined,
        title: status === 'met' ? `Resumed: ${w.label} — done` : `Resumed: ${w.label} — ${status}`,
        message: `⏰ Something you were waiting on has an outcome (wait ${w.id}).\n${detail}\n\n${next}`,
      });
    } catch {
      // the wait is settled and audited; a wake queue failure must not re-open it every tick
    }
    return true;
  }

  private audit(sessionId: string, agent: string, type: string, data: Record<string, unknown>): void {
    this.os.audit.append({ ts: Date.now(), runId: sessionId || '-', tenant: this.os.tenant, principal: `agent:${agent}`, type, data });
  }
}

/**
 * Open PR waits a given person is the one to unblock: the run acts as them, or (no run-as) they are an
 * owner/admin. The Decisions digest lists these as "merge" items — the structured "PR waiting on your
 * merge" signal it had no source for. Reads the table directly so the digest needs no runtime handle.
 */
export function prWaitsFor(db: AgentOS['db'], member: Member): WaitRow[] {
  const admin = member.role === 'owner' || member.role === 'admin';
  return db
    .prepare("SELECT * FROM agent_waits WHERE status = 'waiting' AND kind = 'pr' ORDER BY created_at")
    .all<WaitRow>()
    .filter((w) => (w.run_as ? w.run_as === member.id : admin));
}

function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}
