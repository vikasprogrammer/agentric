/**
 * **Retros**: each agent reviews its own day and proposes changes to itself, and a human approves them.
 * See docs/retro-plan.md.
 *
 * Agents already rewrite their own prompts: 52 mid-run `agent_update` self-edits in 30 days on one tenant,
 * every one a reflex after a painful turn, none reviewed, all of them appends. That is how prompts reached
 * 10–24x their original size. A retro replaces the reflex with a once-a-day pass that:
 *
 *   1. starts from a DETERMINISTIC evidence pack ({@link buildPack}) built from what the OS observed
 *      (`outcome.ts` verdicts, gate denials, rejected approvals), not the agent's grade of its own effort;
 *   2. is skipped outright on a quiet day ({@link skipReason}): no session, no cost;
 *   3. runs as the agent itself, headless, with a narrowed tool offer and one new tool (`retro_propose`);
 *   4. files FINDINGS (title · reason · evidence · action), each of which must cite runs from the pack,
 *      and whose approval requirement the SERVER decides ({@link approvalFor}), never the agent;
 *   5. applies an approved finding through `applyAgentEdit`, so it becomes a revertable revision;
 *   6. counts whether the failure the finding cited came back ({@link recurrence}), and puts that verdict
 *      into the next night's pack.
 *
 * While retros are enabled, a mid-run `agent_update` of the agent's own CLAUDE.md is queued as a NOTE
 * ({@link Retro.queueNote}) for the next retro rather than applied: the retro is the prompt's one writer.
 *
 * A retro also files BLOCKERS ({@link Retro.block}, docs/insights-plan.md step 1): things holding the agent
 * back that only a person can fix (missing access, a broken connector, a wrong automation prompt, an exposed
 * secret). They are the Insights page's first list. The server prices each from the runs it cites.
 */
import type { AgentOS } from '../kernel';
import type { TerminalManager } from '../terminal';
import type { AgentManifest } from '../types';
import { newId } from '../id';
import { deriveRunOutcomes, foldConversations, type OutcomeBasis, type RunVerdict } from './outcome';
import { buildScorecard, type ChangePoint } from './scorecard';
import {
  agentEditable, applyAgentEdit, assessClaudeMdEdit, assessClaudeMdSize, contentHash, readAgentSnapshot,
  resolveClaudeMd, CLAUDE_MD_BUDGET, CLAUDE_MD_BUDGET_WARN, type ClaudeMdEdit, type ClaudeMdPatch,
} from '../state/agent-edit';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Default look-back when an agent has never had a retro. */
const DEFAULT_WINDOW_MS = DAY;
/** Never look back further than this, however long since the last retro. */
const MAX_WINDOW_MS = 7 * DAY;
/** At most this many findings per retro. A retro that wants to change more than this is rewriting. */
export const MAX_FINDINGS = 5;
/** Below this many scorable conversations after an applied finding, recurrence is `too-early`. */
const MIN_AFTER = 3;
/** Bound the pack so a busy agent's task text stays readable. */
const MAX_CONVOS = 40;
const MAX_LESSONS = 15;
const MAX_NOTES = 10;
const TICK_EVERY_MS = 5 * 60_000;

/** Verdicts that count as "something to look at". `noop` is included on purpose: a run that decided to
 *  do nothing is the cheapest place to find a pre-check, or a trigger that fires for no reason. */
const NON_SUCCESS: ReadonlySet<RunVerdict> = new Set<RunVerdict>(['failure', 'partial', 'incomplete', 'noop']);

/**
 * Bases that mean the RUNTIME or the box failed, not the agent: a quota/auth death, a run that never got
 * going, a crashed pane. A prompt change cannot fix any of them, and the live dry run showed they dominate:
 * 37 of one agent's 44 weekly "failures" were these. Kept out of the triggers, the listed conversations and
 * the citable ids; the pack names their count in one line so the agent knows to ignore them.
 */
const INFRA_BASES: ReadonlySet<OutcomeBasis> = new Set<OutcomeBasis>(['crashed', 'died-early', 'runtime-death']);
const isInfra = (c: { verdict: RunVerdict; basis: OutcomeBasis }): boolean => NON_SUCCESS.has(c.verdict) && INFRA_BASES.has(c.basis);
/**
 * The only verdict that counts as a failure COMING BACK. Wider than this and recurrence measures the
 * agent's ordinary day, not the failure a finding fixed: on the first live week an agent whose prompt
 * says "open the PR, then wait for the human's go to merge" ended a quarter of its runs `partial` by
 * design, every one counted against every fix it had, and its retros were told "DID NOT HOLD 20×" and
 * rewrote the same merge-go section three nights running. `partial`/`noop`/`incomplete` still put a
 * conversation in front of the retro (NON_SUCCESS); they are just not evidence that a fix failed.
 */
const RECUR_VERDICTS: ReadonlySet<RunVerdict> = new Set<RunVerdict>(['failure']);
/** How many of the recurring runs the next retro is shown, so it can open them before rewriting anything. */
const MAX_RECUR_RUNS = 3;
/** A trigger that is ONLY prompt size fires at most this often: it asks the same question every time. */
const BUDGET_TRIGGER_EVERY_MS = 7 * DAY;

/** Agents that never get a retro: the OS's own system workers. */
const SYSTEM_AGENTS = new Set(['consolidator', 'improver', 'diagnosis', 'strategist']);

/** Tools a retro run is offered: reads + `retro_propose`. Context shaping only; the gate governs effects. */
export const RETRO_TOOLS = [
  'retro_propose', 'retro_block', 'retro_withdraw', 'agent_get', 'agent_history', 'session_history', 'session_open',
  'kb_search', 'kb_read', 'skill_find', 'skill_get', 'report', 'recall', 'remember',
];

/** Claude Code built-ins a retro run may not use. It reads (Read/Grep/Glob, `session_open`) and files
 *  findings; it has no reason to run a shell, write a file, browse, or spawn a sub-agent. A live run on a
 *  snapshot used Bash to wander into another checkout of its own folder. */
export const RETRO_DISALLOWED_TOOLS = ['Bash', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task', 'Agent'];

/** v1 understands one action. The rest are named so the brief and the refusal can point at them. */
export type RetroAction = 'claude_md.edit';
const FUTURE_ACTIONS = ['memory.add', 'memory.revise', 'memory.forget', 'skill.new', 'skill.edit', 'skill.remove', 'automation.new', 'automation.edit', 'automation.remove'];

export type Approval = 'human' | 'auto';
/**
 * Whether a finding needs a person. Decided HERE, never by the agent. v1: every prompt edit needs a human,
 * whatever the agent's maturity, until each agent's approve rate says otherwise (docs/retro-plan.md §2).
 */
export function approvalFor(_action: RetroAction): Approval {
  return 'human';
}

export interface PackConversation {
  convo: string;
  runs: string[];
  verdict: RunVerdict;
  basis: OutcomeBasis;
  title: string;
  at: number;
}

/** `reason` = the gate's reason for a denial, with paths and numbers blanked so one rule groups as one. */
export interface PackFriction { capability: string; reason?: string; count: number; runs: string[] }

export interface PackNote { id: string; at: number; session: string | null; summary: string }

export interface PriorFinding {
  id: string;
  title: string;
  status: FindingStatus;
  decidedAt: number | null;
  recurrence?: Recurrence;
}

/** A finding of this agent's that nobody has reviewed yet. The retro sees it in full so it can keep it,
 *  revise it (`retro_propose` with `replaces`) or withdraw it (`retro_withdraw`), never file it twice. */
export interface OpenFinding {
  id: string;
  title: string;
  reason: string;
  placement: string | null;
  evidence: string[];
  patch: ClaudeMdPatch;
  bytesBefore: number | null;
  bytesAfter: number | null;
  createdAt: number;
  /** False when the prompt has moved under it and the patch no longer resolves: approving it would conflict. */
  applies: boolean;
}

/** Another agent's pending `agent_propose_update` that changes this agent's CLAUDE.md. Read-only here. */
export interface OpenProposal { id: string; from: string; rationale: string | null; createdAt: number }

/** What kind of thing a person has to fix (docs/insights-plan.md step 1). */
export type BlockerKind = 'access' | 'broken' | 'guardrail' | 'config' | 'security' | 'waiting' | 'other';
export const BLOCKER_KINDS: readonly BlockerKind[] = ['access', 'broken', 'guardrail', 'config', 'security', 'waiting', 'other'];
/** `withdrawn` = a later retro dropped it (resolved, or wrong). */
export type BlockerStatus = 'open' | 'fixed' | 'dismissed' | 'withdrawn';
/** At most this many NEW blockers per retro: a list a person reads, not a log. Updates don't count. */
export const MAX_NEW_BLOCKERS = 3;
/** A retro is shown the blockers a person closed within this long, so it doesn't re-file them. */
const BLOCKER_MEMORY_MS = 30 * DAY;

export interface Blocker {
  id: string;
  retroId: string;
  agent: string;
  kind: BlockerKind;
  title: string;
  what: string;
  ask: string;
  evidence: string[];
  status: BlockerStatus;
  /** Times it came back after a person marked it fixed. */
  reopened: number;
  firstSeen: number;
  lastSeen: number;
  decidedBy: string | null;
  decidedAt: number | null;
  note: string | null;
  createdAt: number;
  updatedAt: number;
  /** Server-computed from `evidence`: runs cited, and what those conversations cost. */
  runs: number;
  costUsd: number;
}

export interface RetroPack {
  agent: string;
  since: number;
  until: number;
  /** `nonSuccess` excludes `infra` (runtime/box deaths, not the agent's doing). */
  counts: { scorable: number; success: number; nonSuccess: number; unknown: number; waiting: number; abandoned: number; infra: number };
  /** When this agent last had a retro that actually ran (null = never). */
  lastRetroAt: number | null;
  conversations: PackConversation[];
  denials: PackFriction[];
  rejections: PackFriction[];
  lessons: Array<{ at: number; text: string }>;
  notes: PackNote[];
  prompt: { chars: number; budget: number; runs30d: number; bytesTimesRuns: number };
  /** Decided findings (applied/rejected/…), newest first, with recurrence. */
  prior: PriorFinding[];
  /** What followed each recent day of changes to this agent (scorecard layer 2), newest first. */
  effects: ChangePoint[];
  /** This agent's findings still awaiting review. */
  open: OpenFinding[];
  /** Other agents' pending proposals to change this agent's CLAUDE.md. */
  proposals: OpenProposal[];
  /** This agent's open blockers, plus those a person fixed or dismissed recently (absent on old packs). */
  blockers?: Blocker[];
  /** The only session ids a finding from this retro may cite. */
  sessionIds: string[];
  triggers: string[];
}

/** `superseded` = a later retro revised it (`replaces`); `withdrawn` = a later retro dropped it. */
export type FindingStatus = 'proposed' | 'applied' | 'rejected' | 'conflict' | 'superseded' | 'withdrawn';

export interface Recurrence {
  verdict: 'too-early' | 'resolved' | 'ongoing' | 'untracked';
  /** Scorable conversations since the finding was applied. */
  after: number;
  /** Of those, how many matched the finding's signature (plus matching denials). */
  recurrences: number;
  /** A few of the runs that recurred, newest first, for the next retro to open. */
  runs?: string[];
}

export interface Finding {
  id: string;
  retroId: string;
  agent: string;
  title: string;
  reason: string;
  evidence: string[];
  action: RetroAction;
  placement: string | null;
  patch: ClaudeMdPatch;
  baseHash: string | null;
  bytesBefore: number | null;
  bytesAfter: number | null;
  approval: Approval;
  status: FindingStatus;
  rev: number | null;
  decidedBy: string | null;
  decidedAt: number | null;
  note: string | null;
  /** The open finding this one revised, if any. */
  replaces: string | null;
  createdAt: number;
  day?: string;
  recurrence?: Recurrence;
}

export interface RetroRunRow {
  id: string;
  agent: string;
  day: string;
  since: number;
  until: number;
  status: 'skipped' | 'running' | 'done';
  reason: string | null;
  sessionId: string | null;
  cardId: string | null;
  findings: number;
  createdAt: number;
}

/** What recurrence is judged against. `fixes` = the cited runs whose failure/denial the finding says it
 *  prevents. Absent on findings filed before it existed: those are `untracked` (see {@link recurrence}). */
interface Signature { bases: OutcomeBasis[]; caps: string[]; fixes?: string[] }

interface FindingRow {
  id: string; retro_id: string; agent: string; title: string; reason: string; evidence: string; action: string;
  placement: string | null; payload: string; base_hash: string | null; bytes_before: number | null; bytes_after: number | null;
  approval: string; status: string; signature: string | null; rev: number | null; decided_by: string | null;
  decided_at: number | null; note: string | null; replaces: string | null; created_at: number;
}

interface RunRow {
  id: string; agent: string; day: string; since: number; until: number; status: string; reason: string | null;
  pack: string; session_id: string | null; card_id: string | null; created_at: number;
}

const json = <T>(s: string | null | undefined, fb: T): T => { if (!s) return fb; try { return JSON.parse(s) as T; } catch { return fb; } };
const clip = (s: string, n: number): string => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);

/** Server-local calendar day, `YYYY-MM-DD`. A retro is "today's" by the box's clock, like every cron. */
export function localDay(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Run `fn` over `ids` in IN-list chunks (SQLite caps bound parameters). */
function inChunks<T>(ids: string[], fn: (chunk: string[], ph: string) => T[]): T[] {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    out.push(...fn(chunk, chunk.map(() => '?').join(',')));
  }
  return out;
}

function frictionOf(rows: Array<{ run_id: string; capability: string; reason?: string }>): PackFriction[] {
  const by = new Map<string, PackFriction>();
  for (const r of rows) {
    const key = frictionKey(r);
    const f = by.get(key) ?? { capability: r.capability, ...(r.reason ? { reason: r.reason } : {}), count: 0, runs: [] };
    f.count++;
    if (!f.runs.includes(r.run_id)) f.runs.push(r.run_id);
    by.set(key, f);
  }
  return [...by.values()].sort((a, b) => b.count - a.count);
}

/** The agent's runs that were themselves retros: excluded from every count, so a retro never reviews retros. */
function retroSessionIds(os: AgentOS, agent: string): Set<string> {
  return new Set(os.db.prepare("SELECT id FROM term_sessions WHERE agent = ? AND spawned_by LIKE 'retro:%'").all<{ id: string }>(agent).map((r) => r.id));
}

/** Denied gate decisions on these runs, by capability. */
/** One denial RULE, not one capability: `shell.exec` covers every command an agent runs, so a fix for one
 *  denied command used to be scored against every other one (live: a CI-wait fix "did not hold" because a
 *  `git grep` tripped the destructive-command rule and another run read a protected path). */
const frictionKey = (f: { capability: string; reason?: string }): string => `${f.capability}\u0000${f.reason ?? ''}`;
const normReason = (s: unknown): string | undefined => {
  if (typeof s !== 'string' || !s.trim()) return undefined;
  return clip(s.replace(/(?:~|\/)[^\s'"`,;)]+/g, '<path>').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim(), 100);
};

function denialsOn(os: AgentOS, runIds: string[]): PackFriction[] {
  const rows = inChunks(runIds, (c, ph) => os.db
    .prepare(`SELECT run_id, data FROM audit_events WHERE type = 'gate.decision' AND run_id IN (${ph}) AND data LIKE '%"effect":"deny"%'`)
    .all<{ run_id: string; data: string }>(...c));
  return frictionOf(rows.map((r) => {
    const d = json<{ capability?: unknown; decision?: { reason?: unknown } }>(r.data, {});
    const reason = normReason(d.decision?.reason);
    return { run_id: r.run_id, capability: String(d.capability ?? 'unknown'), ...(reason ? { reason } : {}) };
  }));
}

function rejectionsOn(os: AgentOS, runIds: string[]): PackFriction[] {
  const rows = inChunks(runIds, (c, ph) => os.db
    .prepare(`SELECT run_id, capability FROM approvals WHERE status = 'rejected' AND run_id IN (${ph})`)
    .all<{ run_id: string; capability: string }>(...c));
  return frictionOf(rows);
}

/** Fold one agent's run outcomes into conversations, KEEPING the run ids (the citable handles). */
function conversationsOf(os: AgentOS, agent: string, since: number, until: number): PackConversation[] {
  const skip = retroSessionIds(os, agent);
  const runs = deriveRunOutcomes(os, { since, until }).filter((r) => r.agent === agent && !skip.has(r.runId));
  const byConvo = new Map<string, typeof runs>();
  for (const r of runs) byConvo.set(r.convoId, [...(byConvo.get(r.convoId) ?? []), r]);
  const titles = new Map<string, string>();
  for (const row of inChunks(runs.map((r) => r.runId), (c, ph) => os.db.prepare(`SELECT id, title FROM term_sessions WHERE id IN (${ph})`).all<{ id: string; title: string }>(...c))) {
    titles.set(row.id, row.title);
  }
  // Verdicts come from outcome.ts's own fold so a retro and Insights never disagree about a conversation.
  const out: PackConversation[] = [];
  for (const c of foldConversations(runs)) {
    const rs = (byConvo.get(c.convoId) ?? []).sort((a, b) => a.at - b.at);
    out.push({ convo: c.convoId, runs: rs.map((r) => r.runId), verdict: c.verdict, basis: c.basis, title: clip(titles.get(rs[0]?.runId ?? '') ?? '', 120), at: c.at });
  }
  return out.sort((a, b) => a.at - b.at);
}

function noteSummary(payload: Record<string, unknown>): string {
  if (typeof payload.claudeMdAppend === 'string') return `append: ${clip(payload.claudeMdAppend.trim(), 1200)}`;
  if (Array.isArray(payload.claudeMdEdits)) {
    return (payload.claudeMdEdits as ClaudeMdEdit[]).map((e) => `replace «${clip(String(e.oldString ?? ''), 200)}» → «${clip(String(e.newString ?? ''), 400)}»`).join('\n');
  }
  if (typeof payload.claudeMd === 'string') return `full rewrite to ${payload.claudeMd.length} chars (not shown: reread your prompt with agent_get)`;
  return '(empty)';
}

/** The last few days this agent's instructions changed, with what followed (docs/eval-plan.md layer 2).
 *  Never fails a pack: the scorecard is a read-only aid, so an error just leaves the section out. */
function recentEffects(os: AgentOS, agent: string, until: number): ChangePoint[] {
  try {
    const a = buildScorecard(os, { now: until, agents: [agent] }).agents.find((x) => x.agent === agent);
    return (a?.changePoints ?? []).filter((p) => until - p.at <= 21 * DAY).slice(0, 6);
  } catch { return []; }
}

const WHO: Record<string, string> = { retro: 'retros', person: 'a person', self: 'you, mid-run', 'other-agent': 'another agent', system: 'the system' };
/** The pack's "what happened after your recent changes" lines. Exported for the test. */
export function effectLines(effects: ChangePoint[]): string[] {
  if (!effects.length) return [];
  const pts = (x: number) => `${x >= 0 ? '+' : ''}${Math.round(x * 100)}`;
  const L = ['**What happened after your recent changes** (success on the same kinds of work, the conversations before each day\'s changes against those after; it shows what followed a change, not proof the change caused it):'];
  for (const p of effects) {
    const what = `${p.summaries.length} change${p.summaries.length === 1 ? '' : 's'} by ${p.kinds.map((k) => WHO[k] ?? k).join(' and ')}: ${p.summaries.slice(0, 2).map((x) => `"${clip(x.replace(/^retro \S+: /, '').replace(/ \(approved by [^)]*\)$/, ''), 90)}"`).join(', ')}${p.summaries.length > 2 ? ', …' : ''}`;
    const nums = `${p.before.success}/${p.before.d} → ${p.after.success}/${p.after.d}`;
    const verdict = p.verdict === 'worse' ? `WORSE (${pts(p.diff!)} points, 95% interval ${pts(p.lo!)} to ${pts(p.hi!)})`
      : p.verdict === 'better' ? `better (${pts(p.diff!)} points)`
      : p.verdict === 'no-clear-change' ? 'no clear change'
      : p.verdict === 'too-early' ? 'too early to tell' : 'too few runs to tell';
    L.push(`- ${p.day}, ${what}: ${verdict}, ${nums}${p.overlaps ? `; ${p.overlaps} later change day${p.overlaps === 1 ? '' : 's'} overlap` : ''}`);
  }
  if (effects.some((p) => p.verdict === 'worse')) {
    L.push('  A day marked WORSE: open the runs after it before adding more text. Proposing the old text back is a fine finding.');
  }
  return L;
}

/**
 * The deterministic evidence for one agent over `[since, until)`. Reads only; spawns nothing.
 */
export function buildPack(os: AgentOS, agent: string, since: number, until: number): RetroPack {
  const db = os.db;
  const all = conversationsOf(os, agent, since, until);
  const infra = all.filter(isInfra).length;
  const convos = all.filter((c) => !isInfra(c));
  const runIds = convos.flatMap((c) => c.runs);
  // `waiting` has no result yet: it is listed for the agent to read, and counted neither way.
  const waiting = convos.filter((c) => c.verdict === 'waiting').length;
  const scorable = convos.filter((c) => c.verdict !== 'abandoned' && c.verdict !== 'waiting');
  const counts = {
    scorable: scorable.length,
    success: scorable.filter((c) => c.verdict === 'success').length,
    nonSuccess: scorable.filter((c) => NON_SUCCESS.has(c.verdict)).length,
    unknown: scorable.filter((c) => c.verdict === 'unknown').length,
    waiting,
    abandoned: convos.length - scorable.length - waiting,
    infra,
  };
  // Non-success first, so a truncated list still carries what the retro is for.
  const shown = [...convos.filter((c) => NON_SUCCESS.has(c.verdict)), ...convos.filter((c) => !NON_SUCCESS.has(c.verdict))].slice(0, MAX_CONVOS);

  const lessons = db
    .prepare("SELECT content, created_at FROM memories WHERE agent_id = ? AND tags LIKE '%\"lesson\"%' AND created_at >= ? AND created_at < ? ORDER BY created_at DESC LIMIT ?")
    .all<{ content: string; created_at: number }>(agent, since, until, MAX_LESSONS)
    .map((r) => ({ at: r.created_at, text: clip(r.content.trim(), 600) }));

  const notes = db
    .prepare("SELECT id, session_id, payload, created_at FROM retro_notes WHERE agent = ? AND status = 'pending' ORDER BY created_at ASC LIMIT ?")
    .all<{ id: string; session_id: string | null; payload: string; created_at: number }>(agent, MAX_NOTES)
    .map((r) => ({ id: r.id, at: r.created_at, session: r.session_id, summary: noteSummary(json<Record<string, unknown>>(r.payload, {})) }));

  const ag = os.agents.get(agent);
  const claudeMd = ag ? readAgentSnapshot(ag).claudeMd : '';
  const skip = retroSessionIds(os, agent);
  const runs30d = db
    .prepare('SELECT id FROM term_sessions WHERE agent = ? AND created_at >= ?')
    .all<{ id: string }>(agent, until - 30 * DAY)
    .filter((r) => !skip.has(r.id)).length;

  const findings = listFindings(os, agent, 30);
  const prior = findings.filter((f) => f.status !== 'proposed').slice(0, 10).map((f) => ({ id: f.id, title: f.title, status: f.status, decidedAt: f.decidedAt, ...(f.recurrence ? { recurrence: f.recurrence } : {}) }));
  const open = findings.filter((f) => f.status === 'proposed').map((f) => ({
    id: f.id, title: f.title, reason: f.reason, placement: f.placement, evidence: f.evidence, patch: f.patch,
    bytesBefore: f.bytesBefore, bytesAfter: f.bytesAfter, createdAt: f.createdAt,
    applies: resolveClaudeMd(claudeMd, f.patch).ok,
  }));

  const lastRetroAt = db.prepare("SELECT MAX(created_at) AS t FROM retro_runs WHERE agent = ? AND status != 'skipped' AND created_at < ?").get<{ t: number | null }>(agent, until)?.t ?? null;
  const pack: RetroPack = {
    agent, since, until, counts, lastRetroAt,
    conversations: shown,
    denials: denialsOn(os, runIds),
    rejections: rejectionsOn(os, runIds),
    lessons, notes,
    prompt: { chars: claudeMd.length, budget: CLAUDE_MD_BUDGET, runs30d, bytesTimesRuns: claudeMd.length * runs30d },
    prior, open,
    effects: recentEffects(os, agent, until),
    proposals: openProposalsFor(os, agent),
    blockers: listBlockers(os, { agent }).filter((b) => b.status === 'open' || ((b.status === 'fixed' || b.status === 'dismissed') && until - (b.decidedAt ?? 0) <= BLOCKER_MEMORY_MS)),
    // Every run in the window is citable, not just the shown ones: a finding about a success pattern
    // (or a prune) may legitimately point at a run that didn't fail.
    sessionIds: runIds,
    triggers: [],
  };
  pack.triggers = triggersOf(pack);
  return pack;
}

/** Why this pack is worth a run, in words. Empty = skip. */
export function triggersOf(p: RetroPack): string[] {
  const t: string[] = [];
  if (p.counts.nonSuccess) t.push(`${p.counts.nonSuccess} of ${p.counts.scorable} conversations did not succeed`);
  const denied = p.denials.reduce((n, d) => n + d.count, 0);
  if (denied) t.push(`${denied} denied action${denied === 1 ? '' : 's'}`);
  const rejected = p.rejections.reduce((n, d) => n + d.count, 0);
  if (rejected) t.push(`${rejected} rejected approval${rejected === 1 ? '' : 's'}`);
  if (p.notes.length) t.push(`${p.notes.length} queued self-edit${p.notes.length === 1 ? '' : 's'}`);
  // Prompt size is a cost MULTIPLIED by runs, and a finding has to cite runs: on a day the agent didn't run
  // there is neither a cost nor anything to cite. (Live dry run: an idle agent over budget would otherwise
  // get the same retro every night.)
  const overBudget = p.counts.scorable > 0 && p.prompt.chars >= p.prompt.budget * CLAUDE_MD_BUDGET_WARN;
  // Only the size trigger is capped: alone, it asks the same question every night.
  const sizeDue = t.length > 0 || !p.lastRetroAt || p.until - p.lastRetroAt >= BUDGET_TRIGGER_EVERY_MS;
  if (overBudget && sizeDue) t.push(`prompt at ${Math.round((p.prompt.chars / p.prompt.budget) * 100)}% of budget`);
  const ongoing = p.prior.filter((f) => f.recurrence?.verdict === 'ongoing').length;
  if (ongoing) t.push(`${ongoing} earlier fix${ongoing === 1 ? '' : 'es'} did not hold`);
  return t;
}

export function skipReason(p: RetroPack): string | null {
  // Backpressure: a full queue of unreviewed findings. Below that, open findings don't stop a retro: it sees
  // them in full and keeps, revises or withdraws them rather than piling on. At the cap there is nothing it
  // could add, and a retro every night nobody reads is spend with no reader. (Live dry run: an agent
  // failing every day would otherwise get a retro every night whether or not anyone reviews them.)
  if (p.open.length >= MAX_FINDINGS) return `${p.open.length} findings from earlier retros still await review`;
  if (p.triggers.length) return null;
  if (!p.counts.scorable) return 'no scorable conversations in the window';
  return `quiet day: ${p.counts.success}/${p.counts.scorable} succeeded, no friction, nothing queued`;
}

/** Other agents' open `agent.update.proposed` cards that change this agent's CLAUDE.md. */
function openProposalsFor(os: AgentOS, agent: string): OpenProposal[] {
  return os.db
    .prepare("SELECT id, agent, args, created_at FROM messages WHERE type = 'agent.update.proposed' AND status = 'open' ORDER BY created_at DESC LIMIT 20")
    .all<{ id: string; agent: string; args: string | null; created_at: number }>()
    .map((r) => ({ r, a: json<Record<string, unknown>>(r.args, {}) }))
    .filter(({ a }) => String(a.target ?? '') === agent && ('claudeMd' in ((a.fields as object) ?? {}) || !!a.patch))
    .map(({ r, a }) => ({ id: r.id, from: r.agent, rationale: a.rationale ? String(a.rationale) : null, createdAt: r.created_at }));
}

/** Where each anchored edit lands in `text`, as [start, end) ranges. Appends land nowhere in particular. */
function editRanges(text: string, patch: ClaudeMdPatch): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const e of patch.claudeMdEdits ?? []) {
    const at = e.oldString ? text.indexOf(e.oldString) : -1;
    if (at >= 0) out.push([at, at + e.oldString.length]);
  }
  return out;
}

const overlaps = (a: Array<[number, number]>, b: Array<[number, number]>): boolean =>
  a.some(([s1, e1]) => b.some(([s2, e2]) => s1 < e2 && s2 < e1));

// ── findings: read side + recurrence ───────────────────────────────────────────────────────────────

function toFinding(r: FindingRow): Finding {
  return {
    id: r.id, retroId: r.retro_id, agent: r.agent, title: r.title, reason: r.reason,
    evidence: json<string[]>(r.evidence, []), action: r.action as RetroAction, placement: r.placement,
    patch: json<ClaudeMdPatch>(r.payload, {}), baseHash: r.base_hash, bytesBefore: r.bytes_before, bytesAfter: r.bytes_after,
    approval: r.approval as Approval, status: r.status as FindingStatus, rev: r.rev, decidedBy: r.decided_by,
    decidedAt: r.decided_at, note: r.note, replaces: r.replaces ?? null, createdAt: r.created_at,
  };
}

/**
 * Did the problem a finding cited come back after it was applied? Counts conversations since `decided_at`
 * that FAILED ({@link RECUR_VERDICTS}) with a basis in the finding's signature, plus denials under the
 * same gate RULE as one of the runs it fixes. A `partial` is not a failure coming back (RECUR_VERDICTS).
 * Events, not rates: "it failed the same way twice since" is checkable; a rate hides behind a moving
 * denominator. A finding whose cited runs carried no failure (a prune, a clarification) is `untracked`:
 * there is nothing whose return could be counted, and inventing a verdict would be worse than saying so.
 */
export function recurrence(os: AgentOS, agent: string, rows: Array<{ id: string; decidedAt: number; signature: Signature }>, now = Date.now()): Map<string, Recurrence> {
  const out = new Map<string, Recurrence>();
  if (!rows.length) return out;
  // A finding is judged only against the runs it said it FIXES. One filed before `fixes` existed never said,
  // so it is untracked: on the first live week every verdict guessed from its whole evidence was a false
  // alarm (a CI-wait fix "did not hold" because a run it cited for context also tripped a denial).
  const tracked = rows.filter((r) => Array.isArray(r.signature.fixes) && r.signature.fixes.length && (r.signature.bases.length || r.signature.caps.length));
  for (const r of rows) if (!tracked.includes(r)) out.set(r.id, { verdict: 'untracked', after: 0, recurrences: 0 });
  if (!tracked.length) return out;
  const citedIds = [...new Set(tracked.flatMap((r) => r.signature.fixes!))];
  const citedAt = inChunks(citedIds, (c, ph) => os.db.prepare(`SELECT created_at FROM term_sessions WHERE id IN (${ph})`).all<{ created_at: number }>(...c)).map((r) => r.created_at);
  const from = Math.min(...tracked.map((r) => r.decidedAt), ...citedAt);
  const convos = conversationsOf(os, agent, from, now);
  const denials = denialsOn(os, convos.flatMap((c) => c.runs));
  const runAt = new Map<string, number>();
  for (const c of convos) for (const r of c.runs) runAt.set(r, c.at);
  for (const r of tracked) {
    const cited = new Set(r.signature.fixes);
    const bases = r.signature.bases;
    // The stored signature names capabilities; the denial RULE is re-read from the cited runs themselves.
    const keys = new Set(denials.filter((d) => r.signature.caps.includes(d.capability) && d.runs.some((id) => cited.has(id))).map(frictionKey));
    const after = convos.filter((c) => c.at >= r.decidedAt && c.verdict !== 'abandoned');
    const failed = after.filter((c) => RECUR_VERDICTS.has(c.verdict) && bases.includes(c.basis));
    const hitRuns: Array<[number, string]> = failed.map((c) => [c.at, c.runs[c.runs.length - 1]!]);
    for (const d of denials) {
      if (!keys.has(frictionKey(d))) continue;
      for (const id of d.runs) { const at = runAt.get(id) ?? 0; if (at >= r.decidedAt) hitRuns.push([at, id]); }
    }
    const hits = hitRuns.length;
    const verdict: Recurrence['verdict'] = hits > 0 ? 'ongoing' : after.length < MIN_AFTER ? 'too-early' : 'resolved';
    const runs = [...new Set(hitRuns.sort((a, b) => b[0] - a[0]).map(([, id]) => id))].slice(0, MAX_RECUR_RUNS);
    out.set(r.id, { verdict, after: after.length, recurrences: hits, ...(runs.length ? { runs } : {}) });
  }
  return out;
}

export function listFindings(os: AgentOS, agent: string, limit = 50): Finding[] {
  const rows = os.db
    .prepare('SELECT f.*, r.day AS day FROM retro_findings f LEFT JOIN retro_runs r ON r.id = f.retro_id WHERE f.agent = ? ORDER BY f.created_at DESC LIMIT ?')
    .all<FindingRow & { day: string | null }>(agent, limit);
  const findings = rows.map((r) => ({ ...toFinding(r), ...(r.day ? { day: r.day } : {}) }));
  const applied = rows.filter((r) => r.status === 'applied' && r.decided_at);
  try {
    const rec = recurrence(os, agent, applied.map((r) => ({ id: r.id, decidedAt: r.decided_at!, signature: json<Signature>(r.signature, { bases: [], caps: [] }) })));
    for (const f of findings) { const v = rec.get(f.id); if (v) f.recurrence = v; }
  } catch { /* recurrence is a read-side nicety; never let it hide the findings */ }
  return findings;
}

/** Every agent's still-open findings, oldest first, for the fleet review list (Insights). `applies` says
 *  whether the edit still lands on the agent's CURRENT prompt; one that doesn't would come back as a
 *  conflict on approve, so the list says so up front. */
export function pendingFindings(os: AgentOS): Array<Finding & { applies: boolean }> {
  const rows = os.db
    .prepare("SELECT f.*, r.day AS day FROM retro_findings f LEFT JOIN retro_runs r ON r.id = f.retro_id WHERE f.status = 'proposed' ORDER BY f.created_at ASC LIMIT 500")
    .all<FindingRow & { day: string | null }>();
  const prompts = new Map<string, string | null>();
  const promptOf = (agent: string): string | null => {
    if (!prompts.has(agent)) {
      const e = agentEditable(os, agent);
      prompts.set(agent, e.ok ? readAgentSnapshot(e.ag).claudeMd : null);
    }
    return prompts.get(agent) ?? null;
  };
  return rows.map((r) => {
    const f = { ...toFinding(r), ...(r.day ? { day: r.day } : {}) };
    const current = promptOf(r.agent);
    const applies = current !== null && resolveClaudeMd(current, f.patch).ok;
    return { ...f, applies };
  });
}

/** Open-finding count per agent: the marker on the agents list. */
export function pendingCounts(os: AgentOS): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of os.db.prepare("SELECT agent, COUNT(*) AS n FROM retro_findings WHERE status = 'proposed' GROUP BY agent").all<{ agent: string; n: number }>()) out[r.agent] = r.n;
  return out;
}

// ── blockers: read side ─────────────────────────────────────────────────────────────────────────

interface BlockerRow {
  id: string; retro_id: string; agent: string; kind: string; title: string; what: string; ask: string; evidence: string;
  status: string; reopened: number; first_seen: number; last_seen: number; decided_by: string | null;
  decided_at: number | null; note: string | null; last_retro: string | null; created_at: number; updated_at: number;
}

/** What the cited runs cost. Cost is cumulative per transcript, so a resumed conversation counts once, at its
 *  highest figure (the same rule as the session chain). */
function costOf(os: AgentOS, ids: string[]): { runs: number; costUsd: number; first: number; last: number } {
  const rows = inChunks(ids, (c, ph) => os.db.prepare(`SELECT id, claude_session_id, cost_usd, created_at FROM term_sessions WHERE id IN (${ph})`)
    .all<{ id: string; claude_session_id: string | null; cost_usd: number | null; created_at: number }>(...c));
  const byConvo = new Map<string, number>();
  for (const r of rows) { const k = r.claude_session_id || r.id; byConvo.set(k, Math.max(byConvo.get(k) ?? 0, r.cost_usd ?? 0)); }
  const at = rows.map((r) => r.created_at);
  return { runs: rows.length, costUsd: [...byConvo.values()].reduce((a, b) => a + b, 0), first: at.length ? Math.min(...at) : 0, last: at.length ? Math.max(...at) : 0 };
}

function toBlocker(os: AgentOS, r: BlockerRow): Blocker {
  const evidence = json<string[]>(r.evidence, []);
  const c = costOf(os, evidence);
  return {
    id: r.id, retroId: r.retro_id, agent: r.agent, kind: (BLOCKER_KINDS.includes(r.kind as BlockerKind) ? r.kind : 'other') as BlockerKind,
    title: r.title, what: r.what, ask: r.ask, evidence, status: r.status as BlockerStatus, reopened: r.reopened,
    firstSeen: r.first_seen, lastSeen: r.last_seen, decidedBy: r.decided_by, decidedAt: r.decided_at, note: r.note,
    createdAt: r.created_at, updatedAt: r.updated_at, runs: c.runs, costUsd: Math.round(c.costUsd * 100) / 100,
  };
}

/** Security first (it costs whatever leaks, not the runs), then by what the cited runs cost, then newest. */
export function rankBlockers(list: Blocker[]): Blocker[] {
  return [...list].sort((a, b) => Number(b.kind === 'security') - Number(a.kind === 'security') || b.costUsd - a.costUsd || b.lastSeen - a.lastSeen);
}

export function listBlockers(os: AgentOS, opts: { agent?: string; status?: BlockerStatus; limit?: number } = {}): Blocker[] {
  const where: string[] = []; const args: string[] = [];
  if (opts.agent) { where.push('agent = ?'); args.push(opts.agent); }
  if (opts.status) { where.push('status = ?'); args.push(opts.status); }
  const rows = os.db
    .prepare(`SELECT * FROM retro_blockers${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC LIMIT ?`)
    .all<BlockerRow>(...args, opts.limit ?? 500);
  return rankBlockers(rows.map((r) => toBlocker(os, r)));
}

/** Open-blocker count per agent: the marker on the agents list. */
export function blockerCounts(os: AgentOS): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of os.db.prepare("SELECT agent, COUNT(*) AS n FROM retro_blockers WHERE status = 'open' GROUP BY agent").all<{ agent: string; n: number }>()) out[r.agent] = r.n;
  return out;
}

// ── the brief ──────────────────────────────────────────────────────────────────────────────────────

const fmtTs = (ts: number): string => new Date(ts).toISOString().slice(0, 16).replace('T', ' ');

export function buildTask(p: RetroPack, day: string): string {
  const L: string[] = [];
  L.push(`# Your retro for ${day}`);
  L.push('');
  L.push(`This is not a work session: you are reviewing your OWN recent work (${fmtTs(p.since)} → ${fmtTs(p.until)} UTC) to find`);
  L.push('two things: what should change in your own system prompt (CLAUDE.md) so the next runs go better, and what is');
  L.push('holding you back that only a person can fix (a BLOCKER). Nothing you propose changes anything until a human');
  L.push('acts on it. Do not do any of the work itself, and do not contact anyone.');
  L.push('');
  L.push(`Why this retro is running: ${p.triggers.join('; ')}.`);
  L.push('');
  L.push('## Method');
  L.push('1. **Verify before you believe.** The verdicts below were derived by the OS from what it observed (not from your');
  L.push('   reports). Open the runs that matter with `session_open` and find out what actually happened.');
  L.push('2. **Find causes, not symptoms.** "Be more careful" is not a finding. A finding names the specific instruction that');
  L.push('   was missing, wrong, misleading or ignored, and the run(s) that show it.');
  L.push('3. **Placement rule.** CLAUDE.md is re-read on EVERY run, so it is only for what fires on every run. A procedure');
  L.push('   you need only sometimes belongs in a skill or a KB page; a fact belongs in `remember`. Only CLAUDE.md changes');
  L.push('   are findings in this version. Store a fact with `remember` now; a skill or KB page that is WRONG and cost you runs is a');
  L.push('   blocker (`config`); any other improvement to one, name in your `report`.');
  L.push('4. **Consider at least one deletion.** Look for a rule your own evidence contradicts, a stale number, a duplicated');
  L.push('   section, or a dated incident story where a one-line rule would do. A smaller, sharper prompt is a good outcome.');
  let step = 5;
  if (p.open.length) {
    L.push(`${step++}. **Settle your open suggestions first** (listed under Evidence; a human has not reviewed them yet). For each: keep it`);
    L.push('   (do nothing), revise it (`retro_propose` with `replaces: <its id>`, which takes its place on the review card), or');
    L.push('   withdraw it (`retro_withdraw`) when today\'s evidence contradicts it or it no longer applies. Never file the same');
    L.push('   change again as a new finding: a new finding that touches the same text as an open one is refused.');
  }
  L.push(`${step++}. **File each change with \`retro_propose\`** (at most ${MAX_FINDINGS}). Read your prompt first with \`agent_get\`, and express the`);
  L.push('   change as an anchored patch (`claudeMdEdits` with an exact, unique `oldString`, or `claudeMdAppend`). Cite the');
  L.push('   session ids that show the problem in `evidence`, and in `fixes` only those whose FAILURE or gate DENIAL this');
  L.push('   change prevents: if that comes back after approval, your next retro is told the fix did not hold. A prune or a');
  L.push('   clarification fixes no failure, so it has no `fixes`. Zero findings is a fine answer when nothing needs to change.');
  L.push(`${step++}. **File each blocker with \`retro_block\`** (at most ${MAX_NEW_BLOCKERS} new). A blocker is something outside your prompt and memory`);
  L.push('   that cost you real runs and that only a person can fix: missing access or a credential (`access`), a connector,');
  L.push('   tool or service that keeps failing (`broken`), a policy refusal that keeps stopping legitimate work (`guardrail`),');
  L.push('   an automation\'s instructions, a skill or a page you cannot change that is wrong or contradicts your prompt');
  L.push('   (`config`), something exposed that should not be, like a secret in a transcript (`security`), or a decision');
  L.push('   nobody gave that your work is stuck on (`waiting`). Say what keeps happening (`what`) and the ONE concrete thing');
  L.push('   a person should do (`ask`), citing the runs. Not a blocker: anything you can fix yourself, a one-off, and runs');
  L.push('   the runtime killed. Seen again? Pass `updates: <its id>` with today\'s runs rather than filing it twice; never');
  L.push('   re-file one a person dismissed. Withdraw (`retro_withdraw`) an open one that is resolved now.');
  L.push(`${step++}. **Finish with \`report\`**: what you looked at, what you proposed, and which blockers you filed or updated.`);
  L.push('');
  L.push('## Evidence');
  const c = p.counts;
  L.push(`Conversations: ${c.scorable} scorable (${c.success} success, ${c.nonSuccess} not, ${c.unknown} undecidable), ${c.waiting} waiting on someone else, ${c.abandoned} left by a person (no verdict).`);
  if (c.infra) L.push(`${c.infra} more were killed by the runtime or the box (quota/auth death, crash, never started). That is not something your prompt can fix: they are left out of this review.`);
  L.push('');
  if (p.conversations.length) {
    L.push('| when (UTC) | verdict | decided by | title | session ids |');
    L.push('|---|---|---|---|---|');
    for (const cv of p.conversations) L.push(`| ${fmtTs(cv.at)} | ${cv.verdict} | ${cv.basis} | ${cv.title.replace(/\|/g, '/')} | ${cv.runs.join(', ')} |`);
    if (p.counts.scorable + p.counts.waiting + p.counts.abandoned > p.conversations.length) L.push(`(${p.counts.scorable + p.counts.waiting + p.counts.abandoned - p.conversations.length} more did not fail and are not listed; \`session_history\` finds them.)`);
    L.push('');
  }
  if (p.denials.length) {
    L.push('**Denied by the gate:** ' + p.denials.map((d) => `${d.capability}${d.reason ? ` "${d.reason}"` : ''} ×${d.count} (${d.runs.slice(0, 3).join(', ')})`).join('; '));
    L.push('');
  }
  if (p.rejections.length) {
    L.push('**Rejected by a human:** ' + p.rejections.map((d) => `${d.capability} ×${d.count} (${d.runs.slice(0, 3).join(', ')})`).join('; '));
    L.push('');
  }
  if (p.lessons.length) {
    L.push('**Lessons you stored in this window** (raw material; most belong in memory, not the prompt):');
    for (const l of p.lessons) L.push(`- ${l.text.replace(/\n+/g, ' ')}`);
    L.push('');
  }
  if (p.notes.length) {
    L.push('**Self-edits you tried to make mid-run** (they were queued, not applied; decide which still deserve to be findings):');
    for (const n of p.notes) L.push(`- ${fmtTs(n.at)}${n.session ? ` (${n.session})` : ''}: ${n.summary.replace(/\n/g, '\n  ')}`);
    L.push('');
  }
  const pct = Math.round((p.prompt.chars / p.prompt.budget) * 100);
  L.push(`**Your prompt:** ${p.prompt.chars.toLocaleString('en-US')} chars (${pct}% of the ${p.prompt.budget.toLocaleString('en-US')} budget), re-read on each of your ${p.prompt.runs30d} runs in the last 30 days.`);
  L.push('');
  if (p.open.length) {
    L.push(`**Your open suggestions** (${p.open.length}, not yet reviewed; settle these first):`);
    for (const f of p.open) {
      const d = (f.bytesAfter ?? 0) - (f.bytesBefore ?? 0);
      L.push(`- \`${f.id}\` "${f.title}" (filed ${fmtTs(f.createdAt)}, ${d >= 0 ? '+' : ''}${d} chars${f.applies ? '' : '; NO LONGER APPLIES: your prompt changed under it, so revise or withdraw it'})`);
      L.push(`  reason: ${clip(f.reason, 500).replace(/\n+/g, ' ')}`);
      L.push(`  evidence: ${f.evidence.join(', ')}`);
      for (const e of f.patch.claudeMdEdits ?? []) L.push(`  replace: ${JSON.stringify(clip(e.oldString, 300))} → ${JSON.stringify(clip(e.newString, 400))}`);
      if (f.patch.claudeMdAppend) L.push(`  append: ${JSON.stringify(clip(f.patch.claudeMdAppend, 400))}`);
    }
    L.push('');
  }
  const blockers = p.blockers ?? [];
  if (blockers.length) {
    const openB = blockers.filter((b) => b.status === 'open');
    const closedB = blockers.filter((b) => b.status !== 'open');
    if (openB.length) {
      L.push(`**Your open blockers** (${openB.length}, waiting on a person; update one with \`updates\` if you saw it again, withdraw it if it is resolved):`);
      for (const b of openB) L.push(`- \`${b.id}\` [${b.kind}] "${b.title}": ${b.runs} run${b.runs === 1 ? '' : 's'}, last ${fmtTs(b.lastSeen)}${b.reopened ? `, came back ${b.reopened}× after being fixed` : ''}. Ask: ${clip(b.ask, 300).replace(/\n+/g, ' ')}`);
    }
    if (closedB.length) {
      L.push('**Blockers a person closed recently** (a fixed one that is back: `updates` it with the new runs; a dismissed one: do not file it again):');
      for (const b of closedB) L.push(`- \`${b.id}\` "${b.title}": ${b.status} by ${b.decidedBy ?? 'a person'} ${b.decidedAt ? fmtTs(b.decidedAt) : ''}${b.note ? ` ("${clip(b.note, 200)}")` : ''}`);
    }
    L.push('');
  }
  if (p.proposals.length) {
    L.push('**Other agents have proposed changes to your prompt** (a human reviews those separately; don\'t duplicate them):');
    for (const pr of p.proposals) L.push(`- from ${pr.from}, ${fmtTs(pr.createdAt)}${pr.rationale ? `: ${clip(pr.rationale, 300).replace(/\n+/g, ' ')}` : ''}`);
    L.push('');
  }
  const eff = effectLines(p.effects ?? []);
  if (eff.length) { L.push(...eff); L.push(''); }
  if (p.prior.length) {
    L.push('**Your earlier findings:**');
    for (const f of p.prior) {
      const rec = f.recurrence ? ` · ${f.recurrence.verdict === 'ongoing' ? `DID NOT HOLD: ${f.recurrence.recurrences} failure${f.recurrence.recurrences === 1 ? '' : 's'} of the same kind in ${f.recurrence.after} conversations since${f.recurrence.runs?.length ? ` (${f.recurrence.runs.join(', ')}); open them and check it is the SAME failure before changing that text again` : ''}` : f.recurrence.verdict === 'resolved' ? `held: no recurrence in ${f.recurrence.after} conversations` : f.recurrence.verdict}` : '';
      L.push(`- "${f.title}": ${f.status}${rec}`);
    }
    L.push('');
  }
  L.push('Only the session ids above (and other runs from this window) may be cited as evidence. A revision may also cite the evidence of the finding it replaces.');
  return L.join('\n');
}

// ── the engine ─────────────────────────────────────────────────────────────────────────────────────

export interface RunResult { spawned: boolean; retroId?: string; sessionId?: string; reason?: string; pack?: RetroPack }

export interface ProposeResult {
  ok: boolean; id?: string; outcome?: 'proposed' | 'refused'; approval?: Approval; message?: string; error?: string;
  bytesBefore?: number; bytesAfter?: number;
}

export class Retro {
  private lastTick = 0;
  constructor(private readonly os: AgentOS, private readonly tm: TerminalManager) {}

  /** Agents a retro can run for: editable claude-code agents under the user root, not the OS's own workers. */
  candidates(): AgentManifest[] {
    return [...this.os.agents.values()].filter((ag) => !SYSTEM_AGENTS.has(ag.id) && ag.category !== 'System' && agentEditable(this.os, ag.id).ok);
  }

  /**
   * Scheduler entry. Once the configured hour has passed, give each candidate agent at most one retro per
   * day: a skipped row for a quiet day, a spawned run otherwise, bounded by `maxConcurrent`. Agents that
   * don't fit this tick are picked up by a later one.
   */
  tick(now = Date.now()): void {
    const cfg = this.os.settings.retroConfig();
    if (!cfg.enabled) return;
    if (now - this.lastTick < TICK_EVERY_MS) return;
    this.lastTick = now;
    this.settle();
    if (new Date(now).getHours() < cfg.hour) return;
    const day = localDay(now);
    let running = this.runningCount();
    for (const ag of this.candidates()) {
      if (running >= cfg.maxConcurrent) break;
      if (this.os.db.prepare('SELECT 1 FROM retro_runs WHERE agent = ? AND day = ? LIMIT 1').get(ag.id, day)) continue;
      const r = this.runFor(ag.id, { by: 'scheduler', now });
      if (r.spawned) running++;
    }
  }

  private runningCount(): number {
    return this.os.db.prepare("SELECT COUNT(*) AS n FROM retro_runs r JOIN term_sessions s ON s.id = r.session_id WHERE r.status = 'running' AND s.status = 'running'").get<{ n: number }>()?.n ?? 0;
  }

  /** Mark retros whose session ended as done, and resolve their cards once every finding is decided. */
  private settle(): void {
    const rows = this.os.db.prepare("SELECT r.id FROM retro_runs r LEFT JOIN term_sessions s ON s.id = r.session_id WHERE r.status = 'running' AND (s.id IS NULL OR s.status != 'running')").all<{ id: string }>();
    for (const r of rows) this.os.db.prepare("UPDATE retro_runs SET status = 'done' WHERE id = ?").run(r.id);
  }

  /**
   * Build the pack for one agent and, unless it's a quiet day (or `force`), spawn its retro. `since`
   * overrides the window start, which is how the falsifier replays a week of history on a snapshot.
   */
  runFor(agentId: string, opts: { force?: boolean; by?: string; now?: number; since?: number } = {}): RunResult {
    const editable = agentEditable(this.os, agentId);
    if (!editable.ok) return { spawned: false, reason: editable.error };
    const live = this.os.db
      .prepare("SELECT r.id FROM retro_runs r JOIN term_sessions s ON s.id = r.session_id WHERE r.agent = ? AND r.status = 'running' AND s.status = 'running' LIMIT 1")
      .get<{ id: string }>(agentId);
    if (live) return { spawned: false, retroId: live.id, reason: 'a retro for this agent is already running' };

    const until = opts.now ?? Date.now();
    const prev = this.os.db.prepare('SELECT until FROM retro_runs WHERE agent = ? ORDER BY created_at DESC LIMIT 1').get<{ until: number }>(agentId);
    const since = Math.max(until - MAX_WINDOW_MS, opts.since ?? prev?.until ?? until - DEFAULT_WINDOW_MS);
    const day = localDay(until);
    const pack = buildPack(this.os, agentId, since, until);
    const retroId = newId('retro');
    const skip = opts.force ? null : skipReason(pack);
    const ins = this.os.db.prepare('INSERT INTO retro_runs (id, agent, day, since, until, status, reason, pack, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    if (skip) {
      ins.run(retroId, agentId, day, since, until, 'skipped', skip, JSON.stringify(pack), Date.now());
      this.os.audit.append({ ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: opts.by ?? 'scheduler', type: 'retro.skipped', data: { agent: agentId, retroId, day, reason: skip, scorable: pack.counts.scorable } });
      return { spawned: false, retroId, reason: skip, pack };
    }
    if (!pack.sessionIds.length) {
      // Even a forced retro needs runs to cite (queued notes stay pending for a day that has some).
      ins.run(retroId, agentId, day, since, until, 'skipped', 'no runs in the window to review', JSON.stringify(pack), Date.now());
      return { spawned: false, retroId, reason: 'no runs in the window to review', pack };
    }
    const reason = pack.triggers.join('; ') || 'forced';
    ins.run(retroId, agentId, day, since, until, 'running', reason, JSON.stringify(pack), Date.now());
    const session = this.tm.createSession(agentId, `Retro · ${day}`, buildTask(pack, day), `retro:${retroId}`, true);
    this.os.db.prepare('UPDATE retro_runs SET session_id = ? WHERE id = ?').run(session.id, retroId);
    if (pack.notes.length) {
      const upd = this.os.db.prepare("UPDATE retro_notes SET status = 'consumed', retro_id = ? WHERE id = ? AND status = 'pending'");
      for (const n of pack.notes) upd.run(retroId, n.id);
    }
    this.os.audit.append({ ts: Date.now(), runId: session.id, tenant: this.os.tenant, principal: opts.by ?? 'scheduler', type: 'retro.started', data: { agent: agentId, retroId, day, since, until, triggers: pack.triggers, sessionId: session.id, forced: !!opts.force } });
    return { spawned: true, retroId, sessionId: session.id, reason, pack };
  }

  /** The retro row a `retro:<id>` session belongs to, if this session is one. */
  retroOfSession(sessionId: string): RunRow | undefined {
    const prov = this.tm.sessionProvenance(sessionId) ?? '';
    if (!prov.startsWith('retro:')) return undefined;
    return this.os.db.prepare('SELECT * FROM retro_runs WHERE id = ?').get<RunRow>(prov.slice('retro:'.length));
  }

  /** `retro_propose`: validate and store one finding. Writes nothing to the agent. */
  propose(sessionId: string, agent: string, body: Record<string, unknown>): ProposeResult {
    const refuse = (error: string): ProposeResult => ({ ok: false, outcome: 'refused', error });
    const run = this.retroOfSession(sessionId);
    if (!run) return refuse('retro_propose only works inside a retro run');
    if (run.agent !== agent) return refuse('this retro belongs to another agent');
    const action = String(body.action ?? 'claude_md.edit');
    if (action !== 'claude_md.edit') {
      return refuse(FUTURE_ACTIONS.includes(action)
        ? `"${action}" findings aren't supported yet; only claude_md.edit is. Describe this change in your report so a human sees it.`
        : `unknown action "${action}"; use claude_md.edit`);
    }
    const title = String(body.title ?? '').trim();
    const reason = String(body.reason ?? '').trim();
    const placement = String(body.placement ?? '').trim();
    if (!title || title.length > 120) return refuse('title is required (1–120 chars): what changes, in a few words');
    if (!reason) return refuse('reason is required: what went wrong (or what is redundant), and how this change addresses it');
    if (!placement) return refuse('placement is required: why this belongs in CLAUDE.md (re-read on every run) rather than a skill, the KB or memory');
    const evidence = Array.isArray(body.evidence) ? [...new Set(body.evidence.map((x) => String(x).trim()).filter(Boolean))] : [];
    if (!evidence.length) return refuse('evidence is required: the session ids (from your retro evidence) that show the problem');
    const replacesId = body.replaces ? String(body.replaces).trim() : '';
    const replaced = replacesId ? this.os.db.prepare('SELECT * FROM retro_findings WHERE id = ? AND agent = ?').get<FindingRow>(replacesId, agent) : undefined;
    if (replacesId && !replaced) return refuse(`no finding ${replacesId} of yours to replace`);
    if (replaced && replaced.status !== 'proposed') return refuse(`finding ${replacesId} is already ${replaced.status}; only an open finding can be revised`);
    const pack = json<RetroPack>(run.pack, { sessionIds: [] } as unknown as RetroPack);
    // A revision may keep citing the runs that justified the finding it replaces.
    const citable = new Set([...pack.sessionIds, ...(replaced ? json<string[]>(replaced.evidence, []) : [])]);
    const bad = evidence.filter((id) => !citable.has(id));
    if (bad.length) return refuse(`these ids are not runs from this retro's window: ${bad.slice(0, 5).join(', ')}. Cite session ids listed in your evidence (or other runs of yours from the same window).`);
    const fixes = Array.isArray(body.fixes) ? [...new Set(body.fixes.map((x) => String(x).trim()).filter(Boolean))] : [];
    const notCited = fixes.filter((id) => !evidence.includes(id));
    if (notCited.length) return refuse(`fixes must be a subset of evidence; not cited: ${notCited.slice(0, 5).join(', ')}`);
    if (body.claudeMd !== undefined) return refuse('a full CLAUDE.md rewrite cannot be a finding; express the change as claudeMdEdits (exact, unique oldString → newString) or claudeMdAppend');
    const patch: ClaudeMdPatch = {};
    if (Array.isArray(body.claudeMdEdits) && body.claudeMdEdits.length) {
      patch.claudeMdEdits = (body.claudeMdEdits as Array<Record<string, unknown>>).map((e) => ({ oldString: String(e?.oldString ?? ''), newString: String(e?.newString ?? '') }));
    }
    if (typeof body.claudeMdAppend === 'string' && body.claudeMdAppend.trim()) patch.claudeMdAppend = body.claudeMdAppend;
    if (!patch.claudeMdEdits && !patch.claudeMdAppend) return refuse('nothing to change: pass claudeMdEdits and/or claudeMdAppend');

    const editable = agentEditable(this.os, agent);
    if (!editable.ok) return refuse(editable.error);
    const current = readAgentSnapshot(editable.ag).claudeMd;
    if (body.baseHash !== undefined && String(body.baseHash) !== contentHash(current)) {
      return refuse(`your baseHash is stale: CLAUDE.md is now ${contentHash(current)}. Re-read it with agent_get.`);
    }
    const resolved = resolveClaudeMd(current, patch);
    if (!resolved.ok) return refuse(resolved.error);
    if (resolved.text === undefined || resolved.text === current) return refuse('this patch leaves CLAUDE.md unchanged');
    const size = assessClaudeMdSize(current, resolved.text);
    if (size.over) return refuse(size.error ?? 'over the CLAUDE.md budget');
    const risk = assessClaudeMdEdit(current, resolved.text);

    const existing = this.os.db
      .prepare("SELECT id, retro_id, title, payload FROM retro_findings WHERE agent = ? AND status = 'proposed'")
      .all<{ id: string; retro_id: string; title: string; payload: string }>(agent)
      .filter((f) => f.id !== replacesId);
    const same = existing.find((f) => f.payload === JSON.stringify(patch));
    if (same) return refuse(`an identical change is already awaiting review: "${same.title}" (${same.id})`);
    // Two open findings rewriting the same text: approving one makes the other conflict, and the reviewer
    // has to work out which is current. Revise the open one instead.
    const mine = editRanges(current, patch);
    const clash = existing.find((f) => overlaps(mine, editRanges(current, json<ClaudeMdPatch>(f.payload, {}))));
    if (clash) return refuse(`this change touches the same text as your open finding "${clash.title}" (${clash.id}). Revise that one instead: pass replaces: "${clash.id}"`);
    if (existing.filter((f) => f.retro_id === run.id).length >= MAX_FINDINGS) return refuse(`a retro files at most ${MAX_FINDINGS} findings; keep the ones that matter most`);

    // What recurrence will be counted against: the failure bases + denied capabilities of the runs the
    // finding says it FIXES, not everything it cites: evidence is often context (live: a prune citing a run
    // that also tripped an unrelated denial read "did not hold" every time that denial recurred). Only FAILED
    // runs give a basis, so a `partial` is not scored against every partial run that follows it.
    const cited = new Set(fixes);
    const bases = [...new Set(pack.conversations.filter((c) => RECUR_VERDICTS.has(c.verdict) && c.runs.some((r) => cited.has(r))).map((c) => c.basis))];
    const caps = [...new Set([...pack.denials, ...pack.rejections].filter((d) => d.runs.some((r) => cited.has(r))).map((d) => d.capability))];

    const approval = approvalFor('claude_md.edit');
    const id = newId('retroFinding');
    this.os.db
      .prepare('INSERT INTO retro_findings (id, retro_id, agent, title, reason, evidence, action, placement, payload, base_hash, bytes_before, bytes_after, approval, status, signature, replaces, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, run.id, agent, title, clip(reason, 4000), JSON.stringify(evidence), 'claude_md.edit', clip(placement, 1000), JSON.stringify(patch), contentHash(current), risk.bytesBefore, risk.bytesAfter, approval, 'proposed', JSON.stringify({ bases, caps, fixes }), replaced?.id ?? null, Date.now());
    if (replaced) {
      this.os.db.prepare("UPDATE retro_findings SET status = 'superseded', decided_by = ?, decided_at = ?, note = ? WHERE id = ? AND status = 'proposed'").run(`retro:${run.id}`, Date.now(), `revised by ${id}`, replaced.id);
      this.os.audit.append({ ts: Date.now(), runId: sessionId, tenant: this.os.tenant, principal: `agent:${agent}`, type: 'retro.finding.superseded', data: { agent, retroId: run.id, findingId: replaced.id, by: id } });
      if (replaced.retro_id !== run.id) this.refreshCard(replaced.retro_id);
    }
    this.os.audit.append({ ts: Date.now(), runId: sessionId, tenant: this.os.tenant, principal: `agent:${agent}`, type: 'retro.finding.proposed', data: { agent, retroId: run.id, findingId: id, title, approval, bytesBefore: risk.bytesBefore, bytesAfter: risk.bytesAfter, destructive: risk.destructive, evidence: evidence.length } });
    this.refreshCard(run.id);
    const delta = risk.bytesAfter - risk.bytesBefore;
    return {
      ok: true, id, outcome: 'proposed', approval, bytesBefore: risk.bytesBefore, bytesAfter: risk.bytesAfter,
      message: `${replaced ? `Revised "${replaced.title}" as` : 'Filed finding'} "${title}". NOTHING has changed: a human reviews it before it touches your prompt (CLAUDE.md would go ${risk.bytesBefore} → ${risk.bytesAfter} chars, ${delta >= 0 ? '+' : ''}${delta}).${risk.destructive ? ` Note: ${risk.reason}; the reviewer will see that.` : ''}`,
    };
  }

  /** `retro_withdraw`: drop one of this agent's own unreviewed findings, with the reason. */
  withdraw(sessionId: string, agent: string, body: Record<string, unknown>): { ok: boolean; error?: string; message?: string } {
    const run = this.retroOfSession(sessionId);
    if (!run) return { ok: false, error: 'retro_withdraw only works inside a retro run' };
    if (run.agent !== agent) return { ok: false, error: 'this retro belongs to another agent' };
    const id = String(body.id ?? '').trim();
    const reason = String(body.reason ?? '').trim();
    if (!reason) return { ok: false, error: 'reason is required: what makes this finding wrong or unnecessary now' };
    const blk = this.os.db.prepare('SELECT * FROM retro_blockers WHERE id = ? AND agent = ?').get<BlockerRow>(id, agent);
    if (blk) {
      if (blk.status !== 'open') return { ok: false, error: `blocker ${id} is already ${blk.status}; only an open blocker can be withdrawn` };
      const now = Date.now();
      this.os.db.prepare("UPDATE retro_blockers SET status = 'withdrawn', decided_by = ?, decided_at = ?, note = ?, last_retro = ?, updated_at = ? WHERE id = ? AND status = 'open'").run(`retro:${run.id}`, now, clip(reason, 1000), run.id, now, id);
      this.os.audit.append({ ts: now, runId: sessionId, tenant: this.os.tenant, principal: `agent:${agent}`, type: 'retro.blocker.withdrawn', data: { agent, retroId: run.id, blockerId: id, reason: clip(reason, 300) } });
      this.refreshCard(blk.retro_id);
      if (run.id !== blk.retro_id) this.refreshCard(run.id);
      return { ok: true, message: `Withdrew blocker "${blk.title}". It leaves the Insights list.` };
    }
    const f = this.os.db.prepare('SELECT * FROM retro_findings WHERE id = ? AND agent = ?').get<FindingRow>(id, agent);
    if (!f) return { ok: false, error: `no finding or blocker ${id} of yours` };
    if (f.status !== 'proposed') return { ok: false, error: `finding ${id} is already ${f.status}; only an open finding can be withdrawn` };
    this.os.db.prepare("UPDATE retro_findings SET status = 'withdrawn', decided_by = ?, decided_at = ?, note = ? WHERE id = ? AND status = 'proposed'").run(`retro:${run.id}`, Date.now(), clip(reason, 1000), id);
    this.os.audit.append({ ts: Date.now(), runId: sessionId, tenant: this.os.tenant, principal: `agent:${agent}`, type: 'retro.finding.withdrawn', data: { agent, retroId: run.id, findingId: id, reason: clip(reason, 300) } });
    this.refreshCard(f.retro_id);
    return { ok: true, message: `Withdrew "${f.title}". It leaves the review card; nothing about your prompt changed.` };
  }

  /**
   * `retro_block`: file (or update) one thing holding this agent back that only a person can fix. Like a
   * finding it must cite runs from its own pack; unlike one it changes nothing about the agent, so there is
   * no patch to check, only the evidence. The cost a person sees is computed here from those runs.
   */
  block(sessionId: string, agent: string, body: Record<string, unknown>): ProposeResult {
    const refuse = (error: string): ProposeResult => ({ ok: false, outcome: 'refused', error });
    const run = this.retroOfSession(sessionId);
    if (!run) return refuse('retro_block only works inside a retro run');
    if (run.agent !== agent) return refuse('this retro belongs to another agent');
    const updatesId = body.updates ? String(body.updates).trim() : '';
    const target = updatesId ? this.os.db.prepare('SELECT * FROM retro_blockers WHERE id = ? AND agent = ?').get<BlockerRow>(updatesId, agent) : undefined;
    if (updatesId && !target) return refuse(`no blocker ${updatesId} of yours to update`);
    if (target?.status === 'dismissed') return refuse(`${target.decided_by ?? 'a person'} dismissed "${target.title}"${target.note ? ` ("${clip(target.note, 200)}")` : ''}. Don't file it again; if you disagree, say so in your report.`);
    const title = String(body.title ?? target?.title ?? '').trim();
    const what = String(body.what ?? target?.what ?? '').trim();
    const ask = String(body.ask ?? target?.ask ?? '').trim();
    const kind = String(body.kind ?? target?.kind ?? '').trim() as BlockerKind;
    if (!title || title.length > 120) return refuse('title is required (1–120 chars): what is blocked, in a few words');
    if (!BLOCKER_KINDS.includes(kind)) return refuse(`kind must be one of ${BLOCKER_KINDS.join(', ')}`);
    if (!what) return refuse('what is required: what keeps happening in the cited runs, and what it costs');
    if (!ask) return refuse('ask is required: the ONE concrete thing a person should do (e.g. "connect the Stripe account for support@" or "raise the shell.exec rule for git push to allow")');
    const evidence = Array.isArray(body.evidence) ? [...new Set(body.evidence.map((x) => String(x).trim()).filter(Boolean))] : [];
    if (!evidence.length) return refuse('evidence is required: the session ids (from your retro evidence) where this held you back');
    const pack = json<RetroPack>(run.pack, { sessionIds: [] } as unknown as RetroPack);
    const had = target ? json<string[]>(target.evidence, []) : [];
    const citable = new Set([...pack.sessionIds, ...had]);
    const bad = evidence.filter((id) => !citable.has(id));
    if (bad.length) return refuse(`these ids are not runs from this retro's window: ${bad.slice(0, 5).join(', ')}. Cite session ids listed in your evidence (or other runs of yours from the same window).`);
    const fresh = evidence.filter((id) => !had.includes(id));
    const now = Date.now();

    if (target) {
      // Seen again. A fixed (or withdrawn) blocker that is back needs runs from THIS window: that is the claim.
      const reopen = target.status !== 'open';
      if (reopen && !fresh.length) return refuse(`"${target.title}" is ${target.status}; to reopen it, cite the runs from this window where it held you back again`);
      const merged = [...had, ...fresh];
      const c = costOf(this.os, merged);
      const note = reopen && target.status === 'fixed' ? `came back after ${target.decided_by ?? 'a person'} marked it fixed${target.decided_at ? ` on ${fmtTs(target.decided_at)}` : ''}` : target.note;
      this.os.db.prepare(`UPDATE retro_blockers SET kind = ?, title = ?, what = ?, ask = ?, evidence = ?, status = 'open', reopened = reopened + ?, first_seen = ?, last_seen = ?,
        decided_by = ${reopen ? 'NULL' : 'decided_by'}, decided_at = ${reopen ? 'NULL' : 'decided_at'}, note = ?, last_retro = ?, updated_at = ? WHERE id = ?`)
        .run(kind, title, clip(what, 2000), clip(ask, 1000), JSON.stringify(merged), reopen && target.status === 'fixed' ? 1 : 0, Math.min(target.first_seen, c.first || target.first_seen), Math.max(target.last_seen, c.last), note, run.id, now, target.id);
      const type = reopen ? 'retro.blocker.reopened' : 'retro.blocker.updated';
      this.os.audit.append({ ts: now, runId: sessionId, tenant: this.os.tenant, principal: `agent:${agent}`, type, data: { agent, retroId: run.id, blockerId: target.id, kind, title, was: target.status, newRuns: fresh.length } });
      this.refreshCard(run.id);
      if (target.last_retro && target.last_retro !== run.id) this.refreshCard(target.last_retro);
      return { ok: true, id: target.id, outcome: 'proposed', message: reopen
        ? `Reopened "${title}"${target.status === 'fixed' ? ' as came back after being fixed' : ''}, with ${fresh.length} new run${fresh.length === 1 ? '' : 's'}. It is back on the Insights list.`
        : `Updated "${title}" (${fresh.length} new run${fresh.length === 1 ? '' : 's'}, ${merged.length} in all). It stays on the Insights list.` };
    }

    const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const same = this.os.db.prepare("SELECT id, title, status, decided_by, note FROM retro_blockers WHERE agent = ? AND status IN ('open', 'dismissed', 'fixed')")
      .all<{ id: string; title: string; status: string; decided_by: string | null; note: string | null }>(agent)
      .find((b) => norm(b.title) === norm(title));
    if (same?.status === 'dismissed') return refuse(`${same.decided_by ?? 'a person'} dismissed "${same.title}"${same.note ? ` ("${clip(same.note, 200)}")` : ''}. Don't file it again.`);
    if (same) return refuse(`you already have "${same.title}" (${same.id}, ${same.status}). Pass updates: "${same.id}" with today's runs instead.`);
    const filedHere = this.os.db.prepare('SELECT COUNT(*) AS n FROM retro_blockers WHERE retro_id = ?').get<{ n: number }>(run.id)?.n ?? 0;
    if (filedHere >= MAX_NEW_BLOCKERS) return refuse(`a retro files at most ${MAX_NEW_BLOCKERS} new blockers; keep the ones that cost the most`);
    const c = costOf(this.os, evidence);
    const id = newId('retroBlocker');
    this.os.db.prepare('INSERT INTO retro_blockers (id, retro_id, agent, kind, title, what, ask, evidence, status, reopened, first_seen, last_seen, last_retro, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)')
      .run(id, run.id, agent, kind, title, clip(what, 2000), clip(ask, 1000), JSON.stringify(evidence), 'open', c.first || now, c.last || now, run.id, now, now);
    this.os.audit.append({ ts: now, runId: sessionId, tenant: this.os.tenant, principal: `agent:${agent}`, type: 'retro.blocker.filed', data: { agent, retroId: run.id, blockerId: id, kind, title, runs: c.runs, costUsd: Math.round(c.costUsd * 100) / 100 } });
    this.refreshCard(run.id);
    return { ok: true, id, outcome: 'proposed', message: `Filed blocker "${title}" (${c.runs} run${c.runs === 1 ? '' : 's'}, $${c.costUsd.toFixed(2)}). A person sees it on Insights → Blockers; nothing about you changed.` };
  }

  /** A person closes a blocker: `fixed` (the next retro reopens it if it comes back) or `dismissed` (not real,
   *  or won't fix; the next retro is told not to file it again). Caller has checked the role. */
  decideBlocker(id: string, decision: 'fixed' | 'dismissed', by: string, note?: string): { ok: boolean; status?: BlockerStatus; error?: string } {
    const row = this.os.db.prepare('SELECT * FROM retro_blockers WHERE id = ?').get<BlockerRow>(id);
    if (!row) return { ok: false, error: 'no such blocker' };
    if (row.status !== 'open') return { ok: false, error: `this blocker is already ${row.status}` };
    const now = Date.now();
    this.os.db.prepare('UPDATE retro_blockers SET status = ?, decided_by = ?, decided_at = ?, note = ?, updated_at = ? WHERE id = ?').run(decision, by, now, note ? clip(note, 1000) : null, now, id);
    this.os.audit.append({ ts: now, runId: '-', tenant: this.os.tenant, principal: by, type: decision === 'fixed' ? 'retro.blocker.fixed' : 'retro.blocker.dismissed', data: { agent: row.agent, blockerId: id, kind: row.kind, title: row.title, reopened: row.reopened, openForMs: now - row.created_at, ...(note ? { note: clip(note, 300) } : {}) } });
    this.refreshCard(row.retro_id);
    if (row.last_retro && row.last_retro !== row.retro_id) this.refreshCard(row.last_retro);
    return { ok: true, status: decision };
  }

  /** Post the retro's Inbox card on its first finding; afterwards keep it in step (count, titles, resolved). */
  refreshCard(retroId: string): void {
    const run = this.os.db.prepare('SELECT * FROM retro_runs WHERE id = ?').get<RunRow>(retroId);
    if (!run) return;
    const findings = this.os.db.prepare('SELECT title, status FROM retro_findings WHERE retro_id = ? ORDER BY created_at ASC').all<{ title: string; status: string }>(retroId);
    // Blockers this retro filed, or last updated (a reopened one belongs on today's card).
    const blockers = this.os.db.prepare('SELECT title, kind, status FROM retro_blockers WHERE retro_id = ? OR last_retro = ? ORDER BY created_at ASC').all<{ title: string; kind: string; status: string }>(retroId, retroId);
    if (!findings.length && !blockers.length) return;
    const pending = findings.filter((f) => f.status === 'proposed').length;
    const reviewed = findings.filter((f) => f.status !== 'superseded' && f.status !== 'withdrawn').length;
    const openBlockers = blockers.filter((b) => b.status === 'open').length;
    const parts = [
      pending ? `proposes ${pending} change${pending === 1 ? '' : 's'} to itself` : '',
      openBlockers ? `is blocked on ${openBlockers} thing${openBlockers === 1 ? '' : 's'} only a person can fix` : '',
    ].filter(Boolean);
    const title = parts.length
      ? `${run.agent} ${parts.join(' and ')}`
      : reviewed && !blockers.length
        ? `${run.agent}'s retro: all ${reviewed} finding${reviewed === 1 ? '' : 's'} reviewed`
        : reviewed || blockers.length
        ? `${run.agent}'s retro: everything reviewed`
        : `${run.agent}'s retro: its findings were revised or withdrawn by a later retro`;
    const mark: Record<string, string> = { proposed: '•', applied: '✓', rejected: '✗', conflict: '⚠', superseded: '↻', withdrawn: '–' };
    const bmark: Record<string, string> = { open: '■', fixed: '✓', dismissed: '✗', withdrawn: '–' };
    const sections = [
      findings.length ? `Changes to its prompt:\n${findings.map((f) => `${mark[f.status] ?? '•'} ${f.title}`).join('\n')}` : '',
      blockers.length ? `Blockers:\n${blockers.map((b) => `${bmark[b.status] ?? '■'} [${b.kind}] ${b.title}`).join('\n')}` : '',
    ].filter(Boolean);
    const body = `From its retro for ${run.day} (${run.reason ?? ''}).\n\n${sections.join('\n\n')}\n\nReview them on Insights: nothing changes until someone acts.`;
    const args = { retroId, agent: run.agent, day: run.day, pending, total: findings.length, blockers: openBlockers };
    const status = pending || openBlockers ? 'open'
      : findings.some((f) => f.status === 'applied') || blockers.some((b) => b.status === 'fixed') ? 'approved'
      : findings.some((f) => f.status === 'rejected' || f.status === 'conflict') || blockers.some((b) => b.status === 'dismissed') ? 'rejected'
      : 'superseded'; // everything was revised or withdrawn by a later retro: nothing left to review here
    if (!run.card_id) {
      const cardId = this.tm.postRetroCard({ sessionId: run.session_id ?? `retro:${retroId}`, agent: run.agent, title, body, args });
      this.os.db.prepare('UPDATE retro_runs SET card_id = ? WHERE id = ?').run(cardId, retroId);
    } else {
      this.tm.updateRetroCard(run.card_id, { title, body, args, status });
    }
  }

  /** Approve (apply) or reject one finding. Caller has already checked the reviewer may do this. */
  decide(findingId: string, approve: boolean, by: string, note?: string): { ok: boolean; status?: FindingStatus; rev?: number | null; conflict?: boolean; error?: string } {
    const row = this.os.db.prepare('SELECT f.*, r.day AS day FROM retro_findings f LEFT JOIN retro_runs r ON r.id = f.retro_id WHERE f.id = ?').get<FindingRow & { day: string | null }>(findingId);
    if (!row) return { ok: false, error: 'no such finding' };
    if (row.status !== 'proposed') return { ok: false, error: `this finding was already ${row.status}` };
    const now = Date.now();
    const close = (status: FindingStatus, rev: number | null = null): void => {
      this.os.db.prepare('UPDATE retro_findings SET status = ?, rev = ?, decided_by = ?, decided_at = ?, note = ? WHERE id = ?').run(status, rev, by, now, note ?? null, findingId);
      this.refreshCard(row.retro_id);
    };
    if (!approve) {
      close('rejected');
      this.os.audit.append({ ts: now, runId: '-', tenant: this.os.tenant, principal: by, type: 'retro.finding.rejected', data: { agent: row.agent, findingId, retroId: row.retro_id, title: row.title, note: note ?? undefined } });
      return { ok: true, status: 'rejected' };
    }
    const editable = agentEditable(this.os, row.agent);
    if (!editable.ok) return { ok: false, error: editable.error };
    const current = readAgentSnapshot(editable.ag).claudeMd;
    // Re-apply the PATCH to whatever the prompt says now: an approved edit from the same retro (or a
    // human's own edit) may have landed since. A vanished anchor is a conflict, never a guess.
    const resolved = resolveClaudeMd(current, json<ClaudeMdPatch>(row.payload, {}));
    if (!resolved.ok || resolved.text === undefined) {
      close('conflict');
      this.os.audit.append({ ts: now, runId: '-', tenant: this.os.tenant, principal: by, type: 'retro.finding.conflict', data: { agent: row.agent, findingId, retroId: row.retro_id, error: resolved.ok ? 'no change' : resolved.error } });
      return { ok: false, conflict: true, status: 'conflict', error: `the prompt changed since this was proposed and the edit no longer applies (${resolved.ok ? 'no change' : resolved.error}). Nothing was changed; the next retro can propose it again.` };
    }
    const size = assessClaudeMdSize(current, resolved.text);
    if (size.over) return { ok: false, error: `applied to the current prompt this would exceed the ${size.budget}-char budget. Nothing was changed.` };
    const applied = applyAgentEdit(this.os, editable.ag, { claudeMd: resolved.text }, { summary: `retro ${row.day ?? ''}: ${row.title} (approved by ${by})`.trim(), author: by });
    if (!applied.ok) return { ok: false, error: applied.error };
    close('applied', applied.rev);
    this.os.audit.append({ ts: now, runId: '-', tenant: this.os.tenant, principal: by, type: 'retro.finding.applied', data: { agent: row.agent, findingId, retroId: row.retro_id, title: row.title, rev: applied.rev, bytesBefore: current.length, bytesAfter: resolved.text.length } });
    return { ok: true, status: 'applied', rev: applied.rev };
  }

  /** Queue a mid-run self-edit of CLAUDE.md for the next retro (see the module header). */
  queueNote(agent: string, sessionId: string | null, payload: Record<string, unknown>): string {
    const id = newId('retroNote');
    this.os.db.prepare("INSERT INTO retro_notes (id, agent, session_id, payload, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)").run(id, agent, sessionId, JSON.stringify(payload), Date.now());
    this.os.audit.append({ ts: Date.now(), runId: sessionId ?? '-', tenant: this.os.tenant, principal: `agent:${agent}`, type: 'retro.note.queued', data: { agent, noteId: id } });
    return id;
  }

  runs(agent: string, limit = 14): RetroRunRow[] {
    this.settle();
    return this.os.db
      .prepare("SELECT r.*, (SELECT COUNT(*) FROM retro_findings f WHERE f.retro_id = r.id AND f.status NOT IN ('superseded', 'withdrawn')) AS findings FROM retro_runs r WHERE r.agent = ? ORDER BY r.created_at DESC LIMIT ?")
      .all<RunRow & { findings: number }>(agent, limit)
      .map((r) => ({ id: r.id, agent: r.agent, day: r.day, since: r.since, until: r.until, status: r.status as RetroRunRow['status'], reason: r.reason, sessionId: r.session_id, cardId: r.card_id, findings: r.findings, createdAt: r.created_at }));
  }

  pendingNotes(agent: string): number {
    return this.os.db.prepare("SELECT COUNT(*) AS n FROM retro_notes WHERE agent = ? AND status = 'pending'").get<{ n: number }>(agent)?.n ?? 0;
  }
}
