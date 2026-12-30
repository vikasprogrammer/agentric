/**
 * Automations — triggers that auto-invoke agent sessions. This is the pillar that turns the
 * console into an OS: an Automation = a trigger (cron schedule or inbound webhook) + an agent +
 * a task template. When it fires, it spawns a normal terminal session — so everything downstream
 * (Inbox task card, gate hook, approval cards, audit) just works, unattended.
 *
 * Vocabulary: an **Automation** is the user-facing object; its **trigger** is the firing condition
 * (`TriggerRef` in types.ts); the **Orchestrator** (core/orchestrator.ts) remains the internal run
 * engine. Zero-dependency cron: a minimal 5-field parser below (minute hour dom month dow).
 */
import { poolExhausted } from './runtime-account-check';
import { randomBytes } from 'crypto';
import { requestMetrics } from './request-metrics';
import { newId } from '../id';
import * as os from 'os';
import * as path from 'path';
import { Strategist } from './strategist';
import { AgentOS } from '../kernel';
import { Db } from '../state/db';
import { DmRef, inboxFileName, TerminalManager } from '../terminal';
import { CodingRuntimeId, isCodingRuntime, SCHEDULED_FIRE_GRACE_MS, SCHEDULED_RUN_GRACE_MS, Task, TaskDiscussionDelivery, TaskDispatchBlock, TaskTimelineEntry } from '../types';
import { runPrecheck, precheckVerdict, precheckBaseEnv, precheckNote, validatePrecheck, type PrecheckResult, type PrecheckVerdict } from './precheck';
import { chooseAgent, dispatch, routerBrain, RouterCandidate } from './router';
import { reviewGoals } from './goal-review';
import { reviewScorecard } from './scorecard';
import { askForBets, BET_ASK_BY, goalsToAsk } from './bet-asks';
import { Retro } from './retro';
import { autoArchiveSessions } from './session-tidy';
import { reviewBets } from './bet-review';
import { DirectMessages, type PostTo } from './direct-messages';
import { lookupChannelByName } from '../connectors/slack';
import { reviewLoginExpiry } from './login-expiry';
import { recordCapabilityGap } from './capability-gap';
import { SOCIAL_REPLY } from './intent';
import { answerAsk } from './ask';
import { ensureConcierge, ensureOperator, CONCIERGE_ID, OPERATOR_ID } from './concierge';
import { sweepStrandedTasks } from './task-reconcile';
import { applyTaskHygiene, archivedTotal } from './task-hygiene';
import { sweepUrgentProposals } from './urgent-proposals';
import { refreshStaleUsage, BACKGROUND_USAGE_STALE_MS } from './runtime-account-usage';
import { WakeupQueue } from './wakeups';
import { AgentWaits } from './waits';
import { AgentricCommand, AgentricSurface, agentricBody, agentricHelp, parseAgentricCommand } from './agentric-commands';
import { consolePage } from '../governance/chat-links';
import { OFFER_TTL_MS, backNotice, continuityVerdict, freshNotice, freshPreface, nudgeNotice, parseContinuityCommand } from './chat-continuity';
import {
  DEDUPE_TTL_MS,
  Headers as WHHeaders,
  THREAD_TTL_MS,
  deliveryKey,
  evaluateFilter,
  evaluatePredicates,
  parseFilter,
  resolveEvent,
  threadKey,
  validateFilter,
  verifySignature,
} from './webhook-ingress';

// ── minimal cron (5 fields: minute hour day-of-month month day-of-week) ──────────
// Supports: * , a-b , */n , a-b/n , lists. dow 0-7 (7 ≡ 0 = Sunday).

interface CronSpec {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domStar: boolean;
  dowStar: boolean;
}

function parseField(field: string, min: number, max: number): Set<number> {
  const out = new Set<number>();
  for (const part of field.split(',')) {
    const m = part.match(/^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/);
    if (!m) throw new Error(`invalid cron field "${part}"`);
    const step = m[2] ? Number(m[2]) : 1;
    if (step < 1) throw new Error(`invalid cron step in "${part}"`);
    let lo = min;
    let hi = max;
    if (m[1] !== '*') {
      const [a, b] = m[1].split('-').map(Number);
      lo = a;
      hi = b ?? (m[2] ? max : a); // "5/10" = every 10 starting at 5; bare "5" = just 5
    }
    if (lo < min || hi > max || lo > hi) throw new Error(`cron value out of range in "${part}" (${min}-${max})`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr: string): CronSpec {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('cron needs 5 fields: minute hour day-of-month month day-of-week');
  const dow = parseField(parts[4], 0, 7);
  if (dow.has(7)) dow.add(0); // 7 ≡ Sunday
  return {
    minute: parseField(parts[0], 0, 59),
    hour: parseField(parts[1], 0, 23),
    dom: parseField(parts[2], 1, 31),
    month: parseField(parts[3], 1, 12),
    dow,
    domStar: parts[2] === '*',
    dowStar: parts[4] === '*',
  };
}

export function cronMatches(spec: CronSpec, d: Date): boolean {
  if (!spec.minute.has(d.getMinutes())) return false;
  if (!spec.hour.has(d.getHours())) return false;
  if (!spec.month.has(d.getMonth() + 1)) return false;
  // Standard cron semantics: if BOTH dom and dow are restricted, either may match.
  const domOk = spec.dom.has(d.getDate());
  const dowOk = spec.dow.has(d.getDay());
  if (spec.domStar && spec.dowStar) return true;
  if (spec.domStar) return dowOk;
  if (spec.dowStar) return domOk;
  return domOk || dowOk;
}

/**
 * The next time (epoch ms) a 5-field cron expression fires at or after `from` (default now). Minute-
 * grained to match the scheduler tick, and scanned forward from the NEXT whole minute (a match in the
 * current minute has already fired or is firing). Returns null if nothing matches within ~13 months — a
 * defensive bound (a valid cron always fires within a year; an impossible combo like `0 0 30 2 *`,
 * Feb 30, never does). Cheap enough to call per-automation on a list render: worst case ≈ a year of
 * minute steps of Set lookups, and real schedules resolve in far fewer.
 */
export function nextCronRun(expr: string, from: Date = new Date()): number | null {
  const spec = parseCron(expr);
  const d = new Date(from.getTime());
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1); // start at the next whole minute
  const limit = d.getTime() + 400 * 86_400_000;
  for (let t = d.getTime(); t <= limit; t += 60_000) {
    if (cronMatches(spec, new Date(t))) return t;
  }
  return null;
}

/** How far back (minutes) a cron occurrence is still worth catching up. A cron fires in ONE scheduled
 *  minute; if that minute is skipped — over the concurrency cap, or the box was mid-restart/deploy — the
 *  old scheduler dropped it until the next day. The catch-up window lets `tick()` keep retrying that
 *  occurrence until headroom appears, bounded so a long outage never fires an ancient/absurdly-stale run
 *  (only the single most-recent occurrence is ever owed — no backlog replay). 2 h is generous enough to
 *  cover a deploy window and many cap-relief ticks, tight enough that a daily 09:00 report never fires in
 *  the afternoon. */
export const CRON_CATCHUP_MIN = 120;

/**
 * The most recent minute (epoch ms) at or before `from` that `spec` matches, scanned back at most
 * `windowMin` minutes; null if it didn't fire within the window. Minute-grained to match the tick. Used by
 * the scheduler to detect a cron occurrence it still owes (missed its exact minute) vs one already run —
 * combined with `lastFiredAt`, it fires at most once per occurrence.
 */
export function recentCronOccurrence(spec: CronSpec, from: Date, windowMin: number): number | null {
  const d = new Date(from.getTime());
  d.setSeconds(0, 0);
  const start = d.getTime();
  for (let i = 0; i <= windowMin; i++) {
    const t = start - i * 60_000;
    if (cronMatches(spec, new Date(t))) return t;
  }
  return null;
}

// ── the automation object ─────────────────────────────────────────────────────────

/**
 * How a fired automation runs its claude-code agent:
 *   - `headless`    — `claude -p`, runs to completion and exits (the pane dies, the session flips
 *     to idle, the pile-up guard releases). The unattended-correct default: no TUI, so the
 *     upstream interactive-scroll issues don't apply and cron re-fires cleanly.
 *   - `interactive` — a normal attachable claude TUI that stays open until closed. Good for
 *     automations you want to babysit. The next cron occurrence closes the previous run if it's idle
 *     (`TerminalManager.supersedeIdleRun`) and skips only while it's attached/claimed/mid-turn/blocked.
 */
export type ExecMode = 'interactive' | 'headless';

// ── chat-trigger filters (slack/discord/telegram/clickup share this shape) ──────
// A chat automation's `filter` is `<scope> [when …] [unless …]`. The scope half is an exact event-type
// or channel/chat id (blank / `*` = any); everything from the first `when`/`unless` keyword on is a
// payload predicate in the grammar `webhook-ingress.ts` already owns. Splitting them here means the
// two halves never have to know about each other, and a filter with no clause parses to exactly its
// historical scope string.

/** The scope half of a chat filter, lowercased and trimmed. '' = match any. */
function chatScope(filter: string | undefined): string {
  return parseFilter(filter).events.trim().toLowerCase();
}

/** Does a chat scope admit this event? Exact match on the event type OR the channel/chat id. */
function matchesChatScope(scope: string, eventType: string, channel: string): boolean {
  if (!scope || scope === '*') return true;
  return scope === eventType.trim().toLowerCase() || scope === channel.trim().toLowerCase();
}

/** A Slack channel id looks like this (`digest.ts`'s own check before it trusts a configured channel
 *  ref without a lookup) — anything else in scope position is a human-typed name. Case-SENSITIVE,
 *  matching `digest.ts`: real Slack ids are always upper-case, and a case-insensitive version of this
 *  regex also matches plenty of lower-case channel names that start with c/g/d — "general" included. */
const SLACK_CHANNEL_ID_RE = /^[CGD][A-Z0-9]{6,}$/;
/** Event-type scopes a Slack filter may name instead of a channel — never worth a channel lookup. */
const SLACK_EVENT_SCOPES = new Set(['message', 'app_mention', 'slash_command']);
/** Where a chat filter's scope half ends — the same cut `parseFilter` makes, kept local so callers here
 *  don't need webhook-ingress's internals just to isolate the scope token. */
const CHAT_FILTER_KEYWORD_RE = /(^|[\s,])(when|unless)(\s|$)/i;

/**
 * Resolve a Slack automation filter's scope half from a channel NAME to its id, so an operator can type
 * `general` the same way they already can for `slack_send` / "post results to" — both resolve a name via
 * `lookupChannelByName`. Without this, a channel-scoped `slack` filter saves the name VERBATIM, and
 * {@link Automations.watchesSlackChannel} / {@link matchesChatScope} only ever compare it against the
 * real Slack channel id an inbound event carries — so a name never matches and the automation silently
 * never fires on the channel it was meant to watch (see the KB writeup this bug produced).
 *
 * Leaves '', `*`, an event type, or anything already shaped like a channel id untouched. Throws on a name
 * that doesn't resolve — the same save-time-only failure mode as {@link validateFilter}, so a typo is
 * caught when the automation is saved rather than read as a working filter that quietly never fires.
 */
export async function resolveSlackFilterScope(token: string, filter: string | undefined): Promise<string | undefined> {
  if (filter === undefined) return filter;
  const raw = filter.trim();
  if (!raw) return filter;
  const m = raw.match(CHAT_FILTER_KEYWORD_RE);
  const cut = m ? m.index! : raw.length;
  const scope = raw.slice(0, cut).trim();
  const tail = raw.slice(cut);
  if (!scope || scope === '*' || SLACK_EVENT_SCOPES.has(scope.toLowerCase()) || SLACK_CHANNEL_ID_RE.test(scope)) return filter;
  if (!token) return filter; // no bot token configured — leave the name; save still succeeds, just won't match live traffic
  const found = await lookupChannelByName(token, scope);
  if ('error' in found) throw new Error(`slack filter: channel "${scope}": ${found.error}`);
  return found.channel + tail;
}

export interface Automation {
  id: string;
  agentId: string;
  name: string;
  type: 'cron' | 'once' | 'webhook' | 'composio' | 'slack' | 'discord' | 'telegram' | 'clickup';
  /** How the fired session runs (interactive TUI vs headless `claude -p`). */
  mode: ExecMode;
  /** Cron expression (cron type only). */
  schedule?: string;
  /** One-shot fire time in epoch ms (`once` type only); disabled after it fires. */
  runAt?: number;
  /** Member id the fired session should act as (`once` type) — carried so a deferred task runs as the
   *  same identity that scheduled it. */
  runAs?: string;
  /** Claude session id the fired run should `--resume` (`once` type) — carried so a self-scheduled
   *  follow-up wakes up with the scheduling session's full transcript instead of a fresh one. */
  resumeClaudeId?: string;
  /** Shared key for POST /hooks/<id> (webhook type only). */
  secret?: string;
  /** Match filter. composio: the trigger slug (e.g. SLACK_DIRECT_MESSAGE_RECEIVED). slack: an event
   *  type (`app_mention`/`message`) or a channel id to scope to, optionally followed by the same
   *  `when`/`unless` payload clauses webhook uses (`C0ABUSE1 when text ~ "abuse report"`) — see
   *  {@link Automations.fireSlack}. webhook: a comma-separated event list, `prefix.*` allowed, plus
   *  those clauses. '' / '*' = any event of that type. */
  filter?: string;
  /** Secret the SOURCE signs the request body with (webhook type). Set ⇒ an unsigned or badly signed
   *  delivery is refused, so the URL key stops being the only credential. See `webhook-ingress.ts`. */
  signingSecret?: string;
  /** Dot path to the conversation id in the webhook payload (`conversation.id`). Set ⇒ follow-up events
   *  on the same conversation continue the run already handling it instead of spawning a rival. */
  threadPath?: string;
  /** Task template for the spawned session. Webhook payloads are appended at fire time. */
  task: string;
  /** cron only: a shell probe run in the agent's folder before each occurrence spawns a session —
   *  exit 0 = work (run, with its stdout), 1 = nothing (skip), else = the probe broke (run anyway).
   *  Held to the agent's `shell.exec` policy. See `src/edge/precheck.ts`. */
  precheck?: string;
  /** Where each run's results post in Messages (a DM, a room, or a thread in one) — the run is told, a
   *  bare `message_send` lands there, and the `report` summary is posted for it if it says nothing. */
  postTo?: PostTo;
  /** The goal this automation's runs work for — every task a run files inherits it (§8d). Unset =
   *  operational work that serves no goal. */
  goalId?: string;
  enabled: boolean;
  createdBy?: string;
  createdAt: number;
  lastFiredAt?: number;
  lastSessionId?: string;
}

interface AutomationRow {
  id: string;
  agent_id: string;
  name: string;
  type: 'cron' | 'once' | 'webhook' | 'composio' | 'slack' | 'discord' | 'telegram' | 'clickup';
  mode: ExecMode | null;
  schedule: string | null;
  secret: string | null;
  filter: string | null;
  task: string;
  enabled: number;
  created_by: string | null;
  created_at: number;
  last_fired_at: number | null;
  last_session_id: string | null;
  run_at: number | null;
  run_as: string | null;
  resume_claude_id: string | null;
  signing_secret: string | null;
  thread_path: string | null;
  post_to: string | null;
  goal_id?: string | null;
  precheck?: string | null;
}

function toAutomation(r: AutomationRow): Automation {
  return {
    id: r.id,
    agentId: r.agent_id,
    name: r.name,
    type: r.type,
    mode: r.mode === 'headless' ? 'headless' : 'interactive',
    schedule: r.schedule ?? undefined,
    secret: r.secret ?? undefined,
    filter: r.filter ?? undefined,
    task: r.task,
    enabled: !!r.enabled,
    createdBy: r.created_by ?? undefined,
    createdAt: r.created_at,
    lastFiredAt: r.last_fired_at ?? undefined,
    lastSessionId: r.last_session_id ?? undefined,
    runAt: r.run_at ?? undefined,
    runAs: r.run_as ?? undefined,
    resumeClaudeId: r.resume_claude_id ?? undefined,
    signingSecret: r.signing_secret ?? undefined,
    threadPath: r.thread_path ?? undefined,
    postTo: parsePostTo(r.post_to),
    ...(r.goal_id ? { goalId: r.goal_id } : {}),
    ...(r.precheck ? { precheck: r.precheck } : {}),
  };
}

function parsePostTo(raw: string | null): PostTo | undefined {
  if (!raw) return undefined;
  try { const p = JSON.parse(raw) as PostTo; return p && (p.kind === 'dm' || p.kind === 'room') ? p : undefined; } catch { return undefined; }
}

export interface AddAutomationInput {
  agentId: string;
  name: string;
  type: 'cron' | 'webhook' | 'composio' | 'slack' | 'discord' | 'telegram' | 'clickup';
  mode?: ExecMode;
  schedule?: string;
  /** composio: trigger slug to match. slack: event type / channel id to match. webhook: comma-separated
   *  event list (`convo.created, convo.note.*`). ('' / omitted = any). */
  filter?: string;
  /** webhook: secret the source signs the body with ('' = URL key only). */
  signingSecret?: string;
  /** webhook: dot path to the conversation id in the payload ('' = no continuity). */
  threadPath?: string;
  /** Already checked by `DirectMessages.checkDest`. */
  postTo?: PostTo;
  /** The goal its runs work for (validated by the caller). */
  goalId?: string;
  /** cron only: the pre-check probe ('' / omitted = none). */
  precheck?: string;
  task: string;
  createdBy?: string;
  /** Member id the fired session should act as — so a cron/webhook/etc. spawn binds THAT member's
   *  connectors/Composio (e.g. their personal ClickUp) instead of the company-only fallback. */
  runAs?: string;
}

/** The command namespace a chat message may lead with before the agent name: `/agentric <agent> …`, or the
 *  older `/agent-os` / `/agentos`. Exported so the ClickUp ingress strips exactly the same forms. */
export const CHAT_NAMESPACE_RE = /^(\s*)\/(?:agentric|agent-?os)\s+\/?/i;
/** A message that OPENS with a `/word` command form. */
const UNKNOWN_SLASH_RE = /^\s*\/[A-Za-z0-9][\w-]*\b/;

/** "5m ago" / "3h ago" / "2d ago" — for the one-line task status a chat command replies with. */
function agoLabel(ts: number): string {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  if (s < 129600) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

export type FireResult =
  | { ok: true; sessionId: string; tmux: string }
  | { ok: false; reason: string };

/** A plain chat message that starts a NEW run in place of the conversation it would have continued —
 *  the `fresh` verdict of src/edge/chat-continuity.ts, or the human's own `new`. The socket spawns it
 *  (same agent, `preface` ahead of the prompt) and then calls {@link Automations.startedFresh}. */
export interface FreshStart {
  /** The run being replaced. */
  prev: string;
  agent: string;
  /** The message to start the new run with (the human's original one when this came from `new`). */
  text: string;
  preface: string;
  /** Set when the RULE chose fresh: what to say about the old conversation, and the `continue` offer. */
  back?: { title: string; quietMs: number; done: boolean };
}

const MAX_PAYLOAD_CHARS = 4000; // keep webhook payloads from flooding the task prompt

/** A concise, human session title from a chat message — the meaningful label for a Slack/Discord thread
 *  session (vs a generic "Chat → agent"). Strips a leading `/agent` prefix + mention tokens, collapses
 *  whitespace, and trims to ~60 chars. Falls back to "Chat → <agent>" when the message is empty. */
/**
 * The line that tells an agent its chat message came with files. Names each attachment by the path it
 * WILL have inside the agent's own folder (see `inboxFileName`) — the sockets download the bytes and
 * `stageInboundFiles` writes them there right after the spawn, so the agent can just Read the path.
 * An image is worth naming as such: without this the model has no reason to look at a file at all.
 */
/**
 * The thread a chat message landed in, rendered for the prompt.
 *
 * A mention delivers one line. When a human tags the bot on the fifth message of a thread they mean
 * "handle THIS conversation", and an agent given only the mention has three bad options: ask them to
 * paste it back, answer the wrong question, or invent a reason it cannot see the rest. So the ingress
 * fetches the thread and hands it over as plain context. Empty string when there is no thread, when the
 * mention IS the thread's first message, or when the platform refused (the ingress audits that).
 */
export function threadNote(history?: string, unreadable?: string): string {
  if (history) return `\nThe thread this arrived in, oldest first (the message above is the newest — you have already been given it):\n${history}\n`;
  // Say WHY it is missing rather than nothing. An agent that knows a thread exists but cannot read it
  // invents a reason and tells the human a wrong one; the real error is short, actionable and the thing
  // the operator has to fix, so hand it over verbatim.
  if (unreadable) return `\nThis message is part of a longer thread you could NOT be given — reading it failed with Slack error \`${unreadable}\`. Answer from what you have, and say plainly that you can only see the message that mentioned you${unreadable === 'missing_scope' ? ' because the Slack app is missing the history scope for this conversation (`groups:history` for a private channel, `mpim:history` for a group DM) — an admin adds it in Settings → Integrations and reinstalls' : ''}.\n`;
  return '';
}

export function attachmentNote(files?: { name: string }[]): string {
  if (!files?.length) return '';
  const lines = files.map((f) => `• .inbox/${inboxFileName(f.name)}`).join('\n');
  return `\nThe sender attached ${files.length} file(s), saved in your working folder — read them before answering:\n${lines}\n`;
}

/**
 * The first thing a human sees after triggering a run: which agent picked it up. Naming the agent is the
 * whole point — an anonymous "On it" leaves the sender unable to tell WHO answered, which matters most in
 * a channel where several agents are reachable and the auto-router, not the sender, chose one.
 * `bold`/`italic` differ per platform (Slack `*x*` vs Discord `**x**`), so the caller supplies the wrap.
 */
/**
 * A human's reply under something the agent POSTED with `slack_send`, as it is typed into that run.
 * The run has no `slack_reply` (it was not chat-triggered), so the text has to carry what the tool
 * binding normally would: who is speaking, that they are in Slack and cannot see this session, which
 * post they are answering (the `thread_ts` is the ts `slack_send` returned for it), and the one call
 * that reaches them. Single-line — it goes through tmux send-keys into a live TUI.
 */
export function slackBotThreadReply(actor: string, channel: string, threadTs: string, text: string): string {
  return `[Slack — ${actor || 'someone'} replied in the thread under the message you posted to ${channel} (thread_ts ${threadTs}). ` +
    `They are reading Slack and cannot see this session: answer them with slack_send({ channel: "${channel}", thread_ts: "${threadTs}", text: "…" }). ` +
    `Their reply is about THAT post, not necessarily what you are doing right now.] ${text}`;
}

export function chatAck(agents: string[], bold = '*'): string {
  const named = [...new Set(agents.filter(Boolean))];
  if (!named.length) return '🤖 On it — working on this now.';
  const list = named.map((a) => `${bold}${a}${bold}`).join(', ');
  return named.length === 1
    ? `🤖 ${list} is on it — working on this now.`
    : `🤖 ${list} are on it — working on this now.`;
}

export function chatTitle(text: string, agentId: string): string {
  const clean = (text || '').replace(/^\s*\/[A-Za-z0-9][\w-]*\s*/, '').replace(/<@[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  if (!clean) return `Chat → ${agentId}`;
  return clean.length > 60 ? `${clean.slice(0, 59).trimEnd()}…` : clean;
}

// Bounds for agent-scheduled one-shot tasks (`type: 'once'`). A scheduled run is a time-shift of work
// the agent is already authorized to do, so it needs no fresh approval — but it is bounded so an agent
// can't schedule into the far future or pile up unbounded pending runs.
export const SCHEDULE_MIN_MS = 60_000;            // ≥ 1 minute (the scheduler tick is minute-grained)
export const SCHEDULE_MAX_MS = 30 * 86_400_000;   // ≤ 30 days out
export const SCHEDULE_MAX_PENDING = 25;           // per agent: pending (enabled, unfired) one-shots

// A task that fails to complete N times stops being auto-dispatched and is parked `blocked` for a human,
// so a broken task can't spin the scheduler forever (the Tasks analog of the automation pile-up guard).
// 4 (was 3) leaves room for the resume ladder below: fresh → resume → resume → fresh-escape → park, so the
// LAST attempt before parking is a clean slate rather than a third reload of a wedged transcript.
export const TASK_MAX_ATTEMPTS = 4;

// How many times a re-dispatch will `--resume` a task's SAME transcript before starting fresh. After this
// many resumes that didn't close the task, dispatchTask spawns a clean session (new transcript) to escape a
// poisoned/looping context; a fresh start resets the count. See dispatchTask + resumableTaskTranscript.
export const MAX_TASK_RESUMES = 2;

// Goal auto-planner (Phase 2) bounds. A "stuck" active goal (no open work) is auto-planned by the
// strategist — but only after it's sat idle past the grace window (so a just-created goal you're still
// editing isn't grabbed), no more than a few per tick, and not again within the cooldown.
const GOAL_AUTOPLAN_GRACE_MS = Number(process.env.AOS_GOAL_AUTOPLAN_GRACE_MS) || 5 * 60_000; // 5 min
/** How often the metric review runs. A fortnightly metric cannot change verdict between ticks. */
const GOAL_REVIEW_INTERVAL_MS = 60 * 60_000;
const GOAL_REPLAN_COOLDOWN_MS = Number(process.env.AOS_GOAL_REPLAN_COOLDOWN_MS) || 6 * 3_600_000; // 6 h
const GOAL_AUTOPLAN_MAX_PER_TICK = Number(process.env.AOS_GOAL_AUTOPLAN_MAX_PER_TICK) || 2;

/**
 * The prompt a dispatched session runs: the task, plus the tools to close its own loop. Mirrors how the
 * KB gardener writes back what it learned — the run is self-closing, so no human has to reconcile status.
 *
 * When `goalMode` is set (a headless task WITH single-line acceptance `criteria`, on a `claude` that
 * supports `/goal`), the prompt opens with `/goal <criteria>` as line 1 — an independent evaluator then
 * drives the session across turns until the criteria hold (autonomous convergence; spiked viable, see
 * goals-plan.md §C). `task_update(done)` stays the OS system-of-record, folded into the same turn so the
 * goal clearing and the task closing are atomic; the existing attempt-ceiling/guard net covers a miss.
 *
 * The `claude` CLI hard-rejects a `/goal` condition over `GOAL_MAX_CHARS` (it errors and the run never
 * starts). Critically, the CLI counts EVERYTHING after `/goal ` as the condition — the criteria AND the
 * base prompt we append below (not just the first line; see code.claude.com/docs/en/goal). So the guard
 * measures the WHOLE emitted payload, not `criteria` alone: a criteria that fits on its own still blows
 * the limit once the boilerplate is appended (the "got 4463" the criteria-only check missed). When the
 * full payload won't fit, we fall back to plain mode with the acceptance condition embedded in the body —
 * the run still knows what "done" means, it just isn't evaluator-driven.
 */
/** One earlier session that already worked this task — the slice of `TaskRun` the prompt needs. */
export type PriorRun = { agent: string; outcome?: string; summary?: string };

/** How many earlier attempts we name individually before collapsing the rest to a count. Keeps a
 *  much-retried task's prompt from turning into a wall of history. */
const PRIOR_RUNS_SHOWN = 3;

/**
 * The "you are not the first" preamble for a re-dispatched task.
 *
 * A task is the unit of work and a session is one ATTEMPT at it, so a re-dispatch used to hand the next
 * agent a prompt identical to the first one's — no signal that anyone had been here, which invites
 * redoing work that already landed (or re-hitting a wall a predecessor already documented). Each prior
 * run is one line: who ran it, what it reported, and the one-liner it left behind. The pointer to
 * `task_get` matters as much as the lines — the notes and discussion hold the detail this can't.
 */
function priorRunsBlock(taskId: string, runs?: PriorRun[]): string {
  if (!runs?.length) return '';
  const shown = runs.slice(-PRIOR_RUNS_SHOWN);
  const earlier = runs.length - shown.length;
  const line = (r: PriorRun, i: number) =>
    `  ${earlier + i + 1}. ${r.agent} — ${r.outcome || 'no report'}${r.summary ? `: ${r.summary}` : ''}`;
  return (
    `This is attempt ${runs.length + 1} — ${runs.length} earlier session${runs.length === 1 ? '' : 's'} already worked this task` +
    `${earlier > 0 ? ` (${earlier} older one${earlier === 1 ? '' : 's'} not listed)` : ''}:\n` +
    shown.map(line).join('\n') + '\n' +
    `Pick up where they left off rather than starting over — call task_get({ id: "${taskId}" }) for the full notes and discussion first.\n\n`
  );
}

/** The prefix every message delivered from a task room carries INTO a run. It is the only marker the
 *  agent gets that a line of input came from a human watching the room rather than from its own
 *  orchestration, so it names the channel, the task, and the way back. Kept to ONE line: delivery types
 *  it into a live TUI, where a newline would submit early. */
export const DISCUSSION_PREFIX = '[task discussion]';

/**
 * What every task-working agent must know about the room its work is watched from — appended to the
 * dispatch prompt (fresh AND resuming), because the channel is useless if only one side knows it exists.
 *
 * A human sitting in the task room sees the Discussion, NOT the agent's terminal narration: everything
 * the agent "says" while working is invisible there. And a message they type in the room is now typed
 * straight into this run mid-turn, arriving prefixed with {@link DISCUSSION_PREFIX}. Both halves have to
 * be stated or the loop is one-way in practice — the agent goes quiet in the only place anyone is
 * looking, and reads a live human interrupt as stray input.
 */
function roomBlock(taskId: string): string {
  return (
    `This task has a DISCUSSION — the room where its humans watch this work. They do NOT see your terminal ` +
    `output; the discussion is the only thing they read, and the only place they can answer you.\n` +
    `- Say anything you want a human to see with task_say({ id: "${taskId}", message: "…" }) — a heads-up ` +
    `when you start, when you change approach, when something looks wrong, and a short summary at the end.\n` +
    `- A message they type in the room is delivered straight into this session, prefixed ` +
    `"${DISCUSSION_PREFIX} <name>: …". Treat it as a live instruction from that person, acknowledge it in the ` +
    `room with task_say, and act on it — including "stop" or "wait", which override what you were doing.\n` +
    `- Read the conversation so far any time with task_get({ id: "${taskId}" }) (its \`discussion\`).`
  );
}

export function buildTaskPrompt(
  t: { id: string; title: string; body: string; criteria?: string },
  opts: { goalMode?: boolean; priorRuns?: PriorRun[]; resuming?: boolean } = {},
): string {
  const history = priorRunsBlock(t.id, opts.priorRuns);
  const buildBase = (converging: boolean) => {
    // Under `/goal` the evaluator re-prompts at every stop until the condition holds — and this whole base
    // is part of the condition. Without the stand-down clause a task parked on HOLD (by a manager, or by
    // the agent itself) could never satisfy it, so the evaluator kept re-prompting a dozen-plus times until
    // a human cleared the goal by hand (globex, tsk_71b703ea, 2026-12-01). `maybeHoldDelegate` also sends
    // `/goal clear`; this clause is what makes the evaluator agree even before that keystroke lands.
    const close = converging
      ? `When you have satisfied the goal above, call task_update({ id: "${t.id}", status: "done", note: "<what you did>" }) in that same turn.\n` +
        `The goal is ALSO finished — stop working and end your turn — once this task is blocked, put on HOLD or cancelled, whether you set that with task_update or a teammate's hold/cancel message tells you so.\n`
      : `When finished, call task_update({ id: "${t.id}", status: "done", note: "<what you did>" }).\n`;
    // Resuming your OWN transcript: the full task context and everything you already did is above in this
    // same conversation, so re-stating the body would just be noise — orient to "continue and finish".
    if (opts.resuming) {
      return (
        `You are RESUMING your own earlier session on task ${t.id}: ${t.title}.\n` +
        `Your previous turn ended without closing it (it crashed, ran out, or stopped mid-way). Everything ` +
        `you already did is above in this same conversation — review where you left off, continue from there ` +
        `rather than redoing it, and finish the task.\n\n` +
        close +
        `If you cannot proceed, call task_update({ id: "${t.id}", status: "blocked", note: "<why>" }).\n\n` +
        roomBlock(t.id)
      );
    }
    // Criteria we want to honour but can't route through `/goal` still belongs in the prompt.
    const embedCriteria = !!t.criteria && !converging;
    return (
      `You are working task ${t.id}: ${t.title}\n\n` +
      `${t.body || '(no description provided)'}\n\n` +
      (embedCriteria ? `Acceptance criteria (the definition of done): ${t.criteria}\n\n` : '') +
      history +
      close +
      `If you cannot proceed, call task_update({ id: "${t.id}", status: "blocked", note: "<why>" }).\n` +
      `Break large work into sub-tasks with task_create({ parentId: "${t.id}", ... }).\n` +
      `While you work, call update({ message: "<one line>" }) at each real milestone — whoever handed you this sees it live.\n\n` +
      roomBlock(t.id)
    );
  };
  // The `/goal` condition is the criteria PLUS the appended base — gate on the full payload's length.
  const converging = !!(opts.goalMode && t.criteria) && `${t.criteria}\n\n${buildBase(true)}`.length <= GOAL_MAX_CHARS;
  const base = buildBase(converging);
  return converging ? `/goal ${t.criteria}\n\n${base}` : base;
}

// `/goal` CLI support (v2.1.139+) is probed + cached in the shared claude-cli module; imported for use
// here and re-exported so existing importers (tests) keep their import path. See goals-plan.md §C.
import { claudeSupportsGoal, GOAL_MAX_CHARS } from './claude-cli';
export { claudeSupportsGoal };

/** RAM-derived default concurrency cap: ~1 session per 1.5 GB of host memory, floored at 3. Adapts to the
 *  box (2 GB droplet → 3; 32 GB Mac Mini → ~21) so the cap protects small boxes without throttling big ones.
 *  Parameterized for testing. See docs/concurrency-cap-plan.md Phase 1. */
export function derivedConcurrencyCap(totalBytes = os.totalmem()): number {
  const gb = totalBytes / (1024 ** 3);
  return Math.max(3, Math.floor(gb / 1.5));
}

export class Automations {
  private readonly db: Db;
  private timer?: NodeJS.Timeout;
  /** automation id → the cron occurrence (ms) whose pile-up skip was already audited — one event per occurrence, not per tick. */
  private readonly skipNoted = new Map<string, number>();

  constructor(
    private readonly os: AgentOS,
    private readonly tm: TerminalManager,
  ) {
    this.db = os.db;
    this.wakeups = new WakeupQueue(os, tm, os.db);
    this.waits = new AgentWaits(os, tm, this.wakeups);
  }

  /** The durable agent wake queue behind {@link pokeCaller} — enqueue + one deliverer, retried on tick. */
  readonly wakeups: WakeupQueue;
  /** Event-driven waits (`wait_for`): conditions re-read on tick, resolved into a pinned wake-up. */
  readonly waits: AgentWaits;

  /** Best-effort sink DMed once when a task passes its due date (wired in the tenant registry). */
  private overdueNotifier?: (task: Task) => void;
  setOverdueNotifier(fn: (task: Task) => void): void { this.overdueNotifier = fn; }

  /** Best-effort sweep run each tick that re-nudges stale pending approvals/questions (wired in the
   *  tenant registry to `TerminalManager.escalateStalePrompts`). Given the tick's `now` in epoch ms. */
  private stalePromptSweeper?: (now: number) => void;
  setStalePromptSweeper(fn: (now: number) => void): void { this.stalePromptSweeper = fn; }

  // ── CRUD ───────────────────────────────────────────────────────────────────────
  list(): Automation[] {
    return this.db.prepare('SELECT * FROM automations ORDER BY created_at').all<AutomationRow>().map(toAutomation);
  }
  get(id: string): Automation | undefined {
    const r = this.db.prepare('SELECT * FROM automations WHERE id = ?').get<AutomationRow>(id);
    return r ? toAutomation(r) : undefined;
  }

  add(input: AddAutomationInput): Automation {
    if (!this.os.agents.has(input.agentId)) throw new Error(`unknown agent: ${input.agentId}`);
    if (!input.name.trim()) throw new Error('a name is required');
    if (!input.task.trim()) throw new Error('a task is required');
    let schedule: string | undefined;
    let secret: string | undefined;
    let filter: string | undefined;
    let mode: ExecMode = input.mode === 'headless' ? 'headless' : 'interactive';
    const precheck = (input.precheck || '').trim() || undefined;
    if (precheck && input.type !== 'cron') throw new Error('a pre-check is only for scheduled (cron) automations');
    if (input.type === 'cron') {
      schedule = (input.schedule || '').trim();
      parseCron(schedule); // throws with a useful message on a bad expression
    } else if (input.type === 'webhook') {
      secret = randomBytes(24).toString('hex');
      filter = (input.filter || '').trim(); // event list [+ `when` payload clause]; '' = any event (historical)
      const bad = validateFilter(filter); // runtime fails open, so a typo is only ever caught here
      if (bad) throw new Error(bad);
      // Event-driven runs are unattended by default. Webhook was the one trigger type that missed this,
      // so every hook-created automation quietly defaulted to an interactive TUI nothing would ever attach
      // to — and then blocked the next delivery, because an interactive pane never exits.
      if (input.mode === undefined) mode = 'headless';
    } else if (input.type === 'composio') {
      filter = (input.filter || '').trim().toUpperCase(); // '' = any Composio trigger
      if (input.mode === undefined) mode = 'headless'; // event-driven runs are unattended by default
    } else if (input.type === 'slack') {
      // `<scope> [when …] [unless …]` — scope is an event type (app_mention/message) or a channel id,
      // '' = any. The predicate half fails OPEN at runtime, so save time is the only place a typo is
      // ever caught; without this a mistyped clause reads as a working filter and fires on everything.
      filter = (input.filter || '').trim();
      const badSlack = validateFilter(filter);
      if (badSlack) throw new Error(badSlack);
      if (input.mode === undefined) mode = 'headless'; // event-driven runs are unattended by default
    } else if (input.type === 'discord') {
      filter = (input.filter || '').trim(); // event type (mention/direct_message) or channel id; '' = any
      if (input.mode === undefined) mode = 'headless'; // event-driven runs are unattended by default
    } else if (input.type === 'telegram') {
      // `<scope> [when …] [unless …]`, the Slack grammar: scope is an event type (mention/direct_message)
      // or a chat id ('' = any). A chat-id scope is ALSO a standing watch on that chat (fireTelegram).
      filter = (input.filter || '').trim();
      const badTelegram = validateFilter(filter);
      if (badTelegram) throw new Error(badTelegram);
      if (input.mode === undefined) mode = 'headless'; // event-driven runs are unattended by default
    } else if (input.type === 'clickup') {
      filter = (input.filter || '').trim(); // task id to scope to; '' = any task
      if (input.mode === undefined) mode = 'headless'; // event-driven runs are unattended by default
    } else {
      throw new Error('type must be cron, webhook, composio, slack, discord, telegram, or clickup');
    }
    const id = newId('automation');
    if (precheck) this.assertPrecheck(input.agentId, id, precheck);
    const a: Automation = {
      id,
      agentId: input.agentId,
      name: input.name.trim(),
      type: input.type,
      mode,
      schedule,
      secret,
      filter,
      task: input.task,
      enabled: true,
      createdBy: input.createdBy,
      createdAt: Date.now(),
      runAs: input.runAs?.trim() || undefined,
      signingSecret: input.type === 'webhook' ? (input.signingSecret?.trim() || undefined) : undefined,
      threadPath: input.type === 'webhook' ? (input.threadPath?.trim() || undefined) : undefined,
      postTo: input.postTo,
      ...(input.goalId ? { goalId: input.goalId } : {}),
      ...(precheck ? { precheck } : {}),
    };
    this.db
      .prepare('INSERT INTO automations (id, agent_id, name, type, mode, schedule, secret, filter, task, enabled, created_by, created_at, run_as, signing_secret, thread_path, post_to, goal_id, precheck) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(a.id, a.agentId, a.name, a.type, a.mode, a.schedule ?? null, a.secret ?? null, a.filter ?? null, a.task, 1, a.createdBy ?? null, a.createdAt, a.runAs ?? null, a.signingSecret ?? null, a.threadPath ?? null, a.postTo ? JSON.stringify(a.postTo) : null, a.goalId ?? null, a.precheck ?? null);
    return a;
  }

  /** Save-time gate for a pre-check: shape, then the agent's own `shell.exec` policy, which must ALLOW it
   *  outright — a probe runs on a schedule with nobody to approve it. Returns the error for the editor (or
   *  an agent's proposal), else undefined. */
  checkPrecheck(agentId: string, automationId: string, cmd: string): string | undefined {
    const bad = validatePrecheck(cmd);
    if (bad) return bad;
    const d = this.tm.precheckDecision(agentId, automationId, cmd);
    if (d.effect !== 'allow') {
      return `pre-check refused: the policy says "${d.effect === 'approve' ? 'ask' : d.effect}" for this command as ${agentId} (${d.reason}). A pre-check runs with nobody to approve it, so it must be allowed outright — keep it read-only.`;
    }
    return undefined;
  }
  private assertPrecheck(agentId: string, automationId: string, cmd: string): void {
    const err = this.checkPrecheck(agentId, automationId, cmd);
    if (err) throw new Error(err);
  }

  /** How many pending (enabled, not-yet-fired) one-shot tasks an agent has — the runaway cap. */
  pendingScheduled(agentId: string): number {
    return this.db
      .prepare("SELECT COUNT(*) AS n FROM automations WHERE agent_id = ? AND type = 'once' AND enabled = 1 AND last_fired_at IS NULL")
      .get<{ n: number }>(agentId)!.n;
  }

  /**
   * Schedule a one-shot deferred task: a single future run of `agentId`, at `runAt` (epoch ms), acting
   * as `runAs` (the identity that scheduled it). Stored as a `once` automation so it shows up in the
   * console, is auditable, and a human can cancel it. Bounded by SCHEDULE_* and the per-agent cap.
   * When `resumeClaudeId` is given, the fired run `--resume`s that claude transcript instead of starting
   * fresh — so an agent deferring its own follow-up wakes back up with its full prior context.
   */
  schedule(input: { agentId: string; name: string; task: string; runAt: number; runAs?: string; resumeClaudeId?: string; createdBy?: string }): Automation {
    if (!this.os.agents.has(input.agentId)) throw new Error(`unknown agent: ${input.agentId}`);
    if (!input.task.trim()) throw new Error('a task is required');
    const now = Date.now();
    if (!Number.isFinite(input.runAt)) throw new Error('a valid fire time is required');
    if (input.runAt < now + SCHEDULE_MIN_MS) throw new Error('schedule must be at least 1 minute from now');
    if (input.runAt > now + SCHEDULE_MAX_MS) throw new Error('schedule must be within 30 days');
    if (this.pendingScheduled(input.agentId) >= SCHEDULE_MAX_PENDING) {
      throw new Error(`too many pending scheduled tasks (max ${SCHEDULE_MAX_PENDING}) — cancel one first`);
    }
    const a: Automation = {
      id: newId('automation'),
      agentId: input.agentId,
      name: input.name.trim() || 'Scheduled task',
      type: 'once',
      mode: 'headless', // deferred runs are unattended
      task: input.task,
      runAt: input.runAt,
      runAs: input.runAs,
      resumeClaudeId: input.resumeClaudeId,
      enabled: true,
      createdBy: input.createdBy,
      createdAt: now,
    };
    this.db
      .prepare('INSERT INTO automations (id, agent_id, name, type, mode, schedule, secret, filter, task, enabled, created_by, created_at, run_at, run_as, resume_claude_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(a.id, a.agentId, a.name, a.type, a.mode, null, null, null, a.task, 1, a.createdBy ?? null, a.createdAt, a.runAt!, a.runAs ?? null, a.resumeClaudeId ?? null);
    return a;
  }

  /** Cancel a pending one-shot, scoped to its agent (an agent may only cancel its own schedules). Returns
   *  false if it doesn't exist, isn't a one-shot for that agent, or has already fired. */
  cancelScheduled(id: string, agentId: string): boolean {
    const a = this.get(id);
    if (!a || a.type !== 'once' || a.agentId !== agentId || a.lastFiredAt) return false;
    return this.remove(id);
  }

  /**
   * Wake a CALLER agent with a completion poke — the "really done" signal a delegate sends back when it
   * finishes a `poke_on_done` hand-off.
   *
   * This is now a thin front door onto the {@link WakeupQueue}: the poke is RECORDED first, then delivered
   * (synchronously, so it still lands in the same second it fires) down one priority order that lives in
   * exactly one function — the caller's own live pane, else any live pane of that agent, else `--resume`
   * the transcript in a fresh `poke:` run. Anything undeliverable stays queued for the scheduler to retry
   * rather than being decided-and-forgotten here; see the module header of `edge/wakeups.ts` for the four
   * bugs that inline decision produced.
   *
   * The delegate (task assignee) is always the actor, never the caller, so this can't self-wake. Audited
   * `agent.poked`.
   */
  pokeCaller(input: { callerAgent: string; callerClaudeId: string; runAs?: string; message: string; source: string; title?: string; kind?: string }): FireResult {
    const cap = this.concurrencyCap();
    const budget = cap > 0 ? Math.max(0, cap - this.tm.admissionSessionCount()) : Infinity;
    const r = this.wakeups.enqueue(
      { agent: input.callerAgent, transcript: input.callerClaudeId, runAs: input.runAs, message: input.message, source: input.source, title: input.title, kind: input.kind },
      { budget },
    );
    if (r.ok) return { ok: true, sessionId: r.sessionId, tmux: r.tmux };
    // A queued wake-up is not a failure — it is the durable half of the contract, and the tick will
    // deliver it. Report it as such so a caller (or a test) can tell "held" from "rejected".
    return { ok: false, reason: r.queued ? `queued: ${r.reason}` : r.reason };
  }

  update(id: string, patch: { name?: string; mode?: ExecMode; schedule?: string; filter?: string; task?: string; enabled?: boolean; runAs?: string | null; signingSecret?: string | null; threadPath?: string | null; postTo?: PostTo | null; goalId?: string | null; precheck?: string | null }): Automation | undefined {
    const a = this.get(id);
    if (!a) return undefined;
    // `precheck`: undefined = leave, null/'' = remove. cron only; re-checked against policy on every change.
    const nextPrecheck = patch.precheck === undefined ? (a.precheck ?? null) : (patch.precheck || '').trim() || null;
    if (nextPrecheck && a.type !== 'cron') throw new Error('a pre-check is only for scheduled (cron) automations');
    if (nextPrecheck && nextPrecheck !== a.precheck) this.assertPrecheck(a.agentId, a.id, nextPrecheck);
    if (patch.schedule !== undefined && a.type === 'cron') parseCron(patch.schedule);
    // `filter` is only meaningful for the event-driven triggers; ignore it on cron/once so an edit can't
    // stamp a stray filter onto a type that never reads one. composio uppercases its slug. `webhook`
    // joined this list when it gained an event filter — without it, the one trigger type that most needs
    // scoping would be the only one you couldn't scope after creating it.
    const filterTypes =
      a.type === 'composio' || a.type === 'slack' || a.type === 'discord' || a.type === 'telegram' ||
      a.type === 'clickup' || a.type === 'webhook';
    const nextFilter = !filterTypes
      ? a.filter ?? null
      : patch.filter === undefined
        ? a.filter ?? null
        : a.type === 'composio'
          ? patch.filter.trim().toUpperCase()
          : patch.filter.trim();
    if (a.type === 'webhook' || a.type === 'slack' || a.type === 'telegram') {
      const bad = validateFilter(nextFilter ?? undefined); // same save-time gate as add()
      if (bad) throw new Error(bad);
    }
    // `runAs`: undefined = leave as-is; a member id sets it; null/'' clears it (back to company identity).
    const nextRunAs = patch.runAs === undefined ? a.runAs ?? null : (patch.runAs || '').trim() || null;
    // Webhook-only, same undefined/null convention. Clearing `signingSecret` drops back to URL-key auth,
    // so it's an explicit null rather than something an unrelated edit can wipe by omission.
    // NB: trim AFTER the undefined check — `patch.x?.trim()` turns an explicit null into undefined, which
    // would silently read a deliberate "clear this" as "leave it alone".
    const webhookOnly = (next: string | null | undefined, cur: string | undefined): string | null =>
      a.type !== 'webhook' || next === undefined ? (cur ?? null) : (next || '').trim() || null;
    const nextSigning = webhookOnly(patch.signingSecret, a.signingSecret);
    const nextThreadPath = webhookOnly(patch.threadPath, a.threadPath);
    // `postTo`: undefined = leave, null = stop posting. Re-saving the SAME destination keeps the standing
    // thread it already opened, so an unrelated edit doesn't start a second one.
    let nextPostTo = patch.postTo === undefined ? a.postTo : patch.postTo ?? undefined;
    if (nextPostTo && a.postTo && patch.postTo && nextPostTo.thread === 'own' && a.postTo.thread === 'own' && nextPostTo.kind === a.postTo.kind && nextPostTo.member === a.postTo.member && nextPostTo.room === a.postTo.room) {
      nextPostTo = { ...nextPostTo, threadSeq: a.postTo.threadSeq };
    }
    this.db
      .prepare('UPDATE automations SET name = ?, mode = ?, schedule = ?, filter = ?, task = ?, enabled = ?, run_as = ?, signing_secret = ?, thread_path = ?, post_to = ?, goal_id = ?, precheck = ? WHERE id = ?')
      .run(
        patch.name?.trim() || a.name,
        patch.mode ?? a.mode,
        a.type === 'cron' ? (patch.schedule?.trim() ?? a.schedule ?? null) : null,
        nextFilter,
        patch.task ?? a.task,
        (patch.enabled ?? a.enabled) ? 1 : 0,
        nextRunAs,
        nextSigning,
        nextThreadPath,
        nextPostTo ? JSON.stringify(nextPostTo) : null,
        patch.goalId === undefined ? (a.goalId ?? null) : (patch.goalId || null),
        nextPrecheck,
        id,
      );
    return this.get(id);
  }

  remove(id: string): boolean {
    return this.db.prepare('DELETE FROM automations WHERE id = ?').run(id).changes > 0;
  }

  // ── firing ─────────────────────────────────────────────────────────────────────
  /** Is the account pool for this agent's runtime fully exhausted right now? Returns the runtime + earliest
   *  reset when yes, else null. An EMPTY pool is never exhausted (rotation inert → scheduled work runs exactly
   *  as today), so this only ever fires on a box that has opted into rotation and burned through every account.
   *  The scheduler uses it to DEFER rather than spawn a doomed, zombie-prone run. */
  private runtimePoolExhausted(agentId: string): { runtime: CodingRuntimeId; until: number | null } | null {
    const manifest = this.os.agents.get(agentId);
    const runtime: CodingRuntimeId = isCodingRuntime(manifest?.runtime) ? manifest!.runtime : 'claude-code';
    const state = poolExhausted(this.os.runtimeAccounts, runtime);
    return state.limited ? { runtime, until: state.until } : null;
  }

  /**
   * Spawn the automation's session. `guard: true` skips when the previous spawn is still alive —
   * the no-pile-ups rule for cron/webhook; "Run now" from the console passes guard: false.
   */
  fire(a: Automation, opts: { guard: boolean; extra?: string; runAs?: string; mode?: ExecMode; slack?: { channel: string; threadTs: string }; discord?: { channel: string; messageId: string }; telegram?: { chat: string; messageThreadId?: string; messageId: string; bot?: string }; clickup?: { taskId: string; commentId: string }; resumeClaudeId?: string } = { guard: true }): FireResult {
    if (opts.guard && a.lastSessionId && this.tm.reachable(a.lastSessionId)) {
      // An INTERACTIVE run keeps its pane after it finishes, so "pane alive" alone used to skip every
      // later occurrence until someone closed the tab. Close the previous run when nobody is using it;
      // skip only when it is genuinely in use (attached, claimed, mid-turn, or waiting on a person).
      const prev = this.tm.supersedeIdleRun(a.lastSessionId);
      if (prev !== 'superseded' && prev !== 'gone') return { ok: false, reason: `previous session still running (${prev})` };
      this.os.audit.append({
        ts: Date.now(), runId: a.lastSessionId, tenant: this.os.tenant, principal: `automation:${a.id}`,
        type: 'automation.superseded', data: { automation: a.id, name: a.name, agent: a.agentId, previous: a.lastSessionId },
      });
    }
    // Don't spawn a scheduled/triggered run into an exhausted quota — it would just hit the usage limit and
    // zombie. Defer (retry a later tick, firing once an account's limit resets). A human "Run now"
    // (guard:false) is never deferred. Inert when no pool is configured (allLimited → false).
    if (opts.guard) {
      const dry = this.runtimePoolExhausted(a.agentId);
      if (dry) return { ok: false, reason: `all ${dry.runtime} accounts limited${dry.until ? ` until ${new Date(dry.until).toISOString()}` : ''}` };
    }
    let task = opts.extra ? `${a.task}\n\n${opts.extra}` : a.task;
    // "Post results to": resolve the conversation now (opening the automation's standing thread on its
    // first run) and TELL the run, so the prompt doesn't have to carry a destination by hand.
    let dest: ReturnType<DirectMessages['openDest']> = null;
    if (a.postTo) {
      try { dest = new DirectMessages(this.os, this.tm).openDest(a.agentId, a.postTo, a.name); } catch { dest = null; }
      if (!dest) this.os.audit.append({ ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: `automation:${a.id}`, type: 'automation.post.unresolved', data: { automation: a.id, name: a.name, postTo: a.postTo } });
      else {
        if (dest.threadSeq !== a.postTo.threadSeq) this.db.prepare('UPDATE automations SET post_to = ? WHERE id = ?').run(JSON.stringify({ ...a.postTo, threadSeq: dest.threadSeq }), a.id);
        task += `\n\n[Where the results go] This run reports to ${dest.where} in Chat. Call \`message_send\` with only \`text\` to post there yourself — do that for the full write-up, once, when you have it. If you post nothing, the summary you give \`report\` is posted there for you. To show an image, video or file with it, \`publish\` the file and put \`[[show: art_…]]\` (the id \`publish\` returned) on its own line of the message. If someone replies there, their reply comes back to you in this session.`;
      }
    }
    // Provenance is ALWAYS the automation (`spawned_by`); the run-as member (when a trigger resolved
    // one, e.g. the Slack user who @-mentioned the bot) is passed separately so the session binds their
    // connectors/Composio + lands in their inbox, while the audit/label still show what fired it.
    const spawnedBy = `automation:${a.id}`;
    // A one-off "Run now" from the console may override the automation's saved mode — run it headless
    // (fire-and-forget) or interactive (watch/steer it live). Scheduled/trigger firings pass no mode
    // and keep the automation's own `a.mode`.
    const mode: ExecMode = opts.mode ?? a.mode;
    // `resumeClaudeId` (a self-scheduled follow-up) makes the run `--resume` the scheduling session's
    // transcript — the launcher's UNATTENDED lane restores it and injects `task` as the next turn.
    const s = this.tm.createSession(a.agentId, a.name, task, spawnedBy, mode === 'headless', opts.slack, opts.discord, opts.runAs, opts.resumeClaudeId, false, undefined, opts.clickup, opts.telegram);
    this.db.prepare('UPDATE automations SET last_fired_at = ?, last_session_id = ? WHERE id = ?').run(Date.now(), s.id, a.id);
    if (dest) this.tm.setChatDest(s.id, { room: dest.room, thread: dest.thread });
    this.os.audit.append({
      ts: Date.now(),
      runId: s.id,
      tenant: this.os.tenant,
      principal: opts.runAs ? `member:${opts.runAs}` : `automation:${a.id}`,
      type: 'automation.fired',
      data: { automation: a.id, name: a.name, agent: a.agentId, trigger: a.type, mode, runAs: opts.runAs ?? null },
    });
    return { ok: true, sessionId: s.id, tmux: s.tmux };
  }

  // ── tasks ────────────────────────────────────────────────────────────────────────
  /**
   * Can this task be dispatched right now, and if not, why — the pre-flight {@link dispatchTask} runs
   * before it spawns anything, exposed so a SURFACE can answer the same question without firing.
   *
   * The console needs the reason, not just a boolean: "assign an agent first", "waiting on 2 blockers" and
   * "a session is already working this task" are three different next actions for the person looking at
   * the row. Re-deriving those rules in the UI would guarantee they drift from the ones the server
   * enforces, so there is exactly one cascade and both callers read it.
   *
   * Pure — no writes, safe to call per row on every render. `guard` mirrors dispatchTask: `true` is the
   * scheduler's cautious mode (respects a deliberate `blocked` park and a dry runtime pool), `false` is a
   * human forcing it from the console. The one-live-run-per-task rule holds in BOTH modes.
   */
  canDispatch(id: string, opts: { guard?: boolean } = {}): { ok: boolean; reason?: string; code?: TaskDispatchBlock } {
    const guard = opts.guard ?? true;
    const no = (code: TaskDispatchBlock, reason: string) => ({ ok: false as const, code, reason });
    const t = this.os.tasks.get(id);
    if (!t) return no('missing', 'task not found');
    if (t.status === 'done' || t.status === 'cancelled') return no('closed', `task is ${t.status}`);
    // Refused on EVERY path, a human's console dispatch included: accepting the proposal is the human act,
    // and a run button that silently skipped it would leave the card open over work already under way.
    if (t.status === 'proposed') return no('proposed', 'task is an agent proposal — accept it onto the board first');
    // `blocked` means someone parked this deliberately. The tick never selects it (dispatchable() is
    // todo-only), but every DIRECT path — task_dispatch, task_wait's polling kick, an app dispatch —
    // used to sail past, re-spawning work a human or a caller had just stopped. A human forcing it from
    // the console (guard:false) is still allowed: that IS the un-park.
    if (guard && t.status === 'blocked') return no('blocked', 'task is blocked — unblock it before dispatching');
    const agentId = (t.assignee || '').startsWith('agent:') ? t.assignee!.slice('agent:'.length) : '';
    if (!agentId) return no('unassigned', 'task has no agent assignee');
    if (!this.os.agents.has(agentId)) return no('unknown-agent', `unknown agent: ${agentId}`);
    // One live run per task, on EVERY path — a human's console dispatch included. `guard:false` used to
    // skip this ("a human forcing it"), which made the Inbox's "Unblock & run" a double-spawn: a second
    // click two seconds after the first (live: tsk_ad11e51…, two sessions on one task), or a click while
    // the run that raised the block was still up, each launched a parallel session on the same work. What
    // a human forces past is the PARK (`blocked`) and the scheduler's caution (pool, per-agent busy) —
    // never "two agents editing the same branch". The dispatch route answers this with the live session
    // id so the console can offer it instead.
    if (t.lastSessionId && this.tm.reachable(t.lastSessionId)) {
      return no('live', 'a session is already working this task');
    }
    // Defer a guarded (scheduler-driven) dispatch when the agent's runtime pool is exhausted — retried next
    // tick, fires once an account resets. Attempts are NOT incremented, so deferral costs no retry budget.
    // A direct console/task_dispatch (guard:false) is never deferred.
    // Not before its start date. A human pressing Run now (guard:false) is starting it early on purpose.
    if (guard && t.startAt && t.startAt > Date.now()) return no('scheduled', `task is scheduled to start ${new Date(t.startAt).toISOString()}`);
    if (guard) {
      const dry = this.runtimePoolExhausted(agentId);
      if (dry) return no('pool', `all ${dry.runtime} accounts limited${dry.until ? ` until ${new Date(dry.until).toISOString()}` : ''}`);
    }
    if (t.attempts >= TASK_MAX_ATTEMPTS) return no('attempts', `attempt ceiling reached (${TASK_MAX_ATTEMPTS})`);
    // Pipeline gate: never spawn a task whose dependencies aren't finished. dispatchable() already
    // excludes these from the tick; this guards the direct paths (console dispatch / task_dispatch /
    // task_wait). The task stays todo and becomes dispatchable once its blockers reach done/cancelled.
    const unmet = this.os.tasks.unmetDeps(id);
    if (unmet.length) return no('deps', `waiting on ${unmet.length} unfinished ${unmet.length === 1 ? 'dependency' : 'dependencies'} (${unmet.join(', ')})`);
    return { ok: true };
  }

  /**
   * Dispatch a task: spawn a governed headless session that works it to completion. Provenance is
   * `task:<id>` (visible to the task owner + owner/admin); the session runs AS the task `owner` (run_as —
   * human passthrough, so budget/approvals ladder to the accountable person), or the company identity when
   * ownerless. The dispatched agent closes its own loop via `task_update` (see buildTaskPrompt). Guarded
   * against pile-ups (never two live sessions for one task) and an attempts ceiling (park `blocked` after
   * TASK_MAX_ATTEMPTS so a failing task can't spin). Every effect the session has still passes the gateway,
   * so "start work" adds no new trust surface. Audited `task.dispatched`.
   */
  dispatchTask(id: string, opts: { guard?: boolean; by?: string; clickup?: { taskId: string; commentId: string }; extra?: string; resume?: string; resumeAgent?: string } = {}): FireResult {
    const guard = opts.guard ?? true;
    const pre = this.canDispatch(id, { guard });
    if (!pre.ok) {
      // The attempt ceiling is the one refusal that CHANGES state: a task that keeps failing gets parked
      // `blocked` so it can't spin forever. canDispatch stays a pure predicate (the console calls it on
      // every render), so the parking lives here, on the path that actually tried.
      if (pre.code === 'attempts') {
        const t = this.os.tasks.get(id);
        if (t) this.os.tasks.update(id, { status: 'blocked', note: `auto-dispatch gave up after ${t.attempts} attempts`, by: 'system' });
      }
      return { ok: false, reason: pre.reason ?? 'cannot dispatch' };
    }
    const t = this.os.tasks.get(id)!;
    const agentId = t.assignee!.slice('agent:'.length);
    // A headless task with acceptance criteria runs under a `/goal` convergence condition (when the
    // installed claude supports it); interactive tasks keep the plain prompt (a human drives those).
    const goalMode = t.mode !== 'interactive' && !!t.criteria && claudeSupportsGoal();
    // A delegator can pin the dispatched session's model / reasoning effort (e.g. a cheap background
    // sweep, or max effort for a hard task); undefined fields fall back to the agent + workspace default.
    const tuning = (t.model || t.effort) ? { model: t.model, effort: t.effort } : undefined;
    // Tell a re-dispatched run that it isn't the first — see priorRunsBlock. Only sessions that actually
    // finished carry a verdict worth reporting; a still-alive one can't be a predecessor anyway (the
    // pile-up guard above already refused that case).
    const priorRuns = this.tm.taskRuns(t.id).filter((r) => !r.alive).map((r) => ({ agent: r.agent, outcome: r.outcome, summary: r.summary }));
    // Resume the SAME transcript when the last dispatched run was THIS agent and pinned one — so a
    // retry/reopen CONTINUES the conversation (files read, decisions made, half-done work) instead of
    // re-deriving it from a summary, the way every other re-entry path already does. Cap it: after
    // MAX_TASK_RESUMES resumes that still didn't close the task, start FRESH to escape a wedged transcript
    // — a fresh run mints a new `claude_session_id`, so the streak resets and the LAST attempt before the
    // ceiling is a clean slate. A changed assignee / no transcript ⇒ `resumable` undefined ⇒ fresh.
    //
    // `resume` overrides all of that with ONE named transcript: an answer to a question goes back to the
    // conversation that asked it, which is not necessarily the newest `task:<id>` run (the asker may have
    // claimed the task from a chat or cron run) and must not be swapped for a fresh one by the resume cap.
    // Only when the asker is the agent now assigned — a transcript belongs to one agent.
    const pinned = opts.resume && opts.resumeAgent === agentId ? opts.resume : undefined;
    const resumable = pinned ? undefined : this.tm.resumableTaskTranscript(t.id, agentId);
    const resuming = !!pinned || (!!resumable && resumable.uses < 1 + MAX_TASK_RESUMES);
    const resumeId = pinned ?? (resuming ? resumable!.claudeSessionId : undefined);
    // `clickup` binds the run to the ticket it was started from (`clickup_threads`), which is what exposes
    // `clickup_reply` and mirrors the run's completion back onto the ticket — so a run started with
    // `/agentric <agent> …` answers where it was asked, like one started with `/<agent> …` always has.
    const prompt = buildTaskPrompt(t, { goalMode, priorRuns, resuming }) + (opts.extra ? `\n\n${opts.extra}` : '');
    const s = this.tm.createSession(agentId, `Task: ${t.title}`, prompt, `task:${t.id}`, t.mode !== 'interactive', undefined, undefined, t.owner, resumeId, false, tuning, opts.clickup);
    this.os.tasks.markDispatched(t.id, s.id);
    this.os.audit.append({
      ts: Date.now(),
      runId: s.id,
      tenant: this.os.tenant,
      principal: t.owner ? `member:${t.owner}` : 'task',
      type: 'task.dispatched',
      data: { task: t.id, title: t.title, agent: agentId, mode: t.mode, runAs: t.owner ?? null, by: opts.by ?? 'system' },
    });
    return { ok: true, sessionId: s.id, tmux: s.tmux };
  }

  /**
   * Generic chat router (no per-agent automation). Parse a leading `/agent-name` from the message; if
   * it names a known claude-code agent, return it, else return a help list of addressable agents. This
   * is the fallback used by fireSlack/fireDiscord when NO automation matched, so connecting the bot once
   * makes the whole fleet reachable ("/pod-troubleshooter why is X down?").
   */
  /** Normalise the optional namespace prefix: `/agentric engineer …` (or `/agent-os …` / `/agentos …`,
   *  with an optional second slash) collapses to `/engineer …`, so a namespaced invocation and the bare
   *  `/<agent>` form route identically. Useful in shared spaces (ClickUp task comments) where a bare
   *  `/name` is ambiguous; a no-op for a plain `/<agent>`. `/agentric` is the brand name the help roster
   *  tells people to type on EVERY platform — it used to be stripped only by Slack (which removes a
   *  declared slash command itself), so on Discord/Telegram/ClickUp it was read as an agent called
   *  `agentric` and answered with "I don't have an agent named agentric". */
  private normalizeChatCommand(text: string): string {
    const t = (text || '').replace(CHAT_NAMESPACE_RE, '$1/');
    if (t.trimStart().startsWith('/')) return t; // already the canonical form
    // Slack INTERCEPTS a leading `/` as a slash command: `/support-ops fix this` typed in a DM never
    // leaves the client, so the documented way to address an agent is unusable in exactly the place a
    // 1:1 chat happens. Accept the forms a human reaches for instead — `@support-ops …`,
    // `support-ops: …`, or a bare `support-ops …` — and canonicalise them, so every downstream
    // consumer (router, prefix strip, hand-off detection) keeps parsing one shape.
    // Guarded on the first token being an actual agent id: without that, "hello there" would address
    // an agent named `hello`.
    const m = t.match(/^\s*@?([A-Za-z0-9][\w-]*)\s*[:,]?[ \t]*([\s\S]*)$/);
    if (!m || !this.os.agents.has(m[1])) return t;
    return `/${m[1]} ${m[2]}`;
  }

  private routeChat(text: string): { agentId?: string; help?: string } {
    // Exclude the code-provisioned System machinery (concierge/operator/consolidator/…) — not user-facing
    // teammates, so never addressable or listed in the help roster.
    const claudeAgents = [...this.os.agents.values()].filter((a) => isCodingRuntime(a.runtime) && a.category !== 'System');
    // Only agents opted-in to the open chat front door (`chatReachable !== false`) are addressable here.
    const chatAgents = claudeAgents.filter((a) => a.chatReachable !== false).map((a) => a.id);
    const m = this.normalizeChatCommand(text).trim().match(/^\/([A-Za-z0-9][\w-]*)\b\s*([\s\S]*)$/);
    if (m && chatAgents.includes(m[1])) return { agentId: m[1] };
    // A real agent deliberately kept OFF the chat router → say so, don't pretend it doesn't exist.
    if (m && claudeAgents.some((a) => a.id === m[1])) return { help: `The \`${m[1]}\` agent isn't reachable from chat.` };
    const list = chatAgents.length ? chatAgents.map((id) => `• \`${id}\``).join('\n') : '_(no agents available)_';
    // Slack eats a leading `/`, so the roster is quoted WITHOUT one and the alternatives are named —
    // a help list whose every example the reader's client refuses to send is worse than no help list.
    const how = 'Address an agent by name — `<agent>: your request`, `@<agent> …`, or `/agentric <agent> …`';
    const help = m && !/^(help|agents|list|roster)$/i.test(m[1])
      ? `I don't have an agent named \`${m[1]}\`. ${how}:\n${list}`
      : `👋 ${how}. Available:\n${list}`;
    return { help };
  }

  /**
   * Spawn a one-off chat run for a routed agent (explicit `/name`, auto-inference, or a resolved
   * disambiguation) — no automation row. Same governance path as fire(): provenance `chat:<agent>`,
   * run-as the sender, reply bound to the thread, every effect still gated. Audited as `chat.routed`,
   * tagged with HOW it was routed (`route.by` + score + runner-up) so mis-routes are measurable.
   */
  private spawnChatAgent(
    agentId: string,
    task: string,
    opts: {
      runAs?: string;
      slack?: { channel: string; threadTs: string };
      discord?: { channel: string; messageId: string };
      telegram?: { chat: string; messageThreadId?: string; messageId: string; bot?: string };
      clickup?: { taskId: string; commentId: string };
      title?: string;
      resident?: boolean;
      route?: { by: 'explicit' | 'thread' | 'auto' | 'auto-llm' | 'auto-disambiguated'; score?: number; runnerUp?: string };
    },
  ): FireResult {
    // `resident` (Slack chat) → a warm interactive session (headless off) kept alive for fast follow-ups;
    // otherwise the classic one-shot headless run. `title` is the meaningful, message-derived label.
    const s = this.tm.createSession(
      agentId, opts.title || `Chat → ${agentId}`, task, `chat:${agentId}`,
      !opts.resident, opts.slack, opts.discord, opts.runAs, undefined, !!opts.resident, undefined, opts.clickup, opts.telegram,
    );
    this.os.audit.append({
      ts: Date.now(),
      runId: s.id,
      tenant: this.os.tenant,
      principal: opts.runAs ? `member:${opts.runAs}` : 'chat',
      type: 'chat.routed',
      data: {
        agent: agentId,
        runAs: opts.runAs ?? null,
        channel: opts.slack?.channel ?? opts.discord?.channel ?? opts.telegram?.chat ?? opts.clickup?.taskId ?? null,
        resident: !!opts.resident,
        routedBy: opts.route?.by ?? 'explicit',
        score: opts.route?.score ?? null,
        runnerUp: opts.route?.runnerUp ?? null,
      },
    });
    return { ok: true, sessionId: s.id, tmux: s.tmux };
  }

  // ── auto-router: pending disambiguation (in-memory, per thread) ──────────────────
  // When the router is uncertain it asks the human ("did you mean A or B?"). The reply arrives as a
  // fresh thread message with NO session bound yet, so we stash the shortlist + the ORIGINAL request
  // here keyed by thread; the next message in that thread resolves the choice and routes the original
  // task. In-memory (like the approval decision waiter) — a restart just makes the human re-ask.
  private pendingRoute = new Map<string, { candidates: string[]; text: string; extra: string; runAs?: string; expires: number }>();
  private static readonly PENDING_TTL_MS = 15 * 60 * 1000;

  private putPending(key: string, v: { candidates: string[]; text: string; extra: string; runAs?: string }): void {
    const now = Date.now();
    for (const [k, p] of this.pendingRoute) if (p.expires <= now) this.pendingRoute.delete(k); // opportunistic prune
    this.pendingRoute.set(key, { ...v, expires: now + Automations.PENDING_TTL_MS });
  }
  private takePending(key: string): { candidates: string[]; text: string; extra: string; runAs?: string } | undefined {
    const p = this.pendingRoute.get(key);
    if (!p) return undefined;
    this.pendingRoute.delete(key);
    return p.expires > Date.now() ? p : undefined;
  }

  /** Interpret a disambiguation reply against the offered shortlist: a 1-based number, or an agent id /
   *  name token appearing in the text. `undefined` → unresolved (treat the message as a fresh route). */
  private matchDisambiguation(text: string, candidates: string[]): string | undefined {
    const t = (text || '').toLowerCase().replace(/<@[^>]+>/g, '').trim();
    const num = t.match(/(?:^|\s)([1-9])(?:\s|$|[.)])/);
    if (num) {
      const i = Number(num[1]) - 1;
      if (i >= 0 && i < candidates.length) return candidates[i];
    }
    for (const id of candidates) {
      if (t.includes(id.toLowerCase())) return id;
      if (id.toLowerCase().split(/[-_]+/).some((tok) => tok.length >= 3 && t.includes(tok))) return id;
    }
    return undefined;
  }

  private disambiguationPrompt(candidates: RouterCandidate[]): string {
    const lines = candidates.map((c, i) => {
      const a = this.os.agents.get(c.agentId);
      const desc = a?.description ? ` — ${a.description.split('\n')[0].slice(0, 120)}` : '';
      return `${i + 1}. \`/${c.agentId}\`${desc}`;
    });
    return `I'm not sure which agent fits — reply with a number (or the name):\n${lines.join('\n')}`;
  }

  /**
   * The shared front door for a chat message that matched no automation: resolve a pending
   * disambiguation, else honour an explicit `/name`, else auto-route (route silently / ask to
   * disambiguate / fall back to the help list). Used by both fireSlack and fireDiscord. `key` scopes
   * the pending-disambiguation store to the thread (Slack: channel+thread; Discord: channel).
   */
  private async routeUnmatched(opts: {
    key: string;
    text: string;
    extra: string;
    runAs?: string;
    /** The agent already talking in this thread. An untagged follow-up under our own message belongs to
     *  it — re-classifying intent there would hand the conversation to a different agent mid-sentence,
     *  and falling back to the help list would answer a plain question with a roster. */
    fallbackAgent?: string;
    slack?: { channel: string; threadTs: string };
    discord?: { channel: string; messageId: string };
    telegram?: { chat: string; messageThreadId?: string; messageId: string; bot?: string };
    clickup?: { taskId: string; commentId: string };
  }): Promise<{ sessions: string[]; agents: string[]; reply?: string }> {
    const sessions: string[] = [];
    const agents: string[] = [];
    const spawn = (agentId: string, task: string, route: NonNullable<Parameters<Automations['spawnChatAgent']>[2]['route']>, text: string, runAs?: string) => {
      const r = this.spawnChatAgent(agentId, task, { runAs, slack: opts.slack, discord: opts.discord, telegram: opts.telegram, clickup: opts.clickup, title: chatTitle(text, agentId), resident: true, route });
      if (r.ok) { sessions.push(r.sessionId); agents.push(agentId); }
    };

    // 1) A reply to a disambiguation we asked in this thread → route the ORIGINAL request to the choice.
    const pend = this.takePending(opts.key);
    if (pend) {
      const chosen = this.matchDisambiguation(opts.text, pend.candidates);
      if (chosen) {
        spawn(chosen, pend.extra, { by: 'auto-disambiguated' }, pend.text, pend.runAs ?? opts.runAs);
        return { sessions, agents };
      }
      // Unresolved reply → fall through and treat this message as a fresh routing attempt.
    }

    // The whole chat front door off → nothing to do (no help list either).
    if (!this.os.settings.chatRouterEnabled()) return { sessions, agents };

    // 2) Explicit `/name` always wins over inference.
    const explicit = this.routeChat(opts.text);
    if (explicit.agentId) {
      spawn(explicit.agentId, opts.extra, { by: 'explicit' }, opts.text, opts.runAs);
      return { sessions, agents };
    }

    // 3) A thread we are already in, with no explicit redirect → stay with the agent that owns it.
    if (opts.fallbackAgent && this.os.agents.has(opts.fallbackAgent)) {
      spawn(opts.fallbackAgent, opts.extra, { by: 'thread' }, opts.text, opts.runAs);
      return { sessions, agents };
    }

    // 4) Auto-route (when enabled) — the intent layer, mirrored from Cockpit. For `ask`/`action` we hand
    //    off to the read-only concierge / action operator as THREAD-BOUND chat sessions: they do the work
    //    and reply IN-THREAD via the same chat-mirror primitive every chat agent uses (the "poke the
    //    thread"), not a bespoke client poll. `work` routes to the best-fit teammate. Fails safe.
    // A `/word` that names no agent (`/agents`, `/help`, a typo) is a request for the roster, not free
    // text to infer an agent from — auto-routing `/agents` used to hand it to whichever agent's
    // description happened to contain "agents".
    if (explicit.help && UNKNOWN_SLASH_RE.test(opts.text) && !CHAT_NAMESPACE_RE.test(opts.text)) {
      return { sessions, agents, reply: explicit.help };
    }

    if (this.os.settings.autoRouteEnabled()) {
      // One model call decides intent + agent over the chat-reachable roster (rules fallback without a
      // model) — the same dispatcher Cockpit uses. Thread-bound throughout: the concierge/operator reply
      // in-thread via the chat mirror like every chat agent.
      const text = opts.text.replace(CHAT_NAMESPACE_RE, '$1').trim() || opts.text;
      const d = await dispatch(this.os, text, {
        brain: routerBrain(this.os, () => this.tm.outOfBandCredentialEnv()),
        eligible: (a) => a.chatReachable !== false,
      });
      this.os.audit.append({ ts: Date.now(), runId: opts.key, tenant: this.os.tenant, principal: opts.runAs ? `member:${opts.runAs}` : 'chat', type: 'router.dispatched', data: { source: 'chat', via: d.via, intent: d.intent, kind: d.decision?.kind ?? null, agent: d.decision?.kind === 'route' ? d.decision.agentId : null, reason: d.reason ?? null } });
      const intent = d.intent;

      if (intent === 'social') {
        // A bare "hey"/"thanks" — reply conversationally instead of routing or dumping the roster.
        return { sessions, agents, reply: SOCIAL_REPLY };
      }

      if (intent === 'ask') {
        // A question ABOUT the workspace: answer INLINE first (fast, no session) — state lookup → direct
        // Claude. Only when there's no fast inline answer do we spawn the concierge to answer in-thread.
        const me = opts.runAs ? this.os.team.getMember(opts.runAs) : undefined;
        const inline = await answerAsk(this.os, this.tm, this, me, opts.text);
        if (inline) {
          this.os.audit.append({ ts: Date.now(), runId: opts.key, tenant: this.os.tenant, principal: opts.runAs ? `member:${opts.runAs}` : 'chat', type: 'chat.answered', data: { source: inline.source, chars: inline.answer.length, runAs: opts.runAs ?? null } });
          return { sessions, agents, reply: inline.answer };
        }
        ensureConcierge(this.os);
        if (this.os.agents.get(CONCIERGE_ID)?.dir) {
          spawn(CONCIERGE_ID, opts.extra, { by: 'auto' }, opts.text, opts.runAs);
          return { sessions, agents };
        }
        // Concierge unavailable → fall through to work routing (an agent can still answer conversationally).
      } else if (intent === 'action') {
        // "schedule … / create a task …" → the governed operator: task_create (filed) / automation_propose
        // (a draft an owner approves). Bound to the thread; it confirms in-thread. Falls back to routing.
        ensureOperator(this.os);
        if (this.os.agents.get(OPERATOR_ID)?.dir) {
          spawn(OPERATOR_ID, opts.extra, { by: 'auto' }, opts.text, opts.runAs);
          return { sessions, agents };
        }
      }

      // `work` (or a concierge/operator that couldn't be provisioned) → route to the best-fit teammate.
      const decision = d.decision ?? await chooseAgent(this.os, text);
      if (decision.kind === 'route') {
        spawn(decision.agentId, opts.extra, { by: decision.method === 'llm' ? 'auto-llm' : 'auto', score: decision.score, runnerUp: decision.runnerUp?.agentId }, opts.text, opts.runAs);
        return { sessions, agents };
      }
      if (decision.kind === 'disambiguate') {
        this.putPending(opts.key, { candidates: decision.candidates.map((c) => c.agentId), text: opts.text, extra: opts.extra, runAs: opts.runAs });
        return { sessions, agents, reply: this.disambiguationPrompt(decision.candidates) };
      }
      // decision.kind === 'none' → nothing on the fleet matched: record the capability gap (the same
      // signal Cockpit records), then fall back to the classic help list.
      recordCapabilityGap(this.os, this.tm, { text: opts.text, requester: opts.runAs || 'unknown', source: 'chat' });
    }
    return { sessions, agents, reply: explicit.help };
  }

  /**
   * Inbound webhook. Authenticate, decide whether this delivery is one we care about, then either
   * continue the run already handling its conversation or start a new one.
   *
   * The old shape of this method was `fire(a, { guard: true })` — one live session per automation, and
   * anything arriving while it ran came back 429. That reads as backpressure but it is data loss: a
   * product webhook does not retry a 4xx, so the event is simply gone, and the busier the agent the more
   * it drops. Volume is now handled where it belongs — `filter` refuses events the automation was never
   * about, dedupe absorbs re-deliveries, and continuity folds follow-ups into the run that already owns
   * that conversation. What is left is genuinely concurrent work on DIFFERENT conversations, which is
   * exactly what should run in parallel, so it spawns unguarded like every other event-driven ingress.
   *
   * Every non-fire outcome answers **200**. A webhook sender reads 4xx/5xx as "retry or disable me", and
   * neither is right for "not subscribed to this event" or "already handled" — those are successful
   * acknowledgements of an event we correctly did nothing about. Genuine caller errors (unknown hook,
   * bad key, bad signature) still answer 4xx.
   */
  fireWebhook(
    id: string,
    key: string,
    payload: unknown,
    opts: { headers?: WHHeaders; query?: URLSearchParams; rawBody?: string } = {},
  ): { status: number; body: Record<string, unknown> } {
    const a = this.get(id);
    if (!a || a.type !== 'webhook') return { status: 404, body: { error: 'not found' } };
    if (!a.secret || key !== a.secret) return { status: 403, body: { error: 'bad key' } };
    if (!a.enabled) return { status: 409, body: { error: 'automation is disabled' } };

    const headers = opts.headers ?? {};
    const query = opts.query ?? new URLSearchParams();
    const rawBody = opts.rawBody ?? '';

    const audit = (outcome: string, data: Record<string, unknown> = {}) =>
      this.os.audit.append({
        ts: Date.now(), runId: data.session ? String(data.session) : '-', tenant: this.os.tenant,
        principal: 'webhook', type: 'trigger.webhook',
        data: { automation: a.id, agent: a.agentId, outcome, ...data },
      });

    // Authenticity. Only enforced when the operator configured a signing secret — an existing automation
    // has none and keeps working on its URL key alone.
    if (a.signingSecret && !verifySignature(rawBody, a.signingSecret, headers)) {
      audit('bad-signature');
      return { status: 401, body: { error: 'bad signature' } };
    }

    const event = resolveEvent(headers, query, payload);
    // A malformed `when` clause fires anyway (evaluateFilter fails open) — but say so, or the filter
    // looks like it is working while it silently isn't.
    const badClauses = parseFilter(a.filter).invalid;
    if (badClauses.length) audit('filter-invalid', { event, clauses: badClauses });
    const verdict = evaluateFilter(a.filter, event, payload);
    if (!verdict.ok) {
      const why = verdict.reason === 'payload' ? { predicate: verdict.predicate } : {};
      audit('filtered', { event, by: verdict.reason, ...why });
      return { status: 200, body: { ok: true, skipped: 'filter', event } };
    }

    // Dedupe. Recorded BEFORE spawning: two simultaneous deliveries of the same event race here, and the
    // PK conflict is what makes one of them lose. Losing the race means someone else is handling it.
    const delivery = deliveryKey(headers, query, rawBody);
    if (!this.claimDelivery(a.id, delivery)) {
      audit('duplicate', { event, delivery });
      return { status: 200, body: { ok: true, skipped: 'duplicate', event } };
    }

    const extra = this.webhookPrompt(payload, event) ?? `Webhook delivery${event ? `: ${event}` : ''} (empty payload).`;

    // Continuity: a follow-up on a conversation some session already owns goes INTO that session.
    const thread = threadKey(query, payload, a.threadPath);
    if (thread) {
      const bound = this.webhookThread(a.id, thread);
      if (bound && this.tm.deliverToResident(bound, extra)) {
        audit('continued', { event, thread, session: bound });
        return { status: 200, body: { ok: true, continued: true, sessionId: bound, event } };
      }
    }

    const r = this.fire(a, { guard: false, extra, runAs: a.runAs });
    if (!r.ok) {
      audit('refused', { event, reason: r.reason });
      return { status: 503, body: { error: r.reason } };
    }
    if (thread) this.bindWebhookThread(a.id, thread, r.sessionId);
    this.db.prepare('UPDATE webhook_deliveries SET session_id = ? WHERE automation_id = ? AND delivery_key = ?')
      .run(r.sessionId, a.id, delivery);
    audit('fired', { event, thread: thread || null, session: r.sessionId });
    return { status: 200, body: { ok: true, sessionId: r.sessionId, event } };
  }

  /** The task-prompt suffix for a webhook delivery: the event name (when the source named one) + payload. */
  private webhookPrompt(payload: unknown, event: string): string | undefined {
    const hasPayload = payload !== undefined && payload !== null && Object.keys(payload as object).length > 0;
    if (!hasPayload) return event ? `Webhook event: ${event}` : undefined;
    return (
      (event ? `Webhook event: ${event}\n` : '') +
      'Webhook payload:\n' +
      JSON.stringify(payload, null, 2).slice(0, MAX_PAYLOAD_CHARS)
    );
  }

  /**
   * Record this delivery, returning false if it was already recorded (⇒ a re-delivery, skip it). The
   * INSERT's primary key is the lock: concurrent duplicates can't both win. Old rows are pruned here
   * rather than on a timer — the write path is the only place the table grows.
   */
  private claimDelivery(automationId: string, deliveryKey: string): boolean {
    const now = Date.now();
    this.db.prepare('DELETE FROM webhook_deliveries WHERE created_at < ?').run(now - DEDUPE_TTL_MS);
    try {
      this.db
        .prepare('INSERT INTO webhook_deliveries (automation_id, delivery_key, created_at) VALUES (?, ?, ?)')
        .run(automationId, deliveryKey, now);
      return true;
    } catch {
      return false; // PK conflict → already claimed
    }
  }

  /** The session currently bound to this source-side conversation, if it's still within the warm window. */
  private webhookThread(automationId: string, threadKey: string): string | undefined {
    const row = this.db
      .prepare('SELECT session_id, created_at FROM webhook_threads WHERE automation_id = ? AND thread_key = ?')
      .get<{ session_id: string; created_at: number }>(automationId, threadKey);
    if (!row) return undefined;
    if (Date.now() - row.created_at > THREAD_TTL_MS) return undefined;
    return row.session_id;
  }

  private bindWebhookThread(automationId: string, threadKey: string, sessionId: string): void {
    this.db
      .prepare(
        'INSERT INTO webhook_threads (automation_id, thread_key, session_id, created_at) VALUES (?, ?, ?, ?) ' +
          'ON CONFLICT(automation_id, thread_key) DO UPDATE SET session_id = excluded.session_id, created_at = excluded.created_at',
      )
      .run(automationId, threadKey, sessionId, Date.now());
  }

  /**
   * Inbound Composio trigger (signature already verified upstream): fire every enabled `composio`
   * automation whose `filter` matches the event's trigger slug ('' or '*' = any). Event-driven, so
   * it does NOT apply the pile-up guard (each message fires its own run). Returns the sessions started.
   */
  fireComposio(event: { triggerSlug: string; summary: string; raw: unknown }): { fired: number; sessions: string[] } {
    const slug = (event.triggerSlug || '').toUpperCase();
    const sessions: string[] = [];
    for (const a of this.list()) {
      if (!a.enabled || a.type !== 'composio') continue;
      const f = (a.filter || '').toUpperCase();
      if (f && f !== '*' && f !== slug) continue;
      const extra =
        `Composio trigger: ${slug || 'event'}\n${event.summary}\n\n` +
        `Event payload:\n${JSON.stringify(event.raw, null, 2).slice(0, MAX_PAYLOAD_CHARS)}`;
      const r = this.fire(a, { guard: false, extra });
      if (r.ok) sessions.push(r.sessionId);
    }
    return { fired: sessions.length, sessions };
  }

  /**
   * Inbound native Slack message (Socket Mode). Fire every enabled `slack` automation this event
   * matches. `runAsMember` (resolved from the Slack user's email upstream) runs the session AS that
   * member — per-member tools + inbox; absent → the company identity. Event-driven, so no pile-up
   * guard. Returns sessions started.
   *
   * A slack `filter` is `<scope> [when …] [unless …]`:
   *   - **scope** — an exact event type (`app_mention`/`message`) or channel id; '' / '*' = any. Its
   *     historical meaning, unchanged.
   *   - **when / unless** — the payload predicates from `webhook-ingress.ts`, evaluated against the
   *     Slack event body with the mention-stripped message on `text`. `C0ABUSE1 when text ~ "abuse
   *     report"` is a standing watch on one channel for one kind of message.
   *
   * The predicates are the point: without them the cheapest decision in the system ("this message
   * isn't mine") is made by a whole Claude session reading the prompt it was spawned with. A gate
   * written into an agent's prompt runs AFTER the spawn it was meant to prevent.
   *
   * `opts.channelWatch` marks a plain channel message that carried no @mention — see the caller in
   * `slack-socket.ts`. Two things change for it, both deliberately conservative:
   *   - only an automation whose scope names THIS channel id can fire. A blank / `*` / event-type
   *     scope is a subscription to the mention-and-DM stream it was written against; letting it also
   *     consume every message in every channel the bot sits in would multiply a live tenant's spend
   *     with nobody having edited anything.
   *   - the `/agent` chat router never runs (`opts.router === false`), so ordinary channel chatter
   *     can't provoke the help list.
   *
   * `dropped` names the first predicate that refused a scope-matching automation, so "why didn't it
   * fire" is answerable from the audit row instead of by re-reading the filter.
   */
  async fireSlack(
    event: { eventType: string; channel: string; threadTs: string; user: string; actorLabel: string; text: string; raw: unknown; files?: { name: string; data: Buffer }[]; history?: string; historyError?: string },
    runAsMember?: string,
    opts: { channelWatch?: boolean; router?: boolean; fallbackAgent?: string; preface?: string } = {},
  ): Promise<{ fired: number; sessions: string[]; agents: string[]; reply?: string; dropped?: string }> {
    const sessions: string[] = [];
    const agents: string[] = [];
    let dropped: string | undefined;
    // `/agentric <verb> …` helper commands are answered here, ahead of every automation and the router —
    // a `*`-scoped automation would otherwise fire an agent run on `/agentric tasks`. Not on a channel
    // watch: that lane exists to wake one specific automation, never to answer on its behalf.
    if (!opts.channelWatch) {
      const reply = this.agentricCommand(event.text, 'slack', runAsMember);
      if (reply !== null) return { fired: 0, sessions, agents, reply };
    }
    // What the `when`/`unless` paths read. The raw Slack event, but with `text` replaced by the
    // mention-stripped body the agent will actually be given (so a filter matches what a human reads,
    // not `<@B123> …`), plus the resolved sender label — `unless actor == "Status Bot"` is a filter
    // people reach for immediately and there is no path to it in the raw event.
    const raw = event.raw && typeof event.raw === 'object' ? (event.raw as Record<string, unknown>) : {};
    const body = { ...raw, text: event.text, channel: event.channel, eventType: event.eventType, actor: event.actorLabel };
    const extra = (opts.preface ?? '') +
      `Triggered from Slack by ${event.actorLabel} (${event.eventType}) in channel ${event.channel}` +
      (event.threadTs ? ` (thread ${event.threadTs})` : '') + `.\n` +
      `Message:\n${event.text}\n` +
      attachmentNote(event.files) +
      threadNote(event.history, event.historyError) + `\n` +
      `When you're done, call the \`slack_reply\` tool with your answer — it posts back to this exact ` +
      `Slack thread (you don't need a channel id). Keep it concise. \`slack_react\` marks the message ` +
      `that started the thread (e.g. \`eyes\` while working, \`white_check_mark\` when done).\n\n` +
      `Event payload:\n${JSON.stringify(event.raw, null, 2).slice(0, MAX_PAYLOAD_CHARS)}`;
    for (const a of this.list()) {
      if (!a.enabled || a.type !== 'slack') continue;
      const scope = chatScope(a.filter);
      if (opts.channelWatch && (!scope || scope === '*' || scope !== event.channel.toLowerCase())) continue;
      if (!matchesChatScope(scope, event.eventType, event.channel)) continue;
      const verdict = evaluatePredicates(a.filter, body);
      if (!verdict.ok) {
        if (!dropped && verdict.reason === 'payload') dropped = verdict.predicate;
        continue;
      }
      const r = this.fire(a, { guard: false, extra, runAs: runAsMember, slack: { channel: event.channel, threadTs: event.threadTs } });
      if (r.ok) { sessions.push(r.sessionId); agents.push(a.agentId); }
    }
    // No specific automation matched → the shared chat front door: resolve a pending disambiguation,
    // honour an explicit `/name`, else auto-route (route / ask / help list) — reachable fleet-wide.
    // Skipped for a channel watch: that message was never addressed to us.
    let reply: string | undefined;
    if (sessions.length === 0 && opts.router !== false) {
      const r = await this.routeUnmatched({
        key: `slack:${event.channel}:${event.threadTs || event.channel}`,
        text: event.text,
        extra,
        runAs: runAsMember,
        fallbackAgent: opts.fallbackAgent,
        slack: { channel: event.channel, threadTs: event.threadTs },
      });
      sessions.push(...r.sessions);
      agents.push(...r.agents);
      reply = r.reply;
    }
    return { fired: sessions.length, sessions, agents, reply, dropped };
  }

  /**
   * Is any enabled `slack` automation standing watch on this channel id? The cheap pre-check
   * `slack-socket.ts` runs before it lets a non-mention channel message through at all — so a workspace
   * with no channel-scoped automation keeps the old behaviour exactly (every plain channel message
   * dropped) and pays one in-memory scan, not a fire path.
   */
  /** Has the bot spoken in this Slack thread? (Passthrough for the socket, which holds no TerminalManager.) */
  knowsSlackThread(channel: string, threadTs: string): boolean {
    return this.tm.knowsSlackThread(channel, threadTs);
  }

  /** Did an agent post the Discord message this one replies to? (Passthrough for the socket.) */
  knowsDiscordMessage(channel: string, messageId: string): boolean {
    return this.tm.knowsDiscordMessage(channel, messageId);
  }

  /** Which agent posted the Discord message this one replies to — the fallback route when the run that
   *  wrote it is too old to resume. */
  agentForDiscordMessage(channel: string, messageId: string): string | undefined {
    return this.tm.sessionForDiscordMessage(channel, messageId)?.agent;
  }

  /** Record that an agent posted this Discord message. Passthrough for the socket. */
  noteDiscordMessage(sessionId: string, channel: string, messageId: string): void {
    this.tm.noteDiscordMessage(sessionId, channel, messageId);
  }

  /** Which agent last spoke in this Slack thread — the fallback route for an untagged follow-up under
   *  our own message, when the run itself is too old to resume. */
  agentForSlackThread(channel: string, threadTs: string): string | undefined {
    return this.tm.sessionForSlackThread(channel, threadTs)?.agent;
  }

  /** Drop inbound chat attachments into a spawned session's agent folder. Passthrough for the sockets. */
  stageInboundFiles(sessionId: string, files: { name: string; data: Buffer }[]): string[] {
    return this.tm.stageInboundFiles(sessionId, files);
  }

  /** Point a session's Slack reply target at a thread learned after the spawn. Passthrough for the sockets. */
  rebindSlackThread(sessionId: string, channel: string, threadTs: string): void {
    this.tm.rebindSlackThread(sessionId, channel, threadTs);
  }

  /** Record that the bot has spoken in a Slack thread. Passthrough for the sockets. */
  noteSlackThread(sessionId: string, channel: string, threadTs: string): void {
    this.tm.noteSlackThread(sessionId, channel, threadTs);
  }

  watchesSlackChannel(channel: string): boolean {
    const want = (channel || '').trim().toLowerCase();
    if (!want) return false;
    return this.list().some((a) => a.enabled && a.type === 'slack' && chatScope(a.filter) === want);
  }

  /**
   * Post a message into a task's **Discussion** and fan out its `@mentions` (the one entry point shared by
   * the console route and the `task_say` MCP tool — see `docs/task-rooms-plan.md`). Stores the message
   * (quiet — excluded from the Inbox feed), then for each mention: an **agent** is resumed/spawned bound to
   * the task ({@link continueTaskThread}); a **member** gets an addressed Inbox card + DM. Returns the stored
   * entry plus what escalation happened, so the caller can report it.
   */
  postTaskDiscussion(input: { taskId: string; author: string; agent?: string; body: string; runAs?: string }):
    { ok: boolean; error?: string; entry?: TaskTimelineEntry; mentionedMembers?: string[]; agentRuns?: { agent: string; status: string; sessionId?: string }[]; delivery?: TaskDiscussionDelivery } {
    const t = this.os.tasks.get(input.taskId);
    if (!t) return { ok: false, error: 'task not found' };
    const body = (input.body || '').trim();
    if (!body) return { ok: false, error: 'message is required' };
    const entry = this.tm.postTaskMessage({ taskId: input.taskId, author: input.author, agent: input.agent, body });
    const byAgent = input.agent ?? 'system';
    const authorLabel = input.agent ?? (this.os.team.getMember(input.author)?.name ?? input.author);
    const mentionedMembers: string[] = [];
    const agentRuns: { agent: string; status: string; sessionId?: string }[] = [];
    const mentions = entry.kind === 'chat' ? entry.mentions : [];
    for (const tok of mentions) {
      if (this.os.agents.has(tok)) {
        if (input.agent && tok === input.agent) continue; // don't pull an agent into its own message
        // Continue the agent ALREADY on this task (its own live/resumable session); otherwise it's a
        // NON-owner agent — don't spawn silently, ask the human (Quick answer vs New session).
        const boundAgent = t.lastSessionId ? this.tm.sessionAgent(t.lastSessionId) : undefined;
        if (boundAgent === tok) {
          const r = this.continueTaskThread(input.taskId, authorLabel, body, tok, input.runAs ?? t.owner ?? undefined);
          agentRuns.push({ agent: tok, status: r.status, sessionId: r.sessionId });
        } else {
          const human = input.author.includes(':') ? (t.owner ?? '') : input.author;
          this.tm.postMentionChoice(input.taskId, tok, body, human);
          agentRuns.push({ agent: tok, status: 'asked' });
        }
        continue;
      }
      const m = this.tm.memberForMention(tok);
      if (m && m.id !== input.author && !mentionedMembers.includes(m.id)) {
        this.tm.mentionMember(input.taskId, byAgent, m.id, body);
        mentionedMembers.push(m.id);
      }
    }
    // A human's plain reply REACHES the agent working the task — not just the discussion log. An @mention
    // already routed this message itself (continueTaskThread / a mention choice), so only an unrouted
    // message falls through to here.
    const delivery = input.agent || agentRuns.length ? undefined
      : this.deliverDiscussionToRun(input.taskId, body, authorLabel, input.author);
    return { ok: true, entry, mentionedMembers, agentRuns, delivery };
  }

  /**
   * The sessions a task-discussion message can be delivered INTO right now: every run bound to the task
   * whose pane is still alive. Usually 0 or 1 — the dispatcher's pile-up guard keeps one worker per task —
   * but >1 is reachable (a second agent pulled in by an `@mention`, or a human-started run alongside the
   * dispatched one), which is exactly the case the caller has to ask a human about rather than guess.
   */
  liveTaskRuns(taskId: string): { sessionId: string; agent: string; blocked: boolean }[] {
    return this.tm.taskRuns(taskId)
      .filter((r) => r.alive && !r.archived)
      .map((r) => ({ sessionId: r.id, agent: r.agent, blocked: Boolean(this.tm.pendingQuestionFor(r.id)) }));
  }

  /**
   * Route a plain human discussion message into the run that's actually working the task.
   *
   * Before this, a reply typed into the room only reached the agent when it happened to be BLOCKED on an
   * `ask` — any other message sat in the timeline until the agent next read `task_get`, which for a
   * mid-turn run is never. The room is where the work is watched, so the reply has to reach the worker.
   *
   * - a **pending question** on the target run is answered (that unblocks the turn; typing free text
   *   would just queue behind the still-open ask),
   * - otherwise the message is typed into the live pane ({@link TerminalManager.deliverToResident} —
   *   an idle claude runs it now, a busy one queues it to the next turn boundary),
   * - **two or more live runs** → deliver to NONE of them and hand the choice back to the caller, who
   *   asks the human which run they meant; the pick comes back as `deliverTo`.
   *
   * The discussion entry is stored either way — delivery is a side channel onto the durable record, so a
   * failed or declined delivery never loses the message. That's also why the human's pick comes back
   * through THIS method with an explicit `deliverTo` (via `POST /api/tasks/:id/deliver`) rather than by
   * re-posting the message: the message is already on the record, only the delivery was deferred.
   */
  deliverDiscussionToRun(taskId: string, body: string, authorLabel: string, author: string, deliverTo?: string): TaskDiscussionDelivery {
    const live = this.liveTaskRuns(taskId);
    if (!live.length) return { status: 'none' };
    // An explicit pick that has since ended: say so rather than silently retargeting the other run.
    const target = deliverTo ? live.find((r) => r.sessionId === deliverTo) : live.length === 1 ? live[0] : undefined;
    if (!target) return deliverTo ? { status: 'stale' } : { status: 'choose', runs: live };
    const emit = (status: string) => this.os.audit.append({
      ts: Date.now(), runId: target.sessionId, tenant: this.os.tenant, principal: author,
      type: 'task.discussion.delivered', data: { taskId, agent: target.agent, session: target.sessionId, status, chars: body.length },
    });
    const qid = this.tm.pendingQuestionFor(target.sessionId);
    if (qid) {
      this.tm.answerQuestion(qid, body, this.os.team.getMember(author)?.email ?? author);
      emit('answered');
      return { status: 'answered', sessionId: target.sessionId, agent: target.agent };
    }
    // Same prefix the dispatch prompt taught this agent to recognise (roomBlock), so a message arriving
    // mid-turn is unambiguously "a human in the room said this", not stray input.
    if (this.tm.deliverToResident(target.sessionId, `${DISCUSSION_PREFIX} ${authorLabel}: ${body} (reply with task_say({ id: "${taskId}", message: "…" }))`)) {
      emit('delivered');
      return { status: 'delivered', sessionId: target.sessionId, agent: target.agent };
    }
    emit('undeliverable');
    return { status: 'undeliverable', sessionId: target.sessionId, agent: target.agent };
  }

  /**
   * A QUICK, out-of-band answer from a non-owner agent (the "Answer" choice on an @mention) — an ephemeral
   * headless delegate (provenance `ask:<taskId>`, NOT bound to the task) that reads the task + discussion,
   * posts a concise answer via `task_say`, and exits. It does NOT take over the task (no `markDispatched`).
   */
  quickAnswer(taskId: string, agentId: string, text: string, runAsMember?: string): { ok: boolean; sessionId?: string; reason?: string } {
    const t = this.os.tasks.get(taskId);
    if (!t) return { ok: false, reason: 'task not found' };
    if (!this.os.agents.has(agentId)) return { ok: false, reason: `unknown agent: ${agentId}` };
    const prompt = `You've been asked for a QUICK ANSWER on task ${t.id} ("${t.title}") — you are NOT taking over the task, just answering a question.\n\n` +
      `Read it first with task_get({ id: "${t.id}" }) — it carries the full discussion for context. A teammate asked:\n\n${text}\n\n` +
      `Post a concise, direct answer with task_say({ id: "${t.id}", message: "…" }), then stop. Do not start doing the work.`;
    const s = this.tm.createSession(agentId, `Answer · ${t.title}`, prompt, `ask:${t.id}`, true, undefined, undefined, t.owner, undefined, false);
    this.os.audit.append({ ts: Date.now(), runId: s.id, tenant: this.os.tenant, principal: runAsMember ? `member:${runAsMember}` : 'system', type: 'task.mention.answer', data: { taskId, agent: agentId, session: s.id } });
    return { ok: true, sessionId: s.id };
  }

  /**
   * `@agent` in a task Discussion → put that agent on the task, reusing the thread-continuity engine
   * (the task's `last_session_id` is the binding a Slack/Discord thread table provides). Live session for
   * this agent → deliver into it; a dead-but-resumable one → revive the SAME transcript; otherwise spawn a
   * fresh governed session bound to the task (`task:<id>` provenance, run-as the owner). The agent replies
   * back into the Discussion via `task_say` / its rerouted `report`/`update`. Sibling of
   * {@link continueSlackThread}.
   */
  continueTaskThread(taskId: string, authorLabel: string, text: string, agentId: string, runAsMember?: string):
    { status: 'delivered' | 'revived' | 'spawned' | 'none'; sessionId?: string } {
    const t = this.os.tasks.get(taskId);
    if (!t || !this.os.agents.has(agentId)) return { status: 'none' };
    const runAs = runAsMember ?? t.owner ?? undefined;
    const liveMsg = `${DISCUSSION_PREFIX} ${authorLabel}: ${text} (reply with task_say({ id: "${taskId}", message: "…" }))`;
    const boundId = t.lastSessionId;
    const boundAgent = boundId ? this.tm.sessionAgent(boundId) : undefined;
    const emit = (mode: string, session: string) => this.os.audit.append({
      ts: Date.now(), runId: session, tenant: this.os.tenant,
      principal: runAs ? `member:${runAs}` : 'system', type: 'task.mention',
      data: { mode, taskId, agent: agentId, session },
    });
    if (boundId && boundAgent === agentId) {
      if (this.tm.deliverToResident(boundId, liveMsg)) { emit('delivered', boundId); return { status: 'delivered', sessionId: boundId }; }
      if (this.tm.reviveResident(boundId, liveMsg, runAs)) { emit('revived', boundId); return { status: 'revived', sessionId: boundId }; }
      // Delivery failed but the run is STILL WORKING: spawning a second agent onto the same task is how a
      // "stand down" ends up executed by a fresh run while the original keeps building (northwind
      // 2026-08-06). Report the failure instead of duplicating the worker.
      if (this.tm.reachable(boundId)) { emit('undeliverable', boundId); return { status: 'none', sessionId: boundId }; }
    }
    const seed = buildTaskPrompt({ id: t.id, title: t.title, body: t.body, criteria: t.criteria }) +
      `\n\nA teammate pulled you into the discussion:\n${authorLabel}: ${text}\n\nReply in the discussion with task_say({ id: "${t.id}", message: "…" }).`;
    const s = this.tm.createSession(agentId, `Task: ${t.title}`, seed, `task:${t.id}`, t.mode !== 'interactive', undefined, undefined, t.owner, undefined, false);
    this.os.tasks.markDispatched(t.id, s.id);
    emit('spawned', s.id);
    return { status: 'spawned', sessionId: s.id };
  }

  /**
   * Thread continuity: a follow-up message inside a Slack thread already bound to a session CONTINUES
   * that conversation with the same agent — not the `/agent` router (which would answer a plain "ok, now
   * do X" with a help list). We keep ONE warm resident session per thread:
   *   - **delivered**: the session is live → type the message straight into the running claude (send-keys).
   *     Fast (no cold reload), and no new Sessions row.
   *   - **revived**:   the session was reaped/ended (idle) → revive the SAME row, `--resume`ing the claude
   *     transcript, seeded with the message. Still one row per thread; context preserved.
   *   - **none**:      nothing resumable is bound (the first message in a thread) → the caller falls through
   *     to the normal fireSlack path (fresh spawn / router).
   * The socket posts no ack — the agent's own `slack_reply` is the feedback.
   *
   * `botThread` marks the one case where that does not hold: the thread is one the run OPENED with
   * `slack_send` (a cron report), so it was never launched with `slack_reply`. Typed in bare, such a
   * reply is indistinguishable from an operator at the keyboard — a live run answered "assign someone"
   * in its terminal, about whatever it happened to be doing, and Slack saw silence. So the message is
   * framed with who sent it, which thread, and the exact `slack_send` call that answers there, and the
   * socket posts the ack itself.
   */
  continueSlackThread(
    event: { channel: string; threadTs: string; actorLabel: string; text: string; raw: unknown; files?: { name: string; data: Buffer }[] },
    runAsMember?: string,
  ): { status: 'delivered' | 'revived' | 'none'; sessionId?: string; agent?: string; botThread?: boolean } {
    if (!event.threadTs) return { status: 'none' };
    const bound = this.tm.sessionForSlackThread(event.channel, event.threadTs);
    if (!bound || !bound.claudeSessionId) return { status: 'none' }; // unbound / unresumable → fresh spawn
    // Explicit `/other-agent …` in the thread overrides continuity → let the caller spawn it fresh.
    if (this.redirectsToOtherAgent(event.text, bound.agent)) return { status: 'none' };
    // Continuation identity is whoever sent THIS follow-up (accountable human for this turn), falling back
    // to the original run-as when the sender is unmapped.
    const runAs = runAsMember ?? bound.runAs;
    // The delivered message goes straight into a live TUI — strip a leading `/agent` (a re-mention) so
    // claude doesn't see it as a slash command, and drop mention tokens.
    // Files land in the agent's folder BEFORE the message is typed in, so the path the message names is
    // already readable by the time the agent acts on it.
    const staged = this.tm.stageInboundFiles(bound.sessionId, event.files ?? []);
    const said = this.stripChatPrefix(event.text) + (staged.length ? `\n(attached: ${staged.join(', ')})` : '');
    if (!said.trim()) return { status: 'none' };
    const botThread = !this.tm.isSlackReplyTarget(bound.sessionId, event.channel, event.threadTs);
    const msg = botThread ? slackBotThreadReply(event.actorLabel, event.channel, event.threadTs, said) : said;
    const emit = (mode: 'delivered' | 'revived') => this.os.audit.append({
      ts: Date.now(), runId: bound.sessionId, tenant: this.os.tenant,
      principal: runAs ? `member:${runAs}` : 'chat', type: 'chat.continued',
      data: { mode, agent: bound.agent, session: bound.sessionId, channel: event.channel, thread: event.threadTs, runAs: runAs ?? null, files: staged.length || null, ...(botThread ? { botThread: true } : {}) },
    });
    const out = { sessionId: bound.sessionId, agent: bound.agent, botThread };
    // Warm path: live resident session → deliver by typing into it.
    if (this.tm.deliverToResident(bound.sessionId, msg)) { emit('delivered'); return { status: 'delivered', ...out }; }
    // Cold path: reaped/ended → revive the SAME row (resume transcript, seeded with the message).
    if (this.tm.reviveResident(bound.sessionId, msg, runAs)) { emit('revived'); return { status: 'revived', ...out }; }
    return { status: 'none' };
  }

  /**
   * DM continuity: a reply to a DM the OS sent someone ABOUT a run goes back INTO that run. The
   * thread-continuity engine ({@link continueSlackThread}) keyed on channel+thread; in a DM there is no
   * thread, so the `session_dms` binding written when we pinged them is the key.
   *
   * This closes the last one-way notification channel. `ask_human` and approvals were already answerable
   * from the DM (`answerQuestionFromChat` / `decideApprovalFromChat`), but every OTHER push — an agent's
   * `notify`, "your run finished / crashed" — left the human pinged with nowhere to reply: their answer
   * either vanished or, worse, spawned a FRESH session that knew nothing about the run that asked. Same
   * three outcomes as its sibling:
   *   - **delivered**: the session is live → type the message straight into the running claude.
   *   - **revived**:   reaped/ended → revive the SAME row, `--resume`ing the transcript, seeded with it.
   *   - **none**:      nothing bound / stale / unresumable / an explicit `/other-agent` redirect → the
   *     caller falls through to the approval, question and router paths exactly as before.
   * The caller acks on success: unlike a thread (where the agent's own `slack_reply` is the visible
   * feedback) a console-spawned run has no chat egress until it relaunches, so silence would read as the
   * reply being swallowed all over again.
   */
  continueSessionDm(
    provider: 'slack' | 'discord' | 'telegram',
    externalId: string,
    event: { actorLabel: string; text: string; channel: string },
    runAsMember?: string,
    /** The run the replied-to message was about (see {@link dmReplyTarget}). Given, it IS the target —
     *  no newest-binding guess, no staleness window. */
    onlySession?: string,
  ): { status: 'delivered' | 'revived' | 'none' | 'fresh'; sessionId?: string; agent?: string; notice?: string; fresh?: FreshStart } {
    const bound: { sessionId: string; agent: string; runAs?: string; claudeSessionId?: string; boundAt?: number } | undefined = onlySession
      ? this.tm.sessionForDmReply(provider, externalId, onlySession)
      : this.tm.sessionForDm(provider, externalId);
    if (!bound || !bound.claudeSessionId) return { status: 'none' };
    // An explicit `/other-agent …` is the human starting something else, not continuing this — let the
    // router have it (same override thread continuity honours).
    if (this.redirectsToOtherAgent(event.text, bound.agent)) return { status: 'none' };
    const runAs = runAsMember ?? bound.runAs;
    const msg = this.stripChatPrefix(event.text);
    if (!msg) return { status: 'none' };
    // Is this still the same conversation? Skipped for a reply that POINTED at the run (`onlySession`) —
    // the human named it, there is nothing to judge. See src/edge/chat-continuity.ts.
    const key = this.chatConvKey(provider, externalId, event.channel);
    const judged = onlySession ? undefined : this.judgeContinuity(provider, key, bound.sessionId, bound.boundAt);
    if (judged?.verdict === 'fresh') return { status: 'fresh', agent: bound.agent, fresh: this.freshFrom(bound.sessionId, bound.agent, msg, judged) };
    const notice = judged?.verdict === 'nudge' ? nudgeNotice(provider, bound.agent, judged.title, judged.quietMs) : undefined;
    const emit = (mode: 'delivered' | 'revived') => {
      // This run is now the DM's live conversation: re-arm its binding, and remember the exchange (with
      // the `new` escape when we just told the human we were continuing).
      this.tm.touchSessionDm(bound.sessionId, provider, externalId);
      this.noteExchange(provider, key, { sessionId: bound.sessionId, text: msg, offer: notice ? 'new' : '' });
      this.os.audit.append({
        ts: Date.now(), runId: bound.sessionId, tenant: this.os.tenant,
        principal: runAs ? `member:${runAs}` : 'chat', type: 'chat.continued',
        data: { mode, via: 'dm', platform: provider, agent: bound.agent, session: bound.sessionId, runAs: runAs ?? null, ...(notice ? { nudged: true } : {}) },
      });
    };
    // Point the run's chat egress at this DM so its answer lands where the human is talking (no-op if it
    // already replies somewhere). Warm path: bind after the fact — the mirror reads the binding at send
    // time. Cold path: bind BEFORE the revive, because `reviveResident` derives the session's
    // `slack_reply`/`discord_reply` env flags from exactly these tables, and env can't be changed after
    // launch. Only a run we actually continue gets bound.
    if (this.tm.deliverToResident(bound.sessionId, msg)) {
      this.tm.bindReplyChannel(bound.sessionId, provider, event.channel);
      emit('delivered');
      return { status: 'delivered', sessionId: bound.sessionId, agent: bound.agent, notice };
    }
    this.tm.bindReplyChannel(bound.sessionId, provider, event.channel);
    if (this.tm.reviveResident(bound.sessionId, msg, runAs)) { emit('revived'); return { status: 'revived', sessionId: bound.sessionId, agent: bound.agent, notice }; }
    return { status: 'none' };
  }

  // ── chat continuity (continue / nudge / start fresh) ─────────────────────────────
  // The rule and its rationale live in src/edge/chat-continuity.ts; this is its state + plumbing.

  /** One key per chat CONVERSATION. A Telegram chat is one conversation whoever speaks in it (and a
   *  private chat's id IS the user id); a Slack/Discord DM is keyed by the person. */
  chatConvKey(provider: 'slack' | 'discord' | 'telegram', externalId: string, chat?: string, topic?: string): string {
    return provider === 'telegram' ? `chat:${chat || externalId}:${topic || ''}` : `dm:${externalId}`;
  }

  private convo(provider: string, key: string) {
    return this.os.db
      .prepare('SELECT session_id AS sessionId, prev_session_id AS prev, last_text AS text, offer, offer_at AS offerAt, last_at AS lastAt FROM chat_convos WHERE provider = ? AND conv_key = ?')
      .get<{ sessionId: string | null; prev: string | null; text: string | null; offer: string | null; offerAt: number | null; lastAt: number }>(provider, key);
  }

  private noteExchange(provider: string, key: string, c: { sessionId: string; text: string; offer: 'new' | 'continue' | ''; prev?: string }): void {
    const now = Date.now();
    try {
      this.os.db
        .prepare('INSERT OR REPLACE INTO chat_convos (provider, conv_key, session_id, prev_session_id, last_text, offer, offer_at, last_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(provider, key, c.sessionId, c.prev ?? null, c.text.slice(0, 8000), c.offer, now, now);
    } catch { /* best-effort: never lose a message over the bookkeeping */ }
  }

  /** The verdict for continuing `sessionId` with a plain message now. Quiet time runs from the LATEST of:
   *  the last human message in this conversation, the run's last turn-end, and `anchor` (when we last
   *  pinged the person about the run). */
  private judgeContinuity(provider: string, key: string, sessionId: string, anchor = 0) {
    const f = this.tm.continuityFacts(sessionId);
    if (!f) return undefined;
    const quietMs = Math.max(0, Date.now() - Math.max(anchor, f.lastActivity, this.convo(provider, key)?.lastAt ?? 0));
    return { verdict: continuityVerdict({ working: f.working, done: f.done, quietMs }, this.os.settings.chatContinuity()), quietMs, done: f.done, title: f.title, summary: f.summary };
  }

  private freshFrom(prev: string, agent: string, text: string, j: { quietMs: number; done: boolean; title: string; summary?: string }): FreshStart {
    return { prev, agent, text, preface: freshPreface({ sessionId: prev, title: j.title, summary: j.summary, quietMs: j.quietMs, done: j.done }), back: { title: j.title, quietMs: j.quietMs, done: j.done } };
  }

  /**
   * A fresh start was spawned: make the new run this conversation's current one and return what to tell
   * the human. `dm` (the person, on a DM) binds the run so their next plain message continues IT — without
   * that the old run would still be "the newest thing we pinged you about" and every message would start
   * fresh again.
   */
  startedFresh(provider: 'slack' | 'discord' | 'telegram', key: string, fresh: FreshStart, sessionId: string, agent: string, dm?: { externalId: string; memberId?: string }): string {
    if (dm?.externalId) this.tm.bindSessionDm(sessionId, provider, dm.externalId, dm.memberId);
    this.noteExchange(provider, key, { sessionId, text: fresh.text, offer: fresh.back ? 'continue' : '', prev: fresh.prev });
    this.os.audit.append({
      ts: Date.now(), runId: sessionId, tenant: this.os.tenant, principal: dm?.memberId ? `member:${dm.memberId}` : 'chat',
      type: 'chat.fresh', data: { platform: provider, agent, replaced: fresh.prev, by: fresh.back ? 'rule' : 'human', quietMs: fresh.back?.quietMs ?? null, done: fresh.back?.done ?? null },
    });
    return freshNotice(provider, agent, fresh.back);
  }

  /**
   * `new` / `continue` typed as a whole message. Returns null when it is not one of those words, or when
   * there is nothing for it to act on (the word then routes as ordinary text):
   *  - `continue` while a fresh start's offer is live → the original message goes to the run that was
   *    replaced, and the fresh run is stopped (`handled`);
   *  - `new` while a nudge's offer is live → the continued run's turn is interrupted and the original
   *    message starts a fresh run with the same agent (`fresh`, the socket spawns it);
   *  - `new` otherwise → the conversation is reset so the NEXT message starts fresh (`handled`).
   */
  continuityCommand(
    provider: 'slack' | 'discord' | 'telegram',
    key: string,
    text: string,
    who: { externalId: string; channel: string; topic?: string; runAs?: string },
  ): { kind: 'handled'; text: string; sessionId?: string } | { kind: 'fresh'; fresh: FreshStart } | null {
    const cmd = parseContinuityCommand(text);
    if (!cmd) return null;
    const conv = this.convo(provider, key);
    const offer = conv?.offer && conv.offerAt && Date.now() - conv.offerAt < OFFER_TTL_MS ? conv.offer : '';
    if (cmd === 'continue') {
      if (offer !== 'continue' || !conv?.prev || !conv.sessionId || !conv.text) return null;
      const prev = this.tm.continuityFacts(conv.prev);
      if (!prev) return null;
      let ok = this.tm.deliverToResident(conv.prev, conv.text);
      if (!ok) { this.tm.bindReplyChannel(conv.prev, provider, who.channel); ok = this.tm.reviveResident(conv.prev, conv.text, who.runAs); }
      if (!ok) {
        this.noteExchange(provider, key, { sessionId: conv.sessionId, text: conv.text, offer: '' });
        return { kind: 'handled', text: `I couldn't reopen that conversation — staying with the new one.` };
      }
      try { this.tm.stopSession(conv.sessionId, 'chat', 'the human chose to continue the previous conversation'); } catch { /* going away regardless */ }
      this.tm.unbindChat(conv.sessionId, provider);
      this.tm.touchSessionDm(conv.prev, provider, who.externalId);
      this.noteExchange(provider, key, { sessionId: conv.prev, text: conv.text, offer: '' });
      this.os.audit.append({ ts: Date.now(), runId: conv.prev, tenant: this.os.tenant, principal: who.runAs ? `member:${who.runAs}` : 'chat', type: 'chat.continued', data: { mode: 'reopened', platform: provider, agent: prev.agent, session: conv.prev, dropped: conv.sessionId } });
      return { kind: 'handled', text: backNotice(provider, prev.agent, prev.title), sessionId: conv.prev };
    }
    if (offer === 'new' && conv?.sessionId && conv.text) {
      const cur = this.tm.continuityFacts(conv.sessionId);
      if (cur) {
        // The message already reached the continued run; stop that turn so it isn't acted on twice.
        try { this.tm.interruptTurn(conv.sessionId, 'chat'); } catch { /* best-effort */ }
        return { kind: 'fresh', fresh: { prev: conv.sessionId, agent: cur.agent, text: conv.text, preface: freshPreface({ sessionId: conv.sessionId, title: cur.title, summary: cur.summary, quietMs: 0, done: cur.done }) } };
      }
    }
    // A bare `new` with no offer pending: end the conversation, so the next message starts fresh.
    if (provider === 'telegram') {
      const r = this.resetTelegramChat(who.channel, who.topic || '');
      const cleared = this.tm.clearSessionDms(provider, who.externalId);
      if (!r.closed && !cleared) return null;
    } else if (!this.tm.clearSessionDms(provider, who.externalId)) return null;
    this.os.db.prepare('DELETE FROM chat_convos WHERE provider = ? AND conv_key = ?').run(provider, key);
    return { kind: 'handled', text: `🆕 Fresh start — send your next request.` };
  }

  /**
   * Discord thread continuity — the exact analogue of {@link continueSlackThread}. A message inside a
   * guild thread already bound to a session CONTINUES that conversation (deliver into the live claude, or
   * revive the row) instead of hitting the `/agent` router with a fresh spawn. Keyed on the thread's
   * channel id (the socket binds the session to the thread it branched at spawn). `none` → nothing
   * resumable is bound → the caller falls through to a fresh spawn. The socket posts no ack; the agent's
   * own `discord_reply` is the feedback.
   */
  continueDiscordThread(
    event: { channel: string; actorLabel: string; text: string; raw: unknown; replyToId?: string; files?: { name: string; data: Buffer }[] },
    runAsMember?: string,
  ): { status: 'delivered' | 'revived' | 'none'; sessionId?: string } {
    // Two keys, in specificity order. The channel binding covers a branched thread; the reply reference
    // covers a plain channel post an agent made proactively, where there is no thread to bind and
    // binding the whole channel would drag every unrelated message into the run.
    const bound = this.tm.sessionForDiscordThread(event.channel)
      ?? this.tm.sessionForDiscordMessage(event.channel, event.replyToId || '');
    if (!bound || !bound.claudeSessionId) return { status: 'none' }; // unbound / unresumable → fresh spawn
    // Explicit `/other-agent …` in the thread overrides continuity → let the caller spawn it fresh.
    if (this.redirectsToOtherAgent(event.text, bound.agent)) return { status: 'none' };
    const runAs = runAsMember ?? bound.runAs;
    // Files land in the agent's folder BEFORE the message is typed in, so the path it names is readable
    // by the time the agent acts on it.
    const staged = this.tm.stageInboundFiles(bound.sessionId, event.files ?? []);
    const msg = this.stripChatPrefix(event.text) + (staged.length ? `\n(attached: ${staged.join(', ')})` : '');
    if (!msg.trim()) return { status: 'none' };
    const emit = (mode: 'delivered' | 'revived') => this.os.audit.append({
      ts: Date.now(), runId: bound.sessionId, tenant: this.os.tenant,
      principal: runAs ? `member:${runAs}` : 'chat', type: 'chat.continued',
      data: { mode, platform: 'discord', agent: bound.agent, session: bound.sessionId, channel: event.channel, runAs: runAs ?? null, files: staged.length || null },
    });
    // Warm path: live resident session → deliver by typing into it.
    if (this.tm.deliverToResident(bound.sessionId, msg)) { emit('delivered'); return { status: 'delivered', sessionId: bound.sessionId }; }
    // Cold path: reaped/ended → revive the SAME row (resume transcript, seeded with the message).
    if (this.tm.reviveResident(bound.sessionId, msg, runAs)) { emit('revived'); return { status: 'revived', sessionId: bound.sessionId }; }
    return { status: 'none' };
  }

  /**
   * Inbound native ClickUp comment (webhook; a `/agentname` comment was posted on a task). ClickUp's
   * Automation webhook carries NO comment text, so the caller (the `/hooks/clickup` route) fetches the
   * latest comment via the API and passes it here. The webhook-source analogue of {@link fireSlack}: fire
   * every enabled `clickup` automation whose `filter` matches the task id ('' / '*' = any), else the shared
   * `/agentname` chat front door (so any agent is reachable — `/ceoagent <request>` — with no per-agent
   * automation). `runAsMember` (the commenter's email → member, resolved upstream) runs the session AS that
   * member; absent → the company identity. Event-driven, so no pile-up guard. Returns sessions started.
   */
  async fireClickup(
    event: { taskId: string; commentId: string; text: string; taskUrl: string; actorLabel: string; raw: unknown; files?: { name: string; data: Buffer }[] },
    runAsMember?: string,
  ): Promise<{ fired: number; sessions: string[]; agents: string[]; reply?: string }> {
    const sessions: string[] = [];
    const agents: string[] = [];
    const bind = { taskId: event.taskId, commentId: event.commentId };
    const extra =
      `Triggered from ClickUp by ${event.actorLabel} on task ${event.taskId} (${event.taskUrl}).\n` +
      `Comment (the user's request):\n${event.text}\n` +
      attachmentNote(event.files) + `\n` +
      `Do this IN ORDER:\n` +
      `1. FIRST fetch the FULL task details for context — the ClickUp task DESCRIPTION holds the real ` +
      `content (customer email / "Cx:" fields, issue details, links, stack traces), not just this comment. ` +
      `Use your ClickUp tooling / the ClickUp API on task ${event.taskId}.\n` +
      `2. Do the work the comment asks, honouring your CLAUDE.md workflow + all guardrails.\n` +
      `3. Post your result back by calling the \`clickup_reply\` tool — it comments on THIS exact task ` +
      `(you don't pass a task id). ClickUp comments are plain text (no markdown). Keep it concise.\n` +
      `This task already exists and IS your tracking task — comment on it; do NOT create a new/duplicate task.\n\n` +
      `Event payload:\n${JSON.stringify(event.raw, null, 2).slice(0, MAX_PAYLOAD_CHARS)}`;
    for (const a of this.list()) {
      if (!a.enabled || a.type !== 'clickup') continue;
      const f = (a.filter || '').trim().toLowerCase();
      if (f && f !== '*' && f !== event.taskId.toLowerCase()) continue;
      const r = this.fire(a, { guard: false, extra, runAs: runAsMember, clickup: bind });
      if (r.ok) { sessions.push(r.sessionId); agents.push(a.agentId); }
    }
    // No specific automation matched → the shared chat front door (explicit `/name` / auto-route / help).
    let reply: string | undefined;
    if (sessions.length === 0) {
      const r = await this.routeUnmatched({ key: `clickup:${event.taskId}`, text: event.text, extra, runAs: runAsMember, clickup: bind });
      sessions.push(...r.sessions);
      agents.push(...r.agents);
      reply = r.reply;
    }
    return { fired: sessions.length, sessions, agents, reply };
  }

  /**
   * `/agentric` helper commands (`agentric-commands.ts`) — answered by the server itself: no agent run, no
   * quota. Returns the reply to post, or null when the message isn't a helper command, in which case the
   * caller routes it exactly as before. `ticketTask` is a ClickUp ticket's linked task — the default target
   * of done/reopen/status there. `bodyOnly`: `text` has already had `/agentric` stripped (the ClickUp path).
   */
  agentricCommand(text: string, surface: AgentricSurface, member?: string, opts: { ticketTask?: Task | null; bodyOnly?: boolean } = {}): string | null {
    const body = opts.bodyOnly ? text : agentricBody(text);
    if (body === null) return null;
    const cmd = parseAgentricCommand(body, surface);
    if (!cmd) return null;
    const reply = this.runAgentricCommand(cmd, surface, member, opts.ticketTask ?? undefined);
    this.os.audit.append({
      ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: member ? `member:${member}` : surface,
      type: 'chat.command', data: { surface, verb: cmd.verb, id: 'id' in cmd ? cmd.id ?? null : null, member: member ?? null },
    });
    return reply;
  }

  private runAgentricCommand(cmd: AgentricCommand, surface: AgentricSurface, member: string | undefined, ticketTask?: Task): string {
    const platform = surface === 'clickup' ? 'ClickUp' : surface[0].toUpperCase() + surface.slice(1);
    if (cmd.verb === 'help') return agentricHelp(surface);
    if (cmd.verb === 'unsupported') return `"/agentric ${cmd.what}" works from Slack or Discord. On a ClickUp ticket, the ticket's own Agentric task is the one you're working.\n\n${agentricHelp('clickup')}`;
    // Every other verb reads or changes the shared board, so it needs to know WHO is asking. The chat router
    // lets an unmapped sender reach an agent under the company identity; closing a task as "somebody on
    // Slack" is a different thing, so here an unresolved sender gets the fix instead of an anonymous edit.
    if (!member) {
      return `I can't tell who you are on ${platform}, so I can't work tasks for you. Ask an admin to link your ${platform} account to your member on the Agentric Team page` +
        (surface === 'clickup' ? ' (ClickUp matches you by email).' : '.');
    }
    const link = (t: Task) => (this.tm.consoleOrigin ? consolePage(this.tm.consoleOrigin, 'tasks', t.id) : t.id);
    const who = (id?: string) => (!id ? 'unassigned' : id.startsWith('agent:') ? id.slice('agent:'.length) : this.os.team.getMember(id)?.name || id);
    const name = this.os.team.getMember(member)?.name || member;

    if (cmd.verb === 'tasks') {
      const statuses = cmd.scope === 'open' ? (['todo', 'doing', 'blocked'] as const)
        : cmd.scope === 'done' ? (['done', 'cancelled'] as const)
        : (['todo', 'doing', 'blocked', 'done', 'cancelled'] as const);
      const SHOW = 10;
      const rows = this.os.tasks.forMember(this.os.tenant, member, statuses, SHOW + 1);
      if (!rows.length) return cmd.scope === 'done' ? 'None of your tasks are finished yet.' : 'Nothing open for you. Create one with /agentric task new <title>.';
      const more = rows.length > SHOW ? `\n…and more on the board: ${this.tm.consoleOrigin ? consolePage(this.tm.consoleOrigin, 'tasks') : '#/tasks'}` : '';
      const label = cmd.scope === 'all' ? 'Your tasks' : `Your ${cmd.scope} tasks`;
      return `${label}:\n` + rows.slice(0, SHOW).map((t) => `• ${t.title} — ${t.status} · ${who(t.assignee)} · ${t.id}\n  ${link(t)}`).join('\n') + more;
    }

    if (cmd.verb === 'new') {
      if (!cmd.title) return 'Usage: /agentric task new <title> [@agent]';
      let agentId: string | undefined;
      let note = '';
      if (cmd.agent) {
        // Same bar as the chat router: a user-facing coding agent that's open to chat.
        const a = this.os.agents.get(cmd.agent);
        if (a && isCodingRuntime(a.runtime) && a.category !== 'System' && a.chatReachable !== false) agentId = a.id;
        else note = `\n(no agent "${cmd.agent}" I can hand this to, so it's unassigned)`;
      }
      const t = this.os.tasks.create({
        tenant: this.os.tenant, title: cmd.title, owner: member, createdBy: member,
        assignee: agentId ? `agent:${agentId}` : undefined, autoDispatch: !!agentId,
      });
      this.os.audit.append({ ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: `member:${member}`, type: 'task.created', data: { id: t.id, title: t.title, assignee: t.assignee ?? null, via: surface } });
      let started = '';
      if (agentId) {
        const d = this.dispatchTask(t.id, { guard: true, by: member });
        started = d.ok ? `\n${agentId} is on it.` : `\n${agentId} will pick it up when it can (${d.reason}).`;
      }
      return `Created: ${t.title} (${t.id})\n${link(t)}${started}${note}`;
    }

    if (cmd.verb === 'say') {
      const t = this.os.tasks.get(cmd.id);
      if (!t) return `No task ${cmd.id}. Find ids with /agentric tasks.`;
      const r = this.postTaskDiscussion({ taskId: t.id, author: member, body: cmd.text, runAs: member });
      if (!r.ok) return `Couldn't add that: ${r.error}`;
      const d = r.delivery;
      const reached = d && 'agent' in d && d.agent && (d.status === 'delivered' || d.status === 'answered') ? ` — ${d.agent} is working it and has your message` : '';
      return `Added to ${t.title}${reached}\n${link(t)}`;
    }

    // done | reopen | status
    const t = cmd.id ? this.os.tasks.get(cmd.id) : ticketTask;
    if (!t) {
      if (cmd.id) return `No task ${cmd.id}. Find ids with /agentric tasks.`;
      return surface === 'clickup'
        ? 'This ticket has no Agentric task yet. /agentric <text> creates one.'
        : `Which task? /agentric ${cmd.verb} <task id>. Find ids with /agentric tasks.`;
    }
    if (cmd.verb === 'status') {
      const last = this.os.tasks.latestNote(t.id);
      const clip = last && last.length > 280 ? last.slice(0, 279) + '…' : last;
      return `${t.title}\n${t.status} · ${who(t.assignee)} · updated ${agoLabel(t.updatedAt)}` + (clip ? `\nLatest note: ${clip}` : '') + `\n${link(t)}`;
    }
    if (cmd.verb === 'done') {
      if (t.status === 'done') return `Already done: ${t.title}\n${link(t)}`;
      this.os.tasks.update(t.id, { status: 'done', note: `closed from ${platform} by ${name}`, by: member });
      return `Closed: ${t.title}\n${link(t)}`;
    }
    if (t.status !== 'done' && t.status !== 'cancelled') return `Not closed — it's ${t.status}: ${t.title}\n${link(t)}`;
    this.os.tasks.update(t.id, { status: 'todo', note: `reopened from ${platform} by ${name}`, by: member });
    return `Reopened: ${t.title}\n${link(t)}`;
  }

  /**
   * The `/agentric` ClickUp bridge — one ClickUp ticket, one Agentric task (`docs/clickup-task-bridge-plan.md`).
   *
   * Find-or-create the task keyed `clickup:<ticket id>` (the partial unique index on `tasks.external_key`
   * turns a racing duplicate webhook into a re-read, never a second task), then:
   * - `/agentric <text>` → `<text>` lands in the task's Discussion through {@link postTaskDiscussion}, so it
   *   also reaches the run working the task and fans out any `@mentions` — exactly as if typed in the room;
   * - `/agentric <agent> <request>` → records the request, reopens a closed task (the "rework it" case),
   *   and puts `<agent>` on it: continuing its own run when it already owns the task, else assigning and
   *   dispatching a run bound to the ticket so it answers there with `clickup_reply`.
   *
   * A plain `/agentric <text>` deliberately dispatches nothing: a ticket comment should not spend a run
   * unless someone named who does the work. Task edits are auto-apply + audited, as on every other path;
   * a dispatched run's effects still pass the gateway. Audited `clickup.task.linked` / `.discussed`.
   */
  linkClickupTicket(input: {
    ticketId: string;
    commentId: string;
    /** The comment with `/agentric` already stripped. */
    text: string;
    ticket: { customId?: string; name?: string; description?: string; url: string } | null;
    member?: string;
    actorLabel: string;
    files?: { name: string; data: Buffer }[];
  }): { task: Task; created: boolean; agent?: string; status: 'linked' | 'discussed' | 'delivered' | 'revived' | 'spawned' | 'dispatched' | 'refused'; sessionId?: string; reason?: string } {
    const key = `clickup:${input.ticketId}`;
    const author = input.member ?? 'clickup';
    let task = this.os.tasks.byExternalKey(this.os.tenant, key);
    let created = false;
    if (!task) {
      const ref = input.ticket?.customId || input.ticketId;
      const name = input.ticket?.name?.trim() || 'ClickUp ticket';
      const url = input.ticket?.url || `https://app.clickup.com/t/${encodeURIComponent(input.ticketId)}`;
      try {
        task = this.os.tasks.create({
          tenant: this.os.tenant,
          title: `#${ref} ${name}`,
          body: `ClickUp: ${url}\n\n${input.ticket?.description || '(no description on the ticket)'}`,
          owner: input.member,
          labels: ['clickup'],
          createdBy: author,
          externalKey: key,
        });
        created = true;
      } catch (e) {
        // Lost the race to a duplicate webhook for the same ticket — the winner's row is the task.
        task = this.os.tasks.byExternalKey(this.os.tenant, key);
        if (!task) throw e;
      }
      this.os.audit.append({ ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: input.member ? `member:${input.member}` : 'clickup', type: 'clickup.task.linked', data: { task: task.id, ticket: input.ticketId, created } });
    }
    for (const f of input.files ?? []) this.os.tasks.attachBytes({ taskId: task.id, filename: f.name, bytes: f.data, uploadedBy: author });

    // `/agentric <agent> …` — only a real, user-facing coding agent counts; any other first word is text.
    const head = input.text.trim().match(/^([A-Za-z0-9][\w-]*)\b\s*([\s\S]*)$/);
    const named = head ? this.os.agents.get(head[1]) : undefined;
    const agentId = named && isCodingRuntime(named.runtime) && named.category !== 'System' && named.chatReachable !== false ? named.id : undefined;
    const request = (agentId ? head![2] : input.text).trim();
    const discussed = () => this.os.audit.append({ ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: input.member ? `member:${input.member}` : 'clickup', type: 'clickup.task.discussed', data: { task: task!.id, ticket: input.ticketId, agent: agentId ?? null, chars: request.length } });

    if (!agentId) {
      if (!request) return { task, created, status: 'linked' };
      this.postTaskDiscussion({ taskId: task.id, author, body: request, runAs: input.member });
      discussed();
      return { task, created, status: 'discussed' };
    }

    // Record the request on the task FIRST (no fan-out — the named agent is routed explicitly below, and a
    // discussion delivery could otherwise type it into a DIFFERENT agent's live pane).
    if (request) { this.tm.postTaskMessage({ taskId: task.id, author, body: request }); discussed(); }
    if (task.status === 'done' || task.status === 'cancelled') {
      task = this.os.tasks.update(task.id, { status: 'todo', note: `reopened from ClickUp by ${input.actorLabel}`, by: author }) ?? task;
    }
    const ask = request || 'Pick this task up.';
    const boundAgent = task.lastSessionId ? this.tm.sessionAgent(task.lastSessionId) : undefined;
    if (boundAgent === agentId) {
      const r = this.continueTaskThread(task.id, input.actorLabel, ask, agentId, input.member ?? task.owner ?? undefined);
      if (r.status !== 'none') return { task, created, agent: agentId, status: r.status, sessionId: r.sessionId };
    }
    if (task.assignee !== `agent:${agentId}`) task = this.os.tasks.update(task.id, { assignee: `agent:${agentId}`, by: author }) ?? task;
    const d = this.dispatchTask(task.id, {
      guard: false, by: author,
      clickup: { taskId: input.ticketId, commentId: input.commentId },
      extra: `Started from ClickUp by ${input.actorLabel} on ticket ${input.ticket?.url || input.ticketId}. Their request:\n${ask}\n\n` +
        `This Agentric task IS the ticket's tracking task — do not create another. Post your result on the ticket with ` +
        `\`clickup_reply\` (plain text, concise), and close this task with task_update when the work is done.`,
    });
    if (!d.ok) return { task, created, agent: agentId, status: 'refused', reason: d.reason };
    this.tm.stageInboundFiles(d.sessionId, input.files ?? []);
    return { task, created, agent: agentId, status: 'dispatched', sessionId: d.sessionId };
  }

  /**
   * ClickUp thread continuity — the analogue of {@link continueSlackThread}, keyed on the task id (the
   * natural ClickUp "thread"). A follow-up `/agentname` comment on a task already bound to a session
   * CONTINUES that conversation (deliver into the live claude, or revive the row) instead of a fresh spawn.
   * `none` → nothing resumable is bound (the first command on the task) → the caller falls through to
   * {@link fireClickup}. The route posts no ack — the agent's own `clickup_reply` is the feedback.
   */
  continueClickupThread(
    event: { taskId: string; actorLabel: string; text: string; raw: unknown; files?: { name: string; data: Buffer }[] },
    runAsMember?: string,
  ): { status: 'delivered' | 'revived' | 'none'; sessionId?: string } {
    const bound = this.tm.sessionForClickupThread(event.taskId);
    if (!bound || !bound.claudeSessionId) return { status: 'none' }; // unbound / unresumable → fresh spawn
    // Explicit `/other-agent …` on a shared task overrides continuity → let the caller spawn it fresh.
    if (this.redirectsToOtherAgent(event.text, bound.agent)) return { status: 'none' };
    const runAs = runAsMember ?? bound.runAs;
    // Files land in the agent's folder BEFORE the comment is typed in, so the path it names is readable
    // by the time the agent acts on it.
    const staged = this.tm.stageInboundFiles(bound.sessionId, event.files ?? []);
    const msg = this.stripChatPrefix(event.text) + (staged.length ? `\n(attached: ${staged.join(', ')})` : '');
    if (!msg.trim()) return { status: 'none' };
    const emit = (mode: 'delivered' | 'revived') => this.os.audit.append({
      ts: Date.now(), runId: bound.sessionId, tenant: this.os.tenant,
      principal: runAs ? `member:${runAs}` : 'chat', type: 'chat.continued',
      data: { mode, platform: 'clickup', agent: bound.agent, session: bound.sessionId, task: event.taskId, runAs: runAs ?? null, files: staged.length || null },
    });
    // Warm path: live resident session → deliver by typing into it.
    if (this.tm.deliverToResident(bound.sessionId, msg)) { emit('delivered'); return { status: 'delivered', sessionId: bound.sessionId }; }
    // Cold path: reaped/ended → revive the SAME row (resume transcript, seeded with the comment).
    if (this.tm.reviveResident(bound.sessionId, msg, runAs)) { emit('revived'); return { status: 'revived', sessionId: bound.sessionId }; }
    return { status: 'none' };
  }

  /**
   * Inbound DM that might be answering a pending `ask_human` question: if the sender (`provider` + their
   * `externalId`) has a still-pending question we DM'd them, record the reply as its answer and return the
   * asking agent. `null` → nothing pending is bound to them, so the caller falls through to the normal chat
   * router (a DM that isn't answering a question is just a chat). The socket posts the ack.
   */
  answerQuestionFromChat(provider: 'slack' | 'discord' | 'telegram', externalId: string, text: string, only?: string): { agent: string } | null {
    return this.tm.answerQuestionFromChat(provider, externalId, text, only);
  }

  /** What the DM message a reply points at was about. Passthrough — see {@link TerminalManager.dmReplyTarget}. */
  dmReplyTarget(provider: 'slack' | 'discord' | 'telegram', externalId: string, channel: string, messageId: string) {
    return this.tm.dmReplyTarget(provider, externalId, channel, messageId);
  }

  /** Record a DM we posted + what it was about. Passthrough — see {@link TerminalManager.noteDm}. */
  noteDm(provider: 'slack' | 'discord' | 'telegram', messageId: string, externalId: string, ref?: DmRef): void {
    this.tm.noteDm(provider, messageId, externalId, ref);
  }

  /** Unblock a task from an inbound DM reply — the task-side twin of {@link answerQuestionFromChat}. The
   *  reply becomes the task's next comment and the task returns to `todo`; an auto-dispatch agent task is
   *  then kicked straight back out to a session rather than waiting on the next tick. */
  unblockTaskFromChat(provider: 'slack' | 'discord' | 'telegram', externalId: string, text: string, only?: string):
    { taskId: string; title: string; agent?: string } | null {
    const r = this.tm.unblockTaskFromChat(provider, externalId, text, only);
    if (!r) return null;
    const agentId = (r.assignee || '').startsWith('agent:') ? r.assignee!.slice('agent:'.length) : '';
    // Guarded: if a session is somehow still live on this task, don't stack a second one on it.
    if (agentId) this.dispatchTask(r.taskId, { guard: true, by: r.by });
    return { taskId: r.taskId, title: r.title, ...(agentId ? { agent: agentId } : {}) };
  }

  /**
   * Inbound DM that might be resolving a pending approval: if the sender has a still-pending approval we
   * DM'd them, read the reply as an approve/deny and settle the gate. The approval-side twin of
   * {@link answerQuestionFromChat}. `null` → nothing bound (fall through to the question/chat router);
   * `unclear`/`forbidden` → bound but the socket should nudge instead of falling through. The socket posts
   * the ack. See {@link TerminalManager.decideApprovalFromChat}.
   */
  decideApprovalFromChat(provider: 'slack' | 'discord' | 'telegram', externalId: string, text: string, only?: string) {
    return this.tm.decideApprovalFromChat(provider, externalId, text, only);
  }

  /** Strip a leading `/agent` router prefix (only when it names a known agent) and any `<@…>` mention
   *  tokens from a follow-up before it's typed into a live claude — so a re-mention doesn't land as a
   *  slash command. Returns the cleaned message (never undefined). */
  private stripChatPrefix(text: string): string {
    const t = this.normalizeChatCommand((text || '').replace(/<@[^>]+>/g, '')).trim();
    const m = t.match(/^\/([A-Za-z0-9][\w-]*)\s+([\s\S]*)$/);
    if (m && this.os.agents.has(m[1])) return m[2].trim();
    return t;
  }

  /** True when a follow-up explicitly addresses a DIFFERENT known agent than the one bound to this
   *  thread — a deliberate hand-off. Continuity must then DECLINE so the caller spawns the named agent
   *  fresh, rather than delivering "/other-agent …" into the wrong live session. Critical in ClickUp's
   *  SHARED comment space, where `/infra-ops …` and `/migration-ops …` land on the same task; a plain
   *  follow-up (no `/agent` prefix, or one naming the SAME agent / a non-agent slash) still continues. */
  private redirectsToOtherAgent(text: string, boundAgent: string): boolean {
    const m = this.normalizeChatCommand((text || '').replace(/<@[^>]+>/g, '')).trim().match(/^\/([A-Za-z0-9][\w-]*)\b/);
    return !!m && m[1] !== boundAgent && this.os.agents.has(m[1]);
  }

  /**
   * Inbound native Discord message (Gateway; the bot was @-mentioned or DMed). The exact analogue of
   * `fireSlack`: fire every enabled `discord` automation whose `filter` matches the event type or
   * channel ('' / '*' = any). `runAsMember` runs the session AS that member; absent → the company
   * identity (the current default for Discord — see DiscordSocket.resolveMember). No pile-up guard.
   */
  async fireDiscord(
    event: { eventType: string; channel: string; messageId: string; user: string; actorLabel: string; text: string; raw: unknown; files?: { name: string; data: Buffer }[] },
    runAsMember?: string,
    opts: { fallbackAgent?: string; preface?: string } = {},
  ): Promise<{ fired: number; sessions: string[]; agents: string[]; reply?: string }> {
    const sessions: string[] = [];
    const agents: string[] = [];
    const command = this.agentricCommand(event.text, 'discord', runAsMember);
    if (command !== null) return { fired: 0, sessions, agents, reply: command };
    const extra = (opts.preface ?? '') +
      `Triggered from Discord by ${event.actorLabel} (${event.eventType}) in channel ${event.channel}.\n` +
      `Message:\n${event.text}\n` +
      attachmentNote(event.files) + `\n` +
      `When you're done, call the \`discord_reply\` tool with your answer — it posts back to this exact ` +
      `Discord channel as a reply (you don't need a channel id). Keep it concise. \`discord_react\` marks ` +
      `the message that triggered you (e.g. 👀 while working, ✅ when done).\n\n` +
      `Event payload:\n${JSON.stringify(event.raw, null, 2).slice(0, MAX_PAYLOAD_CHARS)}`;
    for (const a of this.list()) {
      if (!a.enabled || a.type !== 'discord') continue;
      const f = (a.filter || '').trim().toLowerCase();
      if (f && f !== '*' && f !== event.eventType.toLowerCase() && f !== event.channel.toLowerCase()) continue;
      const r = this.fire(a, { guard: false, extra, runAs: runAsMember, discord: { channel: event.channel, messageId: event.messageId } });
      if (r.ok) { sessions.push(r.sessionId); agents.push(a.agentId); }
    }
    // No specific automation matched → the shared chat front door (auto-route / disambiguate / help).
    // See fireSlack. Discord threads are keyed by channel id (the socket binds the branched thread).
    let reply: string | undefined;
    if (sessions.length === 0) {
      const r = await this.routeUnmatched({
        key: `discord:${event.channel}`,
        text: event.text,
        extra,
        runAs: runAsMember,
        fallbackAgent: opts.fallbackAgent,
        discord: { channel: event.channel, messageId: event.messageId },
      });
      sessions.push(...r.sessions);
      agents.push(...r.agents);
      reply = r.reply;
    }
    return { fired: sessions.length, sessions, agents, reply };
  }

  /**
   * Inbound native Telegram message (long poll; the bot was @-mentioned / commanded in a group or sent a
   * private-chat message). The exact analogue of {@link fireDiscord}: fire every enabled `telegram`
   * automation whose `filter` matches the event type or chat id ('' / '*' = any). `runAsMember` runs the
   * session AS that member (Telegram user id → member via the identity map); absent → the company identity.
   * No pile-up guard. Telegram bots can't branch a thread off a message, so the run is bound to the chat
   * (+ forum topic) and replies land there as a reply to the triggering message.
   */
  async fireTelegram(
    event: { eventType: string; chat: string; messageThreadId: string; messageId: string; user: string; actorLabel: string; text: string; raw: unknown; files?: { name: string; data: Buffer }[]; chatTitle?: string },
    runAsMember?: string,
    opts: { fallbackAgent?: string; preface?: string; channelWatch?: boolean; router?: boolean; bot?: string; botLabel?: string } = {},
  ): Promise<{ fired: number; sessions: string[]; agents: string[]; reply?: string; dropped?: string }> {
    const sessions: string[] = [];
    const agents: string[] = [];
    let dropped: string | undefined;
    // Helper commands answer on behalf of the bot — never on a watch, which exists to wake one automation.
    if (!opts.channelWatch) {
      const command = this.agentricCommand(event.text, 'telegram', runAsMember);
      if (command !== null) return { fired: 0, sessions, agents, reply: command };
    }
    const bind = { chat: event.chat, messageThreadId: event.messageThreadId, messageId: event.messageId, bot: opts.bot || '' };
    // What `when`/`unless` read: the raw Telegram message, with `text` = the mention-stripped body the
    // agent is given (a photo's caption included) and `actor` = the resolved sender — same shape as Slack.
    const raw = event.raw && typeof event.raw === 'object' ? (event.raw as Record<string, unknown>) : {};
    const body = { ...raw, text: event.text, chat: event.chat, eventType: event.eventType, actor: event.actorLabel };
    const where = event.chatTitle ? `"${event.chatTitle}" (chat ${event.chat})` : `chat ${event.chat}`;
    const as = opts.botLabel ? ` as @${opts.botLabel}` : '';
    const extra = (opts.preface ?? '') + (opts.channelWatch
      ? `A message was posted in the Telegram ${where}, which you watch. Nobody addressed you: act on it ` +
        `only if it is yours to act on, and otherwise end the run without replying.\n` +
        `From ${event.actorLabel}:\n${event.text || '(no text)'}\n` +
        attachmentNote(event.files) + `\n` +
        `To answer in the chat, call \`telegram_reply\` — it posts${as} as a reply to this message (no chat id ` +
        `needed). Further messages in this chat while you are still running are typed into this session.\n\n`
      : `Triggered from Telegram by ${event.actorLabel} (${event.eventType}) in ${where}.\n` +
        `Message:\n${event.text}\n` +
        attachmentNote(event.files) + `\n` +
        `When you're done, call the \`telegram_reply\` tool with your answer — it posts back to this exact ` +
        `Telegram chat${as} as a reply (you don't need a chat id). Keep it concise.\n\n`) +
      `Event payload:\n${JSON.stringify(event.raw, null, 2).slice(0, MAX_PAYLOAD_CHARS)}`;
    for (const a of this.list()) {
      if (!a.enabled || a.type !== 'telegram') continue;
      const scope = chatScope(a.filter);
      // A watch (unaddressed chat message, or anything an agent bot receives) wakes ONLY automations that
      // name this exact chat: a blank / `*` / event-type scope subscribed to the mention-and-DM stream of
      // the company bot, and must not start consuming every message in every group the bot sits in.
      if (opts.channelWatch && (!scope || scope === '*' || scope !== event.chat.toLowerCase())) continue;
      if (!matchesChatScope(scope, event.eventType, event.chat)) continue;
      const verdict = evaluatePredicates(a.filter, body);
      if (!verdict.ok) {
        if (!dropped && verdict.reason === 'payload') dropped = verdict.predicate;
        continue;
      }
      const r = this.fire(a, { guard: false, extra, runAs: runAsMember, telegram: bind });
      if (r.ok) { sessions.push(r.sessionId); agents.push(a.agentId); }
    }
    // No specific automation matched → the shared chat front door (auto-route / disambiguate / help).
    // Never on a watch: that message was not addressed to us. Telegram threads are keyed by chat id (+
    // forum topic); a plain follow-up continues via continueTelegramThread.
    let reply: string | undefined;
    if (sessions.length === 0 && !opts.channelWatch && opts.router !== false) {
      const r = await this.routeUnmatched({
        key: `telegram:${event.chat}:${event.messageThreadId}`,
        text: event.text,
        extra,
        runAs: runAsMember,
        fallbackAgent: opts.fallbackAgent,
        telegram: bind,
      });
      sessions.push(...r.sessions);
      agents.push(...r.agents);
      reply = r.reply;
    }
    return { fired: sessions.length, sessions, agents, reply, dropped };
  }

  /**
   * Is any enabled `telegram` automation standing watch on this chat id (its filter's scope names the
   * chat exactly)? The socket's cheap pre-check before an unaddressed group message — or anything an agent
   * bot receives — is allowed past the "not for us" drop. A tenant with no chat-scoped automation keeps
   * the old behaviour exactly.
   */
  watchesTelegramChat(chat: string): boolean {
    const want = (chat || '').trim().toLowerCase();
    if (!want) return false;
    return this.list().some((a) => a.enabled && a.type === 'telegram' && chatScope(a.filter) === want);
  }

  /**
   * First-claim-wins for a watched message. Two bots in one group (the company bot and an agent bot, both
   * with Group Privacy off) each receive every message, and Telegram's message id is per CHAT, not per bot
   * — so (chat, message id) names the same message in both pollers. Without this a watched chat with two
   * bots fires the watch twice. Bounded: the oldest claims fall off.
   */
  claimTelegramWatch(chat: string, messageId: string): boolean {
    const key = `${chat}:${messageId}`;
    if (this.telegramWatchClaims.has(key)) return false;
    this.telegramWatchClaims.add(key);
    if (this.telegramWatchClaims.size > 2000) {
      const first = this.telegramWatchClaims.values().next().value;
      if (first !== undefined) this.telegramWatchClaims.delete(first);
    }
    return true;
  }
  private readonly telegramWatchClaims = new Set<string>();

  /**
   * Telegram thread continuity — the analogue of {@link continueDiscordThread}, keyed on the chat id (+
   * forum topic id). A follow-up message in a group chat already bound to a session CONTINUES that
   * conversation (deliver into the live claude, or revive the row) instead of hitting the `/agent` router
   * with a fresh spawn. `none` → nothing resumable is bound → the caller falls through to a fresh spawn.
   * The socket posts no ack; the agent's own `telegram_reply` is the feedback. (Requires Group Privacy
   * disabled in @BotFather for the plain follow-up to reach the bot at all.)
   */
  continueTelegramThread(
    event: { chat: string; messageThreadId: string; actorLabel: string; text: string; raw: unknown; files?: { name: string; data: Buffer }[]; addressed?: boolean },
    runAsMember?: string,
    opts: { liveOnly?: boolean } = {},
  ): { status: 'delivered' | 'revived' | 'none' | 'fresh'; sessionId?: string; notice?: string; fresh?: FreshStart } {
    const bound = this.tm.sessionForTelegramThread(event.chat, event.messageThreadId);
    if (!bound || !bound.claudeSessionId) return { status: 'none' }; // unbound / unresumable → fresh spawn
    // A watched chat (`liveOnly`): a message joins the run that is still going in that chat, and nothing
    // else. Reviving the chat's last run instead would turn a busy group into one transcript that grows
    // forever; a run that has ended means the next message starts the watch afresh.
    if (opts.liveOnly && !this.tm.reachable(bound.sessionId)) return { status: 'none' };
    if (this.redirectsToOtherAgent(event.text, bound.agent)) return { status: 'none' };
    const runAs = runAsMember ?? bound.runAs;
    // A Telegram chat used to continue its last run FOREVER. Same rule as the DM lane — see
    // src/edge/chat-continuity.ts. Judged before files are staged: a fresh run gets its own copy. Only
    // for a message ADDRESSED to us (a private chat, a mention, a command, a reply): unaddressed group
    // chatter is let through for continuity alone, and must neither spawn a run nor draw a nudge.
    const key = this.chatConvKey('telegram', '', event.chat, event.messageThreadId);
    const judged = event.addressed && this.stripChatPrefix(event.text) ? this.judgeContinuity('telegram', key, bound.sessionId) : undefined;
    if (judged?.verdict === 'fresh') return { status: 'fresh', fresh: this.freshFrom(bound.sessionId, bound.agent, this.stripChatPrefix(event.text), judged) };
    const notice = judged?.verdict === 'nudge' ? nudgeNotice('telegram', bound.agent, judged.title, judged.quietMs) : undefined;
    // Files land in the agent's folder BEFORE the message is typed in, so the path it names is readable
    // by the time the agent acts on it.
    const staged = this.tm.stageInboundFiles(bound.sessionId, event.files ?? []);
    const msg = this.stripChatPrefix(event.text) + (staged.length ? `\n(attached: ${staged.join(', ')})` : '');
    if (!msg.trim()) return { status: 'none' };
    const emit = (mode: 'delivered' | 'revived') => {
      this.noteExchange('telegram', key, { sessionId: bound.sessionId, text: msg, offer: notice ? 'new' : '' });
      this.os.audit.append({
        ts: Date.now(), runId: bound.sessionId, tenant: this.os.tenant,
        principal: runAs ? `member:${runAs}` : 'chat', type: 'chat.continued',
        data: { mode, platform: 'telegram', agent: bound.agent, session: bound.sessionId, chat: event.chat, runAs: runAs ?? null, ...(notice ? { nudged: true } : {}) },
      });
    };
    if (this.tm.deliverToResident(bound.sessionId, msg)) { emit('delivered'); return { status: 'delivered', sessionId: bound.sessionId, notice }; }
    if (opts.liveOnly) return { status: 'none' };
    if (this.tm.reviveResident(bound.sessionId, msg, runAs)) { emit('revived'); return { status: 'revived', sessionId: bound.sessionId, notice }; }
    return { status: 'none' };
  }

  /**
   * End the conversation bound to a Telegram chat (+ forum topic) — the `/new` reset. Stops any live run
   * and detaches every reply binding for the chat, so the caller's NEXT message starts a FRESH session
   * instead of continuing/reviving the last one. Returns whether a session was actually closed (for the ack).
   */
  resetTelegramChat(chat: string, messageThreadId: string): { closed: boolean; agent?: string } {
    const bound = this.tm.sessionForTelegramThread(chat, messageThreadId || '');
    if (bound) {
      try { this.tm.stopSession(bound.sessionId, 'telegram', 'user started a new conversation'); } catch { /* going away regardless */ }
    }
    this.tm.clearTelegramBinding(chat, messageThreadId || '');
    return { closed: !!bound, agent: bound?.agent };
  }

  // ── scheduler ──────────────────────────────────────────────────────────────────
  /** Check every ~20s; fire each due cron automation at most once per matching minute. */
  start(intervalMs = 20_000): void {
    this.stop();
    this.timer = setInterval(() => requestMetrics.phase('automations:tick', () => this.tick(new Date())), intervalMs);
    this.timer.unref?.(); // never keep the process alive just for the scheduler
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * The effective whole-box concurrency cap, resolved LIVE each tick so an operator change takes effect
   * without a restart. Order: `AOS_MAX_CONCURRENT_SESSIONS` env override → operator Settings value →
   * RAM-derived default. Returns `0` for UNLIMITED (env or Settings explicitly set to 0). Single source
   * of truth — the scheduler cap AND the Settings observability route both read this. Phase 2 will reuse
   * it for the chat/webhook admission gate (`admit()`). See docs/concurrency-cap-plan.md.
   */
  concurrencyCap(): number {
    const env = process.env.AOS_MAX_CONCURRENT_SESSIONS;
    if (env !== undefined && env.trim() !== '') {
      const n = Number(env);
      if (Number.isFinite(n) && n >= 0) return Math.floor(n); // env wins; 0 = unlimited
    }
    const setting = this.os.settings.maxConcurrentSessions();
    if (setting != null) return setting;                      // operator value; 0 = unlimited
    return derivedConcurrencyCap();                           // RAM-based default
  }

  /** Pre-check bookkeeping: the occurrence (`due`, epoch ms) each automation's probe last settled, and
   *  the automations whose probe is running now. In memory on purpose — a restart inside the catch-up
   *  window re-probes that occurrence once, which costs a probe, not a session. */
  private readonly precheckDone = new Map<string, number>();
  private readonly precheckInFlight = new Set<string>();

  /**
   * Run one automation's pre-check for one cron occurrence and act on the answer: spawn with the probe's
   * output (exit 0), record a skip (exit 1), or spawn anyway with a "the pre-check broke" note (anything
   * else, including a policy refusal). Returns the verdict, for tests. See `src/edge/precheck.ts`.
   */
  async runPrecheckFor(a: Automation, due: number): Promise<PrecheckVerdict | 'deferred'> {
    const cmd = a.precheck || '';
    const agentDir = this.os.agents.get(a.agentId)?.dir || process.cwd();
    const decision = this.tm.precheckDecision(a.agentId, a.id, cmd);
    let verdict: PrecheckVerdict;
    let result: PrecheckResult | undefined;
    let refused: string | undefined;
    if (decision.effect !== 'allow') {
      verdict = 'failed';
      refused = `the policy no longer allows it (${decision.effect === 'approve' ? 'ask' : decision.effect}: ${decision.reason})`;
    } else {
      result = await runPrecheck(cmd, agentDir, await this.tm.precheckEnv(a.agentId, a.id, precheckBaseEnv(agentDir)));
      verdict = precheckVerdict(result);
    }
    const data = {
      automation: a.id, name: a.name, agent: a.agentId, due, verdict,
      exit: result?.exit ?? null, ms: result?.ms ?? 0, timedOut: result?.timedOut || undefined,
      refused, stderr: verdict === 'failed' ? (result?.stderr || result?.error || '').trim().slice(-300) || undefined : undefined,
    };
    if (verdict === 'skip') {
      this.precheckDone.set(a.id, due);
      this.os.audit.append({ ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: `automation:${a.id}`, type: 'automation.precheck.skipped', data });
      return verdict;
    }
    // The cap was checked when the probe started; re-check now, since a probe can take a minute. Over the
    // cap → leave the occurrence unsettled so the next tick re-probes it inside the catch-up window.
    const cap = this.concurrencyCap();
    if (cap > 0 && this.tm.admissionSessionCount() >= cap) return 'deferred';
    const fresh = this.get(a.id);
    if (!fresh || !fresh.enabled) { this.precheckDone.set(a.id, due); return verdict; }
    this.precheckDone.set(a.id, due);
    this.os.audit.append({ ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: `automation:${a.id}`, type: verdict === 'run' ? 'automation.precheck.passed' : 'automation.precheck.failed', data });
    this.fire(fresh, { guard: true, runAs: fresh.runAs, extra: precheckNote(verdict, result, refused) });
    return verdict;
  }

  /** One scheduler pass — public so tests (and a future "catch-up" boot pass) can drive it. */
  tick(now: Date): void {
    // Advance any in-flight async video renders (poll → ingest on completion). Fire-and-forget: it's
    // async, tick is sync, and a poll error must never break the scheduler loop.
    void this.tm.pollVideoJobs().catch(() => {});
    // Console connects waiting for their OAuth to land → tell live sessions which MCP server reaches the
    // new account (src/edge/connection-notice.ts). No-op unless a connect was started recently.
    void this.tm.pollConnectionWatches().catch(() => {});
    // Keep the runtime-account quota snapshot fresh. Until this existed the snapshot was refreshed ONLY
    // when a human opened Settings → Runtime accounts, so on an unattended box `pick()` kept dispatching to
    // an account that had already hit its weekly wall — and the way we found out was a dropped customer
    // ticket. Self-throttling: `refreshStaleUsage` probes only accounts staler than
    // BACKGROUND_USAGE_STALE_MS, de-dupes in-flight probes and caps the batch, so calling it on every ~20s
    // tick costs nothing until a snapshot actually ages out. Fire-and-forget for the same reason as above.
    void refreshStaleUsage(this.os, { staleMs: BACKGROUND_USAGE_STALE_MS }).done.catch(() => {});
    // Whole-box concurrency cap (#137). Count sessions already alive and stop firing NEW scheduler spawns
    // once we hit the ceiling. A deferred spawn isn't stamped `lastFiredAt` (and a `once` isn't disabled),
    // so it retries next tick: a `once`/`task` stays due indefinitely; a `cron` is retried only within its
    // catch-up window (see the cron branch below). No queue needed. 0 = unlimited. The cap is now ON by
    // default (RAM-derived) rather than opt-in — resolved live so a Settings change needs no restart.
    const cap = this.concurrencyCap();
    // `admissionSessionCount`, not `aliveSessionCount`: a parked interactive TUI is alive but is not work,
    // and counting it lets one person's abandoned tabs starve every scheduled run on the tenant.
    let running = cap > 0 ? this.tm.admissionSessionCount() : 0;
    let deferred = 0;
    const overCap = (): boolean => cap > 0 && running >= cap;
    for (const a of this.list()) {
      if (!a.enabled) continue;
      // One-shot deferred tasks: fire once when due, then disable so they never re-fire.
      if (a.type === 'once') {
        if (!a.runAt || a.lastFiredAt || now.getTime() < a.runAt) continue;
        if (overCap()) { deferred++; continue; } // over cap → leave enabled; retry next tick
        try {
          this.fire(a, { guard: false, runAs: a.runAs, resumeClaudeId: a.resumeClaudeId });
          running++;
        } catch {
          // a one-shot that errors on spawn shouldn't loop forever — fall through and disable it
        }
        this.db.prepare('UPDATE automations SET enabled = 0 WHERE id = ?').run(a.id);
        continue;
      }
      if (a.type !== 'cron' || !a.schedule) continue;
      let spec: CronSpec;
      try {
        spec = parseCron(a.schedule);
      } catch {
        continue; // validated at write time; never let one bad row kill the loop
      }
      // Which scheduled occurrence (if any) is currently OWED — usually this very minute, but an OLDER one
      // when a prior tick deferred it over the cap or the box was down through its minute. Without this a
      // cron only ever fires in its exact minute: hit the cap or a restart there and it's silently dropped
      // until the next day (the real cause of the "not firing for 3 days" report on a chronically over-cap
      // box). The catch-up window bounds the retry so a long outage can't unleash stale/backlogged runs.
      const due = recentCronOccurrence(spec, now, CRON_CATCHUP_MIN);
      if (due == null) continue;                                                   // nothing due within the window
      if (a.lastFiredAt && Math.floor(a.lastFiredAt / 60_000) >= Math.floor(due / 60_000)) continue; // that occurrence already ran
      if (overCap()) { deferred++; continue; } // over cap → not stamped; retried next tick until the window closes
      // A pre-check decides, asynchronously, whether this occurrence is worth a session at all. The tick
      // only starts it; `runPrecheckFor` fires (or records the skip) when the probe answers.
      if (a.precheck) {
        if (this.precheckDone.get(a.id) === due || this.precheckInFlight.has(a.id)) continue;
        // Same pile-up rule as a plain fire, checked BEFORE spending a probe on an occurrence we'd skip.
        if (a.lastSessionId && this.tm.reachable(a.lastSessionId)) {
          const prev = this.tm.supersedeIdleRun(a.lastSessionId);
          if (prev !== 'superseded' && prev !== 'gone') {
            if (this.skipNoted.get(a.id) !== due) {
              this.skipNoted.set(a.id, due);
              this.os.audit.append({ ts: Date.now(), runId: a.lastSessionId, tenant: this.os.tenant, principal: 'scheduler', type: 'automation.skipped', data: { automation: a.id, name: a.name, agent: a.agentId, due, reason: `previous session still running (${prev})` } });
            }
            continue;
          }
        }
        this.precheckInFlight.add(a.id);
        running++; // hold a slot while the probe runs, so this tick doesn't overshoot the cap with it
        void this.runPrecheckFor(a, due).finally(() => this.precheckInFlight.delete(a.id));
        continue;
      }
      // Bind the automation's run-as member (like the `once` branch) so a cron spawn acts under that
      // identity — its personal Composio/connectors are injected instead of the company-only fallback.
      const r = this.fire(a, { guard: true, runAs: a.runAs });
      if (r.ok) running++;
      // A skipped occurrence is retried every tick through the catch-up window and then dropped — which
      // used to leave no trace at all. Record it once per occurrence so "why didn't my cron run" has an answer.
      else if (r.reason?.startsWith('previous session still running') && this.skipNoted.get(a.id) !== due) {
        this.skipNoted.set(a.id, due);
        this.os.audit.append({
          ts: Date.now(), runId: a.lastSessionId ?? '-', tenant: this.os.tenant, principal: 'scheduler',
          type: 'automation.skipped', data: { automation: a.id, name: a.name, agent: a.agentId, due, reason: r.reason },
        });
      }
    }
    // Settled blocks first: a task whose blockers all finished is dispatchable work, and returning it to
    // `todo` before the drain means it goes out in THIS tick rather than waiting a whole minute more.
    this.sweepSettledBlocked();
    // Tasks share the same budget — dispatch only up to the remaining headroom (Infinity when uncapped).
    this.dispatchTasks(cap > 0 ? Math.max(0, cap - running) : Infinity);
    if (deferred > 0) {
      this.os.audit.append({ ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: 'scheduler', type: 'scheduler.deferred', data: { deferred, cap, running } });
    }
    // Retry every wake-up that could not be delivered when it fired (a wedged pane, an agent that was
    // busy under another transcript, the concurrency cap). Runs BEFORE the other sweeps: waking an agent
    // that is already waiting on a result is cheaper than anything that spawns fresh work, and the resume
    // lane debits the same budget.
    running += this.wakeups.sweep(cap > 0 ? Math.max(0, cap - running) : Infinity);
    this.sweepScheduledTasks(now.getTime());
    this.sweepOverdue(now);
    this.sweepStranded(now, cap > 0 ? Math.max(0, cap - running) : Infinity);
    this.sweepTaskHygiene(now);
    this.sweepStuckGoals(now);
    this.sweepBetAsks(now);
    this.sweepCompletedGoals();
    this.sweepGoalMetrics(now);
    this.sweepScorecard(now);
    this.sweepOldSessions(now);
    // Console chat: fold finished replies in, pass agent→agent mentions on, finish background runs, fire
    // reminders — the work a conversation needs done while nobody has it open. Self-throttled.
    try { new DirectMessages(this.os, this.tm).sweep(now.getTime()); } catch { /* never let chat upkeep take down the scheduler */ }
    this.sweepExpiredQuestions(now);
    this.sweepCarriedApprovals(now);
    this.sweepWaits(now);
    this.sweepBets(now);
    this.sweepRetros(now);
    this.sweepLoginExpiry(now);
    this.sweepExpiredShares(now);
    // Keep session search's transcript index current (time-boxed; see TerminalManager.indexSessionText).
    try { this.tm.indexSessionText(150, now.getTime()); } catch { /* search is best-effort, the tick is not */ }
    // Re-nudge stale human-in-the-loop prompts (approvals/questions blocking an agent) so a missed ask
    // doesn't strand the run forever. Wrapped so a bad row can't take down the scheduler.
    try { this.stalePromptSweeper?.(now.getTime()); } catch { /* best-effort, never kills the tick */ }
  }

  /**
   * Auto-revoke public artifact links past their 7-day TTL — the "public forever" guard. The link
   * already stops resolving at expiry (ArtifactStore.getByToken rejects it); this clears the token from
   * the row so it's genuinely gone (and can be re-minted fresh). Wrapped so a bad row never kills the loop.
   */
  private sweepExpiredShares(now: Date): void {
    try {
      for (const id of this.os.artifacts.expirePublicShares(now.getTime())) {
        this.os.audit.append({ ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: 'system', type: 'artifact.share.expired', data: { id } });
      }
    } catch {
      // never let the share-expiry sweep take down the automation scheduler
    }
  }

  /**
   * Judge every bet whose window has closed (`edge/bet-review.ts`) and wake the agent that ran it so it
   * writes the lesson and picks kept/killed. Spawn-free: the arithmetic is arithmetic, and the wake-up
   * only resumes an agent that already has a transcript — nobody is spawned to be told a verdict.
   */
  private sweepBets(now: Date): void {
    try {
      for (const r of reviewBets(this.os, this.tm, now.getTime())) {
        const who = r.judgement.bet.runner ? `agent:${r.judgement.bet.runner}` : r.judgement.bet.createdBy;
        if (!who.startsWith('agent:')) continue; // a human's bet is judged on the card alone
        const agent = who.slice('agent:'.length);
        const row = this.db
          .prepare("SELECT claude_session_id AS transcript, run_as AS runAs FROM term_sessions WHERE agent = ? AND claude_session_id IS NOT NULL ORDER BY created_at DESC LIMIT 1")
          .get<{ transcript: string | null; runAs: string | null }>(agent);
        if (!row?.transcript) continue;
        this.wakeups.enqueue({
          agent,
          source: `bet:${r.betId}`,
          transcript: row.transcript,
          runAs: row.runAs ?? undefined,
          title: `Bet judged: ${r.judgement.bet.title}`,
          message: `Your bet "${r.judgement.bet.title}" reached the end of its ${r.judgement.bet.windowDays}-day window and has been judged on its own assets.\n\n`
            + `Verdict: ${r.verdict}. ${r.judgement.note}\n\n`
            + 'Close the loop: write the lesson and set the bet to kept / expanded / killed with `bet_update`. '
            + 'You cannot change the measured numbers — only what we do about them.',
        });
      }
    } catch { /* never let a bet sweep take down the scheduler */ }
  }

  /**
   * Resolve every durable question whose deadline has passed — to its default, or cancelled when it has
   * none (see `TerminalManager.sweepExpiredQuestions`). Spawn-free arithmetic; the answer reaches the
   * agent through the wake queue like a human's would. Wrapped so a bad row never kills the tick.
   */
  private sweepExpiredQuestions(now: Date): void {
    try {
      for (const r of this.tm.sweepExpiredQuestions(now.getTime())) {
        this.os.audit.append({ ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: 'system', type: 'question.swept', data: { questionId: r.id, outcome: r.outcome } });
      }
    } catch { /* never let a question sweep take down the scheduler */ }
  }

  /**
   * Settle approvals that outlived their unattended run — expire stale ones, hand decided ones back to
   * the agent (see `TerminalManager.sweepCarriedApprovals`). Wrapped so a bad row never kills the tick.
   */
  private sweepWaits(now: Date): void {
    // Async (GitHub/Composio reads) and self-guarded against overlap; the tick never waits on it.
    void this.waits.sweep(now.getTime()).catch(() => { /* never let a wait check take down the scheduler */ });
  }

  private sweepCarriedApprovals(now: Date): void {
    try { this.tm.sweepCarriedApprovals(now.getTime()); } catch { /* never let an approval sweep take down the scheduler */ }
  }

  /**
   * Ask for bigger bets where the running ones cannot close the gap (see `bet-asks.ts`). Off unless an owner
   * turns it on, because every ask is an agent run. Hourly: the numbers it reads change once a day at most.
   */
  private sweepBetAsks(now: Date): void {
    if (!this.os.settings.askForBets() || now.getTime() - this.lastBetAskSweep < GOAL_REVIEW_INTERVAL_MS) return;
    const cap = this.concurrencyCap();
    if (cap > 0 && this.tm.admissionSessionCount() >= cap) return;
    this.lastBetAskSweep = now.getTime();
    try {
      // One at a time: the next sweep takes the next goal, so an ask never arrives as a burst of sessions.
      const goal = goalsToAsk(this.os, now.getTime())[0];
      if (goal) void askForBets(this.os, this.tm, goal, BET_ASK_BY, goal.owner).catch(() => { /* a failed ask must never take down the scheduler */ });
    } catch { /* nor a bad row */ }
  }
  private lastBetAskSweep = 0;

  /**
   * Phase 2 — the goal auto-planner. When opted in (Settings), find active goals with no open work that
   * have sat idle past the grace window and run the strategist to draft/refresh a plan (file-only — it
   * never dispatches). Bounded by a per-tick cap, a per-goal cooldown (the last `goal.planned` audit),
   * and the whole-box concurrency cap, so it can't spam or burst sessions. Wrapped so a bad row never
   * kills the scheduler; a no-op unless the toggle is on. Decoupled from Dreaming — a plain data check.
   */
  private sweepStuckGoals(now: Date): void {
    if (!this.os.settings.autoPlanGoals()) return;
    try {
      const cap = this.concurrencyCap();
      let spawned = 0;
      for (const g of this.os.goals.stuck(this.os.tenant, GOAL_AUTOPLAN_GRACE_MS, now.getTime())) {
        if (spawned >= GOAL_AUTOPLAN_MAX_PER_TICK) break;
        if (cap > 0 && this.tm.admissionSessionCount() >= cap) break; // respect the whole-box concurrency cap
        const last = this.db
          .prepare("SELECT MAX(ts) AS t FROM audit_events WHERE type = 'goal.planned' AND data LIKE ?")
          .get<{ t: number | null }>(`%"goalId":"${g.id}"%`);
        if (last?.t && now.getTime() - last.t < GOAL_REPLAN_COOLDOWN_MS) continue; // recently planned — cool down
        spawned++; // count optimistically to bound the per-tick burst
        void new Strategist(this.os, this.tm)
          .plan(g.id, 'automation:goal-planner', g.owner)
          .then((r) => {
            if (r.spawned) {
              this.os.audit.append({ ts: Date.now(), runId: r.sessionId ?? '-', tenant: this.os.tenant, principal: 'automation:goal-planner', type: 'goal.autoplanned', data: { goalId: g.id, title: g.title } });
            }
          })
          .catch(() => { /* a failed auto-plan must never take down the scheduler */ });
      }
    } catch {
      // never let the goal sweep take down the automation scheduler
    }
  }

  /**
   * The completion half of the goal sweep: a goal whose every linked task has finished is DONE-in-fact but
   * still says `active`, because only a human closes a goal. Announce it exactly once (the once-guard lives
   * in `goal_events`, so a restart never re-alarms) so the owner gets an inbox card + DM rather than having
   * to notice a full progress bar on a page nobody visits daily.
   *
   * Always on and cheap — unlike {@link sweepStuckGoals} this spawns nothing, it just tells a human their
   * goal is finished. Wrapped so a bad row never kills the scheduler.
   */
  /** Auto-archive finished sessions past the workspace's age limit (Settings → Runtime). Every six hours:
   *  the limit is in days, and the first pass after a restart costs one indexed-ish scan of the list. */
  private sweepOldSessions(now: Date): void {
    if (now.getTime() - this.lastSessionArchive < 6 * 3_600_000) return;
    this.lastSessionArchive = now.getTime();
    try { autoArchiveSessions(this.os, this.tm, this.os.settings.sessionArchiveAfterDays(), now.getTime()); }
    catch { /* never let housekeeping take down the automation scheduler */ }
  }
  private lastSessionArchive = 0;

  /**
   * The OUTCOME half of the goal sweep: has each measured goal's number actually moved? Deterministic
   * and spawn-free — see `src/edge/goal-review.ts`. Cheap enough to run every tick because it is
   * arithmetic over readings, and it only writes when a goal's verdict CHANGES.
   *
   * Throttled to one pass an hour: a metric measured every fortnight cannot change verdict between
   * two one-minute ticks, and re-running the query set 60 times an hour buys nothing.
   */
  /** Nightly self-retros (docs/retro-plan.md). Self-throttled and off unless the tenant enabled them. */
  private sweepRetros(now: Date): void {
    try { this.retro.tick(now.getTime()); }
    catch { /* never let a retro take down the automation scheduler */ }
  }
  private _retro?: Retro;
  get retro(): Retro { return (this._retro ??= new Retro(this.os, this.tm)); }

  private sweepGoalMetrics(now: Date): void {
    if (now.getTime() - this.lastMetricReview < GOAL_REVIEW_INTERVAL_MS) return;
    this.lastMetricReview = now.getTime();
    try { reviewGoals(this.os, this.tm, now.getTime()); }
    catch { /* never let the metric review take down the automation scheduler */ }
  }
  private lastMetricReview = 0;

  /** The agent scorecard's degradation check (docs/eval-plan.md, `src/edge/scorecard.ts`): hourly and
   *  spawn-free; it writes only when an agent turns `degrading` or stops being so. */
  private sweepScorecard(now: Date): void {
    if (now.getTime() - this.lastScorecardReview < GOAL_REVIEW_INTERVAL_MS) return;
    this.lastScorecardReview = now.getTime();
    try { reviewScorecard(this.os, this.tm, now.getTime()); }
    catch { /* never let the scorecard take down the automation scheduler */ }
  }
  private lastScorecardReview = 0;

  /**
   * Warn admins before a Claude Code login reaches the end of its fixed refresh-token lifetime — see
   * `src/edge/login-expiry.ts`. Hourly: an expiry measured in days cannot change band between ticks.
   */
  private sweepLoginExpiry(now: Date): void {
    if (now.getTime() - this.lastLoginExpiryReview < GOAL_REVIEW_INTERVAL_MS) return;
    this.lastLoginExpiryReview = now.getTime();
    try { reviewLoginExpiry(this.os, this.tm, now.getTime()); }
    catch { /* never let the login review take down the automation scheduler */ }
  }
  private lastLoginExpiryReview = 0;

  private sweepCompletedGoals(): void {
    try {
      for (const g of this.os.goals.readyToClose(this.os.tenant)) {
        if (!this.os.goals.announceReady(g.id)) continue; // already announced this completion streak
        this.os.audit.append({ ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: 'system', type: 'goal.ready', data: { goalId: g.id, title: g.title } });
      }
    } catch {
      // never let the completion sweep take down the automation scheduler
    }
  }

  /**
   * The deadline half of the tick: DM the owner of each newly-overdue task, exactly once. The once-guard
   * lives in the DB (`markOverdueNotified`), so a restart never re-alarms. Wrapped so a bad row never
   * kills the scheduler; a no-op when no overdue notifier is wired.
   */
  /**
   * Close the delegation loop when a delegate's RUN ends but its TASK doesn't. The poke-back that wakes a
   * delegating caller hangs off the task reaching done/blocked, so a delegate that finishes (or dies)
   * without calling `task_update` strands the task AND leaves the caller waiting forever — 14% of
   * agent→agent hand-offs on a busy tenant. This is the fallback: reconcile a run that reported success,
   * and wake the caller for everything else. Shares the tick's concurrency headroom, since a poke to a
   * caller with no live session resumes it in a fresh run. See {@link sweepStrandedTasks}.
   */
  private sweepStranded(now: Date, budget: number): void {
    try {
      const r = sweepStrandedTasks(this.os, this, { now: now.getTime(), budget });
      if (r.poked || r.closed) {
        this.os.audit.append({ ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: 'scheduler', type: 'tasks.reconciled', data: { closed: r.closed, poked: r.poked, marked: r.marked } });
      }
    } catch {
      // never let the stranded-task sweep take down the automation scheduler
    }
  }

  private hygieneAt = 0;
  /** Archive counts summed across a drain — consecutive capped passes — so the admin card is posted ONCE. */
  private hygieneDrain = { stale: 0, orphan: 0, proposal: 0, settled: 0, normalized: 0 };
  /**
   * Board cleanup (src/edge/task-hygiene.ts), hourly — and on the first tick after boot, so a deploy
   * cleans a neglected board straight away instead of an hour later. Runs AFTER the stranded sweep so a
   * run that just ended gets its success-close / caller wake-up before cleanup judges the task. A pass
   * that archives a lot (the first one, on a tenant that has never had this) leaves one admin card, so a
   * board that suddenly shrank says why and where the tasks went.
   */
  private sweepTaskHygiene(now: Date): void {
    if (now.getTime() - this.hygieneAt < 60 * 60_000) return;
    this.hygieneAt = now.getTime();
    // Before the cleanup, which archives an urgent proposal only once the owners have been told of it.
    try { sweepUrgentProposals(this.os, this.tm, now.getTime()); } catch { /* a push must not stop the cleanup */ }
    try {
      const r = applyTaskHygiene(this.os, { syncProposalCard: (id) => this.tm.syncTaskProposalCards(id) }, now.getTime(), 'scheduler');
      const d = this.hygieneDrain;
      d.stale += r.archived.stale; d.orphan += r.archived.orphan; d.proposal += r.archived.proposal;
      d.settled += r.settled.todo + r.settled.blocked; d.normalized += r.normalized;
      // A big backlog drains in small passes on consecutive ticks (each ~0.1 s), not one long stall.
      if (r.more) { this.hygieneAt = 0; return; }
      const n = d.stale + d.orphan + d.proposal;
      if (n >= 20) {
        this.tm.postSystemCard({
          topic: 'task-hygiene', type: 'notification', audience: { kind: 'admins' }, notify: false,
          title: `Board cleanup archived ${n} stale task${n === 1 ? '' : 's'}`,
          body: [
            d.stale ? `${d.stale} filed by agents, with no activity in 30+ days and nobody on them` : '',
            d.orphan ? `${d.orphan} left open after their parent task closed` : '',
            d.proposal ? `${d.proposal} proposals nobody accepted in 14+ days` : '',
            d.settled ? `${d.settled} marked "doing" with no run behind them were moved back` : '',
            d.normalized ? `${d.normalized} assignees rewritten to the member they meant` : '',
            'Nothing a person holds was touched, and nothing a person filed was archived. Archived tasks are one click to restore from Tasks → Archived.',
          ].filter(Boolean).join('\n'),
          link: { page: 'tasks', label: 'Tasks' },
        });
      }
      this.hygieneDrain = { stale: 0, orphan: 0, proposal: 0, settled: 0, normalized: 0 };
    } catch {
      // never let board cleanup take down the automation scheduler
    }
  }

  /**
   * Keep every `scheduled` wait honest. A task parked `blocked_on = 'scheduled'` is promised to a one-shot
   * run of the agent's own; it is quiet everywhere (no card, no overdue, no cleanup) on the strength of
   * that promise, so the promise has to be checked. A rescheduled run is followed; a run that was removed
   * or switched off before firing, never started within {@link SCHEDULED_FIRE_GRACE_MS} of its time, or
   * ran and ended with the task still open turns the task back into a plain block — which tells its owner
   * (see `taskCard`) and puts it back in Needs you. Audited `task.schedule.lapsed`.
   */
  sweepScheduledTasks(now = Date.now()): void {
    try {
      const at = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
      for (const t of this.os.tasks.scheduledWaits(this.os.tenant)) {
        const a = t.resumeRef ? this.get(t.resumeRef) : undefined;
        const due = t.resumeAt ?? 0;
        let why: string | undefined;
        if (!a) why = t.resumeRef ? `its scheduled run (${t.resumeRef}) no longer exists` : 'nothing is scheduled to finish it';
        else if (!a.lastFiredAt) {
          if (!a.enabled) why = `its scheduled run (${a.id}) was switched off before it ran`;
          else if (a.runAt && a.runAt !== due) {
            this.os.tasks.update(t.id, { blockedOn: 'scheduled', resume: { at: a.runAt, ref: a.id }, by: 'system' });
            continue;
          } else if (now > due + SCHEDULED_FIRE_GRACE_MS) why = `its scheduled run (${a.id}) was due ${at(due)} and never started`;
        } else if (!(a.lastSessionId && this.tm.reachable(a.lastSessionId)) && now > Math.max(a.lastFiredAt, due) + SCHEDULED_RUN_GRACE_MS) {
          why = `its scheduled run (${a.id}) ran at ${at(a.lastFiredAt)} and ended with this still open`;
        }
        if (!why) continue;
        this.os.tasks.update(t.id, { blockedOn: null, note: `⚠️ No longer scheduled: ${why}. Back to blocked until someone looks at it.`, by: 'system' });
        this.os.audit.append({
          ts: Date.now(), runId: a?.lastSessionId ?? '-', tenant: this.os.tenant, principal: 'scheduler',
          type: 'task.schedule.lapsed', data: { id: t.id, automation: t.resumeRef ?? null, resumeAt: t.resumeAt ?? null, reason: why },
        });
      }
    } catch {
      // never let the scheduled-wait sweep take down the automation scheduler
    }
  }

  private sweepOverdue(now: Date): void {
    if (!this.overdueNotifier) return;
    try {
      for (const t of this.os.tasks.overdue(this.os.tenant, now.getTime())) {
        if (!this.os.tasks.markOverdueNotified(t.id)) continue;
        this.os.audit.append({ ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: 'system', type: 'task.overdue', data: { id: t.id, title: t.title, dueAt: t.dueAt ?? null } });
        try { this.overdueNotifier(t); } catch { /* notifier best-effort */ }
      }
    } catch {
      // never let the overdue sweep take down the automation scheduler
    }
  }

  /**
   * The Tasks half of the tick: auto-dispatch eligible work off the shared board. Scan `todo` tasks with
   * an agent assignee + `auto_dispatch`, highest-priority first, and spawn at most ONE session per agent
   * per tick (don't stack a second on an agent already running a task session — the per-agent concurrency
   * cap). Guarded + attempt-ceilinged inside dispatchTask. Wrapped so a bad row never kills the scheduler.
   */
  /**
   * Return self-clearing blocked tasks to the board. A task parked `blocked` behind another task is waiting
   * on a MACHINE, not a person, and nothing used to notice when that wait ended: `dispatchTasks` scans
   * `todo` only, so the blocker would merge, deploy and close while its dependent sat blocked indefinitely
   * — until a human read the board and hand-flipped the status. (Live: an instapods marketing task chained
   * behind a revert PR, whose owner got a "Task blocked — needs you" DM for a block no human could act on.)
   * Deliberately narrow: only tasks that named a dependency, only when every one of them is finished, and
   * never a block that says it is waiting on a `human`. Audited `task.unblocked` so the flip is traceable
   * to this sweep rather than looking like a silent status change.
   */
  private sweepSettledBlocked(): void {
    try {
      for (const t of this.os.tasks.settledBlocked(this.os.tenant)) {
        // A task parked by the ATTEMPT CEILING is also `blocked` with no declared blocker. Its wait is not
        // over just because its dependencies finished — it's parked for failing — so leave it alone.
        if (t.attempts >= TASK_MAX_ATTEMPTS) continue;
        const deps = this.os.tasks.deps(t.id);
        this.os.tasks.update(t.id, {
          status: 'todo', by: 'system',
          note: `Dependencies cleared (${deps.join(', ')}) — back on the board.`,
        });
        this.os.audit.append({
          ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: 'scheduler',
          type: 'task.unblocked', data: { id: t.id, deps, blockedOn: t.blockedOn ?? null },
        });
      }
    } catch {
      // never let the unblock sweep take down the automation scheduler
    }
  }

  private dispatchTasks(budget: number = Infinity): void {
    try {
      if (budget <= 0) return; // whole-box concurrency cap already reached — dispatch nothing this tick
      // Agents already running a task session (their `task:<id>` spawn still has a live claude) — skip this
      // tick. Liveness is the PANE, not the row: a task run that called `report` and is still wrapping up
      // holds the agent's workspace, and stacking a second session on it is the pile-up this guard exists
      // to prevent. Bounded — the idle sweep's DONE-ORPHAN branch reaps exactly these panes, and a human
      // forcing a dispatch passes `guard: false`. ONE batched poll (`busyTaskAgents`), never a per-row
      // `reachable()`: that loop grew with the tenant's whole task history and froze the tick for seconds.
      const busy = this.tm.busyTaskAgents();
      for (const t of this.os.tasks.dispatchable(this.os.tenant)) {
        if (budget <= 0) break; // hit the concurrency cap mid-drain — the rest retry next tick
        const agentId = t.assignee!.slice('agent:'.length);
        if (busy.has(agentId)) continue;
        const r = this.dispatchTask(t.id, { guard: true });
        if (r.ok) { busy.add(agentId); budget--; } // one per agent per tick, and one off the cap budget
      }
    } catch {
      // never let the task sweep take down the automation scheduler
    }
  }
}
