/**
 * Agentric — local web tool. Zero-dependency HTTP server (Node's built-in `http`) that
 * exposes the OS as a JSON API, serves the browser console, and now hosts terminal-native
 * agent sessions: each session is a real tmux shell, attachable in the browser via ttyd,
 * with every side effect gated through the same Agentric gateway.
 */
import { parseOverview } from './state/overview';
import { askBlocked, askForBets, betGap, lastBetAsk, MAX_ASKED_BETS } from './edge/bet-asks';
import { forecast, trend } from './state/trend';
import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as zlib from 'zlib';
import * as nodeOs from 'node:os';
import { AgentOS, loadAgentOS } from './kernel';
import { VERSION } from './version';
import { TenantRegistry, TenantRuntime, notifyLoginLink, notifyInsightAlert, deliverDecisionsDM } from './tenant-registry';
import { ProcessJanitor } from './edge/process-janitor';
import { hostMetrics, availableBytes } from './edge/host-metrics';
import { pruneAuditMirror } from './governance/audit';
import { readToolUsage, toolUsage } from './edge/tool-usage';
import { requestMetrics, normalizePath, isBlockingTool } from './edge/request-metrics';
import { pendingAlerts } from './edge/alerts';
import { exampleCapabilities } from './capabilities/examples';
import { governedCapabilities } from './capabilities/normalize';
import { evaluate } from './observability/evaluation';
import { standingSuggestions } from './edge/standing-instructions';
import { isSessionMode } from './governance/session-mode';
import { TerminalManager, AGENT_OS_OPERATING_NOTES, normalizeOutcome, type ProposedAutomation, type Session } from './terminal';
import { normalizeSessionRef, toSessionFtsQuery } from './edge/session-search';
import { classifyActivity, clipText, ActivityCategory, ActivityEffect, ActivityTarget } from './state/session-activity';
import { deriveProgress, parseClaim, ProgressClaim, SessionProgress } from './state/session-progress';

/**
 * How much long-form text a LIST endpoint ships per row. List views render a title, a badge row and at
 * most a two-line caption; the full prose belongs to the detail fetch. Measured on the globex tenant
 * before this cap: GET /api/sessions was 3.07 MB (2.1 MB of it session `task` prompts) and GET /api/tasks
 * was 1.27 MB (887 KB of it task `body`) — ~3 MB of prose per console load that nothing displayed.
 */
const LIST_CLIP = 240;

/**
 * The FULL session list, briefly shared. It returns every unarchived row, and building it is synchronous:
 * on a tenant with 12,753 of them one build took 1.5–2.3 s of event loop and 4.2 MB on the wire, and the
 * consoles that hold it open each ask again every 30 s — eight people were 41 builds a minute, a saturated
 * main thread and a `/health` answering in up to 9 s. The rows are identical for every owner and admin
 * (they see everything; nothing in a row is viewer-specific), so those viewers share ONE build for
 * FULL_LIST_TTL_MS; a member's list is filtered to them and cached per member. Live state does not go stale
 * for it: the console overlays the 1.5 s summary poll on top of this list. A session mutation through the
 * API drops the cache, so the console that made a change sees it on its next fetch.
 */
const FULL_LIST_TTL_MS = 20_000;
const fullLists = new WeakMap<TerminalManager, Map<string, { at: number; rows: unknown[] }>>();
function fullSessionList(tm: TerminalManager, me: Member): unknown[] {
  let byViewer = fullLists.get(tm);
  if (!byViewer) fullLists.set(tm, (byViewer = new Map()));
  const key = me.role === 'owner' || me.role === 'admin' ? '*' : me.id;
  const hit = byViewer.get(key);
  if (hit && Date.now() - hit.at < FULL_LIST_TTL_MS) return hit.rows;
  const rows = tm.listSessions(me, LIST_CLIP).map((s) => (s.task ? { ...s, task: clipText(s.task, LIST_CLIP) } : s));
  for (const [k, v] of byViewer) if (Date.now() - v.at >= FULL_LIST_TTL_MS) byViewer.delete(k);
  byViewer.set(key, { at: Date.now(), rows });
  return rows;
}
/** A human-answerable deadline on an `ask`: at least an hour, at most a week (see POST /api/ask). */
const ASK_DEADLINE_MIN_H = 1;
const ASK_DEADLINE_MAX_H = 168;
import { type ChatArtifactRef, type ChatKbRef, type ChatAppRef } from './edge/conversation';
import { summarizeConversation } from './edge/summarize';
import { artifactThumb } from './edge/artifact-thumbs';
import { Automation, Automations, nextCronRun, derivedConcurrencyCap, chatTitle, DISCUSSION_PREFIX, resolveSlackFilterScope } from './edge/automations';
import { blockerCounts, listBlockers, listFindings, pendingCounts, pendingFindings, type BlockerStatus } from './edge/retro';
import { buildScorecard, type Scorecard } from './edge/scorecard';
/** One scorecard per tenant runtime, kept a minute: it is recomputed from runs, never stored. */
const scorecardCache = new WeakMap<object, { at: number; card: Scorecard }>();
import { workContextFor } from './edge/work-context';
import { automationEditBase, buildAutomationEditBrief, planAutomationEdit, planAutomationLifecycle, agentAutomationView, editStateOf, EDITABLE_TYPES, LIFECYCLE_ACTIONS, type AutomationLifecycle } from './edge/automation-edit';
import { chooseAgent, dispatch, routerBrain, routableAgents, addressedAgent, RouteDecision } from './edge/router';
import { recordCapabilityGap } from './edge/capability-gap';
import { SOCIAL_REPLY } from './edge/intent';
import { ensureConcierge, CONCIERGE_ID, ensureOperator, OPERATOR_ID } from './edge/concierge';
import { answerAsk } from './edge/ask';
import { SlackSocket } from './edge/slack-socket';
import { checkClaudeToken, credentialDirHasLogin, readConfigDirToken, keychainHasLogin, defaultClaudeDir, RuntimeCheckResult } from './edge/runtime-account-check';
import { loginExpiry } from './edge/login-expiry';
import { refreshStaleUsage } from './edge/runtime-account-usage';
import { runtimePresence, installRuntime, boxLoginStatus } from './edge/runtime-install';
import { ClickupIngress } from './edge/clickup-ingress';
import { whatsNew, unseen } from './edge/whats-new';
import { DiscordSocket } from './edge/discord-socket';
import { TelegramSocket, telegramTokenFor } from './edge/telegram-socket';
import { AppSupervisor } from './edge/app-supervisor';
import { markdownToPdf, isMarkdownArtifact } from './edge/md-pdf';
import { buildSetupStatus, skipSetupStep, dismissSetup, SETUP_STEP_IDS, type SetupStepId } from './edge/setup';
import { Consolidation, CONSOLIDATOR_ID } from './edge/consolidation';
import { Digest } from './edge/digest';
import { decisionsFor, decisionStats, teamLines, maybeSendDecisions } from './edge/decisions';
import { parseWaitSpec, type WaitSpec } from './edge/waits';
import { measureLearning } from './edge/measurement';
import { BUILTIN_OUTPUT_STYLES, outputStyleAdoption, outputStyleWarning, starterOutputStyle, validOutputStyleName } from './edge/output-styles';
import { planKbWrite, readKbSourceFile } from './state/kb-edit';
import { planTaskHygiene, applyTaskHygiene } from './edge/task-hygiene';
import { Strategist, STRATEGIST_ID } from './edge/strategist';
import { DirectMessages, chatBus, type InboundFile, type PostTo } from './edge/direct-messages';
import { chatUpgrade } from './edge/chat-socket';
import { readAgentCatalog, installAgentFromCatalog, BUILTIN_SEED_IDS } from './edge/agent-catalog';
import { checkForUpdate, applyUpdate, restartService } from './edge/updater';
import { UpdateWatch } from './edge/update-watch';
import { RuntimeUpdateWatch } from './edge/runtime-update-watch';
import { checkDeps, checkDepUpdates, installDeps, updateNpmDep } from './edge/deps';
import { CATALOG, redact } from './connectors/connectors';
import { warmConnectorPackages } from './connectors/npx-warm';
import { GithubIdentity } from './edge/github-identity';
import { PrCache, taskPrRefs, taskPrRefsBulk, prSummary, type PrToken } from './edge/task-prs';
import { convertAppManifest, mergePullRequest, userInstallationStatus } from './connectors/github';
import { redactHost, type HostProtocol, type HostPosture } from './hosts/hosts';
import { listConnectedAccounts, deleteConnectedAccount, listToolkits, serviceUserId, initiateConnection, verifyComposioWebhook, parseComposioEvent } from './connectors/composio';
import { supersededExpired } from './connectors/composio-identity';
import { JsonPolicyEngine, PolicyDocument, applyProposal, validatePolicyDocument } from './governance/policy';
import { briefFor, describeBrief } from './governance/briefer';
import { PRESET_SOURCES, browseRepo, fetchSkill, searchSkillsh } from './governance/skill-registry';
import { extractSkillsFromZip } from './governance/skill-zip';
import { parseBundle } from './governance/bundle-import';
import { isCodingRuntime, runtimeSupports, CODING_RUNTIMES, CodingRuntimeId, RuntimeId, AgentManifest, AppManifest, ApprovalRequest, Branding, EmbeddingsConfig, ENV_NAME, IDENTITY_PROVIDERS, IdentityProvider, isValidAppSlug, appCapabilityWidening, sanitizeAppCapabilities, Member, MemoryConfig, MemoryMaintenance, MemoryPreload, MemoryRanking, MemoryType, Role, Run, sanitizeAgentProposalTrust, sanitizeAppDomains, sanitizeBranding, sanitizeCategory, sanitizeExamplePrompts, sanitizeIcon, runtimeTuningPatch, sanitizeRuntimeTuning, sanitizeShellSecrets, sanitizeAgentSkills, sanitizeAgentTools, sanitizeUsableSubagents, Task, TaskStatus, TaskBlockedOn, TASK_BLOCKED_ON, TaskRunState, isDraftTask, GoalStatus, GoalMetric, Bet, BetState, BET_STATES, riskClassForLevel } from './types';
import { MAX_LIVE_BETS, MAX_LIVE_BETS_CEILING, resolveLiveBetCap } from './state/bets';
import { describeMetric, parseGoalMetric, readReadingAt, READING_BACKFILL_YEARS } from './state/goal-metric';
import { AgentConfigSnapshot } from './state/agent-revisions';
import { FeedFilter } from './state/feed';
import { computeAgentStats, computeAgentStat } from './state/agent-stats';
import { agentEditable, applyAgentEdit, assessClaudeMdEdit, claudeMdPatchOf, assessClaudeMdSize, contentHash, diffStat, manifestToSnapshot, onDiskManifest, readAgentSnapshot, rebaseProposal, resolveClaudeMd } from './state/agent-edit';

/** Sum busy + idle CPU tick counters across all cores (for a sampled utilization %). */
function cpuTicks(): { idle: number; total: number } {
  let idle = 0, total = 0;
  for (const c of nodeOs.cpus()) {
    for (const t of Object.values(c.times)) total += t;
    idle += c.times.idle;
  }
  return { idle, total };
}

/** Host resource snapshot for Settings → System. Samples CPU over ~120ms to get a real busy %. */
async function systemMetrics(tm: TerminalManager): Promise<Record<string, unknown>> {
  const a = cpuTicks();
  await new Promise((r) => setTimeout(r, 120));
  const b = cpuTicks();
  const idleDelta = b.idle - a.idle;
  const totalDelta = b.total - a.total;
  const cpuUsage = totalDelta > 0 ? Math.max(0, Math.min(1, 1 - idleDelta / totalDelta)) : 0;
  const cpus = nodeOs.cpus();
  const total = nodeOs.totalmem();
  // `availableBytes()`, not `nodeOs.freemem()`: both kernels keep truly-free memory near zero on purpose
  // (reclaimable cache), so freemem read this box at 98% used while the kernel put availability at 59%.
  // One source of truth with the sidebar chip — see host-metrics.ts.
  const free = Math.min(total, availableBytes());
  const mem = process.memoryUsage();
  return {
    mem: { total, free, used: total - free, usedPct: total > 0 ? (total - free) / total : 0 },
    cpu: {
      count: cpus.length,
      model: cpus[0]?.model?.trim() || 'unknown',
      usagePct: cpuUsage,
      loadAvg: nodeOs.loadavg(), // [1, 5, 15] min — always 0 on Windows
    },
    process: { rss: mem.rss, heapUsed: mem.heapUsed, heapTotal: mem.heapTotal, uptime: process.uptime() },
    host: {
      platform: nodeOs.platform(),
      arch: nodeOs.arch(),
      release: nodeOs.release(),
      hostname: nodeOs.hostname(),
      uptime: nodeOs.uptime(),
    },
    runningSessions: tm.aliveSessionCount(),
    sessions: tm.sessionMemory(),
  };
}

/** Settings → Memory view: stored backend config with secrets redacted to `…Set` booleans. */
interface EmbeddingsView { provider: 'openai' | 'ollama'; url: string; model: string; dimensions?: number; apiKeySet: boolean }
interface MemorySettingsView {
  backend: 'sqlite' | 'libsql' | 'automem';
  sqlite?: { embeddings?: EmbeddingsView };
  libsql?: { url: string; authTokenSet: boolean; embeddings?: EmbeddingsView };
  automem?: { endpoint: string; tokenSet: boolean };
  ranking?: { halfLifeDays?: number; weightByImportance?: boolean; weightByUsage?: boolean };
  maintenance?: { pruneAfterDays?: number; keepImportance?: number; dedupeThreshold?: number; everyHours?: number };
  sharedWrites?: 'open' | 'curated';
  preload?: { enabled: boolean; count?: number };
  updatedAt?: number;
  updatedBy?: string;
}

const CONSOLE_HTML = path.resolve(__dirname, '../public/console.html');
const LANDING_HTML = path.resolve(__dirname, '../public/landing.html');
const WEB_DIST = path.resolve(__dirname, '../web/dist');

/** Who gets the work when a person starts this bet: the runner it names, else the agent that proposed it. */
function betRunner(os: AgentOS, bet: Bet): string | undefined {
  const id = bet.runner ?? (bet.createdBy.startsWith('agent:') ? bet.createdBy.slice('agent:'.length) : '');
  return id !== STRATEGIST_ID && isCodingRuntime(os.agents.get(id)?.runtime) ? id : undefined;
}

/** The agents Agentric ships with: the boot-seeded fleet (department generalists + agent-author) plus
 *  the code-provisioned System machinery spawned by the edge loops (consolidator, strategist; and the
 *  retired skill-scout, improver, analyst). We flag these by id rather than by disk location because they
 *  materialise UNDER the user's agents home, so the `deletable` path check can't tell them apart from a
 *  hand-authored agent — and homes provisioned before this flag existed carry no marker in their on-disk
 *  manifests. The flag drives the console "built-in" badge + delete protection (a System agent is OS
 *  infrastructure a loop depends on, not a user teammate). */
const BUILT_IN_AGENT_IDS = new Set<string>([
  ...BUILTIN_SEED_IDS, CONSOLIDATOR_ID,
  STRATEGIST_ID,
  // Retired in v0.514.0 with the old Insights page; tenants provisioned before that still carry their
  // folders, which must keep reading as System machinery rather than as user teammates.
  'skill-scout', 'improver', 'analyst',
]);


/** The settings behind what the OS pushes to people unasked: the daily digest, the decisions DM and the
 *  proactive alerts (Settings → Reports). */
function reportSettings(os: AgentOS) {
  const lastPosted = os.db.prepare("SELECT MAX(ts) AS t FROM audit_events WHERE type = 'digest.posted'").get<{ t: number | null }>();
  return {
    alertsEnabled: os.settings.insightsAlertsEnabled(),
    digest: { enabled: os.settings.digestEnabled(), channel: os.settings.digestChannel(), discordChannel: os.settings.digestDiscordChannel(), hour: os.settings.digestHour(), slackConfigured: os.settings.slackConfigured(), discordConfigured: os.settings.discordConfigured(), lastPostedAt: lastPosted?.t ?? undefined },
    decisions: { enabled: os.settings.decisionsDigestEnabled(), hour: os.settings.decisionsDigestHour() },
  };
}

/** Read a goal METRIC off a console request body. `metric` is undefined (leave alone), null (clear it) or
 *  the parsed definition. A metric with no name is not a metric — that's how the console clears one. */
function readMetric(b: Record<string, unknown>, current?: GoalMetric): { metric?: GoalMetric | null; error?: string } {
  if (b.metric === undefined) return {};
  const m = b.metric as Record<string, unknown> | null;
  if (m === null || (typeof m === 'object' && m.name !== undefined && !String(m.name ?? '').trim())) return { metric: null };
  const r = parseGoalMetric(m, current);
  // `baselineBy` is left to the store, which knows whether this edit touched the baseline.
  return r.ok ? { metric: { ...r.metric, baselineBy: undefined } } : { error: r.error };
}

/** Re-apply a full snapshot to disk (agent.json + CLAUDE.md) and re-register — the shared revert primitive. */
function applyAgentSnapshot(os: AgentOS, live: AgentManifest, snap: AgentConfigSnapshot): AgentManifest {
  const ag = onDiskManifest(live); // keep out-of-band edits to fields a snapshot doesn't carry
  const next: AgentManifest = {
    ...ag,
    description: snap.description, category: snap.category, icon: snap.icon,
    model: snap.model, effort: snap.effort, permissionMode: snap.permissionMode, outputStyle: snap.outputStyle,
    examplePrompts: snap.examplePrompts.length ? snap.examplePrompts : undefined,
    shellSecrets: snap.shellSecrets.length ? snap.shellSecrets : undefined,
    // Empty ⇒ drop the key ⇒ "everything", which is exactly how a revision predating these fields
    // reads back. So reverting to an old rev restores the pre-curation offer rather than stranding
    // the agent on an empty list.
    skills: snap.skills?.length ? snap.skills : undefined,
    tools: snap.tools?.length ? snap.tools : undefined,
  };
  const { dir: _dir, ...onDisk } = next; // `dir` is set at load, not persisted
  fs.writeFileSync(path.join(ag.dir!, 'agent.json'), JSON.stringify(onDisk, null, 2) + '\n');
  fs.writeFileSync(path.join(ag.dir!, 'CLAUDE.md'), snap.claudeMd);
  os.registerAgent(next);
  return next;
}

/** Agents available for terminal sessions = whatever manifests this instance loaded.
 *  `deletable` = lives under the data home (user-created), so it can be removed; the bundled
 *  examples that ship with the software are read-only. `builtIn` = one of the agents Agentric
 *  provisions itself, so the console can label it as shipped-with-the-software vs. user-authored. */
function terminalAgents(os: AgentOS): { id: string; description: string; category?: string; runtime: string; deletable: boolean; builtIn: boolean; model?: string; effort?: string; examplePrompts?: string[]; icon?: string }[] {
  const userRoot = os.paths ? path.resolve(os.paths.userAgents) + path.sep : null;
  return [...os.agents.values()].map((a) => ({
    id: a.id,
    description: a.description,
    // Organisational grouping label (Engineering / Marketing / …); undefined = uncategorised.
    category: a.category,
    runtime: a.runtime,
    deletable: !!userRoot && !!a.dir && (path.resolve(a.dir) + path.sep).startsWith(userRoot),
    // A code-provisioned agent that ships with Agentric (generalist / agent-author / consolidator).
    builtIn: BUILT_IN_AGENT_IDS.has(a.id),
    // Per-agent runtime tuning (claude-code only) — surfaced so the console can show/edit it.
    model: a.model,
    effort: a.effort,
    // Suggested first tasks for the spawn card (clickable chips that prefill the box).
    examplePrompts: a.examplePrompts,
    // Cosmetic per-agent icon: a library id (lucide name) or raw custom SVG markup.
    icon: a.icon,
  }));
}

export function bootstrap(baseDir: string = path.resolve(__dirname, '..')): AgentOS {
  const os = loadAgentOS('config/agent-os.config.json', baseDir);
  os.registerCapabilities(exampleCapabilities);
  return os;
}

/** Phase A: when on, the app reverse-proxies /terminal/<member>/ to that member's own ttyd. */
const UID_ISOLATION = process.env.AOS_UID_ISOLATION === '1';
/** How long `/api/app/dispatch { wait:true }` blocks for the delegate to finish before telling the app
 *  to poll `/api/app/dispatches`. Kept short so a proxied HTTP request never hangs near client timeouts. */
const APP_DISPATCH_WAIT_MS = 20_000;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Resolve which tenant runtime a request belongs to: explicit `x-aos-tenant` (loopback agent calls)
 *  wins, else the Host subdomain; no signal → the default tenant. */
function resolveRuntime(registry: TenantRegistry, req: http.IncomingMessage): TenantRuntime | undefined {
  const explicit = String(req.headers['x-aos-tenant'] || '').trim().toLowerCase();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0];
  const slug = explicit || registry.slugForHost(host);
  return slug ? registry.get(slug) : registry.default();
}

/** The process's registry, so a request handler can invalidate the app-domain cache after an edit
 *  (there's one registry per process). Set in {@link createHttpServer}. */
let currentRegistry: TenantRegistry | undefined;

export function createHttpServer(registry: TenantRegistry): http.Server {
  currentRegistry = registry;
  const server = http.createServer((req, res) => {
    // Per-request timing (see request-metrics.ts). Recorded on `finish` — the point the response is fully
    // written — and paired with the event-loop lag observed at ARRIVAL, so a route that was merely queued
    // behind a blocking timer isn't mistaken for a slow route. One counter update, no I/O, no DB write.
    const startedNs = process.hrtime.bigint();
    const arrivalStall = requestMetrics.currentStallMs();
    // Name the request as a PHASE too, so a stall caused by a handler is attributed to that handler
    // rather than reading `unattributed`. Safe to hold across the handler's awaits because attribution
    // takes the INNERMOST open phase: a timer that blocks while this request is parked on an await
    // opened later, so it — not this route — is named.
    // A tool that BLOCKS by design (`task_wait`, `ask`, …) parks its request for as long as a human or a
    // delegate takes, so it is open across everything — and being open is not being at fault. It is marked
    // unattributable, or it would collect the blame for every stall on a busy tenant purely by being there.
    // Live proof: the first named stall after this shipped was a 1,153 ms block pinned on
    // `POST /api/tasks/wait`, whose own handler time never exceeds 20 ms.
    const reqTool = String(req.headers['x-aos-tool'] || '').trim();
    const endPhase = requestMetrics.beginPhase(
      `route:${req.method || 'GET'} ${normalizePath((req.url || '/').split('?')[0])}`,
      { attributable: !isBlockingTool(reqTool) },
    );
    res.once('close', endPhase);
    res.once('finish', () => {
      endPhase();
      const ms = Number(process.hrtime.bigint() - startedNs) / 1e6;
      const pathname = (req.url || '/').split('?')[0];
      requestMetrics.observe(req.method || 'GET', pathname, res.statusCode, ms, arrivalStall);
      // The same request, keyed by the agent-facing MCP TOOL that made it (`x-aos-tool`, set by
      // src/memory/memory-mcp.ts). Route timings answer "which endpoint costs the most"; an agent waits
      // on TOOLS, and the two don't map 1:1 — so this is a second dimension, recorded here because this
      // is the one place every request already passes through. Loopback-only in practice; the header is
      // advisory (it buys no authority), and the tool map is capped like the route map.
      const tool = String(req.headers['x-aos-tool'] || '').trim();
      if (tool) requestMetrics.observeTool(tool, res.statusCode, ms, arrivalStall);
      // …and the same header pair, counted per agent per day (src/edge/tool-usage.ts). This is the only
      // place a READ tool is observable at all: the loopback tools sit before the member-auth gate, so
      // the PreToolUse hook never sees them, and only the writing ones audit anything. A Map bump here,
      // never a write — the flush timer in startServer does the I/O.
      // One count per TOOL CALL, not per request: `x-aos-tool-seq` is the request's position within its
      // call, and only the first is counted. A blocking tool polls a route in a loop under one label
      // (`task_wait` every 3s; `task_create({wait:true})` runs that loop under its own name), so counting
      // requests measured how long agents waited, not what they chose to do — on a tenant that created
      // 311 tasks it read `task_create: 1848`. An absent header counts as 1, so a caller that doesn't
      // stamp a seq (an older MCP process outliving a server upgrade) is not silently dropped.
      const usageAgent = String(req.headers['x-aos-agent'] || '').trim();
      const usageTenant = String(req.headers['x-aos-tenant'] || '').trim() || registry.default()?.os.tenant || '';
      const toolSeq = Number(req.headers['x-aos-tool-seq'] ?? 1);
      if (tool && usageAgent && (!Number.isFinite(toolSeq) || toolSeq <= 1)) toolUsage.record(usageTenant, usageAgent, tool);
    });
    // Superadmin control plane — host-independent (bearer-gated), so it sits before tenant routing.
    if ((req.url || '').split('?')[0].startsWith('/api/admin/')) {
      handleControl(registry, req, res).catch((err) => sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) }));
      return;
    }
    // Custom app domains: a request whose Host is bound to a published app serves that app at the domain
    // ROOT — a separate origin from the console, reached WITHOUT a console login (public). Checked before
    // tenant routing so a foreign domain never falls through to the default tenant's console.
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0];
    const appHit = registry.appForHost(host);
    if (appHit) {
      serveAppDomain(appHit.rt.apps, appHit.slug, req, res).catch(() => { if (!res.headersSent) sendJson(res, 502, { error: 'app unavailable' }); });
      return;
    }
    const rt = resolveRuntime(registry, req);
    if (!rt) return sendJson(res, 404, { error: 'no such workspace' });
    handle(rt.os, rt.tm, rt.autos, req, res, rt.ttydPort, rt.slack, rt.discord, rt.apps, rt.clickup, rt.telegram).catch((err) =>
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) }),
    );
  });
  // Terminal (ttyd) WebSocket upgrades, routed into the request's tenant runtime. Flag on (Phase A):
  // route to each member's OWN ttyd, authz-checked. Flag off (local, no nginx): the app reverse-proxies
  // that tenant's shared ttyd itself, so the browser terminal is self-contained. In production nginx
  // fronts /terminal/ and the app never receives these upgrades, so the shared branch is inert there.
  server.on('upgrade', (req, socket, head) => {
    // Custom-domain app WebSocket upgrades route to the bound app at its root (public), before tenant routing.
    const uHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0];
    const uHit = registry.appForHost(uHost);
    if (uHit) return void serveAppDomainUpgrade(uHit.rt.apps, uHit.slug, req, socket, head);
    const rt = resolveRuntime(registry, req);
    if (!rt) return void socket.destroy();
    // Hosted-app WebSocket upgrades (e.g. an app's live channel) route to the app's own port.
    if ((req.url || '').startsWith('/apps/')) return void appUpgrade(rt.os, rt.apps, req, socket, head);
    // Messages push channel (src/edge/chat-socket.ts) — login-gated by the same cookie as the API.
    if ((req.url || '').split('?')[0] === '/api/chat/ws') return void chatUpgrade(rt.os, rt.tm, rt.os.team.resolveSession(parseCookies(req)['aos_sid'] || '') ?? undefined, req, socket);
    if (UID_ISOLATION) terminalUpgrade(rt.os, rt.tm, req, socket, head);
    else sharedTerminalUpgrade(rt.os, rt.tm, rt.ttydPort, req, socket, head);
  });
  return server;
}

/** Superadmin tenant provisioning (CLI/API only). Gated by `AOS_SUPERADMIN_TOKEN`; 503 until set. */
async function handleControl(registry: TenantRegistry, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const want = process.env.AOS_SUPERADMIN_TOKEN || '';
  if (!want) return sendJson(res, 503, { error: 'tenant admin API disabled (set AOS_SUPERADMIN_TOKEN)' });
  const got = String(req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
  // Constant-time compare (equal-length guard first; timingSafeEqual throws on length mismatch).
  const ok = got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
  if (!ok) return sendJson(res, 401, { error: 'bad superadmin token' });

  const p = (req.url || '').split('?')[0];
  const method = req.method || 'GET';
  if (method === 'GET' && p === '/api/admin/tenants') {
    return sendJson(res, 200, { tenants: registry.list() });
  }
  if (method === 'POST' && p === '/api/admin/tenants') {
    const b = await readBody(req);
    const slug = String(b.slug || '');
    const ownerEmail = String(b.ownerEmail || b.owner || '');
    if (!slug || !ownerEmail) return sendJson(res, 400, { error: 'slug and ownerEmail are required' });
    try {
      const { record, loginUrl } = registry.create({ slug, ownerEmail, displayName: b.displayName ? String(b.displayName) : undefined });
      return sendJson(res, 200, { tenant: record, loginUrl });
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  const del = p.match(/^\/api\/admin\/tenants\/([\w-]+)$/);
  if (method === 'DELETE' && del) {
    try {
      const removed = registry.remove(del[1]);
      return sendJson(res, removed ? 200 : 404, removed ? { ok: true } : { error: 'no such tenant' });
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  return sendJson(res, 404, { error: 'not found' });
}

export function startServer(port = Number(process.env.PORT) || 3010): http.Server {
  // Multi-tenant: one process serves many tenants, each a fully isolated runtime (own AgentOS/DB/
  // tmux socket/ttyd/cron/Slack). The registry builds them; requests route by subdomain. The seed
  // (config `tenant`) keeps the legacy un-nested home, so existing single-tenant installs just work.
  const baseDir = path.resolve(__dirname, '..');
  const registry = new TenantRegistry(baseDir, port);
  registry.bootAll();
  // Event-loop lag sampler. Always on: it is two numbers per tick, and its whole value is being already
  // running when someone asks "why is everything slow" — the question that took an ssh session last time.
  requestMetrics.start();
  // A stall that happened while nobody had the metrics page open is still worth knowing about, and the
  // ring is memory-only — so anything past this bar is also written to the audit stream, with the phase
  // that caused it. Deliberately not every stall over 1s (a busy box has those, and an audit row per
  // second of lag is its own problem): only the multi-second blocks that make the console feel dead.
  const STALL_AUDIT_MS = 5_000;
  requestMetrics.onStall((stall) => {
    if (stall.ms < STALL_AUDIT_MS) return;
    const os = registry.default()?.os;
    if (!os) return;
    try {
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: 'system', type: 'loop.stall', data: { ms: stall.ms, phase: stall.phase, at: stall.at } });
      console.log(`  [loop] blocked ${(stall.ms / 1000).toFixed(1)}s during ${stall.phase}`);
    } catch { /* never let the recorder break the sampler */ }
  });

  // Shared, process-wide upkeep timers — each fans out across every tenant runtime.
  // Idle GC (A5): reclaim idle members' uids/ttyds. No-op under the local backend, so always-on is safe.
  // Connector-file retention runs on the same sweep but only every 10 min — one readdir per tenant per pass.
  let lastConnectorPrune = 0;
  const reaper = setInterval(() => {
   const pruneDue = Date.now() - lastConnectorPrune >= 10 * 60_000;
   if (pruneDue) lastConnectorPrune = Date.now();
   registry.forEach((rt) => {
    if (pruneDue) {
      try {
        const pr = requestMetrics.phase('reaper:connectorFiles', () => rt.tm.pruneConnectorFiles());
        if (pr.sessions) rt.os.audit.append({ ts: Date.now(), runId: '-', tenant: rt.os.tenant, principal: 'system', type: 'connectors.pruned', data: { sessions: pr.sessions, files: pr.files } });
      } catch { /* retention must never crash the sweep */ }
      // Per-session $TMPDIR (TerminalManager.sessionTmpRoot): gone with the pane. Audited by count — a
      // janitor that quietly cleans up after a leak hides the leak.
      try {
        const n = requestMetrics.phase('reaper:sessionTmp', () => rt.tm.pruneSessionTmp());
        if (n) rt.os.audit.append({ ts: Date.now(), runId: '-', tenant: rt.os.tenant, principal: 'system', type: 'session.tmp.pruned', data: { sessions: n } });
      } catch { /* retention must never crash the sweep */ }
    }
    try { requestMetrics.phase('reaper:idleSpaces', () => rt.tm.reapIdleSpaces()); } catch { /* never let the sweep crash */ }
    try { requestMetrics.phase('reaper:idleSessions', () => rt.tm.reapIdleSessions()); } catch { /* idle reaper (warm chat + unattended backstop) — never crash the sweep */ }
    // The inverse of the reaper: runs parked because every runtime account was rate-limited, launched as
    // soon as one resets. Same 60s cadence, because a limit reset is only ever known to the minute.
    try { requestMetrics.phase('reaper:capacityQueue', () => rt.tm.retryCapacityQueue()); } catch { /* a parked launch must never crash the sweep */ }
    // Memories held back while an external memory store was down, sent as soon as it answers again.
    void rt.os.memory.flushPending?.().then((r) => {
      if (r.sent || r.rejected) rt.os.audit.append({ ts: Date.now(), runId: '-', tenant: rt.os.tenant, principal: 'system', type: 'memory.outbox.flushed', data: r });
    }).catch(() => { /* retried on the next sweep */ });
   });
  }, 60_000);
  reaper.unref?.();
  // Process janitor: reap ttyd/tmux left behind pointing at tmux sockets that no longer exist, plus agent
  // shells reparented to init by a dead tool call (see ProcessJanitor). Process-wide, not per-tenant — it
  // scans the process table, not any DB. Audited onto the seed tenant with the counts, because a janitor
  // that silently cleans up after a leak hides the leak.
  const janitor = new ProcessJanitor(() => {
    const live = new Set<string>();
    registry.forEach((rt) => { if (rt.os.paths?.tmuxSocket) live.add(rt.os.paths.tmuxSocket); });
    return live;
  }, (connectors, id) => {
    // Only the tenant that owns this connectors folder may answer; a folder no live tenant owns (a test
    // harness, a removed tenant) stays unknown → never reaped.
    let answer: boolean | null = null;
    registry.forEach((rt) => {
      if (answer === null && rt.os.paths && path.resolve(rt.os.paths.connectors) === path.resolve(connectors)) answer = rt.tm.sessionPaneAlive(id);
    });
    return answer;
  });
  // Tool-usage flush. Counters accumulate in memory on the request path and land here — one write per
  // tenant per interval instead of one per agent tool call. 60s bounds what a crash loses to a single
  // interval of a usage histogram, which is not worth a synchronous write on the hot path.
  const usageTimer = setInterval(() => {
    registry.forEach((rt) => {
      try { toolUsage.flush(rt.os.tenant, rt.os.db); } catch { /* a histogram must never crash the box */ }
    });
  }, 60_000);
  usageTimer.unref?.();

  const janitorTimer = setInterval(() => {
    try {
      const r = requestMetrics.phase('janitor:sweep', () => janitor.sweep());
      if (r.ttyd === 0 && r.tmux === 0 && r.shell === 0 && r.claude === 0) return;
      const os = registry.default()?.os;
      console.log(`  [janitor] reaped ${r.ttyd} orphaned ttyd + ${r.tmux} orphaned tmux (unreachable sockets) + ${r.shell} orphaned agent shells (reparented to init) + ${r.claude} pane-less claude`);
      if (os) os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: 'system', type: 'orphan.reaped', data: { ttyd: r.ttyd, tmux: r.tmux, shell: r.shell, claude: r.claude, pending: r.pending } });
    } catch { /* never let the janitor crash the process */ }
  }, 5 * 60_000);
  janitorTimer.unref?.();
  // Self-update watcher (docs/self-update-watch.md). Deliberately BOX-scoped, not per-tenant: the git
  // checkout is one thing shared by every runtime in this process, so N tenants would card N times for
  // one fact. It runs against the SEED tenant — whose owner is the person with shell on the box and the
  // only one who can act on it. Cadence is checked here but enforced by the watcher's own last-run
  // stamp, matching the dreaming/maintenance pattern.
  let lastUpdateWatch = 0;
  const updateWatchTimer = setInterval(() => {
    const rt = registry.default();
    if (!rt) return;
    try {
      const cfg = rt.os.settings.updateWatch();
      if (cfg.mode === 'off') return;
      if (Date.now() - lastUpdateWatch < cfg.everyHours * 3_600_000) return;
      lastUpdateWatch = Date.now();
      void new UpdateWatch(rt.os, rt.tm).run().catch(() => { /* the watcher never throws; belt and braces */ });
    } catch { /* never let the watcher crash the upkeep loop it shares */ }
  }, 15 * 60_000);
  updateWatchTimer.unref?.();

  // Agent-runtime CLI watcher (the `claude` binary every session launches). Box-scoped for the same
  // reason as the self-update watcher — one binary, one fact — and on the same seed-tenant runtime.
  // Kept as a SEPARATE watcher and setting rather than folded into the one above, because the risk
  // differs: a CLI upgrade can add tools the gate hook has no routing row for. See edge/runtime-update-watch.ts.
  let lastRuntimeWatch = 0;
  const runtimeWatchTimer = setInterval(() => {
    const rt = registry.default();
    if (!rt) return;
    try {
      const cfg = rt.os.settings.runtimeWatch();
      if (cfg.mode === 'off') return;
      if (Date.now() - lastRuntimeWatch < cfg.everyHours * 3_600_000) return;
      lastRuntimeWatch = Date.now();
      void new RuntimeUpdateWatch(rt.os, rt.tm).run().catch(() => { /* the watcher never throws; belt and braces */ });
    } catch { /* never let the watcher crash the upkeep loop it shares */ }
  }, 15 * 60_000);
  runtimeWatchTimer.unref?.();

  // Memory upkeep + consolidation: hourly check per tenant; each is a no-op unless that tenant opted in.
  const lastMaint = new Map<string, number>();
  const lastConsolidate = new Map<string, number>();
  const upkeep = setInterval(() => registry.forEach((rt) => {
    const { os } = rt;
    // Audit MIRROR retention. The JSONL sink keeps every event forever; this bounds the queryable copy so
    // the DB plateaus instead of growing with tenant lifetime (instawp: ~3 MB/day → 195 MB of a 336 MB DB
    // in 45 days). Batched inside pruneAuditMirror so one pass can't hold the write lock; a backlog just
    // drains over the next few hours. Audited — a sweep that silently deletes rows is not auditable.
    try {
      const days = os.settings.auditRetentionDays();
      const dropped = requestMetrics.phase('upkeep:auditRetention', () => pruneAuditMirror(os.db, days));
      if (dropped > 0) {
        os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: 'system', type: 'audit.mirror.pruned', data: { rows: dropped, keepDays: days } });
      }
    } catch { /* never let retention crash upkeep */ }
    const m = os.settings.memoryConfig()?.maintenance;
    if (m && (m.pruneAfterDays || m.dedupeThreshold != null)) {
      const everyMs = (m.everyHours && m.everyHours > 0 ? m.everyHours : 24) * 3_600_000;
      if (Date.now() - (lastMaint.get(os.tenant) || 0) >= everyMs) {
        lastMaint.set(os.tenant, Date.now());
        void os.runMemoryMaintenance('scheduler').catch(() => { /* never let upkeep crash the server */ });
      }
    }
    const everyHours = os.settings.consolidationEveryHours();
    if (everyHours) {
      // DURABLE cadence: `lastConsolidate` is in-memory, so a restart (every deploy) would empty it and fire
      // a BILLED consolidator run immediately. Seed it once per process from the last real run.
      if (!lastConsolidate.has(os.tenant)) {
        const last = os.db.prepare("SELECT MAX(ts) AS t FROM audit_events WHERE type IN ('learning.consolidated', 'learning.dreamed')").get<{ t: number | null }>();
        lastConsolidate.set(os.tenant, last?.t ?? 0);
      }
      if (Date.now() - (lastConsolidate.get(os.tenant) || 0) >= everyHours * 3_600_000) {
        lastConsolidate.set(os.tenant, Date.now());
        // The memory gardener over new episodes + lessons; no-ops when there is too little to be worth a run.
        void new Consolidation(os, rt.tm).run('automation:consolidation').catch(() => { /* never let the scheduler crash the server */ });
      }
    }
    // Daily digest — the "what got done today" standup. Rides this same hourly tick but gates its own
    // Slack post (enabled + channel + past digestHour + not yet posted today); the dashboard/KB render
    // live on demand, so nothing here is needed to keep them fresh. No-op unless the tenant opted in.
    void new Digest(os).maybePostEod(new Date(), registry.consoleOrigin(os.tenant)).catch(() => { /* never let the digest crash the scheduler */ });
    // Decisions digest — each person's "what is still waiting on YOU" DM, once a day at decisionsDigestHour,
    // only for someone with an item 4h+ old (src/edge/decisions.ts). Default on; self-guarded per member/day.
    void maybeSendDecisions(os, rt.tm, (m, text) => deliverDecisionsDM(os, rt.slack, rt.discord, m, text), registry.consoleOrigin(os.tenant))
      .catch(() => { /* never let the digest crash the scheduler */ });
    // Proactive intelligence alerts — the OS comes to the owner. Detect notable conditions (struggling
    // agent, recurring rejections, success drop), push each NEW one (past its per-key cooldown) as an
    // admins' Inbox card + DM. No-op if disabled or nothing warrants attention.
    if (os.settings.insightsAlertsEnabled()) {
      try {
        const origin = registry.consoleOrigin(os.tenant);
        for (const alert of requestMetrics.phase('upkeep:alerts', () => pendingAlerts(os))) {
          rt.tm.postInsightAlert(alert);
          os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: 'system', type: 'insights.alert', data: { key: alert.key, severity: alert.severity } });
          void notifyInsightAlert(os, rt.slack, rt.discord, origin, alert).catch(() => { /* DM is best-effort */ });
        }
      } catch { /* never let alerting crash the scheduler */ }
    }
  }), 3_600_000);
  upkeep.unref?.();

  const server = createHttpServer(registry);
  server.listen(port, () => {
    console.log(`\n  Agentric console → http://localhost:${port}`);
    console.log(`  tenants: ${registry.list().map((t) => t.slug).join(', ') || '(none)'}\n`);
  });
  // Reap every tenant's ttyd + background services on graceful close AND systemd's SIGINT/SIGTERM.
  server.on('close', () => registry.stopAll());
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      registry.stopAll();
      process.exit(0);
    });
  }
  return server;
}

/**
 * The wait an agent gets for free when it asks a human for something (`connection_request` /
 * `secret_request`): resume its conversation when the human delivers or dismisses. Best-effort — a run with
 * no resumable transcript, or a condition already true, simply gets no wait. Returns the wait id.
 */
async function autoWait(autos: Automations, tm: TerminalManager, session: string, agent: string, spec: WaitSpec, reasoning: string): Promise<string | undefined> {
  const transcript = tm.sessionClaudeId(session);
  if (!transcript) return undefined;
  const then = reasoning.trim()
    ? `Carry on with what you needed it for: ${reasoning.trim()}`
    : `Carry on with the work you needed ${spec.label} for.`;
  const out = await autos.waits.create({ agent, sessionId: session, transcript, runAs: tm.sessionRunAs(session) ?? null, spec, then, origin: 'auto' }).catch(() => undefined);
  return out && out.ok && out.status !== 'already' ? out.id : undefined;
}

/**
 * The run a `blocked_on: 'scheduled'` task waits for: one of the agent's OWN pending one-shot runs (the
 * `schedule` tool). `scheduled` is quiet everywhere on the strength of that run, so it is never taken on the
 * agent's word — no pending run, no scheduled wait. With several pending and no id named, the one whose
 * instruction mentions the task wins; otherwise the agent is asked which.
 */
export function pendingScheduledRun(autos: Automations, agent: string, taskId: string, scheduleId?: string, now = Date.now()): { at: number; ref: string } | { error: string } {
  const pending = autos.list()
    .filter((a) => a.type === 'once' && a.agentId === agent && a.enabled && !a.lastFiredAt && (a.runAt ?? 0) > now)
    .sort((x, y) => (x.runAt ?? 0) - (y.runAt ?? 0));
  if (scheduleId) {
    const a = pending.find((x) => x.id === scheduleId);
    return a ? { at: a.runAt!, ref: a.id } : { error: `"${scheduleId}" is not a pending scheduled run of yours (it may have fired, been cancelled, or belong to another agent).` };
  }
  if (!pending.length) {
    return { error: 'Nothing is scheduled to finish this task. blockedOn:"scheduled" means a run of yours is ALREADY due to finish it: call `schedule` first (pass taskId and it marks the task for you). If the task should simply start later, leave it todo and set `start` instead.' };
  }
  const named = pending.filter((a) => a.task.includes(taskId));
  const pick = named.length === 1 ? named[0] : pending.length === 1 ? pending[0] : undefined;
  if (!pick) return { error: `You have ${pending.length} pending scheduled runs (${pending.map((a) => a.id).join(', ')}) — say which one finishes this task with scheduleId.` };
  return { at: pick.runAt!, ref: pick.id };
}

async function handle(os: AgentOS, tm: TerminalManager, autos: Automations, req: http.IncomingMessage, res: http.ServerResponse, ttydPort?: number, slack?: SlackSocket, discord?: DiscordSocket, appSup?: AppSupervisor, clickup?: ClickupIngress, telegram?: TelegramSocket): Promise<void> {
  const url = new URL(req.url || '/', 'http://localhost');
  const p = url.pathname;
  const method = req.method || 'GET';

  // /terminal/ → the ttyd browser terminal. Flag-on (Phase A): proxy to the member's OWN ttyd
  // (/terminal/<space>/…), authz-checked. Flag-off (local, no nginx): proxy the single shared ttyd so
  // the terminal works self-contained, with the same cookie + per-session attach authz nginx enforces.
  if (UID_ISOLATION && p.startsWith('/terminal/')) return terminalProxy(os, tm, req, res);
  if (!UID_ISOLATION && ttydPort && p.startsWith('/terminal/')) return sharedTerminalProxy(os, tm, ttydPort, req, res);

  // /apps/<slug>/… → the hosted-app reverse proxy. Login-gated (any member may open an app in v1),
  // cold-starts the app if needed, strips the /apps/<slug> prefix, and injects the trusted identity
  // headers. See docs/apps-plan.md §3.2.
  if (appSup && p.startsWith('/apps/')) return appProxy(os, appSup, req, res);

  if (method === 'GET' && (p === '/' || p === '/index.html')) {
    const idx = path.join(WEB_DIST, 'index.html');
    return sendFile(res, fs.existsSync(idx) ? idx : CONSOLE_HTML, 'text/html; charset=utf-8');
  }
  // /v2 — the isolated agent-first console (its own Vite entry, web/dist/v2.html). Served like '/':
  // a public SPA shell; its /api/* calls carry the same aos_sid cookie. Distinct from the classic
  // console at '/', which is untouched. See web/src/v2/.
  if (method === 'GET' && (p === '/v2' || p === '/v2/' || p === '/v2.html')) {
    const idx = path.join(WEB_DIST, 'v2.html');
    if (fs.existsSync(idx)) return sendFile(res, idx, 'text/html; charset=utf-8');
    return end(res, 404);
  }
  if (method === 'GET' && p === '/health') return sendJson(res, 200, { ok: true, tenant: os.tenant, name: os.tenantName, version: VERSION });
  // Public marketing landing page — a standalone static HTML doc (no auth, no React). Served straight
  // off disk from public/landing.html so it can be iterated on without a web build. Distinct from the
  // console SPA at '/', which stays the app.
  if (method === 'GET' && p === '/landing') {
    if (fs.existsSync(LANDING_HTML)) return sendFile(res, LANDING_HTML, 'text/html; charset=utf-8');
    return end(res, 404);
  }
  // static assets from the built React app (web/dist)
  if (method === 'GET' && (p.startsWith('/assets/') || /\.(js|css|svg|png|ico|woff2?|json|map)$/.test(p))) {
    const file = path.join(WEB_DIST, p.replace(/^\/+/, ''));
    if (file.startsWith(WEB_DIST) && fs.existsSync(file) && fs.statSync(file).isFile()) return sendFile(res, file, mime(file));
    return end(res, 404);
  }
  if (method === 'GET' && p === '/favicon.ico') return end(res, 204);

  // ── auth: magic-link landing + session introspection (the only PUBLIC /api routes) ──────────
  // Magic links use a two-step landing so a link preview / scanner / mail-gateway that GETs the
  // URL can't burn the one-time token before the human clicks. GET only PEEKS (renders a confirm
  // page); the token is consumed only by the POST the "Continue" button fires — which bots don't do.
  if (method === 'GET' && p === '/accept') {
    const token = url.searchParams.get('token') || '';
    const peek = os.team.peekToken(token);
    if (!peek) return redirect(res, '/?login=invalid');
    return sendHtml(res, 200, acceptLandingHtml(peek.email, token, os.settings.branding().accentColor));
  }
  if (method === 'POST' && p === '/accept') {
    // A member with two-factor on gets a PENDING session: the cookie is set, but resolveSession refuses
    // it until POST /api/auth/2fa/verify swaps it for a full one — so a leaked link alone signs no one in.
    const accepted = os.team.acceptToken(url.searchParams.get('token') || '', { mfaRequired: (id) => os.mfa.enabled(id) });
    if (!accepted) return redirect(res, '/?login=invalid');
    if (accepted.mfaPending) {
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: accepted.member.email, type: 'auth.2fa.challenged', data: { member: accepted.member.id } });
    }
    res.writeHead(302, { location: '/', 'set-cookie': sessionCookie(accepted.sid) });
    res.end();
    return;
  }
  if (method === 'GET' && p === '/api/auth/me') {
    const m = memberFor(os, req);
    if (!m) {
      // Half signed in (link used, 2FA code owed): still a 401 — nginx's auth_request and every gate
      // treat it as logged out — but the console learns to ask for the code instead of a new link.
      const pending = os.team.resolvePendingSession(parseCookies(req)['aos_sid'] || '');
      if (pending) return sendJson(res, 401, { error: 'two-factor code required', mfaRequired: true, email: pending.email });
      return sendJson(res, 401, { error: 'not authenticated' });
    }
    // Sliding session: re-stamp the cookie on every app load (the SPA GETs this on mount) so an active
    // user's 30-day browser cookie never lapses. Pairs with the DB-side slide in TeamStore.resolveSession
    // — restamping the cookie alone would outlive the server row, sliding the row alone would outlive the
    // cookie; both together keep an active user logged in indefinitely.
    const sid = parseCookies(req)['aos_sid'];
    const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' };
    if (sid) headers['set-cookie'] = sessionCookie(sid);
    res.writeHead(200, headers);
    // navPins + agentPins ride along on the auth payload (not a separate fetch) so the sidebar's pinned layout is
    // known at first shell paint — no flash of the default nav before a follow-up request lands.
    // twoFactor.nag: whether to show the "turn on two-factor" reminder now (workspace cadence policy).
    const twoFactor = { enabled: os.mfa.enabled(m.id), nag: os.mfa.nagDue(m.id, os.settings.twoFactorPolicy(), os.team.sessionNagSeen(sid || '')) };
    res.end(JSON.stringify({ member: m, navPins: os.team.navPins(m.id), agentPins: os.team.agentPins(m.id), twoFactor }));
    return;
  }
  // Second step of a 2FA sign-in: the pending cookie + a 6-digit authenticator code (or a recovery
  // code) → a fresh full session. Public by necessity (the caller isn't signed in yet); bounded by
  // MFA_MAX_ATTEMPTS per pending session (then it's destroyed and a new link is needed) and per IP.
  if (method === 'POST' && p === '/api/auth/2fa/verify') {
    const sid = parseCookies(req)['aos_sid'] || '';
    const pending = os.team.resolvePendingSession(sid);
    if (!pending) return sendJson(res, 401, { error: 'Sign-in expired — request a fresh link', expired: true });
    if (!allowMfaAttempt(req)) return sendJson(res, 429, { error: 'Too many attempts — wait a few minutes' });
    const b = await readBody(req);
    const r = os.mfa.verify(pending.id, String(b.code ?? ''));
    if (!r.ok) {
      const remaining = os.team.recordMfaFailure(sid);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: pending.email, type: 'auth.2fa.failed', data: { member: pending.id, remaining } });
      if (remaining === 0) {
        res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'set-cookie': clearCookie() });
        res.end(JSON.stringify({ error: 'Too many wrong codes — request a fresh sign-in link', expired: true }));
        return;
      }
      return sendJson(res, 401, { error: 'That code is not right', remaining });
    }
    const full = os.team.completeMfa(sid);
    if (!full) return sendJson(res, 401, { error: 'Sign-in expired — request a fresh link', expired: true });
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: pending.email, type: 'auth.2fa.verified', data: { member: pending.id, via: r.via, recoveryRemaining: r.recoveryRemaining } });
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'set-cookie': sessionCookie(full) });
    res.end(JSON.stringify({ ok: true, via: r.via, recoveryRemaining: r.recoveryRemaining }));
    return;
  }
  // Per-tenant console branding (accent colour + favicon badge). PUBLIC + display-only (no secrets):
  // the SPA fetches this on mount — before any session exists — so the login screen and the browser-tab
  // favicon are already tenant-coloured. `tenantName` lets the favicon fall back to the tenant's initial.
  if (method === 'GET' && p === '/api/branding') {
    const b = os.settings.branding();
    return sendJson(res, 200, { tenant: os.tenant, tenantName: os.tenantName, accentColor: b.accentColor, badge: b.badge });
  }
  // Self-service recovery: a member who lost their session (new device, cleared cookies, expired
  // window) asks for a fresh sign-in link WITHOUT needing an admin to mint one. Public + neutral: we
  // ALWAYS return { ok: true } regardless of whether the email is a real member, so this can't be used
  // to enumerate accounts. A known member gets a fresh 7-day magic-link delivered out-of-band — DM'd to
  // their linked Slack/Discord (identity map) AND written to server.log (the always-available fallback,
  // matching how the owner-seed link is surfaced). Rate-limited per email + client IP.
  if (method === 'POST' && p === '/api/auth/request-link') {
    const b = await readBody(req);
    const email = String(b.email || '').trim().toLowerCase();
    if (email && email.includes('@') && allowLinkRequest(email, req)) {
      const issued = os.team.issueLoginLink(email); // null when no such member — stays silent
      if (issued) {
        const link = linkFor(req, issued.token);
        let dms = 0;
        if (slack && discord) dms = await notifyLoginLink(os, slack, discord, issued.member, link);
        console.log(`[auth] sign-in link requested for ${email} — ${dms} DM(s) sent: ${link}`);
        os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: email, type: 'auth.link.requested', data: { member: issued.member.id, dms } });
      } else {
        os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: email, type: 'auth.link.requested', data: { unknown: true } });
      }
    }
    return sendJson(res, 200, { ok: true });
  }
  if (method === 'POST' && p === '/api/auth/logout') {
    const sid = parseCookies(req)['aos_sid'];
    if (sid) os.team.destroySession(sid);
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'set-cookie': clearCookie() });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // ── ClickUp ingress (PUBLIC — authenticated by the workspace ClickUp webhook secret) ──────────
  // A ClickUp Automation ("comment posted" → POST /hooks/clickup?key=…&task_id={{task.id}}) drives the
  // native ClickUp ingress: fetch the comment, route `/agentname` (continuity via clickup_threads), and
  // post the agent's reply. Sits BEFORE the generic /hooks/<id> so 'clickup' isn't read as an automation id.
  if (method === 'POST' && p === '/hooks/clickup') {
    const secret = os.settings.clickupWebhookSecret();
    if (!secret) return sendJson(res, 503, { error: 'ClickUp webhook secret not configured (Settings → Integrations)' });
    const key = url.searchParams.get('key') || String(req.headers['x-hook-key'] || '');
    if (key !== secret) return sendJson(res, 401, { error: 'invalid key' });
    if (!clickup) return sendJson(res, 503, { error: 'clickup not available' });
    const taskId = (url.searchParams.get('task_id') || '').replace(/[^A-Za-z0-9]/g, '');
    const payload = await readBody(req);
    const out = await clickup.dispatch(taskId, payload);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: 'clickup', type: 'trigger.clickup', data: { task: taskId, status: out.status, sessions: out.sessions?.length ?? 0 } });
    return sendJson(res, out.ok ? 200 : 400, { ok: out.ok, status: out.status, sessions: out.sessions ?? [] });
  }

  // ── inbound webhooks (PUBLIC — authenticated by the automation's own secret key) ────────────
  const hookMatch = p.match(/^\/hooks\/([\w-]+)$/);
  if (method === 'POST' && hookMatch) {
    const key = url.searchParams.get('key') || String(req.headers['x-hook-key'] || '');
    // The RAW bytes, not the parsed object: a body signature is over what the source actually sent, and
    // re-serializing the parse would change key order/whitespace and never match. Headers + query ride
    // along too — the event name, delivery id and signature all live outside the JSON body.
    const raw = await readRawBody(req);
    let json: Record<string, any> = {};
    try { const v = JSON.parse(raw || '{}'); if (v && typeof v === 'object') json = v; } catch { /* non-JSON body: still authenticate + fire, just with no readable fields */ }
    const out = autos.fireWebhook(hookMatch[1], key, json, { headers: req.headers, query: url.searchParams, rawBody: raw });
    return sendJson(res, out.status, out.body);
  }

  // ── public artifact share (PUBLIC — authenticated by the artifact's own unguessable token) ──────
  // An owner/admin/producer mints a login-free link to ONE published deliverable; anyone with the URL
  // views/downloads it. Sits BEFORE the member gate like /hooks, and is authenticated the same way — by
  // an unguessable secret in the URL rather than a cookie. Host-scoped to this tenant (the registry has
  // already routed us into the right runtime), so a token only resolves within its own tenant's gallery.
  // Serves bytes inline; `?file=` selects a sibling (future multi-file `kind:'site'`).
  const sharedMatch = p.match(/^\/shared\/([A-Za-z0-9_-]+)$/);
  if (method === 'GET' && sharedMatch) {
    const a = os.artifacts.getByToken(sharedMatch[1]);
    if (!a) return end(res, 404);
    const resolved = os.artifacts.readPath(a.id, url.searchParams.get('file') || undefined);
    if (!resolved) return end(res, 404);
    // Audit only the primary (non-range) fetch — media scrubbing fires many range requests for one view.
    if (!req.headers['range']) os.audit.append({ ts: Date.now(), runId: a.sessionId, tenant: os.tenant, principal: 'public', type: 'artifact.share.viewed', data: { id: a.id, file: resolved.filename } });
    return streamArtifactFile(req, res, resolved, { sandbox: true });
  }

  // ── Composio ingress (PUBLIC — verified by the Composio webhook signing secret) ───────────────
  // Composio Webhook Triggers V2 POST app events (Slack message/DM, …) here. Verify the Svix-style
  // signature, parse the event, and fire matching `composio` automations → governed agent sessions.
  if (method === 'POST' && p === '/triggers/composio') {
    const secret = os.settings.composioWebhookSecret();
    if (!secret) return sendJson(res, 503, { error: 'composio webhook secret not configured (Settings → Integrations)' });
    const raw = await readRawBody(req);
    if (!verifyComposioWebhook(secret, req.headers, raw)) return sendJson(res, 401, { error: 'invalid signature' });
    let body: unknown;
    try { body = JSON.parse(raw || '{}'); } catch { return sendJson(res, 400, { error: 'invalid json' }); }
    const event = parseComposioEvent(body);
    const out = autos.fireComposio(event);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: 'composio', type: 'trigger.composio', data: { trigger: event.triggerSlug, toolkit: event.toolkit, fired: out.fired } });
    return sendJson(res, 200, { ok: true, ...out });
  }

  // ── session-scoped agent endpoints (PUBLIC, like /hooks) ─────────────────────
  // Called by in-session hooks / the memory MCP server AS THE AGENT, over loopback, with no
  // cookie — so they must sit before the member gate. Each is scoped to a REAL session row
  // (and memory derives the agent from that row, never trusting a client-supplied id), the same
  // loopback-trust model the gate-hook was always meant to use.
  //
  // 0d: each also verifies the per-session bearer secret (header `X-AOS-Secret`), minted at spawn and
  // exported into the session env. So a forged/guessed session id alone can't gate, recall/remember,
  // ask, or report AS another session — the caller must hold that session's secret.
  const sessionSecretOk = (sessionId: string): boolean => tm.verifySessionSecret(sessionId, String(req.headers['x-aos-secret'] || ''));
  if (method === 'POST' && p === '/api/gate') {
    const b = await readBody(req);
    const sessionId = String(b.sessionId || '');
    if (!tm.hasSession(sessionId)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(sessionId)) return sendJson(res, 403, { error: 'bad session secret' });
    // A native Claude Code sub-agent's tool call carries `agent_type`/`agent_id` on the PreToolUse hook
    // input (the gate hook forwards them). Present ⇒ this governed effect came from a sub-agent of the
    // session; thread it into the audit trail. Absent for a normal top-level tool call.
    const subagent = b.subagentType ? { type: String(b.subagentType), id: b.subagentId ? String(b.subagentId) : undefined } : undefined;
    const result = tm.gate(
      sessionId,
      String(b.agent || ''),
      String(b.capability || ''),
      (b.args && typeof b.args === 'object') ? b.args : {},
      String(b.reasoning || ''),
      subagent,
    );
    return sendJson(res, 200, result);
  }
  const gateMatch = p.match(/^\/api\/gate\/([\w-]+)$/);
  if (method === 'GET' && gateMatch) return sendJson(res, 200, { status: tm.gateStatus(gateMatch[1]) });

  // Policy preview: the agent asks what it's allowed to do BEFORE attempting it. Pure dry-run of the
  // same classify() the gate uses — no approval card, no audit, no side effect.
  // Directory lookup (the `directory_lookup` OS tool): a session resolves teammates by name/email →
  // member + their external accounts (slack/discord/github/email), so an agent knows who to reach on
  // which channel. Session-secret gated like the other agent loopback routes; read-only.
  if (method === 'GET' && p === '/api/agent/directory') {
    const session = url.searchParams.get('session') || '';
    if (!tm.sessionAgent(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const q = url.searchParams.get('q') || '';
    const members = os.team.searchMembers(q, Number(url.searchParams.get('limit')) || 10).map((m) => ({
      id: m.id,
      name: m.name,
      email: m.email,
      role: m.role,
      identities: os.team.externalIdsFor(m.id).map((i) => ({ provider: i.provider, externalId: i.externalId })),
    }));
    return sendJson(res, 200, { members });
  }
  // Fleet roster — the OTHER agents this session can hand work to (the agent-discovery primitive backing
  // `list_agents`). Session-secret gated like the other agent loopback routes; read-only. Excludes the
  // caller and non-claude-code (mock) agents, so an agent only sees peers it can actually delegate to.
  if (method === 'GET' && p === '/api/agent/roster') {
    const session = url.searchParams.get('session') || '';
    const self = tm.sessionAgent(session);
    if (!self) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const agents = [...os.agents.values()]
      .filter((a) => isCodingRuntime(a.runtime) && a.id !== self)
      .map((a) => ({ id: a.id, description: a.description, category: a.category }));
    return sendJson(res, 200, { agents });
  }
  // Status line (the `statusline.js` bar in a governed claude TUI): live governance for THIS run —
  // how many approvals it's blocked on and which human identity it acts as. Session-secret gated like
  // the other agent loopback routes; read-only. Kept cheap: it's polled on the TUI refreshInterval.
  if (method === 'GET' && p === '/api/agent/status') {
    const session = url.searchParams.get('session') || '';
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const pending = os.approvals.pending(os.tenant).filter((a) => a.runId === session).length;
    const runAsId = tm.sessionRunAs(session);
    const runAs = runAsId ? os.team.getMember(runAsId)?.name ?? null : null;
    return sendJson(res, 200, { agent, pending, runAs });
  }
  if (method === 'GET' && p === '/api/agent/policy') {
    const session = url.searchParams.get('session') || '';
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    // The REAL governed surface (structural + canonical capabilities), NOT os.registry — that only holds
    // the demo execution plugins (echo.run/stripe.refund/…) so the zero-dep demo runs, and surfacing them
    // to a live agent as its "capabilities" was pure noise it couldn't act on. Each verdict is the dry-run
    // of the JSON policy for empty args (the base outcome); host-egress + file-write guards apply ADDITIONAL
    // engine-level tightening at gate time (args/host dependent), so this is a floor, not the last word.
    const capabilities = governedCapabilities().map((c) => {
      const d = tm.policyCheck(session, agent, c.id, {});
      return {
        id: c.id,
        description: c.description,
        effect: d.effect,
        level: d.effect === 'approve' ? d.level : undefined,
      };
    });
    // Expose the raw ruleset + default so an agent can craft a precise `policy_propose` delta (which rule
    // to tighten/reorder, or where a new guardrail fits). Read-only; it's the agent's own governing policy.
    const doc = os.policy instanceof JsonPolicyEngine ? os.policy.document : undefined;
    return sendJson(res, 200, { policy: os.policy.id, capabilities, rules: doc?.rules, default: doc?.default, editable: !!doc });
  }
  if (method === 'POST' && p === '/api/agent/policy/check') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const capability = String(b.capability || '').trim();
    if (!capability) return sendJson(res, 400, { error: 'capability is required' });
    const args = b.args && typeof b.args === 'object' ? (b.args as Record<string, unknown>) : {};
    return sendJson(res, 200, { decision: tm.policyCheck(String(b.session), agent, capability, args) });
  }
  // Agent PROPOSES a constrained, TIGHTEN-ONLY policy change (`policy_propose`) — the governance sibling of
  // skill_propose/host_propose. Validated up front (applyProposal refuses any loosening); a valid proposal
  // posts an owner-addressed 'policy.proposal' card and applies NOTHING until an owner approves. Pre-auth
  // loopback, session-secret gated (agent resolved from the session row, never trusted from the body).
  if (method === 'POST' && p === '/api/agent/policy/propose') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const kind = String(b.kind || '').trim();
    if (!['tighten', 'reorder', 'add'].includes(kind)) return sendJson(res, 400, { error: 'kind must be tighten, reorder, or add' });
    const capability = String(b.capability || '').trim();
    if (!capability) return sendJson(res, 400, { error: 'capability is required' });
    const when = b.when && typeof b.when === 'object'
      ? { arg: String((b.when as Record<string, unknown>).arg || ''), op: String((b.when as Record<string, unknown>).op || '') as never, value: (b.when as Record<string, unknown>).value as never }
      : undefined;
    const outcome = b.action
      ? { action: String(b.action) as never, ...(String(b.action) === 'ask' ? { approver: String(b.approver || 'admin') as never } : {}) }
      : undefined;
    const delta = { kind: kind as never, match: { capability, ...(when ? { when } : {}) }, ...(outcome ? { outcome } : {}) };
    const out = tm.proposePolicy(session, agent, delta, b.rationale != null ? String(b.rationale) : undefined);
    return sendJson(res, out.ok ? 200 : 400, out);
  }

  // Agent proposes a NEW automation for a human to approve — the automations twin of policy/propose.
  // Nothing is created until an owner/admin approves (POST /api/automations/proposals/:id/approve); the
  // spec lives in the review card. Pre-auth loopback, session-secret gated.
  if (method === 'POST' && p === '/api/agent/automation/propose') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    // `action` = pause / resume / delete an existing automation — the lifecycle lane. Same card, same
    // human approval; checked against the live automation now so a no-op (pausing a paused one) is
    // refused here rather than shown to a reviewer.
    if (b.action != null && String(b.action).trim() && String(b.action) !== 'edit') {
      const action = String(b.action).trim() as AutomationLifecycle;
      if (!LIFECYCLE_ACTIONS.includes(action)) return sendJson(res, 400, { ok: false, error: `action must be one of ${LIFECYCLE_ACTIONS.join(', ')} (or omit it to create/edit)` });
      const ref = String(b.editOf ?? '').trim();
      if (!ref) return sendJson(res, 400, { ok: false, error: `to ${action} an automation, pass its id as editOf (find it with automation_list)` });
      const target = autos.get(ref);
      if (!target) return sendJson(res, 404, { ok: false, error: `no automation "${ref}" — check the id with automation_list` });
      const plan = planAutomationLifecycle(target, action);
      if ('error' in plan) return sendJson(res, 400, { ok: false, error: plan.error });
      const before = editStateOf(target);
      const out = tm.postAutomationLifecycleProposal(session, agent, {
        editOf: target.id, action, base: automationEditBase(target), before: { ...before, enabled: target.enabled },
        spec: { agentId: target.agentId, type: target.type as ProposedAutomation['type'], ...before } as ProposedAutomation, preview: plan.preview,
      }, b.rationale != null ? String(b.rationale) : undefined);
      return sendJson(res, out.ok ? 200 : 400, { ...out, lifecycle: action });
    }
    // `editOf` = an EDIT to an existing automation (the "Edit with agent" lane): only the fields the agent
    // sent change, merged over the live automation and validated now, so a proposal that could not be
    // applied is refused here rather than at approve time.
    if (b.editOf != null && String(b.editOf).trim()) {
      const target = autos.get(String(b.editOf).trim());
      if (!target) return sendJson(res, 404, { ok: false, error: `no automation "${String(b.editOf).trim()}" — check the id` });
      const str = (v: unknown) => (v != null ? String(v) : undefined);
      const plan = planAutomationEdit(target, {
        name: str(b.name), schedule: str(b.schedule), filter: str(b.filter), task: str(b.task), runAs: str(b.runAs),
        precheck: str(b.precheck),
        mode: b.mode === 'headless' || b.mode === 'interactive' ? b.mode : undefined,
      }, (ref) => os.team.resolveMemberRef(ref)?.id, (id) => os.team.getMember(id)?.name || os.team.getMember(id)?.email || id);
      if ('error' in plan) return sendJson(res, 400, { ok: false, error: plan.error });
      // A proposed pre-check is held to the same policy test the editor applies, now rather than at approve.
      if (plan.after.precheck && plan.after.precheck !== target.precheck) {
        const refused = autos.checkPrecheck(target.agentId, target.id, plan.after.precheck);
        if (refused) return sendJson(res, 400, { ok: false, error: refused });
      }
      const out = tm.postAutomationEditProposal(session, agent, {
        editOf: target.id, agentId: target.agentId, type: target.type as ProposedAutomation['type'], base: automationEditBase(target),
        before: { ...plan.before }, after: plan.after, changes: plan.changes, preview: plan.preview,
      }, b.rationale != null ? String(b.rationale) : undefined);
      return sendJson(res, out.ok ? 200 : 400, { ...out, edit: true });
    }
    const spec = {
      agentId: b.agentId != null ? String(b.agentId) : '',
      name: String(b.name || ''),
      type: (['cron', 'webhook', 'composio', 'slack', 'discord'].includes(String(b.type)) ? String(b.type) : 'cron') as ProposedAutomation['type'],
      schedule: b.schedule != null ? String(b.schedule) : undefined,
      filter: b.filter != null ? String(b.filter) : undefined,
      task: String(b.task || ''),
      mode: (b.mode === 'headless' || b.mode === 'interactive' ? b.mode : undefined) as ProposedAutomation['mode'],
      runAs: b.runAs != null ? String(b.runAs) : undefined,
      precheck: b.precheck != null && String(b.precheck).trim() ? String(b.precheck).trim() : undefined,
    };
    if (spec.precheck) {
      if (spec.type !== 'cron') return sendJson(res, 400, { ok: false, error: 'a pre-check is only for a cron automation' });
      const refused = autos.checkPrecheck(spec.agentId || agent, 'proposed', spec.precheck);
      if (refused) return sendJson(res, 400, { ok: false, error: refused });
    }
    const out = tm.proposeAutomation(session, agent, spec, b.rationale != null ? String(b.rationale) : undefined);
    return sendJson(res, out.ok ? 200 : 400, out);
  }

  // `automation_list` / `automation_get` — the READ side of the automation lanes, so an agent in any session
  // (not just one opened by "Edit with agent…") can find the id it needs for `automation_propose({ editOf })`.
  // Read-only and credential-free (`agentAutomationView` drops the webhook key, signing secret and hook URL);
  // the console already shows every member the whole list, so the default scope narrows to the caller's
  // OWN automations for relevance, not secrecy. Runs in `get` follow session visibility: the caller's own
  // agent's runs, else what the run-as member could see in the console, else none.
  if (method === 'GET' && (p === '/api/agent/automations/list' || p === '/api/agent/automations/get')) {
    const session = url.searchParams.get('session') || '';
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const label = (id: string) => os.team.getMember(id)?.name || os.team.getMember(id)?.email || id;
    if (p === '/api/agent/automations/get') {
      const ref = (url.searchParams.get('id') || '').trim();
      const a = autos.get(ref) ?? autos.list().find((x) => x.name.toLowerCase() === ref.toLowerCase());
      if (!a) return sendJson(res, 404, { error: `no automation "${ref}" — list them with automation_list` });
      const runAsId = tm.sessionRunAs(session);
      const viewer = runAsId ? os.team.getMember(runAsId) : undefined;
      const runs = a.agentId === agent ? tm.listRunsFor(`automation:${a.id}`) : viewer ? tm.listRunsFor(`automation:${a.id}`, viewer) : [];
      return sendJson(res, 200, {
        automation: { ...agentAutomationView(a, label, true), nextRunAt: nextRunAtFor(a) },
        runs: runs.sort((x, y) => y.createdAt - x.createdAt).slice(0, 5).map((r) => ({ id: r.id, title: r.title, status: r.outcome && r.outcome !== 'unknown' ? `${r.status}/${r.outcome}` : r.status, createdAt: r.createdAt, summary: r.summary ? clipText(r.summary, 200) : undefined })),
        pending: tm.openAutomationProposals().filter((pr) => pr.editOf === a.id).map((pr) => ({ id: pr.id, by: pr.agent, kind: pr.lifecycle ?? 'edit', changes: pr.changes })),
      });
    }
    const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'mine';
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const type = (url.searchParams.get('type') || '').trim();
    const all = autos.list();
    const rows = all
      .filter((a) => scope === 'all' || a.agentId === agent)
      .filter((a) => !type || a.type === type)
      .filter((a) => !q || `${a.name}\n${a.task}\n${a.agentId}\n${a.filter ?? ''}`.toLowerCase().includes(q))
      .sort((x, y) => Number(y.enabled) - Number(x.enabled) || x.name.localeCompare(y.name));
    return sendJson(res, 200, {
      scope, total: all.length,
      automations: rows.slice(0, 50).map((a) => ({ ...agentAutomationView(a, label), nextRunAt: nextRunAtFor(a) })),
      truncated: rows.length > 50,
    });
  }

  // `workflow_propose` — the multi-part sibling: several automations reviewed and approved as ONE unit (a
  // standing function, not a single job). Same gate as above; nothing is created until an owner/admin
  // approves the single card, and approval is all-or-nothing. Pre-auth loopback, session-secret gated.
  if (method === 'POST' && p === '/api/agent/workflow/propose') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const raw = Array.isArray(b.automations) ? (b.automations as Record<string, unknown>[]) : [];
    if (!raw.length) return sendJson(res, 400, { error: 'automations must be a non-empty array' });
    const specs: ProposedAutomation[] = raw.map((a) => ({
      agentId: a.agentId != null ? String(a.agentId) : '',
      name: String(a.name || ''),
      type: (['cron', 'webhook', 'composio', 'slack', 'discord'].includes(String(a.type)) ? String(a.type) : 'cron') as ProposedAutomation['type'],
      schedule: a.schedule != null ? String(a.schedule) : undefined,
      filter: a.filter != null ? String(a.filter) : undefined,
      task: String(a.task || ''),
      mode: (a.mode === 'headless' || a.mode === 'interactive' ? a.mode : undefined) as ProposedAutomation['mode'],
      runAs: a.runAs != null ? String(a.runAs) : undefined,
    }));
    const out = tm.proposeWorkflow(session, agent, specs, b.rationale != null ? String(b.rationale) : undefined, b.name != null ? String(b.name) : undefined);
    return sendJson(res, out.ok ? 200 : 400, out);
  }

  // Agent PROPOSES an edit to ANOTHER agent's listing / CLAUDE.md (`agent_propose_update`) — the gated,
  // cross-agent sibling of the self-only `agent_update`. Nothing is written here; a valid proposal posts an
  // owner-addressed 'agent.update.proposed' card and applies NOTHING until an OWNER who can run the target
  // approves. Pre-auth loopback, session-secret gated (proposer resolved from the session row, not the body).
  // A retro run files one finding (docs/retro-plan.md). Validated against the retro's own evidence pack;
  // writes nothing to the agent — a human approves each finding from the agent's page.
  if (method === 'POST' && p === '/api/agent/retro/propose') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    return sendJson(res, 200, autos.retro.propose(session, agent, b));
  }
  if (method === 'POST' && p === '/api/agent/retro/block') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    return sendJson(res, 200, autos.retro.block(session, agent, b));
  }
  if (method === 'POST' && p === '/api/agent/retro/withdraw') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    return sendJson(res, 200, autos.retro.withdraw(session, agent, b));
  }
  if (method === 'POST' && p === '/api/agent/agent/propose') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const proposer = tm.sessionAgent(session);
    if (!proposer) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const out = tm.proposeAgentUpdate(session, proposer, b);
    return sendJson(res, out.ok ? 200 : 400, out);
  }

  // ── Secrets vault, agent-facing (loopback, session-scoped) — the A2A credential-handoff path ──
  // Shared-scope model: writes land tenant-wide (`*`) so any agent can read them; the value NEVER
  // touches audit/approval-card/policy args (see TerminalManager.putSecret/getSecret). `put` is
  // approval-gated (policy `secret.put`) and BLOCKS this request until the human decides; `get`/`list`
  // are allow+audit reads. Agents pass key HANDLES to each other, never the raw value.
  if (method === 'POST' && p === '/api/agent/secret/put') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const key = String(b.key || '').trim();
    const value = b.value != null ? String(b.value) : '';
    if (!ENV_NAME.test(key) || key.length > 64) return sendJson(res, 400, { error: 'key must be a letter/underscore then letters, digits or underscores, ≤64 chars (e.g. PROD_DB_URL)' });
    if (!value) return sendJson(res, 400, { error: 'value is required' });
    const reasoning = String(b.reasoning || `store shared secret ${key}`);
    const out = await tm.putSecret(session, agent, key, value, reasoning);
    return sendJson(res, 200, out);
  }
  if (method === 'POST' && p === '/api/agent/secret/get') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const key = String(b.key || '').trim();
    if (!key) return sendJson(res, 400, { error: 'key is required' });
    return sendJson(res, 200, tm.getSecret(session, agent, key));
  }
  if (method === 'GET' && p === '/api/agent/secret/list') {
    const session = url.searchParams.get('session') || '';
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    return sendJson(res, 200, { secrets: tm.listSecrets() });
  }
  // agent ASKS a human to PROVIDE a credential it lacks (`secret_request`) — the inverse of secret/put:
  // it carries only the KEY + reason, never a value, so the raw secret is typed into a secure form
  // instead of pasted into the transcript. `rotate:true` covers the third case — the agent HAS the key
  // but its value is dead (expired/revoked) — which the plain "you already have this" short-circuit
  // otherwise answers uselessly. Posts an owner/admin 'secret.request' card; a human fulfills it via
  // POST /api/secrets/requests/:id/fulfill. Pre-auth loopback, session-secret gated.
  if (method === 'POST' && p === '/api/agent/secret/request') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const key = String(b.key || '').trim();
    if (!ENV_NAME.test(key) || key.length > 64) return sendJson(res, 400, { error: 'key must be a letter/underscore then letters, digits or underscores, ≤64 chars (e.g. STRIPE_API_KEY)' });
    // `rotate` = "I can read this key but the value is being rejected" — the only way past the `exists`
    // short-circuit, so an expired credential has a route that isn't a human deleting and re-adding it.
    const rotate = b.rotate === true || b.rotate === 'true';
    const out = tm.requestSecret(session, agent, key, b.reasoning != null ? String(b.reasoning) : undefined, { rotate });
    // Resume this conversation when the human provides/grants/rotates it (or dismisses the card) — the
    // request used to end the agent's involvement, so a value supplied tomorrow reached nobody.
    const wait = out.ok && (out.status === 'requested' || out.status === 'duplicate') && b.resume !== false
      ? await autoWait(autos, tm, session, agent, { kind: 'secret', target: key, label: `the secret ${key}` }, b.reasoning != null ? String(b.reasoning) : '')
      : undefined;
    return sendJson(res, out.ok ? 200 : 400, { ...out, ...(wait ? { waitId: wait } : {}) });
  }

  // agent ASKS a human to CONNECT a Composio app it needs (`connection_request`) — the connection twin of
  // secret/request. Carries only the toolkit + why + scope, never a credential; a human completes the
  // OAuth. Scope defaults to PERSONAL (the run's own member — their own account); `company` is a shared
  // org connection every agent can use. Posts a 'connection.request' card (to the member for personal, the
  // admin tier for company); a human fulfills it via POST /api/connections/requests/:id/fulfill.
  // Pre-auth loopback, session-secret gated.
  if (method === 'POST' && p === '/api/agent/connection/request') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const toolkit = String(b.toolkit || '').trim().toLowerCase();
    if (!/^[a-z0-9_-]{1,64}$/.test(toolkit)) return sendJson(res, 400, { ok: false, error: 'toolkit must be a Composio toolkit slug (lowercase letters, digits, _ or -), e.g. "gmail", "googlecalendar"' });
    const scope: 'personal' | 'company' = b.scope === 'company' ? 'company' : 'personal';
    const key = os.settings.composioApiKey();
    if (!key) return sendJson(res, 400, { ok: false, error: 'no Composio API key is set for this workspace — ask an owner/admin to add one in Settings → Integrations first' });
    // Personal scope needs a human owner: the run's run-as member (whose account gets connected). A pure
    // automation / company-identity run has none — personal is meaningless, so steer it to company scope.
    const runAsId = tm.sessionRunAs(session);
    const member = runAsId ? os.team.getMember(runAsId) : undefined;
    if (scope === 'personal' && !member) {
      return sendJson(res, 400, { ok: false, error: 'this run has no personal identity to own a connection — request scope:"company" instead (a shared connection every agent can use)' });
    }
    const entity = scope === 'company' ? serviceUserId(os.tenant) : member!.email;
    // Already connected for this entity? Then the agent already has it (next launch) — no need to ask.
    const connected = await listConnectedAccounts(key, entity);
    if (connected.some((a) => a.toolkit.toLowerCase() === toolkit && a.status.toUpperCase() === 'ACTIVE')) {
      // Say WHERE, not just "exists": which MCP server holds it, whose account it is, and what the other
      // shelves hold for the same toolkit. "Already connected (personal) — available next session" sent
      // one agent to the wrong namespace and had it tell the human to restart (connection-notice.ts).
      return sendJson(res, 200, { ok: true, status: 'exists', scope, message: tm.connectionExistsMessage(session, toolkit, scope) });
    }
    const out = tm.requestConnection(session, agent, { toolkit, scope, member: scope === 'personal' ? member!.id : undefined, reasoning: b.reasoning != null ? String(b.reasoning) : undefined });
    // Resume this conversation once it is actually CONNECTED (the card going "fulfilled" only means the
    // OAuth was started). Replaces the agent re-checking daily — one tenant ran 13 days of those.
    const wait = out.ok && b.resume !== false
      ? await autoWait(autos, tm, session, agent, { kind: 'connection', target: toolkit, scope, label: `the ${toolkit} connection` }, b.reasoning != null ? String(b.reasoning) : '')
      : undefined;
    return sendJson(res, out.ok ? 200 : 400, { ...out, scope, ...(wait ? { waitId: wait } : {}) });
  }

  // ── Event-driven waits (`wait_for` / `wait_cancel` / `wait_list`) — edge/waits.ts ─────────────────────
  // "Resume this conversation when a PR merges / an app connects / a task finishes / a secret arrives."
  // The server re-reads the condition on its tick with plain code; nothing spawns until it resolves.
  // Pre-auth loopback, session-secret gated; every wait is scoped to the calling agent.
  if (method === 'POST' && p === '/api/agent/wait') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const parsed = parseWaitSpec(b);
    if (!parsed.ok) return sendJson(res, 200, { ok: false, error: parsed.error });
    const out = await autos.waits.create({
      agent, sessionId: session, transcript: tm.sessionClaudeId(session) ?? '', runAs: tm.sessionRunAs(session) ?? null,
      spec: parsed.spec, then: String(b.then ?? ''), days: typeof b.days === 'number' ? b.days : undefined, origin: 'tool',
    });
    return sendJson(res, 200, out);
  }
  if (method === 'POST' && p === '/api/agent/wait/cancel') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    return sendJson(res, 200, { ok: true, cancelled: autos.waits.cancel(String(b.id || '').trim(), agent, session) });
  }
  if (method === 'GET' && p === '/api/agent/wait/list') {
    const session = url.searchParams.get('session') || '';
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    return sendJson(res, 200, {
      waits: autos.waits.open(agent).map((w) => ({ id: w.id, label: w.label, kind: w.kind, target: w.target, then: w.then_text, since: w.created_at, expiresAt: w.expires_at, checks: w.checks, lastError: w.last_error ?? undefined, origin: w.origin })),
    });
  }

  // ── Per-member GitHub token refresh, agent-facing (loopback, session-scoped) ──────────────────────
  // An agent's injected GH_TOKEN is the run-as member's user-to-server token (~8h life). It's refreshed
  // only at launch (fire-and-forget, within the expiry skew) and can't be mutated in the running
  // process — so a long/resumed run that outlives its token hits "Bad credentials" with no recovery.
  // This lets the agent force a refresh NOW and get the fresh token back to re-export as GH_TOKEN (the
  // git credential helper reads $GH_TOKEN at call time, so a re-export flows through to git + gh). The
  // token returned is the run's OWN identity — already injected at launch — so this is no new exposure.
  if (method === 'POST' && p === '/api/agent/github/refresh') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const member = tm.sessionRunAs(session);
    if (!member) return sendJson(res, 200, { status: 'no_member' });
    const gh = new GithubIdentity(os);
    const out = await gh.forceRefresh(member).catch((e) => ({ status: 'failed' as const, detail: e instanceof Error ? e.message : String(e) }));
    if (out.status === 'ok') {
      os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: agent, type: 'github.token.refreshed', data: { login: out.blob.login, principal: member, refreshed: out.refreshed, via: 'agent' } });
      return sendJson(res, 200, { status: 'ok', token: out.blob.token, login: out.blob.login, expiresAt: out.blob.expiresAt, refreshed: out.refreshed });
    }
    os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: agent, type: 'github.token.refresh_failed', data: { principal: member, reason: out.status, via: 'agent' } });
    return sendJson(res, 200, out);
  }

  // ── Per-repo GitHub credential, agent-facing (loopback, session-scoped) ──────────────────────────
  // Phase 3 of docs/github-multi-org-plan.md. A bot token is scoped to ONE installation, so on a tenant
  // whose App spans several orgs the ambient GH_TOKEN covers only the primary and a push anywhere else
  // 404s from a valid credential. The session's git credential helper reads the org off git's own
  // `path=` request and asks here for THAT installation's token; any failure falls back to $GH_TOKEN,
  // so this route being unavailable degrades to the pre-multi-org behaviour rather than breaking git.
  //
  // The token handed back is the company bot's, org-scoped, for an org this tenant's own App is
  // installed on — the same class of credential the session already holds, never a wider one.
  // The CURRENT GitHub token for a session's member identity — what the `gh` shim and the git credential
  // helper fetch on each call (TerminalManager.installLiveGithub), so a run never holds a token that expired
  // or that another session's refresh rotated. Refreshes once (single-flight) when near expiry. Session-
  // secret gated like the rest of the loopback; `none` → the caller falls back to its launch-time env.
  if (method === 'POST' && p === '/api/agent/github/token') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const member = tm.githubMemberFor(session);
    if (!member) return sendJson(res, 200, { status: 'none' });
    const gh = new GithubIdentity(os);
    const before = gh.load(member);
    const blob = await gh.ensureFresh(member).catch(() => before);
    if (!blob || gh.isExpired(blob)) return sendJson(res, 200, { status: 'none' });
    if (before && blob.token !== before.token) {
      os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: agent, type: 'github.token.refreshed', data: { login: blob.login, principal: member, via: 'live-fetch' } });
    }
    return sendJson(res, 200, { status: 'ok', token: blob.token, login: blob.login });
  }
  if (method === 'POST' && p === '/api/agent/github/credential') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const org = String(b.org || '').trim();
    if (!org) return sendJson(res, 200, { status: 'no_org' });
    const gh = new GithubIdentity(os);
    // The member lane wins absolutely: if this run acts as a human who linked their own GitHub, their
    // token is what git must use. Handing back a bot token here would silently re-author their commits
    // as the App bot the moment they touched a second org — the exact attribution confusion
    // docs/per-member-github-plan.md exists to prevent. Their user token already spans every org they
    // can reach, so there is nothing to fix for them.
    const member = tm.sessionRunAs(session);
    if (member && gh.load(member)) return sendJson(res, 200, { status: 'member_identity' });
    if (!gh.botConfigured()) return sendJson(res, 200, { status: 'not_configured' });
    // Audit the MINT, not the lookup: git calls its helper on every fetch/push and the token is cached
    // for the hour, so auditing each call would bury the trail in duplicates.
    const before = gh.loadBotToken(org);
    const tok = await gh.ensureBotToken(Date.now(), `agent:${agent}`, org).catch(() => undefined);
    if (!tok) {
      os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: agent, type: 'github.bot_token.org_missing', data: { org } });
      return sendJson(res, 200, { status: 'not_installed', org });
    }
    if (!before || before.token !== tok.token) {
      os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: agent, type: 'github.bot_token.minted', data: { org, expiresAt: tok.expiresAt, via: 'credential-helper' } });
    }
    return sendJson(res, 200, { status: 'ok', token: tok.token, org, expiresAt: tok.expiresAt });
  }

  if (method === 'GET' && p === '/api/memory/recall') {
    const session = url.searchParams.get('session') || '';
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const limit = Number(url.searchParams.get('limit')) || 8;
    try {
      const memories = await os.memory.recall({ tenant: os.tenant, agentId: agent, query: url.searchParams.get('q') || '', limit });
      return sendJson(res, 200, { memories });
    } catch (e) {
      // Recall is best-effort context, never a hard dependency — degrade to empty on backend error.
      return sendJson(res, 200, { memories: [], error: e instanceof Error ? e.message : String(e) });
    }
  }
  if (method === 'POST' && p === '/api/memory/remember') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    if (!b.content) return sendJson(res, 400, { error: 'content is required' });
    try {
      // `shared: true` (or scope: 'tenant') publishes workspace-wide; default stays agent-private.
      // When the workspace is 'curated', an agent's shared write is downgraded to private (humans curate).
      const wantShared = b.shared === true || b.scope === 'tenant';
      const curated = os.settings.memoryConfig()?.sharedWrites === 'curated';
      const downgraded = wantShared && curated;
      const rec = await os.memory.store({
        tenant: os.tenant,
        agentId: agent,
        content: String(b.content),
        tags: Array.isArray(b.tags) ? b.tags.map(String) : undefined,
        type: typeof b.type === 'string' ? (b.type as MemoryType) : undefined,
        importance: typeof b.importance === 'number' ? b.importance : undefined,
        metadata: b.metadata && typeof b.metadata === 'object' ? b.metadata : undefined,
        scope: wantShared && !curated ? 'tenant' : 'agent',
      });
      os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: agent, type: 'memory.stored', data: { id: rec.id, tags: rec.tags, scope: rec.scope } });
      return sendJson(res, 200, { ok: true, id: rec.id, scope: rec.scope, downgraded });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  // agent revises one of its OWN memories (correct a fact that turned out wrong / sharpen it). The
  // provider's author guard means a session can only edit a memory it authored.
  if (method === 'POST' && p === '/api/memory/revise') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const id = String(b.id || '').trim();
    if (!id) return sendJson(res, 400, { error: 'id is required' });
    try {
      const rec = await os.memory.update({
        tenant: os.tenant, agentId: agent, id,
        content: typeof b.content === 'string' ? b.content : undefined,
        tags: Array.isArray(b.tags) ? b.tags.map(String) : undefined,
        type: typeof b.type === 'string' ? (b.type as MemoryType) : undefined,
        importance: typeof b.importance === 'number' ? b.importance : undefined,
      });
      if (!rec) return sendJson(res, 200, { ok: false, error: 'no such memory of yours to revise' });
      os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: agent, type: 'memory.revised', data: { id: rec.id } });
      return sendJson(res, 200, { ok: true, id: rec.id, scope: rec.scope });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  // agent forgets one of its OWN memories (a stale/wrong fact). Author-guarded like revise.
  if (method === 'POST' && p === '/api/memory/forget') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const id = String(b.id || '').trim();
    if (!id) return sendJson(res, 400, { error: 'id is required' });
    try {
      const deleted = await os.memory.delete({ tenant: os.tenant, agentId: agent, id });
      if (deleted) os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: agent, type: 'memory.forgotten', data: { id } });
      return sendJson(res, 200, { ok: true, deleted });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  // agent reads back ITS OWN inbox feed (answers to questions it asked, approvals/updates/reports on
  // its run) — a non-blocking pull, vs `ask` which blocks. Session-scoped server-side.
  if (method === 'GET' && p === '/api/inbox') {
    const session = url.searchParams.get('session') || '';
    if (!tm.sessionAgent(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 20, 1), 50);
    return sendJson(res, 200, { messages: tm.sessionInbox(session, limit) });
  }
  // agent lists the deliverables IT has already published (its own agent id) — to build on prior work
  // or avoid re-publishing. Metadata only; the file lives in the agent's own working folder.
  if (method === 'GET' && p === '/api/agent/artifacts') {
    const session = url.searchParams.get('session') || '';
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 20, 1), 50);
    const artifacts = os.artifacts.list().filter((a) => a.agent === agent).slice(0, limit);
    // `folders` is the tenant-wide folder taxonomy (all agents) so a publisher can file into the
    // existing tree instead of inventing a new folder; the artifact LIST stays own-scoped.
    return sendJson(res, 200, { artifacts, folders: os.artifacts.folders(), enabled: os.artifacts.enabled });
  }
  // agent searches past sessions (episodic self-query — "have I done this before, how did it go?", and
  // "find the run I was in"). Two scopes, chosen by the caller: `agent` (default) = the caller's OWN runs;
  // `member` = every session the run's run-as human can see in the console (optionally one `agent`), for
  // an agent acting on that human's behalf. A query is a ranked keyword search over the row's prose AND
  // what was said in the run (TerminalManager.searchSessions). Metadata + a match snippet + the console
  // `url` — never a transcript (that's `session_open`), and never a link the agent has to assemble.
  if (method === 'GET' && p === '/api/agent/sessions') {
    const session = url.searchParams.get('session') || '';
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 20, 1), 100);
    const q = (url.searchParams.get('query') || '').trim();
    const scope = url.searchParams.get('scope') === 'member' ? 'member' : 'agent';
    const agentFilter = (url.searchParams.get('agent') || '').trim() || undefined;
    let viewer: Member | undefined;
    if (scope === 'member') {
      const runAsId = tm.sessionRunAs(session);
      viewer = runAsId ? os.team.getMember(runAsId) : undefined;
      if (!viewer) return sendJson(res, 200, { sessions: [], error: 'no_member', scope });
    }
    const searchAgent = scope === 'agent' ? agent : agentFilter;
    let rows: { session: Session; snippet?: string }[];
    if (toSessionFtsQuery(q)) rows = tm.searchSessions({ query: q, agent: searchAgent, viewer, excludeId: session, limit });
    else if (viewer) rows = tm.recentSessionsForMember(viewer, { agent: searchAgent, excludeId: session, limit }).map((s) => ({ session: s }));
    else rows = tm.sessionsForAgent(agent, { query: q.toLowerCase(), excludeId: session, limit }).map((s) => ({ session: s }));
    if (scope === 'member') {
      os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: 'session.searched', data: { scope, query: q.slice(0, 200), agent: agentFilter, runAs: viewer!.id, results: rows.length } });
    }
    const sessions = rows.map(({ session: s, snippet }) => ({
      id: s.id, agent: s.agent, title: s.title, task: s.task, status: s.status, summary: s.summary,
      createdAt: s.createdAt, updatedAt: s.updatedAt, rating: s.rating, headless: s.headless, source: s.sourceKind,
      snippet, url: tm.sessionUrl(s.id),
    }));
    return sendJson(res, 200, { sessions, scope });
  }
  // agent OPENS a past session to read what happened — the friendly transcript timeline, or (summary=1)
  // a throwaway-claude recap of the whole run. Allowed when the target is the caller's own agent's run, or
  // one the run's run-as human can see in the console (the `member` scope of session_history) — the
  // latter audited as `session.opened`. Accepts a bare id, the `aos-<id>` tmux name, or a console URL.
  // Falls back to the raw pane log for a headless run that tee'd only `session-<id>.log`.
  if (method === 'GET' && p === '/api/agent/session') {
    const session = url.searchParams.get('session') || '';
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const id = normalizeSessionRef(url.searchParams.get('id') || '');
    // Ownership is one indexed row-test; the shape then comes from the by-id list path — instead of
    // building this agent's whole history to `.find()` one id in it.
    let via: 'agent' | 'member' = 'agent';
    if (!tm.sessionBelongsToAgent(id, agent)) {
      const runAsId = tm.sessionRunAs(session);
      const viewer = runAsId ? os.team.getMember(runAsId) : undefined;
      if (!viewer || !tm.memberCanViewSession(id, viewer)) return sendJson(res, 403, { error: 'not one of your sessions' });
      via = 'member';
    }
    const target = tm.listSessions(undefined, undefined, [id])[0];
    if (!target) return sendJson(res, 403, { error: 'not one of your sessions' });
    if (via === 'member') {
      os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: 'session.opened', data: { target: id, targetAgent: target.agent, via, runAs: tm.sessionRunAs(session) } });
    }
    const meta = { id: target.id, agent: target.agent, title: target.title, task: target.task, status: target.status, createdAt: target.createdAt, updatedAt: target.updatedAt, rating: target.rating, url: tm.sessionUrl(target.id) };
    const convo = tm.sessionConversation(id);
    if (url.searchParams.get('summary') === '1') {
      // Pool credentials, not the box default — see TerminalManager.outOfBandCredentialEnv. `reason` is
      // recorded so a fallback says WHY; a `usage_limit` here is a rotation problem, not a summarizer one.
      const cred = tm.outOfBandCredentialEnv();
      const out = await summarizeConversation(convo, { credentials: cred?.vars, account: cred?.account });
      os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: 'session.summarized', data: { target: id, via: out.via, found: out.found, reason: out.reason, account: out.account } });
      return sendJson(res, 200, { meta, ...out });
    }
    // No structured transcript (a headless run tee'd only a raw pane log) → serve the tail of that.
    let log: string | undefined;
    if (!convo.found && os.paths) {
      try {
        const buf = fs.readFileSync(path.join(os.paths.connectors, `session-${id}.log`));
        const CAP = 64 * 1024;
        log = buf.length > CAP ? '…(earlier output truncated)\n' + buf.subarray(buf.length - CAP).toString('utf8') : buf.toString('utf8');
      } catch { /* no log either — the run wrote nothing readable */ }
    }
    return sendJson(res, 200, { meta, turns: convo.turns, found: convo.found, log });
  }
  // agent schedules a ONE-SHOT deferred run of itself (a follow-up / "check back later"). Stored as a
  // `once` automation that runs the same agent under the same run-as identity, bounded by the SCHEDULE_*
  // caps. Provenance stays the automation; shows in the console Automations page (human-cancellable).
  if (method === 'POST' && p === '/api/agent/schedule') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const task = String(b.task || '').trim();
    if (!task) return sendJson(res, 400, { error: 'task is required' });
    // Accept either a relative delay (inMinutes) or an absolute time (at: ISO string or epoch ms).
    let runAt: number;
    if (typeof b.inMinutes === 'number') runAt = Date.now() + b.inMinutes * 60_000;
    else if (b.at !== undefined) runAt = typeof b.at === 'number' ? b.at : Date.parse(String(b.at));
    else return sendJson(res, 400, { error: 'provide inMinutes or at' });
    if (!Number.isFinite(runAt)) return sendJson(res, 400, { error: 'could not parse the schedule time' });
    // By default the deferred run RESUMES this session's transcript, so the agent wakes back up with its
    // full context. `resume: false` opts into a clean-slate run (unrelated future work, or a far-off
    // schedule where re-loading a stale transcript isn't worth it).
    const resume = b.resume !== false;
    const resumeClaudeId = resume ? tm.sessionClaudeId(session) : undefined;
    try {
      const a = autos.schedule({ agentId: agent, name: String(b.name || '').trim() || `Scheduled: ${task.slice(0, 40)}`, task, runAt, runAs: tm.sessionRunAs(session), resumeClaudeId, createdBy: 'automation' });
      os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: agent, type: 'automation.scheduled', data: { id: a.id, runAt, agent, resume: !!resumeClaudeId } });
      // `taskId`: this run is what finishes that task — park it as Scheduled (not "blocked") in the same
      // call, so the board says when it will be done instead of asking someone to unblock it.
      let taskMarked: string | undefined;
      const taskId = typeof b.taskId === 'string' ? b.taskId.trim() : '';
      if (taskId) {
        const t = os.tasks.get(taskId);
        if (!t) taskMarked = `no task ${taskId}`;
        else if (t.status === 'done' || t.status === 'cancelled' || t.status === 'proposed') taskMarked = `task ${taskId} is ${t.status}, left as it is`;
        else if (t.assignee !== `agent:${agent}`) taskMarked = `task ${taskId} is not assigned to you, left as it is`;
        else {
          os.tasks.update(taskId, { status: 'blocked', blockedOn: 'scheduled', resume: { at: runAt, ref: a.id }, note: typeof b.note === 'string' && b.note.trim() ? b.note : undefined, by: `agent:${agent}` });
          taskMarked = 'scheduled';
        }
      }
      return sendJson(res, 200, { ok: true, id: a.id, runAt, resume: !!resumeClaudeId, ...(taskMarked ? { task: taskMarked } : {}) });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  // agent cancels one of ITS OWN pending scheduled tasks (scoped to its agent).
  if (method === 'POST' && p === '/api/agent/schedule/cancel') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const id = String(b.id || '').trim();
    if (!id) return sendJson(res, 400, { error: 'id is required' });
    const cancelled = autos.cancelScheduled(id, agent);
    if (cancelled) os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: agent, type: 'automation.cancelled', data: { id } });
    return sendJson(res, 200, { ok: true, cancelled });
  }
  // agent ENDS ITS OWN session — the self-stop escape hatch (work is done / blocked with no point
  // waiting). Same halt the console kill button performs (stopSession: kills tmux, cancels pending
  // questions/approvals, blocks auto-resume, records a `stopped` episode), but `by` = the agent id.
  // `/handoff` → the agent's `handoff` tool: open a fresh session for this work, seeded with its note.
  if (method === 'POST' && p === '/api/agent/handoff') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const r = tm.handoffSession(session, String(b.note || ''), { title: typeof b.title === 'string' ? b.title : undefined, by: agent });
    return sendJson(res, r.ok ? 200 : 400, r);
  }
  // An agent writes FIRST in Messages (the `message_send` tool): into its DM with a person, or a room it
  // is in. Posting runs nothing; audited `chat.message.sent`. See DirectMessages.agentPost.
  if (method === 'POST' && p === '/api/agent/message') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const r = new DirectMessages(os, tm).agentPost(session, agent, { to: b.to ? String(b.to) : undefined, room: b.room ? String(b.room) : undefined, thread: Number(b.thread) > 0 ? Math.floor(Number(b.thread)) : undefined, text: String(b.text || '') });
    return r.ok ? sendJson(res, 200, r) : sendJson(res, r.status, { error: r.error });
  }
  if (method === 'POST' && p === '/api/agent/stop') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const reason = String(b.reason || '').trim() || undefined;
    // Ack first, halt just after: stopSession kills the tmux that is running THIS caller, so deferring
    // the kill a beat lets the 200 flush back to the agent before its process group is torn down.
    setTimeout(() => { try { tm.stopSession(session, agent, reason); } catch { /* best effort — the session is going away regardless */ } }, 150);
    return sendJson(res, 200, { ok: true });
  }

  // ask-human: the agent posts a question (→ inbox) and polls until a human answers it. Optional `to`
  // addresses it to a SPECIFIC teammate (name/email/id) instead of the run's operator.
  if (method === 'POST' && p === '/api/ask') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const question = String(b.question || '').trim();
    if (!question) return sendJson(res, 400, { error: 'question is required' });
    const to = b.to ? String(b.to).trim() : undefined;
    const options = Array.isArray(b.options)
      ? (b.options as unknown[]).map((o) => String(o).trim()).filter(Boolean).slice(0, 8)
      : undefined;
    // Durability (see AskDurability): a deadline and/or a default make the question outlive this run.
    // The window is BOUNDED here, the one place every caller passes through: under an hour is not a
    // deadline a human can meet, and a question that can sit for a month is not a decision anyone is
    // waiting on. A default with no deadline gets the ceiling — "it defaults eventually" is a promise
    // with no date.
    const multi = b.multi === true;
    const defaultAnswer = typeof b.default === 'string' && b.default.trim() ? b.default.trim().slice(0, 400) : undefined;
    const hours = Number(b.deadlineHours);
    const deadlineHours = Number.isFinite(hours) && hours > 0 ? Math.min(Math.max(hours, ASK_DEADLINE_MIN_H), ASK_DEADLINE_MAX_H) : undefined;
    const expiresAt = deadlineHours !== undefined ? Date.now() + deadlineHours * 3_600_000
      : defaultAnswer ? Date.now() + ASK_DEADLINE_MAX_H * 3_600_000 : undefined;
    // A multi-pick question with no options is a text box with extra words — refuse rather than mislead.
    if (multi && !options?.length) return sendJson(res, 400, { error: 'multi needs options to choose from' });
    if (defaultAnswer && options?.length && !options.includes(defaultAnswer)) {
      return sendJson(res, 400, { error: `default "${defaultAnswer}" must be one of the options` });
    }
    const goalId = typeof b.goal === 'string' && b.goal.trim() ? b.goal.trim() : undefined;
    if (goalId && !os.goals.get(goalId)) return sendJson(res, 400, { error: `no goal "${goalId}"` });
    // `supersedes`: this question REPLACES earlier ones — "previous" (this run's pending questions) or
    // explicit question ids (any run of this agent). See TerminalManager.supersedeQuestions.
    const sup = b.supersedes;
    const supersedes: string[] | 'previous' | undefined =
      sup === 'previous' || sup === true ? 'previous'
        : typeof sup === 'string' && sup.trim() ? sup.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 10)
          : Array.isArray(sup) ? (sup as unknown[]).map((x) => String(x).trim()).filter(Boolean).slice(0, 10) : undefined;
    const out = tm.askQuestion(session, agent, question, to, options?.length ? options : undefined,
      (multi || defaultAnswer || expiresAt || goalId) ? { multi, defaultAnswer, expiresAt, goalId } : undefined, supersedes);
    return sendJson(res, out.error ? 400 : 200, { ...out, ...(expiresAt ? { expiresAt } : {}), ...(defaultAnswer ? { default: defaultAnswer } : {}) });
  }
  const askMatch = p.match(/^\/api\/ask\/([\w-]+)$/);
  if (method === 'GET' && askMatch) return sendJson(res, 200, tm.questionStatus(askMatch[1]));

  // ask-agent: a live agent delegates a question/task to ANOTHER agent and polls until it answers. The
  // server spawns a one-off headless delegate (run-as passthrough, still gated); the delegate closes the
  // loop with the `answer` tool. Machine-facing sibling of /api/ask — no task row, no board/inbox surface.
  if (method === 'POST' && p === '/api/ask-agent') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const target = String(b.agent || '').trim();
    const question = String(b.question || '').trim();
    if (!question) return sendJson(res, 400, { error: 'question is required' });
    const goal = typeof b.goal === 'string' && b.goal.trim() ? b.goal.trim() : undefined;
    const out = tm.askAgent(session, agent, target, question, goal);
    return sendJson(res, out.error ? 400 : 200, out);
  }
  const askAgentMatch = p.match(/^\/api\/ask-agent\/([\w-]+)$/);
  if (method === 'GET' && askAgentMatch) return sendJson(res, 200, tm.agentAskStatus(askAgentMatch[1]));

  // The delegate returns its answer (its `answer` tool) — resolved to the ask bound to THIS session.
  if (method === 'POST' && p === '/api/agent/answer') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const answer = String(b.answer || '').trim();
    if (!answer) return sendJson(res, 400, { error: 'answer is required' });
    const out = tm.answerAgentAsk(session, agent, answer);
    return sendJson(res, out.error ? 400 : 200, out);
  }

  // agent self-reports completion (→ inbox card with outcome + summary).
  if (method === 'POST' && p === '/api/report') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const waitingOn = String(b.waitingOn || '').trim();
    if (normalizeOutcome(String(b.outcome || '')) === 'waiting' && !waitingOn) {
      return sendJson(res, 400, { error: 'outcome "waiting" needs `waiting_on`: who or what has the next move, and by when if you know. Call report again with it.' });
    }
    tm.report(session, agent, String(b.outcome || 'success'), String(b.summary || ''), b.lessons ? String(b.lessons) : undefined, waitingOn);
    return sendJson(res, 200, { ok: true });
  }
  // agent posts a mid-task progress note (→ inbox feed 'update' card; `important` highlights it).
  if (method === 'POST' && p === '/api/update') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const message = String(b.message || '').trim();
    if (!message) return sendJson(res, 400, { error: 'message is required' });
    // Optional position: the agent's own denominator (see src/state/session-progress.ts). Only the
    // agent knows its work divides into N units; the VERDICT on whether it is moving is derived
    // server-side and is deliberately not something it can assert.
    const pos = {
      subject: typeof b.subject === 'string' && b.subject.trim() ? b.subject.trim().slice(0, 120) : undefined,
      step: Number.isFinite(Number(b.step)) ? Number(b.step) : undefined,
      of: Number.isFinite(Number(b.of)) ? Number(b.of) : undefined,
    };
    tm.progress(session, agent, message, b.important === true || b.important === 'true', pos);
    return sendJson(res, 200, { ok: true });
  }
  // agent deliberately notifies a specific teammate (the `notify` tool) — the escape hatch from the
  // session-owner-scoped default: an inbox card addressed to that member + an out-of-band DM.
  // agent publishes a deliverable to the Artifacts gallery (→ snapshot + inbox card + audit). The
  // file path is resolved under the agent's own folder by the store; only that session may publish.
  if (method === 'POST' && p === '/api/publish') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const filePath = String(b.path || '').trim();
    if (!filePath) return sendJson(res, 400, { error: 'path is required' });
    const out = tm.publishArtifact(session, { path: filePath, title: String(b.title || ''), description: b.description ? String(b.description) : undefined, folder: b.folder ? String(b.folder) : undefined });
    return sendJson(res, out.ok ? 200 : 400, out);
  }
  // agent reads a library skill's full SKILL.md (`skill_get`) — the read counterpart to proposing an
  // edit, so a revision starts from the real text instead of a rewrite from memory (the same clobber
  // lesson as `agent_get`). Read-only; pre-auth loopback, session-secret gated.
  // (Under /api/agent/… on purpose: /api/skills/<x> is the console's per-skill route, and a loopback
  // sibling there would shadow a skill that happened to be named "read".)
  if (method === 'GET' && p === '/api/agent/skill/read') {
    const session = String(url.searchParams.get('session') || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const out = tm.readSkill(agent, String(url.searchParams.get('name') || ''));
    return sendJson(res, out.ok ? 200 : 404, out);
  }
  // agent proposes a skill (Lever 6 — procedural memory). A NEW name drafts a NOT-YET-PUBLISHED skill in
  // the library (`materialize()` skips it); an EXISTING name proposes an EDIT, parked beside the library
  // with the live skill untouched. Either way a 'skill.proposed' inbox card asks an owner/admin to
  // review + publish/apply. Pre-auth loopback like the other agent tools; gated by the session secret.
  if (method === 'POST' && p === '/api/skills/propose') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const name = String(b.name || '').trim();
    const description = String(b.description || '').trim();
    const body = String(b.body || '').trim();
    if (!name || !body) return sendJson(res, 400, { error: 'name and body are required' });
    if (!description && !os.skills.get(name.toLowerCase())) return sendJson(res, 400, { error: 'description is required for a new skill' });
    const out = tm.proposeSkill(session, agent, { name, description, body, rationale: b.rationale ? String(b.rationale) : undefined });
    return sendJson(res, out.ok ? 200 : 400, out);
  }
  // An agent proposes a Host connection (`host_propose`) — a credential-less, inactive org host that an
  // owner/admin reviews + publishes. Session-secret gated (agent resolved from the session row, never trusted).
  if (method === 'POST' && p === '/api/hosts/propose') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const name = String(b.name || '').trim();
    const match = String(b.match || '').trim();
    if (!name || !match) return sendJson(res, 400, { error: 'name and match are required' });
    const out = tm.proposeHost(session, agent, {
      name, match,
      protocol: b.protocol ? String(b.protocol) : undefined,
      posture: b.posture ? String(b.posture) : undefined,
      rationale: b.rationale ? String(b.rationale) : undefined,
    });
    return sendJson(res, out.ok ? 200 : 400, out);
  }
  // agent discovers what's installable (`skill_find`) — its own library (with an `active` flag) + the
  // bundled catalog, and (when `q` is given) matching skills from the skills.sh directory (remote repos).
  // Read-only; the counterpart to `skill_request`. Pre-auth loopback, session-secret gated.
  if (method === 'GET' && p === '/api/skills/discover') {
    const session = String(url.searchParams.get('session') || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const local = tm.requestableSkills(agent);
    const q = String(url.searchParams.get('q') || '').trim();
    let remote: { name: string; source: string; installs: number; installed: boolean }[] = [];
    if (q) {
      try {
        const have = new Set(os.skills.list().map((s) => s.name));
        remote = (await searchSkillsh(q)).map((h) => ({ name: h.name, source: h.source, installs: h.installs, installed: have.has(h.name.toLowerCase()) }));
      } catch { /* a skills.sh outage must not break local discovery — just return no remote hits */ }
    }
    return sendJson(res, 200, { ...local, remote });
  }
  // agent ASKS a human to install an existing catalog skill (`skill_request`) — it never installs
  // itself. Posts an owner/admin 'skill.request' card; the install happens only when a human approves
  // (POST /api/skills/requests/:id/approve). Pre-auth loopback, session-secret gated.
  if (method === 'POST' && p === '/api/skills/request') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const name = String(b.name || '').trim();
    if (!name) return sendJson(res, 400, { error: 'name is required' });
    const out = await tm.requestSkill(session, agent, { name, source: b.source ? String(b.source) : undefined, rationale: b.rationale ? String(b.rationale) : undefined });
    return sendJson(res, out.ok ? 200 : 400, out);
  }
  // native Slack egress: the agent posts its reply back to the thread that triggered the session.
  // Channel/thread come from the server-side binding (slack_threads) — the agent only sends text.
  if (method === 'POST' && p === '/api/agent/slack/reply') {
    const b = await readBody(req);
    const session = String(b.session || '');
    if (!tm.hasSession(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    if (!slack) return sendJson(res, 503, { error: 'slack not available' });
    const out = await slack.reply(session, String(b.text || ''));
    return sendJson(res, out.ok ? 200 : 400, out.ok ? { ok: true } : { ok: false, error: out.error });
  }
  // native Discord egress: the analogue of slack/reply. Channel/message come from the server-side
  // binding (discord_threads) — the agent only sends text.
  if (method === 'POST' && p === '/api/agent/discord/reply') {
    const b = await readBody(req);
    const session = String(b.session || '');
    if (!tm.hasSession(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    if (!discord) return sendJson(res, 503, { error: 'discord not available' });
    const out = await discord.reply(session, String(b.text || ''));
    return sendJson(res, out.ok ? 200 : 400, out.ok ? { ok: true } : { ok: false, error: out.error });
  }
  // native chat reactions: mark the message that started the session's thread (👀 → ✅). Target comes
  // from the same server-side binding as slack/reply + discord/reply — the agent sends only the emoji.
  if (method === 'POST' && (p === '/api/agent/slack/react' || p === '/api/agent/discord/react')) {
    const b = await readBody(req);
    const session = String(b.session || '');
    if (!tm.hasSession(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const onSlack = p === '/api/agent/slack/react';
    if (onSlack ? !slack : !discord) return sendJson(res, 503, { error: `${onSlack ? 'slack' : 'discord'} not available` });
    const out = onSlack
      ? await slack!.react(session, String(b.emoji || ''), b.remove === true)
      : await discord!.react(session, String(b.emoji || ''), b.remove === true);
    return sendJson(res, out.ok ? 200 : 400, out);
  }
  // native Telegram egress: the analogue of discord/reply. Chat/thread/message come from the server-side
  // binding (telegram_threads) — the agent only sends text.
  if (method === 'POST' && p === '/api/agent/telegram/reply') {
    const b = await readBody(req);
    const session = String(b.session || '');
    if (!tm.hasSession(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    if (!telegram) return sendJson(res, 503, { error: 'telegram not available' });
    const out = await telegram.reply(session, String(b.text || ''));
    return sendJson(res, out.ok ? 200 : 400, out.ok ? { ok: true } : { ok: false, error: out.error });
  }
  // native ClickUp egress: the analogue of slack/reply. The task comes from the server-side binding
  // (clickup_threads) — the agent only sends text; we post it as a comment on the SAME task.
  if (method === 'POST' && p === '/api/agent/clickup/reply') {
    const b = await readBody(req);
    const session = String(b.session || '');
    if (!tm.hasSession(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    if (!clickup) return sendJson(res, 503, { error: 'clickup not available' });
    const out = await clickup.reply(session, String(b.text || ''));
    return sendJson(res, out.ok ? 200 : 400, out.ok ? { ok: true } : { ok: false, error: out.error });
  }
  // native Slack egress (proactive): post to any channel by id/name. Not thread-bound — the agent
  // supplies the channel. Audited as `slack.send`. Available to any session when Slack is configured.
  if (method === 'POST' && p === '/api/agent/slack/send') {
    const b = await readBody(req);
    const session = String(b.session || '');
    if (!tm.hasSession(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    if (!slack) return sendJson(res, 503, { error: 'slack not available' });
    const out = await slack.sendToChannel(session, String(b.channel || ''), String(b.text || ''), b.thread_ts ? String(b.thread_ts) : undefined);
    return sendJson(res, out.ok ? 200 : 400, out.ok ? { ok: true, thread_ts: out.ts } : { ok: false, error: out.error });
  }
  // OS-owned image generation (`image_generate` MCP tool): govern → vendor call → snapshot each image
  // into the Artifacts gallery. Pre-auth loopback, session-secret gated like the other agent tools;
  // TerminalManager.generateImage owns the gate/backend/artifact/audit path.
  if (method === 'POST' && p === '/api/agent/image/generate') {
    const b = await readBody(req);
    const session = String(b.session || '');
    if (!tm.hasSession(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const out = await tm.generateImage(session, {
      prompt: String(b.prompt || ''),
      model: b.model ? String(b.model) : undefined,
      size: b.size ? String(b.size) : undefined,
      n: b.n !== undefined ? Number(b.n) : undefined,
    });
    return sendJson(res, out.ok ? 200 : 400, out);
  }
  // OS-owned image EDIT/upscale (`image_edit` MCP tool): edit or upscale an existing image → a new
  // artifact. Same loopback/gate posture as image/generate; TerminalManager.editImage owns the path.
  if (method === 'POST' && p === '/api/agent/image/edit') {
    const b = await readBody(req);
    const session = String(b.session || '');
    if (!tm.hasSession(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const out = await tm.editImage(session, {
      image: String(b.image || ''),
      prompt: b.prompt ? String(b.prompt) : undefined,
      scale: b.scale !== undefined ? Number(b.scale) : undefined,
      model: b.model ? String(b.model) : undefined,
      operation: b.operation === 'remove-background' ? 'remove-background' : undefined,
    });
    return sendJson(res, out.ok ? 200 : 400, out);
  }
  // OS-owned VIDEO generation (`video_generate` MCP tool). Async: submits + persists a job, briefly
  // polls, then the tick poller finishes it. Pre-auth loopback, session-secret gated like the others.
  if (method === 'POST' && p === '/api/agent/video/generate') {
    const b = await readBody(req);
    const session = String(b.session || '');
    if (!tm.hasSession(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const out = await tm.generateVideo(session, {
      prompt: String(b.prompt || ''),
      model: b.model ? String(b.model) : undefined,
      durationSec: b.durationSec !== undefined ? Number(b.durationSec) : undefined,
      image: b.image ? String(b.image) : b.imageUrl ? String(b.imageUrl) : undefined,
      referenceImages: Array.isArray(b.referenceImages) ? b.referenceImages.map(String) : undefined,
      aspectRatio: b.aspectRatio ? String(b.aspectRatio) : undefined,
      params: b.params as Record<string, unknown> | undefined,
    });
    return sendJson(res, out.ok ? 200 : 400, out);
  }
  // OS-owned video/image UNDERSTANDING (`video_understand` MCP tool): delegate to an Atlas multimodal LLM
  // and return the text answer. Same loopback/gate posture; TerminalManager.understandVideo owns the path.
  if (method === 'POST' && p === '/api/agent/video/understand') {
    const b = await readBody(req);
    const session = String(b.session || '');
    if (!tm.hasSession(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const out = await tm.understandVideo(session, {
      video: String(b.video || b.image || ''),
      prompt: b.prompt ? String(b.prompt) : undefined,
      model: b.model ? String(b.model) : undefined,
      kind: b.kind === 'image' ? 'image' : 'video',
    });
    return sendJson(res, out.ok ? 200 : 400, out);
  }
  // native Slack egress (proactive): DM a person by Slack user id or email. Audited as `slack.dm`.
  if (method === 'POST' && p === '/api/agent/slack/dm') {
    const b = await readBody(req);
    const session = String(b.session || '');
    if (!tm.hasSession(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    if (!slack) return sendJson(res, 503, { error: 'slack not available' });
    const out = await slack.dmMember(session, String(b.to || ''), String(b.text || ''));
    return sendJson(res, out.ok ? 200 : 400, out.ok ? { ok: true } : { ok: false, error: out.error });
  }
  // native Discord egress (proactive): post to any channel by id. Audited as `discord.send`.
  if (method === 'POST' && p === '/api/agent/discord/send') {
    const b = await readBody(req);
    const session = String(b.session || '');
    if (!tm.hasSession(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    if (!discord) return sendJson(res, 503, { error: 'discord not available' });
    const out = await discord.sendToChannel(session, String(b.channel || ''), String(b.text || ''));
    return sendJson(res, out.ok ? 200 : 400, out.ok ? { ok: true } : { ok: false, error: out.error });
  }
  // native Discord egress (proactive): DM a person by Discord user id. Audited as `discord.dm`.
  if (method === 'POST' && p === '/api/agent/discord/dm') {
    const b = await readBody(req);
    const session = String(b.session || '');
    if (!tm.hasSession(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    if (!discord) return sendJson(res, 503, { error: 'discord not available' });
    const out = await discord.dmMember(session, String(b.to || ''), String(b.text || ''));
    return sendJson(res, out.ok ? 200 : 400, out.ok ? { ok: true } : { ok: false, error: out.error });
  }
  // launcher signal that the claude process exited (→ completion fallback + mark idle).
  if (method === 'POST' && p === '/api/ended') {
    const b = await readBody(req);
    const session = String(b.session || '');
    if (!tm.hasSession(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    tm.markEnded(session);
    return sendJson(res, 200, { ok: true });
  }
  // Claude Code Stop hook (stop-hook.sh): claude finished a turn. For an UNATTENDED (automation/task)
  // run this is the end-of-run signal — the server closes it now UNLESS a human has taken it over / is
  // watching / it's blocked on a person (see markTurnIdle). Best-effort, session-secret gated.
  if (method === 'POST' && p === '/api/turn-idle') {
    const b = await readBody(req);
    const session = String(b.session || '');
    if (!tm.hasSession(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    tm.markTurnIdle(session);
    return sendJson(res, 200, { ok: true });
  }
  // Claude Code LIFECYCLE hook (lifecycle-hook.sh): the rest of the turn/session state machine —
  // `UserPromptSubmit` (a turn is starting), `StopFailure` (the turn died on an API error, so no `Stop`
  // ever fires) and `SessionEnd` (the run is over, with claude's own reason). Best-effort, session-secret
  // gated like the other loopback beacons.
  if (method === 'POST' && p === '/api/session-event') {
    const b = await readBody(req);
    const session = String(b.session || '');
    if (!tm.hasSession(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    // A human pasting a credential into the TUI: tell the hook to hold the prompt (it prints claude's
    // `decision: block`), and don't start a turn that never happens. Server-delivered text is skipped.
    if (b.event === 'UserPromptSubmit' && typeof b.prompt === 'string' && b.prompt) {
      const hold = tm.holdHumanPrompt(session, b.prompt, 'tui');
      if (hold) return sendJson(res, 200, { ok: true, hold });
    }
    // Who sent this turn — and, when it isn't the run-as member, one line telling the agent (the hook hands
    // it to claude as `additionalContext`).
    const speaker = b.event === 'UserPromptSubmit' && typeof b.prompt === 'string' ? tm.attributeTurn(session, b.prompt) : null;
    // A connection that landed while this run was idle at its prompt (src/edge/connection-notice.ts): the
    // next turn is the first chance to say which MCP server reaches it — typically "added it, try now".
    const notice = b.event === 'UserPromptSubmit' ? tm.takeSessionNotice(session) : undefined;
    if (notice) os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: tm.sessionAgent(session) ?? 'agent', type: 'connector.connected.delivered', data: { via: 'prompt' } });
    const context = [speaker, notice].filter(Boolean).join('\n\n') || null;
    tm.recordLifecycle(session, String(b.event || ''), { reason: String(b.reason || ''), errorType: String(b.errorType || '') });
    if (context) return sendJson(res, 200, { ok: true, context });
    return sendJson(res, 200, { ok: true });
  }
  // Claude Code Notification hook (notify-hook.sh): the session is blocked waiting on the human
  // (permission prompt / idle). Surface a per-session inbox bell. Session-secret gated like the rest.
  if (method === 'POST' && p === '/api/notify') {
    const b = await readBody(req);
    const session = String(b.sessionId || '');
    if (!tm.hasSession(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    tm.notify(session, String(b.agent || ''), String(b.kind || ''), String(b.message || ''));
    return sendJson(res, 200, { ok: true });
  }
  // Runtime session-id capture. Claude Code lets the OS PIN the transcript id up front
  // (`--session-id`), so it never calls this. Codex mints its OWN rollout UUID, so codex-launch.sh
  // discovers it (the per-session CODEX_HOME contains exactly one rollout file) and reports it back
  // here — that id is what `codex exec resume <id>` / `codex fork <id>` need later. Session-secret
  // gated like the rest of the loopback signals; first write wins, so a resumed run can't re-point an
  // existing conversation at a different transcript.
  if (method === 'POST' && p === '/api/runtime-session') {
    const b = await readBody(req);
    const session = String(b.session || '');
    if (!tm.hasSession(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const ok = tm.recordRuntimeSessionId(session, String(b.runtimeSessionId || ''));
    return sendJson(res, 200, { ok });
  }
  // attach-wrapper signal that a stopped session was resurrected (→ mark running again).
  // Resume pre-flight: the launcher asks, before exec'ing the runtime, whether this environment can
  // authenticate at all. A resurrection (attach.sh → claude-launch.sh with RESUME=1) never passes through
  // the server's launch path, so without this a locked-keychain box quietly resurrects panes that come up
  // "Not logged in" and burn a turn each. Answering here — rather than re-implementing the probe in bash —
  // keeps ONE implementation of what "usable credential" means. Fails OPEN by construction: only an
  // explicit `blocked` verdict stops a launch, so a server blip can never wedge the fleet.
  if (method === 'POST' && p === '/api/credential-check') {
    const b = await readBody(req);
    const session = String(b.session || '');
    if (!tm.hasSession(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const runtime = String(b.runtime || 'claude-code') as RuntimeId;
    if (!isCodingRuntime(runtime)) return sendJson(res, 400, { error: `unknown runtime: ${runtime}` });
    const blocked = tm.checkResumeCredentials(session, String(b.configDir || ''), runtime);
    return sendJson(res, 200, blocked ? { ok: false, ...blocked } : { ok: true });
  }
  // Prepare a resume (claude-launch.sh, every RESUME=1, BEFORE the credential check): move it off a
  // credential dir that can no longer sign in (`repinResumeAccount`), then stage the transcript into the dir
  // it will run under (`stageResumeTranscript`). A returned `configDir` is the launcher's new
  // CLAUDE_CONFIG_DIR. Fails OPEN: any non-answer resumes exactly as before.
  if (method === 'POST' && p === '/api/resume-prepare') {
    const b = await readBody(req);
    const session = String(b.session || '');
    if (!tm.hasSession(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const moved = tm.repinResumeAccount(session, String(b.configDir || ''));
    const transcript = tm.stageResumeTranscript(session, moved ?? String(b.configDir || ''));
    return sendJson(res, 200, { ok: true, transcript, ...(moved ? { configDir: moved } : {}) });
  }
  if (method === 'POST' && p === '/api/resumed') {
    const b = await readBody(req);
    const session = String(b.session || '');
    if (!tm.hasSession(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    tm.markResumed(session);
    return sendJson(res, 200, { ok: true });
  }

  // ── knowledge base, agent-facing (loopback, session-scoped). author = agent:<id>, derived server-side ──
  if (method === 'GET' && p === '/api/kb/search') {
    const session = url.searchParams.get('session') || '';
    if (!tm.sessionAgent(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const tags = (url.searchParams.get('tags') || '').split(',').map((t) => t.trim()).filter(Boolean);
    const pages = os.kb.search({
      tenant: os.tenant, query: url.searchParams.get('q') || '',
      section: url.searchParams.get('section') || undefined,
      tags: tags.length ? tags : undefined, limit: Number(url.searchParams.get('limit')) || 12,
    });
    // `sections` is the full folder tree (all existing section paths) so an agent can file a new page
    // into the existing structure instead of inventing an inconsistent folder name.
    return sendJson(res, 200, { pages, sections: os.kb.sections(os.tenant) });
  }
  if (method === 'GET' && p === '/api/kb/read') {
    const session = url.searchParams.get('session') || '';
    if (!tm.sessionAgent(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const page = os.kb.read(os.tenant, url.searchParams.get('section') || '', url.searchParams.get('slug') || '');
    if (page) os.kb.recordRead(page.id); // an agent opened it — bump the fetch counter (auto-archive signal)
    return sendJson(res, page ? 200 : 404, page ? { page } : { error: 'page not found' });
  }
  // One route for both write shapes: `kb_write` (body | file → full replacement, shrink-guarded) and
  // `kb_edit` (edits/append → a patch against the CURRENT page). Planned in `state/kb-edit.ts`.
  if (method === 'POST' && p === '/api/kb/write') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    if (!b.section || !b.slug) return sendJson(res, 400, { error: 'section and slug are required' });
    try {
      let body: unknown = b.body;
      let fromFile: string | undefined;
      if (b.file !== undefined && b.file !== null && String(b.file).trim()) {
        if (body !== undefined && body !== null) return sendJson(res, 200, { ok: false, error: 'pass either body or file, not both' });
        const dir = os.agents.get(agent)?.dir;
        if (!dir) return sendJson(res, 200, { ok: false, error: 'agent has no working folder' });
        const f = readKbSourceFile(dir, String(b.file));
        if (!f.ok) return sendJson(res, 200, { ok: false, error: f.error });
        body = f.body; fromFile = f.rel;
      }
      const current = os.kb.read(os.tenant, String(b.section), String(b.slug));
      const plan = planKbWrite(current ? { body: current.body, rev: current.rev } : null, {
        body, edits: b.edits, append: b.append, underHeading: b.underHeading, baseRev: b.baseRev, confirmRewrite: b.confirmRewrite,
      });
      if (!plan.ok) {
        if (plan.conflict) os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: 'kb.write.conflict', data: { section: String(b.section), slug: String(b.slug), baseRev: b.baseRev, rev: current?.rev ?? 0 } });
        else if (/^refused:/.test(plan.error)) os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: 'kb.write.refused', data: { section: String(b.section), slug: String(b.slug), rev: current?.rev ?? 0, bytesBefore: current?.body.length ?? 0 } });
        return sendJson(res, 200, { ok: false, error: plan.error, conflict: plan.conflict ?? false, rev: current?.rev ?? 0 });
      }
      const page = os.kb.write({
        tenant: os.tenant, section: String(b.section), slug: String(b.slug),
        title: typeof b.title === 'string' ? b.title : undefined, body: plan.body,
        tags: Array.isArray(b.tags) ? b.tags.map(String) : undefined,
        summary: typeof b.summary === 'string' ? b.summary : undefined, author: `agent:${agent}`,
      });
      os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: 'kb.written', data: { id: page.id, section: page.section, slug: page.slug, rev: page.rev, mode: plan.mode, bytesBefore: current?.body.length ?? 0, bytesAfter: plan.body.length, ...(fromFile ? { file: fromFile } : {}) } });
      return sendJson(res, 200, { ok: true, id: page.id, rev: page.rev, section: page.section, slug: page.slug, mode: plan.mode, chars: plan.body.length, notes: plan.notes });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  // KB revision history for a page (the agent can see what a write would clobber / what to revert to).
  if (method === 'GET' && p === '/api/kb/history') {
    const session = url.searchParams.get('session') || '';
    if (!tm.sessionAgent(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const page = os.kb.read(os.tenant, url.searchParams.get('section') || '', url.searchParams.get('slug') || '');
    if (!page) return sendJson(res, 404, { error: 'page not found' });
    return sendJson(res, 200, { current: page.rev, revisions: os.kb.history(page.id) });
  }
  // Revert a KB page to an earlier revision — itself a new, auditable, revertable write.
  if (method === 'POST' && p === '/api/kb/revert') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const page = os.kb.read(os.tenant, String(b.section || ''), String(b.slug || ''));
    if (!page) return sendJson(res, 404, { error: 'page not found' });
    const rev = Number(b.rev);
    if (!Number.isInteger(rev) || rev < 1) return sendJson(res, 400, { error: 'a valid rev (>=1) is required' });
    try {
      const reverted = os.kb.revert(page.id, rev, `agent:${agent}`);
      if (!reverted) return sendJson(res, 200, { ok: false, error: `no such revision ${rev}` });
      os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: 'kb.reverted', data: { id: page.id, section: page.section, slug: page.slug, toRev: rev, rev: reverted.rev } });
      return sendJson(res, 200, { ok: true, section: reverted.section, slug: reverted.slug, rev: reverted.rev });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  // ── Tasks (agent loopback) ───────────────────────────────────────────────────
  // The shared work queue, reached by an in-session agent AS ITSELF: author/assignee:"me" are derived
  // server-side from the session row (never trusted from the body), like kb_write/schedule. Edits are
  // auto-apply + audited; a dispatched session is separately gated. See docs/tasks-plan.md.
  if (method === 'POST' && p === '/api/tasks/create') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const title = String(b.title || '').trim();
    if (!title) return sendJson(res, 400, { error: 'title is required' });
    // Resolve the assignee, then validate an `agent:<id>` target actually exists — a task assigned to a
    // non-existent agent silently never dispatches (it just rots on the board), so reject it up front
    // with the valid roster instead of accepting an inert hand-off.
    // `suggestedAssignee` is the proposal-lane pick (the `suggest` tool arg): who the agent thinks should work
    // a task a human will review — validated exactly like an assignee, since accepting turns it into one.
    // "null" / "none" / "" from an agent mean no pick, not a person called null.
    const resolvePick = (v: unknown): string | undefined => v === 'me' ? `agent:${agent}` : (typeof v === 'string' && v && os.tasks.canonicalAssignee(v) !== null ? v : undefined);
    const assignee = resolvePick(b.assignee);
    const suggestion = resolvePick(b.suggestedAssignee);
    for (const pick of [assignee, suggestion]) {
      // A PERSON must be someone on the team. A free-text name or email that resolves to nobody used to be
      // stored verbatim and the task was then invisible to everyone — nobody's "Mine", nobody's card.
      if (pick && !pick.startsWith('agent:') && !os.tasks.resolvesToMember(pick)) {
        return sendJson(res, 200, { ok: false, error: `"${pick}" is not a member of this workspace — assign a person by their member id or email (directory_lookup finds them), an agent as "agent:<id>", or "me".` });
      }
      if (!pick || !pick.startsWith('agent:')) continue;
      const targetId = pick.slice('agent:'.length);
      if (!os.agents.get(targetId)) {
        const valid = [...os.agents.values()].filter((a) => isCodingRuntime(a.runtime)).map((a) => a.id).join(', ');
        return sendJson(res, 200, { ok: false, error: `no agent "${targetId}" — assign to one of: ${valid} (call list_agents to see the roster)` });
      }
    }
    // A goal-plan run the requester chose to auto-run: the server force-stamps auto-dispatch on every task
    // this session files, regardless of what the agent passed (its prompt never sets the flag). See
    // Strategist.plan / TerminalManager.markPlanAutoDispatch.
    const planAuto = tm.isPlanAutoDispatch(session);

    // ── Sub-agent-only delegates ───────────────────────────────────────────────────────────────
    // A delegate whose only reason to exist separately is a FRESH CONTEXT (a reviewer, a critic, a
    // second opinion) does not need a governed session to provide one — a sub-agent already has its own
    // context, cannot see the caller's reasoning, and costs no launch/MCP boot/CLAUDE.md reload/pane.
    // Live evidence: globex's `code-reviewer` is documented in engineer's OWN prompt as
    // `Agent(subagent_type: code-reviewer)` and still took 12 task hand-offs in 7 days → 8 sessions,
    // $111, for reviews the sub-agent path performs for a fraction of it.
    // Refused on the agent lane only; a human dispatching from the console is a considered act.
    for (const pick of [assignee, suggestion]) {
      if (!pick || !pick.startsWith('agent:')) continue;
      const target = os.agents.get(pick.slice('agent:'.length));
      if (target?.subagentOnly) {
        os.audit.append({
          ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`,
          type: 'task.subagent_only.refused', data: { title, assignee: pick },
        });
        return sendJson(res, 200, {
          ok: false,
          error:
            `"${target.id}" is reachable as a sub-agent, not as a task assignee — it exists to give you a ` +
            `FRESH CONTEXT, which a sub-agent already provides without spawning a whole session. Use the ` +
            `Agent tool with subagent_type: "${target.id}" and hand it what it needs to judge (the diff, ` +
            `the PR number, the base ref). If you genuinely need work that outlives this turn, assign it ` +
            `to an agent that runs its own sessions.`,
        });
      }
    }

    // ── Self-dispatch refusal ──────────────────────────────────────────────────────────────────
    // An agent filing an auto-dispatch task for ITSELF is not delegation — it is the agent ending its
    // turn and immediately paying a full context reload to carry on doing what it was already doing.
    // Measured on the globex fleet over 7 days: 104 such tasks, 70 of them dispatched within 2 minutes
    // of being filed, $1,330 of sessions that rebuilt a context their own caller was still holding.
    //
    // There is no defer here to preserve: `dueAt` is a soft deadline that dispatchable() never reads, and
    // `startAt` defers other agents' work, not your own. Deferring a run of yourself is what the
    // `schedule` tool is for, and a board item to pick up later is just autoDispatch:false.
    //
    // Refused at CREATE rather than at dispatch so the agent learns inside the turn that still has the
    // context, and can simply continue. Exempt: a goal-plan run (`planAuto`), where the server stamps
    // auto-dispatch on a deliberate multi-step plan drained in dependsOn order — a plan step for the
    // planner itself is a structure the human opted into, not a turn boundary the agent invented.
    const wantsAutoDispatch = b.autoDispatch === true || b.autoDispatch === 'true' || planAuto;
    if (wantsAutoDispatch && !planAuto && assignee === `agent:${agent}`) {
      os.audit.append({
        ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`,
        type: 'task.self_dispatch.refused', data: { title },
      });
      return sendJson(res, 200, {
        ok: false,
        error:
          'you assigned this to yourself with autoDispatch — that would end your turn and respawn you ' +
          'with an empty context to do work you can do right now. Just do it in this turn. If you need ' +
          'it to run LATER, use `schedule`; if you want it on the board for someone to pick up, file it ' +
          'with autoDispatch:false; if you need a DIFFERENT agent, set that agent as the assignee.',
      });
    }

    // ── Proposed, not filed ────────────────────────────────────────────────────────────────
    // A task an agent files WITHOUT dispatching it is a claim that something is work — and on the live
    // fleet agents filed ~100% of all tasks (northwind, 14 days: 140 of 140), half of them board items
    // nobody had agreed to. So it lands `proposed`: never dispatched, never claimable, on ONE grouped
    // Inbox card per run for the accountable human to accept or dismiss. The agent is NOT blocked — it
    // gets the id back and carries on. Deliberately untouched: an auto-dispatch hand-off (a caller may be
    // waiting on it in task_wait — gating it would hang the caller on a click) and a goal-room/plan run
    // (`goal:` provenance — a human asked for that plan and reviews it under the goal).
    // ── Already on the board ───────────────────────────────────────────────────────────────
    // Re-filing work that is already open adds a copy, not a task (one live tenant had the same test-fix
    // task open eight times). Board items and proposals only: an auto-dispatch hand-off carries a caller
    // waiting on THIS task's poke-back, and quietly handing it someone else's task would break that loop.
    if (!wantsAutoDispatch) {
      const dup = os.tasks.findOpenDuplicate(os.tenant, title);
      if (dup) {
        os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: 'task.duplicate.refused', data: { title, existing: dup.id } });
        return sendJson(res, 200, {
          ok: true, id: dup.id, duplicate: true, status: dup.status,
          message: `Not filed — ${dup.id} "${dup.title}" is already open (${dup.status}${dup.assignee ? `, ${dup.assignee}` : ', unassigned'}). ` +
            'Add what you know to it with task_update({ id, note }) instead of filing it again.',
        });
      }
    }
    const proposed = !wantsAutoDispatch
      && !(tm.sessionProvenance(session) ?? '').startsWith('goal:')
      && os.settings.taskProposalsEnabled();
    if (proposed && os.tasks.openProposals(os.tenant, `agent:${agent}`) >= MAX_OPEN_TASK_PROPOSALS) {
      return sendJson(res, 200, {
        ok: false,
        error: `you already have ${MAX_OPEN_TASK_PROPOSALS} task proposals waiting for a human to review — ` +
          'do not file more until they are decided. Fold this into one of them (task_update with a note), ' +
          'or mention it in your report instead.',
      });
    }
    // A proposal names who should work it. The reviewer decides on "is this work, and is that the right
    // hand for it" in one look, and accepting adopts the pick — without one, every accept is followed by a
    // second trip to the board to find an assignee. Recorded as a SUGGESTION, not an assignment: nobody is
    // told "assigned to you" for work no human has agreed to, and assigning someone on the board is the
    // reviewer's act that accepts it.
    const proposedPick = suggestion ?? assignee;
    if (proposed && !proposedPick) {
      const roster = [...os.agents.values()].filter((a) => isCodingRuntime(a.runtime) && !a.subagentOnly).map((a) => a.id).join(', ');
      return sendJson(res, 200, {
        ok: false,
        error: 'this task will be PROPOSED for a human to accept, so suggest who should work it: pass suggest with the ' +
          `agent best placed to do it ("agent:<id>" — one of: ${roster}), "me" if it is yours, or a member id ` +
          'if only a person can. It is recorded as a suggestion the reviewer can change.',
      });
    }

    // Poke-back: an agent delegating to ANOTHER agent is woken when the delegate finishes (the MCP layer
    // defaults this ON for agent→agent hand-offs so the delegation loop closes itself). We stamp the
    // caller's agent id + pinned claude transcript so the task notifier can wake this session on
    // done/blocked. Only for a hand-off to a DIFFERENT agent — a self-assignment has no separate caller to
    // wake (and waking your own transcript from its own delegate would loop), so we drop the self-poke.
    const pokeOnDone = (b.pokeOnDone === true || b.pokeOnDone === 'true')
      && !!assignee && assignee.startsWith('agent:') && assignee !== `agent:${agent}`;
    // Per-task runtime tuning — the delegator may pin the dispatched session's model / reasoning effort
    // (validated the same way agent manifests are: unknown effort/permissionMode is rejected, model is
    // free-form). We only carry model+effort onto the task (permissionMode is interactive-only and a
    // task dispatch runs the unattended lane, so it wouldn't apply).
    const { tuning, error: tErr } = sanitizeRuntimeTuning(b);
    if (tErr) return sendJson(res, 200, { ok: false, error: tErr });
    try {
      // owner defaults to the creating session's run-as member — HUMAN PASSTHROUGH: a task filed by an
      // agent acting as Alice dispatches (later) as Alice too, so accountability ladders to the person.
      // Goals as the spine (docs/tasks-plan.md §8d): a run that knows what goal it works for — a goal-room
      // run, a dispatched task's run, an automation that declares one — files its work under that goal
      // without the agent naming it. An explicit goalId/betId wins; a parentId inherits the parent's in
      // the store, which is more specific than the session's.
      const explicitGoal = typeof b.goalId === 'string' && b.goalId ? b.goalId : undefined;
      const noBet = b.betId === 'none';
      const explicitBet = typeof b.betId === 'string' && b.betId && !noBet ? b.betId : undefined;
      const own = explicitBet || typeof b.parentId === 'string' ? {} : workContextFor(os.db, tm.sessionProvenance(session));
      // Naming the goal the run already works for must not lose the bet it works for.
      const ctx = explicitGoal && explicitGoal !== own.goalId ? {} : own;
      // Goal → Bet → Task: work on a goal with running bets belongs to one of them or says it does not. The
      // agent knows which; the server never guesses, because a wrong link credits a bet with work it did not get.
      const taskGoal = explicitGoal ?? ctx.goalId;
      if (taskGoal && !explicitBet && !noBet && !ctx.betId && typeof b.parentId !== 'string') {
        const live = os.bets.list(os.tenant, { goalId: taskGoal, state: 'live' }).filter((x) => x.state !== 'proposed');
        if (live.length) {
          return sendJson(res, 200, { ok: false, error: `this goal has running bets, so say which one this work is for. Call again with betId set to one of these, or betId "none" if it serves the goal but no bet: ${live.map((x) => `${x.id} (${x.title})`).join('; ')}` });
        }
      }
      const task = os.tasks.create({
        tenant: os.tenant, title, body: b.body !== undefined ? String(b.body) : '',
        assignee: proposed ? undefined : (assignee ?? suggestion),
        suggestedAssignee: proposed ? proposedPick : undefined,
        owner: tm.sessionRunAs(session),
        priority: typeof b.priority === 'number' ? b.priority : undefined,
        labels: Array.isArray(b.labels) ? b.labels.map(String) : undefined,
        parentId: typeof b.parentId === 'string' ? b.parentId : undefined,
        mode: b.mode === 'interactive' ? 'interactive' : 'headless',
        model: tuning.model,
        effort: tuning.effort,
        autoDispatch: wantsAutoDispatch,
        goalId: explicitGoal ?? ctx.goalId,
        betId: explicitBet ?? (noBet ? undefined : ctx.betId),
        linkedVia: explicitGoal || explicitBet ? undefined : ctx.via,
        criteria: typeof b.criteria === 'string' && b.criteria ? b.criteria : undefined,
        dependsOn: Array.isArray(b.dependsOn) ? b.dependsOn.map(String) : undefined,
        callerAgent: pokeOnDone ? `agent:${agent}` : undefined,
        callerClaudeId: pokeOnDone ? tm.sessionClaudeId(session) : undefined,
        pokeOnDone: pokeOnDone || undefined,
        startAt: typeof b.startAt === 'number' && Number.isFinite(b.startAt) ? b.startAt : undefined,
        dueAt: typeof b.dueAt === 'number' && Number.isFinite(b.dueAt) ? b.dueAt : undefined,
        createdBy: `agent:${agent}`,
        status: proposed ? 'proposed' : undefined,
      });
      os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: proposed ? 'task.proposed' : 'task.created', data: { id: task.id, title: task.title, assignee: task.assignee ?? null, ...(task.suggestedAssignee ? { suggested: task.suggestedAssignee } : {}) } });
      if (proposed) {
        tm.recordTaskProposal(session, agent, task);
        return sendJson(res, 200, { ok: true, id: task.id, proposed: true, suggestedAssignee: task.suggestedAssignee });
      }
      // Immediate dispatch (parity with the console route above): an agent-assigned auto-dispatch hand-off
      // starts NOW rather than waiting for the next ~20s scheduler tick, so a delegated task begins the
      // moment it's filed — and a waiting caller (task_wait / wait:true) makes progress at once.
      // EXCEPTION — a goal-plan run: let the ~20s tick drain the whole plan in dependsOn order, one session
      // per agent, instead of racing every dep-free task to a session the instant it's filed (the plan is
      // still being written; the tick's dispatchable() throttle is what we want here).
      if (!planAuto && task.autoDispatch && (task.assignee || '').startsWith('agent:')) autos.dispatchTask(task.id, { guard: true, by: `agent:${agent}` });
      return sendJson(res, 200, { ok: true, id: task.id });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  if (method === 'GET' && p === '/api/tasks/list') {
    const session = url.searchParams.get('session') || '';
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const rawAssignee = url.searchParams.get('assignee') || undefined;
    const tasks = os.tasks.list({
      tenant: os.tenant,
      status: (url.searchParams.get('status') as TaskStatus) || undefined,
      assignee: rawAssignee === 'me' ? `agent:${agent}` : rawAssignee,
      label: url.searchParams.get('label') || undefined,
      query: url.searchParams.get('q') || undefined,
      limit: Number(url.searchParams.get('limit')) || undefined,
    });
    return sendJson(res, 200, { tasks });
  }
  if (method === 'GET' && p === '/api/tasks/get') {
    const session = url.searchParams.get('session') || '';
    if (!tm.sessionAgent(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const found = os.tasks.withEvents(url.searchParams.get('id') || '');
    if (!found) return sendJson(res, 404, { error: 'task not found' });
    return sendJson(res, 200, { ...found, attachments: os.tasks.attachments(found.task.id), dependents: os.tasks.dependents(found.task.id), children: os.tasks.children(found.task.id), discussion: tm.discussionTimeline(found.task.id) });
  }
  // agent posts into a task's Discussion (the `task_say` tool). Author = the calling agent; @mentions
  // escalate (a member → addressed card+DM, an agent → resumed/spawned on the task). Quiet otherwise.
  if (method === 'POST' && p === '/api/tasks/say') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const id = String(b.id || '').trim();
    const message = String(b.message || '').trim();
    if (!id || !message) return sendJson(res, 200, { ok: false, error: 'id and message are required' });
    const out = autos.postTaskDiscussion({ taskId: id, author: `agent:${agent}`, agent, body: message, runAs: tm.sessionRunAs(session) });
    return sendJson(res, 200, out.ok ? { ok: true, mentioned: out.mentionedMembers, agents: out.agentRuns } : { ok: false, error: out.error });
  }
  if (method === 'POST' && p === '/api/tasks/claim') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const task = os.tasks.claim(String(b.id || ''), agent, session);
    if (!task) {
      const t = os.tasks.get(String(b.id || ''));
      if (t?.status === 'todo' && t.startAt && t.startAt > Date.now()) return sendJson(res, 200, { ok: false, error: `this task does not start before ${new Date(t.startAt).toISOString()}` });
      return sendJson(res, 200, { ok: false, error: 'task not found, already claimed, or closed' });
    }
    os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: 'task.claimed', data: { id: task.id } });
    return sendJson(res, 200, { ok: true, task });
  }
  if (method === 'POST' && p === '/api/tasks/update') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const id = String(b.id || '');
    // A proposal is a human's to accept. The agent may withdraw its own (→ cancelled) or refine the text,
    // but moving it onto the board — or parking a real task back in `proposed` — is refused.
    const cur = os.tasks.get(id);
    const curStatus = typeof b.status === 'string' ? cur?.status : undefined;
    if (b.status === 'proposed' && curStatus !== 'proposed') {
      return sendJson(res, 200, { ok: false, error: '"proposed" is only for tasks you file — it is not a status you can move a task back into.' });
    }
    if (curStatus === 'proposed' && b.status !== 'proposed' && b.status !== 'cancelled') {
      return sendJson(res, 200, { ok: false, error: 'this task is a proposal awaiting a human — only they can accept it onto the board. You can withdraw it (status:"cancelled") or edit its details; otherwise leave it.' });
    }
    // Blocking without saying WHAT you are blocked on is refused rather than guessed. The wake-up routing
    // hangs off this (a human blocker cards the owner instead of resuming the delegating agent), and the
    // fleet's first day with the field shipped four human blockers and zero declarations — an optional
    // field on a tool an agent calls with minimal args is not a field. Explicit `null` = a current client
    // whose agent omitted it; `undefined` = an older MCP process that has no such field, accepted as
    // before so a live session can always still block.
    if (String(b.status || '') === 'blocked' && b.blockedOn === null) {
      return sendJson(res, 200, {
        ok: false,
        error: 'Say what this is blocked on: call task_update again with blockedOn:"human" (only a person can decide or approve), "agent" (another agent owes you something), "external" (a third party, build or vendor) or "scheduled" (a run you scheduled will finish it). It decides who gets woken — "human" alerts the task owner instead of resuming the agent that handed you this.',
      });
    }
    // Buttons answer the question in `note`, so without one the card would show choices with no question.
    const blockOptions = Array.isArray(b.options) ? (b.options as unknown[]).map((o) => String(o).trim()).filter(Boolean) : undefined;
    if (blockOptions?.length) {
      const blocks = b.status === 'blocked' || (b.status === undefined && cur?.status === 'blocked');
      const onHuman = (b.blockedOn ?? cur?.blockedOn) === 'human';
      if (!blocks || !onHuman) return sendJson(res, 200, { ok: false, error: '`options` are one-click answers for a person: use them with status:"blocked" and blockedOn:"human".' });
      if (typeof b.note !== 'string' || !b.note.trim()) return sendJson(res, 200, { ok: false, error: '`options` need a `note` with the question they answer.' });
    }
    // `scheduled` is only true if a run of this agent's own is pending to finish it — resolved here, never
    // taken on the agent's word, because a scheduled task is kept out of every "needs you" surface.
    let resume: { at: number; ref: string } | undefined;
    if (b.blockedOn === 'scheduled' && (String(b.status || '') === 'blocked' || (b.status === undefined && cur?.status === 'blocked'))) {
      const r = pendingScheduledRun(autos, agent, id, typeof b.scheduleId === 'string' && b.scheduleId ? b.scheduleId : undefined);
      if ('error' in r) return sendJson(res, 200, { ok: false, error: r.error });
      resume = r;
    }
    // On a proposal the agent's assignee is still only a suggestion — re-pointing it revises the pick, it
    // doesn't assign anyone (that, and the accept it implies, is the reviewer's).
    const nextAssignee = b.assignee === null || (typeof b.assignee === 'string' && b.assignee && os.tasks.canonicalAssignee(b.assignee) === null) ? null : (b.assignee === 'me' ? `agent:${agent}` : (typeof b.assignee === 'string' && b.assignee ? b.assignee : undefined));
    if (typeof nextAssignee === 'string' && !nextAssignee.startsWith('agent:') && !os.tasks.resolvesToMember(nextAssignee)) {
      return sendJson(res, 200, { ok: false, error: `"${nextAssignee}" is not a member of this workspace — assign a person by their member id or email (directory_lookup finds them), an agent as "agent:<id>", or "me".` });
    }
    const suggesting = cur?.status === 'proposed' && nextAssignee !== undefined;
    const task = requestMetrics.phase('task:update.store', () => os.tasks.update(id, {
      status: typeof b.status === 'string' ? (b.status as TaskStatus) : undefined,
      assignee: suggesting ? undefined : nextAssignee,
      suggestedAssignee: suggesting ? nextAssignee : undefined,
      priority: typeof b.priority === 'number' ? b.priority : undefined,
      labels: Array.isArray(b.labels) ? b.labels.map(String) : undefined,
      mode: b.mode === 'headless' || b.mode === 'interactive' ? b.mode : undefined,
      goalId: b.goalId === null ? null : (typeof b.goalId === 'string' ? b.goalId : undefined),
      betId: b.betId === null || b.betId === 'none' ? null : (typeof b.betId === 'string' && b.betId ? b.betId : undefined),
      criteria: b.criteria === null ? null : (typeof b.criteria === 'string' ? b.criteria : undefined),
      dependsOn: Array.isArray(b.dependsOn) ? b.dependsOn.map(String) : undefined,
      startAt: b.startAt === null ? null : (typeof b.startAt === 'number' && Number.isFinite(b.startAt) ? b.startAt : undefined),
      dueAt: b.dueAt === null ? null : (typeof b.dueAt === 'number' && Number.isFinite(b.dueAt) ? b.dueAt : undefined),
      // What a `blocked` task waits on — decides whether the delegating agent is woken or only the owner
      // is carded. Validated against the vocabulary here; the store clears it when the task leaves blocked.
      blockedOn: b.blockedOn === null ? null : (TASK_BLOCKED_ON as readonly string[]).includes(String(b.blockedOn)) ? (b.blockedOn as TaskBlockedOn) : undefined,
      ...(resume ? { resume } : {}),
      blockOptions,
      note: typeof b.note === 'string' ? b.note : undefined,
      by: `agent:${agent}`,
    }));
    if (!task) return sendJson(res, 200, { ok: false, error: 'task not found' });
    os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: task.status === 'done' ? 'task.completed' : 'task.updated', data: { id: task.id, status: task.status } });
    return sendJson(res, 200, { ok: true, task });
  }
  // A delegating agent long-polls this until a handed-off task finishes (the `task_wait` tool). Each poll,
  // if the task is stalled — not terminal, not deliberately `blocked`, assigned to an agent, and nothing
  // live is on it — kick a guarded immediate dispatch so WAITING drives the work forward and auto-retries a
  // crashed run. dispatchTask is guarded (no double-spawn while alive) + attempt-ceilinged (parks `blocked`
  // after TASK_MAX_ATTEMPTS), so re-polling a crash-looping child self-limits. Returns a compact snapshot;
  // no new trust surface — the dispatched session is still fully gated. Auto-apply + audited via dispatchTask.
  if (method === 'POST' && p === '/api/tasks/wait') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const t = os.tasks.get(String(b.id || ''));
    if (!t) return sendJson(res, 200, { ok: false, error: 'task not found' });
    // Nothing to wait for yet: blocking a live session until a start date days away only burns its timeout.
    if (t.status === 'todo' && t.startAt && t.startAt > Date.now()) return sendJson(res, 200, { ok: false, error: `it is scheduled to start ${new Date(t.startAt).toISOString()} — don't wait on it, read it later with task_get` });
    const terminal = t.status === 'done' || t.status === 'cancelled';
    if (!terminal && t.status !== 'blocked' && (t.assignee || '').startsWith('agent:') && !(t.lastSessionId && tm.reachable(t.lastSessionId))) {
      autos.dispatchTask(t.id, { guard: true, by: `wait:${agent}` });
    }
    // The delegate's closing "what I did" — the newest comment (task_update writes the done note as one).
    const note = os.tasks.latestNote(t.id) ?? null;
    return sendJson(res, 200, { ok: true, status: t.status, terminal, note, assignee: t.assignee ?? null });
  }
  // agent attaches a file from its own working folder onto a task (→ snapshot + `attach` event + audit).
  // The path is resolved strictly under the agent folder by the store; only that session may attach.
  if (method === 'POST' && p === '/api/tasks/attach') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const id = String(b.id || '').trim();
    const filePath = String(b.path || '').trim();
    if (!id || !filePath) return sendJson(res, 200, { ok: false, error: 'id and path are required' });
    const out = tm.attachTaskFile(session, id, filePath);
    return sendJson(res, 200, out.ok ? { ok: true, id: out.id, filename: out.filename } : { ok: false, error: out.error });
  }
  // Agent-triggered dispatch: spawn a governed session to work an agent-assigned task NOW, rather than
  // waiting on the scheduler tick (the async delegation kick). Same engine as the console "Dispatch" and
  // the tick — `autos.dispatchTask` — but guarded (guard:true), so a runaway agent can't pile up parallel
  // sessions on one task: if a session is already working it, this no-ops with a clear reason, and the
  // TASK_MAX_ATTEMPTS ceiling still parks a task that keeps failing. The spawned session runs AS the task
  // owner (human passthrough) and every effect it has still passes the gateway.
  if (method === 'POST' && p === '/api/tasks/dispatch') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const id = String(b.id || '').trim();
    if (!id) return sendJson(res, 200, { ok: false, error: 'id is required' });
    const r = autos.dispatchTask(id, { guard: true, by: `agent:${agent}` });
    return sendJson(res, 200, r.ok ? { ok: true, sessionId: r.sessionId } : { ok: false, error: r.reason });
  }

  // ── Goals (agent loopback) ───────────────────────────────────────────────────
  // Agents READ the strategic layer (goal_list/goal_get) and PROPOSE drafts (goal_propose). They cannot
  // activate or edit a goal — that stays a human owner/admin action on the console. See docs/goals-plan.md.
  if (method === 'GET' && p === '/api/goals/list') {
    const session = url.searchParams.get('session') || '';
    if (!tm.sessionAgent(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const goals = os.goals.list({
      tenant: os.tenant,
      status: (url.searchParams.get('status') as GoalStatus) || undefined,
      query: url.searchParams.get('q') || undefined,
      limit: Number(url.searchParams.get('limit')) || undefined,
    });
    return sendJson(res, 200, { goals, mainGoalId: os.settings.overview().mainGoalId });
  }
  if (method === 'GET' && p === '/api/goals/get') {
    const session = url.searchParams.get('session') || '';
    if (!tm.sessionAgent(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const found = os.goals.withEvents(url.searchParams.get('id') || '');
    if (!found) return sendJson(res, 404, { error: 'goal not found' });
    return sendJson(res, 200, { ...found, tasks: os.tasks.tasksForGoal(found.goal.id), progress: os.goals.progress(found.goal.id), metricStatus: os.goals.metricStatus(found.goal.id) ?? null });
  }
  // `goal_measure` — an agent (usually one woken by a cron whose whole job is measuring) records a reading
  // of a goal's metric. This is the input the deterministic review runs on, so it is deliberately the ONE
  // goal write agents get besides proposing: they may report the number, they may not move the goalposts
  // (target/status stay human-owned). The reading records WHO measured it, so a number posted by the same
  // agent that did the work is visibly self-reported. Pre-auth loopback, session-secret gated.
  if (method === 'POST' && p === '/api/goals/measure') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const goal = os.goals.get(String(b.goalId || ''));
    if (!goal) return sendJson(res, 404, { error: 'goal not found' });
    if (!goal.metric) return sendJson(res, 400, { error: `goal "${goal.title}" has no metric — suggest one with goal_update({ id, metric, rationale }); a human approves it before readings can be recorded` });
    if (goal.status === 'draft') return sendJson(res, 400, { error: `goal "${goal.title}" is still a draft, so its metric is only a suggestion — readings can be recorded once a human activates it` });
    const value = Number(b.value);
    if (!Number.isFinite(value)) return sendJson(res, 400, { error: 'value must be a number' });
    // `at` dates the reading to the window it MEASURES rather than the moment it was filed — the only way a
    // goal can be born carrying history somebody has already measured. Without it a backfill lands as N
    // readings seconds apart, which `metricStatus` correctly refuses to read as a trend: it needs a sample
    // SPANNING the metric's interval, so a goal provably 69% of the way to target still reports `new` for
    // its first few weeks (found on a live support goal, 6 real weekly readings inside 8 seconds).
    const at = readReadingAt(b.at);
    if (at === 'bad') return sendJson(res, 400, { error: 'at must be a date (YYYY-MM-DD) or epoch milliseconds' });
    if (at === 'future') return sendJson(res, 400, { error: 'at cannot be in the future — a reading dated ahead of now makes the staleness check negative, so the goal would never be reported unmeasured again' });
    if (at === 'ancient') return sendJson(res, 400, { error: `at is further back than ${READING_BACKFILL_YEARS} years — that cannot be the window you just measured` });
    const reading = os.goals.addReading(goal.id, value, `agent:${agent}`, { at, note: b.note != null ? String(b.note) : undefined });
    if (!reading) return sendJson(res, 400, { error: 'could not record the reading' });
    // A backfilled reading is flagged in the trail: readings are append-only and `source` already names the
    // agent, but an agent filing HISTORY is reshaping its own apparent trend, and that should be legible to
    // a human without diffing timestamps.
    const backfilled = at !== undefined && Date.now() - at > 86_400_000;
    os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: 'goal.measured', data: { goalId: goal.id, metric: goal.metric.name, value, at: reading.at, ...(backfilled ? { backfilled: true } : {}) } });
    const st = os.goals.metricStatus(goal.id);
    return sendJson(res, 200, { ok: true, reading, verdict: st?.verdict, metric: goal.metric.name, target: goal.metric.target ?? null });
  }

  // ── bets: an agent's falsifiable attempts at a goal's number (src/state/bets.ts) ────────────────
  // Loopback, session-secret gated, auto-apply + audited like tasks/KB. The ONE thing an agent cannot
  // do through here is set its own verdict: `observed_lift`/`verdict` are written only by the judging
  // sweep, so a bet's number is never the opinion of the agent that ran it.
  if (method === 'POST' && p === '/api/agent/bets/propose') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const goal = os.goals.get(String(b.goalId || ''));
    if (!goal) return sendJson(res, 404, { error: 'goal not found' });
    // The strategist only ever proposes, in every kind of run: its bets answer an ask no person has agreed to yet.
    const asked = agent === STRATEGIST_ID;
    const runner = b.runner ? String(b.runner).replace(/^agent:/, '') : undefined;
    if (runner && (runner === STRATEGIST_ID || !isCodingRuntime(os.agents.get(runner)?.runtime))) return sendJson(res, 400, { error: `"${runner}" cannot run a bet; pick an agent from list_agents` });
    if (asked && !runner) return sendJson(res, 400, { error: 'name a runner: the agent that does the work once a person starts this bet (list_agents)' });
    const open = asked ? os.bets.list(os.tenant, { goalId: goal.id, state: 'proposed' }).filter((x) => x.createdBy === `agent:${agent}`).length : 0;
    if (open >= MAX_ASKED_BETS) return sendJson(res, 400, { error: `${open} of your bets already wait for a person on this goal; stop here and report` });
    try {
      const bet = os.bets.create({
        tenant: os.tenant, goalId: goal.id, title: String(b.title || ''),
        hypothesis: b.hypothesis != null ? String(b.hypothesis) : undefined,
        lever: b.lever != null ? String(b.lever) : undefined,
        expectedLift: b.expectedLift !== undefined ? Number(b.expectedLift) : undefined,
        windowDays: b.windowDays !== undefined ? Number(b.windowDays) : undefined,
        baseline: b.baseline !== undefined ? Number(b.baseline) : undefined,
        parentId: b.parentId != null ? String(b.parentId) : undefined,
        runner,
        createdBy: `agent:${agent}`,
        start: b.start !== false && !asked,
      });
      if (bet.state === 'proposed') tm.postBetProposals(goal.id, bet, asked);
      os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: 'bet.created', data: { betId: bet.id, goalId: goal.id, title: bet.title, expectedLift: bet.expectedLift ?? null, windowDays: bet.windowDays, state: bet.state } });
      return sendJson(res, 200, { ok: true, bet });
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  if (method === 'POST' && p === '/api/agent/bets/list') {
    const b = await readBody(req);
    const session = String(b.session || '');
    if (!tm.sessionAgent(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const bets = os.bets.list(os.tenant, {
      goalId: b.goalId != null ? String(b.goalId) : undefined,
      state: b.state != null ? String(b.state) as BetState | 'live' : undefined,
      limit: b.limit !== undefined ? Number(b.limit) : undefined,
    });
    // Assets ride along: "how is my bet doing" is one call, not one per bet. The cap rides along too —
    // the agent's actual decision is "have I got a slot", and it used to learn the answer only by being
    // refused at `bet_propose`.
    const goalId = b.goalId != null ? String(b.goalId) : undefined;
    // Goal → Bet → Task: each bet carries how much work points at it, so a bet with assets but no tasks
    // (or tasks but no assets) is visible from the board without opening anything.
    const taskCounts = os.tasks.betTaskCounts(bets.map((bet) => bet.id));
    return sendJson(res, 200, {
      bets: bets.map((bet) => ({ ...bet, assets: os.bets.assets(bet.id), tasks: taskCounts[bet.id] ?? { total: 0, done: 0, open: 0 } })),
      cap: os.bets.maxLiveBets(),
      live: goalId ? os.bets.liveCount(os.tenant, goalId) : undefined,
    });
  }
  if (method === 'POST' && p === '/api/agent/bets/update') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const before = os.bets.get(String(b.betId || ''));
    if (!before) return sendJson(res, 404, { error: 'bet not found' });
    const state = b.state != null ? String(b.state) as BetState : undefined;
    if (state && !BET_STATES.includes(state)) return sendJson(res, 400, { error: `state must be one of: ${BET_STATES.join(', ')}` });
    // A bet that never ran is one no person has agreed to. An agent may withdraw it, never start it; checking the
    // clock and not the state also closes the detour through `killed`.
    if (!before.startedAt && state && state !== 'proposed' && state !== 'killed') {
      return sendJson(res, 403, { error: `bet "${before.title}" is waiting for a person, and only a person can start it (the goal's Work tab). You can withdraw it with state: "killed" and a lesson.` });
    }
    // A terminal verdict has to come with the lesson. The whole point of the object is that the next bet
    // is chosen from what the last one taught; "killed" with no reason teaches nothing.
    if ((state === 'kept' || state === 'killed' || state === 'expanded') && !String(b.lesson || before.lesson || '').trim()) {
      return sendJson(res, 400, { error: `set a lesson when you ${state} a bet — one sentence on what it taught` });
    }
    const bet = os.bets.update(before.id, {
      state,
      lesson: b.lesson != null ? String(b.lesson) : undefined,
      hypothesis: b.hypothesis != null ? String(b.hypothesis) : undefined,
      expectedLift: b.expectedLift !== undefined ? Number(b.expectedLift) : undefined,
      baseline: b.baseline !== undefined ? Number(b.baseline) : undefined,
      windowDays: b.windowDays !== undefined ? Number(b.windowDays) : undefined,
      by: `agent:${agent}`,
    });
    if (before.state === 'proposed') tm.settleBetProposals(before.goalId);
    os.audit.append({
      ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: 'bet.updated',
      // Both numbers in one row: what the arithmetic said, and what the agent decided about it. A kill on
      // a `met` bet (or a keep on a `short` one) is allowed and VISIBLE rather than impossible.
      data: { betId: before.id, from: before.state, to: bet?.state ?? before.state, verdict: before.verdict ?? null, observedLift: before.observedLift ?? null, lesson: !!(b.lesson ?? before.lesson) },
    });
    return sendJson(res, 200, { ok: true, bet });
  }
  if (method === 'POST' && p === '/api/agent/bets/asset') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    try {
      const asset = os.bets.addAsset(os.tenant, {
        betId: String(b.betId || ''), url: String(b.url || ''),
        kind: b.kind != null ? String(b.kind) as 'page' | 'post' | 'listing' | 'link' | 'other' : undefined,
        taskId: b.taskId != null ? String(b.taskId) : undefined,
      });
      os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: 'bet.asset.recorded', data: { betId: asset.betId, assetId: asset.id, url: asset.url, kind: asset.kind } });
      return sendJson(res, 200, { ok: true, asset });
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  if (method === 'POST' && p === '/api/agent/bets/measure') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const betId = String(b.betId || '');
    if (!os.bets.get(betId)) return sendJson(res, 404, { error: 'bet not found' });
    const asset = os.bets.measureAsset(betId, String(b.url || ''), {
      value: b.value !== undefined ? Number(b.value) : undefined,
      secondary: b.secondary !== undefined ? Number(b.secondary) : undefined,
      position: b.position !== undefined ? Number(b.position) : undefined,
      indexed: b.indexed !== undefined ? b.indexed === true : undefined,
      state: b.state != null ? String(b.state) as 'live' | 'removed' | 'redirected' : undefined,
    });
    if (!asset) return sendJson(res, 404, { error: `no asset with that url on bet ${betId} — record it first` });
    os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: 'bet.asset.measured', data: { betId, assetId: asset.id, value: asset.value ?? null, indexed: asset.indexed ?? null } });
    return sendJson(res, 200, { ok: true, asset });
  }

  // agent proposes a new goal — drafts a NOT-YET-ACTIVE goal (status 'draft') + posts a 'goal.proposed'
  // inbox card for an owner/admin to review and activate. Auto-apply + audited, like skill_propose.
  if (method === 'POST' && p === '/api/goals/propose') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const title = String(b.title || '').trim();
    if (!title) return sendJson(res, 400, { error: 'title is required' });
    // The number the goal should be judged by. Only a suggestion: it sits on the draft, editable, and
    // counts for nothing until a human activates the goal, which is what approves it.
    const pm = b.metric === undefined || b.metric === null ? undefined : parseGoalMetric(b.metric, undefined, { dateBaseline: true });
    if (pm && !pm.ok) return sendJson(res, 400, { error: pm.error });
    let dueAt: number | undefined;
    if (b.due !== undefined && b.due !== null && b.due !== '') {
      dueAt = /^\d{4}-\d{2}-\d{2}$/.test(String(b.due)) ? Date.parse(`${b.due}T12:00:00Z`) : NaN;
      if (!Number.isFinite(dueAt)) return sendJson(res, 400, { error: 'due must be a date (YYYY-MM-DD)' });
    }
    const parentId = b.parentId ? String(b.parentId) : undefined;
    if (parentId && !['active', 'draft'].includes(os.goals.get(parentId)?.status ?? '')) return sendJson(res, 400, { error: 'parentId must be an open goal (see goal_list)' });
    try {
      const goal = os.goals.create({
        tenant: os.tenant, title, body: b.body !== undefined ? String(b.body) : '',
        status: 'draft', metric: pm?.metric, dueAt, parentId,
        target: typeof b.target === 'string' && b.target ? b.target : undefined,
        owner: tm.sessionRunAs(session),
        labels: Array.isArray(b.labels) ? b.labels.map(String) : undefined,
        createdBy: `agent:${agent}`,
      });
      os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: 'goal.proposed', data: { id: goal.id, title: goal.title, ...(goal.metric ? { metric: goal.metric } : {}) } });
      // Metric first: the card is clamped in the feed, and the number is the part being approved.
      const metricLine = goal.metric ? `**Judged by:** ${describeMetric(goal.metric)}` : '**Judged by:** no metric suggested';
      tm.postGoalCard({ goalId: goal.id, agent, title: `Goal proposed — ${goal.title}`, body: `${metricLine}\n\n${goal.body || '(no description)'}`, audience: { kind: 'admins' } });
      return sendJson(res, 200, { ok: true, id: goal.id, metric: goal.metric ? describeMetric(goal.metric) : null });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  // Agent proposes an edit to an EXISTING goal's state (`goal_update`) — the maturity-tiered sibling of
  // goal_propose. Below the trust floor → refused; middle band → a 'goal.update.proposed' review card,
  // nothing applied; at/above the auto-apply bar → applied immediately (owner notified). The steering-wheel
  // transitions (activate / abandon / reopen / premature-achieve) always demote to a human. Pre-auth
  // loopback, session-secret gated (proposer resolved from the session row, not the body).
  if (method === 'POST' && p === '/api/goals/update') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    return sendJson(res, 200, tm.proposeGoalUpdate(session, agent, b));
  }

  // ── Agents (agent loopback) ──────────────────────────────────────────────────
  // The agent-author (and any agent, as the delegation surface) creates/refines agents AS ITSELF. Like
  // the tasks/kb tools this is auto-apply + audited (creating a definition escalates nothing — every
  // effect the new agent later has still passes the gate, and only a human can run/assign it). Mirrors
  // the member-facing POST /api/agents + /:id/config routes below, minus the admin gate.
  if (method === 'POST' && p === '/api/agents/create') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    if (!os.paths) return sendJson(res, 200, { ok: false, error: 'creating agents requires a data home' });
    const id = String(b.id || '').trim().toLowerCase();
    const description = String(b.description || '').trim();
    const claudeMd = String(b.claudeMd ?? '');
    const { tuning, error: tErr } = sanitizeRuntimeTuning(b);
    if (tErr) return sendJson(res, 200, { ok: false, error: tErr });
    if (!/^[a-z][a-z0-9-]{1,39}$/.test(id)) return sendJson(res, 200, { ok: false, error: 'id must be lowercase letters, digits and hyphens (2–40 chars, starting with a letter)' });
    if (os.agents.get(id)) return sendJson(res, 200, { ok: false, error: `an agent named "${id}" already exists` });
    if (!claudeMd.trim()) return sendJson(res, 200, { ok: false, error: 'a CLAUDE.md is required' });
    const folder = path.join(os.paths.userAgents, id);
    if (fs.existsSync(folder)) return sendJson(res, 200, { ok: false, error: `folder "${id}" already exists in the agents home` });
    const examplePrompts = sanitizeExamplePrompts(b.examplePrompts);
    const category = sanitizeCategory(b.category);
    const icon = sanitizeIcon(b.icon);
    const shellSecrets = sanitizeShellSecrets(b.shellSecrets);
    const skills = sanitizeAgentSkills(b.skills);
    const tools = sanitizeAgentTools(b.tools);
    const manifest: AgentManifest = {
      id, version: '1.0.0', description,
      ...(category ? { category } : {}),
      principal: `svc-${id}`, policyContext: os.policy.id, runtime: 'claude-code',
      ...tuning,
      ...(examplePrompts ? { examplePrompts } : {}),
      ...(shellSecrets ? { shellSecrets } : {}),
      ...(skills ? { skills } : {}),
      ...(tools ? { tools } : {}),
      ...(icon ? { icon } : {}),
      budget: { usdCap: 2.0, tokenCap: 400000, wallClockMs: 1800000 },
    };
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'agent.json'), JSON.stringify(manifest, null, 2) + '\n');
    fs.writeFileSync(path.join(folder, 'CLAUDE.md'), claudeMd);
    os.registerAgent({ ...manifest, dir: folder });
    os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: 'agent.created', data: { agent: id, runtime: 'claude-code', dir: folder, by: `agent:${agent}` } });
    return sendJson(res, 200, { ok: true, id });
  }
  // An agent READS an agent's current editable config (`agent_get`) — the counterpart that makes safe
  // editing possible at all. Without it the edit tools ask a caller to overwrite a document it is not
  // permitted to see, and a partial submission silently becomes the whole prompt. Defaults to the caller;
  // any target the propose lane could edit is readable (its prompt is fleet configuration, not a secret),
  // and a cross-agent read is audited so the reach stays visible.
  if (method === 'POST' && p === '/api/agents/get') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const id = String(b.id ?? agent).trim().toLowerCase() || agent;
    const editable = agentEditable(os, id);
    if (!editable.ok) return sendJson(res, 200, { ok: false, error: editable.error });
    const ag = editable.ag;
    const snap = readAgentSnapshot(ag);
    if (id !== agent) {
      os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: 'agent.config.read', data: { agent: id, by: `agent:${agent}` } });
    }
    const revs = os.agentRevisions.list(id);
    return sendJson(res, 200, {
      ok: true, id, self: id === agent,
      description: snap.description, category: snap.category, icon: snap.icon,
      model: snap.model, effort: snap.effort, outputStyle: snap.outputStyle,
      examplePrompts: snap.examplePrompts,
      claudeMd: snap.claudeMd, chars: snap.claudeMd.length,
      budget: assessClaudeMdSize(snap.claudeMd, snap.claudeMd).budget,
      budgetNote: assessClaudeMdSize(snap.claudeMd, snap.claudeMd).note,
      baseHash: contentHash(snap.claudeMd),
      latestRev: revs[0]?.rev ?? null,
    });
  }
  if (method === 'POST' && p === '/api/agents/update') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    if (!os.paths) return sendJson(res, 200, { ok: false, error: 'editing agents requires a data home' });
    // Self-only: an agent edits ITS OWN listing. The target is the session's agent, never a body id —
    // no agent can rewrite another agent's prompt/tuning (that side effect would skip the gate). A
    // human edits any agent from the console (the owner/admin routes below).
    const id = agent;
    if (b.id !== undefined && String(b.id).trim().toLowerCase() !== id)
      return sendJson(res, 200, { ok: false, error: `you can only edit your own listing ("${id}"), not "${String(b.id).trim().toLowerCase()}"` });
    // Same editability check as every other lane (claude-code, under the user-agents root).
    const editable = agentEditable(os, id);
    if (!editable.ok) return sendJson(res, 200, { ok: false, error: editable.error });
    const ag = editable.ag;
    const before = readAgentSnapshot(ag);
    // ── read-before-write: the caller's copy must still be the current one ──
    if (b.baseHash !== undefined && String(b.baseHash) !== contentHash(before.claudeMd)) {
      return sendJson(res, 200, {
        ok: false, outcome: 'refused', conflict: true, baseHash: contentHash(before.claudeMd),
        error: `your baseHash is stale — "${id}"'s CLAUDE.md has changed since you read it (now ${contentHash(before.claudeMd)}, ${before.claudeMd.length} chars). Re-read it with agent_get and redo your edit on the current text.`,
      });
    }
    // ── patch, append, or full replacement — resolved into one final text ──
    const resolved = resolveClaudeMd(before.claudeMd, b);
    if (!resolved.ok) return sendJson(res, 200, { ok: false, outcome: 'refused', error: resolved.error });
    const risk = resolved.text !== undefined ? assessClaudeMdEdit(before.claudeMd, resolved.text) : undefined;
    const size = resolved.text !== undefined ? assessClaudeMdSize(before.claudeMd, resolved.text) : undefined;
    const fields: Record<string, unknown> = {};
    for (const k of ['description', 'category', 'model', 'effort', 'icon', 'outputStyle', 'examplePrompts', 'shellSecrets', 'skills', 'tools'] as const) {
      if (k in b) fields[k] = b[k];
    }
    if (resolved.text !== undefined) fields.claudeMd = resolved.text;
    if (!Object.keys(fields).length) return sendJson(res, 200, { ok: false, outcome: 'refused', error: 'nothing to change — pass at least one field' });
    // ── retros on: the nightly retro is the ONE writer of an agent's own CLAUDE.md (docs/retro-plan.md) ──
    // A mid-run prompt change is queued as a note the retro weighs against the day's evidence; every other
    // field still applies now. A retro run itself files findings with retro_propose, never through here.
    const queueClaudeMd = 'claudeMd' in fields && os.settings.retroConfig().enabled;
    if (queueClaudeMd) {
      if (b.dryRun === true) {
        const rest = Object.keys(fields).filter((k) => k !== 'claudeMd');
        return sendJson(res, 200, { ok: true, id, outcome: 'dry_run', fields: rest, message: `Dry run — nothing was written. The CLAUDE.md change would be QUEUED for your nightly retro, not applied${rest.length ? `; ${rest.join(', ')} would apply now` : ''}.` });
      }
      autos.retro.queueNote(id, session, { ...(claudeMdPatchOf(b) ?? { claudeMd: fields.claudeMd }) });
      delete fields.claudeMd;
      if (!Object.keys(fields).length) {
        return sendJson(res, 200, {
          ok: true, id, outcome: 'queued', baseHash: contentHash(before.claudeMd),
          message: `Queued, not applied: your CLAUDE.md is changed once a day, by your nightly retro, which weighs this note against what your runs actually show. Your prompt is unchanged for now. If this is a fact or a procedure rather than an every-run rule, \`remember\` it or put it in the KB instead.`,
        });
      }
    }
    // ── dry run: say what WOULD happen, write nothing ──
    // Deliberately BEFORE the shrink guard: a dry run exists to make that guard discoverable, so it has
    // to report "this would be refused" rather than being refused itself.
    if (b.dryRun === true) {
      return sendJson(res, 200, {
        ok: true, id, outcome: 'dry_run', fields: Object.keys(fields),
        ...(risk ? { bytesBefore: risk.bytesBefore, bytesAfter: risk.bytesAfter, droppedHeadings: risk.droppedHeadings, destructive: risk.destructive } : {}),
        message: `Dry run — nothing was written. This would change ${Object.keys(fields).join(', ')}${risk ? `; CLAUDE.md ${diffStat(risk)}` : ''}${risk?.destructive ? `. It is DESTRUCTIVE (${risk.reason}) and would be REFUSED unless you pass confirmRewrite: true` : ''}.${size?.over ? ` It would be REFUSED: ${size.error!.replace(/^refused: /, '')}` : size?.note ? ` ${size.note}` : ''}`,
      });
    }
    // ── the size budget: self-improvement only appends, so growth past the budget is refused ──
    // No override flag on purpose — confirmRewrite exists because a big deletion can be deliberate, while
    // growing past the budget is never the only way to make a change (replace a rule, move one out).
    if (size?.over && !queueClaudeMd) {
      os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: 'agent.claudemd.over_budget', data: { agent: id, lane: 'self', bytesBefore: before.claudeMd.length, bytesAfter: size.chars, budget: size.budget } });
      return sendJson(res, 200, { ok: false, outcome: 'refused', overBudget: true, bytesBefore: before.claudeMd.length, bytesAfter: size.chars, budget: size.budget, error: size.error });
    }
    // ── the shrink guard: an accidental fragment looks exactly like this ──
    if (risk?.destructive && b.confirmRewrite !== true && !queueClaudeMd) {
      return sendJson(res, 200, {
        ok: false, outcome: 'refused', destructive: true,
        bytesBefore: risk.bytesBefore, bytesAfter: risk.bytesAfter, droppedHeadings: risk.droppedHeadings,
        error: `refused: ${risk.reason}. If you meant to submit only part of the prompt, don't — claudeMd REPLACES the whole file; use claudeMdEdits/claudeMdAppend to change part of it. If you really mean to remove that much, pass confirmRewrite: true.`,
      });
    }
    const out = applyAgentEdit(os, ag, fields, { summary: 'agent self-edit', author: `agent:${agent}` });
    if (!out.ok) return sendJson(res, 200, { ok: false, outcome: 'refused', error: out.error });
    const now = os.agents.get(id) ?? ag; // applyAgentEdit re-registered the manifest — log what it IS now
    os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: 'agent.config.updated', data: { agent: id, model: now.model, effort: now.effort, outputStyle: now.outputStyle, category: now.category, claudeMd: resolved.text !== undefined && !queueClaudeMd, ...(queueClaudeMd ? { claudeMdQueued: true } : { bytesBefore: risk?.bytesBefore, bytesAfter: risk?.bytesAfter, destructive: risk?.destructive ?? false }), rev: out.rev, by: `agent:${agent}` } });
    // The revert hint names the revision that holds the state we just replaced, so "undo this" is one call.
    const undo = out.rev && out.rev > 1 ? ` Saved as rev ${out.rev}; undo with agent_revert { rev: ${out.rev - 1} }.` : out.rev ? ` Saved as rev ${out.rev}.` : ' Nothing actually changed (identical to the current config).';
    return sendJson(res, 200, {
      ok: true, id, rev: out.rev, outcome: 'applied',
      ...(risk && !queueClaudeMd ? { bytesBefore: risk.bytesBefore, bytesAfter: risk.bytesAfter } : {}),
      baseHash: resolved.text !== undefined && !queueClaudeMd ? contentHash(resolved.text) : contentHash(before.claudeMd),
      message: `Applied to your listing "${id}" (${Object.keys(fields).join(', ')})${risk && !queueClaudeMd ? ` — CLAUDE.md ${diffStat(risk)}` : ''}.${undo} The next session you run will use it.${size?.note && !queueClaudeMd ? ` ${size.note}` : ''}${queueClaudeMd ? ' Your CLAUDE.md change was QUEUED for your nightly retro, not applied.' : ''}`,
    });
  }
  // Agent reads its OWN revision history (self-scoped) — pick a rev to revert to.
  if (method === 'POST' && p === '/api/agents/history') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const revisions = os.agentRevisions.list(agent).map((r) => ({
      rev: r.rev, author: r.author, summary: r.summary, createdAt: r.createdAt,
      description: r.description, claudeChars: r.claudeMd.length,
    }));
    return sendJson(res, 200, { ok: true, agent, revisions });
  }
  // Agent reverts ITS OWN listing to a prior revision (self-scoped) — the rollback for a bad self-edit.
  if (method === 'POST' && p === '/api/agents/revert') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    if (!os.paths) return sendJson(res, 200, { ok: false, error: 'editing agents requires a data home' });
    const ag = os.agents.get(agent);
    if (!ag?.dir) return sendJson(res, 200, { ok: false, error: `unknown agent "${agent}"` });
    const rev = Number(b.rev);
    const target = os.agentRevisions.get(agent, rev);
    if (!target) return sendJson(res, 200, { ok: false, error: `no revision ${b.rev} for "${agent}"` });
    const before = readAgentSnapshot(ag);
    const next = applyAgentSnapshot(os, ag, target);
    const newRev = os.agentRevisions.commit(os.tenant, agent, before, manifestToSnapshot(next, target.claudeMd), `revert to rev ${rev}`, `agent:${agent}`);
    os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: 'agent.config.reverted', data: { agent, toRev: rev, rev: newRev, by: `agent:${agent}` } });
    return sendJson(res, 200, { ok: true, id: agent, toRev: rev, rev: newRev });
  }

  // ── Apps (agent loopback) ────────────────────────────────────────────────────
  // An agent builds a hosted app AS ITSELF. Like agents/skills this is auto-apply + audited, but the
  // app lands PROPOSED (published:false) — a human reviews the code + capabilities and publishes it
  // (the review gate; see docs/apps-plan.md §6). Single-file for v1: the agent passes the server.js
  // source directly (like agent_create's claudeMd); multi-file bundles are a follow-up.
  if (method === 'POST' && p === '/api/apps/create') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    if (!os.apps.enabled) return sendJson(res, 200, { ok: false, error: 'hosting apps requires a data home' });
    const id = String(b.id || '').trim().toLowerCase();
    const name = String(b.name || '').trim() || id;
    if (!isValidAppSlug(id)) return sendJson(res, 200, { ok: false, error: 'id must be a DNS-safe slug: lowercase letters, digits and single hyphens (1–32 chars)' });
    if (os.apps.get(id)) return sendJson(res, 200, { ok: false, error: `an app named "${id}" already exists` });
    try {
      const manifest = os.apps.scaffold(id, {
        name, icon: b.icon !== undefined ? String(b.icon) : undefined,
        owner: tm.sessionRunAs(session), createdBy: `agent:${agent}`,
        capabilities: b.capabilities,
      });
      if (typeof b.serverJs === 'string' && b.serverJs.trim()) {
        fs.writeFileSync(path.join(manifest.dir!, 'app', 'server.js'), String(b.serverJs));
      }
      os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: 'app.created', data: { app: id, by: `agent:${agent}` } });
      tm.postAppCard({ slug: id, agent, title: `App proposed — ${name}`, body: `${agent} built a hosted app "${name}" (\`${id}\`). Review its code + capabilities and publish it to make it live.` });
      return sendJson(res, 200, { ok: true, id });
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  // An agent lists the apps in this workspace + their live status (to build on / avoid duplicating).
  if (method === 'GET' && p === '/api/apps/list') {
    const session = url.searchParams.get('session') || '';
    if (!tm.sessionAgent(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const appList = os.apps.list().map((a) => ({ id: a.id, name: a.name, published: !!a.published, createdBy: a.createdBy, status: appSup?.statusOf(a.id).status ?? 'cold' }));
    return sendJson(res, 200, { ok: true, apps: appList });
  }
  // An agent edits an app's manifest/source. On a PUBLISHED app the edit goes LIVE: the app is bounced so
  // the next open runs the new code, and stays published. (It used to be unpublished for re-review on
  // every edit, which took a live tool away from everyone each time an agent refreshed its data — v0.515.0.)
  // What an agent can't do alone is move the app's governed boundary out: a capability WIDENING (a new
  // agent to dispatch, a new secret, egress, a looser dependency posture) is parked as
  // `pendingCapabilities` for an owner/admin while the app keeps running on its approved grant. A
  // proposed app takes capabilities directly — its first publish reviews them.
  if (method === 'POST' && p === '/api/apps/update') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const id = String(b.id || '').trim().toLowerCase();
    const cur = os.apps.get(id);
    if (!cur) return sendJson(res, 200, { ok: false, error: `unknown app "${id}"` });
    const patch: Record<string, unknown> = {};
    for (const k of ['name', 'icon', 'lifecycle'] as const) if (b[k] !== undefined) patch[k] = b[k];
    if (b.idleTimeoutSec !== undefined) patch.idleTimeoutSec = Number(b.idleTimeoutSec);
    const live = !!cur.published;
    let widening: string[] = [];
    if (b.capabilities !== undefined) {
      const next = sanitizeAppCapabilities(b.capabilities);
      widening = live ? appCapabilityWidening(cur.capabilities, next) : [];
      if (!widening.length) patch.capabilities = next;
    }
    let saved = os.apps.save(id, patch);
    // A non-widening capability edit supersedes an earlier parked request; a widening one replaces it.
    if (b.capabilities !== undefined) saved = widening.length ? os.apps.stageCapabilities(id, b.capabilities, `agent:${agent}`) : os.apps.settleCapabilities(id, false);
    // Either way an earlier request's card is now stale (superseded or withdrawn) — close it.
    if (b.capabilities !== undefined && cur.pendingCapabilities) tm.resolveAppCards(id, 'rejected');
    if (typeof b.serverJs === 'string') fs.writeFileSync(path.join(cur.dir!, cur.entry), String(b.serverJs));
    if (live) appSup?.kill(id, `edited by ${agent} — live`);
    os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: 'app.updated', data: { app: id, by: `agent:${agent}`, live, ...(widening.length ? { pendingCapabilities: widening } : {}) } });
    if (widening.length) tm.postAppCard({ slug: id, agent, title: `App wants more access — ${cur.name}`, body: `${agent} asked for the live app "${cur.name}" (\`${id}\`) to ${widening.join('; ')}. It keeps running on its current access until you approve this on its Apps page.` });
    return sendJson(res, 200, { ok: true, id, rev: saved?.version, live, pendingCapabilities: widening });
  }
  // Multi-file authoring (agent loopback): an agent lists / reads / writes / deletes an app's source
  // files, so it can build a structured app (routes/, lib/, templates/) not just a single server.js.
  // Same session-secret gate as the other app tools; the store sandboxes every path.
  if (method === 'GET' && p === '/api/apps/files') {
    const session = url.searchParams.get('session') || '';
    if (!tm.sessionAgent(session)) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const id = String(url.searchParams.get('id') || '').trim().toLowerCase();
    if (!os.apps.get(id)) return sendJson(res, 200, { ok: false, error: `unknown app "${id}"` });
    const rel = url.searchParams.get('path');
    if (rel) {
      const content = os.apps.readFile(id, rel);
      return sendJson(res, 200, content === null ? { ok: false, error: 'no such file' } : { ok: true, path: rel, content });
    }
    return sendJson(res, 200, { ok: true, files: os.apps.listFiles(id) });
  }
  if (method === 'POST' && p === '/api/apps/file/write') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const id = String(b.id || '').trim().toLowerCase();
    const cur = os.apps.get(id);
    if (!cur) return sendJson(res, 200, { ok: false, error: `unknown app "${id}"` });
    const rel = String(b.path || '');
    if (!os.apps.writeFile(id, rel, typeof b.content === 'string' ? b.content : '')) return sendJson(res, 200, { ok: false, error: 'invalid or protected path' });
    const live = !!cur.published;
    if (live) appSup?.kill(id, `edited by ${agent} — live`); // bounce so the next open runs the new file
    os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: 'app.file.written', data: { app: id, path: rel, by: `agent:${agent}`, live } });
    return sendJson(res, 200, { ok: true, id, path: rel, live });
  }
  if (method === 'POST' && p === '/api/apps/file/delete') {
    const b = await readBody(req);
    const session = String(b.session || '');
    const agent = tm.sessionAgent(session);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!sessionSecretOk(session)) return sendJson(res, 403, { error: 'bad session secret' });
    const id = String(b.id || '').trim().toLowerCase();
    const cur = os.apps.get(id);
    if (!cur) return sendJson(res, 200, { ok: false, error: `unknown app "${id}"` });
    const rel = String(b.path || '');
    if (!os.apps.deleteFile(id, rel)) return sendJson(res, 200, { ok: false, error: 'cannot delete (missing, protected, or the entry file)' });
    if (cur.published) appSup?.kill(id, `edited by ${agent} — live`);
    os.audit.append({ ts: Date.now(), runId: session, tenant: os.tenant, principal: `agent:${agent}`, type: 'app.file.deleted', data: { app: id, path: rel, by: `agent:${agent}`, live: !!cur.published } });
    return sendJson(res, 200, { ok: true, id, path: rel, live: !!cur.published });
  }

  // ── App runtime callbacks (`/api/app/*`) ─────────────────────────────────────
  // A HOSTED APP calls these over loopback. It has no cookie and no session secret — it authenticates
  // with its per-launch app token (header `x-aos-app-secret`, exported as AOS_APP_TOKEN), verified by the
  // supervisor. These sit before the member gate, like the agent loopback routes, and enforce the app's
  // DEFAULT-DENY capabilities per call — so an app can only reach what its manifest declares. See
  // docs/apps-plan.md §4.
  const appSecretOk = (slug: string): boolean => !!appSup && appSup.verifyAppSecret(slug, String(req.headers['x-aos-app-secret'] || ''));
  if (method === 'POST' && p === '/api/app/dispatch') {
    const b = await readBody(req);
    const slug = String(b.slug || '').trim().toLowerCase();
    if (!appSecretOk(slug)) return sendJson(res, 403, { error: 'bad app secret' });
    const manifest = os.apps.get(slug);
    if (!manifest || !manifest.published) return sendJson(res, 404, { error: 'app not found or not published' });
    const agent = String(b.agent || '').trim().toLowerCase();
    // Capability gate (default-deny): the app may only trigger agents its manifest names.
    const allowed = manifest.capabilities.dispatchAgents ?? [];
    if (!agent || !allowed.includes(agent)) return sendJson(res, 403, { error: `app "${slug}" is not allowed to dispatch "${agent}" (declare it in capabilities.dispatchAgents)` });
    if (!os.agents.has(agent)) return sendJson(res, 400, { error: `unknown agent: ${agent}` });
    const goal = String(b.goal || b.input || '').trim();
    if (!goal) return sendJson(res, 400, { error: 'goal is required' });
    // Run-as: the human currently using the app (forwarded from the trusted X-Aos-Member the app got),
    // else the app's accountable owner. Validate it resolves to a real member; unknown → ownerless.
    // BOTH FORMS on the way in, a member ID on the way out — the two halves of one bug (#559). The
    // forwarded `X-Aos-Member` is an EMAIL while `manifest.owner` is a member id, so an email-only
    // lookup left every ownerless-by-manifest dispatch with no accountable human at all; and storing
    // `.email` put an address into `tasks.owner`, which every consumer reads as an id — the task
    // notifier (`resolveRecipients` → `getMember`) delivered to nobody, `t.owner === me.id` never
    // matched its own board, and the value rode through `dispatchTask` into the session's `run_as`.
    const wantRunAs = String(b.runAsMember || manifest.owner || '').trim();
    const runAsMember = wantRunAs ? os.team.resolveMemberRef(wantRunAs) : undefined;
    const owner = runAsMember?.id;
    const mode = b.mode === 'interactive' ? 'interactive' : 'headless';
    const task = os.tasks.create({
      tenant: os.tenant, title: goal.slice(0, 80), body: goal, assignee: `agent:${agent}`,
      owner, autoDispatch: true, mode, createdBy: `app:${slug}`,
    });
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: `app:${slug}`, type: 'app.dispatch', data: { app: slug, agent, task: task.id, runAs: owner ?? null, mode } });
    const fire = autos.dispatchTask(task.id, { guard: true, by: `app:${slug}` });
    // Synchronous convenience: bounded server-side wait until the delegate reaches a terminal state,
    // re-kicking dispatch as needed (mirrors task_wait). On timeout the app polls /api/app/dispatches.
    if (b.wait) {
      const deadline = Date.now() + APP_DISPATCH_WAIT_MS;
      for (;;) {
        const cur = os.tasks.get(task.id);
        if (!cur) break;
        const terminal = cur.status === 'done' || cur.status === 'cancelled';
        if (terminal || cur.status === 'blocked' || Date.now() >= deadline) {
          return sendJson(res, 200, { ok: true, taskId: task.id, status: cur.status, terminal, note: os.tasks.latestNote(task.id) ?? null });
        }
        if (!(cur.lastSessionId && tm.reachable(cur.lastSessionId))) autos.dispatchTask(task.id, { guard: true, by: `app:${slug}` });
        await sleep(1500);
      }
    }
    return sendJson(res, 200, { ok: true, taskId: task.id, status: 'todo', dispatched: fire.ok, sessionId: fire.ok ? fire.sessionId : undefined });
  }
  // An app lists the background runs IT triggered + their status (to poll for completion).
  if (method === 'GET' && p === '/api/app/dispatches') {
    const slug = String(url.searchParams.get('slug') || '').trim().toLowerCase();
    if (!appSecretOk(slug)) return sendJson(res, 403, { error: 'bad app secret' });
    const runs = os.tasks.list({ tenant: os.tenant, limit: 200 }).filter((t) => t.createdBy === `app:${slug}`).slice(0, 50).map((t) => ({
      taskId: t.id, title: t.title, agent: (t.assignee || '').replace(/^agent:/, ''), status: t.status,
      terminal: t.status === 'done' || t.status === 'cancelled', note: os.tasks.latestNote(t.id) ?? null,
      createdAt: t.createdAt,
    }));
    return sendJson(res, 200, { ok: true, dispatches: runs });
  }
  // An app reads one of ITS declared vault secrets at runtime (e.g. a key rotated since launch). Gated
  // by the per-app secret AND the manifest's default-deny `capabilities.secrets` — an app can only read
  // keys it declares. Value returned to the app only; audit records the key + found, never the value.
  if (method === 'POST' && p === '/api/app/secret/get') {
    const b = await readBody(req);
    const slug = String(b.slug || '').trim().toLowerCase();
    if (!appSecretOk(slug)) return sendJson(res, 403, { error: 'bad app secret' });
    const manifest = os.apps.get(slug);
    if (!manifest || !manifest.published) return sendJson(res, 404, { error: 'app not found or not published' });
    const key = String(b.key || '').trim();
    if (!key || !(manifest.capabilities.secrets ?? []).includes(key)) return sendJson(res, 403, { error: `app "${slug}" may not read "${key}" (declare it in capabilities.secrets)` });
    const value = os.secrets.getSync(os.tenant, `app:${slug}`, key);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: `app:${slug}`, type: 'app.secret.read', data: { app: slug, key, found: value !== undefined } });
    return sendJson(res, 200, value === undefined ? { ok: false, error: 'not set' } : { ok: true, key, value });
  }

  // Every other /api/* route requires a logged-in member.
  const member = memberFor(os, req);
  if (p.startsWith('/api/') && !member) return sendJson(res, 401, { error: 'not authenticated' });
  const me = member as Member; // safe below: all /api handlers past here are guarded

  // Host pressure for the sidebar chip (see host-metrics.ts). Deliberately tiny and DB-free: it is polled
  // on a timer by every open console tab, and the whole point is to stay honest when the box is struggling.
  if (method === 'GET' && p === '/api/host') return sendJson(res, 200, hostMetrics());
  // "What's new" — the user-facing feed generated from CHANGELOG.md's `**For users:**` / `**For admins:**`
  // lines (src/edge/whats-new.ts). Admin-only entries are filtered by role; `unseen` is per member.
  if (method === 'GET' && p === '/api/whats-new') {
    const admin = me.role === 'owner' || me.role === 'admin';
    const entries = whatsNew().filter((e) => admin || e.audience === 'all').slice(0, 40);
    const seen = os.settings.whatsNewSeen(me.id);
    return sendJson(res, 200, { entries, unseen: unseen(entries, seen).map((e) => e.id), seen, version: VERSION });
  }
  if (method === 'POST' && p === '/api/whats-new/seen') {
    os.settings.setWhatsNewSeen(me.id, VERSION);
    return sendJson(res, 200, { ok: true, seen: VERSION });
  }
  if (method === 'GET' && p === '/api/state') {
    // Members see only the agents they're allowed to run; owner/admin see all.
    const agents = terminalAgents(os).filter((a) => os.team.canRun(me, a.id));
    return sendJson(res, 200, {
      tenant: os.tenant,
      tenantName: os.tenantName,
      version: VERSION,
      // The IANA zone the box runs in — cron schedules fire in this local time, so the console labels
      // times/next-run with it (a browser in another zone would otherwise misread "9 AM").
      serverTz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      policy: os.policy.id,
      home: os.paths?.home,
      me,
      terminalAgents: agents.map((a) => a.id), // back-compat: existing UI lists ids
      agents, // richer: { id, description, runtime }
      capabilities: os.registry.list().map((c) => ({ id: c.id, description: c.description, defaultRisk: c.defaultRisk })),
      // OS-owned orientation appended to every claude-code agent's system prompt (after Company
      // context). Surfaced read-only in Settings → System so operators can see what the fleet is told.
      operatingNotes: AGENT_OS_OPERATING_NOTES,
      // Workspace-wide sessions-list display preference (cost / tokens / both). Read once on app load.
      sessionMetrics: os.settings.sessionMetrics(),
      // Days of the audit MIRROR kept (0 = all). Surfaced so Settings → System can show the window that
      // bounds the queryable copy; the JSONL system-of-record is unaffected by it.
      auditRetentionDays: os.settings.auditRetentionDays(),
    });
  }

  // ── agent trust / maturity stats ───────────────────────────────────────────────
  // "Which agent can the system trust to run with less oversight?" A read-side roll-up of signals
  // already flowing through the gateway (autonomy, denials), the sessions/tasks tables, and the
  // agents' own self-reports. See src/state/agent-stats.ts for the scoring rules.
  if (method === 'GET' && p === '/api/agents/stats') {
    // Members see stats only for agents they may run; owner/admin see the whole fleet. Passing the
    // visible ids includes freshly-created, zero-run agents (confidence: 'none') instead of hiding them.
    const visible = terminalAgents(os).filter((a) => os.team.canRun(me, a.id)).map((a) => a.id);
    const allow = new Set(visible);
    const stats = computeAgentStats(os.db, visible).filter((s) => allow.has(s.agentId));
    return sendJson(res, 200, { stats });
  }
  const agentStatMatch = p.match(/^\/api\/agents\/([\w.-]+)\/stats$/);
  if (method === 'GET' && agentStatMatch) {
    const id = agentStatMatch[1];
    if (!os.team.canRun(me, id)) return sendJson(res, 403, { error: 'forbidden' });
    return sendJson(res, 200, { stats: computeAgentStat(os.db, id) });
  }

  // ── presence ─────────────────────────────────────────────────────────────────
  // Who's online now: the most-recent activity per member (stamped ≤1/min in resolveSession). The
  // client decides the "online" threshold from `now` vs each `lastSeen`. Any member may read it.
  if (method === 'GET' && p === '/api/presence') {
    const lastSeen: Record<string, number> = {};
    for (const r of os.team.presence()) lastSeen[r.memberId] = r.lastSeenAt;
    return sendJson(res, 200, { now: Date.now(), lastSeen });
  }

  // ── self-update ────────────────────────────────────────────────────────────────
  // The deploy is a git checkout; "update available?" = "is the checkout behind origin?". Any member
  // can SEE the notification (cached fetch), only the owner can APPLY it (pull + rebuild + restart).
  if (method === 'GET' && p === '/api/update') {
    const force = url.searchParams.get('force') === '1' && (me.role === 'owner' || me.role === 'admin');
    const status = await checkForUpdate(force);
    return sendJson(res, 200, { ...status, canApply: me.role === 'owner', watch: os.settings.updateWatch() });
  }
  // The self-update WATCHER's config — whether this box tells anyone it has fallen behind, and whether
  // it may raise an owner approval that applies the update in place. Owner-only: it decides whether the
  // box can change itself. See src/edge/update-watch.ts.
  if (method === 'POST' && p === '/api/update/watch') {
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
    const b = await readBody(req);
    if (b.mode != null && !['off', 'notify', 'ask'].includes(String(b.mode))) return sendJson(res, 400, { error: 'mode must be off, notify or ask' });
    const watch = os.settings.setUpdateWatch({ mode: b.mode as never, everyHours: b.everyHours != null ? Number(b.everyHours) : undefined }, me.email);
    os.audit.append({ ts: Date.now(), runId: 'update', tenant: os.tenant, principal: me.email, type: 'update.watch.configured', data: { ...watch } });
    return sendJson(res, 200, { ok: true, watch });
  }
  // Run one watch pass NOW (owner/admin) — the "does this actually work on this box" button, and the
  // way to get a card immediately instead of waiting out the cadence. `force` also runs it when the
  // watcher is switched off, so the check itself can be tested without turning it on.
  if (method === 'POST' && p === '/api/update/watch/run') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const out = await new UpdateWatch(os, tm).run({ force: true });
    return sendJson(res, 200, out);
  }
  if (method === 'POST' && p === '/api/update/apply') {
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
    const pre = await checkForUpdate();
    if (!pre.updateAvailable) return sendJson(res, 200, { ok: false, steps: [], restarting: false, error: 'already up to date' });
    os.audit.append({ ts: Date.now(), runId: 'update', tenant: os.tenant, principal: me.email, type: 'update.applied', data: { from: pre.current, to: pre.latest, behind: pre.behind } });
    const result = await applyUpdate(os.tenant);
    return sendJson(res, 200, result);
  }
  // Plain restart (no pull/rebuild) — owner only. Bounces the process the service manager respawns.
  if (method === 'POST' && p === '/api/restart') {
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
    os.audit.append({ ts: Date.now(), runId: 'restart', tenant: os.tenant, principal: me.email, type: 'service.restarted', data: {} });
    return sendJson(res, 200, restartService(os.tenant));
  }

  // ── terminal attach authorization (nginx auth_request for /terminal/) ──────────
  // nginx calls this before proxying to ttyd. Being logged in is NOT enough (the generic /api/*
  // guard above already enforced that): a member may attach ONLY to a session they can see — their
  // own, or any if owner/admin. The targeted tmux name arrives as ?arg=aos-xxxx, on both the page
  // request and the websocket upgrade; nginx forwards the original request URI as X-Original-URI.
  // Requests with no session target (ttyd's own static assets) only need the valid login.
  if (method === 'GET' && p === '/api/terminal/authz') {
    const orig = String(req.headers['x-original-uri'] || '');
    const argFromOrig = orig.includes('?') ? new URLSearchParams(orig.slice(orig.indexOf('?') + 1)).get('arg') : null;
    const tmux = url.searchParams.get('arg') || argFromOrig || '';
    if (!tmux) return end(res, 204); // ttyd asset / no target → a valid login (already checked) is enough
    const sid = tm.sessionIdByTmux(tmux);
    if (!sid) return end(res, 403); // unknown session name → deny (no attach-to-most-recent)
    return end(res, tm.canOperateSession(sid, me) ? 204 : 403);
  }

  // ── team / members / assignments ─────────────────────────────────────────────
  if (method === 'GET' && p === '/api/team') {
    // Owner-only agents are invisible to admins — filter both the agent list and the assignment map so
    // an admin can't see or manage a private-to-owner agent from the Team/Share surfaces.
    const allAssignments = os.team.listAssignments();
    const assignments = me.role === 'owner'
      ? allAssignments
      : Object.fromEntries(Object.entries(allAssignments).filter(([, a]) => !a.ownerOnly));
    const agents = me.role === 'owner'
      ? terminalAgents(os)
      : terminalAgents(os).filter((a) => !allAssignments[a.id]?.ownerOnly);
    return sendJson(res, 200, {
      me,
      members: os.team.listMembers(),
      assignments,
      identities: os.team.identitiesByMember(), // member id → external accounts (chat run-as join keys)
      twoFactor: os.mfa.enabledMemberIds(), // member ids with 2FA on — the Team page's adoption badge
      agents, // owner sees ALL to assign access; admins never see owner-only agents
    });
  }
  if (method === 'POST' && p === '/api/team/invite') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req);
    const email = String(b.email || '').trim().toLowerCase();
    const role = roleOf(b.role) ?? 'member';
    if (!email) return sendJson(res, 400, { error: 'email is required' });
    // Only an owner may mint another owner or an admin.
    if (role !== 'member' && me.role !== 'owner') return sendJson(res, 403, { error: 'only an owner can invite owners/admins' });
    const { member: invited, token } = os.team.invite({ email, role, invitedBy: me.id });
    return sendJson(res, 200, { member: invited, link: linkFor(req, token) });
  }
  const teamRole = p.match(/^\/api\/team\/([\w-]+)\/role$/);
  if (method === 'POST' && teamRole) {
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
    const b = await readBody(req);
    const role = roleOf(b.role);
    if (!role) return sendJson(res, 400, { error: 'valid role required' });
    const updated = os.team.setRole(teamRole[1], role);
    return sendJson(res, updated ? 200 : 404, updated ?? { error: 'not found' });
  }
  // Reset a member's two-factor (lost phone + lost recovery codes). Admins reset members; only an owner
  // resets an admin/owner; nobody resets themselves here (that's the code-gated self-service disable).
  // Their next sign-in is link-only, and the reminder resumes.
  const team2fa = p.match(/^\/api\/team\/([\w-]+)\/2fa$/);
  if (method === 'DELETE' && team2fa) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const target = os.team.getMember(team2fa[1]);
    if (!target) return sendJson(res, 404, { error: 'not found' });
    if (target.id === me.id) return sendJson(res, 400, { error: 'turn off your own two-factor from your Profile' });
    if (target.role !== 'member' && me.role !== 'owner') return sendJson(res, 403, { error: 'only an owner can reset an admin or owner' });
    os.mfa.disable(target.id);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'auth.2fa.reset', data: { member: target.id, email: target.email } });
    return sendJson(res, 200, { ok: true });
  }
  const teamLink = p.match(/^\/api\/team\/([\w-]+)\/login-link$/);
  if (method === 'POST' && teamLink) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const target = os.team.getMember(teamLink[1]);
    if (!target) return sendJson(res, 404, { error: 'not found' });
    const issued = os.team.issueLoginLink(target.email)!;
    return sendJson(res, 200, { link: linkFor(req, issued.token) });
  }
  // Identity map: link/unlink the external accounts a member is known by (Slack/Discord/email/github),
  // the join key chat triggers use for run-as. Admins manage anyone; a member may edit their OWN handles
  // (the self-service Chat IDs on the Profile page). The id segment excludes the literal
  // "identities"-suffixed paths from the single-segment member routes below.
  const teamIdentSet = p.match(/^\/api\/team\/([\w-]+)\/identities$/);
  if (method === 'POST' && teamIdentSet) {
    if (!isAdmin(me) && me.id !== teamIdentSet[1]) return sendJson(res, 403, { error: 'not allowed' });
    const b = await readBody(req);
    const provider = String(b.provider || '') as IdentityProvider;
    if (!IDENTITY_PROVIDERS.includes(provider)) return sendJson(res, 400, { error: 'unknown provider' });
    const externalId = String(b.externalId || '').trim();
    if (!os.team.getMember(teamIdentSet[1])) return sendJson(res, 404, { error: 'not found' });
    // Empty externalId clears the handle (the UI sends '' on blur of an emptied field).
    if (!externalId) {
      os.team.clearIdentity(teamIdentSet[1], provider);
    } else {
      const out = os.team.setIdentity(teamIdentSet[1], provider, externalId, me.email);
      if (!out) return sendJson(res, 400, { error: 'could not link identity' });
    }
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'identity.linked', data: { member: teamIdentSet[1], provider, set: !!externalId } });
    return sendJson(res, 200, { ok: true, identities: os.team.externalIdsFor(teamIdentSet[1]) });
  }
  const teamIdentDel = p.match(/^\/api\/team\/([\w-]+)\/identities\/([\w-]+)$/);
  if (method === 'DELETE' && teamIdentDel) {
    if (!isAdmin(me) && me.id !== teamIdentDel[1]) return sendJson(res, 403, { error: 'not allowed' });
    const provider = teamIdentDel[2] as IdentityProvider;
    if (!IDENTITY_PROVIDERS.includes(provider)) return sendJson(res, 400, { error: 'unknown provider' });
    os.team.clearIdentity(teamIdentDel[1], provider);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'identity.unlinked', data: { member: teamIdentDel[1], provider } });
    return sendJson(res, 200, { ok: true, identities: os.team.externalIdsFor(teamIdentDel[1]) });
  }
  // Profile picture: a member sets their OWN avatar; owners/admins may set anyone's. The value is a
  // self-contained data-URL image (the console resizes to a small square before upload), so there's no
  // file store to serve from. Placed above the single-segment member routes so the /avatar suffix wins.
  const teamAvatar = p.match(/^\/api\/team\/([\w-]+)\/avatar$/);
  if ((method === 'POST' || method === 'DELETE') && teamAvatar) {
    const targetId = teamAvatar[1];
    if (targetId !== me.id && !isAdmin(me)) return sendJson(res, 403, { error: 'you can only change your own avatar' });
    if (!os.team.getMember(targetId)) return sendJson(res, 404, { error: 'not found' });
    let avatar: string | null = null;
    if (method === 'POST') {
      const b = await readBody(req);
      const err = validateAvatar(b.avatar);
      if (err) return sendJson(res, 400, { error: err });
      avatar = String(b.avatar);
    }
    const updated = os.team.setAvatar(targetId, avatar);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'member.avatar', data: { member: targetId, set: !!avatar } });
    return sendJson(res, 200, { ok: true, member: updated });
  }
  const teamMember = p.match(/^\/api\/team\/([\w-]+)$/);
  if (method === 'DELETE' && teamMember) {
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
    const out = os.team.removeMember(teamMember[1]);
    if (!out.ok) return sendJson(res, 400, out);
    // Close the residue loophole: a removed member's PERSONAL connectors (their own credentials) must
    // not outlive the account. Sessions, invites and assignment grants were cleared in removeMember.
    const connectorsRemoved = os.connectors.removeByOwner(teamMember[1]).length;
    const hostsRemoved = os.hosts.removeByOwner(teamMember[1]).length;
    // Same rule for their shared Composio apps: the team borrowed those through THEIR entity, so the
    // grant dies with the account rather than leaving the fleet minting under a departed member.
    const sharesRemoved = os.composioShares.removeByOwner(teamMember[1]).length;
    // …and any company connection claimed for them goes back to the company: an account nobody owns must
    // not stay walled off from the whole fleet with no one able to explain why.
    os.composioClaims.releaseByMember(teamMember[1]);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'member.removed', data: { member: teamMember[1], connectorsRemoved, hostsRemoved, sharesRemoved } });
    return sendJson(res, 200, { ...out, connectorsRemoved, hostsRemoved, sharesRemoved });
  }
  const teamAssign = p.match(/^\/api\/team\/assignments\/([\w.-]+)$/);
  if (method === 'PUT' && teamAssign) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const current = os.team.getAssignment(teamAssign[1]);
    // A private (owner-only) agent is invisible to admins and its access is an owner's call — an admin
    // can neither edit its grants nor flip the flag off to grant themselves in.
    if (current.ownerOnly && me.role !== 'owner') return sendJson(res, 403, { error: 'this agent is private to owners' });
    const b = await readBody(req);
    const allowedRoles = (Array.isArray(b.allowedRoles) ? b.allowedRoles : []).map(roleOf).filter(Boolean) as Role[];
    const allowedMembers = (Array.isArray(b.allowedMembers) ? b.allowedMembers : []).map(String);
    // Only an owner may set/clear owner-only; an admin's write preserves the existing flag.
    const ownerOnly = me.role === 'owner' ? !!b.ownerOnly : current.ownerOnly;
    os.team.setAssignment(teamAssign[1], { allowedRoles, allowedMembers, ownerOnly });
    return sendJson(res, 200, { ok: true, assignment: os.team.getAssignment(teamAssign[1]) });
  }

  // ── automations (cron / webhook → spawn agent sessions) ──────────────────────
  if (method === 'GET' && p === '/api/automations') {
    // `postToLabel` names the destination for the list — the caller may not be IN that room, so the
    // console can't always resolve it from its own conversations.
    const dms = new DirectMessages(os, tm);
    return sendJson(res, 200, { automations: autos.list().map((a) => ({ ...automationView(a, req, isAdmin(me), canManageAuto(me, a)), postToLabel: a.postTo ? dms.destLabel(a.postTo) : undefined })) });
  }
  if (method === 'POST' && p === '/api/automations') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req);
    try {
      // Every trigger type the store knows. This used to list four by hand and map anything else to
      // `cron`, so a Telegram or ClickUp automation could not be created from the console or the API.
      const TYPES = ['cron', 'webhook', 'composio', 'slack', 'discord', 'telegram', 'clickup'] as const;
      const type = (TYPES as readonly string[]).includes(String(b.type)) ? (b.type as (typeof TYPES)[number]) : 'cron';
      // Optional "Run as": the fired session acts as this member so its connectors/Composio (e.g. their
      // personal ClickUp) are injected. Validate it's a real member; '' clears it (company identity).
      const runAs = b.runAs ? String(b.runAs) : '';
      if (runAs && !os.team.getMember(runAs)) return sendJson(res, 400, { error: 'unknown run-as member' });
      const dest = new DirectMessages(os, tm).checkDest(String(b.agentId || ''), b.postTo, me);
      if (!dest.ok) return sendJson(res, dest.status, { error: dest.error });
      const goalId = b.goalId ? String(b.goalId) : '';
      if (goalId && !os.goals.get(goalId)) return sendJson(res, 400, { error: `no goal "${goalId}"` });
      // A `slack` filter may scope to a channel NAME ("general") the way `postTo`/`slack_send` already
      // accept — resolve it to the id events actually carry before it's saved, or it would never match.
      const filter = type === 'slack' ? await resolveSlackFilterScope(os.settings.slackBotToken(), b.filter !== undefined ? String(b.filter) : undefined) : b.filter;
      const created = autos.add({
        postTo: dest.postTo ?? undefined,
        goalId: goalId || undefined,
        agentId: String(b.agentId || ''),
        name: String(b.name || ''),
        type,
        mode: b.mode === 'headless' ? 'headless' : b.mode === 'interactive' ? 'interactive' : undefined,
        schedule: b.schedule ? String(b.schedule) : undefined,
        filter: filter !== undefined ? String(filter) : undefined,
        signingSecret: b.signingSecret !== undefined ? String(b.signingSecret) : undefined,
        threadPath: b.threadPath !== undefined ? String(b.threadPath) : undefined,
        precheck: b.precheck ? String(b.precheck) : undefined,
        task: String(b.task || ''),
        createdBy: me.id,
        runAs: runAs || undefined,
      });
      return sendJson(res, 200, automationView(created, req, true));
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  // Agent-proposed automations awaiting human sign-off (the automations twin of /api/policy/proposals).
  if (method === 'GET' && p === '/api/automations/proposals') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, { proposals: tm.openAutomationProposals() });
  }
  const autoPropApprove = p.match(/^\/api\/automations\/proposals\/([\w.-]+)\/approve$/);
  if (method === 'POST' && autoPropApprove) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required — creating an automation is an admin act' });
    const card = tm.automationProposalCard(autoPropApprove[1]);
    if (!card) return sendJson(res, 404, { error: 'no such automation proposal' });
    if (card.status !== 'open') return sendJson(res, 409, { error: 'this proposal was already resolved' });
    // The approver may confirm or CHANGE the run-as identity at approval time (the field that decides
    // whether the fired session gets a member's personal Composio Gmail/etc. or only the company account):
    // body `runAs` = a member id overrides the agent's suggestion; '' clears it back to company identity;
    // absent = keep what the agent proposed. Validate an override so a bad id can't be persisted.
    const ab = await readBody(req);
    let runAs = card.spec.runAs;
    if (ab.runAs !== undefined) {
      const raw = String(ab.runAs || '').trim();
      if (!raw) runAs = undefined;
      else {
        const m = os.team.resolveMemberRef(raw);
        if (!m) return sendJson(res, 400, { error: `unknown member "${raw}" for runAs` });
        runAs = m.id;
      }
    }
    // A LIFECYCLE proposal pauses, resumes or deletes the automation it names. Same ownership rule as the
    // console's toggle/delete. A delete also refuses if the configuration moved since the proposal (the
    // agent asked to remove what it saw, not whatever a human has since turned it into); pause/resume
    // don't, and they are idempotent — the human may already have flipped it by hand.
    if (card.lifecycle && card.editOf) {
      const target = autos.get(card.editOf);
      if (!target) {
        if (card.lifecycle === 'delete') {
          tm.setAutomationProposalStatus(autoPropApprove[1], 'approved');
          return sendJson(res, 200, { ok: true, deleted: true, already: true });
        }
        return sendJson(res, 409, { error: 'the automation this proposal targets no longer exists — reject the proposal' });
      }
      if (!canManageAuto(me, target)) return sendJson(res, 403, { error: `you can only ${card.lifecycle} automations you created` });
      if (card.lifecycle === 'delete') {
        if (card.base && card.base !== automationEditBase(target)) {
          return sendJson(res, 409, { error: 'the automation was changed after this delete was proposed — reject it and ask the agent again if it should still go' });
        }
        autos.remove(target.id);
        tm.setAutomationProposalStatus(autoPropApprove[1], 'approved');
        os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'automation.delete.approved', data: { by: me.email, agent: card.agent, id: target.id, name: target.name } });
        return sendJson(res, 200, { ok: true, deleted: true, id: target.id });
      }
      const updated = autos.update(target.id, { enabled: card.lifecycle === 'resume' });
      if (!updated) return sendJson(res, 409, { error: 'the automation this proposal targets no longer exists' });
      tm.setAutomationProposalStatus(autoPropApprove[1], 'approved');
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: `automation.${card.lifecycle}.approved`, data: { by: me.email, agent: card.agent, id: target.id, name: target.name } });
      return sendJson(res, 200, { ok: true, edited: true, automation: automationView(updated, req, true), automations: [automationView(updated, req, true)] });
    }
    // An EDIT proposal updates the automation it names instead of creating one. It is held to the same
    // ownership rule as a console edit (owner, or the member who created it), and refuses if the
    // automation changed since the agent proposed against it — applying its full-field snapshot then
    // would silently revert whatever the human changed in between.
    if (card.editOf) {
      const target = autos.get(card.editOf);
      if (!target) return sendJson(res, 409, { error: 'the automation this edit targets no longer exists — reject the proposal' });
      if (!canManageAuto(me, target)) return sendJson(res, 403, { error: 'you can only approve edits to automations you created' });
      if (card.base && card.base !== automationEditBase(target)) {
        return sendJson(res, 409, { error: 'the automation was changed after this edit was proposed — reject it and ask the agent again against the current version' });
      }
      const after = (card.after ?? {}) as { name?: string; mode?: 'headless' | 'interactive'; schedule?: string; filter?: string; task?: string; precheck?: string };
      try {
        // Same channel-name → id resolution as a console edit — an agent proposing `general` as a slack
        // filter would otherwise have it saved verbatim and never match a real event.
        const afterFilter = target.type === 'slack' ? await resolveSlackFilterScope(os.settings.slackBotToken(), after.filter ?? '') : after.filter;
        const updated = autos.update(target.id, {
          name: after.name, mode: after.mode, task: after.task,
          ...(target.type === 'cron' ? { schedule: after.schedule, precheck: after.precheck ?? null } : { filter: afterFilter ?? '' }),
          runAs: runAs ?? null,
        });
        if (!updated) return sendJson(res, 409, { error: 'the automation this edit targets no longer exists' });
        tm.setAutomationProposalStatus(autoPropApprove[1], 'approved');
        os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'automation.edit.approved', data: { by: me.email, agent: card.agent, id: target.id, name: updated.name, changes: card.changes ?? [], runAs: runAs ?? null } });
        return sendJson(res, 200, { ok: true, edited: true, automation: automationView(updated, req, true), automations: [automationView(updated, req, true)] });
      } catch (e) {
        return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    }
    // A workflow proposal carries several automations and is approved as a UNIT: a part that `add`
    // rejects (a bad cron, an agent deleted since the proposal was made) rolls the earlier parts back, so
    // the approver never ends up with half a function running and no record of which half. The proposal
    // stays open for them to fix or reject.
    const created: Automation[] = [];
    try {
      for (const spec of card.specs) {
        // Same channel-name → id resolution as a single create/edit — a workflow proposal naming a slack
        // channel by its name would otherwise have it saved verbatim and never match a real event.
        const filter = spec.type === 'slack' ? await resolveSlackFilterScope(os.settings.slackBotToken(), spec.filter) : spec.filter;
        created.push(autos.add({
          agentId: spec.agentId, name: spec.name, type: spec.type,
          mode: spec.mode, schedule: spec.schedule, filter,
          precheck: spec.precheck,
          task: spec.task, createdBy: me.id, runAs,
        }));
      }
      tm.setAutomationProposalStatus(autoPropApprove[1], 'approved');
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'automation.proposal.approved', data: { by: me.email, agent: card.agent, ...(card.workflow ? { workflow: card.workflow } : {}), ids: created.map((c) => c.id), names: created.map((c) => c.name), runAs: runAs ?? null } });
      return sendJson(res, 200, { ok: true, automation: automationView(created[0], req, true), automations: created.map((c) => automationView(c, req, true)) });
    } catch (e) {
      for (const c of created) { try { autos.remove(c.id); } catch { /* best-effort rollback */ } }
      const msg = e instanceof Error ? e.message : String(e);
      if (created.length) os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'automation.proposal.rolled_back', data: { by: me.email, agent: card.agent, undone: created.length, error: msg } });
      // A bad cron / unknown agent surfaces to the human here (validated by `add`); the proposal stays open.
      return sendJson(res, 400, { error: card.specs.length > 1 ? `part ${created.length + 1} of ${card.specs.length}: ${msg} — nothing was created` : msg });
    }
  }
  const autoPropReject = p.match(/^\/api\/automations\/proposals\/([\w.-]+)\/reject$/);
  if (method === 'POST' && autoPropReject) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const card = tm.automationProposalCard(autoPropReject[1]);
    if (!card) return sendJson(res, 404, { error: 'no such automation proposal' });
    if (card.status !== 'open') return sendJson(res, 409, { error: 'this proposal was already resolved' });
    const b = await readBody(req);
    tm.setAutomationProposalStatus(autoPropReject[1], 'rejected');
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'automation.proposal.rejected', data: { by: me.email, agent: card.agent, name: card.spec.name, note: b.note ? String(b.note) : undefined } });
    return sendJson(res, 200, { ok: true });
  }

  // Agent-proposed edits to OTHER agents' listings / CLAUDE.md, awaiting human sign-off (the agents twin of
  // /api/automations/proposals). Rewriting another agent's system prompt is a privilege-bearing act — the
  // approve gate is OWNER-only AND the owner must be able to run the target (owners run everything, so this
  // is belt-and-suspenders that also future-proofs a narrower run model). Nothing is applied until approve.
  // ── The agent scorecard (docs/eval-plan.md): is each agent getting better or worse? ─────────────────
  // Recomputed from recorded runs (~0.2 s on the busiest tenant) and cached a minute per tenant.
  if (method === 'GET' && p === '/api/scorecard') {
    if (me.role !== 'owner' && me.role !== 'admin') return sendJson(res, 403, { error: 'owner or admin required' });
    const hit = scorecardCache.get(os);
    if (hit && Date.now() - hit.at < 60_000) return sendJson(res, 200, hit.card);
    const card = buildScorecard(os);
    scorecardCache.set(os, { at: Date.now(), card });
    return sendJson(res, 200, card);
  }
  // ── Retros (docs/retro-plan.md): an agent's findings about itself, reviewed here ──────────────────
  if (method === 'GET' && p === '/api/retro/findings') {
    const agent = url.searchParams.get('agent') || '';
    if (me.role !== 'owner' && me.role !== 'admin') return sendJson(res, 403, { error: 'owner or admin required' });
    if (!agent || !os.agents.get(agent)) return sendJson(res, 404, { error: 'unknown agent' });
    return sendJson(res, 200, {
      findings: listFindings(os, agent, 30),
      runs: autos.retro.runs(agent, 14),
      pendingNotes: autos.retro.pendingNotes(agent),
      config: os.settings.retroConfig(),
      canApprove: os.team.canRun(me, agent),
    });
  }
  // The fleet review list (Insights): every agent's open findings, each flagged with whether the reviewer
  // may decide it (they must be able to run the agent) and whether its edit still applies.
  if (method === 'GET' && p === '/api/retro/pending') {
    if (me.role !== 'owner' && me.role !== 'admin') return sendJson(res, 403, { error: 'owner or admin required' });
    const findings = pendingFindings(os).filter((f) => os.agents.get(f.agent)).map((f) => ({ ...f, canApprove: os.team.canRun(me, f.agent) }));
    return sendJson(res, 200, { findings, config: os.settings.retroConfig() });
  }
  if (method === 'GET' && p === '/api/retro/pending/counts') {
    if (me.role !== 'owner' && me.role !== 'admin') return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, { counts: pendingCounts(os), blockers: blockerCounts(os) });
  }
  // Blockers (docs/insights-plan.md step 1): what holds agents back that only a person can fix. `status`
  // defaults to open; `all` adds the closed ones from the last 30 days, for the page's history fold.
  if (method === 'GET' && p === '/api/retro/blockers') {
    if (me.role !== 'owner' && me.role !== 'admin') return sendJson(res, 403, { error: 'owner or admin required' });
    const st = url.searchParams.get('status') || 'open';
    const agent = url.searchParams.get('agent') || undefined;
    const list = st === 'all'
      ? listBlockers(os, { agent }).filter((b) => b.status === 'open' || Date.now() - (b.decidedAt ?? b.updatedAt) <= 30 * 86_400_000)
      : listBlockers(os, { agent, status: st as BlockerStatus });
    return sendJson(res, 200, { blockers: list.filter((b) => os.agents.get(b.agent)), config: os.settings.retroConfig() });
  }
  const blockerDecide = p.match(/^\/api\/retro\/blockers\/([\w.-]+)\/(fixed|dismiss)$/);
  if (method === 'POST' && blockerDecide) {
    if (me.role !== 'owner' && me.role !== 'admin') return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req);
    const out = autos.retro.decideBlocker(blockerDecide[1], blockerDecide[2] === 'fixed' ? 'fixed' : 'dismissed', me.email, b.note ? String(b.note) : undefined);
    return sendJson(res, out.ok ? 200 : 409, out);
  }
  // Approve / reject several at once. Decided oldest first, so two edits to one prompt land in the order
  // they were proposed; each re-resolves against the prompt as the previous one left it, and one that no
  // longer applies becomes a conflict without stopping the rest.
  if (method === 'POST' && p === '/api/retro/findings/bulk') {
    if (me.role !== 'owner' && me.role !== 'admin') return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req);
    const ids = Array.isArray(b.ids) ? (b.ids as unknown[]).map(String).slice(0, 200) : [];
    if (!ids.length) return sendJson(res, 400, { error: 'ids required' });
    const approve = b.approve === true;
    const rows = ids
      .map((id) => os.db.prepare('SELECT id, agent, created_at FROM retro_findings WHERE id = ?').get<{ id: string; agent: string; created_at: number }>(id))
      .filter((r): r is { id: string; agent: string; created_at: number } => !!r)
      .sort((a, c) => a.created_at - c.created_at);
    const results = rows.map((r) => {
      if (!os.team.canRun(me, r.agent)) return { id: r.id, agent: r.agent, ok: false, error: `you cannot run "${r.agent}"` };
      return { id: r.id, agent: r.agent, ...autos.retro.decide(r.id, approve, me.email, b.note ? String(b.note) : undefined) };
    });
    for (const id of ids) if (!rows.some((r) => r.id === id)) results.push({ id, agent: '', ok: false, error: 'no such finding' });
    return sendJson(res, 200, { results });
  }
  const retroDecide = p.match(/^\/api\/retro\/findings\/([\w.-]+)\/(approve|reject)$/);
  if (method === 'POST' && retroDecide) {
    if (me.role !== 'owner' && me.role !== 'admin') return sendJson(res, 403, { error: 'owner or admin required' });
    const f = os.db.prepare('SELECT agent FROM retro_findings WHERE id = ?').get<{ agent: string }>(retroDecide[1]);
    if (!f) return sendJson(res, 404, { error: 'no such finding' });
    if (!os.team.canRun(me, f.agent)) return sendJson(res, 403, { error: `you cannot run "${f.agent}", so you cannot change its prompt` });
    const b = await readBody(req);
    const out = autos.retro.decide(retroDecide[1], retroDecide[2] === 'approve', me.email, b.note ? String(b.note) : undefined);
    return sendJson(res, out.ok || out.conflict ? 200 : 409, out);
  }
  if (method === 'POST' && p === '/api/retro/run') {
    if (me.role !== 'owner' && me.role !== 'admin') return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req);
    const agent = String(b.agent || '');
    if (!os.agents.get(agent)) return sendJson(res, 404, { error: 'unknown agent' });
    if (!os.team.canRun(me, agent)) return sendJson(res, 403, { error: `you cannot run "${agent}"` });
    const since = Number(b.sinceHours) > 0 ? Date.now() - Number(b.sinceHours) * 3_600_000 : undefined;
    const out = autos.retro.runFor(agent, { force: b.force === true, by: me.email, since });
    const { pack, ...rest } = out;
    return sendJson(res, 200, { ...rest, triggers: pack?.triggers ?? [] });
  }
  if (method === 'GET' && p === '/api/settings/retro') {
    return sendJson(res, 200, { config: os.settings.retroConfig() });
  }
  if (method === 'PUT' && p === '/api/settings/retro') {
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
    const b = await readBody(req);
    const config = os.settings.setRetroConfig(b as Record<string, unknown>, me.email);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.retro.updated', data: { ...config } });
    return sendJson(res, 200, { config });
  }
  if (method === 'GET' && p === '/api/agents/proposals') {
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
    const target = url.searchParams.get('target') || undefined;
    // Show every card as it would apply NOW. Several agents proposing on ONE target is normal (the cap is
    // per-proposer), and a card's `claudeMd` is the whole prompt as it stood when proposed. A card written as
    // a patch is re-applied to the current text (`rebased`, and `fields.claudeMd` becomes what approving would
    // actually write, so the before→after view tells the truth); a patch whose anchor moved is a `conflict`
    // the approve route refuses; only a full replacement on a moved prompt is `stale` — approving it reverts
    // the newer text. Surfacing that in the LIST lets a reviewer avoid a clobber instead of hearing about it.
    const claudeMdNow = new Map<string, string>();
    const proposals = tm.openAgentUpdateProposals(target).map(({ patch, ...pr }) => {
      if (!('claudeMd' in pr.fields)) return { ...pr, patch: false, stale: false };
      if (!claudeMdNow.has(pr.target)) {
        const ag = os.agents.get(pr.target);
        claudeMdNow.set(pr.target, ag ? readAgentSnapshot(ag).claudeMd : '');
      }
      const rb = rebaseProposal(claudeMdNow.get(pr.target) ?? '', { ...pr, patch });
      return {
        ...pr,
        ...(rb.kind === 'rebased' ? { fields: { ...pr.fields, claudeMd: rb.text } } : {}),
        patch: !!patch,
        stale: rb.kind === 'stale',
        rebased: rb.kind === 'rebased',
        ...(rb.kind === 'conflict' ? { conflict: rb.error } : {}),
      };
    });
    return sendJson(res, 200, { proposals, canApprove: true });
  }
  const agUpdApprove = p.match(/^\/api\/agents\/proposals\/([\w.-]+)\/approve$/);
  if (method === 'POST' && agUpdApprove) {
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required — editing another agent\'s prompt is an owner act' });
    if (!os.paths) return sendJson(res, 200, { ok: false, error: 'editing agents requires a data home' });
    const card = tm.agentUpdateProposalCard(agUpdApprove[1]);
    if (!card) return sendJson(res, 404, { error: 'no such agent-edit proposal' });
    if (card.status === 'superseded') return sendJson(res, 409, { error: `${card.agent} replaced this with a newer proposal for "${card.target}" — review that one instead` });
    if (card.status !== 'open') return sendJson(res, 409, { error: 'this proposal was already resolved' });
    if (!os.team.canRun(me, card.target)) return sendJson(res, 403, { error: `you cannot run "${card.target}", so you cannot approve edits to it` });
    const editable = agentEditable(os, card.target);
    if (!editable.ok) {
      // A target that vanished can never be approved — close the card rather than leaving it open forever.
      if (!os.agents.get(card.target)) { tm.setAgentUpdateProposalStatus(card.id, 'rejected'); return sendJson(res, 200, { ok: false, error: `target agent "${card.target}" no longer exists` }); }
      return sendJson(res, 200, { ok: false, error: editable.error });
    }
    let f = card.fields; // the proposed field delta (only present keys are applied — same shape as the self-edit body)
    // A card carries the full text resolved when it was proposed. If the target's prompt moved while the card
    // sat in the queue, a PATCH card is re-applied to the current text (see rebaseProposal) — and refused when
    // its anchor no longer exists, since guessing would be the clobber this exists to stop. A FULL-replacement
    // card on a moved prompt still applies as written, with a warning (the owner may well still want it, and
    // the revision is revertable either way).
    const nowText = readAgentSnapshot(editable.ag).claudeMd;
    const rb = rebaseProposal(nowText, card);
    if (rb.kind === 'conflict') {
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'agent.update.proposal.conflict', data: { target: card.target, proposer: card.agent, by: me.email, error: rb.error } });
      return sendJson(res, 200, { ok: false, conflict: true, error: `"${card.target}"'s CLAUDE.md changed after ${card.agent} proposed this, and the edit no longer applies (${rb.error}). Nothing was changed — reject it and let ${card.agent} propose it again against the current prompt.` });
    }
    if (rb.kind === 'rebased') {
      const size = assessClaudeMdSize(nowText, rb.text);
      if (size.over) return sendJson(res, 200, { ok: false, error: `re-applied to the current prompt, this edit would grow "${card.target}"'s CLAUDE.md to ${size.chars} chars, over the ${size.budget}-char budget. Nothing was changed.` });
      f = { ...f, claudeMd: rb.text };
    }
    const staleBase = rb.kind === 'stale';
    const rebased = rb.kind === 'rebased';
    // Author = the approving owner; the summary preserves who proposed it, so the revision log names both
    // parties. Shares one write path with the auto-apply tier (see src/state/agent-edit.ts).
    const applied = applyAgentEdit(os, editable.ag, f, { summary: `proposed by ${card.agent}, approved by ${me.email}`, author: me.email });
    if (!applied.ok) return sendJson(res, 200, { ok: false, error: applied.error });
    const rev = applied.rev;
    tm.setAgentUpdateProposalStatus(card.id, 'approved');
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'agent.update.proposal.approved', data: { target: card.target, proposer: card.agent, by: me.email, fields: Object.keys(f), claudeMd: 'claudeMd' in f, staleBase, rebased, rev } });
    return sendJson(res, 200, { ok: true, target: card.target, rev, staleBase, rebased, ...(staleBase ? { warning: `"${card.target}"'s CLAUDE.md changed after this edit was proposed, so applying it replaced that newer text. Rev ${rev} is revertable from the agent's History.` } : {}) });
  }
  const agUpdReject = p.match(/^\/api\/agents\/proposals\/([\w.-]+)\/reject$/);
  if (method === 'POST' && agUpdReject) {
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
    const card = tm.agentUpdateProposalCard(agUpdReject[1]);
    if (!card) return sendJson(res, 404, { error: 'no such agent-edit proposal' });
    if (card.status !== 'open') return sendJson(res, 409, { error: 'this proposal was already resolved' });
    const b = await readBody(req);
    tm.setAgentUpdateProposalStatus(card.id, 'rejected');
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'agent.update.proposal.rejected', data: { by: me.email, agent: card.agent, target: card.target, note: b.note ? String(b.note) : undefined } });
    return sendJson(res, 200, { ok: true });
  }

  // Agent-proposed edits to EXISTING goals, awaiting human sign-off (the goals twin of /api/agents/proposals).
  // Editing strategy is an owner/admin act (same gate as activating a goal on the console). Nothing is
  // applied until approve; the goal_events log makes an approved (or auto-applied) edit revertable.
  if (method === 'GET' && p === '/api/goals/proposals') {
    if (me.role !== 'owner' && me.role !== 'admin') return sendJson(res, 403, { error: 'owner or admin required' });
    const goalId = url.searchParams.get('goal') || undefined;
    return sendJson(res, 200, { proposals: tm.openGoalUpdateProposals(goalId), canApprove: true });
  }
  const goalUpdApprove = p.match(/^\/api\/goals\/proposals\/([\w.-]+)\/approve$/);
  if (method === 'POST' && goalUpdApprove) {
    if (me.role !== 'owner' && me.role !== 'admin') return sendJson(res, 403, { error: 'owner or admin required — editing a goal is a steering act' });
    const card = tm.goalUpdateProposalCard(goalUpdApprove[1]);
    if (!card) return sendJson(res, 404, { error: 'no such goal-edit proposal' });
    if (card.status !== 'open') return sendJson(res, 409, { error: 'this proposal was already resolved' });
    const before = os.goals.get(card.goalId);
    if (!before) { tm.setGoalUpdateProposalStatus(card.id, 'rejected'); return sendJson(res, 200, { ok: false, error: 'the goal no longer exists' }); }
    // Author = the approving human; the note preserves who proposed it, so the goal_events log names both.
    const f = card.fields;
    // The card holds only the metric fields the agent spoke to, laid over the metric as it stands NOW, so
    // approving cannot undo a human's edit to another field. Re-validated, since that edit may conflict.
    const pm = f.metric === undefined ? undefined : parseGoalMetric(f.metric, before.metric);
    if (pm && !pm.ok) return sendJson(res, 200, { ok: false, error: `the metric changed since this was proposed: ${pm.error}` });
    const updated = os.goals.update(card.goalId, {
      metric: pm ? { ...pm.metric, baselineBy: 'baseline' in pm.patch || 'baselineAt' in pm.patch ? `agent:${card.agent}` : pm.metric.baselineBy } : undefined,
      title: f.title !== undefined ? String(f.title) : undefined,
      body: f.body !== undefined ? String(f.body) : undefined,
      status: f.status !== undefined ? (String(f.status) as GoalStatus) : undefined,
      target: 'target' in f ? (f.target === null ? null : String(f.target)) : undefined,
      labels: Array.isArray(f.labels) ? f.labels.map(String) : undefined,
      dueAt: 'dueAt' in f ? (f.dueAt === null ? null : Number(f.dueAt)) : undefined,
      note: card.note ? `${card.note} (proposed by ${card.agent}, approved by ${me.email})` : `proposed by ${card.agent}, approved by ${me.email}`,
      by: me.email,
    });
    if (!updated) return sendJson(res, 200, { ok: false, error: 'the goal could not be updated' });
    tm.setGoalUpdateProposalStatus(card.id, 'approved');
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'goal.update.proposal.approved', data: { goal: card.goalId, proposer: card.agent, by: me.email, fields: Object.keys(f) } });
    return sendJson(res, 200, { ok: true, goalId: card.goalId, status: updated.status });
  }
  const goalUpdReject = p.match(/^\/api\/goals\/proposals\/([\w.-]+)\/reject$/);
  if (method === 'POST' && goalUpdReject) {
    if (me.role !== 'owner' && me.role !== 'admin') return sendJson(res, 403, { error: 'owner or admin required' });
    const card = tm.goalUpdateProposalCard(goalUpdReject[1]);
    if (!card) return sendJson(res, 404, { error: 'no such goal-edit proposal' });
    if (card.status !== 'open') return sendJson(res, 409, { error: 'this proposal was already resolved' });
    const b = await readBody(req);
    tm.setGoalUpdateProposalStatus(card.id, 'rejected');
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'goal.update.proposal.rejected', data: { by: me.email, agent: card.agent, goal: card.goalId, note: b.note ? String(b.note) : undefined } });
    return sendJson(res, 200, { ok: true });
  }
  const autoRun = p.match(/^\/api\/automations\/([\w-]+)\/run$/);
  if (method === 'POST' && autoRun) {
    const a = autos.get(autoRun[1]);
    if (!a) return sendJson(res, 404, { error: 'not found' });
    if (!os.team.canRun(me, a.agentId)) return sendJson(res, 403, { error: `you are not assigned to run "${a.agentId}"` });
    // Optional one-off mode override: the "Run now" dialog lets the human pick headless (fire-and-forget)
    // or interactive (watch/steer live) for THIS run without changing the automation's saved default.
    const b = await readBody(req);
    const mode = b.mode === 'headless' ? 'headless' : b.mode === 'interactive' ? 'interactive' : undefined;
    const r = autos.fire(a, { guard: false, mode }); // explicit human action — no pile-up guard
    return sendJson(res, 200, r);
  }
  // "Edit with agent": open an interactive session with the automation's OWN agent, briefed with its current
  // configuration and recent runs, to talk through a change. The session can only PROPOSE the edit
  // (`automation_propose({ editOf })`) — nothing changes until an owner/admin approves the card. Gated like
  // the console's Edit (owner/admin who may manage it) plus canRun, since it spawns that agent.
  const autoEditAgent = p.match(/^\/api\/automations\/([\w-]+)\/edit-with-agent$/);
  if (method === 'POST' && autoEditAgent) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const a = autos.get(autoEditAgent[1]);
    if (!a) return sendJson(res, 404, { error: 'not found' });
    if (!canManageAuto(me, a)) return sendJson(res, 403, { error: 'you can only edit automations you created' });
    if (!EDITABLE_TYPES.includes(a.type)) return sendJson(res, 400, { error: `a ${a.type} automation can't be edited` });
    if (!os.agents.has(a.agentId)) return sendJson(res, 400, { error: `this automation's agent "${a.agentId}" no longer exists` });
    if (!os.team.canRun(me, a.agentId)) return sendJson(res, 403, { error: `you are not assigned to run "${a.agentId}"` });
    const b = await readBody(req);
    const label = (id: string) => os.team.getMember(id)?.name || os.team.getMember(id)?.email || id;
    const runs = tm.listRunsFor(`automation:${a.id}`, me)
      .sort((x, y) => y.createdAt - x.createdAt)
      .slice(0, 5)
      .map((r) => ({ title: r.title, status: r.outcome && r.outcome !== 'unknown' ? `${r.status}/${r.outcome}` : r.status, createdAt: r.createdAt, summary: r.summary ? clipText(r.summary, 160) : undefined }));
    const brief = buildAutomationEditBrief(a, {
      memberName: me.name || me.email, runAsLabel: a.runAs ? label(a.runAs) : 'company identity', runs,
      note: b.note != null ? String(b.note) : undefined, canApprove: true,
    });
    const s = tm.createSession(a.agentId, `Edit automation — ${a.name}`, brief, me.id);
    os.audit.append({ ts: Date.now(), runId: s.id, tenant: os.tenant, principal: me.email, type: 'automation.edit.session', data: { id: a.id, name: a.name, agent: a.agentId, session: s.id } });
    return sendJson(res, 200, { ok: true, id: s.id, tmux: s.tmux });
  }
  const autoRuns = p.match(/^\/api\/automations\/([\w-]+)\/runs$/);
  if (method === 'GET' && autoRuns) {
    const a = autos.get(autoRuns[1]);
    if (!a) return sendJson(res, 404, { error: 'not found' });
    // Runs = every session this automation spawned (provenance `automation:<id>`). Visibility follows
    // the same rule as /api/sessions — the caller sees only what they're allowed to.
    return sendJson(res, 200, { runs: tm.listRunsFor(`automation:${a.id}`, me) });
  }
  const autoMatch = p.match(/^\/api\/automations\/([\w-]+)$/);
  if (autoMatch && (method === 'PATCH' || method === 'DELETE')) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    // Ownership guard: admins/members may only delete or edit automations THEY created; the owner keeps
    // a break-glass override for anyone's (incl. legacy automations with no recorded creator). Prevents
    // one teammate clobbering another's automation. `createdBy` is a member id (or `agent:`/`automation`
    // for machine-created ones — those are owner-only to manage).
    const existing = autos.get(autoMatch[1]);
    if (existing && !canManageAuto(me, existing)) {
      return sendJson(res, 403, { error: 'you can only delete or edit automations you created' });
    }
    if (method === 'DELETE') {
      const ok = autos.remove(autoMatch[1]);
      return sendJson(res, ok ? 200 : 404, { ok });
    }
    const b = await readBody(req);
    // "Run as" edit: undefined leaves it, a member id sets it (validated), '' clears it to company identity.
    let runAs: string | null | undefined;
    if (b.runAs !== undefined) {
      const id = String(b.runAs || '');
      if (id && !os.team.getMember(id)) return sendJson(res, 400, { error: 'unknown run-as member' });
      runAs = id || null;
    }
    // The goal its runs work for: undefined leaves it, a goal id sets it (validated), ''/null clears it.
    let goalLink: string | null | undefined;
    if (b.goalId !== undefined) {
      const id = String(b.goalId || '');
      if (id && !os.goals.get(id)) return sendJson(res, 400, { error: `no goal "${id}"` });
      goalLink = id || null;
    }
    try {
      let postTo: PostTo | null | undefined;
      if (b.postTo !== undefined) {
        const cur = autos.get(autoMatch[1]);
        if (!cur) return sendJson(res, 404, { error: 'not found' });
        const dest = new DirectMessages(os, tm).checkDest(cur.agentId, b.postTo, me);
        if (!dest.ok) return sendJson(res, dest.status, { error: dest.error });
        postTo = dest.postTo;
      }
      // Same channel-name → id resolution as creation (see `resolveSlackFilterScope`), so editing a
      // `slack` automation's filter to a bare channel name doesn't save a name the runtime never matches.
      const filter = b.filter !== undefined && existing?.type === 'slack'
        ? await resolveSlackFilterScope(os.settings.slackBotToken(), String(b.filter))
        : b.filter;
      const updated = autos.update(autoMatch[1], {
        postTo,
        goalId: goalLink,
        name: b.name !== undefined ? String(b.name) : undefined,
        mode: b.mode === 'headless' ? 'headless' : b.mode === 'interactive' ? 'interactive' : undefined,
        schedule: b.schedule !== undefined ? String(b.schedule) : undefined,
        filter: filter !== undefined ? String(filter) : undefined,
        task: b.task !== undefined ? String(b.task) : undefined,
        enabled: b.enabled !== undefined ? !!b.enabled : undefined,
        runAs,
        // null clears (back to URL-key auth / no continuity); omitted leaves them alone. The console
        // sends the signing secret only when it's actually being changed — it can't read the current one.
        signingSecret: b.signingSecret === undefined ? undefined : b.signingSecret === null ? null : String(b.signingSecret),
        threadPath: b.threadPath === undefined ? undefined : b.threadPath === null ? null : String(b.threadPath),
        precheck: b.precheck === undefined ? undefined : b.precheck === null ? null : String(b.precheck),
      });
      return sendJson(res, updated ? 200 : 404, updated ? automationView(updated, req, true) : { error: 'not found' });
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }

  // ── terminal-native sessions ────────────────────────────────────────────────
  // `?archived=1` returns the soft-archived set (the Sessions "show archived / restore" view); default is live.
  //
  // PAYLOAD: the full `task` prompt is CLIPPED for the list. Measured on the globex tenant (946 sessions):
  // the response was 3.07 MB of which `task` alone was 2.1 MB — every session's complete prompt shipped to
  // a view that never renders it in full. The console uses `task` in exactly two places: the client-side
  // search haystack, and a `line-clamp-2` fallback caption when `title` is empty. `LIST_CLIP` chars
  // serve both. Anything needing the whole prompt reads the session detail, not the list.
  //   The clip now happens IN THE QUERY (`listSessions(me, LIST_CLIP)` → `substr(task,1,241)`), so SQLite
  //   stops materialising the full prompt — up to ~53 KB/row — only for us to throw it away: 2.1 MB → 0.2 MB
  //   per poll, ~33% off the query. `clipText` below is kept as the ellipsis-preserving finisher (it now
  //   operates on the ≤241-char string, so the wire output is byte-identical to before).
  // A change made from the console must show on that console's very next list fetch.
  if (method !== 'GET' && p.startsWith('/api/sessions')) fullLists.delete(tm);
  // One agent's newest runs, for the agent page. Same viewer scoping as the list (canReadRow).
  if (method === 'GET' && p === '/api/sessions/recent') {
    const agent = url.searchParams.get('agent') || '';
    if (!agent) return sendJson(res, 400, { error: 'agent is required' });
    const limit = Math.min(50, Math.max(1, Math.floor(Number(url.searchParams.get('limit'))) || 8));
    return sendJson(res, 200, tm.recentAgentSessions(agent, me, limit, LIST_CLIP).map((s) => (s.task ? { ...s, task: clipText(s.task, LIST_CLIP) } : s)));
  }
  if (method === 'GET' && p === '/api/sessions') {
    // `?ids=a,b,c` → the batch by-id fetch (Sessions-pagination Phase 1): return just those sessions, so a
    // consumer that only needs a handful (the Tasks board resolving `lastSessionId → isLive`) stops pulling
    // the whole ~950-row list. Viewer-scoping is unchanged — `listSessions` filters via canViewRow, so an
    // id the caller can't see simply doesn't come back.
    const idsParam = url.searchParams.get('ids');
    if (idsParam === null && url.searchParams.get('archived') !== '1') return sendJson(res, 200, fullSessionList(tm, me));
    const rows = idsParam !== null
      ? tm.listSessions(me, LIST_CLIP, idsParam ? idsParam.split(',').map((x) => x.trim()).filter(Boolean) : [])
      : tm.listArchivedSessions(me, LIST_CLIP);
    return sendJson(res, 200, rows.map((s) => (s.task ? { ...s, task: clipText(s.task, LIST_CLIP) } : s)));
  }
  // The cheap poll payload (Sessions-pagination Phase 2) — live rows + the viewer's recent-ended tail +
  // a done-today count, instead of the full ~950-row list. The console's 1.5 s poll fetches THIS; the
  // route-gated full-list views (Sessions, Chat) fetch `/api/sessions` themselves. MUST precede the
  // `/:id` regex below, or `summary` matches as a session id. ETag/304 rides the shared sendJson.
  if (method === 'GET' && p === '/api/sessions/summary') {
    const { rows, doneToday } = tm.sessionsSummary(me, LIST_CLIP);
    return sendJson(res, 200, { rows: rows.map((s) => (s.task ? { ...s, task: clipText(s.task, LIST_CLIP) } : s)), doneToday });
  }
  // The unified activity feed (docs/feed-plan.md): one time-ordered stream over sessions/approvals/questions,
  // scoped to what the caller may see, with the glance/filter counters. `?filter=all|needsYou|running|done`,
  // `?goal=<id>` for the goal lens, `?cursor=` for keyset pagination. Replaces the four separate lists.
  if (method === 'GET' && p === '/api/feed') {
    const raw = url.searchParams.get('filter') || 'all';
    const filter: FeedFilter = (['all', 'needsYou', 'running', 'done'] as const).includes(raw as FeedFilter) ? (raw as FeedFilter) : 'all';
    const viewer = { id: me.id, isAdmin: isAdmin(me) };
    const page = os.feed.list({
      viewer,
      filter,
      goalId: url.searchParams.get('goal') || undefined,
      cursor: url.searchParams.get('cursor') || undefined,
      limit: Number(url.searchParams.get('limit')) || 40,
      since: Number(url.searchParams.get('since')) || undefined,
    });
    // Live progress: for the RUNNING lines, attach the newest thing the agent just did (classified from
    // the audit tail, with the un-audited `update` note as a fallback), so a viewer can watch a session
    // advance without opening its terminal. Bounded to the running items on the page (a handful).
    // …and WHERE it is: the agent's declared position (subject / step of total) plus a server-derived
    // verdict on whether it is actually advancing. `lastActivity` says what it just did; this says
    // whether that is getting anywhere.
    const progressNow = Date.now();
    for (const it of page.items) if (it.state === 'running') {
      it.lastActivity = latestActivity(os, it.runId);
      it.progress = sessionProgress(os, it.runId, progressNow);
    }
    // Hand-off chain: stamp thread identity on session-backed items so the console can collapse a
    // delegation burst under its root (same threadId/parentThreadId the sessions list + chain rail use).
    const threads = tm.threadsFor(page.items.filter((it) => it.target?.kind === 'session').map((it) => it.target!.id));
    for (const it of page.items) {
      const th = it.target?.kind === 'session' ? threads.get(it.target.id) : undefined;
      if (th) { it.threadId = th.threadId; it.parentThreadId = th.parentThreadId; }
    }
    const now = new Date();
    const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    return sendJson(res, 200, { ...page, counts: os.feed.counts(viewer, dayStart) });
  }
  // The step-by-step history behind one feed line, rebuilt from the append-only logs. 404 (no existence
  // leak) when the caller can't view that run — same rule as /api/sessions/:id.
  const feedTrailMatch = p.match(/^\/api\/feed\/([\w-]+)\/trail$/);
  if (method === 'GET' && feedTrailMatch) {
    if (!tm.canViewSession(feedTrailMatch[1], me)) return sendJson(res, 404, { error: 'unknown run' });
    return sendJson(res, 200, { steps: os.feed.trail(feedTrailMatch[1]) });
  }
  // Single session by id (Sessions-pagination Phase 1) — the by-id fetch the console lacked (every by-id
  // read used to come from the full list array). 404 when the caller can't see it (canReadRow → no row),
  // which doubles as the not-found response — no existence leak. End-anchored so it never shadows the
  // `/api/sessions/:id/<subresource>` routes above.
  const sessByIdMatch = p.match(/^\/api\/sessions\/([\w-]+)$/);
  if (method === 'GET' && sessByIdMatch) {
    const [row] = tm.listSessions(me, LIST_CLIP, [sessByIdMatch[1]]);
    if (!row) return sendJson(res, 404, { error: 'unknown session' });
    // Detail view carries the progress line too (the feed row's twin), so opening a session answers
    // "where is this" without reading the transcript. Only meaningful while it is running.
    const progress = row.status === 'running' ? sessionProgress(os, sessByIdMatch[1], Date.now()) : null;
    const view = row.task ? { ...row, task: clipText(row.task, LIST_CLIP) } : { ...row };
    return sendJson(res, 200, { ...view, progress });
  }
  if (method === 'POST' && p === '/api/sessions') {
    const b = await readBody(req);
    const agent = String(b.agent || '').trim();
    const task = String(b.task || '').trim();
    if (!agent || !task) return sendJson(res, 400, { error: 'agent and task are required' });
    if (!os.team.canRun(me, agent)) return sendJson(res, 403, { error: `you are not assigned to run "${agent}"` });
    const s = tm.createSession(agent, String(b.title || task), task, me.id);
    // Start restricted ("investigate only" / "draft only") — set before the first tool call can reach the gate.
    if (isSessionMode(b.mode) && b.mode !== 'normal') tm.setSessionMode(s.id, b.mode, me);
    return sendJson(res, 200, { id: s.id, tmux: s.tmux });
  }
  // ─── Native chat surface (non-technical) — a plain-language window onto a claude-code run, an
  //     alternative to the ttyd terminal. Governance is UNCHANGED: the gate hook + approvals still
  //     mediate every effect; this only reads the transcript and drives replies via the same
  //     resident deliver/revive path Slack thread-continuity uses.
  //
  // ── Messages: direct-message an agent like a teammate (src/edge/direct-messages.ts). One durable room
  //    per (member, agent); the session behind it is created/resumed/replaced server-side and never
  //    shown. Same governance as any chat run: provenance chat:<me>, run-as me, gate hook + approvals. ──
  // Files sent with a chat message arrive inline (base64) and are staged into the agent's .inbox/.
  const chatFiles = (b: Record<string, unknown>): InboundFile[] => (Array.isArray(b.files) ? b.files : []).slice(0, 6)
    .map((f: { name?: unknown; dataB64?: unknown }) => ({ name: String(f?.name || 'file'), data: Buffer.from(String(f?.dataB64 || ''), 'base64') })).filter((f: InboundFile) => f.data.length > 0);
  const tooBig = () => Number(req.headers['content-length'] || 0) > 24 * 1024 * 1024;
  // The steps behind one message, fetched when its collapsed "N steps" line is opened.
  if (p === '/api/chat/steps' && method === 'GET') {
    const steps = new DirectMessages(os, tm).steps(me, String(url.searchParams.get('key') || ''), Number(url.searchParams.get('seq')) || 0);
    return steps ? sendJson(res, 200, { steps }) : sendJson(res, 404, { error: 'conversation not found' });
  }
  if (p === '/api/dm' && method === 'GET') {
    const dms = new DirectMessages(os, tm);
    return sendJson(res, 200, { ...dms.list(me), rooms: dms.roomList(me), people: dms.people() });
  }
  // Rooms & group DMs — several members and agents in one conversation. Membership is the only access
  // rule; an agent runs only when addressed, as the member who addressed it (who must be able to run it).
  if (p === '/api/rooms' && method === 'POST') {
    const b = await readBody(req);
    const r = new DirectMessages(os, tm).createRoom(me, { name: typeof b.name === 'string' ? b.name : undefined, members: Array.isArray(b.members) ? b.members : [], agents: Array.isArray(b.agents) ? b.agents : [], grant: b.grant === true });
    return r.ok ? sendJson(res, 200, r) : sendJson(res, r.status, { error: r.error });
  }
  const roomMatch = p.match(/^\/api\/rooms\/(room_[0-9a-f]+)(?:\/(send|participants|stop))?$/);
  if (roomMatch) {
    const dms = new DirectMessages(os, tm);
    const id = roomMatch[1], sub = roomMatch[2];
    const out = (r: { ok?: boolean; status?: number; error?: string } & Record<string, unknown>) => (r.ok === false ? sendJson(res, r.status ?? 400, { error: r.error, held: r.held }) : sendJson(res, 200, r));
    if (!sub && method === 'GET') {
      const before = Number(url.searchParams.get('before'));
      return out(dms.roomThread(me, id, { before: url.searchParams.has('before') && Number.isFinite(before) ? before : undefined, thread: Number(url.searchParams.get('thread')) || undefined, read: url.searchParams.get('read') === '1' }) as never);
    }
    if (!sub && method === 'PATCH') {
      const b = await readBody(req);
      // Open one of the room's agents to everyone in it (or close it again) — only someone who can run it.
      if (typeof b.grantAgent === 'string') return out(dms.roomGrant(me, id, b.grantAgent, b.grant === true));
      if (typeof b.orchestrate === 'string') return out(dms.roomSetOrchestrate(me, id, b.orchestrate === 'off' || b.orchestrate === 'suggest' ? b.orchestrate : 'auto'));
      return out(dms.roomRename(me, id, String(b.name ?? '')));
    }
    if (sub === 'send' && method === 'POST') {
      if (tooBig()) return sendJson(res, 413, { error: 'attachments too large (max ~16MB per message)' });
      const b = await readBody(req);
      return out(dms.roomSend(me, id, String(b.message || ''), { files: chatFiles(b), thread: Number(b.thread) || undefined, plain: b.plain === true }) as never);
    }
    if (sub === 'stop' && method === 'POST') {
      const room = dms.roomOf(me, id);
      return room ? sendJson(res, 200, dms.stop(me, room)) : sendJson(res, 404, { error: 'room not found' });
    }
    if (sub === 'participants' && method === 'POST') {
      const b = await readBody(req);
      return out(dms.roomAdd(me, id, { members: Array.isArray(b.members) ? b.members : [], agents: Array.isArray(b.agents) ? b.agents : [], grant: b.grant === true }));
    }
    if (sub === 'participants' && method === 'DELETE') {
      const kind = url.searchParams.get('kind') === 'agent' ? 'agent' : 'member';
      return out(dms.roomRemove(me, id, kind, url.searchParams.get('id') || ''));
    }
  }
  if (p === '/api/dm/contacts' && method === 'POST') {
    const b = await readBody(req);
    const agent = String(b.agent || '').trim();
    const dms = new DirectMessages(os, tm);
    const denied = dms.canChat(me, agent);
    if (denied) return sendJson(res, 403, { error: denied });
    os.chatRooms.ensureDm(me.id, agent);
    return sendJson(res, 200, { ok: true });
  }
  // Toggle my emoji on one message (key = an agent id or a room id).
  if (p === '/api/chat/react' && method === 'POST') {
    const b = await readBody(req);
    const r = new DirectMessages(os, tm).react(me, String(b.key || ''), Number(b.seq) || 0, b.emoji);
    return r.ok ? sendJson(res, 200, r) : sendJson(res, r.status, { error: r.error });
  }
  // My notification level for one conversation: all | mentions | mute.
  if (p === '/api/chat/notify' && method === 'PUT') {
    const b = await readBody(req);
    const level = b.level === 'mentions' || b.level === 'mute' ? b.level : 'all';
    const r = new DirectMessages(os, tm).setNotify(me, String(b.key || ''), level);
    return r.ok ? sendJson(res, 200, r) : sendJson(res, r.status, { error: r.error });
  }
  const jobCancel = p.match(/^\/api\/chat\/jobs\/(job_[0-9a-f]+)\/cancel$/);
  if (jobCancel && method === 'POST') {
    const r = new DirectMessages(os, tm).cancelJob(me, jobCancel[1]);
    return r.ok ? sendJson(res, 200, r) : sendJson(res, r.status, { error: r.error });
  }
  const dmMatch = p.match(/^\/api\/dm\/([\w.-]+)(?:\/(send|reset|stop))?$/);
  if (dmMatch && dmMatch[1] !== 'contacts') {
    const agent = dmMatch[1];
    const dms = new DirectMessages(os, tm);
    const denied = dms.canChat(me, agent);
    if (denied) return sendJson(res, 403, { error: denied });
    if (!dmMatch[2] && method === 'GET') {
      const num = (k: string) => { const v = Number(url.searchParams.get(k)); return url.searchParams.has(k) && Number.isFinite(v) ? v : undefined; };
      return sendJson(res, 200, dms.thread(me, agent, { after: num('after'), before: num('before'), thread: num('thread'), read: url.searchParams.get('read') === '1' }));
    }
    if (!dmMatch[2] && method === 'DELETE') {
      const room = os.chatRooms.dm(me.id, agent);
      if (room) os.chatRooms.hide(room.id);
      return sendJson(res, 200, { ok: true });
    }
    if (dmMatch[2] === 'send' && method === 'POST') {
      if (tooBig()) return sendJson(res, 413, { error: 'attachments too large (max ~16MB per message)' });
      const b = await readBody(req);
      const r = dms.send(me, agent, String(b.message || ''), { retry: b.retry === true, files: chatFiles(b), thread: Number(b.thread) || undefined, plain: b.plain === true });
      if (!r.ok) return sendJson(res, r.status, { error: r.error, held: r.held });
      return sendJson(res, 200, { ok: true, message: r.message, notes: r.notes ?? [] });
    }
    if (dmMatch[2] === 'stop' && method === 'POST') {
      const room = os.chatRooms.dm(me.id, agent);
      return sendJson(res, 200, room ? dms.stop(me, room) : { ok: true, stopped: [] });
    }
    if (dmMatch[2] === 'reset' && method === 'POST') { dms.reset(me, agent); return sendJson(res, 200, { ok: true }); }
  }

  // Start a chat: spawn a RESIDENT interactive session (kept warm for fast follow-ups, like Slack chat).
  if (method === 'POST' && p === '/api/chat/start') {
    const b = await readBody(req);
    const agent = String(b.agent || '').trim();
    const message = String(b.message || '').trim();
    if (!agent || !message) return sendJson(res, 400, { error: 'agent and message are required' });
    if (!os.team.canRun(me, agent)) return sendJson(res, 403, { error: `you are not assigned to run "${agent}"` });
    // Provenance chat:me, runAs=me (accountable human). RESIDENT: the runtime stays warm between turns
    // (like a Slack thread), so a follow-up is delivered by send-keys instead of paying a cold start —
    // the difference between a ~4s reply and an instant one. `alive` no longer doubles as "working"; the
    // row's `busy_since` does, cleared by the turn-end beacon. See TerminalManager.chatSend.
    const s = tm.createSession(agent, chatTitle(message, agent), message, `chat:${me.id}`, false, undefined, undefined, me.id, undefined, true);
    return sendJson(res, 200, { id: s.id, tmux: s.tmux });
  }

  // Cockpit front door: classify the message's INTENT, then do the right thing WITHOUT spawning anything
  // until the human commits. `work` → route to an agent (the caller then dispatches to Chat or Terminal);
  // `ask` → answer inline from a compact workspace context (LLM; degrades to `work` when unconfigured);
  // `action` → deep-link into the matching primitive surface (Automations/Tasks) — execution stays
  // human-driven. Read-only + member-scoped: only agents THIS member can run are offered; dispatch
  // (/api/sessions or /api/chat/start) re-enforces canRun. `force:'work'` skips classification (the
  // caller's "route to an agent anyway" escape hatch from an ask/action result).
  if (method === 'POST' && p === '/api/router/preview') {
    const b = await readBody(req);
    const text = String(b.text || '').trim();
    if (!text) return sendJson(res, 400, { error: 'text is required' });
    const runnable = (id: string) => os.team.canRun(me, id);
    const card = (id: string, score?: number) => {
      const a = os.agents.get(id);
      return { id, description: a?.description || '', category: a?.category, icon: a?.icon, score };
    };
    const fleet = () => routableAgents(os, (a) => runnable(a.id)).map((a) => card(a.id));

    // Naming an agent (`@engineer …`, `/engineer …`, `engineer: …`) beats every inference — the console
    // launches it straight away instead of second-guessing a person who already said who they want.
    const addressed = addressedAgent(text, (id) => { const a = os.agents.get(id); return !!a && isCodingRuntime(a.runtime) && a.category !== 'System'; });
    if (addressed) {
      if (!runnable(addressed.agentId)) return sendJson(res, 403, { error: `you can't run ${addressed.agentId}` });
      return sendJson(res, 200, { intent: 'work', kind: 'route', method: 'explicit', suggested: card(addressed.agentId), candidates: [], task: addressed.rest || text });
    }

    // One model call decides intent AND agent over the roster THIS member can run (rules fallback when no
    // model is reachable). See `dispatch` in src/edge/router.ts.
    const brain = routerBrain(os, () => tm.outOfBandCredentialEnv());
    const d = await dispatch(os, text, { brain, forceWork: b.force === 'work', eligible: (a) => runnable(a.id) });
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: `member:${me.id}`, type: 'router.dispatched', data: { source: 'cockpit', via: d.via, intent: d.intent, kind: d.decision?.kind ?? null, agent: d.decision?.kind === 'route' ? d.decision.agentId : null, reason: d.reason ?? null } });

    // The `work` responder: the agent-routing decision. Scores are only shown for the keyword scorer —
    // a model pick has no meaningful percentage, and inventing one would read as precision it doesn't have.
    const respondWork = (decision: RouteDecision, askFallback?: boolean) => {
      const base = { intent: 'work' as const, askFallback: askFallback || undefined, via: d.via, reason: d.reason };
      const sc = (n?: number) => (d.via === 'model' ? undefined : n);
      if (decision.kind === 'route' && runnable(decision.agentId)) {
        const alts = [decision.runnerUp?.agentId].filter((x): x is string => !!x && runnable(x));
        return sendJson(res, 200, { ...base, kind: 'route', method: decision.method, suggested: card(decision.agentId, sc(decision.score)), candidates: alts.map((id) => card(id)) });
      }
      if (decision.kind === 'disambiguate') {
        const list = decision.candidates.filter((c) => runnable(c.agentId));
        if (list.length >= 2) return sendJson(res, 200, { ...base, kind: 'disambiguate', candidates: list.map((c) => card(c.agentId, sc(c.score))) });
        if (list.length === 1) return sendJson(res, 200, { ...base, kind: 'route', method: d.via === 'model' ? 'llm' : 'keyword', suggested: card(list[0].agentId, sc(list[0].score)), candidates: [] });
      }
      // Nothing fits → a capability gap: no agent on this fleet matches the request. Recorded (audit + a
      // rolling admin card) so misses accumulate into a list of agents worth building. A routed-but-not-
      // runnable agent is a PERMISSIONS outcome, not a missing capability — it lands here too, and must
      // not be recorded as a gap.
      if (decision.kind === 'none' && !askFallback) recordCapabilityGap(os, tm, { text, requester: me.id, source: 'cockpit' });
      return sendJson(res, 200, { ...base, kind: 'none', noFit: decision.kind === 'none' || undefined, candidates: fleet() });
    };

    // A bare greeting / thanks → a friendly reply, rendered inline like an `ask` answer (no session).
    if (d.intent === 'social') {
      return sendJson(res, 200, { intent: 'ask', answer: SOCIAL_REPLY, source: 'state' });
    }

    if (d.intent === 'action' && d.surface) {
      return sendJson(res, 200, { intent: 'action', surface: d.surface, reason: d.reason });
    }

    if (d.intent === 'ask') {
      // Band 1 (state lookup) + Band 2a (direct LLM), shared with the Slack/Discord front door.
      const inline = await answerAsk(os, tm, autos, me, text);
      if (inline) return sendJson(res, 200, { intent: 'ask', answer: inline.answer, source: inline.source });

      // Band 2b: no direct LLM → answer via a governed, ephemeral CLAUDE run (the concierge). This is the
      // native LLM in Agentric — no separate API key needed, and it can use the OS tools to ground the
      // answer. Spawned run-as the asker (read-only persona, System agent so it's never a route target);
      // the client polls the run's transcript and renders the reply inline. See src/edge/concierge.ts.
      ensureConcierge(os);
      if (os.agents.get(CONCIERGE_ID)?.dir) {
        const s = tm.createSession(CONCIERGE_ID, chatTitle(text, CONCIERGE_ID), text, `chat:${me.id}`, true, undefined, undefined, me.id, undefined, false);
        return sendJson(res, 200, { intent: 'ask', run: { sessionId: s.id }, source: 'concierge' });
      }
      return respondWork(await chooseAgent(os, text), true); // last resort — couldn't provision the concierge
    }

    return respondWork(d.decision ?? { kind: 'none' });
  }

  // Cockpit `action` execution (Phase 3): the member explicitly clicked "Set it up" on a detected action
  // ("create a task to…", "schedule … every morning"). Spawn the governed **operator** — an ephemeral
  // System agent, run-as the member — which carries it out via `task_create` (filed) or
  // `automation_propose` (a draft an owner approves; nothing fires unattended). Every tool call still
  // passes the gate hook; this endpoint only starts the run — the client polls its transcript for the
  // one-line confirmation. Explicit-consent by design: nothing executes until this is called.
  if (method === 'POST' && p === '/api/router/act') {
    const b = await readBody(req);
    const text = String(b.text || '').trim();
    if (!text) return sendJson(res, 400, { error: 'text is required' });
    ensureOperator(os);
    if (!os.agents.get(OPERATOR_ID)?.dir) return sendJson(res, 500, { error: 'could not start the operator' });
    const s = tm.createSession(OPERATOR_ID, chatTitle(text, OPERATOR_ID), text, `chat:${me.id}`, true, undefined, undefined, me.id, undefined, false);
    return sendJson(res, 200, { sessionId: s.id });
  }
  // Read the friendly conversation timeline for a session (poll this like the rest of the console).
  const convoMatch = p.match(/^\/api\/sessions\/([\w-]+)\/conversation$/);
  if (method === 'GET' && convoMatch) {
    const id = convoMatch[1];
    const agent = tm.sessionAgent(id);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!tm.canViewSession(id, me)) return sendJson(res, 403, { error: 'not allowed to view this session' });
    const convo = tm.sessionConversation(id);
    tm.labelSpeakers(id, convo.turns);
    // Resolve the deliverables an activity produced (a Library artifact, a KB page, a hosted app) into
    // viewer-safe preview cards the chat UI renders inline — dropping anything the viewer may not see or
    // that no longer exists. The viewer already passed canViewSession, so their own run's outputs resolve;
    // KB pages and apps are tenant-wide surfaces every member can already browse.
    for (const t of convo.turns) {
      if (t.kind !== 'activity') continue;
      if (t.artifactIds?.length) {
        const refs: ChatArtifactRef[] = [];
        for (const aid of t.artifactIds) {
          const a = os.artifacts.get(aid);
          if (!a) continue;
          if (!tm.canViewSpawn(a.source ?? null, me) && !a.sharedTeam) continue;
          refs.push({
            id: a.id,
            title: a.title || a.filename,
            kind: a.kind,
            mime: a.mime,
            filename: a.filename,
            isImage: a.mime.startsWith('image/'),
            isVideo: a.mime.startsWith('video/'),
            raw: `/api/artifacts/${a.id}/raw`,
          });
        }
        if (refs.length) t.artifacts = refs;
      }
      if (t.kbRefs?.length) {
        const refs: ChatKbRef[] = [];
        for (const r of t.kbRefs) {
          const page = os.kb.read(os.tenant, r.section, r.slug);
          if (page) refs.push({ section: page.section, slug: page.slug, title: page.title });
        }
        if (refs.length) t.kbPages = refs;
      }
      if (t.appIds?.length) {
        const refs: ChatAppRef[] = [];
        for (const aid of t.appIds) {
          const app = os.apps.get(aid);
          if (app) refs.push({ id: app.id, name: app.name, icon: app.icon, published: !!app.published });
        }
        if (refs.length) t.apps = refs;
      }
    }
    return sendJson(res, 200, { agent, ...convo });
  }
  // Reply into a chat session (the human's next turn) as a clean, self-terminating headless resume run
  // seeded with the message. `busy` (409) means the prior turn is still generating — the caller keeps the
  // draft and asks the human to resend shortly. The replier is the accountable run-as for this turn.
  const chatReplyMatch = p.match(/^\/api\/sessions\/([\w-]+)\/reply$/);
  if (method === 'POST' && chatReplyMatch) {
    const id = chatReplyMatch[1];
    if (!tm.sessionAgent(id)) return sendJson(res, 404, { error: 'unknown session' });
    if (!tm.canOperateSession(id, me)) return sendJson(res, 403, { error: 'not allowed to reply to this session' });
    const b = await readBody(req);
    const message = String(b.message || '').trim();
    if (!message) return sendJson(res, 400, { error: 'message is required' });
    const held = tm.holdHumanPrompt(id, message, 'reply', me.email);
    if (held) return sendJson(res, 422, { held: true, error: held });
    tm.noteTyper(id, me.id, 'composer');
    const r = tm.chatSend(id, message, me.id);
    if (r === 'busy') return sendJson(res, 409, { status: 'busy', error: 'the agent is still working on the previous message — resend in a moment' });
    if (r === 'paused') return sendJson(res, 409, { status: 'paused', error: 'this session is paused — resume it to keep talking' });
    if (r === 'error') return sendJson(res, 409, { error: 'this session could not accept the message' });
    return sendJson(res, 200, { status: 'sent' });
  }
  // Take a chat session over into the Terminal: make it a live, attachable interactive TUI (claim the
  // live pane, or resurrect an idle chat as an interactive resident resume). The client then opens the
  // terminal on aos-<id>.
  const takeoverMatch = p.match(/^\/api\/sessions\/([\w-]+)\/takeover-terminal$/);
  if (method === 'POST' && takeoverMatch) {
    const id = takeoverMatch[1];
    if (!tm.sessionAgent(id)) return sendJson(res, 404, { error: 'unknown session' });
    if (!tm.canOperateSession(id, me)) return sendJson(res, 403, { error: 'not allowed to take over this session' });
    const out = tm.takeoverToTerminal(id, me.email);
    return sendJson(res, out.ok ? 200 : 409, out);
  }
  // Session activity: "which agent-os primitives did this run use?" — the session's audit stream,
  // classified into a chronological timeline + a grouped count summary. Same visibility as the terminal
  // (canViewSession), so a member sees the activity of every run they can READ, not just admins.
  // The hand-off chain this session belongs to — the tree behind the console's chain rail: who delegated
  // to whom, what came back, and what is still waiting on a person. Derived, not stored (see
  // TerminalManager.sessionChain); viewer-scoped by the same rule as the sessions list.
  const chainMatch = p.match(/^\/api\/sessions\/([\w-]+)\/chain$/);
  if (method === 'GET' && chainMatch) {
    const chain = tm.sessionChain(chainMatch[1], me);
    if (!chain) return sendJson(res, 404, { error: 'unknown session' });
    return sendJson(res, 200, chain);
  }

  const activityMatch = p.match(/^\/api\/sessions\/([\w-]+)\/activity$/);
  if (method === 'GET' && activityMatch) {
    const id = activityMatch[1];
    const agent = tm.sessionAgent(id);
    if (!agent) return sendJson(res, 404, { error: 'unknown session' });
    if (!tm.canViewSession(id, me)) return sendJson(res, 403, { error: 'not allowed to view this session' });
    const rows = os.db
      .prepare('SELECT ts, type, data FROM audit_events WHERE tenant = ? AND run_id = ? ORDER BY ts ASC, id ASC')
      .all<{ ts: number; type: string; data: string }>(os.tenant, id);
    type StatusTone = 'open' | 'done' | 'blocked' | 'denied' | 'muted';
    type Row = { ts: number; category: ActivityCategory; primitive: string; summary: string; effect?: ActivityEffect; target?: ActivityTarget; status?: string; statusTone?: StatusTone };
    const events: Row[] = [];
    for (const r of rows) {
      const d = classifyActivity(r.type, safeJson(r.data));
      if (d) events.push({ ts: r.ts, ...d });
    }
    // Progress `update`s are the one primitive not audited (they only write an inbox message) — fold
    // them in so the timeline is complete.
    const ups = os.db
      .prepare("SELECT created_at AS ts, body FROM messages WHERE session_id = ? AND type = 'update' ORDER BY created_at ASC")
      .all<{ ts: number; body: string }>(id);
    for (const u of ups) events.push({ ts: u.ts, category: 'operator', primitive: 'update', summary: clipText(u.body) });
    events.sort((a, b) => a.ts - b.ts);

    // Attach each object-bearing entry's CURRENT status — audit is point-in-time ("task created"), so
    // this is what turns the trail into "what is it doing/done" (a task's todo→done, a proposal's
    // pending→approved). Resolved from the live stores; cached per target so a task touched by several
    // events is queried once.
    const statusCache = new Map<string, { status: string; tone: StatusTone } | null>();
    const msgTone = (s: string): { status: string; tone: StatusTone } =>
      s === 'approved' ? { status: 'approved', tone: 'done' }
      : s === 'rejected' ? { status: 'rejected', tone: 'denied' }
      : s === 'resolved' ? { status: 'resolved', tone: 'muted' }
      : { status: 'pending', tone: 'open' };
    // Proposal cards (secret-request / skill / policy) are `messages` rows that carry their own live
    // status — load this session's once, indexed by the discriminator the classifier stored as target.id.
    const skillProp = new Map<string, string>(); // skill name → status
    const secretReq = new Map<string, string>(); // secret key → status
    const policyProp: Array<{ cap: string; status: string }> = []; // capability → status (in order)
    for (const m of os.db
      .prepare("SELECT type, status, args FROM messages WHERE session_id = ? AND type IN ('secret.request','skill.proposed','policy.proposal')")
      .all<{ type: string; status: string; args: string | null }>(id)) {
      const a = safeJson(m.args ?? '') as Record<string, unknown>;
      if (m.type === 'skill.proposed' && typeof a.skill === 'string') skillProp.set(a.skill, m.status);
      else if (m.type === 'secret.request' && typeof a.key === 'string') secretReq.set(a.key, m.status);
      else if (m.type === 'policy.proposal') {
        const cap = (a.delta as { match?: { capability?: unknown } } | undefined)?.match?.capability;
        if (typeof cap === 'string') policyProp.push({ cap, status: m.status });
      }
    }
    const resolveStatus = (t: ActivityTarget): { status: string; tone: StatusTone } | null => {
      const ck = `${t.kind}:${t.id}`;
      const cached = statusCache.get(ck);
      if (cached !== undefined) return cached;
      let out: { status: string; tone: StatusTone } | null = null;
      if (t.kind === 'task') {
        const row = os.db.prepare('SELECT status FROM tasks WHERE tenant = ? AND id = ?').get<{ status: string }>(os.tenant, t.id);
        out = !row ? { status: 'deleted', tone: 'muted' }
          : { status: row.status, tone: row.status === 'done' ? 'done' : row.status === 'blocked' || row.status === 'cancelled' ? 'blocked' : 'open' };
      } else if (t.kind === 'kb') {
        const slash = t.id.indexOf('/');
        const section = slash >= 0 ? t.id.slice(0, slash) : t.id, slug = slash >= 0 ? t.id.slice(slash + 1) : '';
        const row = os.db.prepare('SELECT rev FROM kb_pages WHERE tenant = ? AND section = ? AND slug = ?').get<{ rev: number }>(os.tenant, section, slug);
        out = row ? { status: `rev ${row.rev}`, tone: 'muted' } : { status: 'deleted', tone: 'muted' };
      } else if (t.kind === 'approval') {
        const row = os.db.prepare('SELECT status FROM approvals WHERE tenant = ? AND id = ?').get<{ status: string }>(os.tenant, t.id);
        if (row) out = row.status === 'approved' ? { status: 'approved', tone: 'done' } : row.status === 'rejected' ? { status: 'rejected', tone: 'denied' } : { status: 'pending', tone: 'open' };
      } else if (t.kind === 'secret') {
        const row = os.db.prepare('SELECT 1 AS ok FROM secrets WHERE tenant = ? AND key = ? LIMIT 1').get<{ ok: number }>(os.tenant, t.id);
        out = row ? { status: 'stored', tone: 'muted' } : { status: 'removed', tone: 'muted' };
      } else if (t.kind === 'secret-request') {
        const s = secretReq.get(t.id); out = s ? msgTone(s) : null;
      } else if (t.kind === 'skill-proposal') {
        const s = skillProp.get(t.id); out = s ? msgTone(s) : null;
      } else if (t.kind === 'policy-proposal') {
        const s = policyProp.find((p) => p.cap === t.id)?.status; out = s ? msgTone(s) : null;
      }
      statusCache.set(ck, out);
      return out;
    };
    for (const e of events) {
      if (!e.target || !e.target.id) continue; // no id to locate the object → nothing to resolve (not "deleted")
      const r = resolveStatus(e.target);
      if (r) { e.status = r.status; e.statusTone = r.tone; }
    }
    // Grouped count summary (primitive → how many times), most-used first.
    const byPrim = new Map<string, { primitive: string; category: ActivityCategory; count: number }>();
    for (const e of events) {
      const cur = byPrim.get(e.primitive) ?? { primitive: e.primitive, category: e.category, count: 0 };
      cur.count += 1;
      byPrim.set(e.primitive, cur);
    }
    const summary = [...byPrim.values()].sort((a, b) => b.count - a.count || a.primitive.localeCompare(b.primitive));
    return sendJson(res, 200, { events, summary, total: events.length });
  }
  // A finished headless run has no live tmux to attach to, but claude-launch.sh tee'd its full `-p`
  // transcript to <home>/connectors/session-<id>.log. Serve that (same authz as attach) so the console
  // can show what the run did instead of a dead terminal. Tail the last 512KB of a long run.
  const transcriptMatch = p.match(/^\/api\/sessions\/([\w-]+)\/transcript$/);
  if (method === 'GET' && transcriptMatch) {
    const id = transcriptMatch[1];
    if (!tm.sessionAgent(id)) return sendJson(res, 404, { error: 'unknown session' });
    if (!tm.canViewSession(id, me)) return sendJson(res, 403, { error: 'not allowed to view this session' });
    if (!os.paths) return sendJson(res, 404, { error: 'no transcript' });
    const file = path.join(os.paths.connectors, `session-${id}.log`);
    try {
      const buf = fs.readFileSync(file);
      const CAP = 512 * 1024;
      const text = buf.length > CAP ? '…(earlier output truncated)\n' + buf.subarray(buf.length - CAP).toString('utf8') : buf.toString('utf8');
      return sendJson(res, 200, { text });
    } catch {
      return sendJson(res, 404, { error: 'no transcript' });
    }
  }
  // Prepare a browser attach: authz, then (under the flag) ensure the member's ttyd is up. Returns
  // the iframe URL — the shared /terminal/?arg=… (flag off) or per-member /terminal/<space>/?arg=… (on).
  const attachMatch = p.match(/^\/api\/sessions\/([\w-]+)\/attach$/);
  if (method === 'GET' && attachMatch) {
    const id = attachMatch[1];
    if (!tm.sessionAgent(id)) return sendJson(res, 404, { error: 'unknown session' });
    if (!tm.canOperateSession(id, me)) return sendJson(res, 403, { error: 'not allowed to attach to this session' });
    // Attaching is what resurrects a session (attach.sh replays its launch env), so a paused one must not
    // be attachable — the console renders its transcript read-only instead. The stay-paused sentinel
    // already makes attach.sh refuse; this is the honest error rather than a terminal that opens blank.
    if (tm.isPaused(id)) return sendJson(res, 409, { error: 'this session is paused — resume it to use its terminal' });
    // Same shape, different reason: a queued run has no pane yet because it hasn't launched. Attaching
    // would run attach.sh against a session that was deliberately not started, so say so instead.
    if (tm.isQueuedForCapacity(id)) return sendJson(res, 409, { error: 'this session has not started yet — every runtime account is rate-limited; it starts on its own when one resets' });
    try {
      const attachUrl = await tm.attachUrl(id);
      return sendJson(res, attachUrl ? 200 : 404, attachUrl ? { url: attachUrl } : { error: 'unknown session' });
    } catch (e) {
      return sendJson(res, 502, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  // Restore a soft-archived session back into the list (the reverse of the Insights sessions declutter).
  const sessUnarchiveMatch = p.match(/^\/api\/sessions\/([\w-]+)\/unarchive$/);
  if (method === 'POST' && sessUnarchiveMatch) {
    const id = sessUnarchiveMatch[1];
    if (!tm.canOperateSession(id, me)) return sendJson(res, 403, { error: 'not allowed' });
    const ok = tm.unarchiveSession(id);
    if (ok) os.audit.append({ ts: Date.now(), runId: id, tenant: os.tenant, principal: me.email, type: 'session.unarchived', data: { id } });
    return sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'not found or not archived' });
  }
  const sayMatch = p.match(/^\/api\/sessions\/([\w-]+)\/say$/);
  if (method === 'POST' && sayMatch) {
    const b = await readBody(req);
    tm.say(sayMatch[1], String(b.body || ''));
    return sendJson(res, 200, { ok: true });
  }
  // Operator pasted/dropped/picked a file (ANY type) onto the open terminal: save it into the session's
  // working folder and type its path into the running claude. Body: { dataB64, ext, name? }. Capped to
  // keep a stray huge paste from buffering unbounded (readBody has no limit of its own).
  const attachFileMatch = p.match(/^\/api\/sessions\/([\w-]+)\/attach-file$/);
  if (method === 'POST' && attachFileMatch) {
    const id = attachFileMatch[1];
    if (!tm.sessionAgent(id)) return sendJson(res, 404, { error: 'unknown session' });
    if (!tm.canOperateSession(id, me)) return sendJson(res, 403, { error: 'not allowed to attach to this session' });
    if (Number(req.headers['content-length'] || 0) > 16 * 1024 * 1024) return sendJson(res, 413, { error: 'attachment too large (max ~12MB)' });
    const b = await readBody(req);
    const dataB64 = String(b.dataB64 || '');
    if (!dataB64) return sendJson(res, 400, { error: 'dataB64 is required' });
    const data = Buffer.from(dataB64, 'base64');
    if (!data.length) return sendJson(res, 400, { error: 'empty or invalid attachment' });
    const r = tm.attachFile(id, me.email, data, String(b.ext || 'bin'), b.name ? String(b.name) : undefined);
    return sendJson(res, r.ok ? 200 : 400, r);
  }
  // Quick Shortcuts — type text into a LIVE session's pane as if the attached human typed it (e.g.
  // "Check now", a saved prompt). Same trust as attaching + typing, so the gate is canOperateSession, not a
  // policy check; every effect the resulting turn triggers is still mediated by the gate hook. Body:
  // { text, submit? } (submit defaults true — the shortcut runs immediately).
  const injectMatch = p.match(/^\/api\/sessions\/([\w-]+)\/inject$/);
  if (method === 'POST' && injectMatch) {
    const id = injectMatch[1];
    if (!tm.sessionAgent(id)) return sendJson(res, 404, { error: 'unknown session' });
    if (!tm.canOperateSession(id, me)) return sendJson(res, 403, { error: 'not allowed to send to this session' });
    const b = await readBody(req);
    const text = String(b.text || '');
    if (!text.trim()) return sendJson(res, 400, { error: 'text is required' });
    const submit = b.submit === undefined ? true : Boolean(b.submit);
    const held = tm.holdHumanPrompt(id, text, 'inject', me.email);
    if (held) return sendJson(res, 422, { ok: false, held: true, error: held });
    if (submit) tm.noteTyper(id, me.id, 'inject');
    const r = tm.injectToSession(id, text, submit, me.email);
    return sendJson(res, r.ok ? 200 : 409, r);
  }
  // Out-of-band session summary — reads the run's existing transcript and summarizes it in a THROWAWAY
  // claude, so the target session's own context is never touched (no pollution). Same visibility gate as
  // the terminal/transcript. Returns { summary, via, found }; never blocks the session.
  // Hand a session off to a fresh one (the console's "Hand off to a fresh session"). A live agent is asked to
  // run `/handoff` itself — it has the context to write the note; the console then polls GET for the new
  // session. A session that isn't live gets an out-of-band summary of its transcript as the note instead.
  // What this conversation handed off and is waiting on (the session view's "Waiting on" strip).
  // The console's terminal reports that THIS member just pressed Enter in a session — how a turn typed in a
  // shared TUI is attributed to the person who typed it (TerminalManager.attributeTurn). Fire-and-forget.
  const typedMatch = p.match(/^\/api\/sessions\/([\w-]+)\/typed$/);
  if (method === 'POST' && typedMatch) {
    const id = typedMatch[1];
    if (!tm.sessionAgent(id)) return sendJson(res, 404, { error: 'unknown session' });
    if (!tm.canOperateSession(id, me)) return sendJson(res, 403, { error: 'not allowed' });
    tm.noteTyper(id, me.id, 'terminal');
    return sendJson(res, 200, { ok: true });
  }
  const waitingMatch = p.match(/^\/api\/sessions\/([\w-]+)\/waiting$/);
  if (method === 'GET' && waitingMatch) {
    const id = waitingMatch[1];
    if (!tm.sessionAgent(id)) return sendJson(res, 404, { error: 'unknown session' });
    if (!tm.canViewSession(id, me)) return sendJson(res, 403, { error: 'not allowed to view this session' });
    return sendJson(res, 200, { waiting: tm.waitingOn(id) });
  }
  const handoffMatch = p.match(/^\/api\/sessions\/([\w-]+)\/handoff$/);
  if (handoffMatch && (method === 'GET' || method === 'POST')) {
    const id = handoffMatch[1];
    if (!tm.sessionAgent(id)) return sendJson(res, 404, { error: 'unknown session' });
    if (!tm.canOperateSession(id, me)) return sendJson(res, 403, { error: 'not allowed to manage this session' });
    if (method === 'GET') return sendJson(res, 200, { sessionId: tm.handoffChild(id) ?? null });
    if (tm.reachable(id) && tm.supportsHandoffCommand(id)) {
      const r = tm.injectToSession(id, '/handoff', true, me.email);
      if (r.ok) {
        os.audit.append({ ts: Date.now(), runId: id, tenant: os.tenant, principal: me.email, type: 'session.handoff.requested', data: {} });
        return sendJson(res, 200, { status: 'requested' });
      }
    }
    const convo = tm.sessionConversation(id);
    const cred = tm.outOfBandCredentialEnv();
    const out = await summarizeConversation(convo, { credentials: cred?.vars, account: cred?.account });
    if (!out.found || !out.summary) return sendJson(res, 400, { error: 'nothing to hand off — this session has no transcript yet' });
    const r = tm.handoffSession(id, `(Written by Agentric from the transcript — the session was not running.)\n\n${out.summary}`, { by: me.email });
    return sendJson(res, r.ok ? 200 : 400, r.ok ? { status: 'created', ...r } : r);
  }
  const summarizeMatch = p.match(/^\/api\/sessions\/([\w-]+)\/summarize$/);
  if (method === 'POST' && summarizeMatch) {
    const id = summarizeMatch[1];
    if (!tm.sessionAgent(id)) return sendJson(res, 404, { error: 'unknown session' });
    // canOperate, not canView: summarizing SPENDS (an out-of-band LLM call), so it sits with the act
    // routes even though it only reads. The transcript itself is readable one route up.
    if (!tm.canOperateSession(id, me)) return sendJson(res, 403, { error: 'not allowed to view this session' });
    const convo = tm.sessionConversation(id);
    const cred = tm.outOfBandCredentialEnv();
    const out = await summarizeConversation(convo, { credentials: cred?.vars, account: cred?.account });
    os.audit.append({ ts: Date.now(), runId: id, tenant: os.tenant, principal: me.email, type: 'session.summarized', data: { via: out.via, found: out.found, reason: out.reason, account: out.account } });
    return sendJson(res, 200, out);
  }
  // Stop a running session (kill its tmux, keep the row). Per-member: only the session's owner, or
  // an owner/admin — agents are shared, so canRun would let a peer stop another member's session.
  const stopMatch = p.match(/^\/api\/sessions\/([\w-]+)\/stop$/);
  if (method === 'POST' && stopMatch) {
    const id = stopMatch[1];
    if (!tm.sessionAgent(id)) return sendJson(res, 404, { error: 'unknown session' });
    if (!tm.canOperateSession(id, me)) return sendJson(res, 403, { error: 'not allowed to manage this session' });
    return sendJson(res, 200, { ok: tm.stopSession(id, me.email) });
  }
  // Pause a session: kill its claude (giving the box back its memory) but keep the conversation on disk,
  // so Resume below brings the SAME transcript back. While paused the session is readable and nothing
  // else — every wake path refuses it, including the browser terminal (see sharedTerminalAuthz). Same
  // per-member gate as stop.
  const pauseMatch = p.match(/^\/api\/sessions\/([\w-]+)\/pause$/);
  if (method === 'POST' && pauseMatch) {
    const id = pauseMatch[1];
    if (!tm.sessionAgent(id)) return sendJson(res, 404, { error: 'unknown session' });
    if (!tm.canOperateSession(id, me)) return sendJson(res, 403, { error: 'not allowed to manage this session' });
    const r = tm.pauseSession(id, me.email);
    return sendJson(res, r.ok ? 200 : 400, r);
  }
  // Un-pause: relaunch the agent on the same conversation (`claude --resume`), seeded with no prompt, so
  // the human lands in a live TUI holding the full transcript. Same per-member gate as pause.
  const unpauseMatch = p.match(/^\/api\/sessions\/([\w-]+)\/unpause$/);
  if (method === 'POST' && unpauseMatch) {
    const id = unpauseMatch[1];
    if (!tm.sessionAgent(id)) return sendJson(res, 404, { error: 'unknown session' });
    if (!tm.canOperateSession(id, me)) return sendJson(res, 403, { error: 'not allowed to manage this session' });
    const r = tm.resumeSession(id, me.email);
    return sendJson(res, r.ok ? 200 : 400, r);
  }
  // Take over a run: if it's still LIVE, CLAIM its TUI and attach — no kill, no resume, nothing
  // interrupted. If it ENDED/STOPPED as a headless run, RESURRECT it in place (`claude --resume` the same
  // transcript) as a claimed interactive TUI. Either way it's marked sticky so it isn't auto-closed at
  // turn-end; the frontend opens ttyd right after. Same per-member gate as stop.
  const interactiveMatch = p.match(/^\/api\/sessions\/([\w-]+)\/interactive$/);
  if (method === 'POST' && interactiveMatch) {
    const id = interactiveMatch[1];
    if (!tm.sessionAgent(id)) return sendJson(res, 404, { error: 'unknown session' });
    if (!tm.canOperateSession(id, me)) return sendJson(res, 403, { error: 'not allowed to manage this session' });
    const r = tm.takeoverRun(id, me.email);
    return sendJson(res, r.ok ? 200 : 400, r);
  }
  // Fork a session: branch it into a NEW independent session that inherits the parent's full conversation
  // (claude --resume <parent> --fork-session), leaving the parent untouched. Optionally seeded with a
  // follow-up task. Same per-member gate as stop/take-over — you can fork any run you're allowed to see.
  const forkMatch = p.match(/^\/api\/sessions\/([\w-]+)\/fork$/);
  if (method === 'POST' && forkMatch) {
    const id = forkMatch[1];
    if (!tm.sessionAgent(id)) return sendJson(res, 404, { error: 'unknown session' });
    if (!tm.canOperateSession(id, me)) return sendJson(res, 403, { error: 'not allowed to fork this session' });
    const b = await readBody(req);
    const r = tm.forkSession(id, me.id, b.task ? String(b.task) : undefined);
    return sendJson(res, r.ok ? 200 : 400, r.ok ? { id: r.session!.id, tmux: r.session!.tmux } : { error: r.error });
  }
  // Human verdict on a finished run — 👍/👎 (or null to clear). The ground-truth signal for the agent
  // maturity score. Same per-member gate as stop: you can rate any run you're allowed to see.
  const rateMatch = p.match(/^\/api\/sessions\/([\w-]+)\/rate$/);
  if (method === 'POST' && rateMatch) {
    const id = rateMatch[1];
    if (!tm.sessionAgent(id)) return sendJson(res, 404, { error: 'unknown session' });
    if (!tm.canOperateSession(id, me)) return sendJson(res, 403, { error: 'not allowed to manage this session' });
    const b = await readBody(req);
    const rating = b.rating;
    if (rating !== 'up' && rating !== 'down' && rating !== null) return sendJson(res, 400, { error: "rating must be 'up', 'down', or null" });
    return sendJson(res, 200, tm.rateSession(id, me, rating));
  }
  // Rename a session — give it a human-chosen display title. Same per-member gate as rate/stop: you can
  // rename any run you're allowed to see.
  const renameMatch = p.match(/^\/api\/sessions\/([\w-]+)\/rename$/);
  if (method === 'POST' && renameMatch) {
    const id = renameMatch[1];
    if (!tm.sessionAgent(id)) return sendJson(res, 404, { error: 'unknown session' });
    if (!tm.canOperateSession(id, me)) return sendJson(res, 403, { error: 'not allowed to manage this session' });
    const b = await readBody(req);
    const r = tm.renameSession(id, me, String((b as { title?: unknown }).title ?? ''));
    return sendJson(res, r.ok ? 200 : 400, r);
  }
  // Transfer a session to another owner — reassign its run-as (the accountable human). Beyond the view
  // gate, this changes accountability, so restrict it to an owner/admin OR the session's current owner
  // (a member handing off their own run). The target is any real member; the tm method validates it.
  // Working mode for a session: draft-only (nothing goes out under anyone's name) / read-only (that, plus no
  // local changes) / normal. Anyone who may operate the session may restrict it; enforced at the gate.
  const modeMatch = p.match(/^\/api\/sessions\/([\w-]+)\/mode$/);
  if (method === 'POST' && modeMatch) {
    const id = modeMatch[1];
    if (!tm.sessionAgent(id)) return sendJson(res, 404, { error: 'unknown session' });
    if (!tm.canOperateSession(id, me)) return sendJson(res, 403, { error: 'not allowed to manage this session' });
    const b = await readBody(req) as { mode?: unknown };
    if (!isSessionMode(b.mode)) return sendJson(res, 400, { error: "mode must be 'normal', 'draft' or 'readonly'" });
    const r = tm.setSessionMode(id, b.mode, me);
    return sendJson(res, r.ok ? 200 : 400, r);
  }
  const transferMatch = p.match(/^\/api\/sessions\/([\w-]+)\/transfer$/);
  if (method === 'POST' && transferMatch) {
    const id = transferMatch[1];
    if (!tm.sessionAgent(id)) return sendJson(res, 404, { error: 'unknown session' });
    if (!tm.canOperateSession(id, me)) return sendJson(res, 403, { error: 'not allowed to manage this session' });
    if (!isAdmin(me) && tm.sessionRunAs(id) !== me.id) return sendJson(res, 403, { error: 'only an owner/admin or the current owner can transfer this session' });
    const b = await readBody(req);
    const to = String((b as { to?: unknown }).to ?? '').trim();
    if (!to) return sendJson(res, 400, { error: 'to (member id) is required' });
    const r = tm.transferSession(id, me, to);
    return sendJson(res, r.ok ? 200 : 400, r);
  }
  // Deliberately resume a stopped session: lift the stop-block so the ttyd attach wrapper resurrects it
  // (`claude --resume`) on the next reconnect. The actual relaunch happens in attach.sh when the terminal
  // (re)connects; this just clears the "stay stopped" sentinel. Same per-member gate as stop.
  const resumeMatch = p.match(/^\/api\/sessions\/([\w-]+)\/resume$/);
  if (method === 'POST' && resumeMatch) {
    const id = resumeMatch[1];
    if (!tm.sessionAgent(id)) return sendJson(res, 404, { error: 'unknown session' });
    if (!tm.canOperateSession(id, me)) return sendJson(res, 403, { error: 'not allowed to manage this session' });
    // A PAUSED session has its own resume (`/unpause`), which relaunches the agent. Lifting the sentinel
    // here and letting the terminal attach would resurrect it by the back door, leaving the row stamped
    // `paused` while its claude runs — the one state the whole feature exists to make impossible.
    if (tm.isPaused(id)) return sendJson(res, 400, { error: 'this session is paused — use resume (unpause) instead' });
    tm.allowResume(id);
    return sendJson(res, 200, { ok: true });
  }
  // Reload a session: restart its agent process in place (kill the pane, keep the transcript) so a
  // newly-connected MCP server is picked up — MCP servers spawn at claude launch, so a running session
  // can't see one added mid-run. The frontend remounts the terminal right after, and attach.sh
  // resurrects via `claude --resume <same id>`. Same per-member gate as stop/resume.
  // `{ rotate: true }` additionally brings it back on a DIFFERENT runtime account (the usage-limit
  // escape hatch) — the conversation is carried across; see TerminalManager.rotateSessionAccount.
  const reloadMatch = p.match(/^\/api\/sessions\/([\w-]+)\/reload$/);
  if (method === 'POST' && reloadMatch) {
    const id = reloadMatch[1];
    if (!tm.sessionAgent(id)) return sendJson(res, 404, { error: 'unknown session' });
    if (!tm.canOperateSession(id, me)) return sendJson(res, 403, { error: 'not allowed to manage this session' });
    const b = await readBody(req);
    const r = tm.reloadSession(id, me.email, { rotate: b.rotate === true });
    return sendJson(res, r.ok ? 200 : 400, r);
  }
  // Permanently delete a session (kill tmux + cascade messages/questions/files) — same gate.
  const sessMatch = p.match(/^\/api\/sessions\/([\w-]+)$/);
  if (method === 'DELETE' && sessMatch) {
    const id = sessMatch[1];
    if (!tm.sessionAgent(id)) return sendJson(res, 404, { error: 'unknown session' });
    if (!tm.canOperateSession(id, me)) return sendJson(res, 403, { error: 'not allowed to manage this session' });
    return sendJson(res, 200, { ok: tm.deleteSession(id, me.email) });
  }

  // Inbox feed. `scope=all` is the oversight view (owner/admin only — resolved server-side); the
  // default `mine` narrows to cards addressed to the viewer so owner/admin aren't flooded.
  if (method === 'GET' && p === '/api/messages') return sendJson(res, 200, tm.listMessages(me, inboxScope(url, me)));

  // This member's own notification preferences (which session events ping them, toasts/sound/DM). Per
  // person, not workspace-wide — every role reads/writes their OWN, so it's not admin-gated.
  // ── two-factor sign-in, self-service (src/governance/mfa.ts) ──
  // Enrolment is two-step so a half-finished setup never locks anyone out: setup mints a PENDING secret
  // (QR + text), enable proves the app has it. Changing an enrolled device, turning it off and
  // regenerating recovery codes all require a current code — a hijacked browser session alone can't
  // strip the second factor.
  if (method === 'GET' && p === '/api/me/2fa') {
    return sendJson(res, 200, { ...os.mfa.status(me.id), policy: os.settings.twoFactorPolicy() });
  }
  if (method === 'POST' && p === '/api/me/2fa/setup') {
    const b = await readBody(req);
    if (os.mfa.enabled(me.id) && !os.mfa.verify(me.id, String(b.code ?? '')).ok) {
      return sendJson(res, 403, { error: 'Enter a current code from your authenticator to move it to a new device' });
    }
    return sendJson(res, 200, os.mfa.beginSetup(me.id, me.email));
  }
  if (method === 'POST' && p === '/api/me/2fa/enable') {
    const b = await readBody(req);
    const out = os.mfa.confirmSetup(me.id, String(b.code ?? ''));
    if (!out) return sendJson(res, 400, { error: 'That code is not right (or setup expired — start again)' });
    os.team.markSessionNagSeen(parseCookies(req)['aos_sid'] || '');
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'auth.2fa.enabled', data: { member: me.id } });
    return sendJson(res, 200, { ok: true, recoveryCodes: out.recoveryCodes, ...os.mfa.status(me.id) });
  }
  if (method === 'POST' && p === '/api/me/2fa/disable') {
    const b = await readBody(req);
    if (!os.mfa.verify(me.id, String(b.code ?? '')).ok) return sendJson(res, 403, { error: 'That code is not right' });
    os.mfa.disable(me.id);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'auth.2fa.disabled', data: { member: me.id, by: 'self' } });
    return sendJson(res, 200, { ok: true, ...os.mfa.status(me.id) });
  }
  if (method === 'POST' && p === '/api/me/2fa/recovery') {
    const b = await readBody(req);
    if (!os.mfa.verify(me.id, String(b.code ?? '')).ok) return sendJson(res, 403, { error: 'That code is not right' });
    const codes = os.mfa.regenerateRecovery(me.id);
    if (!codes) return sendJson(res, 400, { error: 'two-factor is not on' });
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'auth.2fa.recovery.regenerated', data: { member: me.id } });
    return sendJson(res, 200, { ok: true, recoveryCodes: codes, ...os.mfa.status(me.id) });
  }
  // "Not now" on the reminder: quiet for the rest of THIS login, and restarts the every-N-days clock.
  if (method === 'POST' && p === '/api/me/2fa/nag/dismiss') {
    os.mfa.dismissNag(me.id);
    os.team.markSessionNagSeen(parseCookies(req)['aos_sid'] || '');
    return sendJson(res, 200, { ok: true });
  }

  if (method === 'GET' && p === '/api/me/prefs') return sendJson(res, 200, os.team.notificationPrefs(me.id));
  if (method === 'PUT' && p === '/api/me/prefs') {
    const b = await readBody(req);
    return sendJson(res, 200, os.team.setNotificationPrefs(me.id, b));
  }
  // This member's personal context — free-text they inject into every session that runs AS them
  // (buildCompanyMd reads it at launch). Per person, self-service, not admin-gated. Edited on Profile.
  if (method === 'GET' && p === '/api/me/context') return sendJson(res, 200, { context: os.team.memberContext(me.id) });
  // Instructions this member keeps typing at the start of sessions — recurring constraints to add to their
  // context, and same-request-every-day routines to automate (src/edge/standing-instructions.ts). Read-only,
  // from their OWN console-started sessions in the last 30 days; nothing is applied.
  if (method === 'GET' && p === '/api/me/context/suggestions') {
    const since = Date.now() - 30 * 86_400_000;
    const rows = os.db.prepare('SELECT task, agent, created_at FROM term_sessions WHERE spawned_by = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 500')
      .all<{ task: string; agent: string; created_at: number }>(me.id, since);
    const suggestions = standingSuggestions(rows.map((r) => ({ task: r.task, agent: r.agent, createdAt: r.created_at })), os.team.memberContext(me.id));
    return sendJson(res, 200, { suggestions });
  }
  if (method === 'PUT' && p === '/api/me/context') {
    const b = await readBody(req);
    const context = os.team.setMemberContext(me.id, (b as { context?: unknown }).context);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'member.context.set', data: { chars: context.length } });
    return sendJson(res, 200, { context });
  }
  // This member's Quick Shortcuts — saved canned prompts they fire into a live terminal session with one
  // click. Personal, self-service (no role gate); the payload is `{ shortcuts: PromptShortcut[] }`.
  if (method === 'GET' && p === '/api/me/shortcuts') return sendJson(res, 200, { shortcuts: os.team.promptShortcuts(me.id) });
  if (method === 'PUT' && p === '/api/me/shortcuts') {
    const b = await readBody(req);
    return sendJson(res, 200, { shortcuts: os.team.setPromptShortcuts(me.id, (b as { shortcuts?: unknown }).shortcuts) });
  }
  // This member's pinned sidebar nav (which secondary items sit up in Main). Per person, not admin-gated
  // — everyone customizes their own. The initial value ships on /api/auth/me; this saves changes.
  if (method === 'PUT' && p === '/api/me/nav') {
    const b = await readBody(req);
    return sendJson(res, 200, { pinned: os.team.setNavPins(me.id, (b as { pinned?: unknown }).pinned) });
  }

  // This member's pinned agents (floated to the top of their Agents list). Per person, not admin-gated;
  // display-only — pinning an agent you can't run grants nothing. Initial value ships on /api/auth/me.
  if (method === 'PUT' && p === '/api/me/agent-pins') {
    const b = await readBody(req);
    return sendJson(res, 200, { pinned: os.team.setAgentPins(me.id, (b as { pinned?: unknown }).pinned) });
  }

  // Dismiss the whole Activity feed at once (soft hide). Leaves action-required items (pending
  // approvals/questions, waiting notifications) in place. Same per-viewer visibility as the feed.
  if (method === 'POST' && p === '/api/messages/dismiss-all') {
    return sendJson(res, 200, { ok: true, dismissed: tm.dismissAllMessages(me, inboxScope(url, me)) });
  }

  // Mark every message the viewer can see as read (per-member) — clears the unread badge.
  if (method === 'POST' && p === '/api/messages/read-all') {
    return sendJson(res, 200, { ok: true, read: tm.markAllRead(me, inboxScope(url, me)) });
  }

  // Mark one message read for this member (per-member state; the shared feed is unaffected for others).
  const readMatch = p.match(/^\/api\/messages\/([\w-]+)\/read$/);
  if (method === 'POST' && readMatch) {
    const ok = tm.markRead(readMatch[1], me);
    return sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'unknown message' });
  }

  // Dismiss a message from the inbox (soft hide; the row is kept for audit). Same visibility rule as
  // the feed; a pending approval/question can't be dismissed (resolve/answer it instead).
  const dismissMatch = p.match(/^\/api\/messages\/([\w-]+)\/dismiss$/);
  if (method === 'POST' && dismissMatch) {
    const r = tm.dismissMessage(dismissMatch[1], me);
    if (r === 'not_found') return sendJson(res, 404, { error: 'unknown message' });
    if (r === 'forbidden') return sendJson(res, 403, { error: 'not allowed to dismiss this message' });
    if (r === 'pending') return sendJson(res, 409, { error: 'resolve or answer this item before dismissing it' });
    return sendJson(res, 200, { ok: true });
  }

  // answer a pending agent question from the inbox. Same visibility rule as the inbox itself:
  // owner/admin or the member who owns the session (so you can't answer a question you can't see).
  const answerMatch = p.match(/^\/api\/questions\/([\w-]+)$/);
  if (method === 'POST' && answerMatch) {
    const b = await readBody(req);
    const answer = String(b.answer ?? '').trim();
    if (!answer) return sendJson(res, 400, { error: 'answer is required' });
    if (!tm.canViewQuestion(answerMatch[1], me)) return sendJson(res, 403, { error: 'not allowed to answer this question' });
    const ok = tm.answerQuestion(answerMatch[1], answer, me.email);
    return sendJson(res, ok ? 200 : 409, ok ? { ok: true } : { error: 'already answered or not found' });
  }

  // Dismiss a pending question without answering it (the inbox "dismiss" on a question card). Cancels
  // the question — it leaves "Needs you" and a still-live agent's blocking `ask` unblocks. Same
  // visibility gate as answering.
  const cancelQMatch = p.match(/^\/api\/questions\/([\w-]+)\/cancel$/);
  if (method === 'POST' && cancelQMatch) {
    if (!tm.canViewQuestion(cancelQMatch[1], me)) return sendJson(res, 403, { error: 'not allowed to dismiss this question' });
    const ok = tm.cancelQuestion(cancelQMatch[1], me.email);
    return sendJson(res, ok ? 200 : 409, ok ? { ok: true } : { error: 'already resolved or not found' });
  }

  // ── memory (console: browse / curate an agent's persistent memory) ───────────
  if (method === 'GET' && p === '/api/memory/health') return sendJson(res, 200, await os.memory.health());
  // The learning-system Overview: pipeline counts + a recent learning-activity feed. Owner/admin —
  // it spans the whole fleet (all agents), like the audit/dreaming surfaces.
  if (method === 'GET' && p === '/api/memory/overview') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const one = (sql: string, ...args: unknown[]) => Number(os.db.prepare(sql).get<{ n: number }>(...args)?.n ?? 0);
    const counts = {
      memories: one('SELECT count(*) AS n FROM memories WHERE tenant = ?', os.tenant),
      episodes: one("SELECT count(*) AS n FROM memories WHERE tenant = ? AND tags LIKE '%\"episode\"%'", os.tenant),
      lessons: one("SELECT count(*) AS n FROM memories WHERE tenant = ? AND tags LIKE '%\"lesson\"%'", os.tenant),
      shared: one("SELECT count(*) AS n FROM memories WHERE tenant = ? AND scope = 'tenant'", os.tenant),
      kbPages: one('SELECT count(*) AS n FROM kb_pages WHERE tenant = ?', os.tenant),
    };
    const rows = os.db
      .prepare(
        "SELECT ts, run_id, type, principal, data FROM audit_events WHERE tenant = ? " +
          "AND type IN ('episode.stored','lesson.stored','learning.dreamed','learning.consolidated') " +
          'ORDER BY ts DESC, id DESC LIMIT 30',
      )
      .all<{ ts: number; run_id: string; type: string; principal: string | null; data: string }>(os.tenant);
    const activity = rows.map((r) => ({ ts: r.ts, runId: r.run_id, type: r.type, principal: r.principal ?? undefined, data: safeJson(r.data) }));
    return sendJson(res, 200, { counts, activity });
  }
  if (method === 'GET' && p === '/api/memory') {
    const agent = url.searchParams.get('agent') || '';
    if (!agent) return sendJson(res, 400, { error: 'agent is required' });
    if (!os.team.canRun(me, agent)) return sendJson(res, 403, { error: `you are not assigned to "${agent}"` });
    const limit = Number(url.searchParams.get('limit')) || 20;
    const sp = url.searchParams.get('scope');
    const scope = sp === 'agent' || sp === 'tenant' ? sp : 'all'; // filter: This agent / Shared / All
    const memories = await os.memory.recall({ tenant: os.tenant, agentId: agent, query: url.searchParams.get('q') || '', limit, scope });
    return sendJson(res, 200, { memories });
  }
  if (method === 'POST' && p === '/api/memory') {
    const b = await readBody(req);
    const agent = String(b.agent || '').trim();
    if (!agent || !b.content) return sendJson(res, 400, { error: 'agent and content are required' });
    if (!os.team.canRun(me, agent)) return sendJson(res, 403, { error: `you are not assigned to "${agent}"` });
    const rec = await os.memory.store({
      tenant: os.tenant,
      agentId: agent,
      content: String(b.content),
      tags: Array.isArray(b.tags) ? b.tags.map(String) : undefined,
      type: typeof b.type === 'string' ? (b.type as MemoryType) : undefined,
      importance: typeof b.importance === 'number' ? b.importance : undefined,
      scope: b.shared === true || b.scope === 'tenant' ? 'tenant' : 'agent',
    });
    return sendJson(res, 200, { ok: true, id: rec.id, scope: rec.scope });
  }
  const memId = p.match(/^\/api\/memory\/([\w-]+)$/);
  if (memId && method === 'PATCH') {
    const b = await readBody(req);
    const agent = String(b.agent || '').trim();
    if (!agent) return sendJson(res, 400, { error: 'agent is required' });
    if (!os.team.canRun(me, agent)) return sendJson(res, 403, { error: `you are not assigned to "${agent}"` });
    // owner/admin curate ANY memory (incl. another agent's shared); members only their assigned agent's own.
    const rec = await os.memory.update({
      tenant: os.tenant,
      agentId: agent,
      id: memId[1],
      content: b.content !== undefined ? String(b.content) : undefined,
      tags: Array.isArray(b.tags) ? b.tags.map(String) : undefined,
      type: typeof b.type === 'string' ? (b.type as MemoryType) : undefined,
      importance: typeof b.importance === 'number' ? b.importance : undefined,
      admin: isAdmin(me),
    });
    return sendJson(res, rec ? 200 : 404, rec ? { ok: true, memory: rec } : { error: 'memory not found' });
  }
  if (memId && method === 'DELETE') {
    const agent = url.searchParams.get('agent') || '';
    if (!agent) return sendJson(res, 400, { error: 'agent is required' });
    if (!os.team.canRun(me, agent)) return sendJson(res, 403, { error: `you are not assigned to "${agent}"` });
    const ok = await os.memory.delete({ tenant: os.tenant, agentId: agent, id: memId[1], admin: isAdmin(me) });
    return sendJson(res, ok ? 200 : 404, { ok });
  }

  // ── knowledge base, console (the shared company wiki — readable by any member; writes audited) ──
  if (method === 'GET' && p === '/api/kb') {
    const pages = os.kb.search({ tenant: os.tenant, query: url.searchParams.get('q') || '', section: url.searchParams.get('section') || undefined, limit: 200 });
    return sendJson(res, 200, { pages, sections: os.kb.sections(os.tenant), enabled: os.kb.enabled });
  }
  const kbId = p.match(/^\/api\/kb\/page\/([\w-]+)$/);
  const kbHist = p.match(/^\/api\/kb\/page\/([\w-]+)\/history$/);
  const kbRevert = p.match(/^\/api\/kb\/page\/([\w-]+)\/revert$/);
  if (kbId && method === 'GET') {
    const page = os.kb.get(kbId[1]);
    return sendJson(res, page ? 200 : 404, page ? { page } : { error: 'page not found' });
  }
  if (kbHist && method === 'GET') {
    return sendJson(res, 200, { revisions: os.kb.history(kbHist[1]) });
  }
  if (method === 'POST' && p === '/api/kb/page') {
    const b = await readBody(req);
    if (!b.section || !b.slug || b.body === undefined) return sendJson(res, 400, { error: 'section, slug and body are required' });
    try {
      const page = os.kb.write({ tenant: os.tenant, section: String(b.section), slug: String(b.slug), title: typeof b.title === 'string' ? b.title : undefined, body: String(b.body), tags: Array.isArray(b.tags) ? b.tags.map(String) : undefined, summary: typeof b.summary === 'string' ? b.summary : undefined, author: me.id });
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'kb.written', data: { id: page.id, section: page.section, slug: page.slug, rev: page.rev } });
      return sendJson(res, 200, { ok: true, page });
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  if (kbId && method === 'PATCH') {
    const b = await readBody(req);
    const cur = os.kb.get(kbId[1]);
    if (!cur) return sendJson(res, 404, { error: 'page not found' });
    const page = os.kb.write({ tenant: os.tenant, section: cur.section, slug: cur.slug, title: typeof b.title === 'string' ? b.title : cur.title, body: b.body !== undefined ? String(b.body) : cur.body, tags: Array.isArray(b.tags) ? b.tags.map(String) : cur.tags, summary: typeof b.summary === 'string' ? b.summary : undefined, author: me.id });
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'kb.written', data: { id: page.id, rev: page.rev } });
    return sendJson(res, 200, { ok: true, page });
  }
  if (kbRevert && method === 'POST') {
    const b = await readBody(req);
    const page = os.kb.revert(kbRevert[1], Number(b.rev), me.id);
    if (!page) return sendJson(res, 404, { error: 'page or revision not found' });
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'kb.reverted', data: { id: page.id, toRev: Number(b.rev), rev: page.rev } });
    return sendJson(res, 200, { ok: true, page });
  }
  if (kbId && method === 'DELETE') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const ok = os.kb.remove(kbId[1]);
    if (ok) os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'kb.deleted', data: { id: kbId[1] } });
    return sendJson(res, ok ? 200 : 404, { ok });
  }

  // ── Tasks (member console) ───────────────────────────────────────────────────
  // Tenant-wide board: reads open to any member (like KB); writes/claims open to any member; dispatch
  // follows canRun on the assignee agent (spawning a session is a run); delete is owner/admin.
  const taskId = p.match(/^\/api\/tasks\/([\w-]+)$/);
  const taskComment = p.match(/^\/api\/tasks\/([\w-]+)\/comment$/);
  const taskMessages = p.match(/^\/api\/tasks\/([\w-]+)\/messages$/);
  const taskRead = p.match(/^\/api\/tasks\/([\w-]+)\/read$/);
  const taskDeliver = p.match(/^\/api\/tasks\/([\w-]+)\/deliver$/);
  const taskMention = p.match(/^\/api\/tasks\/mention\/([\w-]+)$/);
  const taskDispatch = p.match(/^\/api\/tasks\/([\w-]+)\/dispatch$/);
  const taskPrs = p.match(/^\/api\/tasks\/([\w-]+)\/prs$/);
  const taskMergePr = p.match(/^\/api\/tasks\/([\w-]+)\/merge-pr$/);
  const taskAttachments = p.match(/^\/api\/tasks\/([\w-]+)\/attachments$/);
  const taskAttachmentRaw = p.match(/^\/api\/tasks\/[\w-]+\/attachments\/([\w-]+)\/raw$/);
  const taskAttachment = p.match(/^\/api\/tasks\/[\w-]+\/attachments\/([\w-]+)$/);
  if (method === 'GET' && p === '/api/tasks') {
    // Three loads: `?archived=1` → the cleanup archive; a search or a status filter → the ranked/filtered
    // list as before; otherwise the BOARD — every open task plus what closed in the last 14 days. The old
    // default (first 500 rows in status order) silently cut open work off on any tenant past 500 tasks.
    const q = url.searchParams.get('q') || undefined;
    const st = (url.searchParams.get('status') as TaskStatus) || undefined;
    const tasks = url.searchParams.get('archived') === '1'
      ? os.tasks.archived(os.tenant)
      : q || st
        ? os.tasks.list({ tenant: os.tenant, status: st, query: q, limit: 500 })
        : os.tasks.board(os.tenant, { closedSince: Date.now() - 14 * 86_400_000 });
    // PAYLOAD: `body` is CLIPPED here for the same reason as the sessions list above — measured on the
    // globex tenant (471 tasks) it was 887 KB of a 1.27 MB response, and NO list-level view renders it
    // (the board shows title/labels; the description tab reads `detail.task.body` from GET /api/tasks/:id,
    // which still returns the full text). Search is server-side (`?q=`), so the client needs no haystack.
    const slim = tasks.map((t) => (t.body ? { ...t, body: clipText(t.body, LIST_CLIP) } : t));
    // Per-task PR rollups for the board cards — "did this one ship anything, and did it land?" without
    // opening it. TWO extra queries for the whole board (the refs are parsed from rows pre-filtered in
    // SQL; the states come from the `github_prs` cache), and NO GitHub calls: refreshing 500 cards on a
    // page load would burn the rate limit to render a number. `prCounts` is parsed BEFORE the body clip
    // above would matter — `tasks`, not `slim`, so a link past the clip point still counts.
    const prCounts = new PrCache(os.db, os.tenant).summaries(taskPrRefsBulk(os.db, tasks));
    return sendJson(res, 200, { tasks: slim, counts: os.tasks.counts(os.tenant), archivedCount: os.tasks.archivedCount(os.tenant), prCounts, agents: terminalAgents(os).map((a) => a.id), discussions: tm.taskDiscussionSummaries(me, slim.map((t) => t.id), LIST_CLIP), workers: tm.taskWorkers() });
  }
  // Board cleanup (src/edge/task-hygiene.ts): what the next pass would do (`GET`, a dry run) and run it
  // now (`POST`). Owner/admin — it rewrites many rows at once, even if every one is restorable.
  if (p === '/api/tasks/hygiene' && (method === 'GET' || method === 'POST')) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    if (method === 'GET') {
      const plan = planTaskHygiene(os);
      const by = (r: string) => plan.archive.filter((i) => i.rule === r).length;
      return sendJson(res, 200, {
        normalize: plan.normalize,
        archive: { proposal: by('proposal'), stale: by('stale'), orphan: by('orphan'), sample: plan.archive.slice(0, 25) },
        settle: { todo: plan.settle.filter((i) => i.to === 'todo').length, blocked: plan.settle.filter((i) => i.to === 'blocked').length, sample: plan.settle.slice(0, 25) },
      });
    }
    const r = applyTaskHygiene(os, { syncProposalCard: (id) => tm.syncTaskProposalCards(id) }, Date.now(), me.email);
    return sendJson(res, 200, { ok: true, ...r });
  }
  const taskRestore = p.match(/^\/api\/tasks\/([\w-]+)\/restore$/);
  if (taskRestore && method === 'POST') {
    const t = os.tasks.restore(taskRestore[1], me.id);
    if (!t) return sendJson(res, 404, { error: 'not an archived task' });
    if (t.status === 'proposed') tm.syncTaskProposalCards(t.id);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'task.restored', data: { id: t.id, status: t.status } });
    return sendJson(res, 200, { ok: true, task: t });
  }
  if (taskId && method === 'GET') {
    const found = os.tasks.withEvents(taskId[1]);
    if (!found) return sendJson(res, 404, { error: 'task not found' });
    return sendJson(res, 200, {
      ...found, attachments: os.tasks.attachments(found.task.id), dependents: os.tasks.dependents(found.task.id), children: os.tasks.children(found.task.id),
      // Every session that worked this task, not just `lastSessionId` — the retries and crashes that
      // preceded the current run are part of the task's story. Same tenant-wide read as the rest of the
      // detail payload; ATTACHING to any of those sessions is still gated by the terminal's own authz.
      runs: tm.taskRuns(found.task.id),
      // The PRs this task's own text references, with any CACHED GitHub status — parsed, never declared
      // (src/edge/task-prs.ts). Offline and cheap, so the sidebar paints the list immediately; the live
      // open/merged/closed refresh is the separate GET …/prs the console calls straight after.
      prs: new PrCache(os.db, os.tenant).hydrate(taskPrRefs(os.db, found.task.id, found.task)),
      discussion: tm.discussionTimeline(found.task.id), unread: tm.discussionUnread(found.task.id, me),
      choices: tm.taskMentionChoices(found.task.id),
      // Why a BLOCKED task stopped, and the choices its ask offered — the same derivation the Inbox card
      // uses (the question the run put to a person beats its last progress comment), so the task room can
      // carry the unblock itself instead of sending the human to the Inbox or a status dropdown.
      ...(found.task.status === 'blocked' ? { block: taskBlock(os, tm, found.task) } : {}),
    });
  }
  // The same PR list, but with the stale entries re-fetched from GitHub first (`?refresh=1` forces the
  // lot). Tokens are tried member-first — a member's linked account can see repos the company App isn't
  // installed on, and vice versa — and with neither configured this degrades to the parsed links alone.
  // Merge the PR a blocked task's agent is WAITING on (its open `wait_for({ pr })`), as the clicking
  // member — their own linked GitHub token, never the bot: a merge is the human's decision and GitHub
  // should say so. The card offered only Unblock / Unblock & run, which merge nothing; a member typing
  // "merge" into the note was asking for exactly this. The wait is nudged to re-check now, so the agent
  // resumes on its own plan (`then`) within a scheduler tick instead of up to ten minutes later.
  if (taskMergePr && method === 'POST') {
    const task = os.tasks.get(taskMergePr[1]);
    if (!task) return sendJson(res, 404, { error: 'task not found' });
    const agentId = (task.assignee || '').startsWith('agent:') ? task.assignee!.slice('agent:'.length) : '';
    if (!isAdmin(me) && task.owner !== me.id && !(agentId && os.team.canRun(me, agentId))) {
      return sendJson(res, 403, { error: 'only the task owner, someone who can run its agent, or an admin can merge for it' });
    }
    const b = await readBody(req);
    const wait = tm.taskOpenWaits([task.id])[task.id];
    if (!wait || wait.kind !== 'pr' || (b.waitId && b.waitId !== wait.id)) return sendJson(res, 409, { error: 'this task is no longer waiting on a pull request' });
    const ref = /^([\w.-]+)\/([\w.-]+)#(\d+)$/.exec(wait.target);
    if (!ref) return sendJson(res, 400, { error: 'unreadable pull request reference' });
    const gh = new GithubIdentity(os);
    const mine = await gh.ensureFresh(me.id).catch(() => undefined);
    if (!mine?.token || gh.isExpired(mine)) {
      return sendJson(res, 412, { error: 'link your GitHub account (Settings → Profile) to merge from here — or open the PR and merge it there', url: wait.url });
    }
    const out = await mergePullRequest(mine.token, ref[1], ref[2], Number(ref[3]));
    if ('error' in out) {
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'github.pr.merge_failed', data: { task: task.id, pr: wait.target, error: out.error, status: out.status } });
      return sendJson(res, 422, { error: `GitHub refused the merge: ${out.error}`, url: wait.url });
    }
    os.db.prepare("UPDATE agent_waits SET next_check_at = ? WHERE id = ? AND status = 'waiting'").run(Date.now(), wait.id);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'github.pr.merged', data: { task: task.id, pr: wait.target, sha: out.sha, method: out.method, login: mine.login, via: 'inbox' } });
    return sendJson(res, 200, { ok: true, pr: wait.target, method: out.method, url: wait.url });
  }
  if (taskPrs && method === 'GET') {
    const task = os.tasks.get(taskPrs[1]);
    if (!task) return sendJson(res, 404, { error: 'task not found' });
    const cache = new PrCache(os.db, os.tenant);
    const refs = taskPrRefs(os.db, task.id, task);
    let prs = cache.hydrate(refs);
    const stale = cache.stale(prs, url.searchParams.get('refresh') === '1');
    if (stale.length) {
      const gh = new GithubIdentity(os);
      const tokens: PrToken[] = [];
      const mine = await gh.ensureFresh(me.id).catch(() => undefined);
      if (mine?.token && !gh.isExpired(mine)) tokens.push({ token: mine.token, kind: 'member' });
      const bot = await gh.ensureBotToken().catch(() => undefined);
      if (bot?.token) tokens.push({ token: bot.token, kind: 'bot' });
      await cache.refresh(stale, tokens);
      prs = cache.hydrate(refs);
    }
    return sendJson(res, 200, { prs, summary: prSummary(prs) });
  }
  // Resolve a non-owner-agent mention choice: 'answer' (quick out-of-band answer), 'session' (start a
  // governed session on the task), or 'dismiss'. Any member (like a task edit).
  if (taskMention && method === 'POST') {
    const b = await readBody(req);
    const action = String(b.action || '');
    const c = tm.getMentionChoice(taskMention[1]);
    if (!c || c.status !== 'open') return sendJson(res, 404, { error: 'choice not found or already resolved' });
    if (action === 'answer') {
      autos.quickAnswer(c.taskId, c.agentId, c.message, me.id);
      tm.closeMentionChoice(taskMention[1], 'answered');
    } else if (action === 'session') {
      autos.continueTaskThread(c.taskId, me.name || me.email, c.message, c.agentId, me.id);
      tm.closeMentionChoice(taskMention[1], 'answered');
    } else if (action === 'dismiss') {
      tm.closeMentionChoice(taskMention[1], 'rejected');
    } else return sendJson(res, 400, { error: 'unknown action' });
    os.audit.append({ ts: Date.now(), runId: `task:${c.taskId}`, tenant: os.tenant, principal: me.email, type: 'task.mention.resolved', data: { agent: c.agentId, action } });
    return sendJson(res, 200, { ok: true });
  }
  // Post a message into a task's Discussion (any member). Parses @mentions → an @member gets an addressed
  // Inbox card + DM, an @agent is resumed/spawned on the task. Quiet otherwise (not in the Inbox feed).
  if (taskMessages && method === 'POST') {
    const b = await readBody(req);
    const message = String(b.body || b.message || '').trim();
    if (!message) return sendJson(res, 400, { error: 'a message is required' });
    const out = autos.postTaskDiscussion({ taskId: taskMessages[1], author: me.id, body: message, runAs: me.id });
    if (!out.ok) return sendJson(res, 404, { error: out.error });
    return sendJson(res, 200, { ok: true, entry: out.entry, mentioned: out.mentionedMembers, agents: out.agentRuns, delivery: out.delivery });
  }
  // Deliver an ALREADY-POSTED discussion message into one specific live run — the answer to the `choose`
  // reply above, when a task had more than one live run and the human picked which one they meant. Posts
  // nothing new (the message is already on the record); it only routes it.
  if (taskDeliver && method === 'POST') {
    const b = await readBody(req);
    const sessionId = String(b.sessionId || '').trim();
    const message = String(b.body || b.message || '').trim();
    if (!os.tasks.get(taskDeliver[1])) return sendJson(res, 404, { error: 'task not found' });
    if (!sessionId || !message) return sendJson(res, 400, { error: 'sessionId and body are required' });
    const label = me.name || me.email;
    return sendJson(res, 200, { ok: true, delivery: autos.deliverDiscussionToRun(taskDeliver[1], message, label, me.id, sessionId) });
  }
  // Mark a task's Discussion read for this member (clears its unread badge).
  if (taskRead && method === 'POST') {
    if (!os.tasks.get(taskRead[1])) return sendJson(res, 404, { error: 'task not found' });
    tm.markDiscussionRead(taskRead[1], me);
    return sendJson(res, 200, { ok: true });
  }
  // Upload a file onto a task (raw bytes in the body; original name in ?name=). Any member, like a task edit.
  if (taskAttachments && method === 'POST') {
    if (!os.tasks.get(taskAttachments[1])) return sendJson(res, 404, { error: 'task not found' });
    const name = url.searchParams.get('name') || '';
    if (!name.trim()) return sendJson(res, 400, { error: 'a file name (?name=) is required' });
    const buf = await readRawBuffer(req);
    if (buf.length === 0) return sendJson(res, 400, { error: 'empty upload' });
    const out = os.tasks.attachBytes({ taskId: taskAttachments[1], filename: name, bytes: buf, uploadedBy: me.id });
    if (!out.ok) return sendJson(res, 400, { error: out.error });
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'task.attached', data: { taskId: taskAttachments[1], id: out.attachment.id, filename: out.attachment.filename, bytes: out.attachment.bytes } });
    return sendJson(res, 200, { ok: true, attachment: out.attachment });
  }
  // Stream an attachment's bytes (inline; browser previews images/pdf, downloads the rest). Any member.
  if (taskAttachmentRaw && method === 'GET') {
    const resolved = os.tasks.readAttachment(taskAttachmentRaw[1]);
    if (!resolved) return sendJson(res, 404, { error: 'attachment not found' });
    const st = fs.statSync(resolved.absPath);
    const stream = fs.createReadStream(resolved.absPath);
    stream.on('error', () => { if (!res.headersSent) sendJson(res, 500, { error: 'read failed' }); else res.end(); });
    res.writeHead(200, {
      'content-type': resolved.mime,
      'content-length': String(st.size),
      'content-disposition': `inline; filename="${resolved.filename.replace(/"/g, '')}"`,
    });
    stream.pipe(res);
    return;
  }
  // Remove an attachment. Any member (like a task edit); the removal is logged on the task timeline.
  if (taskAttachment && method === 'DELETE') {
    const ok = os.tasks.removeAttachment(taskAttachment[1], me.id);
    if (ok) os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'task.attachment.removed', data: { id: taskAttachment[1] } });
    return sendJson(res, ok ? 200 : 404, { ok });
  }
  // Accept or dismiss agent-proposed tasks — the Inbox card's buttons and the board's proposals strip.
  // `ids` names tasks; `messageId` means "every task on that card" (accept all / dismiss all). Each task is
  // gated on its own (mayDecideProposal); a task someone already decided is skipped, not an error, since
  // two reviewers clicking the same card is the normal race here.
  if (method === 'POST' && p === '/api/tasks/proposals/decide') {
    const b = await readBody(req);
    const action = String(b.action || '');
    if (action !== 'accept' && action !== 'dismiss' && action !== 'assign' && action !== 'start') return sendJson(res, 400, { error: 'action must be accept, dismiss, assign or start' });
    // `start` sets when each task should begin ({ id: epoch ms | null }), and like `assign` decides nothing:
    // the task stays proposed until it is accepted, which is what schedules it.
    const starts = action === 'start' && b.starts && typeof b.starts === 'object' ? b.starts as Record<string, unknown> : {};
    if (action === 'start') {
      const bad = Object.values(starts).some((v) => v !== null && !(typeof v === 'number' && Number.isFinite(v) && v > Date.now()));
      if (bad || !Object.keys(starts).length) return sendJson(res, 400, { error: 'pick a start date in the future' });
    }
    const ids: string[] = typeof b.messageId === 'string' && b.messageId
      ? (tm.taskProposalCardTasks(b.messageId) ?? [])
      : action === 'start' ? Object.keys(starts) : Array.isArray(b.ids) ? b.ids.map(String) : [];
    if (!ids.length) return sendJson(res, 400, { error: 'no tasks named' });
    // The reviewer can re-point a proposal at the right person/agent from the card itself. `assign` ONLY
    // re-points: the task stays proposed and the card stays up, so the reviewer can still Accept or
    // Accept & run with the new pick (v0.488.0 — it used to accept in the same click, which made the card
    // vanish before "Accept & run" could be pressed). The board's task panel keeps assign-accepts.
    const hasAssignee = 'assignee' in b;
    const assignee = hasAssignee ? (typeof b.assignee === 'string' && b.assignee ? b.assignee : null) : undefined;
    if (action === 'assign' && !hasAssignee) return sendJson(res, 400, { error: 'assign needs an assignee (or null to clear it)' });
    if (assignee) {
      const known = assignee.startsWith('agent:') ? os.agents.has(assignee.slice('agent:'.length)) : !!os.team.getMember(assignee);
      if (!known) return sendJson(res, 400, { error: `no such agent or member: ${assignee}` });
    }
    // "Accept & run": accepting is also the go-ahead to dispatch it now. Only an agent can be dispatched,
    // and only by someone allowed to run that agent — the same gate as the board's Run button.
    const run = action === 'accept' && b.run === true;
    const decided: string[] = [];
    const reassigned: string[] = [];
    const scheduled: string[] = [];
    const dispatched: Array<{ id: string; sessionId?: string; error?: string }> = [];
    let denied = 0;
    for (const id of ids) {
      const t = os.tasks.get(id);
      if (!t || t.status !== 'proposed') continue;
      if (!mayDecideProposal(me, t)) { denied++; continue; }
      if (action === 'start') {
        if (!(id in starts)) continue;
        os.tasks.update(id, { startAt: starts[id] as number | null, by: me.id });
        os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'task.proposal.start_set', data: { id, startAt: starts[id] } });
        reassigned.push(id);
        continue; // still proposed — not a decision
      }
      if (hasAssignee && (t.assignee ?? null) !== assignee) {
        os.tasks.update(id, { assignee, by: me.id });
        os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'task.proposal.reassigned', data: { id, from: t.assignee ?? null, to: assignee } });
      }
      if (action === 'assign') { reassigned.push(id); continue; } // still proposed — not a decision
      const now = os.tasks.get(id);
      const target = now?.assignee ?? now?.suggestedAssignee ?? ''; // accepting adopts the agent's suggestion
      const agentId = target.startsWith('agent:') ? target.slice('agent:'.length) : '';
      if (run && !agentId) { dispatched.push({ id, error: 'assign an agent to run it' }); continue; }
      if (run && !os.team.canRun(me, agentId)) { dispatched.push({ id, error: `you are not assigned to run "${agentId}"` }); continue; }
      // Accepting agent work with a start date ahead is the go-ahead to run it then — so it needs the same
      // right to run that agent as running it now does.
      const schedule = action === 'accept' && !run && !!agentId && !!now?.startAt && now.startAt > Date.now();
      if (schedule && !os.team.canRun(me, agentId)) { dispatched.push({ id, error: `you are not assigned to run "${agentId}" — clear the start date to add it to the board instead` }); continue; }
      if (!os.tasks.decideProposal(id, action === 'accept', me.id, { schedule })) continue;
      decided.push(id);
      if (schedule) scheduled.push(id);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: action === 'accept' ? 'task.proposal.accepted' : 'task.proposal.dismissed', data: { id, title: t.title, by: t.createdBy, ...(run ? { run: true } : {}), ...(schedule ? { startAt: now!.startAt } : {}) } });
      if (run) {
        const r = autos.dispatchTask(id, { guard: false, by: me.email }); // explicit human action, like the board's Run
        dispatched.push(r.ok ? { id, sessionId: r.sessionId } : { id, error: r.reason });
      }
    }
    if (!decided.length && !reassigned.length && denied) return sendJson(res, 403, { error: 'only the person this run acted for, or an owner/admin, can decide these proposals' });
    const failed = dispatched.find((d) => d.error);
    return sendJson(res, 200, { ok: true, decided, ...(action === 'assign' || action === 'start' ? { reassigned } : {}), ...(scheduled.length ? { scheduled } : {}), denied, ...(run ? { dispatched } : {}), ...(failed ? { error: failed.error } : {}) });
  }
  if (method === 'POST' && p === '/api/tasks') {
    const b = await readBody(req);
    const title = String(b.title || '').trim();
    if (!title) return sendJson(res, 400, { error: 'title is required' });
    // An agent task with a start date ahead IS a scheduled run — see the PATCH route.
    const startAt = typeof b.startAt === 'number' && Number.isFinite(b.startAt) ? b.startAt : undefined;
    const startAgent = startAt && startAt > Date.now() && typeof b.assignee === 'string' && b.assignee.startsWith('agent:') ? b.assignee.slice('agent:'.length) : '';
    if (startAgent && !os.team.canRun(me, startAgent)) return sendJson(res, 403, { error: `you are not assigned to run "${startAgent}"` });
    try {
      const task = os.tasks.create({
        tenant: os.tenant, title, body: b.body !== undefined ? String(b.body) : '',
        assignee: typeof b.assignee === 'string' && b.assignee ? b.assignee : undefined,
        // owner = the member the dispatched session runs AS (run_as). Default to the creator, so a
        // human-filed task dispatches as them (human passthrough) AND its session stays visible to them
        // (the run_as visibility rule) — not only to owner/admin.
        owner: typeof b.owner === 'string' && b.owner ? b.owner : me.id,
        priority: typeof b.priority === 'number' ? b.priority : undefined,
        labels: Array.isArray(b.labels) ? b.labels.map(String) : undefined,
        parentId: typeof b.parentId === 'string' ? b.parentId : undefined,
        mode: b.mode === 'interactive' ? 'interactive' : 'headless',
        autoDispatch: b.autoDispatch === true || !!startAgent,
        goalId: typeof b.goalId === 'string' && b.goalId ? b.goalId : undefined,
        betId: typeof b.betId === 'string' && b.betId ? b.betId : undefined,
        criteria: typeof b.criteria === 'string' && b.criteria ? b.criteria : undefined,
        dependsOn: Array.isArray(b.dependsOn) ? b.dependsOn.map(String) : undefined,
        startAt,
        dueAt: typeof b.dueAt === 'number' && Number.isFinite(b.dueAt) ? b.dueAt : undefined,
        createdBy: me.id,
      });
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'task.created', data: { id: task.id, title: task.title, assignee: task.assignee ?? null } });
      // Immediate dispatch when it's an auto-dispatch task assigned to an agent (§3.3 trigger 2) — the
      // tick would pick it up anyway; kicking it now is snappier. Guarded (won't double-fire).
      if (task.autoDispatch && (task.assignee || '').startsWith('agent:')) autos.dispatchTask(task.id, { guard: true, by: me.email });
      return sendJson(res, 200, { ok: true, task: os.tasks.get(task.id) });
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  if (taskId && method === 'PATCH') {
    const b = await readBody(req);
    // Moving a task OUT of `proposed` is accepting/dismissing it — the same gate as the Inbox buttons.
    // And nothing is ever moved INTO it: `proposed` means an agent filed it, which a human edit can't make true.
    // Assigning someone to a proposal (with no status in the same edit) IS accepting it: picking who works
    // it is the reviewer saying it is work. So it moves to `todo` under the same gate as the accept button.
    const prior = os.tasks.get(taskId[1]);
    const acceptByAssign = !!prior && prior.status === 'proposed' && b.status === undefined
      && typeof b.assignee === 'string' && !!b.assignee;
    const status = acceptByAssign ? 'todo' : typeof b.status === 'string' ? (b.status as TaskStatus) : undefined;
    const cur = status !== undefined ? prior : undefined;
    if (cur && status === 'proposed' && cur.status !== 'proposed') return sendJson(res, 400, { error: 'a task can only be proposed by the agent that files it' });
    if (cur && cur.status === 'proposed' && status !== 'proposed' && !mayDecideProposal(me, cur)) {
      return sendJson(res, 403, { error: 'only the person this run acted for, or an owner/admin, can accept or dismiss this proposal' });
    }
    // For a person, "an agent has it" + "it starts on a date" means the agent starts it on that date. So any
    // edit that completes the pair (the date, the assignee, or accepting a proposal that has both) schedules it.
    const accepting = prior?.status === 'proposed' && status !== undefined && status !== 'proposed' && status !== 'cancelled';
    const open = !!prior && (accepting || prior.status === 'todo' || prior.status === 'blocked') && status !== 'cancelled' && status !== 'done';
    const nextStart = b.startAt === null ? undefined : typeof b.startAt === 'number' ? b.startAt : prior?.startAt;
    const nextWho = b.assignee === null ? '' : typeof b.assignee === 'string' ? b.assignee : prior?.assignee ?? (accepting ? prior?.suggestedAssignee : undefined) ?? '';
    const schedules = open && !!nextStart && nextStart > Date.now() && nextWho.startsWith('agent:')
      && (accepting || b.startAt !== undefined || b.assignee !== undefined);
    if (schedules && !os.team.canRun(me, nextWho.slice('agent:'.length))) {
      return sendJson(res, 403, { error: `you are not assigned to run "${nextWho.slice('agent:'.length)}", so you can't schedule it` });
    }
    const task = os.tasks.update(taskId[1], {
      title: typeof b.title === 'string' ? b.title : undefined,
      body: typeof b.body === 'string' ? b.body : undefined,
      status,
      assignee: b.assignee === null ? null : (typeof b.assignee === 'string' ? b.assignee : undefined),
      priority: typeof b.priority === 'number' ? b.priority : undefined,
      labels: Array.isArray(b.labels) ? b.labels.map(String) : undefined,
      mode: b.mode === 'headless' || b.mode === 'interactive' ? b.mode : undefined,
      goalId: b.goalId === null ? null : (typeof b.goalId === 'string' ? b.goalId : undefined),
      betId: b.betId === null ? null : (typeof b.betId === 'string' && b.betId ? b.betId : undefined),
      criteria: b.criteria === null ? null : (typeof b.criteria === 'string' ? b.criteria : undefined),
      dependsOn: Array.isArray(b.dependsOn) ? b.dependsOn.map(String) : undefined,
      startAt: b.startAt === null ? null : (typeof b.startAt === 'number' && Number.isFinite(b.startAt) ? b.startAt : undefined),
      autoDispatch: schedules ? true : undefined,
      dueAt: b.dueAt === null ? null : (typeof b.dueAt === 'number' && Number.isFinite(b.dueAt) ? b.dueAt : undefined),
      note: typeof b.note === 'string' ? b.note : undefined,
      by: me.id,
    });
    if (!task) return sendJson(res, 404, { error: 'task not found' });
    if (cur?.status === 'proposed' && task.status !== 'proposed') {
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: task.status === 'cancelled' ? 'task.proposal.dismissed' : 'task.proposal.accepted', data: { id: task.id, title: task.title, by: cur.createdBy, ...(acceptByAssign ? { via: 'assign', assignee: task.assignee } : {}) } });
    }
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: task.status === 'done' ? 'task.completed' : 'task.updated', data: { id: task.id, status: task.status } });
    chatBus.emit('changed', os); // a task's card in a conversation is live — redraw it for everyone watching
    return sendJson(res, 200, { ok: true, task });
  }
  if (taskComment && method === 'POST') {
    const b = await readBody(req);
    const note = String(b.body || '').trim();
    if (!note) return sendJson(res, 400, { error: 'a comment body is required' });
    const task = os.tasks.update(taskComment[1], { note, by: me.id });
    if (!task) return sendJson(res, 404, { error: 'task not found' });
    return sendJson(res, 200, { ok: true, task });
  }
  if (taskDispatch && method === 'POST') {
    const task = os.tasks.get(taskDispatch[1]);
    if (!task) return sendJson(res, 404, { error: 'task not found' });
    const agentId = (task.assignee || '').startsWith('agent:') ? task.assignee!.slice('agent:'.length) : '';
    if (!agentId) return sendJson(res, 400, { error: 'assign an agent before dispatching' });
    if (!os.team.canRun(me, agentId)) return sendJson(res, 403, { error: `you are not assigned to run "${agentId}"` });
    // `answer` — what the human said to unblock it, handed to the run IN ITS PROMPT. A resumed run is told
    // only "continue where you left off"; without this the reply sits in the discussion until the agent
    // thinks to call task_get, and a run that doesn't re-raises the very block it was just answered on.
    const answer = String(((await readBody(req)) as { answer?: unknown }).answer ?? '').trim().slice(0, 4000);
    const extra = answer
      ? `${DISCUSSION_PREFIX} ${me.name || me.email}: ${answer}\n\nThat is the reply to what you were blocked on — act on it rather than asking again.`
      : undefined;
    const r = autos.dispatchTask(task.id, { guard: false, by: me.email, ...(extra ? { extra } : {}) }); // explicit human action — un-parks `blocked`
    // Refused because a run is already live (a second click, or the run that raised the block is still up):
    // hand back THAT session so the console can offer "open it" instead of a dead-end error.
    const live = r.ok ? undefined : tm.liveTaskRuns([task.id])[task.id];
    return sendJson(res, r.ok ? 200 : 409, r.ok ? { ok: true, sessionId: r.sessionId } : { ok: false, error: r.reason, ...(live ? { live: true, sessionId: live.sessionId } : {}) });
  }
  // Delete. Owner/admin may remove any task; ANY member may remove a DRAFT of their own — a task they
  // filed that has never been dispatched and no session has ever touched (`isDraftTask`). A never-run
  // task is a note the author wrote and nobody acted on: there is no run history to erase, no cost
  // attributed, nothing another person is waiting on. Needing an admin to bin your own typo'd task is
  // the kind of friction that leaves the board full of dead drafts nobody dares clear.
  if (taskId && method === 'DELETE') {
    const doomed = os.tasks.get(taskId[1]);
    if (!doomed) return sendJson(res, 404, { ok: false });
    const draft = isDraftTask(doomed, tm.taskRuns(doomed.id).length);
    const mine = doomed.createdBy === me.id || doomed.owner === me.id;
    if (!isAdmin(me) && !(draft && mine)) {
      return sendJson(res, 403, { error: draft ? 'only its author (or an owner/admin) can delete this draft' : 'this task has already been worked — owner or admin required' });
    }
    const ok = os.tasks.remove(taskId[1]);
    if (ok) os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'task.deleted', data: { id: taskId[1], draft, byAuthor: mine } });
    if (ok && doomed.status === 'proposed') tm.syncTaskProposalCards(doomed.id); // a deleted proposal is a decided one
    return sendJson(res, ok ? 200 : 404, { ok });
  }

  // ── Goals (console) ──────────────────────────────────────────────────────────
  // The strategic layer humans own. Reads are any-member; mutations are owner/admin (strategy is a
  // steering-wheel concern). Auto-apply + audited; the append-only goal_events log is the safety net.
  const goalId = p.match(/^\/api\/goals\/([\w-]+)$/);
  const goalComment = p.match(/^\/api\/goals\/([\w-]+)\/comment$/);
  const goalReadings = p.match(/^\/api\/goals\/([\w-]+)\/readings$/);
  // A goal's METRIC — the number it is judged on, and its measured history. GET is open to any member
  // (seeing whether the company is winning is not privileged); POSTing a reading is owner/admin, because
  // a reading is the input every review verdict is computed from and a wrong one misreads the whole goal.
  if (goalReadings && method === 'GET') {
    const goal = os.goals.get(goalReadings[1]);
    if (!goal) return sendJson(res, 404, { error: 'goal not found' });
    return sendJson(res, 200, { readings: os.goals.readings(goal.id), status: os.goals.metricStatus(goal.id) ?? null });
  }
  if (goalReadings && method === 'POST') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const goal = os.goals.get(goalReadings[1]);
    if (!goal) return sendJson(res, 404, { error: 'goal not found' });
    if (!goal.metric) return sendJson(res, 400, { error: 'this goal has no metric yet — set one before recording readings' });
    if (goal.status === 'draft') return sendJson(res, 400, { error: 'this goal is still a draft — activate it before recording readings' });
    const rb = await readBody(req);
    const value = Number(rb.value);
    if (!Number.isFinite(value)) return sendJson(res, 400, { error: 'value must be a number' });
    // Same validator as the agent route. This side already took an `at` but as a raw epoch number with no
    // bound, so an admin could file a reading dated ahead of now — which makes `staleDays` negative and
    // stops the staleness sweep ever reporting that goal unmeasured again.
    const at = readReadingAt(rb.at);
    if (at === 'bad') return sendJson(res, 400, { error: 'at must be a date (YYYY-MM-DD) or epoch milliseconds' });
    if (at === 'future') return sendJson(res, 400, { error: 'at cannot be in the future — a reading dated ahead of now would freeze the staleness check' });
    if (at === 'ancient') return sendJson(res, 400, { error: `at is further back than ${READING_BACKFILL_YEARS} years` });
    const reading = os.goals.addReading(goal.id, value, me.id, { at, note: rb.note != null ? String(rb.note) : undefined });
    if (!reading) return sendJson(res, 400, { error: 'could not record the reading' });
    const backfilled = at !== undefined && Date.now() - at > 86_400_000;
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'goal.measured', data: { goalId: goal.id, metric: goal.metric.name, value, at: reading.at, ...(backfilled ? { backfilled: true } : {}) } });
    return sendJson(res, 200, { ok: true, reading, status: os.goals.metricStatus(goal.id) ?? null });
  }
  const goalPlan = p.match(/^\/api\/goals\/([\w-]+)\/plan$/);
  const goalChat = p.match(/^\/api\/goals\/([\w-]+)\/chat$/);
  // "Discuss this goal" — the goal room's chat. One WARM conversation per goal with the strategist: the
  // first message spawns a resident session under this goal, every later message is delivered into that
  // same transcript (so it keeps the context of everything already discussed). `fresh:true` starts a new
  // conversation instead — the escape hatch from a wedged one. Owner/admin, like every other goal action,
  // because this chat can file and dispatch the goal's work.
  if (goalChat && method === 'POST') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const goal = os.goals.get(goalChat[1]);
    if (!goal) return sendJson(res, 404, { error: 'goal not found' });
    const cb = await readBody(req);
    const message = String(cb.message || '').trim();
    if (!message) return sendJson(res, 400, { error: 'message is required' });
    const fresh = cb.fresh === true || cb.fresh === 'true';
    const existing = fresh ? undefined : tm.goalChatSession(goal.id);
    if (existing) {
      const sent = tm.chatSend(existing.sessionId, message, me.id);
      if (sent === 'sent') return sendJson(res, 200, { ok: true, sessionId: existing.sessionId });
      if (sent === 'busy') return sendJson(res, 409, { ok: false, status: 'busy', error: 'the strategist is still working on your last message — resend in a moment' });
      // A paused conversation is a deliberate act, so — unlike the 'error' fall-through below — do NOT
      // start a fresh one behind the person's back: say why and let them resume the one they paused.
      if (sent === 'paused') return sendJson(res, 409, { ok: false, status: 'paused', error: 'this conversation is paused — resume it to keep talking' });
      // 'error' = the row can't take a message and can't be relaunched (a crashed/stopped conversation).
      // Falling through to a NEW conversation is the only non-dead-end: refusing here would leave the room
      // permanently mute with no way for the person to recover it.
    }
    const r = await new Strategist(os, tm).discuss(goal.id, me.email, me.id, message, me.name || me.email);
    return sendJson(res, r.spawned ? 200 : 409, r.spawned ? { ok: true, sessionId: r.sessionId, started: true } : { ok: false, error: r.reason });
  }
  // "Plan this goal" — spawn the strategist (a governed headless agent) to turn the goal into a reviewable
  // task plan linked to it. File-only: it files tasks, a human dispatches. Owner/admin, like goal edits.
  if (goalPlan && method === 'POST') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const goal = os.goals.get(goalPlan[1]);
    if (!goal) return sendJson(res, 404, { error: 'goal not found' });
    // Optional pre-plan steering from the requester — free-text guidance + a cap on tasks filed.
    const pb = await readBody(req);
    const guidance = typeof pb.guidance === 'string' ? pb.guidance.trim().slice(0, 2000) : undefined;
    const maxTasks = Number.isFinite(Number(pb.maxTasks)) && Number(pb.maxTasks) > 0 ? Math.floor(Number(pb.maxTasks)) : undefined;
    // Opt-in: auto-dispatch the tasks this plan files (default off = file-only for a human to dispatch).
    const autoDispatch = pb.autoDispatch === true || pb.autoDispatch === 'true';
    const r = await new Strategist(os, tm).plan(goal.id, me.email, me.id, { guidance: guidance || undefined, maxTasks, autoDispatch });
    if (r.spawned) os.audit.append({ ts: Date.now(), runId: r.sessionId ?? '-', tenant: os.tenant, principal: me.email, type: 'goal.plan.requested', data: { goalId: goal.id, autoDispatch } });
    return sendJson(res, r.spawned ? 200 : 409, r.spawned ? { ok: true, sessionId: r.sessionId } : { ok: false, error: r.reason });
  }
  // ── bets (the board, docs/bets-plan.md §6) — member-gated; the agent's lane is /api/agent/bets/* ──
  // ⚠ These MUST stay below the `/api/*` auth gate. v0.453.0 shipped the read route above it by
  // accident, which served every bet (titles, hypotheses, urls) to anyone who could reach the port.
  if (method === 'GET' && p === '/api/bets') {
    const goalId = url.searchParams.get('goal') || undefined;
    const boardGoal = goalId ? os.goals.get(goalId) : undefined;
    const bets = os.bets.list(os.tenant, { goalId, limit: 200 });
    // The cap rides along with the board: "how many of my slots are used" is the question a human asks
    // before deciding whether to raise it, and it belongs next to the lanes rather than in Settings.
    const taskCounts = os.tasks.betTaskCounts(bets.map((bet) => bet.id)); // Goal → Bet → Task, as on bet_list
    return sendJson(res, 200, {
      bets: bets.map((bet) => ({ ...bet, runBy: bet.state === 'proposed' ? betRunner(os, bet) : undefined, assets: os.bets.assets(bet.id), tasks: taskCounts[bet.id] ?? { total: 0, done: 0, open: 0 } })),
      counts: os.bets.counts(os.tenant, goalId),
      canEdit: isAdmin(me),
      cap: os.bets.maxLiveBets(),
      live: goalId ? os.bets.liveCount(os.tenant, goalId) : undefined,
      ...(boardGoal ? { gap: betGap(os, boardGoal), askBlocked: askBlocked(os, boardGoal), askedAt: lastBetAsk(os, boardGoal.id) } : {}),
      capCeiling: MAX_LIVE_BETS_CEILING,
      capDefault: MAX_LIVE_BETS,
    });
  }
  // Console WRITE side for bets — owner/admin. The same two things an agent may do (decide + record the
  // lesson) and nothing more: `observed_lift`/`verdict` stay the sweep's, so the board cannot be used to
  // talk a number into existence either. `judge` forces the arithmetic early, for a window a human has
  // already seen enough of.
  const betMatch = p.match(/^\/api\/bets\/([\w-]+)$/);
  if (betMatch && method === 'PATCH') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const before = os.bets.get(betMatch[1]);
    if (!before) return sendJson(res, 404, { error: 'bet not found' });
    const b = await readBody(req);
    const state = b.state != null ? String(b.state) as BetState : undefined;
    if (state && !BET_STATES.includes(state)) return sendJson(res, 400, { error: `state must be one of: ${BET_STATES.join(', ')}` });
    // Saying no to a proposal needs no lesson: nothing ran. The next ask still sees that it was declined.
    const declined = before.state === 'proposed' && state === 'killed';
    const starting = before.state === 'proposed' && state === 'running';
    const runner = starting ? betRunner(os, before) : undefined;
    if (runner && !os.team.canRun(me, runner)) return sendJson(res, 403, { error: `you are not assigned to run "${runner}", which would do this work` });
    if (!declined && (state === 'kept' || state === 'killed' || state === 'expanded') && !String(b.lesson || before.lesson || '').trim()) {
      return sendJson(res, 400, { error: `write a lesson when you ${state} a bet — one sentence on what it taught` });
    }
    const bet = os.bets.update(before.id, {
      state,
      lesson: declined ? `Declined before it started${String(b.lesson ?? '').trim() ? `: ${String(b.lesson).trim()}` : '.'}` : b.lesson != null ? String(b.lesson) : undefined,
      hypothesis: b.hypothesis != null ? String(b.hypothesis) : undefined,
      expectedLift: b.expectedLift !== undefined ? Number(b.expectedLift) : undefined,
      baseline: b.baseline !== undefined ? Number(b.baseline) : undefined,
      windowDays: b.windowDays !== undefined ? Number(b.windowDays) : undefined,
      by: me.id,
    });
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'bet.updated', data: { betId: before.id, from: before.state, to: bet?.state ?? before.state, verdict: before.verdict ?? null, observedLift: before.observedLift ?? null, by: 'human' } });
    if (before.state === 'proposed') tm.settleBetProposals(before.goalId);
    // Starting a bet starts the WORK, not just its clock: the runner gets one task, as the person who started it.
    if (runner && bet) {
      const task = os.tasks.create({
        tenant: os.tenant, title: `Run bet: ${bet.title}`, assignee: `agent:${runner}`, owner: me.id, createdBy: me.id,
        goalId: bet.goalId, betId: bet.id, autoDispatch: true,
        body: `${me.name || me.email} started this bet, so the work can begin.\n\n${bet.hypothesis || '(no hypothesis was written)'}\n\n`
          + `Predicted: ${bet.expectedLift ?? 'not stated'}. It is judged in ${bet.windowDays} days from the assets recorded on it.\n\n`
          + `Check what already exists for this bet (goal_get "${bet.goalId}", bet_list), do the work, record each thing you ship with asset_record({ betId: "${bet.id}" }) and measure it with asset_measure. `
          + 'Starting the bet approves the idea, not every step in it: ask first where you normally would, such as before contacting customers or spending money.',
      });
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'task.created', data: { id: task.id, title: task.title, assignee: task.assignee ?? null, betId: bet.id } });
      autos.dispatchTask(task.id, { guard: true, by: me.email });
      return sendJson(res, 200, { ok: true, bet, taskId: task.id });
    }
    return sendJson(res, 200, { ok: true, bet });
  }
  const betJudge = p.match(/^\/api\/bets\/([\w-]+)\/judge$/);
  if (betJudge && method === 'POST') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const bet = os.bets.get(betJudge[1]);
    if (!bet) return sendJson(res, 404, { error: 'bet not found' });
    const j = os.bets.judge(bet.id, Date.now());
    if (!j) return sendJson(res, 400, { error: `a ${bet.state} bet cannot be judged — only a running one` });
    os.audit.append({
      ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'bet.judged',
      data: { betId: j.bet.id, goalId: j.bet.goalId, title: j.bet.title, verdict: j.verdict, observedLift: j.observedLift, expected: j.expected ?? null, baseline: j.baseline, measured: j.measured, assets: j.assets, windowDays: j.bet.windowDays, early: true, by: me.email },
    });
    return sendJson(res, 200, { ok: true, bet: j.bet, verdict: j.verdict, note: j.note, observedLift: j.observedLift });
  }


  if (method === 'GET' && p === '/api/goals') {
    const goals = os.goals.list({ tenant: os.tenant, status: (url.searchParams.get('status') as GoalStatus) || undefined, query: url.searchParams.get('q') || undefined, limit: 500 });
    // Derived progress per goal (from its linked tasks) for the page's progress bars — keyed by id.
    const progress = Object.fromEntries(goals.map((g) => [g.id, os.goals.progress(g.id)]));
    // Each measured goal's verdict, so the board can show which goals are actually working without a
    // request per card. Cheap: arithmetic over readings already indexed by goal.
    const metrics = Object.fromEntries(goals.flatMap((g) => { const st = os.goals.metricStatus(g.id); return st ? [[g.id, st]] : []; }));
    return sendJson(res, 200, { goals, counts: os.goals.counts(os.tenant), progress, metrics, autoPlan: os.settings.autoPlanGoals(), askForBets: os.settings.askForBets() });
  }
  // Toggle the goal auto-planner (Phase 2) — opt-in, owner/admin. When on, the scheduler drafts a plan for
  // any stuck active goal (file-only). Placed before the /:id routes so "autoplan" isn't read as a goal id.
  if (method === 'POST' && p === '/api/goals/autoplan') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req);
    const on = b.on === true || b.on === 'true';
    os.settings.setAutoPlanGoals(on, me.email);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'goals.autoplan.set', data: { on } });
    return sendJson(res, 200, { ok: true, autoPlan: on });
  }
  // The same opt-in for bets: ask an agent for new ones when a goal's bets cannot close its gap (bet-asks.ts).
  if (method === 'POST' && p === '/api/goals/ask-for-bets') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const on = (await readBody(req)).on === true;
    os.settings.setAskForBets(on, me.email);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'goals.ask_for_bets.set', data: { on } });
    return sendJson(res, 200, { ok: true, askForBets: on });
  }
  const betAsk = p.match(/^\/api\/goals\/([\w-]+)\/ask-for-bets$/);
  if (betAsk && method === 'POST') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const goal = os.goals.get(betAsk[1]);
    if (!goal) return sendJson(res, 404, { error: 'goal not found' });
    const r = await askForBets(os, tm, goal, me.email, me.id);
    return sendJson(res, r.spawned ? 200 : 409, r.spawned ? { ok: true, sessionId: r.sessionId } : { ok: false, error: r.reason });
  }
  if (goalComment && method === 'POST') {
    const b = await readBody(req);
    const note = String(b.body || '').trim();
    if (!note) return sendJson(res, 400, { error: 'a comment body is required' });
    const goal = os.goals.update(goalComment[1], { note, by: me.id });
    if (!goal) return sendJson(res, 404, { error: 'goal not found' });
    return sendJson(res, 200, { ok: true, goal });
  }
  if (goalId && method === 'GET') {
    const found = os.goals.withEvents(goalId[1]);
    if (!found) return sendJson(res, 404, { error: 'goal not found' });
    const tasks = os.tasks.tasksForGoal(found.goal.id);
    // Per-task RUN state, so the goal room can offer "run this" on the row without re-deriving the
    // dispatcher's rules client-side (and drifting from them). `guard:false` is the mode a human pressing
    // the button would actually use — it un-parks a `blocked` task, which is the point of pressing it —
    // but a live run still hides the control: two sessions on one task is the pile-up nobody wants, and
    // the right control there is "attach", which `live` supplies.
    const live = tm.liveTaskRuns(tasks.map((t) => t.id));
    const runs: Record<string, TaskRunState> = {};
    for (const t of tasks) {
      const agentId = (t.assignee || '').startsWith('agent:') ? t.assignee!.slice('agent:'.length) : '';
      const pre = autos.canDispatch(t.id, { guard: false });
      // Runnable-by-THIS-member is part of the answer: a member not assigned to the agent would get a 403
      // from the dispatch route, so the row shouldn't offer them a button that can only fail.
      const allowed = !!agentId && os.team.canRun(me, agentId);
      runs[t.id] = {
        can: pre.ok && allowed && !live[t.id],
        reason: !pre.ok ? pre.reason : live[t.id] ? 'a session is already working this task' : allowed ? undefined : `you are not assigned to run "${agentId}"`,
        code: !pre.ok ? pre.code : live[t.id] ? 'live' : undefined,
        attempts: t.attempts,
        live: live[t.id],
      };
    }
    return sendJson(res, 200, { ...found, tasks, runs, progress: os.goals.progress(found.goal.id), chat: tm.goalChatSession(found.goal.id) ?? null, metricStatus: os.goals.metricStatus(found.goal.id) ?? null, readings: os.goals.readings(found.goal.id, 40) });
  }
  if (method === 'POST' && p === '/api/goals') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req);
    const title = String(b.title || '').trim();
    if (!title) return sendJson(res, 400, { error: 'title is required' });
    const rm = readMetric(b);
    if (rm.error) return sendJson(res, 400, { error: rm.error });
    try {
      const goal = os.goals.create({
        tenant: os.tenant, title, body: b.body !== undefined ? String(b.body) : '',
        status: typeof b.status === 'string' ? (b.status as GoalStatus) : 'active',
        target: typeof b.target === 'string' && b.target ? b.target : undefined,
        metric: rm.metric ?? undefined,
        owner: typeof b.owner === 'string' && b.owner ? b.owner : undefined,
        parentId: typeof b.parentId === 'string' && b.parentId ? b.parentId : undefined,
        labels: Array.isArray(b.labels) ? b.labels.map(String) : undefined,
        dueAt: typeof b.dueAt === 'number' && Number.isFinite(b.dueAt) ? b.dueAt : undefined,
        createdBy: me.id,
      });
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'goal.created', data: { id: goal.id, title: goal.title, status: goal.status } });
      return sendJson(res, 200, { ok: true, goal });
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  if (goalId && method === 'PATCH') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req);
    const rm = readMetric(b, os.goals.get(goalId[1])?.metric);
    if (rm.error) return sendJson(res, 400, { error: rm.error });
    if (typeof b.parentId === 'string') {
      if (!os.goals.get(b.parentId)) return sendJson(res, 400, { error: 'that parent goal no longer exists' });
      const seen = new Set<string>(); // also stops at a loop made before this check
      for (let at: string | undefined = b.parentId; at && !seen.has(at); at = os.goals.get(at)?.parentId) {
        if (at === goalId[1]) return sendJson(res, 400, { error: 'a goal cannot sit under itself' });
        seen.add(at);
      }
    }
    const goal = os.goals.update(goalId[1], {
      title: typeof b.title === 'string' ? b.title : undefined,
      body: typeof b.body === 'string' ? b.body : undefined,
      status: typeof b.status === 'string' ? (b.status as GoalStatus) : undefined,
      target: b.target === null ? null : (typeof b.target === 'string' ? b.target : undefined),
      metric: rm.metric,
      owner: b.owner === null ? null : (typeof b.owner === 'string' ? b.owner : undefined),
      parentId: b.parentId === null ? null : (typeof b.parentId === 'string' ? b.parentId : undefined),
      labels: Array.isArray(b.labels) ? b.labels.map(String) : undefined,
      dueAt: b.dueAt === null ? null : (typeof b.dueAt === 'number' && Number.isFinite(b.dueAt) ? b.dueAt : undefined),
      note: typeof b.note === 'string' ? b.note : undefined,
      by: me.id,
    });
    if (!goal) return sendJson(res, 404, { error: 'goal not found' });
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'goal.updated', data: { id: goal.id, status: goal.status } });
    return sendJson(res, 200, { ok: true, goal });
  }
  if (goalId && method === 'DELETE') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const ok = os.goals.remove(goalId[1]);
    if (ok) os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'goal.deleted', data: { id: goalId[1] } });
    return sendJson(res, ok ? 200 : 404, { ok });
  }

  // ── Reports: what the OS pushes to people on its own (Settings → Reports) ──────────────────────────
  // The daily digest, the per-person decisions DM and the proactive Inbox alerts. These were settings on
  // the old Insights page, which v0.514.0 retired (docs/insights-revisit.md); the page is now the retro
  // review list.
  if (method === 'GET' && p === '/api/settings/reports') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, reportSettings(os));
  }
  if (method === 'PUT' && p === '/api/settings/reports') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req);
    if (typeof b.alertsEnabled === 'boolean') os.settings.setInsightsAlertsEnabled(b.alertsEnabled, me.email);
    if (b.digest && typeof b.digest === 'object') {
      const d = b.digest as { enabled?: boolean; channel?: string; discordChannel?: string; hour?: number };
      if (typeof d.enabled === 'boolean') os.settings.setDigestEnabled(d.enabled, me.email);
      if (d.channel !== undefined) os.settings.setDigestChannel(String(d.channel), me.email);
      if (d.discordChannel !== undefined) os.settings.setDigestDiscordChannel(String(d.discordChannel), me.email);
      if (d.hour !== undefined) os.settings.setDigestHour(Number(d.hour), me.email);
    }
    if (b.decisions && typeof b.decisions === 'object') {
      const d = b.decisions as { enabled?: boolean; hour?: number };
      if (typeof d.enabled === 'boolean') os.settings.setDecisionsDigestEnabled(d.enabled, me.email);
      if (d.hour !== undefined) os.settings.setDecisionsDigestHour(Number(d.hour), me.email);
    }
    return sendJson(res, 200, { ok: true, ...reportSettings(os) });
  }
  // Did anyone act on the proactive alerts, and did the problem stop? Read-only; kept as the instrument
  // for deciding whether alerts earn their place (src/edge/measurement.ts).
  if (method === 'GET' && p === '/api/alerts/effect') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, measureLearning(os));
  }
  // Memory consolidation (Settings → Memory): the gardener that turns the fleet's episodes + lessons into
  // shared memories + KB pages. Cadence in hours (0 = off) and a run-now.
  if (method === 'GET' && p === '/api/memory/consolidation') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const last = os.db.prepare("SELECT MAX(ts) AS t FROM audit_events WHERE type = 'learning.consolidated'").get<{ t: number | null }>();
    return sendJson(res, 200, { everyHours: os.settings.consolidationEveryHours(), lastRunAt: last?.t ?? undefined });
  }
  if (method === 'PUT' && p === '/api/memory/consolidation') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req);
    if (b.everyHours !== undefined) os.settings.setConsolidationEveryHours(Number(b.everyHours) || 0, me.email);
    return sendJson(res, 200, { ok: true, everyHours: os.settings.consolidationEveryHours() });
  }
  if (method === 'POST' && p === '/api/memory/consolidation/run') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    try {
      return sendJson(res, 200, { ok: true, ...(await new Consolidation(os, tm).run('automation:consolidation')) });
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  // The Decisions digest, on demand: what is waiting on ME (oldest first) + my time-to-decide; owner/admin
  // also get the per-teammate lines. Read-only — the DM itself is the scheduler's (src/edge/decisions.ts).
  if (method === 'GET' && p === '/api/decisions') {
    const now = Date.now();
    return sendJson(res, 200, {
      items: decisionsFor(tm, me, os),
      stats: decisionStats(os, me, now),
      team: isAdmin(me) ? teamLines(os, tm, me, now).map((t) => ({ member: { id: t.member.id, name: t.member.name, email: t.member.email }, waiting: t.waiting, oldestAt: t.oldestAt, stats: t.stats })) : [],
      settings: { enabled: os.settings.decisionsDigestEnabled(), hour: os.settings.decisionsDigestHour() },
    });
  }
  // The daily digest — today's model for the console dashboard (owner/admin), live from the DB.
  if (method === 'GET' && p === '/api/digest/today') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, new Digest(os).today());
  }
  // Post today's digest to Slack now (manual "post now" button). Refreshes the KB page even on a quiet day.
  if (method === 'POST' && p === '/api/digest/post') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    try {
      const r = await new Digest(os).postNow(me.email, new Date(), publicOrigin(req));
      return sendJson(res, 200, { ok: true, ...r });
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  // Clear & refresh today's digest: re-render the KB page from current data + reset the once-per-day post
  // guard (so the scheduled EOD post re-fires). Returns the fresh model for the console preview.
  if (method === 'POST' && p === '/api/digest/refresh') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, { ok: true, ...new Digest(os).clearAndRefresh(me.email) });
  }
  // ── create a new claude-code agent: a folder under the data home with agent.json + CLAUDE.md ──
  if (method === 'POST' && p === '/api/agents') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    if (!os.paths) return sendJson(res, 400, { error: 'creating agents requires a data home' });
    const b = await readBody(req);
    const id = String(b.id || '').trim().toLowerCase();
    const description = String(b.description || '').trim();
    const claudeMd = String(b.claudeMd ?? '');
    // model/effort are per-agent overrides — each optional (omit → inherit the workspace default at
    // launch). Validate effort against the CLI's value set.
    // The runtime an agent is BORN on. Defaults to claude-code (what every agent got before the picker
    // existed), but it has to be settable here: it used to be hardcoded, so a Codex/opencode agent could
    // only be made by creating a Claude one and switching it afterwards.
    const runtime = (b.runtime === undefined || b.runtime === '') ? 'claude-code' : String(b.runtime) as RuntimeId;
    if (!isCodingRuntime(runtime)) return sendJson(res, 400, { error: `runtime must be one of: ${Object.keys(CODING_RUNTIMES).join(', ')}` });
    // Validate the tuning AGAINST that runtime, so a model belonging to another CLI is refused at
    // creation rather than at the first launch (`opus` on Codex, a bare `claude-*` on opencode, …).
    const { tuning, error: tErr } = sanitizeRuntimeTuning(b, runtime);
    if (tErr) return sendJson(res, 400, { error: tErr });
    // No forced model default: a blank field means "inherit the workspace default" (Settings →
    // Runtime defaults), same as effort/permission. The create form pre-fills the `opus` alias (which
    // tracks the latest Opus rather than a pinned version), so the common case still sets a model
    // explicitly; clearing it opts the agent into the fleet default.
    if (!/^[a-z][a-z0-9-]{1,39}$/.test(id)) return sendJson(res, 400, { error: 'id must be lowercase letters, digits and hyphens (2–40 chars, starting with a letter)' });
    if (os.agents.get(id)) return sendJson(res, 409, { error: `an agent named "${id}" already exists` });
    if (!claudeMd.trim()) return sendJson(res, 400, { error: 'a CLAUDE.md is required' });
    const folder = path.join(os.paths.userAgents, id);
    if (fs.existsSync(folder)) return sendJson(res, 409, { error: `folder "${id}" already exists in the agents home` });

    const examplePrompts = sanitizeExamplePrompts(b.examplePrompts);
    const category = sanitizeCategory(b.category);
    const icon = sanitizeIcon(b.icon);
    const shellSecrets = sanitizeShellSecrets(b.shellSecrets);
    const skills = sanitizeAgentSkills(b.skills);
    const tools = sanitizeAgentTools(b.tools);
    const manifest: AgentManifest = {
      id,
      version: '1.0.0',
      description,
      ...(category ? { category } : {}),
      principal: `svc-${id}`,
      // The ruleset this tenant actually ENFORCES — a hardcoded bundled label births every agent with a
      // policyContextMismatch drift warning on any tenant whose ruleset is named differently.
      policyContext: os.policy.id,
      runtime,
      ...tuning,
      ...(examplePrompts ? { examplePrompts } : {}),
      ...(shellSecrets ? { shellSecrets } : {}),
      ...(skills ? { skills } : {}),
      ...(tools ? { tools } : {}),
      ...(icon ? { icon } : {}),
      budget: { usdCap: 2.0, tokenCap: 400000, wallClockMs: 1800000 },
    };
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'agent.json'), JSON.stringify(manifest, null, 2) + '\n');
    fs.writeFileSync(path.join(folder, 'CLAUDE.md'), claudeMd);
    os.registerAgent({ ...manifest, dir: folder });
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'agent.created', data: { agent: id, runtime, dir: folder } });
    return sendJson(res, 200, { ok: true, id });
  }

  // ── rescan the agent folders: pick up agents added/edited/removed on disk outside the console
  //    (git pull, scp, an agent writing a sibling) without a restart — owner/admin only. Removal
  //    here is registry-only (assignments + memories kept, in case the folder comes back); the
  //    DELETE route below stays the full-cleanup path.
  if (method === 'POST' && p === '/api/agents/rescan') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    if (!os.paths) return sendJson(res, 400, { error: 'rescanning agents requires a data home' });
    const diff = os.rescanAgents();
    if (diff.added.length || diff.updated.length || diff.removed.length) {
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'agents.rescanned', data: { added: diff.added, updated: diff.updated, removed: diff.removed } });
    }
    return sendJson(res, 200, { ok: true, ...diff });
  }

  // ── import an agent from an "AOS bundle" .zip — owner/admin only ──────────────────
  //    The one-shot, lossless counterpart to the "Import into AOS" doc: a bundle carries the agent's
  //    files (manifest + CLAUDE.md + skills) AND its non-file state (memory.jsonl, knowledge/) so we
  //    replay the latter through the SAME stores an agent would (os.memory.store / os.kb.write). Raw
  //    zip bytes in the body. The agent's brain lands on disk + registers live (no rescan needed);
  //    memories/KB pages replay under the imported agent's identity. Recoverable issues → `warnings`.
  if (method === 'POST' && p === '/api/agents/import') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    if (!os.paths) return sendJson(res, 400, { error: 'importing agents requires a data home' });
    const buf = await readRawBuffer(req);
    if (buf.length === 0) return sendJson(res, 400, { error: 'empty upload' });
    let bundle;
    try { bundle = parseBundle(buf); }
    catch (e) { return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) }); }
    const warnings = [...bundle.warnings];

    const id = bundle.agentId;
    if (!/^[a-z][a-z0-9-]{1,39}$/.test(id)) return sendJson(res, 400, { error: `bundle agent id "${id}" is invalid (need lowercase letters, digits and hyphens, 2–40 chars, starting with a letter)` });
    if (os.agents.get(id)) return sendJson(res, 409, { error: `an agent named "${id}" already exists` });
    const folder = path.join(os.paths.userAgents, id);
    if (fs.existsSync(folder)) return sendJson(res, 409, { error: `folder "${id}" already exists in the agents home` });

    // Rebuild the manifest from safe defaults + the bundle's declared fields (principal/policy/budget
    // are always OS-assigned; a bad model/effort is a warning, not a failed import).
    const m = bundle.manifest;
    const { tuning, error: tErr } = sanitizeRuntimeTuning(m);
    if (tErr) warnings.push(`runtime tuning ignored: ${tErr}`);
    const examplePrompts = sanitizeExamplePrompts((m as { examplePrompts?: unknown }).examplePrompts);
    const category = sanitizeCategory((m as { category?: unknown }).category);
    const icon = sanitizeIcon((m as { icon?: unknown }).icon);
    const shellSecrets = sanitizeShellSecrets((m as { shellSecrets?: unknown }).shellSecrets);
    const skills = sanitizeAgentSkills((m as { skills?: unknown }).skills);
    const tools = sanitizeAgentTools((m as { tools?: unknown }).tools);
    const manifest: AgentManifest = {
      id,
      version: typeof m.version === 'string' && m.version ? m.version : '1.0.0',
      description: typeof m.description === 'string' ? m.description.trim() : '',
      ...(category ? { category } : {}),
      principal: `svc-${id}`,
      // The ruleset this tenant actually ENFORCES — a hardcoded bundled label births every agent with a
      // policyContextMismatch drift warning on any tenant whose ruleset is named differently.
      policyContext: os.policy.id,
      runtime: 'claude-code',
      ...(tErr ? {} : tuning),
      ...(examplePrompts ? { examplePrompts } : {}),
      ...(shellSecrets ? { shellSecrets } : {}),
      ...(skills ? { skills } : {}),
      ...(tools ? { tools } : {}),
      ...(icon ? { icon } : {}),
      budget: { usdCap: 2.0, tokenCap: 400000, wallClockMs: 1800000 },
    };
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'agent.json'), JSON.stringify(manifest, null, 2) + '\n');
    fs.writeFileSync(path.join(folder, 'CLAUDE.md'), bundle.claudeMd);
    os.registerAgent({ ...manifest, dir: folder });

    // Skills → the global library (skip a same-named existing one rather than failing the import).
    let skillsInstalled = 0;
    for (const s of bundle.skills) {
      try { os.skills.installFiles(s.name, s.files); skillsInstalled++; }
      catch (e) { warnings.push(`skill "${s.name}" not installed: ${e instanceof Error ? e.message : String(e)}`); }
    }

    // Memory → replay each line under the imported agent (shared lines publish tenant-wide).
    let memoriesReplayed = 0;
    for (const mem of bundle.memories) {
      try {
        await os.memory.store({
          tenant: os.tenant, agentId: id, content: mem.content, tags: mem.tags,
          type: mem.type, importance: mem.importance, metadata: mem.metadata,
          scope: mem.shared ? 'tenant' : 'agent',
        });
        memoriesReplayed++;
      } catch (e) { warnings.push(`memory not replayed: ${e instanceof Error ? e.message : String(e)}`); }
    }

    // Knowledge → replay each page into the shared KB, authored as the imported agent.
    let knowledgeReplayed = 0;
    for (const k of bundle.knowledge) {
      try {
        os.kb.write({ tenant: os.tenant, section: k.section, slug: k.slug, title: k.title, body: k.body, author: `agent:${id}` });
        knowledgeReplayed++;
      } catch (e) { warnings.push(`knowledge "${k.section}/${k.slug}" not replayed: ${e instanceof Error ? e.message : String(e)}`); }
    }

    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'agent.imported', data: { agent: id, dir: folder, skills: skillsInstalled, memories: memoriesReplayed, knowledge: knowledgeReplayed, warnings: warnings.length } });
    return sendJson(res, 200, { ok: true, id, skills: skillsInstalled, memories: memoriesReplayed, knowledge: knowledgeReplayed, warnings });
  }

  // ── the agent library: the catalog of ready-made agents that ships with the software — owner/admin ──
  //    Browse what's available and install one into this workspace (a copy of the catalog folder into the
  //    data home, where it becomes a normal editable agent). Distribution-only: users install FROM the
  //    catalog, they can't add to it (a one-off agent still arrives via the bundle importer above). The
  //    GET must precede the by-id agent matchers below so "catalog" isn't read as an agent id.
  if (method === 'GET' && p === '/api/agents/catalog') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const catalog = os.paths ? readAgentCatalog(os.paths.bundledAgents, os.paths.userAgents) : [];
    return sendJson(res, 200, { catalog });
  }
  const agentInstall = p.match(/^\/api\/agents\/catalog\/([\w.-]+)\/install$/);
  if (method === 'POST' && agentInstall) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    if (!os.paths) return sendJson(res, 400, { error: 'installing agents requires a data home' });
    try {
      const manifest = installAgentFromCatalog(os.paths.bundledAgents, os.paths.userAgents, agentInstall[1], os.policy.id);
      os.registerAgent(manifest);
      // Installing a built-in clears any deletion tombstone, so it seeds normally again on future boots.
      os.settings.unsuppressBuiltin(manifest.id, me.email);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'agent.installed', data: { agent: manifest.id, source: 'catalog', dir: manifest.dir } });
      return sendJson(res, 200, { ok: true, id: manifest.id });
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }

  // ── duplicate an agent: deep-copy its folder under a NEW id — owner/admin only ──
  //    A clone is a FRESH agent (its own id + `svc-<id>` principal), so it starts clean: none of
  //    the source's runtime history rides along (no memories, sessions, assignments, automations,
  //    skill scoping, artifacts, audit). That's the whole point of duplicate vs. an id-rename — a
  //    new id owns new references instead of orphaning the old ones. The SOURCE may be a built-in
  //    example (customise a read-only bundled agent); only the DESTINATION must live under the data
  //    home. Everything in the folder (agent.json + CLAUDE.md + any sibling files) is copied, then
  //    agent.json is rewritten with the new id/principal from the authoritative in-memory manifest.
  const agentDup = p.match(/^\/api\/agents\/([\w.-]+)\/duplicate$/);
  if (method === 'POST' && agentDup) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    if (!os.paths) return sendJson(res, 400, { error: 'duplicating agents requires a data home' });
    const b = await readBody(req);
    const srcId = agentDup[1];
    const src = os.agents.get(srcId);
    if (!src?.dir) return sendJson(res, 404, { error: `unknown agent "${srcId}"` });
    if (!isCodingRuntime(src.runtime)) return sendJson(res, 400, { error: 'only CLI-backed agents can be duplicated' });
    const newId = String(b.newId || `${srcId}-copy`).trim().toLowerCase();
    if (!/^[a-z][a-z0-9-]{1,39}$/.test(newId)) return sendJson(res, 400, { error: 'id must be lowercase letters, digits and hyphens (2–40 chars, starting with a letter)' });
    if (os.agents.get(newId)) return sendJson(res, 409, { error: `an agent named "${newId}" already exists` });
    const folder = path.join(os.paths.userAgents, newId);
    if (fs.existsSync(folder)) return sendJson(res, 409, { error: `folder "${newId}" already exists in the agents home` });
    fs.cpSync(src.dir, folder, { recursive: true });
    const next: AgentManifest = { ...onDiskManifest(src), id: newId, principal: `svc-${newId}` };
    const { dir: _dir, ...onDisk } = next; // `dir` is set at load, not persisted
    fs.writeFileSync(path.join(folder, 'agent.json'), JSON.stringify(onDisk, null, 2) + '\n');
    os.registerAgent({ ...next, dir: folder });
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'agent.duplicated', data: { agent: newId, from: srcId, dir: folder } });
    return sendJson(res, 200, { ok: true, id: newId });
  }

  // ── delete an agent: deregister + remove its folder — owner/admin only ──
  //    Any agent that lives UNDER the data home can be deleted. A seeded built-in lives there too, so
  //    it's deletable — but deleting its folder alone wouldn't stick (boot re-seeds it), so we also
  //    tombstone its id in settings (suppressedBuiltins) to make the removal durable. Re-installing it
  //    from the agent library clears that tombstone. An agent whose folder is OUTSIDE the home (a
  //    bundled example registered straight from the catalog) stays read-only.
  const agentDel = p.match(/^\/api\/agents\/([\w.-]+)$/);
  if (method === 'DELETE' && agentDel) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    if (!os.paths) return sendJson(res, 400, { error: 'deleting agents requires a data home' });
    const id = agentDel[1];
    const ag = os.agents.get(id);
    if (!ag) return sendJson(res, 404, { error: `unknown agent "${id}"` });
    const userRoot = path.resolve(os.paths.userAgents) + path.sep;
    const dir = ag.dir ? path.resolve(ag.dir) : '';
    if (!dir || !(dir + path.sep).startsWith(userRoot)) {
      return sendJson(res, 403, { error: 'built-in agents cannot be deleted' });
    }
    if (tm.listSessions().some((s) => s.agent === id && s.status === 'running')) {
      return sendJson(res, 409, { error: 'this agent has a running session — stop it first' });
    }
    os.deregisterAgent(id);
    os.team.clearAssignment(id);
    // Close the residue loophole: an agent's PRIVATE memories must not outlive it. Shared
    // (tenant-scoped) memories it authored persist as company knowledge. Best-effort — a memory
    // backend error must never block deleting the agent itself.
    let memoriesForgotten = 0;
    try { memoriesForgotten = (await os.memory.forgetAgent?.(os.tenant, id)) ?? 0; } catch { /* best-effort */ }
    fs.rmSync(dir, { recursive: true, force: true });
    // Deleting a built-in's folder isn't durable on its own (boot re-seeds it) — tombstone the id so the
    // removal survives a restart. A user-created agent isn't seeded, so it needs no tombstone.
    const builtin = BUILTIN_SEED_IDS.includes(id);
    if (builtin) os.settings.suppressBuiltin(id, me.email);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'agent.deleted', data: { agent: id, dir, memoriesForgotten, builtin } });
    return sendJson(res, 200, { ok: true, memoriesForgotten });
  }

  // ── per-agent CLAUDE.md (the agent's system prompt) — owner/admin only ──
  const agentClaude = p.match(/^\/api\/agents\/([\w.-]+)\/claude$/);
  if (agentClaude && (method === 'GET' || method === 'PUT')) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const ag = os.agents.get(agentClaude[1]);
    if (!ag?.dir) return sendJson(res, 404, { error: 'agent not found or has no folder' });
    const file = path.join(ag.dir, 'CLAUDE.md');
    if (method === 'GET') {
      const content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      return sendJson(res, 200, { agent: ag.id, runtime: ag.runtime, exists: fs.existsSync(file), content });
    }
    const b = await readBody(req);
    const before = readAgentSnapshot(ag);
    const content = String(b.content ?? '');
    fs.writeFileSync(file, content);
    const rev = os.agentRevisions.commit(os.tenant, ag.id, before, manifestToSnapshot(ag, content), 'edited CLAUDE.md', me.email);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'agent.claude.updated', data: { agent: ag.id, bytes: content.length, rev } });
    return sendJson(res, 200, { ok: true, rev });
  }

  // ── per-agent runtime tuning (model / effort / permission-mode) — owner/admin only ──
  //    GET returns the agent's current tuning; PUT rewrites agent.json and re-registers the manifest
  //    so the next session launches with the new values. Each field is nullable: send "" / null to
  //    clear an override (→ inherit the workspace default). Only claude-code agents with a folder.
  const agentConfig = p.match(/^\/api\/agents\/([\w.-]+)\/config$/);
  if (agentConfig && (method === 'GET' || method === 'PUT')) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const live = os.agents.get(agentConfig[1]);
    if (!live?.dir) return sendJson(res, 404, { error: 'agent not found or has no folder' });
    // Build on the on-disk manifest so a PUT doesn't revert an out-of-band agent.json edit.
    const ag = onDiskManifest(live);
    if (!isCodingRuntime(ag.runtime)) return sendJson(res, 400, { error: 'runtime tuning applies to CLI-backed agents only' });
    if (method === 'GET') {
      // `runtimes` lets the console render the picker (and its per-runtime model suggestions +
      // capability flags) without hardcoding the registry client-side. `installed` rides along so the
      // picker can offer to INSTALL a runtime this box lacks, instead of saving a choice whose every
      // session would park on "the 'x' CLI is not on PATH".
      const present = new Map(runtimePresence().map((r) => [r.id, r]));
      const runtimes = Object.values(CODING_RUNTIMES).map((r) => ({
        id: r.id, label: r.label, suggestedModels: r.suggestedModels, capabilities: r.capabilities,
        bin: r.bin, install: r.install.join(' '),
        installed: present.get(r.id)?.installed ?? false, version: present.get(r.id)?.version,
        boxLogin: present.get(r.id)?.boxLogin, signedIn: present.get(r.id)?.signedIn,
      }));
      return sendJson(res, 200, { agent: ag.id, runtime: ag.runtime, runtimes, description: ag.description, model: ag.model, effort: ag.effort, permissionMode: ag.permissionMode, outputStyle: ag.outputStyle, outputStyles: os.outputStyles.names(), examplePrompts: ag.examplePrompts, shellSecrets: ag.shellSecrets, skills: ag.skills ?? [], tools: ag.tools ?? [], usableSubagents: ag.usableSubagents ?? [], spawnableAsSubagent: ag.spawnableAsSubagent !== false, subagentOnly: ag.subagentOnly === true, chatReachable: ag.chatReachable !== false, netMode: ag.netMode ?? 'open', category: ag.category, icon: ag.icon });
    }
    const b = await readBody(req);
    // Runtime change (owner/admin). Validate BEFORE the tuning, so the tuning is checked against the
    // runtime the agent is about to have, not the one it's leaving — otherwise switching a Claude agent
    // to Codex would keep its pinned `claude-*` model and break every subsequent run.
    let runtime: RuntimeId = ag.runtime;
    if ('runtime' in b) {
      const want = String(b.runtime ?? '') as RuntimeId;
      if (!isCodingRuntime(want)) {
        return sendJson(res, 400, { error: `runtime must be one of: ${Object.keys(CODING_RUNTIMES).join(', ')}` });
      }
      runtime = want;
    }
    // Tuning is PATCHED, not replaced: a key the body omits keeps its current value, a key it carries
    // (`''` = clear to inherit) replaces it. Sending one knob used to blank the others — see
    // runtimeTuningPatch. On a runtime switch a model the body doesn't re-state is dropped, since a
    // pinned model belongs to the family being left.
    const { tuning, error: tErr } = sanitizeRuntimeTuning(runtimeTuningPatch(b, ag, { dropModel: runtime !== ag.runtime, dropStyle: !runtimeSupports(runtime, 'outputStyle') }), runtime, { styles: os.outputStyles.names() });
    if (tErr) return sendJson(res, 400, { error: tErr });
    const before = readAgentSnapshot(ag);
    // Starter prompts + shell secrets + category + icon are only touched when the body carries the field
    // (a tuning-only save from the runtime card leaves them as-is). Preserve everything else.
    const prompts = 'examplePrompts' in b ? sanitizeExamplePrompts(b.examplePrompts) : ag.examplePrompts;
    const shellSecrets = 'shellSecrets' in b ? sanitizeShellSecrets(b.shellSecrets) : ag.shellSecrets;
    // Context-shaping allowlists: which library skills this agent carries, and which agentos MCP tools
    // it is offered. Both default to "everything" when absent, so an untouched agent is unchanged. They
    // trim what the model READS, never what an effect is allowed to DO — the gateway is untouched.
    const skills = 'skills' in b ? sanitizeAgentSkills(b.skills) : ag.skills;
    const tools = 'tools' in b ? sanitizeAgentTools(b.tools) : ag.tools;
    // Which fleet teammates this agent may spawn as native sub-agents. Amplification-sensitive but not a
    // governance bypass (every sub-agent effect is still gated), so it rides the owner/admin config route
    // like shellSecrets. A self-editing agent can't reach here to widen its own reach.
    const usableSubagents = 'usableSubagents' in b ? sanitizeUsableSubagents(b.usableSubagents) : ag.usableSubagents;
    // Consent to being spawned as a sub-agent (default true → drop the key; false → internal, never
    // materialised into anyone's `.claude/agents`, even an explicit list). Owner/admin-only, like netMode.
    const spawnableAsSubagent = 'spawnableAsSubagent' in b ? (b.spawnableAsSubagent === false ? false : undefined) : ag.spawnableAsSubagent;
    // Reachable ONLY as a sub-agent, never as a task assignee (default false → drop the key). For a
    // delegate whose separation buys only a fresh context; the agent lane refuses a task hand-off to it.
    const subagentOnly = 'subagentOnly' in b ? (b.subagentOnly === true ? true : undefined) : ag.subagentOnly;
    // Reachable from the open chat router (Slack/Discord/ClickUp `/agentname`). Default true → drop the key;
    // false → excluded from the front door (still runnable via console/tasks/delegation). Owner/admin-only.
    const chatReachable = 'chatReachable' in b ? (b.chatReachable === false ? false : undefined) : ag.chatReachable;
    // netMode is governance-sensitive (only owner/admin reach this route; a self-editing agent CANNOT
    // change it). 'allowlist' locks the agent to its granted hosts; anything else → 'open'. Undefined
    // ('open') is left off the manifest to keep it clean.
    const netMode = 'netMode' in b ? (b.netMode === 'allowlist' ? 'allowlist' : 'open') : ag.netMode;
    const category = 'category' in b ? sanitizeCategory(b.category) : ag.category;
    const icon = 'icon' in b ? sanitizeIcon(b.icon) : ag.icon;
    const description = 'description' in b ? String(b.description ?? '').trim() : ag.description;
    const next: AgentManifest = { ...ag, runtime, description, model: tuning.model, effort: tuning.effort, permissionMode: tuning.permissionMode, outputStyle: tuning.outputStyle, examplePrompts: prompts, shellSecrets, skills, tools, usableSubagents, spawnableAsSubagent, subagentOnly, chatReachable, netMode: netMode === 'open' ? undefined : netMode, category, icon };
    const { dir: _dir, ...onDisk } = next; // `dir` is set at load, not persisted
    fs.writeFileSync(path.join(live.dir, 'agent.json'), JSON.stringify(onDisk, null, 2) + '\n');
    os.registerAgent(next);
    const rev = os.agentRevisions.commit(os.tenant, ag.id, before, manifestToSnapshot(next, before.claudeMd), 'edited config', me.email);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'agent.config.updated', data: { agent: ag.id, runtime, model: tuning.model, effort: tuning.effort, permissionMode: tuning.permissionMode, outputStyle: tuning.outputStyle, category, shellSecrets: shellSecrets ?? [], skills: skills ?? [], tools: tools ?? [], netMode: netMode ?? 'open', rev } });
    return sendJson(res, 200, { ok: true, runtime, description, model: tuning.model, effort: tuning.effort, permissionMode: tuning.permissionMode, outputStyle: tuning.outputStyle, warning: tuning.outputStyle ? outputStyleWarning(tuning.outputStyle) : undefined, examplePrompts: prompts, shellSecrets, skills, tools, netMode: netMode ?? 'open', category, icon });
  }

  // ── agent config revision history + revert (owner/admin) — the human rollback for a self-editing agent ──
  const agentRevs = p.match(/^\/api\/agents\/([\w.-]+)\/revisions$/);
  if (agentRevs && method === 'GET') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const ag = os.agents.get(agentRevs[1]);
    if (!ag) return sendJson(res, 404, { error: 'agent not found' });
    return sendJson(res, 200, { agent: ag.id, revisions: os.agentRevisions.list(ag.id) });
  }
  const agentRevert = p.match(/^\/api\/agents\/([\w.-]+)\/revert$/);
  if (agentRevert && method === 'POST') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const ag = os.agents.get(agentRevert[1]);
    if (!ag?.dir) return sendJson(res, 404, { error: 'agent not found or has no folder' });
    if (!isCodingRuntime(ag.runtime)) return sendJson(res, 400, { error: 'only CLI-backed agents can be reverted' });
    const b = await readBody(req);
    const rev = Number(b.rev);
    const target = os.agentRevisions.get(ag.id, rev);
    if (!target) return sendJson(res, 404, { error: `no revision ${b.rev} for "${ag.id}"` });
    const before = readAgentSnapshot(ag);
    const next = applyAgentSnapshot(os, ag, target);
    const newRev = os.agentRevisions.commit(os.tenant, ag.id, before, manifestToSnapshot(next, target.claudeMd), `revert to rev ${rev}`, me.email);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'agent.config.reverted', data: { agent: ag.id, toRev: rev, rev: newRev } });
    return sendJson(res, 200, { ok: true, id: ag.id, toRev: rev, rev: newRev });
  }

  // ── workspace runtime defaults (the fleet-wide model/effort/permission fallback) — owner/admin only ──
  if (method === 'GET' && p === '/api/settings/runtime-defaults') {
    return sendJson(res, 200, { ...os.settings.runtimeDefaults(), ...os.settings.runtimeDefaultsMeta() });
  }
  if (method === 'PUT' && p === '/api/settings/runtime-defaults') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req);
    const { tuning, error: tErr } = sanitizeRuntimeTuning(b, undefined, { styles: os.outputStyles.names() });
    if (tErr) return sendJson(res, 400, { error: tErr });
    const saved = os.settings.setRuntimeDefaults(tuning, me.email);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.runtimeDefaults.updated', data: { ...tuning } });
    // A style this box's `claude` is too old for still saves — boxes get upgraded and a fleet default
    // must be settable ahead of a rollout — but it is never applied silently. See outputStyleWarning.
    return sendJson(res, 200, { ok: true, ...saved, warning: tuning.outputStyle ? outputStyleWarning(tuning.outputStyle) : undefined });
  }

  // ── which output styles is the fleet actually running? COUNTS ONLY, deliberately. Two ancestors of
  //    this route reported cost: /api/settings/verbosity-savings (retired v0.389.0 — `output_tokens` is
  //    ~85% tool-call arguments, so it could not measure the narration it claimed to) and the adoption
  //    route that replaced it. The effect question belongs to a controlled experiment
  //    (`npm run bench:output-style`), never to a query over live traffic. Read-only, owner/admin.
  if (method === 'GET' && p === '/api/settings/output-style-adoption') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const days = Math.max(1, Math.min(Math.floor(Number(url.searchParams.get('days')) || 30), 365));
    return sendJson(res, 200, outputStyleAdoption(os.db, days));
  }

  // ── the output-style library: Claude Code's built-ins + this workspace's custom styles ──
  //    A style is a system-prompt shape (role/tone/response format), NOT project context (that's the
  //    agent prompt) and NOT a procedure (that's a skill). Owner/admin to write, any member to read —
  //    the picker on an agent's runtime card needs the list.
  if (method === 'GET' && p === '/api/output-styles') {
    const custom = os.outputStyles.list();
    return sendJson(res, 200, {
      builtin: BUILTIN_OUTPUT_STYLES.map((b) => ({ ...b, warning: outputStyleWarning(b.name) })),
      custom,
      enabled: os.outputStyles.enabled,
    });
  }
  if (method === 'GET' && p.startsWith('/api/output-styles/')) {
    const name = decodeURIComponent(p.slice('/api/output-styles/'.length));
    const style = os.outputStyles.get(name);
    if (!style) return sendJson(res, 404, { error: `output style "${name}" not found` });
    return sendJson(res, 200, style);
  }
  if (method === 'PUT' && p.startsWith('/api/output-styles/')) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const name = decodeURIComponent(p.slice('/api/output-styles/'.length));
    if (!validOutputStyleName(name)) return sendJson(res, 400, { error: `"${name}" is not a valid output-style name` });
    const b = await readBody(req);
    const content = typeof b.content === 'string' && b.content.trim()
      ? b.content
      : starterOutputStyle(name, typeof b.description === 'string' ? b.description : '');
    try {
      const saved = os.outputStyles.save(name, content);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'output-style.saved', data: { name, bytes: saved.bytes, keepCodingInstructions: saved.keepCodingInstructions } });
      // `keep-coding-instructions: false` is the frontmatter DEFAULT, and it removes Claude Code's
      // software-engineering instructions from every agent that selects this style. Silent in the CLI,
      // so it is said out loud here.
      const warning = saved.keepCodingInstructions
        ? undefined
        : 'this style omits `keep-coding-instructions: true`, so an agent using it loses Claude Code\'s built-in software-engineering instructions.';
      return sendJson(res, 200, { ok: true, ...saved, warning });
    } catch (e) {
      return sendJson(res, 400, { error: String((e as Error).message || e) });
    }
  }
  if (method === 'DELETE' && p.startsWith('/api/output-styles/')) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const name = decodeURIComponent(p.slice('/api/output-styles/'.length));
    if (!os.outputStyles.remove(name)) return sendJson(res, 404, { error: `output style "${name}" not found` });
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'output-style.deleted', data: { name } });
    // Agents pinned to it keep the name on disk and fall back to Default at launch (an unknown style is
    // silently ignored). Naming them is what makes that recoverable instead of mysterious.
    const orphaned = [...os.agents.values()].filter((a) => a.outputStyle === name).map((a) => a.id);
    return sendJson(res, 200, { ok: true, orphaned });
  }

  // ── fleet-wide sub-agent posture ('all' | 'none') — owner/admin only ──
  //    'all' (default): every agent may spawn every willing teammate as a native sub-agent; 'none':
  //    only teammates an agent explicitly lists in usableSubagents. Applies at each session launch.
  if (method === 'GET' && p === '/api/settings/subagent-default') {
    return sendJson(res, 200, { mode: os.settings.subagentDefault() });
  }
  if (method === 'PUT' && p === '/api/settings/subagent-default') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req);
    const mode = b.mode === 'none' ? 'none' : 'all';
    os.settings.setSubagentDefault(mode, me.email);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.subagentDefault.updated', data: { mode } });
    return sendJson(res, 200, { ok: true, mode });
  }

  // ── cross-agent edit trust: what a proposing agent's maturity earns it (agent_propose_update) ──
  //    Three tiers — refuse below `minMaturity`, owner review in the middle, self-apply at/above
  //    `autoApplyAt` (when `autoApply` is on). Read on every propose call; owner/admin may retune.
  if (method === 'GET' && p === '/api/settings/agent-proposal-trust') {
    return sendJson(res, 200, { trust: os.settings.agentProposalTrust() });
  }
  if (method === 'PUT' && p === '/api/settings/agent-proposal-trust') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req) as Partial<Record<'minMaturity' | 'autoApplyAt' | 'autoApply', unknown>>;
    const trust = os.settings.setAgentProposalTrust(sanitizeAgentProposalTrust({ ...os.settings.agentProposalTrust(), ...b }), me.email);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.agentProposalTrust.updated', data: { ...trust } });
    return sendJson(res, 200, { ok: true, trust });
  }

  // ── commit/PR attribution: what agents put in the commits + PRs they author (default session-link) ──
  if (method === 'GET' && p === '/api/settings/commit-attribution') {
    return sendJson(res, 200, { mode: os.settings.commitAttribution() });
  }
  if (method === 'PUT' && p === '/api/settings/commit-attribution') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req) as { mode?: unknown };
    if (b.mode !== 'none' && b.mode !== 'session-link') return sendJson(res, 400, { error: "mode must be 'session-link' or 'none'" });
    const mode = os.settings.setCommitAttribution(b.mode, me.email);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.commitAttribution.updated', data: { mode } });
    return sendJson(res, 200, { ok: true, mode });
  }

  // ── task proposals: do agent-filed board items wait for a human's accept (default on) ──
  if (method === 'GET' && p === '/api/settings/task-proposals') {
    return sendJson(res, 200, { enabled: os.settings.taskProposalsEnabled() });
  }
  if (method === 'PUT' && p === '/api/settings/task-proposals') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req) as { enabled?: unknown };
    if (typeof b.enabled !== 'boolean') return sendJson(res, 400, { error: 'enabled must be a boolean' });
    const enabled = os.settings.setTaskProposalsEnabled(b.enabled, me.email);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.taskProposals.updated', data: { enabled } });
    return sendJson(res, 200, { ok: true, enabled });
  }

  // ── sessions-list money column (cost / tokens / both) — a workspace-wide viewing preference ──
  if (method === 'PUT' && p === '/api/settings/session-metrics') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req) as { value?: string };
    const sessionMetrics = os.settings.setSessionMetrics(String(b?.value ?? ''), me.email);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.sessionMetrics.updated', data: { value: sessionMetrics } });
    return sendJson(res, 200, { ok: true, sessionMetrics });
  }

  // ── request timings: which endpoint costs the most, and whether it's the endpoint's fault ──
  // Ordered by TOTAL handler time (a cheap route called constantly outranks a slow one called once).
  // `loop` is event-loop lag sampled independently of traffic: high lag with low handler times means the
  // blocking work is a timer/sweep, not a route. Process-wide, in-memory, resets on restart.
  if (method === 'GET' && p === '/api/metrics/requests') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 40));
    return sendJson(res, 200, requestMetrics.snapshot(limit));
  }
  // Per-agent tool usage, the DURABLE counterpart to the in-memory request metrics above. Answers "which
  // tools does this agent actually use" — including the READ tools nothing else can see, since the
  // loopback tools bypass the gate and only the writing ones audit. Flushed on a timer, so the newest
  // minute may be missing; `?flush=1` forces the pending counts down first for an exact read.
  if (method === 'GET' && p === '/api/metrics/tools') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    if (url.searchParams.get('flush') === '1') { try { toolUsage.flush(os.tenant, os.db); } catch { /* best-effort */ } }
    const days = Math.min(365, Math.max(1, Number(url.searchParams.get('days')) || 30));
    const rows = readToolUsage(os.db, os.tenant, days);
    // Roll the day buckets up per (agent, tool) and per tool, so the caller gets the two questions it
    // actually asks without re-summing client-side.
    const byAgent: Record<string, Record<string, number>> = {};
    const byTool: Record<string, number> = {};
    for (const r of rows) {
      (byAgent[r.agent] ??= {})[r.tool] = (byAgent[r.agent]?.[r.tool] ?? 0) + r.n;
      byTool[r.tool] = (byTool[r.tool] ?? 0) + r.n;
    }
    return sendJson(res, 200, { days, agents: Object.keys(byAgent).length, tools: Object.keys(byTool).length, byTool, byAgent, pending: toolUsage.pendingCount() });
  }
  if (method === 'POST' && p === '/api/metrics/requests/reset') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    requestMetrics.reset();
    return sendJson(res, 200, { ok: true });
  }

  // ── audit MIRROR retention (days). Bounds the queryable copy only; the JSONL system-of-record is never
  // touched, which is what makes a retention window safe to offer at all. 0 = keep everything. ──
  if (method === 'PUT' && p === '/api/settings/audit-retention') {
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
    const b = await readBody(req) as { days?: unknown };
    const days = os.settings.setAuditRetentionDays(Number(b?.days), me.email);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.auditRetention.updated', data: { keepDays: days } });
    // Apply immediately (batched) so an operator lowering the window sees it take effect, not next hour.
    const dropped = pruneAuditMirror(os.db, days);
    return sendJson(res, 200, { ok: true, auditRetentionDays: days, pruned: dropped });
  }

  // ── Overview page: which goal is the main one ──
  if (p === '/api/overview' && (method === 'GET' || method === 'PUT')) {
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
    if (method === 'GET') {
      const cfg = os.settings.overview();
      const since = Date.now() - 400 * 86_400_000;
      const history = (id: string) => os.goals.readings(id, 2000).filter((r) => r.at >= since);
      const main = cfg.mainGoalId ? os.goals.get(cfg.mainGoalId) : null;
      const readings = main?.metric ? history(main.id) : [];
      const trends = Object.fromEntries(os.goals.measured(os.tenant).flatMap((g) => {
        const t = trend(g.id === main?.id ? readings : history(g.id), g.metric!.direction);
        return t ? [[g.id, t]] : [];
      }));
      // A number nobody has updated has no pace to project.
      const live = main?.status === 'active' && main.dueAt && os.goals.metricStatus(main.id)?.verdict !== 'unmeasured';
      const gaps = Object.fromEntries(os.goals.measured(os.tenant).map((g) => [g.id, { ...betGap(os, g), askedAt: lastBetAsk(os, g.id) }]));
      return sendJson(res, 200, { ...cfg, trends, readings, gaps, forecast: live ? forecast(trends[main.id], main.dueAt!) : null });
    }
    let cfg;
    try { cfg = parseOverview(await readBody(req), (id) => !!os.goals.get(id)); }
    catch (e) { return sendJson(res, 400, { error: (e as Error).message }); }
    const saved = os.settings.setOverview(cfg, me.email);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.overview.updated', data: { mainGoalId: saved.mainGoalId } });
    return sendJson(res, 200, saved);
  }

  // ── live bets per goal (docs/bets-plan.md) ──
  // Owner/admin knob. The cap is an attribution guard, but a goal that is regressing in a lever with no
  // free slot is held back by it — so it is tunable, bounded by MAX_LIVE_BETS_CEILING. Reports the raw
  // override AND what the store will actually enforce, because those differ whenever a value is clamped.
  if (method === 'GET' && p === '/api/settings/bets') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, {
      value: os.settings.betsLiveCap(),
      resolved: os.bets.maxLiveBets(),
      default: MAX_LIVE_BETS,
      ceiling: MAX_LIVE_BETS_CEILING,
      source: os.settings.betsLiveCap() != null ? 'setting' : 'default',
    });
  }
  if (method === 'PUT' && p === '/api/settings/bets') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req) as { value?: unknown };
    if ('value' in b) {
      const raw = b.value;
      const clear = raw === null || raw === '';
      const n = clear ? null : Number(raw);
      // Out of range is a 400 rather than a silent clamp: an operator who asks for 20 should be told the
      // ceiling, not handed 8 and left believing they got 20.
      if (!clear && (!Number.isFinite(n as number) || (n as number) < 1 || (n as number) > MAX_LIVE_BETS_CEILING)) {
        return sendJson(res, 400, { error: `value must be an integer 1-${MAX_LIVE_BETS_CEILING}, or null to use the default (${MAX_LIVE_BETS})` });
      }
      const saved = os.settings.setBetsLiveCap(clear ? null : (n as number), me.email);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.betsCap.updated', data: { value: saved, resolved: resolveLiveBetCap(saved) } });
    }
    return sendJson(res, 200, { ok: true, value: os.settings.betsLiveCap(), resolved: os.bets.maxLiveBets(), default: MAX_LIVE_BETS, ceiling: MAX_LIVE_BETS_CEILING });
  }

  // ── whole-box concurrency cap (docs/concurrency-cap-plan.md Phase 1) ──
  // The effective cap resolves env → operator Settings → RAM-derived default (single source of truth =
  // Automations.concurrencyCap). Reports the resolved value + its source + the live running count so the
  // console can show "N / cap running" and whether an env var is pinning it.
  if (method === 'GET' && p === '/api/settings/concurrency') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const env = process.env.AOS_MAX_CONCURRENT_SESSIONS;
    const envLocked = env !== undefined && env.trim() !== '' && Number.isFinite(Number(env)) && Number(env) >= 0;
    const value = os.settings.maxConcurrentSessions(); // operator override (null = unset)
    const resolved = autos.concurrencyCap();           // effective cap the scheduler enforces (0 = unlimited)
    const source = envLocked ? 'env' : value != null ? 'setting' : 'derived';
    return sendJson(res, 200, { value, resolved, derived: derivedConcurrencyCap(), source, envLocked, alive: tm.aliveSessionCount(), admitted: tm.admissionSessionCount(), parked: tm.parkedSessionCount(), idleHours: os.settings.interactiveIdleTimeoutHours(), archiveAfterDays: os.settings.sessionArchiveAfterDays(), unattendedMaxHours: os.settings.unattendedMaxHours(), unattendedNoProgressMinutes: os.settings.unattendedNoProgressMinutes(), blockedMaxHours: os.settings.blockedMaxHours(), claimedMaxHours: os.settings.claimedMaxHours(), interactiveMaxHours: os.settings.interactiveMaxHours() });
  }
  if (method === 'PUT' && p === '/api/settings/concurrency') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req) as { value?: unknown; idleHours?: unknown; unattendedMaxHours?: unknown; unattendedNoProgressMinutes?: unknown; blockedMaxHours?: unknown; claimedMaxHours?: unknown; interactiveMaxHours?: unknown };
    // Cap: `null`/'' clears the override (→ derived default); 0 = unlimited; N>0 = cap. Only touched when the
    // key is present, so a PUT that only sets idleHours leaves the cap alone.
    if ('value' in b) {
      const raw = b.value;
      const clear = raw === null || raw === '';
      const n = clear ? null : Number(raw);
      if (!clear && (!Number.isFinite(n as number) || (n as number) < 0)) return sendJson(res, 400, { error: 'value must be a non-negative integer, 0 (unlimited), or null (use default)' });
      const saved = os.settings.setMaxConcurrentSessions(clear ? null : (n as number), me.email);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.concurrency.updated', data: { value: saved } });
    }
    // Idle-interactive reaper timeout (hours): 0 = off; else clamped 1h–30d. Present-only, same as above.
    if ('idleHours' in b) {
      const h = Number(b.idleHours);
      if (!Number.isFinite(h) || h < 0) return sendJson(res, 400, { error: 'idleHours must be a non-negative number (0 = off)' });
      const savedH = os.settings.setInteractiveIdleTimeoutHours(h, me.email);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.interactiveIdle.updated', data: { idleHours: savedH } });
    }
    // Hard max-runtime backstop for headless/unattended runs (hours): 0 = off; else clamped 1h–30d. Present-only.
    if ('unattendedMaxHours' in b) {
      const h = Number(b.unattendedMaxHours);
      if (!Number.isFinite(h) || h < 0) return sendJson(res, 400, { error: 'unattendedMaxHours must be a non-negative number (0 = off)' });
      const savedH = os.settings.setUnattendedMaxHours(h, me.email);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.unattendedMax.updated', data: { unattendedMaxHours: savedH } });
    }
    // No-progress backstop for headless runs (minutes): 0 = off; else clamped 5m–24h. Present-only.
    if ('unattendedNoProgressMinutes' in b) {
      const m = Number(b.unattendedNoProgressMinutes);
      if (!Number.isFinite(m) || m < 0) return sendJson(res, 400, { error: 'unattendedNoProgressMinutes must be a non-negative number (0 = off)' });
      const savedM = os.settings.setUnattendedNoProgressMinutes(m, me.email);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.noProgress.updated', data: { unattendedNoProgressMinutes: savedM } });
    }
    // Blocked-on-a-human ceiling (hours): 0 = off. This key was already declared in the body type and read
    // back in the response, but had no handler — so a PUT setting it returned 200 with the value silently
    // unchanged. Present-only, like the rest.
    if ('blockedMaxHours' in b) {
      const h = Number(b.blockedMaxHours);
      if (!Number.isFinite(h) || h < 0) return sendJson(res, 400, { error: 'blockedMaxHours must be a non-negative number (0 = off)' });
      const savedH = os.settings.setBlockedMaxHours(h, me.email);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.blockedMax.updated', data: { blockedMaxHours: savedH } });
    }
    // Claim ceiling (hours): how long a claimed-but-untouched session keeps its take-over exemption. 0 = off.
    if ('interactiveMaxHours' in b) {
      const h = Number(b.interactiveMaxHours);
      if (!Number.isFinite(h) || h < 0) return sendJson(res, 400, { error: 'interactiveMaxHours must be a non-negative number (0 = off)' });
      const savedH = os.settings.setInteractiveMaxHours(h, me.email);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.interactiveMax.updated', data: { interactiveMaxHours: savedH } });
    }
    // Auto-archive age (days): 0 = off; else clamped 7–365. Present-only.
    if ('archiveAfterDays' in b) {
      const d = Number((b as { archiveAfterDays?: unknown }).archiveAfterDays);
      if (!Number.isFinite(d) || d < 0) return sendJson(res, 400, { error: 'archiveAfterDays must be a non-negative number (0 = off)' });
      const saved = os.settings.setSessionArchiveAfterDays(d, me.email);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.sessionArchive.updated', data: { archiveAfterDays: saved } });
    }
    if ('claimedMaxHours' in b) {
      const h = Number(b.claimedMaxHours);
      if (!Number.isFinite(h) || h < 0) return sendJson(res, 400, { error: 'claimedMaxHours must be a non-negative number (0 = off)' });
      const savedH = os.settings.setClaimedMaxHours(h, me.email);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.claimedMax.updated', data: { claimedMaxHours: savedH } });
    }
    return sendJson(res, 200, { ok: true, value: os.settings.maxConcurrentSessions(), resolved: autos.concurrencyCap(), derived: derivedConcurrencyCap(), idleHours: os.settings.interactiveIdleTimeoutHours(), archiveAfterDays: os.settings.sessionArchiveAfterDays(), unattendedMaxHours: os.settings.unattendedMaxHours(), unattendedNoProgressMinutes: os.settings.unattendedNoProgressMinutes(), blockedMaxHours: os.settings.blockedMaxHours(), claimedMaxHours: os.settings.claimedMaxHours() });
  }

  // ── Runtime account POOL (launch-time credential rotation) — owner-managed ──────────────
  // A per-runtime pool of credentials the launcher rotates so a session isn't spawned into an exhausted
  // usage quota. Empty pool = inert (box default). Never returns an api-key VALUE — only its vault ref.
  if (method === 'GET' && p === '/api/runtime-accounts') {
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
    // Kick a background re-probe of any account whose usage snapshot has gone stale, so the percentages on
    // this table are about the CURRENT quota window rather than whenever a human last hit Refresh. Fire and
    // forget: `accounts` below is the pre-probe reading, and `refreshing` tells the console to re-read once
    // the probes land (see src/edge/runtime-account-usage.ts).
    const { refreshing } = refreshStaleUsage(os);
    // Each credential-dir login's fixed refresh-token expiry, so the table can say "login expires in N
    // days" before the login dies rather than after (see src/edge/login-expiry.ts). Box default included:
    // on a box with no pool it is the only login there is.
    const expiryOf = (dir?: string) => { try { return dir ? loginExpiry(dir) : undefined; } catch { return undefined; } };
    const accounts = os.runtimeAccounts.list().map((a) => {
      const e = a.kind === 'oauth' && a.runtime === 'claude-code' ? expiryOf(a.configDir) : undefined;
      return e ? { ...a, loginExpiresAt: e.refreshExpiresAt, loginDead: e.dead } : a;
    });
    const boxDir = defaultClaudeDir();
    const boxExp = expiryOf(boxDir);
    const boxDefault = { dir: boxDir, loginExpiresAt: boxExp?.refreshExpiresAt, loginDead: boxExp?.dead };
    // `liveCredentialKinds` rides along so the console offers only kinds that actually launch, and badges any
    // pre-existing row of a kind that doesn't (added before the launcher knew the difference) as never-used.
    const runtimes = Object.values(CODING_RUNTIMES).map((s) => ({
      id: s.id, label: s.label, credentialEnv: s.credentialEnv, liveCredentialKinds: s.liveCredentialKinds,
      // Whether the console can produce a credential dir itself on THIS box (the flag is per-runtime,
      // but uid isolation rules it out per-deployment), so the UI offers the guided path only when it works.
      guidedLogin: tm.logins.supported(s.id).ok,
    }));
    // Runtimes with no account pool, signed in once for the whole box (antigravity) — shown and signed in
    // from this same card, next to Claude's box default login.
    const boxLogins = boxLoginStatus().map((b) => ({ ...b, canSignIn: tm.logins.supportedBox(b.id).ok }));
    return sendJson(res, 200, { accounts, runtimes, logins: tm.logins.list(), refreshing, boxDefault, boxLogins });
  }
  // ── runtime presence + install ──────────────────────────────────────────────────────────────────
  // Which coding CLIs this box actually HAS. Read by Settings → Runtimes and by the agent runtime
  // picker, so switching an agent to a runtime that isn't installed offers to install it instead of
  // producing a session that parks on "the 'x' CLI is not on PATH".
  // Admin-readable (any admin manages agents, and this only reports presence + a version string).
  if (method === 'GET' && p === '/api/runtimes') {
    if (me.role !== 'owner' && me.role !== 'admin') return sendJson(res, 403, { error: 'admin required' });
    return sendJson(res, 200, { runtimes: runtimePresence() });
  }
  if (method === 'POST' && /^\/api\/runtimes\/[^/]+\/install$/.test(p)) {
    // Owner only: this installs a global npm package on the HOST. It is a persistent change to the
    // box (not a per-session effect), so it sits at the same bar as managing the credential pool.
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
    const id = decodeURIComponent(p.split('/')[3] ?? '');
    if (!isCodingRuntime(id as RuntimeId)) return sendJson(res, 400, { error: `unknown runtime: ${id}` });
    const spec = CODING_RUNTIMES[id as CodingRuntimeId];
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'runtime.install.started', data: { runtime: id, command: spec.install.join(' ') } });
    const result = await installRuntime(id);
    os.audit.append({
      ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email,
      type: result.ok ? 'runtime.install.succeeded' : 'runtime.install.failed',
      data: { runtime: id, version: result.version, error: result.error },
    });
    return sendJson(res, result.ok ? 200 : 500, result);
  }
  // One-per-box sign-in (`CodingRuntimeSpec.boxLogin` — antigravity): the console drives the runtime's OWN
  // login, and the credential file it writes is moved to where every session reads it. Owner-only, like
  // install: it changes the box, and on a multi-tenant box every tenant shares it (same OS user). Poll,
  // code and cancel go through the guided-login routes below — same manager, same state machine.
  if (method === 'POST' && /^\/api\/runtimes\/[^/]+\/login$/.test(p)) {
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
    const id = decodeURIComponent(p.split('/')[3] ?? '');
    if (!isCodingRuntime(id as RuntimeId)) return sendJson(res, 400, { error: `unknown runtime: ${id}` });
    const present = runtimePresence().find((r) => r.id === id);
    if (!present?.installed) return sendJson(res, 400, { error: `${CODING_RUNTIMES[id as CodingRuntimeId].label} is not installed on this box — install it first` });
    try {
      const login = tm.logins.startBox(id as CodingRuntimeId);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'runtime.box.login.requested', data: { runtime: id, loginId: login.id } });
      return sendJson(res, 200, { ok: true, login });
    } catch (e) { return sendJson(res, 400, { error: (e as Error).message }); }
  }
  if (method === 'POST' && p === '/api/runtime-accounts') {
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
    const b = await readBody(req) as { runtime?: unknown; name?: unknown; kind?: unknown; configDir?: unknown; apiKeyRef?: unknown; token?: unknown };
    const runtime = String(b.runtime ?? '') as RuntimeId;
    if (!isCodingRuntime(runtime)) return sendJson(res, 400, { error: `unknown runtime: ${runtime}` });
    const name = String(b.name ?? '').trim();
    const kind = b.kind === 'apikey' ? 'apikey' : b.kind === 'token' ? 'token' : 'oauth';
    let apiKeyRef = b.apiKeyRef ? String(b.apiKeyRef) : undefined;
    // Refuse a credential the launcher can't actually authenticate this runtime with, BEFORE it enters the
    // pool. The provider probe below is not this check: it proves Anthropic accepts the value, not that the
    // interactive TUI the OS launches will use it (it won't — see CodingRuntimeSpec.liveCredentialKinds).
    // Adding one anyway produces the worst outcome: a console showing healthy rotation while every session
    // quietly runs on, and drains, the box's own account.
    const live = CODING_RUNTIMES[runtime].liveCredentialKinds;
    if (!live.includes(kind)) {
      const how = kind === 'token'
        ? `${CODING_RUNTIMES[runtime].label} only honours a pasted subscription token in print mode (\`claude -p\`), never in the interactive session the OS launches — it silently falls back to this box's own login.`
        : `${CODING_RUNTIMES[runtime].label} sessions can't be launched with a ${kind} credential.`;
      const fix = live.includes('oauth')
        ? ` Use a credential dir instead: run \`${CODING_RUNTIMES[runtime].credentialEnv.configDirVar}=<dir> ${CODING_RUNTIMES[runtime].bin} login\` once on this box, then add that <dir>.`
        : '';
      return sendJson(res, 400, { error: how + fix });
    }
    try {
      // A 'token' account carries the raw long-lived OAuth token (from `claude setup-token`): seal it in the
      // vault HERE (never stored on the row, never in audit) and hand the account only its key ref. The value
      // never leaves this call except into the encrypted vault.
      let check: RuntimeCheckResult | null = null;
      if (kind === 'token') {
        const token = String(b.token ?? '').trim();
        if (!name) return sendJson(res, 400, { error: 'account name required' });
        if (!token) return sendJson(res, 400, { error: 'token value required' });
        if (!CODING_RUNTIMES[runtime].credentialEnv.tokenVar) return sendJson(res, 400, { error: `${runtime} has no OAuth-token env — use an API key or credential dir instead` });
        // Validate the token against the provider BEFORE it enters the pool, so a mis-pasted value is
        // rejected here instead of silently sending every future session to /login. Claude-specific probe
        // (the OAuth-usage endpoint); other runtimes skip straight through. A definitive 401 blocks the add;
        // "couldn't verify" (network/429) is allowed through and badged — never wedge on a transient blip.
        if (runtime === 'claude-code') {
          check = await checkClaudeToken(token);
          if (check.ok === false) return sendJson(res, 400, { error: check.note });
        }
        const key = `runtime-token:${runtime}:${name}`;
        os.secrets.set(os.tenant, key, token, { principal: '*', updatedBy: me.email });
        apiKeyRef = key;
      }
      // A credential dir with no login in it is the one add-time mistake that reads as success and fails at
      // launch (the CLI opens its login picker and the session hangs), so reject it here with the exact
      // command that fixes it — the path is almost always right but `<runtime> login` was never run into it.
      if (kind === 'oauth') {
        const dir = b.configDir ? String(b.configDir) : '';
        if (!dir) return sendJson(res, 400, { error: 'credential dir path required' });
        if (!credentialDirHasLogin(runtime, dir)) {
          const { configDirVar, configDirFile } = CODING_RUNTIMES[runtime].credentialEnv;
          return sendJson(res, 400, { error: `no ${configDirFile} in ${dir} — run \`${configDirVar}=${dir} ${CODING_RUNTIMES[runtime].bin} login\` on this box first, then add it` });
        }
      }
      const acct = os.runtimeAccounts.add({ runtime, name, kind, configDir: b.configDir ? String(b.configDir) : undefined, apiKeyRef });
      // An oauth credential-dir carries a login token WITH the usage scope — probe it too so its usage shows
      // right after adding (non-blocking: a bad dir is just badged, not rejected — the operator set the path).
      if (!check && kind === 'oauth' && runtime === 'claude-code' && acct.configDir) {
        const dirTok = readConfigDirToken(acct.configDir);
        if (dirTok) check = await checkClaudeToken(dirTok, undefined, { configDir: acct.configDir });
      }
      // Persist the validation snapshot (health + weekly/session usage) so the console can show it right away;
      // if usage says a window is already exhausted, park the account limited until it resets.
      if (check) {
        os.runtimeAccounts.recordCheck(runtime, acct.name, { ok: check.ok, note: check.note, usage: check.usage });
        if (check.limitedUntil) os.runtimeAccounts.markLimited(runtime, acct.name, check.limitedUntil);
      }
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'runtime.account.added', data: { runtime, name: acct.name, kind, check: check ? { ok: check.ok, note: check.note } : undefined } });
      return sendJson(res, 200, { ok: true, account: os.runtimeAccounts.get(runtime, acct.name) });
    } catch (e) { return sendJson(res, 400, { error: (e as Error).message }); }
  }
  // ── Guided login: the console drives the runtime's OWN sign-in to produce a credential dir ──────
  // Owner-only, like every other pool mutation. The pasted OAuth code is a one-time credential: it goes
  // straight into the waiting pane and is never audited, logged or stored.
  if (method === 'POST' && p === '/api/runtime-accounts/login') {
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
    const b = await readBody(req) as { runtime?: unknown; name?: unknown };
    const runtime = String(b.runtime ?? '') as RuntimeId;
    if (!isCodingRuntime(runtime)) return sendJson(res, 400, { error: `unknown runtime: ${runtime}` });
    try {
      const login = tm.logins.start(runtime, String(b.name ?? ''));
      return sendJson(res, 200, { ok: true, login });
    } catch (e) { return sendJson(res, 400, { error: (e as Error).message }); }
  }
  {
    const ml = /^\/api\/runtime-accounts\/login\/([^/]+)(\/code)?$/.exec(p);
    if (ml) {
      if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
      const id = decodeURIComponent(ml[1]);
      if (method === 'GET' && !ml[2]) {
        const login = tm.logins.poll(id);
        if (!login) return sendJson(res, 404, { error: 'login not found' });
        // A finished login has just registered its account — hand it back so the console can show the
        // new row (with its usage badge) without a second round trip.
        const account = login.phase === 'done' ? os.runtimeAccounts.get(login.runtime, login.name) : null;
        return sendJson(res, 200, { ok: true, login, account });
      }
      if (method === 'POST' && ml[2]) {
        const b = await readBody(req) as { code?: unknown };
        try { return sendJson(res, 200, { ok: true, login: tm.logins.submitCode(id, String(b.code ?? '')) }); }
        catch (e) { return sendJson(res, 400, { error: (e as Error).message }); }
      }
      if (method === 'DELETE' && !ml[2]) { tm.logins.cancel(id); return sendJson(res, 200, { ok: true }); }
    }
  }
  {
    // Re-validate an existing token account on demand (the console's Refresh) — re-probe the vaulted token,
    // refresh its health + usage snapshot, and re-enable it if a previously-bad token now authenticates.
    const mc = /^\/api\/runtime-accounts\/([^/]+)\/([^/]+)\/check$/.exec(p);
    if (mc && method === 'POST') {
      if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
      const runtime = decodeURIComponent(mc[1]) as RuntimeId;
      const name = decodeURIComponent(mc[2]);
      if (!isCodingRuntime(runtime)) return sendJson(res, 400, { error: `unknown runtime: ${runtime}` });
      const acct = os.runtimeAccounts.get(runtime, name);
      if (!acct) return sendJson(res, 404, { error: 'account not found' });
      if (runtime !== 'claude-code' || acct.kind === 'apikey') return sendJson(res, 400, { error: 'refresh is only available for Claude subscription-token / credential-dir accounts' });
      // token kind → the vaulted setup-token; oauth kind → the login token inside its credential dir.
      const token = acct.kind === 'token'
        ? (acct.apiKeyRef ? os.secrets.getSync(os.tenant, '*', acct.apiKeyRef) : undefined)
        : (acct.configDir ? readConfigDirToken(acct.configDir) : undefined);
      if (!token) {
        // A Keychain-stored login with no readable value means this process is in a Background security
        // session with the login keychain locked (an ssh shell, a LaunchDaemon) — NOT that the credential is
        // missing. `claude` reads it through the same locked keychain, so a session launched from here would
        // also come up "Not logged in": say the actual cause rather than badging the account broken.
        const keychained = acct.kind === 'oauth' && !!acct.configDir && keychainHasLogin(acct.configDir);
        return sendJson(res, 400, {
          error: acct.kind === 'token' ? 'token value not found in the vault'
            : keychained ? 'this account’s login is in the macOS Keychain, but this process cannot read it — the login keychain is locked for its security session. Run the server as a LaunchAgent in the GUI (Aqua) session; a run launched from here would fail to authenticate too'
            : 'no .credentials.json found in the credential dir',
        });
      }
      // Pass the credential dir so an EXPIRED-but-refreshable access token is reported as such rather than
      // as a dead credential (see configDirCanRefresh) — the manual Refresh button must not tell an operator
      // to re-run `claude setup-token` for an account that fixes itself on its next launch.
      const check = await checkClaudeToken(token, undefined, { configDir: acct.configDir });
      os.runtimeAccounts.recordCheck(runtime, name, { ok: check.ok, note: check.note, usage: check.usage });
      // A now-valid token re-enables a previously auto-disabled account; usage-exhaustion re-parks it limited.
      if (check.ok === true && !acct.enabled && acct.checkOk === false) os.runtimeAccounts.setEnabled(runtime, name, true);
      // Status reconciliation is the whole point of Refresh: an exhausted window re-parks it limited, while a
      // token that authenticates with NO exhausted window clears a stale limit (recordCheck only touches the
      // usage snapshot, so without this a healthy probe updated the % but left "limited · resets …" frozen).
      if (check.limitedUntil) os.runtimeAccounts.markLimited(runtime, name, check.limitedUntil);
      else if (check.ok === true) os.runtimeAccounts.clearLimit(runtime, name);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'runtime.account.checked', data: { runtime, name, ok: check.ok, note: check.note } });
      return sendJson(res, 200, { ok: true, account: os.runtimeAccounts.get(runtime, name), check: { ok: check.ok, note: check.note } });
    }
  }
  {
    const m = /^\/api\/runtime-accounts\/([^/]+)\/([^/]+)$/.exec(p);
    if (m && (method === 'PATCH' || method === 'DELETE')) {
      if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
      const runtime = decodeURIComponent(m[1]) as RuntimeId;
      const name = decodeURIComponent(m[2]);
      if (!isCodingRuntime(runtime)) return sendJson(res, 400, { error: `unknown runtime: ${runtime}` });
      if (method === 'DELETE') {
        const acct = os.runtimeAccounts.get(runtime, name);
        os.runtimeAccounts.remove(runtime, name);
        // A 'token' account OWNS the vaulted value the add-handler sealed under this exact key — drop it so a
        // removed account leaves no orphaned secret. An 'apikey' account only REFERENCES a user-managed vault
        // key (apiKeyRef), and 'oauth' has none, so neither is touched.
        if (acct?.kind === 'token') os.secrets.delete(os.tenant, `runtime-token:${runtime}:${name}`, '*');
        // An 'oauth' account's credential DIR is deliberately left on disk: it may still be in use by a
        // session that is mid-run, and it holds that account's transcripts. It is reclaimed lazily instead —
        // a guided login that targets the same dir archives the orphan aside (see RuntimeLoginManager.start),
        // so removing an account never blocks re-adding it under the same name.
        os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'runtime.account.removed', data: { runtime, name } });
        return sendJson(res, 200, { ok: true });
      }
      const b = await readBody(req) as { enabled?: unknown };
      if ('enabled' in b) os.runtimeAccounts.setEnabled(runtime, name, !!b.enabled);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'runtime.account.updated', data: { runtime, name, enabled: !!b.enabled } });
      return sendJson(res, 200, { ok: true, account: os.runtimeAccounts.get(runtime, name) });
    }
  }

  // ── UI branding (per-tenant accent colour + favicon badge) — owner/admin edits ──
  // The public read is GET /api/branding (above the member gate); this is the admin editor surface.
  if (method === 'GET' && p === '/api/settings/branding') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, { ...os.settings.branding(), ...os.settings.brandingMeta() });
  }
  if (method === 'PUT' && p === '/api/settings/branding') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req);
    const saved = os.settings.setBranding(sanitizeBranding(b as Partial<Record<keyof Branding, unknown>>), me.email);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.branding.updated', data: { ...saved } });
    return sendJson(res, 200, { ok: true, ...saved });
  }

  // ── two-factor reminder cadence (owner/admin) ──
  if (method === 'GET' && p === '/api/settings/two-factor') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const members = os.team.listMembers().filter((m) => m.status === 'active');
    const on = new Set(os.mfa.enabledMemberIds());
    return sendJson(res, 200, { ...os.settings.twoFactorPolicy(), adoption: { enabled: members.filter((m) => on.has(m.id)).length, members: members.length } });
  }
  if (method === 'PUT' && p === '/api/settings/two-factor') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const saved = os.settings.setTwoFactorPolicy(await readBody(req), me.email);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.two_factor.updated', data: { ...saved } });
    return sendJson(res, 200, { ok: true, ...saved });
  }

  // ── governance thresholds (the numeric caps the never-tier policy rules read) ──
  if (method === 'GET' && p === '/api/settings/governance') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, { ...os.settings.governanceThresholds(), hostGovernanceEnabled: os.settings.hostGovernanceEnabled(), semanticGuardEnabled: os.settings.semanticGuardEnabled(), fileWriteGuardEnabled: os.settings.fileWriteGuardEnabled(), driftMode: os.settings.driftMode(), ...os.settings.governanceMeta() });
  }
  if (method === 'PUT' && p === '/api/settings/governance') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req);
    const saved = os.settings.setGovernanceThresholds(
      { moneyCapUsd: Number(b.moneyCapUsd), bulkDeleteCount: Number(b.bulkDeleteCount), emailBulkCap: Number(b.emailBulkCap) },
      me.email,
    );
    // Host-egress governance master switch (owner-only, since it changes WHAT gates). Only touched when
    // the field is present, so a thresholds-only save leaves it unchanged.
    if (typeof b.hostGovernanceEnabled === 'boolean') {
      if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required to change host governance' });
      os.settings.setHostGovernanceEnabled(b.hostGovernanceEnabled, me.email);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.host_governance.updated', data: { enabled: b.hostGovernanceEnabled } });
    }
    // Semantic-guard master switch — owner-only for the same reason (it changes WHAT gates). Present-only.
    if (typeof b.fileWriteGuardEnabled === 'boolean') {
      os.settings.setFileWriteGuardEnabled(b.fileWriteGuardEnabled, me.email);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.file_write_guard.updated', data: { enabled: b.fileWriteGuardEnabled } });
    }
    if (typeof b.semanticGuardEnabled === 'boolean') {
      if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required to change the semantic guard' });
      os.settings.setSemanticGuardEnabled(b.semanticGuardEnabled, me.email);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.semantic_guard.updated', data: { enabled: b.semanticGuardEnabled } });
    }
    // Drift focus check mode. Advisory (it never gates an effect), so owner OR admin — whoever reaches this
    // route. Present-only, and an unknown value is refused rather than silently read back as the default.
    if (b.driftMode !== undefined) {
      if (b.driftMode !== 'off' && b.driftMode !== 'observe' && b.driftMode !== 'nudge') return sendJson(res, 400, { error: 'driftMode must be off, observe or nudge' });
      os.settings.setDriftMode(b.driftMode, me.email);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.drift_mode.updated', data: { mode: b.driftMode } });
    }
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.governance.updated', data: { ...saved } });
    return sendJson(res, 200, { ok: true, ...saved, hostGovernanceEnabled: os.settings.hostGovernanceEnabled(), semanticGuardEnabled: os.settings.semanticGuardEnabled(), fileWriteGuardEnabled: os.settings.fileWriteGuardEnabled(), driftMode: os.settings.driftMode() });
  }

  // ── custom governance patterns (operator regex → boolean fact the enricher sets, policy gates on) ──
  if (method === 'GET' && p === '/api/settings/enrich-patterns') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, { patterns: os.settings.enrichPatterns() });
  }
  if (method === 'PUT' && p === '/api/settings/enrich-patterns') {
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' }); // patterns govern what gates → owner only
    const b = await readBody(req);
    try {
      const saved = os.settings.setEnrichPatterns(Array.isArray(b.patterns) ? b.patterns : [], me.email);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.enrich_patterns.updated', data: { count: saved.length } });
      return sendJson(res, 200, { ok: true, patterns: saved });
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }

  // ── email org domains (internal recipients → email.send is green; external → yellow) ──
  if (method === 'GET' && p === '/api/settings/email-domains') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, { orgDomains: os.settings.emailOrgDomains(), ...os.settings.emailOrgDomainsMeta() });
  }
  if (method === 'PUT' && p === '/api/settings/email-domains') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req);
    const input = Array.isArray(b.orgDomains)
      ? (b.orgDomains as unknown[]).map(String)
      : typeof b.orgDomains === 'string'
        ? b.orgDomains.split(',')
        : [];
    const saved = os.settings.setEmailOrgDomains(input, me.email);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'settings.email_domains.updated', data: { orgDomains: saved } });
    return sendJson(res, 200, { ok: true, orgDomains: saved });
  }

  // ── kill switch (workspace emergency stop — gate denies everything while engaged) ──
  if (method === 'GET' && p === '/api/settings/kill-switch') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, os.settings.killSwitch());
  }
  if (method === 'POST' && p === '/api/settings/kill-switch') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req);
    const engaged = b.engaged === true;
    const state = os.settings.setKillSwitch(engaged, typeof b.reason === 'string' ? b.reason : undefined, me.email);
    // On engage, optionally halt running sessions (default true) so nothing keeps running mid-task —
    // a frozen gate only stops the NEXT gated action. Releasing leaves sessions stopped; respawn to resume.
    let halted = 0;
    if (engaged && b.haltSessions !== false) halted = tm.stopAllRunning(me.email);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: engaged ? 'killswitch.engaged' : 'killswitch.released', data: { reason: state.reason, halted } });
    return sendJson(res, 200, { ok: true, ...state, halted });
  }

  // ── host resource metrics (Settings → System: RAM / CPU / uptime) ──
  if (method === 'GET' && p === '/api/system') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, await systemMetrics(tm));
  }
  // ── native system dependencies (tmux/ttyd/claude/git) — "is the box set up to run sessions?" ──
  if (method === 'GET' && p === '/api/deps') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    // Presence is local + sync; freshness asks the npm registry, cached for an hour (`?force=1` re-asks).
    const report = await checkDepUpdates(checkDeps(), url.searchParams.get('force') === '1');
    return sendJson(res, 200, { ...report, watch: os.settings.runtimeWatch(), gateReviewedVersion: os.settings.gateReviewedRuntimeVersion() });
  }
  // Upgrade one npm-installed dep in place (`npm install -g <pkg>@latest`). Owner-gated — it mutates the
  // box's global node prefix — same posture as the package-manager install above.
  if (method === 'POST' && p === '/api/deps/update') {
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
    const bin = String((await readBody(req)).bin || '');
    if (!bin) return sendJson(res, 400, { error: 'bin required' });
    const result = await updateNpmDep(bin);
    const after = result.report.deps.find((d) => d.bin === bin);
    // An owner upgrading the runtime by hand is the same act of review as approving the watcher's card,
    // so it stamps the same version. Otherwise the next watch card would tell someone who just upgraded
    // that the gate was last signed off several versions ago.
    if (result.ok && bin === 'claude' && after?.version) os.settings.setGateReviewedRuntimeVersion(after.version, me.email);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'system.deps.updated', data: { bin, ok: result.ok, version: after?.version, latest: after?.latest } });
    return sendJson(res, 200, result);
  }
  // The agent-runtime CLI WATCHER's config — whether this box says anything when its `claude` falls
  // behind the registry, and whether it may upgrade in place on an owner's approval. Owner-only: a CLI
  // upgrade can widen what runs ungoverned (see edge/runtime-update-watch.ts).
  if (method === 'POST' && p === '/api/runtime/watch') {
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
    const b = await readBody(req);
    if (b.mode != null && !['off', 'notify', 'ask'].includes(String(b.mode))) return sendJson(res, 400, { error: 'mode must be off, notify or ask' });
    const watch = os.settings.setRuntimeWatch({ mode: b.mode as never, everyHours: b.everyHours != null ? Number(b.everyHours) : undefined }, me.email);
    os.audit.append({ ts: Date.now(), runId: 'runtime-update', tenant: os.tenant, principal: me.email, type: 'runtime.watch.configured', data: { ...watch } });
    return sendJson(res, 200, { ok: true, watch });
  }
  // Run one runtime-watch pass NOW (owner/admin). `force` runs it even when the watcher is off.
  if (method === 'POST' && p === '/api/runtime/watch/run') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, await new RuntimeUpdateWatch(os, tm).run({ force: true }));
  }
  // Install the still-missing, package-manager-installable deps (brew/apt/…). Owner-gated (it runs a
  // privileged system install), same posture as the self-update apply below.
  if (method === 'POST' && p === '/api/deps/install') {
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
    const result = await installDeps();
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'system.deps.installed', data: { ok: result.ok, steps: result.steps.map((s) => ({ cmd: s.cmd, ok: s.ok })) } });
    // Hand back a freshness-annotated report so the panel re-renders in one round-trip, same as GET.
    return sendJson(res, 200, { ...result, report: await checkDepUpdates(result.report) });
  }
  // ── stop every running session (softer sibling of the kill switch; leaves the gate open) ──
  if (method === 'POST' && p === '/api/sessions/stop-all') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const halted = tm.stopAllRunning(me.email);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'sessions.stop_all', data: { halted } });
    return sendJson(res, 200, { ok: true, halted });
  }

  // ── install wizard (the post-install checklist) ────────────────────────────────
  // Read-side only: every step is re-derived from the store that owns that setting, and the wizard UI
  // fixes a step by calling that setting's OWN endpoint (PUT /api/settings/company, …). The only state
  // these two writers touch is "skip"/"dismiss" — see src/edge/setup.ts.
  if (method === 'GET' && p === '/api/setup') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    // "Own" agents = the fleet minus what every install is seeded with; a seeded agent-author is not
    // evidence that anybody has built a team yet.
    const ownAgents = terminalAgents(os).filter((a) => !a.builtIn).length;
    return sendJson(res, 200, buildSetupStatus(os, { ownAgents, guidedLogin: tm.logins.supported('claude-code') }));
  }
  if (method === 'POST' && p === '/api/setup/skip') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req) as { step?: unknown; skip?: unknown };
    const step = String(b.step ?? '') as SetupStepId;
    if (!SETUP_STEP_IDS.includes(step)) return sendJson(res, 400, { error: `unknown setup step: ${step}` });
    skipSetupStep(os, step, b.skip !== false, me.email);
    const ownAgents = terminalAgents(os).filter((a) => !a.builtIn).length;
    return sendJson(res, 200, buildSetupStatus(os, { ownAgents, guidedLogin: tm.logins.supported('claude-code') }));
  }
  if (method === 'POST' && p === '/api/setup/dismiss') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req) as { dismissed?: unknown };
    dismissSetup(os, b.dismissed !== false, me.email);
    const ownAgents = terminalAgents(os).filter((a) => !a.builtIn).length;
    return sendJson(res, 200, buildSetupStatus(os, { ownAgents, guidedLogin: tm.logins.supported('claude-code') }));
  }

  // ── company settings (workspace-wide context injected into every claude-code agent) ──
  if (method === 'GET' && p === '/api/settings') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, os.settings.company());
  }
  if (method === 'PUT' && p === '/api/settings/company') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req);
    const updated = os.settings.setCompany(String(b.companyMd ?? ''), me.email);
    return sendJson(res, 200, { ok: true, ...updated });
  }
  if (method === 'PUT' && p === '/api/settings/review') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req);
    const updated = os.settings.setReview(String(b.reviewMd ?? ''), me.email);
    return sendJson(res, 200, { ok: true, ...updated });
  }

  // ── integration credentials (Composio now; Slack app etc. later) — instance-wide secrets ──
  if (method === 'GET' && p === '/api/settings/integrations') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    // Self-heal the App slug (→ the Creds "Install the App" button) for a hand-configured App that never
    // got one from the manifest flow. Resolves once from GET /app whenever the bot creds are present.
    const ghv = new GithubIdentity(os);
    if (ghv.botConfigured() && !ghv.appSlug()) await ghv.ensureAppSlug(me.email).catch(() => { /* best-effort */ });
    return sendJson(res, 200, integrationsView(os));
  }
  // Live Atlas catalog for the default-model pickers (dropdown + free text). Fetched with the stored
  // key, filtered to text-to-image / text-to-video, cached briefly so the settings page stays snappy.
  if (method === 'GET' && p === '/api/integrations/atlas/models') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const key = os.settings.atlasKey();
    if (!key) return sendJson(res, 200, { configured: false, image: [], video: [] });
    const cat = await fetchAtlasModels(key);
    return sendJson(res, 200, { configured: true, ...cat });
  }
  if (method === 'PUT' && p === '/api/settings/integrations') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req);
    // Telegram agent bots: extra bots named by the vault key holding each token. Validated BEFORE any
    // field is written, so a bad list never leaves a half-applied save behind.
    let telegramAgentBots: string[] | undefined;
    if (b.telegramAgentBots !== undefined && b.telegramAgentBots !== null) {
      const raw: unknown[] = Array.isArray(b.telegramAgentBots) ? b.telegramAgentBots : String(b.telegramAgentBots).split(/[\s,]+/);
      const keys = [...new Set(raw.map((k) => String(k).trim()).filter(Boolean))];
      if (keys.length > 10) return sendJson(res, 400, { error: 'at most 10 Telegram agent bots' });
      const bad = keys.find((k) => !ENV_NAME.test(k) || k.length > 64);
      if (bad) return sendJson(res, 400, { error: `"${bad}" is not a vault key name (a letter/underscore then letters, digits or underscores, ≤64 chars)` });
      const missing = keys.find((k) => !telegramTokenFor(os, k));
      if (missing) return sendJson(res, 400, { error: `no tenant-wide secret "${missing}": store the bot token in Settings → Secrets first (scope: everyone)` });
      telegramAgentBots = keys;
    }
    // Only touch a field when the client sends it as a string; '' clears the key.
    if (typeof b.composioApiKey === 'string') os.settings.setComposioApiKey(b.composioApiKey, me.email);
    if (typeof b.composioWebhookSecret === 'string') os.settings.setComposioWebhookSecret(b.composioWebhookSecret, me.email);
    // Anthropic key/model for the Cockpit ask tier + router tie-break (direct /v1/messages, no session).
    if (typeof b.anthropicApiKey === 'string') os.settings.setAnthropicKey(b.anthropicApiKey, me.email);
    if (typeof b.anthropicModel === 'string') os.settings.setAnthropicModel(b.anthropicModel, me.email);
    // Slack tokens: changing either re-dials (or tears down) the Socket-Mode connection.
    const slackTouched = typeof b.slackAppToken === 'string' || typeof b.slackBotToken === 'string';
    if (typeof b.slackAppToken === 'string') os.settings.setSlackAppToken(b.slackAppToken, me.email);
    if (typeof b.slackBotToken === 'string') os.settings.setSlackBotToken(b.slackBotToken, me.email);
    // Removing the Slack integration orphans its automations (slack triggers can never fire
    // again). Sweep them so the Automations list doesn't show dead rules. Only when the change
    // left Slack fully unconfigured — editing one token while it stays connected keeps them.
    let removedSlackAutomations = 0;
    if (slackTouched && !os.settings.slackConfigured()) {
      for (const a of autos.list()) {
        if (a.type === 'slack' && autos.remove(a.id)) removedSlackAutomations++;
      }
    }
    if (slackTouched && slack) void slack.restart();
    // Discord bot token: the analogue of the Slack tokens — changing it re-dials (or tears down) the
    // Gateway connection, and clearing it orphans discord automations the same way.
    const discordTouched = typeof b.discordBotToken === 'string';
    if (typeof b.discordBotToken === 'string') os.settings.setDiscordBotToken(b.discordBotToken, me.email);
    let removedDiscordAutomations = 0;
    if (discordTouched && !os.settings.discordConfigured()) {
      for (const a of autos.list()) {
        if (a.type === 'discord' && autos.remove(a.id)) removedDiscordAutomations++;
      }
    }
    if (discordTouched && discord) void discord.restart();
    // Telegram: one bot token (<botid>:<hash> from @BotFather). Clearing it removes orphaned telegram
    // automations (they can never fire again) and re-dials the long-poll — the exact analogue of Discord.
    const telegramTouched = typeof b.telegramBotToken === 'string';
    if (typeof b.telegramBotToken === 'string') os.settings.setTelegramBotToken(b.telegramBotToken, me.email);
    if (telegramAgentBots) {
      os.settings.setTelegramAgentBots(telegramAgentBots, me.email);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'telegram.agent_bots.set', data: { keys: telegramAgentBots } });
    }
    let removedTelegramAutomations = 0;
    // A telegram automation is only an orphan when NO bot can deliver to it: an agent bot serves watches
    // on its own, without a company bot.
    if (telegramTouched && !os.settings.telegramConfigured() && !os.settings.telegramAgentBots().length) {
      for (const a of autos.list()) {
        if (a.type === 'telegram' && autos.remove(a.id)) removedTelegramAutomations++;
      }
    }
    if ((telegramTouched || telegramAgentBots) && telegram) void telegram.restart();
    // ClickUp: an API token (pk_…) + a webhook secret (the `?key=` on the inbound Automation POST). Unlike
    // Slack/Discord there's no socket to (re)dial — the company just points a ClickUp Automation at the hook
    // URL. Setting the token with no secret yet auto-generates one so the URL shown in Settings is complete.
    const clickupTouched = typeof b.clickupToken === 'string';
    if (typeof b.clickupToken === 'string') os.settings.setClickupToken(b.clickupToken, me.email);
    if (typeof b.clickupWebhookSecret === 'string') os.settings.setClickupWebhookSecret(b.clickupWebhookSecret, me.email);
    if (os.settings.clickupToken() && !os.settings.clickupWebhookSecret()) os.settings.setClickupWebhookSecret(crypto.randomBytes(24).toString('hex'), me.email);
    let removedClickupAutomations = 0;
    if (clickupTouched && !os.settings.clickupConfigured()) {
      for (const a of autos.list()) {
        if (a.type === 'clickup' && autos.remove(a.id)) removedClickupAutomations++;
      }
    }
    // Per-member GitHub App OAuth credentials: client id → setting, client secret → vault. '' clears.
    if (typeof b.githubClientId === 'string') {
      os.settings.setGithubClientId(b.githubClientId, me.email);
      // Clearing the client id detaches the App entirely — drop the stale install-link slug too.
      if (!b.githubClientId.trim()) os.settings.setGithubAppSlug('', me.email);
    }
    if (typeof b.githubClientSecret === 'string') new GithubIdentity(os).setClientSecret(b.githubClientSecret, me.email);
    // App slug — manual override for the "Install the App" link when it can't be auto-resolved (no bot
    // creds + no member installation to read it from). Accept the bare slug or a full github.com/apps/<slug>
    // URL; keep only the slug-safe part.
    if (typeof b.githubAppSlug === 'string') {
      const slug = (b.githubAppSlug.trim().match(/[\w.-]+$/)?.[0] || '').toLowerCase();
      os.settings.setGithubAppSlug(slug, me.email);
    }
    // Company-bot (installation-token) credentials: App ID → setting, RSA private key → vault. When both
    // are set, pre-warm + VALIDATE by minting a bot token now, so the admin gets immediate feedback and
    // the first session doesn't have to wait on a cold mint. Audited github.bot_token.minted / .failed.
    if (typeof b.githubAppId === 'string') new GithubIdentity(os).setAppId(b.githubAppId, me.email);
    if (typeof b.githubPrivateKey === 'string') new GithubIdentity(os).setPrivateKey(b.githubPrivateKey, me.email);
    if (typeof b.githubAppId === 'string' || typeof b.githubPrivateKey === 'string') {
      const ghb = new GithubIdentity(os);
      if (ghb.botConfigured()) {
        // Resolve the whole installation set first — the App may be installed on several orgs, and the
        // registry is what makes the non-primary ones visible instead of silently unreachable. It also
        // settles the primary, so the mint below has an id to work with.
        const installs = await ghb.refreshInstallations(me.email).catch(() => []);
        const bot = await ghb.ensureBotToken(Date.now(), me.email).catch(() => undefined);
        // Also resolve the App slug now → the "Install the App" link/button (a hand-set App has no slug yet).
        if (!ghb.appSlug()) await ghb.ensureAppSlug(me.email).catch(() => { /* best-effort */ });
        os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: bot ? 'github.bot_token.minted' : 'github.bot_token.failed', data: { installationId: os.settings.githubInstallationId() || null, orgs: installs.map((i) => i.account) } });
      }
    }
    // Image generation backend keys (OpenRouter default / Atlas alt) + optional default model.
    if (typeof b.openRouterKey === 'string') os.settings.setOpenRouterKey(b.openRouterKey, me.email);
    if (typeof b.atlasKey === 'string') os.settings.setAtlasKey(b.atlasKey, me.email);
    if (typeof b.imageDefaultModel === 'string') os.settings.setImageDefaultModel(b.imageDefaultModel, me.email);
    // Video generation backend key (fal.ai default; Atlas is the shared image key) + optional default model.
    if (typeof b.falKey === 'string') os.settings.setFalKey(b.falKey, me.email);
    if (typeof b.videoDefaultModel === 'string') os.settings.setVideoDefaultModel(b.videoDefaultModel, me.email);
    // Generic `/agent` chat router toggle (Slack + Discord fallback when no automation matches).
    if (typeof b.chatRouter === 'boolean') os.settings.setChatRouterEnabled(b.chatRouter, me.email);
    // Chat continuity thresholds (continue / nudge / start fresh) — sanitized by the store.
    if (b.chatContinuity && typeof b.chatContinuity === 'object') os.settings.setChatContinuity(b.chatContinuity, me.email);
    // Warm (resident) Slack thread session idle-kill, minutes (0 = disable residence → cold replies).
    if (b.chatIdleTimeoutMin !== undefined && Number.isFinite(Number(b.chatIdleTimeoutMin))) os.settings.setChatIdleTimeoutMinutes(Number(b.chatIdleTimeoutMin), me.email);
    return sendJson(res, 200, { ok: true, removedSlackAutomations, removedDiscordAutomations, removedTelegramAutomations, removedClickupAutomations, ...integrationsView(os) });
  }
  // Live Slack Socket-Mode connection status (owner/admin) — for the Integrations panel.
  if (method === 'GET' && p === '/api/settings/slack/status') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, slack ? slack.status() : { configured: os.settings.slackConfigured(), connected: false, botUserId: '' });
  }
  // Live Discord Gateway connection status (owner/admin) — for the Integrations panel.
  if (method === 'GET' && p === '/api/settings/discord/status') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, discord ? discord.status() : { configured: os.settings.discordConfigured(), connected: false, botUserId: '' });
  }
  // Live Telegram long-poll connection status (owner/admin) — for the Integrations panel.
  if (method === 'GET' && p === '/api/settings/telegram/status') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, telegram ? telegram.status() : { configured: os.settings.telegramConfigured(), connected: false, botUserId: '', username: '' });
  }

  // ── per-member GitHub (user-to-server OAuth) — any member links their OWN account ──────────────
  // See docs/per-member-github-plan.md. Once linked, a run-as session injects THIS member's token as
  // GH_TOKEN so git/PRs are authored as the actual human (not the company bot).
  if (method === 'GET' && p === '/api/github/me') {
    const gh = new GithubIdentity(os);
    // Opening the panel is a good moment to refresh a soon-to-expire token so the next launch is fresh.
    const blob = await gh.ensureFresh(me.id).catch(() => gh.load(me.id));
    // Authorizing (OAuth) and installing the App are TWO separate steps — a token with zero installations
    // is "connected" but can't touch a single repo. Surface the real installation status so the UI can
    // warn instead of showing a false green. Best-effort: on any GitHub hiccup, `install` stays undefined
    // (= "connected, status unknown") rather than a false alarm.
    let install: { installed: boolean; count: number; accounts: string[]; repos: number } | undefined;
    if (blob) {
      const st = await userInstallationStatus(blob.token).catch(() => null);
      if (st && !('error' in st)) install = st;
    }
    // Self-heal the install link: a hand-configured App has no slug from the manifest flow, so resolve it
    // once (from GET /app) whenever the bot creds are present — regardless of install state, so the link is
    // ready both for the not-installed warning AND the admin's "install on more repos" button.
    if (gh.botConfigured() && !gh.appSlug()) {
      await gh.ensureAppSlug(me.email).catch(() => { /* best-effort; the text guidance still shows */ });
    }
    return sendJson(res, 200, { configured: gh.configured(), connected: !!blob, login: blob?.login, expiresAt: blob?.expiresAt, install, installUrl: gh.installUrl() });
  }
  if (method === 'GET' && p === '/api/github/connect') {
    const gh = new GithubIdentity(os);
    if (!gh.configured()) return sendJson(res, 400, { error: 'GitHub is not set up — an owner/admin must add the App client id + secret in Connections → Creds' });
    // Remember where the member started (the profile page or Connections) so the callback returns there.
    const state = newGithubState(os.tenant, me.id, url.searchParams.get('return') || undefined);
    const redirectUri = githubRedirectUri(req);
    const redirectUrl = gh.authorizeUrl(redirectUri, state);
    // Record the redirect_uri we asked GitHub for. GitHub validates it against the App's registered
    // callback AFTER login and renders a bare 404 when it doesn't match — indistinguishable, to the
    // member, from "Agentric is broken". Without this the only way to see what we sent was to ssh to
    // the box and re-derive it from the proxy headers.
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'github.connect.initiated', data: { redirectUri, clientId: gh.clientId() } });
    return sendJson(res, 200, { redirectUrl });
  }
  // GitHub redirects the browser here after the member authorizes. The aos_sid cookie rides along
  // (SameSite=Lax allows top-level GET navigation), so `me` is the same member who initiated.
  if (method === 'GET' && p === '/api/github/callback') {
    const code = url.searchParams.get('code') || '';
    const state = url.searchParams.get('state') || '';
    if (url.searchParams.get('error')) return redirect(res, '/#/connectors?github=denied');
    const st = code ? takeGithubState(state, os.tenant, me.id) : null;
    if (!st) return redirect(res, '/#/connectors?github=error');
    const gh = new GithubIdentity(os);
    const r = await gh.completeConnect(me.id, code, githubRedirectUri(req), me.email);
    if ('error' in r) {
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'github.user.connect_failed', data: { error: r.error } });
      return redirect(res, githubReturnRedirect(st.returnTo, 'error'));
    }
    // Record the login as this member's `github` identity — the queryable, non-secret handle for
    // attribution + the Team page's Chat-IDs row.
    os.team.setIdentity(me.id, 'github', r.login, me.email);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'github.user.connected', data: { login: r.login } });
    return redirect(res, githubReturnRedirect(st.returnTo, 'connected'));
  }
  if (method === 'POST' && p === '/api/github/disconnect') {
    const gh = new GithubIdentity(os);
    const removed = gh.clear(me.id);
    os.team.clearIdentity(me.id, 'github');
    if (removed) os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'github.user.disconnected', data: {} });
    return sendJson(res, 200, { ok: true });
  }
  // ── one-click App setup via GitHub's App-manifest flow (owner/admin) ────────────────────────────
  // Returns the pre-filled manifest + the GitHub form-POST target; the browser posts it, GitHub creates
  // the App and redirects to /manifest-callback with a code we convert into the App's credentials — so
  // the admin never hand-copies a client id/secret or mis-types the callback URL.
  if (method === 'GET' && p === '/api/github/manifest') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const org = (url.searchParams.get('org') || '').trim();
    const state = newGithubState(os.tenant, me.id);
    const postUrl = (org
      ? `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new`
      : 'https://github.com/settings/apps/new') + `?state=${encodeURIComponent(state)}`;
    return sendJson(res, 200, { postUrl, manifest: JSON.stringify(githubAppManifest(req, os)) });
  }
  // GitHub redirects here after the admin confirms App creation. Convert the temporary code into the
  // App's credentials and persist them (client id → setting, secret → vault, slug → the install link).
  if (method === 'GET' && p === '/api/github/manifest-callback') {
    if (!isAdmin(me)) return redirect(res, '/#/connectors/creds?github=error');
    const code = url.searchParams.get('code') || '';
    const state = url.searchParams.get('state') || '';
    if (!code || !takeGithubState(state, os.tenant, me.id)) return redirect(res, '/#/connectors/creds?github=error');
    const conv = await convertAppManifest(code);
    if ('error' in conv) {
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'github.app.create_failed', data: { error: conv.error } });
      return redirect(res, '/#/connectors/creds?github=error');
    }
    new GithubIdentity(os).saveApp({ clientId: conv.clientId, clientSecret: conv.clientSecret, slug: conv.slug }, me.email);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'github.app.created', data: { slug: conv.slug, appId: conv.appId } });
    return redirect(res, '/#/connectors/creds?github=created');
  }

  // ── memory backend (sqlite / libsql / automem) — owner/admin, applied live without a restart ──
  if (method === 'GET' && p === '/api/settings/memory') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    // Drift: local `memories` rows the ACTIVE backend doesn't have (only meaningful for an external
    // backend — for sqlite the local table IS the store). Drives the migrate-or-clear banner.
    const localCount = Number(os.db.prepare('SELECT count(*) AS n FROM memories WHERE tenant = ?').get<{ n: number }>(os.tenant)?.n ?? 0);
    const external = (os.settings.memoryConfig()?.backend ?? 'sqlite') !== 'sqlite';
    const backendCount = external && os.memory.count ? await os.memory.count(os.tenant) : null;
    // Drift = local rows written BEFORE the current backend became active (the true orphans not in it),
    // anchored to the stable switch horizon rather than a count heuristic. No horizon on record (never
    // switched, or switched pre-feature) → 0, so we never flag/duplicate an already-consistent ledger.
    const horizon = external ? memoryOrphanHorizon(os) : null;
    const drift = horizon != null ? countOrphans(os, horizon) : 0;
    return sendJson(res, 200, { ...memoryView(os), health: await os.memory.health(), localCount, backendCount, drift });
  }
  // Probe a (local) Ollama for the embeddings UI: is it reachable, which models are pulled, and —
  // if unreachable — is the binary at least installed (so we can say "not running" vs "not installed").
  if (method === 'GET' && p === '/api/settings/memory/ollama') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, await probeOllama(url.searchParams.get('url') || 'http://localhost:11434'));
  }
  // Dry-run: build the candidate backend and health-check it WITHOUT swapping the live one.
  if (method === 'POST' && p === '/api/settings/memory/test') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    try {
      const cfg = buildMemoryConfig(await readBody(req), os.settings.memoryConfig());
      return sendJson(res, 200, { ok: true, health: await os.buildMemory(cfg).health() });
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  // Save: build → hot-swap the live provider → persist. New recall/remember calls use it immediately.
  if (method === 'PUT' && p === '/api/settings/memory') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    let cfg: MemoryConfig;
    try {
      cfg = buildMemoryConfig(await readBody(req), os.settings.memoryConfig());
      os.applyMemory(cfg); // throws on missing required fields → 400 below, before persisting
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
    const prev = os.settings.memoryConfig();
    const prevBackend = prev?.backend ?? 'sqlite';
    os.settings.setMemoryConfig(cfg, me.email);
    // A change of STORE resets the orphan horizon (existing local rows are from the OLD store, so they're
    // the ones to migrate up). "Store" is the backend type AND where it points: moving automem from one
    // endpoint to another lands on an empty deployment exactly like switching backend type did — recall
    // goes blind while the Memory hub keeps counting the local mirror (the failure this whole reconcile
    // flow exists for). A same-STORE re-save (token, ranking, preload, maintenance) must NOT move it, or
    // already-migrated rows would look like orphans again and re-migrate as duplicates.
    if (memoryStoreIdentity(cfg) !== memoryStoreIdentity(prev)) {
      os.settings.stampMemorySwitch(Date.now(), me.email);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'memory.backend.changed', data: { backend: cfg.backend, from: prevBackend, store: memoryStoreIdentity(cfg), fromStore: memoryStoreIdentity(prev) } });
    } else {
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'memory.config.updated', data: { backend: cfg.backend } });
    }
    return sendJson(res, 200, { ok: true, ...memoryView(os), health: await os.memory.health() });
  }
  // Run a maintenance pass now (prune + consolidate), using the saved policy. Owner/admin.
  if (method === 'POST' && p === '/api/settings/memory/maintain') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    try {
      const result = await os.runMemoryMaintenance(me.email);
      return sendJson(res, 200, { ok: true, ...result });
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  // ── backend-switch reconcile: migrate the local `memories` ledger into the active external store, or
  //    clear it, so the Memory-hub counts stop overstating what agents can actually recall (see
  //    docs/memory-backend-migration-plan.md). Owner/admin. ──
  if (method === 'POST' && p === '/api/settings/memory/migrate') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    if ((os.settings.memoryConfig()?.backend ?? 'sqlite') === 'sqlite') {
      return sendJson(res, 400, { error: 'migration applies only when an external backend is active (sqlite IS the local table)' });
    }
    const b = await readBody(req);
    const skipEpisodes = b.skipEpisodes === true;
    const limit = Math.max(1, Math.min(Number(b.limit) || 50, 500)); // rows migrated per batch (progress-friendly)
    // The migration horizon is the STABLE backend-switch timestamp, not a per-run `Date.now()`. Orphans =
    // local rows written before the switch (from the old store, absent from the current one). This makes the
    // loop resume-safe across a closed tab / stray double-click: each migrated orphan is deleted and
    // re-mirrored with created_at = now (≥ horizon, so it leaves the orphan set), and rows agents write
    // post-switch are ≥ horizon too — so a fresh call can never re-migrate an already-moved row (no
    // duplicates) nor falsely report "done" while true orphans remain.
    const horizon = memoryOrphanHorizon(os);
    if (horizon == null) {
      return sendJson(res, 200, { ok: true, done: true, migrated: 0, skipped: 0, remaining: 0, note: 'no backend-switch on record — nothing to migrate' });
    }
    if (countOrphans(os, horizon) === 0) {
      return sendJson(res, 200, { ok: true, done: true, migrated: 0, skipped: 0, remaining: 0, note: 'already consistent — nothing to migrate' });
    }
    // Pre-flight the backend so a doomed batch fails FAST with an actionable message instead of a partial
    // `store failed after 0 migrated` (catches a token automem's public /health can't — see AutomemProvider).
    const h = await os.memory.health();
    if (!h.ok) return sendJson(res, 503, { error: `backend not ready — ${h.detail ?? 'health check failed'}. Fix it in Settings → Memory, then migrate.` });
    // One batch of the oldest orphans. Delete each as we go (migrated → re-mirrored with a new id/created_at;
    // skipped episode → simply dropped), so it won't resurface next batch.
    const rows = os.db
      .prepare('SELECT id, agent_id, content, tags, type, importance, metadata, scope FROM memories WHERE tenant = ? AND created_at < ? ORDER BY created_at, id LIMIT ?')
      .all<{ id: string; agent_id: string; content: string; tags: string | null; type: string | null; importance: number | null; metadata: string | null; scope: string }>(os.tenant, horizon, limit);
    const del = os.db.prepare('DELETE FROM memories WHERE tenant = ? AND id = ?');
    let migrated = 0, skipped = 0;
    for (const r of rows) {
      if (skipEpisodes && (r.tags ?? '').includes('"episode"')) { del.run(os.tenant, r.id); skipped++; continue; }
      try {
        await os.memory.store({
          tenant: os.tenant, agentId: r.agent_id, content: r.content,
          tags: parseTags(r.tags), type: (r.type as MemoryType) ?? undefined,
          importance: r.importance ?? undefined,
          metadata: r.metadata ? safeJson(r.metadata) : undefined,
          scope: r.scope === 'tenant' ? 'tenant' : 'agent',
        });
      } catch (e) {
        // Stop cleanly: this orphan stays put (not deleted). A retry (same horizon) resumes from here.
        const raw = e instanceof Error ? e.message : String(e);
        // A 401 here is the backend rejecting our token (automem's /health is unauthenticated, so a bad token
        // passes the Test/health check and only bites on this first write) — point the operator at the fix.
        const hint = raw.includes('→ 401') ? ' — backend rejected the token; check the token in Settings → Memory' : '';
        return sendJson(res, 500, { error: `store failed after ${migrated} migrated: ${raw}${hint}`, migrated, skipped, remaining: countOrphans(os, horizon) });
      }
      del.run(os.tenant, r.id); migrated++;
    }
    const remaining = countOrphans(os, horizon);
    const done = remaining === 0;
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'memory.migrated', data: { backend: os.settings.memoryConfig()?.backend, migrated, skipped, remaining, done } });
    return sendJson(res, 200, { ok: true, done, migrated, skipped, remaining });
  }
  if (method === 'POST' && p === '/api/settings/memory/clear') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const cleared = Number(os.db.prepare('SELECT count(*) AS n FROM memories WHERE tenant = ?').get<{ n: number }>(os.tenant)?.n ?? 0);
    os.db.prepare('DELETE FROM memories WHERE tenant = ?').run(os.tenant);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'memory.cleared', data: { count: cleared } });
    return sendJson(res, 200, { ok: true, cleared });
  }

  // ── skills (the global Claude Code Skills library, materialised into claude-code agents) ──
  //    Owner/admin only — skills package HOW agents work. By default a skill reaches EVERY agent at
  //    launch; assign it to specific agents via PUT /api/skills/:name/agents (the skill_assignments
  //    table). Hand-authored per-agent skills are still just files in the agent's folder (Files page).
  if (method === 'PUT' && /^\/api\/skills\/([\w.-]+)\/agents$/.test(p)) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const name = p.match(/^\/api\/skills\/([\w.-]+)\/agents$/)![1];
    if (!os.skills.get(name)) return sendJson(res, 404, { error: 'skill not found' });
    const b = await readBody(req);
    const agents = Array.isArray(b.agents) ? b.agents.map((a: unknown) => String(a)) : [];
    os.skills.setAssignment(name, agents);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'skill.assigned', data: { skill: name, agents } });
    return sendJson(res, 200, { ok: true, skill: os.skills.get(name) });
  }
  if (method === 'GET' && p === '/api/skills') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, { enabled: os.skills.enabled, skills: os.skills.list() });
  }
  // Publish a proposed skill (drop its `.aos-proposed` marker → it materialises to agents next launch).
  // Owner/admin only. Dismiss reuses DELETE /api/skills/:name (removes the draft folder outright).
  if (method === 'POST' && /^\/api\/skills\/([\w.-]+)\/publish$/.test(p)) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const name = p.match(/^\/api\/skills\/([\w.-]+)\/publish$/)![1];
    // Capture the proposing agent BEFORE publish drops the `.aos-proposed` marker (which clears `proposal`).
    const proposer = os.skills.get(name)?.proposal?.agent;
    const ok = os.skills.publish(name);
    if (!ok) return sendJson(res, 404, { error: 'no such proposed skill' });
    // Same-session delivery (mirrors the skill_request approve path): if the proposing agent has a live
    // interactive session, materialise the now-published skill into it + `/reload-skills` instead of
    // waiting for next launch. Bounded to the proposer — a broadcast to the whole fleet would be disruptive.
    const reloaded = proposer ? tm.refreshAgentSkills(proposer).reloaded : 0;
    // Close the Inbox review card — the console acts on the skill, so nothing else would ever resolve it.
    const closed = tm.resolveSkillProposals(name, 'new', 'approved');
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'skill.published', data: { skill: name, reloaded, cards: closed } });
    return sendJson(res, 200, { ok: true, skill: os.skills.get(name), reloaded });
  }
  // Apply an agent-proposed EDIT to an existing skill (owner/admin): the parked text becomes the live
  // SKILL.md. Until this runs the skill in every agent is untouched — that gate is the whole point of
  // parking the edit outside the skill folder. Same-session delivery mirrors publish.
  const skillEditApply = p.match(/^\/api\/skills\/([\w.-]+)\/edit\/apply$/);
  if (method === 'POST' && skillEditApply) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const name = skillEditApply[1];
    const applied = os.skills.applyEdit(name);
    if (!applied) return sendJson(res, 404, { error: 'no pending edit for this skill' });
    const reloaded = applied.agent ? tm.refreshAgentSkills(applied.agent).reloaded : 0;
    const closed = tm.resolveSkillProposals(name, 'edit', 'approved');
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'skill.edit.applied', data: { skill: name, proposedBy: applied.agent, reloaded, cards: closed } });
    return sendJson(res, 200, { ok: true, skill: os.skills.get(name), reloaded });
  }
  // Discard an agent-proposed edit (owner/admin) — drops the parked text, live skill untouched.
  const skillEditDrop = p.match(/^\/api\/skills\/([\w.-]+)\/edit\/discard$/);
  if (method === 'POST' && skillEditDrop) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const name = skillEditDrop[1];
    const proposer = os.skills.pendingEdit(name)?.agent;
    if (!os.skills.discardEdit(name)) return sendJson(res, 404, { error: 'no pending edit for this skill' });
    const closed = tm.resolveSkillProposals(name, 'edit', 'rejected');
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'skill.edit.dismissed', data: { skill: name, proposedBy: proposer, cards: closed } });
    return sendJson(res, 200, { ok: true });
  }
  // List open agent skill-requests for the Skills page review section (owner/admin).
  if (method === 'GET' && p === '/api/skills/requests') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, { requests: tm.openSkillRequests() });
  }
  // Approve an agent's skill.request card (owner/admin): install the requested catalog skill into the
  // library, optionally scope it to just the requesting agent, and mark the card resolved. The install
  // is the human's act — the agent only ever asked. Audited `skill.installed` (source agent-request).
  const skillReqApprove = p.match(/^\/api\/skills\/requests\/([\w.-]+)\/approve$/);
  if (method === 'POST' && skillReqApprove) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    if (!os.skills.enabled) return sendJson(res, 400, { error: 'installing skills requires a data home' });
    const card = tm.skillRequestCard(skillReqApprove[1]);
    if (!card) return sendJson(res, 404, { error: 'no such skill request' });
    if (card.status !== 'open') return sendJson(res, 409, { error: 'this request was already resolved' });
    const b = await readBody(req);
    try {
      // Install from wherever the request pointed: the bundled catalog, or the remote GitHub repo the
      // agent named (owner/repo, resolved to `path` at request time). Idempotent if already installed.
      let s = os.skills.get(card.skill);
      if (!s) {
        if (card.source === 'catalog') {
          s = os.skills.install(card.skill);
        } else {
          const files = await fetchSkill(card.source, card.path, card.skill);
          s = os.skills.installFiles(card.skill, files);
        }
      }
      if (b.scope === 'agent') os.skills.setAssignment(s.name, [card.agent]); // else stays all-agents
      tm.setSkillRequestStatus(skillReqApprove[1], 'approved');
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'skill.installed', data: { skill: s.name, source: 'agent-request', from: card.source, requestedBy: card.agent, scope: b.scope === 'agent' ? 'agent' : 'all' } });
      // Phase 3: if the requesting agent has a live interactive session, deliver the skill NOW
      // (materialise into its watched .claude/skills + `/reload-skills`) instead of waiting for next launch.
      const { reloaded } = tm.refreshAgentSkills(card.agent);
      return sendJson(res, 200, { ok: true, skill: s, reloaded });
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  // Dismiss an agent's skill.request card (owner/admin) without installing — marks it resolved.
  const skillReqReject = p.match(/^\/api\/skills\/requests\/([\w.-]+)\/dismiss$/);
  if (method === 'POST' && skillReqReject) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const card = tm.skillRequestCard(skillReqReject[1]);
    if (!card) return sendJson(res, 404, { error: 'no such skill request' });
    if (card.status !== 'open') return sendJson(res, 409, { error: 'this request was already resolved' });
    tm.setSkillRequestStatus(skillReqReject[1], 'rejected');
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'skill.request.dismissed', data: { skill: card.skill, requestedBy: card.agent } });
    return sendJson(res, 200, { ok: true });
  }
  // Duplicate an installed skill under a new name — a deep copy (markers stripped, assignments reset
  // to all-agents). Owner/admin only. MUST precede the generic /api/skills/:name route (the trailing
  // /duplicate keeps them distinct, but keep it grouped with the other sub-path routes).
  const skillDup = p.match(/^\/api\/skills\/([\w.-]+)\/duplicate$/);
  if (method === 'POST' && skillDup) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    if (!os.skills.enabled) return sendJson(res, 400, { error: 'duplicating skills requires a data home' });
    const from = skillDup[1];
    const b = await readBody(req);
    try {
      const s = os.skills.duplicate(from, String(b.name ?? ''));
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'skill.duplicated', data: { skill: s.name, from } });
      return sendJson(res, 200, { ok: true, skill: s });
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  // The bundled catalog — skills that ship with the software, installable into this tenant's library.
  // MUST precede the generic /api/skills/:name route below (else "catalog" reads as a skill name).
  if (method === 'GET' && p === '/api/skills/catalog') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, { catalog: os.skills.catalog() });
  }
  const installMatch = p.match(/^\/api\/skills\/catalog\/([\w.-]+)\/install$/);
  if (method === 'POST' && installMatch) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    if (!os.skills.enabled) return sendJson(res, 400, { error: 'installing skills requires a data home' });
    try {
      const s = os.skills.install(installMatch[1]);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'skill.installed', data: { skill: s.name, source: 'catalog' } });
      return sendJson(res, 200, { ok: true, skill: s });
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  // ── remote sources: install skills straight from a public GitHub repo (covers skills.sh too) ──
  if (method === 'GET' && p === '/api/skills/sources') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, { presets: PRESET_SOURCES });
  }
  // skills.sh directory search — across every indexed repo (a hit installs via the route below).
  if (method === 'GET' && p === '/api/skills/sources/search') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const q = url.searchParams.get('q') || '';
    if (!q.trim()) return sendJson(res, 200, { query: '', hits: [] });
    try {
      const hits = await searchSkillsh(q);
      const have = new Set(os.skills.list().map((s) => s.name));
      return sendJson(res, 200, { query: q, hits: hits.map((h) => ({ ...h, installed: have.has(h.name.toLowerCase()) })) });
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  if (method === 'GET' && p === '/api/skills/sources/browse') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const repo = url.searchParams.get('repo') || '';
    if (!repo.trim()) return sendJson(res, 400, { error: 'repo is required (owner/repo)' });
    try {
      const cat = await browseRepo(repo);
      const have = new Set(os.skills.list().map((s) => s.name));
      const skills = cat.skills.map((s) => ({ ...s, installed: have.has(s.name) }));
      return sendJson(res, 200, { ...cat, skills });
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  if (method === 'POST' && p === '/api/skills/sources/install') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    if (!os.skills.enabled) return sendJson(res, 400, { error: 'installing skills requires a data home' });
    const b = await readBody(req);
    const repo = String(b.repo ?? '');
    const skillPath = String(b.path ?? '');
    const name = String(b.name ?? (skillPath.split('/').pop() || ''));
    if (!repo.trim()) return sendJson(res, 400, { error: 'repo is required' });
    try {
      const files = await fetchSkill(repo, skillPath, name);
      const s = os.skills.installFiles(name, files);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'skill.installed', data: { skill: s.name, source: repo } });
      return sendJson(res, 200, { ok: true, skill: s });
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  if (method === 'POST' && p === '/api/skills') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    if (!os.skills.enabled) return sendJson(res, 400, { error: 'creating skills requires a data home' });
    const b = await readBody(req);
    try {
      const s = os.skills.create({ name: String(b.name ?? ''), description: String(b.description ?? ''), content: b.content !== undefined ? String(b.content) : undefined });
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'skill.created', data: { skill: s.name } });
      return sendJson(res, 200, { ok: true, skill: s });
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  // Drag-and-drop / "Upload skill" — install one or more skills from an uploaded .zip. Raw zip bytes
  // in the body; optional `?name=` (the dropped filename) seeds the name for a root-level SKILL.md.
  if (method === 'POST' && p === '/api/skills/upload') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    if (!os.skills.enabled) return sendJson(res, 400, { error: 'installing skills requires a data home' });
    const buf = await readRawBuffer(req);
    if (buf.length === 0) return sendJson(res, 400, { error: 'empty upload' });
    try {
      const fallbackName = path.basename(url.searchParams.get('name') || '');
      const extracted = extractSkillsFromZip(buf, fallbackName);
      const installed = extracted.map((e) => os.skills.installFiles(e.name, e.files));
      for (const s of installed) {
        os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'skill.installed', data: { skill: s.name, source: 'upload' } });
      }
      return sendJson(res, 200, { ok: true, skills: installed });
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  const skillMatch = p.match(/^\/api\/skills\/([\w.-]+)$/);
  if (skillMatch && (method === 'GET' || method === 'PUT' || method === 'DELETE')) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const name = skillMatch[1];
    if (method === 'GET') {
      const s = os.skills.get(name);
      return s ? sendJson(res, 200, s) : sendJson(res, 404, { error: 'skill not found' });
    }
    if (method === 'PUT') {
      const b = await readBody(req);
      const s = os.skills.save(name, String(b.content ?? ''));
      if (!s) return sendJson(res, 404, { error: 'skill not found' });
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'skill.updated', data: { skill: name, bytes: String(b.content ?? '').length } });
      return sendJson(res, 200, { ok: true, skill: s });
    }
    // DELETE — also the "dismiss" action for a proposal (drops the draft folder). Audit the intent.
    const wasProposed = !!os.skills.get(name)?.proposed;
    const ok = os.skills.remove(name);
    // A deleted skill's review cards are dead either way: a dismissed draft is rejected, and a deleted
    // published skill can't have its parked edit reviewed (remove() drops that edit with the folder).
    const closed = ok ? tm.resolveSkillProposals(name, 'new', 'rejected') + tm.resolveSkillProposals(name, 'edit', 'rejected') : 0;
    if (ok) os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: wasProposed ? 'skill.proposal.dismissed' : 'skill.deleted', data: { skill: name, cards: closed } });
    return sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'skill not found' });
  }

  // ── file browser — owner/admin, strictly contained to the data home ──────────────
  //    Every path is resolved under os.paths.home and rejected (lexically AND after
  //    symlink resolution) if it escapes it. View + edit + save only — no create/delete.
  if (p.startsWith('/api/files/')) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const root = os.paths?.home;
    if (!root) return sendJson(res, 400, { error: 'no data home configured' });

    if (method === 'GET' && p === '/api/files/list') {
      const dir = safeResolve(root, url.searchParams.get('path') || '');
      if (!dir) return sendJson(res, 400, { error: 'path escapes the data home' });
      let st: fs.Stats;
      try { st = fs.statSync(dir); } catch { return sendJson(res, 404, { error: 'not found' }); }
      if (!st.isDirectory()) return sendJson(res, 400, { error: 'not a directory' });
      const entries = fs.readdirSync(dir, { withFileTypes: true }).map((d) => {
        let size = 0;
        try { if (d.isFile()) size = fs.statSync(path.join(dir, d.name)).size; } catch { /* unreadable — leave 0 */ }
        return { name: d.name, type: d.isDirectory() ? 'dir' : d.isFile() ? 'file' : 'other', size };
      }).sort((x, y) => (x.type === y.type ? x.name.localeCompare(y.name) : x.type === 'dir' ? -1 : 1));
      return sendJson(res, 200, { root, path: relOf(root, dir), entries });
    }

    if (method === 'GET' && p === '/api/files/read') {
      const file = safeResolve(root, url.searchParams.get('path') || '');
      if (!file) return sendJson(res, 400, { error: 'path escapes the data home' });
      let st: fs.Stats;
      try { st = fs.statSync(file); } catch { return sendJson(res, 404, { error: 'not found' }); }
      if (!st.isFile()) return sendJson(res, 400, { error: 'not a file' });
      if (st.size > 2_000_000) return sendJson(res, 200, { path: relOf(root, file), size: st.size, tooLarge: true });
      const buf = fs.readFileSync(file);
      if (buf.includes(0)) return sendJson(res, 200, { path: relOf(root, file), size: st.size, binary: true });
      return sendJson(res, 200, { path: relOf(root, file), size: st.size, content: buf.toString('utf8') });
    }

    if (method === 'PUT' && p === '/api/files/write') {
      const b = await readBody(req);
      const file = safeResolve(root, String(b.path ?? ''));
      if (!file) return sendJson(res, 400, { error: 'path escapes the data home' });
      let st: fs.Stats;
      try { st = fs.statSync(file); } catch { return sendJson(res, 404, { error: 'file not found (creating files is disabled)' }); }
      if (!st.isFile()) return sendJson(res, 400, { error: 'not a file' });
      const content = String(b.content ?? '');
      fs.writeFileSync(file, content);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'file.edited', data: { path: relOf(root, file), bytes: content.length } });
      return sendJson(res, 200, { ok: true });
    }

    // Download any file as an attachment (streams raw bytes; binaries included).
    if (method === 'GET' && p === '/api/files/download') {
      const file = safeResolve(root, url.searchParams.get('path') || '');
      if (!file) return sendJson(res, 400, { error: 'path escapes the data home' });
      let st: fs.Stats;
      try { st = fs.statSync(file); } catch { return sendJson(res, 404, { error: 'not found' }); }
      if (!st.isFile()) return sendJson(res, 400, { error: 'not a file' });
      const stream = fs.createReadStream(file);
      stream.on('error', () => { if (!res.headersSent) sendJson(res, 500, { error: 'read failed' }); else res.end(); });
      res.writeHead(200, {
        'content-type': mime(file),
        'content-length': String(st.size),
        'content-disposition': `attachment; filename="${path.basename(file).replace(/"/g, '')}"`,
      });
      stream.pipe(res);
      return;
    }

    // Upload (create/overwrite a file). Raw bytes in the body; target dir in `path`, name in `name`.
    // Folder upload: pass `rel` = the file's path WITHIN the dropped folder (its browser
    // `webkitRelativePath`, e.g. `runbooks/escalation.md`); intermediate directories are created so a
    // whole nested tree lands in one call-per-file. `rel` wins over `name` when present; each segment is
    // sanitised and the resolved target is re-checked against the home so it can't escape.
    if (method === 'POST' && p === '/api/files/upload') {
      const dirRel = url.searchParams.get('path') || '';
      const rawRel = url.searchParams.get('rel') || '';
      // Sanitise into safe segments (drop '', '.', '..'); `rel` may carry subdirs, `name` never does.
      const segs = (rawRel || url.searchParams.get('name') || '')
        .split('/').map((s) => s.trim()).filter((s) => s && s !== '.' && s !== '..');
      if (segs.length === 0) return sendJson(res, 400, { error: 'invalid file name' });
      const dir = safeResolve(root, dirRel);
      if (!dir) return sendJson(res, 400, { error: 'path escapes the data home' });
      try { if (!fs.statSync(dir).isDirectory()) return sendJson(res, 400, { error: 'not a directory' }); }
      catch { return sendJson(res, 404, { error: 'directory not found' }); }
      const file = safeResolve(root, [dirRel, ...segs].filter(Boolean).join('/'));
      if (!file) return sendJson(res, 400, { error: 'path escapes the data home' });
      const buf = await readRawBuffer(req);
      try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, buf); }
      catch (e) { return sendJson(res, 500, { error: `write failed: ${(e as Error).message}` }); }
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'file.uploaded', data: { path: relOf(root, file), bytes: buf.length } });
      return sendJson(res, 200, { ok: true, path: relOf(root, file) });
    }

    // Create a new (empty, or seeded) file. Refuses to clobber an existing path.
    if (method === 'POST' && p === '/api/files/create') {
      const b = await readBody(req);
      const file = safeResolve(root, String(b.path ?? ''));
      if (!file) return sendJson(res, 400, { error: 'path escapes the data home' });
      const rel = relOf(root, file);
      if (rel === '') return sendJson(res, 400, { error: 'invalid file name' });
      if (fs.existsSync(file)) return sendJson(res, 409, { error: 'a file or folder already exists here' });
      const parent = path.dirname(file);
      try { if (!fs.statSync(parent).isDirectory()) return sendJson(res, 400, { error: 'parent is not a directory' }); }
      catch { return sendJson(res, 404, { error: 'directory not found' }); }
      const content = String(b.content ?? '');
      try { fs.writeFileSync(file, content, { flag: 'wx' }); }
      catch (e) { return sendJson(res, 500, { error: `create failed: ${(e as Error).message}` }); }
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'file.created', data: { path: rel, bytes: content.length } });
      return sendJson(res, 200, { ok: true, path: rel });
    }

    // Create a folder (recursive; no-op if it already exists).
    if (method === 'POST' && p === '/api/files/mkdir') {
      const b = await readBody(req);
      const dir = safeResolve(root, String(b.path ?? ''));
      if (!dir) return sendJson(res, 400, { error: 'path escapes the data home' });
      if (relOf(root, dir) === '') return sendJson(res, 400, { error: 'invalid folder' });
      try { fs.mkdirSync(dir, { recursive: true }); }
      catch (e) { return sendJson(res, 500, { error: `mkdir failed: ${(e as Error).message}` }); }
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'folder.created', data: { path: relOf(root, dir) } });
      return sendJson(res, 200, { ok: true, path: relOf(root, dir) });
    }

    // Delete a file or folder (folders recursively). Refuses to delete the home root.
    if (method === 'DELETE' && p === '/api/files/delete') {
      const target = safeResolve(root, url.searchParams.get('path') || '');
      if (!target) return sendJson(res, 400, { error: 'path escapes the data home' });
      const rel = relOf(root, target);
      if (rel === '') return sendJson(res, 400, { error: 'refusing to delete the data home root' });
      let st: fs.Stats;
      try { st = fs.statSync(target); } catch { return sendJson(res, 404, { error: 'not found' }); }
      try { fs.rmSync(target, { recursive: st.isDirectory(), force: true }); }
      catch (e) { return sendJson(res, 500, { error: `delete failed: ${(e as Error).message}` }); }
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: st.isDirectory() ? 'folder.deleted' : 'file.deleted', data: { path: rel } });
      return sendJson(res, 200, { ok: true });
    }

    // Rename / move within the home.
    if (method === 'POST' && p === '/api/files/rename') {
      const b = await readBody(req);
      const from = safeResolve(root, String(b.from ?? ''));
      const to = safeResolve(root, String(b.to ?? ''));
      if (!from || !to) return sendJson(res, 400, { error: 'path escapes the data home' });
      if (relOf(root, from) === '') return sendJson(res, 400, { error: 'invalid source' });
      try { if (fs.existsSync(from) === false) return sendJson(res, 404, { error: 'not found' }); } catch { /* noop */ }
      if (fs.existsSync(to)) return sendJson(res, 409, { error: 'destination already exists' });
      try { fs.renameSync(from, to); }
      catch (e) { return sendJson(res, 500, { error: `rename failed: ${(e as Error).message}` }); }
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'file.renamed', data: { from: relOf(root, from), to: relOf(root, to) } });
      return sendJson(res, 200, { ok: true, path: relOf(root, to) });
    }

    return sendJson(res, 404, { error: 'unknown files route' });
  }

  // ── apps (hosted apps — the console management surface) ───────────────────────
  //    Owner/admin only: an App runs server-side code, so who can create/edit/publish/delete one is a
  //    privileged action (the publish step is the code-review gate). Reads include live runtime status
  //    from the supervisor. See docs/apps-plan.md.
  // The sidebar's app shortcuts (any member). A member can't read `/api/apps` — it carries status, owners
  // and capabilities for the management page — but any logged-in member can already OPEN a published app
  // at /apps/<slug>, so naming the published ones is no new exposure. Owner/admin also get the proposed
  // ones (flagged), since the app proxy lets them preview those. Pinning one is a per-member nav pref
  // (`app:<slug>` in navPins); it grants nothing.
  if (method === 'GET' && p === '/api/nav/apps') {
    const admin = isAdmin(me);
    const apps = os.apps.list()
      .filter((a) => a.published || admin)
      .map((a) => ({ id: a.id, name: a.name, icon: a.icon, published: !!a.published }));
    return sendJson(res, 200, { apps });
  }
  if (method === 'GET' && p === '/api/apps') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const apps = os.apps.list().map((a) => appView(a, appSup));
    return sendJson(res, 200, { apps, enabled: os.apps.enabled });
  }
  if (method === 'POST' && p === '/api/apps') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    if (!os.apps.enabled) return sendJson(res, 400, { error: 'hosting apps requires a data home' });
    const b = await readBody(req);
    const id = String(b.id || '').trim().toLowerCase();
    const name = String(b.name || '').trim() || id;
    if (!isValidAppSlug(id)) return sendJson(res, 400, { error: 'id must be a DNS-safe slug: lowercase letters, digits and single hyphens (1–32 chars)' });
    if (os.apps.get(id)) return sendJson(res, 400, { error: `an app named "${id}" already exists` });
    try {
      const m = os.apps.scaffold(id, { name, icon: b.icon !== undefined ? String(b.icon) : undefined, owner: me.email, createdBy: me.email, capabilities: b.capabilities });
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'app.created', data: { app: id, by: me.email } });
      return sendJson(res, 200, { ok: true, app: appView(m, appSup) });
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  const appMatch = p.match(/^\/api\/apps\/([a-z0-9-]+)$/);
  if (appMatch) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const slug = appMatch[1];
    const app = os.apps.get(slug);
    if (!app) return sendJson(res, 404, { error: 'no such app' });
    if (method === 'GET') {
      // Return the manifest, the file tree, the entry source (for the editor's initial file), a tail of
      // the run log, + live status.
      const files = os.apps.listFiles(slug);
      let source = '';
      try { source = fs.readFileSync(path.join(app.dir!, app.entry), 'utf8'); } catch { /* new/renamed entry */ }
      let log = '';
      try { log = fs.readFileSync(path.join(app.dir!, 'app.log'), 'utf8').split('\n').slice(-200).join('\n'); } catch { /* no log yet */ }
      // Which DECLARED secrets currently resolve to a stored value (metadata only, never the value) — so
      // the Settings tab can show set/unset per key.
      const secretsSet = (app.capabilities.secrets ?? []).filter((k) => os.secrets.getSync(os.tenant, `app:${slug}`, k) !== undefined);
      return sendJson(res, 200, { app: appView(app, appSup), files, source, log, secretsSet });
    }
    if (method === 'PUT') {
      const b = await readBody(req);
      const patch: Record<string, unknown> = {};
      for (const k of ['name', 'icon', 'lifecycle'] as const) if (b[k] !== undefined) patch[k] = b[k];
      if (b.idleTimeoutSec !== undefined) patch.idleTimeoutSec = Number(b.idleTimeoutSec);
      if (b.capabilities !== undefined) patch.capabilities = b.capabilities;
      if (b.domains !== undefined) {
        const wanted = sanitizeAppDomains(b.domains);
        // Reject a host that would shadow the console (base domain / tenant subdomain / localhost / IP)
        // or one already bound to a DIFFERENT app in this tenant (a domain maps to exactly one app).
        const reserved = wanted.filter((d) => currentRegistry?.isReservedDomain(d));
        if (reserved.length) return sendJson(res, 400, { error: `these hosts are reserved and can't be used: ${reserved.join(', ')}` });
        const taken = os.apps.list().filter((a) => a.id !== slug).flatMap((a) => a.domains ?? []);
        const clash = wanted.filter((d) => taken.includes(d));
        if (clash.length) return sendJson(res, 400, { error: `already bound to another app: ${clash.join(', ')}` });
        patch.domains = wanted;
      }
      const saved = os.apps.save(slug, patch) ?? app;
      if (typeof b.source === 'string') { try { fs.writeFileSync(path.join(app.dir!, saved.entry), String(b.source)); } catch (e) { return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) }); } }
      // A manifest/source change to a live app takes effect on the next cold-start — bounce it.
      if (app.published) appSup?.kill(slug, 'edited via console');
      if (b.domains !== undefined) { currentRegistry?.invalidateAppDomains(); os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'app.domains.set', data: { app: slug, domains: saved.domains ?? [], by: me.email } }); }
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'app.updated', data: { app: slug, by: me.email } });
      return sendJson(res, 200, { ok: true, app: appView(os.apps.get(slug)!, appSup) });
    }
    if (method === 'DELETE') {
      appSup?.kill(slug, 'deleted');
      os.apps.remove(slug);
      tm.resolveAppCards(slug, 'rejected'); // the app is gone — its review card can never be acted on
      if ((app.domains ?? []).length) currentRegistry?.invalidateAppDomains();
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'app.deleted', data: { app: slug, by: me.email } });
      return sendJson(res, 200, { ok: true });
    }
  }
  // Per-app source files (multi-file authoring): list the tree, read/write/delete one file. Owner/admin.
  // The store sandboxes every path under the app folder and protects the manifest + runtime state.
  const appFiles = p.match(/^\/api\/apps\/([a-z0-9-]+)\/files$/);
  if (method === 'GET' && appFiles) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    if (!os.apps.get(appFiles[1])) return sendJson(res, 404, { error: 'no such app' });
    return sendJson(res, 200, { files: os.apps.listFiles(appFiles[1]) });
  }
  const appFile = p.match(/^\/api\/apps\/([a-z0-9-]+)\/file$/);
  if (appFile) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const slug = appFile[1];
    const app = os.apps.get(slug);
    if (!app) return sendJson(res, 404, { error: 'no such app' });
    if (method === 'GET') {
      const rel = String(url.searchParams.get('path') || '');
      const content = os.apps.readFile(slug, rel);
      if (content === null) return sendJson(res, 404, { error: 'no such file' });
      return sendJson(res, 200, { path: rel, content });
    }
    if (method === 'PUT') {
      const b = await readBody(req);
      const rel = String(b.path || '');
      if (!os.apps.writeFile(slug, rel, typeof b.content === 'string' ? b.content : '')) return sendJson(res, 400, { error: 'invalid or protected path' });
      if (app.published) appSup?.kill(slug, 'file edited via console'); // bounce so the change shows next open
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'app.file.written', data: { app: slug, path: rel, by: me.email } });
      return sendJson(res, 200, { ok: true, files: os.apps.listFiles(slug) });
    }
    if (method === 'DELETE') {
      const rel = String(url.searchParams.get('path') || '');
      if (!os.apps.deleteFile(slug, rel)) return sendJson(res, 400, { error: 'cannot delete (missing, protected, or the entry file)' });
      if (app.published) appSup?.kill(slug, 'file deleted via console');
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'app.file.deleted', data: { app: slug, path: rel, by: me.email } });
      return sendJson(res, 200, { ok: true, files: os.apps.listFiles(slug) });
    }
  }
  // Store/clear a value for one of an app's declared secrets (owner/admin), sealed under `app:<slug>` in
  // the vault. Write-only: the value is never returned or audited, only the key. The app reads it via
  // launch injection or /api/app/secret/get.
  const appSecret = p.match(/^\/api\/apps\/([a-z0-9-]+)\/secret$/);
  if (appSecret) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const slug = appSecret[1];
    const app = os.apps.get(slug);
    if (!app) return sendJson(res, 404, { error: 'no such app' });
    if (method === 'PUT') {
      const b = await readBody(req);
      const key = String(b.key || '').trim();
      const value = b.value != null ? String(b.value) : '';
      if (!key) return sendJson(res, 400, { error: 'key is required' });
      if (!value) return sendJson(res, 400, { error: 'value is required' });
      os.secrets.set(os.tenant, key, value, { principal: `app:${slug}`, updatedBy: me.email });
      if (app.published) appSup?.kill(slug, 'secret changed'); // bounce so injection picks up the new value
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'app.secret.set', data: { app: slug, key, by: me.email } });
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'DELETE') {
      const key = String(url.searchParams.get('key') || '').trim();
      if (!key) return sendJson(res, 400, { error: 'key is required' });
      os.secrets.delete(os.tenant, key, `app:${slug}`);
      if (app.published) appSup?.kill(slug, 'secret cleared');
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'app.secret.cleared', data: { app: slug, key, by: me.email } });
      return sendJson(res, 200, { ok: true });
    }
  }
  const appPub = p.match(/^\/api\/apps\/([a-z0-9-]+)\/(publish|unpublish|stop|access\/approve|access\/discard)$/);
  if (method === 'POST' && appPub) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const [, slug, action] = appPub;
    const cur = os.apps.get(slug);
    if (!cur) return sendJson(res, 404, { error: 'no such app' });
    if (action === 'stop') { appSup?.kill(slug, 'stopped via console'); return sendJson(res, 200, { ok: true }); }
    // An agent's parked capability widening (see /api/apps/update): approve applies it and bounces the
    // app so its next launch carries the new grant; discard drops it. Either way the request card closes.
    if (action === 'access/approve' || action === 'access/discard') {
      if (!cur.pendingCapabilities) return sendJson(res, 400, { error: 'no access change is waiting' });
      const approve = action === 'access/approve';
      os.apps.settleCapabilities(slug, approve);
      if (approve && cur.published) appSup?.kill(slug, 'access approved');
      tm.resolveAppCards(slug, approve ? 'approved' : 'rejected');
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: approve ? 'app.capabilities.approved' : 'app.capabilities.discarded', data: { app: slug, by: me.email, requestedBy: cur.pendingCapabilitiesBy, capabilities: cur.pendingCapabilities } });
      return sendJson(res, 200, { ok: true, app: appView(os.apps.get(slug)!, appSup) });
    }
    const published = action === 'publish';
    // Publishing reviews the whole app, so a parked access request rides along with it.
    if (published && cur.pendingCapabilities) os.apps.settleCapabilities(slug, true);
    os.apps.setPublished(slug, published);
    if (!published) appSup?.kill(slug, 'unpublished');
    // Publishing IS the card's ask ("review its code + capabilities and publish it"), so close the review
    // card here — the console acts on the app, never on the card, and without this it sits in Needs you
    // forever. Unpublishing deliberately does NOT close one: nothing about the app has been reviewed.
    if (published) tm.resolveAppCards(slug, 'approved');
    // Publish state gates which domains are live (only published apps route by Host) → refresh the index.
    if ((os.apps.get(slug)?.domains ?? []).length) currentRegistry?.invalidateAppDomains();
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: published ? 'app.published' : 'app.unpublished', data: { app: slug, by: me.email } });
    return sendJson(res, 200, { ok: true, app: appView(os.apps.get(slug)!, appSup) });
  }

  // ── artifacts (the deliverables gallery) ──────────────────────────────────────
  //    Any member, but scoped exactly like the inbox: owner/admin see all; a member sees only
  //    artifacts from sessions they spawned (or an automation they created). Unlike the raw file
  //    browser this exposes only curated, published deliverables — never the whole data home.
  if (method === 'GET' && p === '/api/artifacts') {
    // A member sees an artifact if it's from a session they own (provenance) OR it's shared with the
    // whole tenant. The public share TOKEN is a credential, not display data — surface it (and the
    // resolved link) only to whoever may manage sharing (owner/admin/producer); everyone else gets a
    // plain `public` boolean so the UI can badge it without leaking the URL.
    // `?archived=1` returns the soft-archived set (the Library "show archived / restore" view); default is live.
    const source = url.searchParams.get('archived') === '1' ? os.artifacts.listArchived() : os.artifacts.list();
    const visible = source.filter((a) => tm.canViewSpawn(a.source ?? null, me) || a.sharedTeam);
    const shaped = visible.map((a) => {
      const mine = isAdmin(me) || a.source === me.id;
      return {
        ...a,
        public: !!a.shareToken,
        shareToken: mine ? a.shareToken : undefined,
        shareExpiresAt: mine ? a.shareExpiresAt : undefined,
        shareUrl: mine && a.shareToken ? sharedLinkFor(req, a.shareToken) : undefined,
      };
    });
    return sendJson(res, 200, { artifacts: shaped, enabled: os.artifacts.enabled });
  }
  // (An artifact an agent SHOWED in a Messages conversation is readable by the people in that conversation.)
  const artRawMatch = p.match(/^\/api\/artifacts\/([\w-]+)\/raw$/);
  if (method === 'GET' && artRawMatch) {
    const a = os.artifacts.get(artRawMatch[1]);
    if (!a) return sendJson(res, 404, { error: 'not found' });
    if (!tm.canViewSpawn(a.source ?? null, me) && !a.sharedTeam && !os.chatRooms.shownTo(a.id, me.id)) return sendJson(res, 403, { error: 'forbidden' });
    const resolved = os.artifacts.readPath(a.id, url.searchParams.get('file') || undefined);
    if (!resolved) return sendJson(res, 404, { error: 'file not found' });
    return streamArtifactFile(req, res, resolved);
  }
  // Library card thumbnail — a small cached WebP/JPEG of an image (or a video's first frame) so the grid
  // never pulls full-size files to paint a card. Same gate as /raw. Falls back to the raw image when the
  // box has no encoder, and 404s for a type with nothing to preview (the card then draws its icon).
  const artThumbMatch = p.match(/^\/api\/artifacts\/([\w-]+)\/thumb$/);
  if (method === 'GET' && artThumbMatch) {
    const a = os.artifacts.get(artThumbMatch[1]);
    if (!a) return sendJson(res, 404, { error: 'not found' });
    if (!tm.canViewSpawn(a.source ?? null, me) && !a.sharedTeam && !os.chatRooms.shownTo(a.id, me.id)) return sendJson(res, 403, { error: 'forbidden' });
    const resolved = os.artifacts.readPath(a.id);
    const thumbs = os.artifacts.thumbsDir();
    if (!resolved || !thumbs) return sendJson(res, 404, { error: 'file not found' });
    const t = await artifactThumb(thumbs, a.id, resolved);
    if (t.kind === 'none') return sendJson(res, 404, { error: 'no preview for this type' });
    // The console versions the URL (`?v=<bytes>`), so a thumb may be cached hard; an edit changes the URL.
    res.setHeader('cache-control', 'private, max-age=604800');
    return streamArtifactFile(req, res, t.kind === 'thumb' ? { absPath: t.absPath, mime: t.mime, filename: 'thumb' } : resolved);
  }
  // Markdown deliverable → PDF, rendered on demand (never stored: the .md stays the source of truth, so
  // an edit can't leave a stale PDF beside it). Same gate as /raw. Markdown only for now — the button
  // promises exactly what it delivers.
  const artPdfMatch = p.match(/^\/api\/artifacts\/([\w-]+)\/pdf$/);
  if (method === 'GET' && artPdfMatch) {
    const a = os.artifacts.get(artPdfMatch[1]);
    if (!a) return sendJson(res, 404, { error: 'not found' });
    if (!tm.canViewSpawn(a.source ?? null, me) && !a.sharedTeam) return sendJson(res, 403, { error: 'forbidden' });
    if (!isMarkdownArtifact(a.mime, a.filename)) return sendJson(res, 400, { error: 'only Markdown artifacts can be exported as PDF' });
    const resolved = os.artifacts.readPath(a.id);
    if (!resolved) return sendJson(res, 404, { error: 'file not found' });
    let md: string;
    try { md = fs.readFileSync(resolved.absPath, 'utf8'); } catch { return sendJson(res, 404, { error: 'file not readable' }); }
    const when = new Date(a.createdAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
    const pdf = markdownToPdf(md, { title: a.title || a.filename, subtitle: `${a.agent} · ${when}` });
    const name = a.filename.replace(/\.(md|markdown)$/i, '') + '.pdf';
    os.audit.append({ ts: Date.now(), runId: a.sessionId, tenant: os.tenant, principal: me.email, type: 'artifact.pdf.exported', data: { id: a.id, filename: name, bytes: pdf.length } });
    res.writeHead(200, {
      'content-type': 'application/pdf',
      'content-length': String(pdf.length),
      // attachment, not inline: this route exists because someone asked for a FILE to send on.
      'content-disposition': `attachment; filename="${name.replace(/[^\w.\-]+/g, '_')}"`,
      'cache-control': 'no-store',
    });
    res.end(pdf);
    return;
  }
  const artMatch = p.match(/^\/api\/artifacts\/([\w-]+)$/);
  // Move an artifact into a folder ('' = root). Same gate as delete: owner/admin, or the member whose
  // session produced it. Auto-apply + audited (`artifact.moved`) — folders are organizing metadata.
  if (method === 'PATCH' && artMatch) {
    const a = os.artifacts.get(artMatch[1]);
    if (!a) return sendJson(res, 404, { error: 'not found' });
    if (!isAdmin(me) && a.source !== me.id) return sendJson(res, 403, { error: 'forbidden' });
    const b = await readBody(req);
    const folder = String(b.folder ?? '');
    os.artifacts.move(a.id, folder);
    const moved = os.artifacts.get(a.id);
    os.audit.append({ ts: Date.now(), runId: a.sessionId, tenant: os.tenant, principal: me.email, type: 'artifact.moved', data: { id: a.id, from: a.folder, to: moved?.folder ?? '' } });
    return sendJson(res, 200, { ok: true, artifact: moved });
  }
  if (method === 'DELETE' && artMatch) {
    const a = os.artifacts.get(artMatch[1]);
    if (!a) return sendJson(res, 404, { error: 'not found' });
    // Owner/admin delete any; a member may delete only their own session's artifacts.
    if (!isAdmin(me) && a.source !== me.id) return sendJson(res, 403, { error: 'forbidden' });
    os.artifacts.remove(a.id);
    os.audit.append({ ts: Date.now(), runId: a.sessionId, tenant: os.tenant, principal: me.email, type: 'artifact.deleted', data: { id: a.id, filename: a.filename } });
    return sendJson(res, 200, { ok: true });
  }
  // Restore a soft-archived artifact back into the Library (the reverse of the Insights declutter apply).
  const artUnarchive = p.match(/^\/api\/artifacts\/([\w-]+)\/unarchive$/);
  if (method === 'POST' && artUnarchive) {
    const a = os.artifacts.get(artUnarchive[1]);
    if (!a) return sendJson(res, 404, { error: 'not found' });
    if (!isAdmin(me) && a.source !== me.id) return sendJson(res, 403, { error: 'forbidden' });
    os.artifacts.unarchive(a.id);
    os.audit.append({ ts: Date.now(), runId: a.sessionId, tenant: os.tenant, principal: me.email, type: 'artifact.unarchived', data: { id: a.id } });
    return sendJson(res, 200, { ok: true });
  }
  // Share an artifact beyond its producer — same gate as move/delete (owner/admin, or the producing
  // member). `team` toggles whole-tenant Library visibility; `public` mints/revokes the login-free
  // `/shared/<token>` link. Either field is optional; only the ones present are applied. Auto-apply +
  // audited (`artifact.shared`). Returns the updated artifact incl. the resolved public link (if any).
  const artShareMatch = p.match(/^\/api\/artifacts\/([\w-]+)\/share$/);
  if (method === 'POST' && artShareMatch) {
    const a = os.artifacts.get(artShareMatch[1]);
    if (!a) return sendJson(res, 404, { error: 'not found' });
    if (!isAdmin(me) && a.source !== me.id) return sendJson(res, 403, { error: 'forbidden' });
    const b = await readBody(req);
    if (typeof b.team === 'boolean') os.artifacts.setTeamShared(a.id, b.team);
    if (typeof b.public === 'boolean') os.artifacts.setPublic(a.id, b.public);
    const updated = os.artifacts.get(a.id)!;
    os.audit.append({ ts: Date.now(), runId: a.sessionId, tenant: os.tenant, principal: me.email, type: 'artifact.shared', data: { id: a.id, team: updated.sharedTeam, public: !!updated.shareToken } });
    return sendJson(res, 200, { ok: true, artifact: { ...updated, public: !!updated.shareToken, shareUrl: updated.shareToken ? sharedLinkFor(req, updated.shareToken) : undefined } });
  }
  // Edit a TEXT/markdown deliverable's content in place — human curation of a published artifact. Same
  // gate as move/delete/share (owner/admin, or the producing member). The store refuses non-text mimes.
  // Auto-apply + audited (`artifact.edited`); the snapshot id-dir/filename are unchanged so links persist.
  const artContentMatch = p.match(/^\/api\/artifacts\/([\w-]+)\/content$/);
  if (method === 'PUT' && artContentMatch) {
    const a = os.artifacts.get(artContentMatch[1]);
    if (!a) return sendJson(res, 404, { error: 'not found' });
    if (!isAdmin(me) && a.source !== me.id) return sendJson(res, 403, { error: 'forbidden' });
    const b = await readBody(req);
    if (typeof b.content !== 'string') return sendJson(res, 400, { error: 'content (string) required' });
    const r = os.artifacts.writeContent(a.id, b.content);
    if (!r.ok) return sendJson(res, 400, { error: r.error });
    os.audit.append({ ts: Date.now(), runId: a.sessionId, tenant: os.tenant, principal: me.email, type: 'artifact.edited', data: { id: a.id, filename: a.filename, bytes: r.artifact.bytes, was: a.bytes } });
    return sendJson(res, 200, { ok: true, artifact: r.artifact });
  }

  // ── policy (the risk ruleset). Read: owner/admin. Edit: OWNER only — it governs what needs
  //    approval, so an admin must not be able to downgrade a red rule to bypass owner sign-off. ──
  if (method === 'GET' && p === '/api/policy') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    if (!(os.policy instanceof JsonPolicyEngine)) return sendJson(res, 200, { editable: false, id: os.policy.id });
    // `drift` rides along on the read the console already makes, so a tenant carrying a rule the product
    // retired is visible the moment anyone opens the Policy page — the failure mode it fixes is that
    // nobody ever went looking. See src/governance/policy-baseline.ts.
    return sendJson(res, 200, { editable: true, document: os.policy.document, canEdit: me.role === 'owner', drift: os.policyDrift() ?? undefined });
  }
  if (method === 'PUT' && p === '/api/policy') {
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
    if (!(os.policy instanceof JsonPolicyEngine)) return sendJson(res, 400, { error: 'active policy engine is not editable' });
    const b = await readBody(req);
    const err = validatePolicyDocument(b.document);
    if (err) return sendJson(res, 400, { error: err });
    const doc = b.document as PolicyDocument;
    os.applyPolicyDocument(doc, me.email, 'edited in the console'); // snapshot + persist + hot reload
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'policy.updated', data: { id: doc.id, rules: doc.rules.length } });
    return sendJson(res, 200, { ok: true, document: os.policy.document });
  }
  // Drop rules the product RETIRED that this tenant still enforces. OWNER only, like PUT /api/policy —
  // it LOOSENS the ruleset, which is exactly why it is a click and not something boot does on its own
  // (the same retired rule is pure noise on one tenant and a guardrail somebody uses on another).
  // Removal only, by index, re-validated server-side against the live document.
  if (method === 'POST' && p === '/api/policy/drift/drop') {
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
    if (!(os.policy instanceof JsonPolicyEngine)) return sendJson(res, 400, { error: 'active policy engine is not editable' });
    const b = await readBody(req);
    const indices = Array.isArray(b.indices) ? b.indices.filter((i: unknown): i is number => Number.isInteger(i)) : [];
    if (!indices.length) return sendJson(res, 400, { error: 'indices required' });
    const out = os.dropRetiredPolicyRules(indices, me.email);
    if (!out) return sendJson(res, 400, { error: 'no bundled baseline to compare against' });
    if (out.dropped.length) {
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'policy.retired_dropped',
        data: { rev: out.rev, dropped: out.dropped.map((r) => r.match.capability), count: out.dropped.length } });
    }
    return sendJson(res, 200, { ok: true, rev: out.rev, dropped: out.dropped.length, document: os.policy.document, drift: os.policyDrift() ?? undefined });
  }
  // Agent policy proposals — the owner-approved fine-tuning path (tighten-only). Review list is owner/admin;
  // approve/reject/revert are OWNER only (same guard as PUT /api/policy — an admin may see but not rewrite).
  if (method === 'GET' && p === '/api/policy/proposals') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, { proposals: tm.openPolicyProposals(), canApply: me.role === 'owner' });
  }
  const propApprove = p.match(/^\/api\/policy\/proposals\/([\w.-]+)\/approve$/);
  if (method === 'POST' && propApprove) {
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required — applying a policy change is an owner act' });
    if (!(os.policy instanceof JsonPolicyEngine)) return sendJson(res, 400, { error: 'active policy engine is not editable' });
    const card = tm.policyProposalCard(propApprove[1]);
    if (!card) return sendJson(res, 404, { error: 'no such policy proposal' });
    if (card.status !== 'open') return sendJson(res, 409, { error: 'this proposal was already resolved' });
    // Re-evaluate against the CURRENT doc (it may have changed since the proposal was filed) so we never
    // apply a stale delta, and the tighten-only guarantee is re-checked at apply time.
    const thresholds = os.settings.governanceThresholds() as unknown as Record<string, number>;
    const result = applyProposal(os.policy.document, card.delta, thresholds);
    if ('error' in result) return sendJson(res, 400, { error: `can't apply — the policy changed since this was proposed (${result.error}). Ask the agent to re-propose.` });
    const rev = os.applyPolicyDocument(result.doc, me.email, `approved ${card.agent}'s proposal: ${card.preview ?? card.delta.kind}`);
    tm.setPolicyProposalStatus(propApprove[1], 'approved');
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'policy.proposal.approved', data: { by: me.email, agent: card.agent, kind: card.delta.kind, capability: card.delta.match.capability, preview: card.preview, rev } });
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'policy.updated', data: { id: result.doc.id, rules: result.doc.rules.length } });
    return sendJson(res, 200, { ok: true, rev, document: os.policy.document });
  }
  const propReject = p.match(/^\/api\/policy\/proposals\/([\w.-]+)\/reject$/);
  if (method === 'POST' && propReject) {
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
    const card = tm.policyProposalCard(propReject[1]);
    if (!card) return sendJson(res, 404, { error: 'no such policy proposal' });
    if (card.status !== 'open') return sendJson(res, 409, { error: 'this proposal was already resolved' });
    const b = await readBody(req);
    tm.setPolicyProposalStatus(propReject[1], 'rejected');
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'policy.proposal.rejected', data: { by: me.email, agent: card.agent, kind: card.delta.kind, capability: card.delta.match.capability, note: b.note ? String(b.note) : undefined } });
    return sendJson(res, 200, { ok: true });
  }
  // Policy revision history + one-click revert (owner). Every edit path (console, always-approve, approved
  // proposal) snapshots here, so a bad change rolls back to any prior full document.
  if (method === 'GET' && p === '/api/policy/revisions') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, { revisions: os.policyRevisions.list(), canRevert: me.role === 'owner' });
  }
  const polRevert = p.match(/^\/api\/policy\/revisions\/(\d+)\/revert$/);
  if (method === 'POST' && polRevert) {
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
    if (!(os.policy instanceof JsonPolicyEngine)) return sendJson(res, 400, { error: 'active policy engine is not editable' });
    const target = os.policyRevisions.get(Number(polRevert[1]));
    if (!target) return sendJson(res, 404, { error: 'no such revision' });
    const rev = os.applyPolicyDocument(target.document, me.email, `reverted to rev ${target.rev}`);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'policy.reverted', data: { to: target.rev, rev, id: target.document.id } });
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'policy.updated', data: { id: target.document.id, rules: target.document.rules.length } });
    return sendJson(res, 200, { ok: true, rev, document: os.policy.document });
  }

  // ── connectors (user-registered MCP servers: Slack / Gmail / GitHub / …) ─────
  // Live Composio connections (read from composio.dev): the member's own apps + the company entity's.
  if (method === 'GET' && p === '/api/connections') {
    const key = os.settings.composioApiKey();
    if (!key) return sendJson(res, 200, { keySet: false, company: [], mine: [], teamShared: [] });
    // Plus every connection a TEAMMATE marked available to the team: one live read per sharing owner
    // (normally none or one) so the row carries a real status, not a stale one cached at share time.
    const shares = os.composioShares.list().filter((s) => s.userId !== me.email);
    const owners = [...new Set(shares.map((s) => s.userId))];
    const [company, mine, ...borrowed] = await Promise.all([
      listConnectedAccounts(key, serviceUserId(os.tenant)),
      listConnectedAccounts(key, me.email),
      ...owners.map((u) => listConnectedAccounts(key, u)),
    ]);
    const live = new Map(borrowed.flat().map((a) => [a.id, a]));
    const teamShared = shares.map((s) => {
      const a = live.get(s.id);
      return {
        id: s.id,
        toolkit: s.toolkit,
        // A share whose account was revoked straight on composio.dev shows as gone rather than
        // silently pretending to work; the row is pruned on the owner's next share toggle.
        status: a?.status ?? 'REVOKED',
        name: a?.name ?? s.name,
        ownerEmail: s.userId,
        ownerMemberId: s.ownerMemberId,
      };
    });
    // `mine` rows carry their own share state so the row can render Share / Unshare directly.
    const sharedIds = os.composioShares.sharedIdsFor(me.email);
    // The account BEHIND each connection (composio-identity.ts). Composio's entity id is a shelf, not an
    // identity: a company app can be an individual's personal login, which is how a sheet ended up owned
    // by a teammate nobody had asked. Served from the cache so the page stays fast; the refresh below
    // keeps that cache honest.
    const identities = os.composioIdentities.byConnection([
      serviceUserId(os.tenant), me.email, ...owners,
    ]);
    // Claims: a company row that is really one person's account. Carried on the row so the console can
    // render whose it is (and offer to give it back) without a second call.
    const claims = new Map(os.composioClaims.list().map((c) => [c.id, c]));
    const memberName = (id: string): string => os.team.getMember(id)?.name || os.team.getMember(id)?.email || id;
    const withAccount = <T extends { id: string }>(a: T): T & { account: string; claimedBy?: string; claimedByMember?: string } => {
      const c = claims.get(a.id);
      return {
        ...a,
        account: identities.get(a.id)?.account ?? '',
        ...(c ? { claimedBy: memberName(c.memberId), claimedByMember: c.memberId } : {}),
      };
    };
    return sendJson(res, 200, {
      keySet: true,
      company: company.map(withAccount),
      mine: mine.map((a) => withAccount({ ...a, shared: sharedIds.has(a.id) })),
      teamShared: teamShared.map(withAccount),
      me: me.email,
      companyEntity: serviceUserId(os.tenant),
    });
  }
  // Re-resolve WHOSE account is behind each connection, and what has expired. A live probe (a mint plus
  // two round trips per entity), so it is an explicit action rather than something every page load pays
  // for: the Connections page offers it, and a launch fires it in the background at most every 6h.
  // Any member may refresh their own shelf + the company one; nobody else's.
  if (method === 'POST' && p === '/api/connections/refresh') {
    if (!os.settings.composioApiKey()) return sendJson(res, 400, { error: 'no Composio API key' });
    const out = await tm.refreshComposioConnections([
      { userId: serviceUserId(os.tenant) },
      { userId: me.email, ownerMemberId: me.id },
    ]);
    return sendJson(res, 200, { ok: true, ...out });
  }
  // Clear SUPERSEDED expired connections — an expired account for an (entity, toolkit) that also has a
  // live one. Deliberately not "delete everything expired": an expired connection with no replacement is
  // the only record that a capability is missing, and deleting it would erase the very thing that tells
  // a human to reconnect. Owner/admin, and scoped to the company shelf + the caller's own.
  if (method === 'POST' && p === '/api/connections/prune') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'only an owner or admin can prune connections' });
    const key = os.settings.composioApiKey();
    if (!key) return sendJson(res, 400, { error: 'no Composio API key' });
    const MIN_AGE_MS = 7 * 24 * 60 * 60 * 1000; // a just-superseded row stays visible for a week
    const [company, mine] = await Promise.all([
      listConnectedAccounts(key, serviceUserId(os.tenant)),
      listConnectedAccounts(key, me.email),
    ]);
    const doomed = supersededExpired([...company, ...mine], MIN_AGE_MS);
    const removed: string[] = [];
    for (const a of doomed) {
      const r = await deleteConnectedAccount(key, a.id);
      if ('error' in r) continue;
      os.composioShares.unshare(a.id);
      removed.push(`${a.toolkit} (${a.userId})`);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'connector.pruned', data: { id: a.id, toolkit: a.toolkit, entity: a.userId, reason: 'superseded-expired' } });
    }
    // Re-read so the cache reflects the deletions rather than keeping ids that no longer exist.
    await tm.refreshComposioConnections([
      { userId: serviceUserId(os.tenant) },
      { userId: me.email, ownerMemberId: me.id },
    ], { notify: false });
    return sendJson(res, 200, { ok: true, removed, kept: doomed.length - removed.length });
  }
  // The inverse of sharing: a COMPANY connection that is really one person's account (someone completed
  // the hosted OAuth while signed in to their own Google/Slack) is claimed back for them. Composio cannot
  // move an account between entities, so this is a marker the launcher enforces — every OTHER run's
  // company session is minted without it. Owner/admin only: a company connection is org property, and
  // letting any member privatise one would silently take a capability away from the whole fleet.
  if (method === 'POST' && p === '/api/connections/claim') {
    const b = await readBody(req);
    const id = String(b.id || '').trim();
    const claimed = b.claimed !== false;
    if (!id) return sendJson(res, 400, { error: 'id is required' });
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'only an owner or admin can change who a company connection belongs to' });
    // Releasing talks to no remote, so it must ALWAYS be possible — a cleared or broken Composio key can
    // never leave a toolkit walled off with no way to give it back.
    if (!claimed) {
      const existing = os.composioClaims.get(id);
      if (!existing) return sendJson(res, 404, { error: 'that connection is not claimed' });
      os.composioClaims.release(id);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'connector.released', data: { id, toolkit: existing.toolkit, member: existing.memberId } });
      return sendJson(res, 200, { ok: true, claimed: false });
    }
    const key = os.settings.composioApiKey();
    if (!key) return sendJson(res, 400, { error: 'no Composio API key' });
    const entity = serviceUserId(os.tenant);
    // Verified against Composio, so a claim can only ever name a real company connection.
    const company = await listConnectedAccounts(key, entity);
    const app = company.find((a) => a.id === id);
    if (!app) return sendJson(res, 404, { error: 'that connection is not on the company shelf' });
    // Who it belongs to: an explicit member, else the one whose email matches the account we resolved
    // for it. The second is the common case and the reason resolving accounts came first — without it
    // there is nothing to match on and the caller has to know.
    const resolved = os.composioIdentities.byConnection([entity]).get(id)?.account ?? '';
    const target = String(b.memberId || '').trim()
      ? os.team.getMember(String(b.memberId).trim())
      : (resolved ? os.team.getMemberByEmail(resolved) : undefined);
    if (!target) {
      return sendJson(res, 400, {
        error: resolved
          ? `no team member has the address ${resolved} — say which member this connection belongs to`
          : 'this connection has no resolved account yet — run Check accounts, or say which member it belongs to',
        resolved,
      });
    }
    os.composioClaims.pruneEntity(entity, new Set(company.map((a) => a.id)));
    os.composioClaims.claim({ id, toolkit: app.toolkit, userId: entity, memberId: target.id, account: resolved, claimedBy: me.email });
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'connector.claimed', data: { id, toolkit: app.toolkit, member: target.id, account: resolved } });
    return sendJson(res, 200, { ok: true, claimed: true, member: { id: target.id, name: target.name } });
  }
  // Mark one of MY Composio connections available to the whole team — or take it back to just me.
  // Composio can't move an account between entities (its `user_id` is immutable and a session may only
  // pin accounts of its own user), so this is a marker the launcher enforces: a shared connection is
  // minted into other members' sessions under MY entity, allowlisted to its toolkit and pinned to its
  // id. Only the owner may share; an owner/admin may also UNSHARE anyone's (governance override).
  if (method === 'POST' && p === '/api/connections/share') {
    const b = await readBody(req);
    const id = String(b.id || '').trim();
    const shared = b.shared !== false;
    if (!id) return sendJson(res, 400, { error: 'id is required' });
    // Revoking is purely local and must ALWAYS be possible — it talks to no remote, so a cleared or
    // broken Composio key can never leave the team stuck with a share they can't take back.
    if (!shared) {
      const existing = os.composioShares.get(id);
      if (!existing) return sendJson(res, 404, { error: 'that connection is not shared' });
      if (existing.userId !== me.email && !isAdmin(me)) return sendJson(res, 403, { error: 'only the owner or an admin can unshare a connection' });
      os.composioShares.unshare(id);
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'connector.unshared', data: { id, toolkit: existing.toolkit, owner: existing.userId } });
      return sendJson(res, 200, { ok: true, shared: false });
    }
    // Sharing is owner-only, and verified against Composio: you can only share an account that really
    // is yours, so no one can publish a teammate's (or the company's) connection by guessing an id.
    const key = os.settings.composioApiKey();
    if (!key) return sendJson(res, 400, { error: 'no Composio API key' });
    const owned = await listConnectedAccounts(key, me.email);
    const app = owned.find((a) => a.id === id);
    if (!app) return sendJson(res, 404, { error: 'that connection is not one of yours' });
    os.composioShares.pruneEntity(me.email, new Set(owned.map((a) => a.id)));
    os.composioShares.share({ id, toolkit: app.toolkit, userId: me.email, ownerMemberId: me.id, name: app.name, sharedBy: me.email });
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'connector.shared', data: { id, toolkit: app.toolkit, owner: me.email } });
    return sendJson(res, 200, { ok: true, shared: true });
  }
  // Read-only company-integration overview (any member): what's wired at the COMPANY level —
  // Composio company apps, the native Slack app, and org-scoped custom MCP servers. No secrets, just
  // names + status, so everyone can see what their agents have access to without editing rights.
  if (method === 'GET' && p === '/api/integrations/overview') {
    const key = os.settings.composioApiKey();
    const apps = key ? await listConnectedAccounts(key, serviceUserId(os.tenant)) : [];
    const slackMeta = os.settings.slackMeta();
    return sendJson(res, 200, {
      composio: {
        keySet: !!key,
        entity: serviceUserId(os.tenant),
        apps: apps.map((a) => ({ id: a.id, toolkit: a.toolkit, status: a.status })),
      },
      slack: {
        configured: os.settings.slackConfigured(),
        connected: slack ? slack.status().connected : false,
        botUserId: slack ? slack.status().botUserId : '',
      },
      discord: {
        configured: os.settings.discordConfigured(),
        connected: discord ? discord.status().connected : false,
        botUserId: discord ? discord.status().botUserId : '',
      },
      telegram: {
        configured: os.settings.telegramConfigured(),
        connected: telegram ? telegram.status().connected : false,
        username: telegram ? telegram.status().username : '',
      },
      custom: os.connectors
        .list()
        .filter((c) => c.scope === 'org')
        .map((c) => ({ label: c.label, type: c.type, enabled: c.enabled })),
    });
  }
  // The full Composio toolkit catalog (cached) for the connect autocomplete. Any member; needs a key.
  if (method === 'GET' && p === '/api/composio/toolkits') {
    const key = os.settings.composioApiKey();
    const toolkits = key ? await listToolkits(key) : [];
    return sendJson(res, 200, { toolkits });
  }
  // Initiate connecting an app via Composio → returns a hosted OAuth link to complete.
  // COMPANY scope (service entity) is owner/admin-only; personal scope is the member's own.
  if (method === 'POST' && p === '/api/connections/connect') {
    const b = await readBody(req);
    const toolkit = String(b.toolkit || '').trim().toLowerCase();
    const scope = b.scope === 'personal' ? 'personal' : 'company';
    if (!toolkit) return sendJson(res, 400, { error: 'toolkit is required' });
    if (scope === 'company' && !isAdmin(me)) return sendJson(res, 403, { error: 'only an owner or admin can add company connections' });
    const key = os.settings.composioApiKey();
    if (!key) return sendJson(res, 400, { error: 'set a Composio API key in Settings → Integrations first' });
    const userId = scope === 'company' ? serviceUserId(os.tenant) : me.email;
    const r = await initiateConnection(key, userId, toolkit);
    if ('error' in r) return sendJson(res, 502, { error: r.error });
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'connector.connect', data: { toolkit, scope, userId } });
    // Watch for the OAuth to land so live sessions that can reach it are told which MCP server does.
    void tm.watchConnection(userId, toolkit);
    return sendJson(res, 200, { redirectUrl: r.redirectUrl });
  }
  // Disconnect a Composio connected account. COMPANY scope is owner/admin-only; PERSONAL is the
  // member's own. We verify the id actually belongs to that entity before deleting, so a member can
  // never disconnect a company account (or someone else's) by guessing an id.
  if (method === 'POST' && p === '/api/connections/disconnect') {
    const b = await readBody(req);
    const id = String(b.id || '').trim();
    const scope = b.scope === 'personal' ? 'personal' : 'company';
    if (!id) return sendJson(res, 400, { error: 'id is required' });
    if (scope === 'company' && !isAdmin(me)) return sendJson(res, 403, { error: 'only an owner or admin can disconnect a company app' });
    const key = os.settings.composioApiKey();
    if (!key) return sendJson(res, 400, { error: 'no Composio API key' });
    const entity = scope === 'company' ? serviceUserId(os.tenant) : me.email;
    const owned = await listConnectedAccounts(key, entity);
    if (!owned.some((a) => a.id === id)) return sendJson(res, 404, { error: 'connection not found for this scope' });
    const r = await deleteConnectedAccount(key, id);
    if ('error' in r) return sendJson(res, 502, { error: r.error });
    // Disconnecting also revokes any team share of it — the account it pinned no longer exists.
    os.composioShares.unshare(id);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'connector.disconnect', data: { id, scope, entity } });
    return sendJson(res, 200, { ok: true });
  }
  // Open agent connection requests (`connection_request`). An admin sees every open request; a plain
  // member sees only the PERSONAL ones addressed to them (their own account to connect).
  if (method === 'GET' && p === '/api/connections/requests') {
    return sendJson(res, 200, { requests: tm.openConnectionRequests(isAdmin(me) ? undefined : me.id) });
  }
  // Fulfill a connection request: initiate the Composio OAuth and hand back the hosted link to finish in
  // the browser. COMPANY scope ⇒ owner/admin; PERSONAL ⇒ only the member whose account it is (an admin
  // can't OAuth someone else's personal account). Marks the card fulfilled either way.
  const connReqFulfill = p.match(/^\/api\/connections\/requests\/([\w.-]+)\/fulfill$/);
  if (method === 'POST' && connReqFulfill) {
    const card = tm.connectionRequestCard(connReqFulfill[1]);
    if (!card) return sendJson(res, 404, { error: 'no such connection request' });
    if (card.status !== 'open') return sendJson(res, 409, { error: 'this request was already resolved' });
    if (card.scope === 'company' ? !isAdmin(me) : me.id !== card.member) {
      return sendJson(res, 403, { error: card.scope === 'company' ? 'only an owner or admin can add a company connection' : 'only the member this personal connection is for can complete it' });
    }
    const key = os.settings.composioApiKey();
    if (!key) return sendJson(res, 400, { error: 'set a Composio API key in Settings → Integrations first' });
    const entity = card.scope === 'company' ? serviceUserId(os.tenant) : (os.team.getMember(card.member)?.email ?? '');
    if (!entity) return sendJson(res, 404, { error: 'the member this connection is for no longer exists' });
    const r = await initiateConnection(key, entity, card.toolkit);
    if ('error' in r) return sendJson(res, 502, { error: r.error });
    tm.setConnectionRequestStatus(connReqFulfill[1], 'fulfilled');
    void tm.watchConnection(entity, card.toolkit);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'connection.request.fulfilled', data: { toolkit: card.toolkit, scope: card.scope, entity, requestedBy: card.agent } });
    return sendJson(res, 200, { ok: true, redirectUrl: r.redirectUrl });
  }
  const connReqDismiss = p.match(/^\/api\/connections\/requests\/([\w.-]+)\/dismiss$/);
  if (method === 'POST' && connReqDismiss) {
    const card = tm.connectionRequestCard(connReqDismiss[1]);
    if (!card) return sendJson(res, 404, { error: 'no such connection request' });
    if (card.status !== 'open') return sendJson(res, 409, { error: 'this request was already resolved' });
    if (card.scope === 'company' ? !isAdmin(me) : me.id !== card.member) {
      return sendJson(res, 403, { error: 'not yours to dismiss' });
    }
    tm.setConnectionRequestStatus(connReqDismiss[1], 'rejected');
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'connection.request.dismissed', data: { toolkit: card.toolkit, scope: card.scope, requestedBy: card.agent } });
    return sendJson(res, 200, { ok: true });
  }
  if (method === 'GET' && p === '/api/connectors') {
    return sendJson(res, 200, {
      // A member sees every company (org) connector + their own personal ones; owner/admin see all.
      connectors: os.connectors.listForConsole(me.id, isAdmin(me)).map(redact),
      catalog: CATALOG,
      // Native capabilities are the built-in, hand-written governed effects (the hybrid side).
      native: os.registry.list().map((c) => ({ id: c.id, description: c.description, defaultRisk: c.defaultRisk })),
    });
  }
  if (method === 'POST' && p === '/api/connectors') {
    const b = await readBody(req);
    if (!b.type) return sendJson(res, 400, { error: 'type is required' });
    const type = String(b.type);
    // Company (org) connectors are owner/admin-managed; personal ones any member adds for themselves.
    const scope = b.scope === 'personal' ? 'personal' : 'org';
    if (scope === 'org' && !isAdmin(me)) return sendJson(res, 403, { error: 'only an owner or admin can add a company connector' });

    // A non-admin adding a PERSONAL connector may only instantiate a known catalog template
    // (Slack/Gmail/GitHub/Drive/Composio) with their OWN credentials — never a free-form `custom`
    // command/url, and never an override of the template's command/args/transport. Otherwise a
    // member could run an arbitrary local command under the shared service account (which holds the
    // owner's Claude creds, the DB, and every session's tokens). So for them we take only the
    // credential fields (env/headers) and derive the rest from the template. Admins keep full control.
    const memberControlled = scope === 'personal' && !isAdmin(me);
    if (memberControlled && !CATALOG.some((t) => t.type === type && t.type !== 'custom' && t.type !== 'custom-remote')) {
      return sendJson(res, 403, { error: 'you can only add connectors from the catalog (Slack, Gmail, GitHub, Drive, Composio)' });
    }
    try {
      const created = os.connectors.add({
        type,
        label: b.label ? String(b.label) : undefined,
        description: b.description ? String(b.description) : undefined,
        // For member-controlled connectors, command/args/url/transport come from the catalog template
        // (add() fills them) — only credentials are accepted from the client.
        transport: memberControlled ? undefined : (b.transport === 'http' || b.transport === 'sse' || b.transport === 'stdio' ? b.transport : undefined),
        command: memberControlled ? undefined : (b.command ? String(b.command) : undefined),
        args: memberControlled ? undefined : (Array.isArray(b.args) ? b.args.map(String) : undefined),
        url: memberControlled ? undefined : (b.url ? String(b.url) : undefined),
        headers: b.headers && typeof b.headers === 'object' ? b.headers : undefined,
        env: b.env && typeof b.env === 'object' ? b.env : undefined,
        // The owner is always the caller — never trust a client-supplied owner id.
        scope,
        ownerMemberId: scope === 'personal' ? me.id : undefined,
      });
      warmConnectorPackages(os, [created]);
      return sendJson(res, 200, redact(created));
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  const connMatch = p.match(/^\/api\/connectors\/([\w-]+)$/);
  if (connMatch) {
    const id = connMatch[1];
    if (method === 'DELETE' || method === 'PATCH') {
      const c = os.connectors.get(id);
      if (!c) return sendJson(res, 404, { error: 'not found' });
      // Org connectors: owner/admin only. Personal: the owner, or an owner/admin (oversight).
      const canManage = isAdmin(me) || (c.scope === 'personal' && c.ownerMemberId === me.id);
      if (!canManage) return sendJson(res, 403, { error: 'not allowed to manage this connector' });
    }
    if (method === 'DELETE') {
      const ok = os.connectors.remove(id);
      return sendJson(res, ok ? 200 : 404, { ok });
    }
    if (method === 'PATCH') {
      const b = await readBody(req);
      // Share/un-share a personal connector with the team (owner or admin, enforced by canManage above).
      if (typeof b.shared === 'boolean') {
        const c = os.connectors.get(id);
        if (c && c.scope !== 'personal') return sendJson(res, 400, { error: 'only personal connectors can be shared' });
        const updated = os.connectors.setShared(id, b.shared);
        if (updated) os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'connector.shared', data: { connector: id, shared: b.shared } });
        return sendJson(res, updated ? 200 : 404, updated ? redact(updated) : { error: 'not found' });
      }
      const updated = os.connectors.setEnabled(id, !!b.enabled);
      if (updated?.enabled) warmConnectorPackages(os, [updated]);
      return sendJson(res, updated ? 200 : 404, updated ? redact(updated) : { error: 'not found' });
    }
  }

  // ── host connections (Host shape of the access model — docs/host-connections-plan.md, Phase 2a) ──
  // Governed reachable destinations (SSH / internal HTTP / DB). Same org/personal/shared ownership +
  // auth as connectors. The governance that reads these rows is Phase 2b (not wired yet).
  if (method === 'GET' && p === '/api/hosts') {
    return sendJson(res, 200, { hosts: os.hosts.listForConsole(me.id, isAdmin(me)).map(redactHost) });
  }
  if (method === 'POST' && p === '/api/hosts') {
    const b = await readBody(req);
    // Company (org) hosts are owner/admin-managed; personal ones any member adds for themselves.
    const scope = b.scope === 'personal' ? 'personal' : 'org';
    if (scope === 'org' && !isAdmin(me)) return sendJson(res, 403, { error: 'only an owner or admin can add a company host' });
    try {
      const created = os.hosts.add({
        name: b.name ? String(b.name) : '',
        match: b.match ? String(b.match) : '',
        protocol: b.protocol ? (b.protocol as HostProtocol) : undefined,
        credential: b.credential ? String(b.credential) : undefined,
        posture: b.posture ? (b.posture as HostPosture) : undefined,
        // The owner is always the caller — never trust a client-supplied owner id.
        scope,
        ownerMemberId: scope === 'personal' ? me.id : undefined,
      });
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'host.added', data: { host: created.id, scope, match: created.match, protocol: created.protocol } });
      return sendJson(res, 200, redactHost(created));
    } catch (e) {
      return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }
  // Publish a proposed host (owner/admin) → active (enabled, no longer proposed). Reject = DELETE.
  const hostPublish = p.match(/^\/api\/hosts\/([\w-]+)\/publish$/);
  if (method === 'POST' && hostPublish) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const id = hostPublish[1];
    const before = os.hosts.get(id);
    if (!before?.proposed) return sendJson(res, 404, { error: 'no such proposed host' });
    const published = os.hosts.publish(id);
    if (published) os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'host.published', data: { host: id, match: published.match, protocol: published.protocol, proposedBy: before.proposedBy } });
    return sendJson(res, published ? 200 : 404, published ? redactHost(published) : { error: 'not found' });
  }
  const hostMatch = p.match(/^\/api\/hosts\/([\w-]+)$/);
  if (hostMatch) {
    const id = hostMatch[1];
    const h = os.hosts.get(id);
    if (!h) return sendJson(res, 404, { error: 'not found' });
    // Org hosts: owner/admin only. Personal: the owner, or an owner/admin (oversight). Same as connectors.
    const canManage = isAdmin(me) || (h.scope === 'personal' && h.ownerMemberId === me.id);
    if (!canManage) return sendJson(res, 403, { error: 'not allowed to manage this host' });
    if (method === 'DELETE') {
      const ok = os.hosts.remove(id);
      if (ok) os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'host.removed', data: { host: id } });
      return sendJson(res, ok ? 200 : 404, { ok });
    }
    if (method === 'PATCH') {
      const b = await readBody(req);
      try {
        // Share/un-share a personal host with the team.
        if (typeof b.shared === 'boolean') {
          if (h.scope !== 'personal') return sendJson(res, 400, { error: 'only personal hosts can be shared' });
          const updated = os.hosts.setShared(id, b.shared);
          if (updated) os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'host.shared', data: { host: id, shared: b.shared } });
          return sendJson(res, updated ? 200 : 404, updated ? redactHost(updated) : { error: 'not found' });
        }
        // Enable/disable.
        if (typeof b.enabled === 'boolean') {
          const updated = os.hosts.setEnabled(id, b.enabled);
          return sendJson(res, updated ? 200 : 404, updated ? redactHost(updated) : { error: 'not found' });
        }
        // Edit fields. A blank credential means "leave as-is" (the browser only ever sees a redacted
        // value, so echoing it back must NOT overwrite the stored secret ref).
        const patch: Record<string, unknown> = {};
        if (typeof b.name === 'string') patch.name = b.name;
        if (typeof b.match === 'string') patch.match = b.match;
        if (typeof b.protocol === 'string') patch.protocol = b.protocol as HostProtocol;
        if (typeof b.posture === 'string') patch.posture = b.posture as HostPosture;
        if (typeof b.credential === 'string' && b.credential.trim() !== '') patch.credential = b.credential;
        const updated = os.hosts.update(id, patch);
        if (updated) os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'host.updated', data: { host: id, match: updated.match, protocol: updated.protocol } });
        return sendJson(res, updated ? 200 : 404, updated ? redactHost(updated) : { error: 'not found' });
      } catch (e) {
        return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    }
  }

  // ── secrets vault (owner/admin): encrypted-at-rest credentials. Values are NEVER returned ──
  if (method === 'GET' && p === '/api/secrets') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, { secrets: os.secrets.list(os.tenant) });
  }
  if (method === 'POST' && p === '/api/secrets') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req);
    const key = b.key ? String(b.key).trim() : '';
    const value = b.value != null ? String(b.value) : '';
    if (!key) return sendJson(res, 400, { error: 'key is required' });
    if (!value) return sendJson(res, 400, { error: 'value is required' });
    const principal = b.principal ? String(b.principal).trim() : '*';
    os.secrets.set(os.tenant, key, value, { principal, updatedBy: me.email });
    // Audit the act, never the value.
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'secret.set', data: { secretPrincipal: principal, key } });
    return sendJson(res, 200, { ok: true });
  }
  if (method === 'DELETE' && p === '/api/secrets') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req);
    const key = b.key ? String(b.key).trim() : '';
    if (!key) return sendJson(res, 400, { error: 'key is required' });
    const principal = b.principal ? String(b.principal).trim() : '*';
    const ok = os.secrets.delete(os.tenant, key, principal);
    if (ok) os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'secret.deleted', data: { secretPrincipal: principal, key } });
    return sendJson(res, ok ? 200 : 404, { ok });
  }
  // Assign a secret to agents — each assigned agent gets it as a shell env var at launch (the inverse
  // view of a manifest's `shellSecrets`). Full-set replace, like PUT /api/skills/:name/agents. Unknown
  // agent ids are dropped (the picker only offers real ones). Injection only — never a read grant.
  if (method === 'PUT' && p === '/api/secrets/agents') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const b = await readBody(req);
    const key = b.key ? String(b.key).trim() : '';
    if (!key) return sendJson(res, 400, { error: 'key is required' });
    const principal = b.principal ? String(b.principal).trim() : '*';
    const known = new Set(os.agents.keys());
    const agents = Array.isArray(b.agents)
      ? b.agents.map((a: unknown) => String(a).trim()).filter((a: string) => known.has(a))
      : [];
    os.secrets.setAssignedAgents(os.tenant, principal, key, agents);
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'secret.assigned', data: { secretPrincipal: principal, key, agents } });
    return sendJson(res, 200, { ok: true, agents });
  }
  // List open agent secret-requests for the Secrets settings review section (owner/admin). Each is an
  // agent that ran `secret_request`, tagged `mode`: 'provide' (the key isn't in the vault — a human must
  // enter a value), 'access' (the key exists but the agent can't read it — a human grants access) or
  // 'rotate' (the agent reads it fine but the value is rejected — a human types a replacement).
  if (method === 'GET' && p === '/api/secrets/requests') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, { requests: tm.openSecretRequests() });
  }
  // Fulfill an agent's secret.request card (owner/admin). Two paths keyed by the card's `mode`:
  //  • provide — the human types the value into a secure form (it arrives here, never touching the
  //    session transcript); we seal it into the vault under the chosen principal.
  //  • access — the key already exists under a principal the agent can't read; NO value is typed. We
  //    re-scope the existing sealed value to the requesting agent server-side (read it via the vault,
  //    write a copy under the agent's principal) so it can secret_get — the value is never returned.
  //  • rotate — the key exists and the agent CAN read it, but the value is being rejected. The human
  //    types a replacement and it overwrites every principal holding that key (see below).
  // Any path optionally injects it into the agent's shell at launch. The VALUE is never audited.
  const secretReqFulfill = p.match(/^\/api\/secrets\/requests\/([\w.-]+)\/fulfill$/);
  if (method === 'POST' && secretReqFulfill) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const card = tm.secretRequestCard(secretReqFulfill[1]);
    if (!card) return sendJson(res, 404, { error: 'no such secret request' });
    if (card.status !== 'open') return sendJson(res, 409, { error: 'this request was already resolved' });
    const b = await readBody(req);
    const inject = b.inject === true || b.inject === 'true';
    if (card.mode === 'access') {
      // Grant access to an EXISTING vault secret: find where it lives (any principal but this agent),
      // resolve its current value inside the process, and copy it under the agent's own principal.
      const src = os.secrets.list(os.tenant).find((s) => s.key === card.key && s.principal !== card.agent);
      if (!src) return sendJson(res, 404, { error: `"${card.key}" is no longer in the vault to grant` });
      const val = os.secrets.getSync(os.tenant, src.principal, card.key);
      if (val === undefined) return sendJson(res, 404, { error: `could not resolve "${card.key}" to grant` });
      const grantRead = b.grantRead !== false && b.grantRead !== 'false'; // default: enable secret_get
      if (grantRead) os.secrets.set(os.tenant, card.key, val, { principal: card.agent, updatedBy: me.email });
      // Inject reads the owner's value at launch — use the agent's fresh copy if we made one, else the source.
      if (inject) os.secrets.setAssignedAgents(os.tenant, grantRead ? card.agent : src.principal, card.key, [card.agent]);
      if (!grantRead && !inject) return sendJson(res, 400, { error: 'grant read access, inject into the shell, or both' });
      tm.setSecretRequestStatus(secretReqFulfill[1], 'fulfilled');
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'secret.request.granted', data: { key: card.key, from: src.principal, grantedTo: card.agent, read: grantRead, injected: inject } });
      return sendJson(res, 200, { ok: true, granted: true, injected: inject });
    }
    if (card.mode === 'rotate') {
      // Replace a live-but-rejected credential. The human types the NEW value and it overwrites EVERY
      // principal currently holding this key: a half-rotated secret is worse than a missing one, because
      // the agents still resolving the stale copy fail against a credential that LOOKS present (the
      // GH_TOKEN lesson). Holders are re-derived here — the card may be hours old.
      const value = b.value != null ? String(b.value) : '';
      if (!value) return sendJson(res, 400, { error: 'value is required' });
      const holders = os.secrets.list(os.tenant).filter((s) => s.key === card.key).map((s) => s.principal);
      if (!holders.length) return sendJson(res, 404, { error: `"${card.key}" is no longer in the vault to rotate` });
      for (const holder of holders) os.secrets.set(os.tenant, card.key, value, { principal: holder, updatedBy: me.email });
      if (inject) {
        // Unlike provide/access (a first assignment), a rotated key may already be injected into OTHER
        // agents — so ADD the requester rather than replacing the set, which would silently un-inject them.
        const target = holders.includes(card.agent) ? card.agent : holders.includes('*') ? '*' : holders[0];
        const already = os.secrets.assignedAgents(os.tenant, target, card.key);
        if (!already.includes(card.agent)) os.secrets.setAssignedAgents(os.tenant, target, card.key, [...already, card.agent]);
      }
      tm.setSecretRequestStatus(secretReqFulfill[1], 'fulfilled');
      os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'secret.request.rotated', data: { key: card.key, principals: holders, requestedBy: card.agent, injected: inject } });
      return sendJson(res, 200, { ok: true, rotated: holders.length, principals: holders, injected: inject });
    }
    // provide mode: a human-entered value seals into the vault.
    const value = b.value != null ? String(b.value) : '';
    if (!value) return sendJson(res, 400, { error: 'value is required' });
    // Default scope: the requesting agent's own principal (only it can secret_get). `*` = tenant-wide.
    const principal = b.principal ? String(b.principal).trim() : card.agent;
    os.secrets.set(os.tenant, card.key, value, { principal, updatedBy: me.email });
    if (inject) os.secrets.setAssignedAgents(os.tenant, principal, card.key, [card.agent]);
    tm.setSecretRequestStatus(secretReqFulfill[1], 'fulfilled');
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'secret.request.fulfilled', data: { key: card.key, secretPrincipal: principal, requestedBy: card.agent, injected: inject } });
    return sendJson(res, 200, { ok: true, injected: inject });
  }
  // Dismiss an agent's secret.request card (owner/admin) without providing — marks it resolved.
  const secretReqReject = p.match(/^\/api\/secrets\/requests\/([\w.-]+)\/dismiss$/);
  if (method === 'POST' && secretReqReject) {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const card = tm.secretRequestCard(secretReqReject[1]);
    if (!card) return sendJson(res, 404, { error: 'no such secret request' });
    if (card.status !== 'open') return sendJson(res, 409, { error: 'this request was already resolved' });
    tm.setSecretRequestStatus(secretReqReject[1], 'rejected');
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'secret.request.dismissed', data: { key: card.key, requestedBy: card.agent } });
    return sendJson(res, 200, { ok: true });
  }

  // ── approvals (shared with the console) ──────────────────────────────────────
  // ── audit viewer (owner/admin): the queryable SQLite mirror of the JSONL system-of-record ──
  if (method === 'GET' && p === '/api/audit') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    const session = url.searchParams.get('session') || '';
    const type = url.searchParams.get('type') || '';
    const principal = url.searchParams.get('principal') || '';
    const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 200, 1000));
    const where = ['tenant = ?'];
    const params: unknown[] = [os.tenant];
    if (session) { where.push('run_id = ?'); params.push(session); }
    if (type) { where.push('type LIKE ?'); params.push(type.replace(/[%_]/g, (c) => '\\' + c) + '%'); }
    if (principal) { where.push('principal = ?'); params.push(principal); }
    const rows = os.db
      .prepare(`SELECT id, ts, run_id, type, principal, data FROM audit_events WHERE ${where.join(' AND ')} ORDER BY ts DESC, id DESC LIMIT ?`)
      .all<{ id: number; ts: number; run_id: string; type: string; principal: string | null; data: string }>(...params, limit);
    const events = rows.map((r) => ({ id: r.id, ts: r.ts, runId: r.run_id, type: r.type, principal: r.principal ?? undefined, data: safeJson(r.data) }));
    // Distinct types (capped) for the filter dropdown.
    const types = os.db.prepare('SELECT DISTINCT type FROM audit_events WHERE tenant = ? ORDER BY type LIMIT 200').all<{ type: string }>(os.tenant).map((t) => t.type);
    return sendJson(res, 200, { events, types });
  }
  if (method === 'GET' && p === '/api/approvals') return sendJson(res, 200, os.approvals.pending(os.tenant).filter((a) => tm.canOperateSession(a.runId, me)).map(approvalView));
  // "Always approve": approve THIS attempt AND add its decision-brief SIGNATURE to the auto-approval list,
  // so future attempts of the SAME action shape (e.g. "reach 198.51.100.42", "use stripe refund") clear
  // without a card. Narrower + safer than a capability-wide allow rule — it only silences this one shape,
  // is fully legible in Settings → Auto-approvals, and one-click revocable. OWNER-ONLY (it durably loosens
  // gating). Only reachable for an `approve`, so it can never wave through a never-tier (deny) action.
  const alwaysMatch = p.match(/^\/api\/approvals\/([\w-]+)\/always$/);
  if (method === 'POST' && alwaysMatch) {
    const ap = os.approvals.get(alwaysMatch[1]);
    if (!ap) return sendJson(res, 404, { error: 'approval not found' });
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required — “always approve” loosens the gate durably' });
    const decision = { effect: 'approve' as const, level: ap.level, riskClass: riskClassForLevel(ap.level), reason: ap.reason };
    const brief = briefFor(ap.attempt.capabilityId, ap.attempt.args, decision);
    // An email whose recipients we never learned has nothing to scope a durable rule to — "always" here
    // would mean every email. Refuse BEFORE approving, so the click changes nothing and the card stays.
    if (ap.attempt.capabilityId === 'email.send' && brief.signature.endsWith('|unknown')) {
      return sendJson(res, 409, { error: 'this email\'s recipients are unknown, so “always” would approve every email — approve it once instead' });
    }
    // The run is waiting — approve this attempt regardless of whether the durable rule lands.
    os.approvals.resolve(alwaysMatch[1], true, me.email);
    const { rule, added } = os.autoApprovals.add({ signature: brief.signature, capability: ap.attempt.capabilityId, label: describeBrief(brief), example: brief.headline, addedBy: me.email });
    if (added) os.audit.append({ ts: Date.now(), runId: ap.runId, tenant: os.tenant, principal: me.email, type: 'autoapproval.added', data: { signature: rule.signature, capability: rule.capability, label: rule.label } });
    return sendJson(res, 200, { ok: true, ruleAdded: added, label: rule.label, note: added ? undefined : `“${rule.label}” is already auto-approved` });
  }
  // "Trust host & allow": approve THIS attempt AND add a durable org HOST grant (posture `allow`) for
  // the target host, so future reaches to it pass the gate without a card — the phase-2 answer to the
  // fleet's #1 friction (nearly all approvals are "host not yet trusted"). Adding an allow-posture grant
  // durably loosens the gate for the whole fleet, so like "always approve" it is OWNER-ONLY (an admin can
  // still approve once). The host + protocol come from the enriched attempt args the gate captured. The
  // never-tier still binds (a destructive `ssh box 'rm -rf /'` is denied by the engine regardless of host
  // trust). Audited `host.trusted`.
  const trustHostMatch = p.match(/^\/api\/approvals\/([\w-]+)\/trust-host$/);
  if (method === 'POST' && trustHostMatch) {
    const ap = os.approvals.get(trustHostMatch[1]);
    if (!ap) return sendJson(res, 404, { error: 'approval not found' });
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required — trusting a host loosens the gate durably' });
    const a = ap.attempt.args as Record<string, unknown>;
    const host = typeof a.host === 'string' ? a.host : '';
    if (!host) return sendJson(res, 400, { error: 'this approval has no identified host to trust' });
    const proto = a.netProtocol === 'ssh' || a.netProtocol === 'http' || a.netProtocol === 'postgres' ? a.netProtocol : 'any';
    // Approve the waiting run regardless of whether the durable grant lands.
    os.approvals.resolve(trustHostMatch[1], true, me.email);
    // Idempotent: if an enabled allow grant already matches this exact host, don't add a duplicate row.
    const already = os.hosts.list().some((h) => h.enabled && !h.proposed && h.posture === 'allow' && h.match === host);
    if (already) return sendJson(res, 200, { ok: true, trusted: false, note: `“${host}” is already trusted` });
    os.hosts.add({ name: host, match: host, protocol: proto, posture: 'allow', scope: 'org' });
    os.audit.append({ ts: Date.now(), runId: ap.runId, tenant: os.tenant, principal: me.email, type: 'host.trusted', data: { host, protocol: proto, from: 'inbox.trust_host' } });
    return sendJson(res, 200, { ok: true, trusted: true, host });
  }
  // Auto-approval list — the legible registry of "always approve THIS action" rules (Settings surface).
  // Readable by owner/admin (oversight); revocable by owner only (removing a rule tightens the gate — safe,
  // but keeping the durable-loosening symmetry that only the owner manages the list).
  if (method === 'GET' && p === '/api/auto-approvals') {
    if (!isAdmin(me)) return sendJson(res, 403, { error: 'owner or admin required' });
    return sendJson(res, 200, { rules: os.autoApprovals.list() });
  }
  const autoApprDel = p.match(/^\/api\/auto-approvals\/([\w-]+)$/);
  if (method === 'DELETE' && autoApprDel) {
    if (me.role !== 'owner') return sendJson(res, 403, { error: 'owner required' });
    const ok = os.autoApprovals.remove(autoApprDel[1]);
    if (ok) os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: me.email, type: 'autoapproval.removed', data: { id: autoApprDel[1] } });
    return sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'not found' });
  }
  const apMatch = p.match(/^\/api\/approvals\/([\w-]+)$/);
  if (method === 'POST' && apMatch) {
    const ap = os.approvals.get(apMatch[1]);
    if (!ap) return sendJson(res, 404, { error: 'approval not found' });
    if (!os.team.canApprove(me, ap.level)) {
      return sendJson(res, 403, { error: ap.level === 'owner' ? 'owner approval required' : 'owner or admin approval required' });
    }
    const b = await readBody(req);
    os.approvals.resolve(apMatch[1], !!b.approved, me.email);
    return sendJson(res, 200, { ok: true });
  }

  // ── classic mock runs (kept for the demo) ────────────────────────────────────
  if (method === 'GET' && p === '/api/runs') return sendJson(res, 200, os.orchestrator.listRuns().map(runView));
  const runMatch = p.match(/^\/api\/runs\/([\w-]+)$/);
  if (method === 'GET' && runMatch) {
    const run = os.orchestrator.getRun(runMatch[1]);
    if (!run) return sendJson(res, 404, { error: 'run not found' });
    const events = os.memoryAudit.forRun(run.id);
    return sendJson(res, 200, { run: runView(run), events, eval: evaluate(run, events) });
  }

  sendJson(res, 404, { error: 'not found' });
}

function runView(r: Run) {
  return { id: r.id, agent: r.agent.id, status: r.status, outcome: r.outcome, cost: r.cost, createdAt: r.createdAt };
}

/** Parse a stored JSON column, degrading to a `{ raw }` wrapper rather than throwing on bad data. */
function safeJson(s: string): Record<string, unknown> {
  try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : { value: v }; } catch { return { raw: s }; }
}
/** The newest legible thing a run did — powers the feed's live "currently…" line on a running session.
 *  Scans the audit tail newest-first for the first non-noise primitive (same classifier the activity
 *  trail uses); falls back to the latest `update` note (the one primitive that isn't audited). Null when
 *  nothing legible has happened yet. Bounded LIMIT so it's cheap to call per running item each poll. */
function latestActivity(os: AgentOS, runId: string): { primitive: string; summary: string; ts: number } | null {
  const rows = os.db
    .prepare('SELECT ts, type, data FROM audit_events WHERE tenant = ? AND run_id = ? ORDER BY ts DESC, id DESC LIMIT 15')
    .all<{ ts: number; type: string; data: string }>(os.tenant, runId);
  for (const r of rows) {
    const d = classifyActivity(r.type, safeJson(r.data));
    // Require a non-empty summary — a classified-but-empty descriptor (e.g. a bare primitive) would render
    // as a blinking dot with nothing after it. Keep scanning for the newest event that actually says something.
    if (d && d.summary && d.summary.trim()) return { primitive: d.primitive, summary: clipText(d.summary, 140), ts: r.ts };
  }
  const u = os.db
    .prepare("SELECT created_at AS ts, body FROM messages WHERE session_id = ? AND type = 'update' ORDER BY created_at DESC LIMIT 1")
    .get<{ ts: number; body: string }>(runId);
  return u ? { primitive: 'update', summary: clipText(u.body, 140), ts: u.ts } : null;
}
/** Build a run's progress line: the agent's declared position + a SERVER-derived verdict on whether it
 *  is moving. The reads live here (the derivation in `src/state/session-progress.ts` is pure, like the
 *  activity classifier). Claims come from the `session.progress` AUDIT rows rather than the `update`
 *  inbox messages, because a task-dispatched run narrates into its task Discussion instead of the Inbox
 *  — audit is the one stream both branches always write. Bounded LIMITs so it stays cheap per poll. */
function sessionProgress(os: AgentOS, runId: string, now: number): SessionProgress | null {
  const rows = os.db
    .prepare("SELECT ts, type, data FROM audit_events WHERE tenant = ? AND run_id = ? ORDER BY ts DESC, id DESC LIMIT 120")
    .all<{ ts: number; type: string; data: string }>(os.tenant, runId);
  const claims: ProgressClaim[] = [];
  let lastActivityTs: number | null = null;
  let loopTs: number | null = null;
  let loopCount: number | null = null;
  for (const r of rows) {
    const d = safeJson(r.data);
    if (r.type === 'session.progress') {
      claims.push(parseClaim(r.ts, clipText(d.message, 140), d));
      continue;
    }
    if (r.type === 'reliability.loop' && loopTs == null) {
      loopTs = r.ts;
      loopCount = typeof d.count === 'number' ? d.count : null;
      continue;
    }
    // The newest legible primitive — same classifier the trail and `latestActivity` use, so "activity"
    // means the same thing everywhere and session plumbing never reads as progress.
    if (lastActivityTs == null && classifyActivity(r.type, d)) lastActivityTs = r.ts;
  }
  if (!claims.length && lastActivityTs == null && loopTs == null) return null;
  // Newest focus-check judgement, by its own indexed lookup: judgements are ~10 min apart, so the 120-row
  // tail above can easily not reach back to one on a busy run.
  const driftRow = os.db
    .prepare("SELECT ts, data FROM audit_events WHERE tenant = ? AND run_id = ? AND type = 'drift.judged' ORDER BY ts DESC LIMIT 1")
    .get<{ ts: number; data: string }>(os.tenant, runId);
  const driftData = driftRow ? safeJson(driftRow.data) : null;
  const drift = driftRow && driftData
    ? { ts: driftRow.ts, drifting: ['detected', 'escalated', 'persisting'].includes(String(driftData.outcome)), tangent: typeof driftData.tangent === 'string' && driftData.tangent ? driftData.tangent : null }
    : null;
  const pendingApproval = os.db
    .prepare("SELECT 1 FROM approvals WHERE tenant = ? AND run_id = ? AND status = 'pending' LIMIT 1")
    .get<{ 1: number }>(os.tenant, runId) != null;
  const pendingQuestion = !pendingApproval && os.db
    .prepare("SELECT 1 FROM questions WHERE run_id = ? AND status = 'pending' LIMIT 1")
    .get<{ 1: number }>(runId) != null;
  return deriveProgress({
    now,
    claims, // already newest-first (the query is DESC)
    lastActivityTs,
    loopTs,
    loopCount,
    awaiting: pendingApproval ? 'approval' : pendingQuestion ? 'question' : null,
    drift,
  });
}
/** Resolve the requested inbox scope from `?scope=`. Only owner/admin may see the `all` oversight view;
 *  a member is always pinned to `mine` (they can't see others' cards regardless, so this just keeps the
 *  contract explicit). Default = `mine` — the un-flooded personal feed. */
function inboxScope(url: URL, me: Member): 'mine' | 'all' {
  const want = url.searchParams.get('scope');
  if (want === 'all' && (me.role === 'owner' || me.role === 'admin')) return 'all';
  return 'mine';
}
/** Parse a stored `tags` JSON column into a string[] (empty on null/garbage). */
function parseTags(s: string | null): string[] {
  if (!s) return [];
  try { const v = JSON.parse(s); return Array.isArray(v) ? v.map(String) : []; } catch { return []; }
}
function approvalView(a: ApprovalRequest) {
  return { id: a.id, runId: a.runId, level: a.level, capability: a.attempt.capabilityId, args: a.attempt.args, reason: a.reason };
}
/** The console view of a hosted app: its manifest fields + the supervisor's live runtime status. */
function appView(a: AppManifest, appSup?: AppSupervisor) {
  const st = appSup?.statusOf(a.id) ?? { status: 'cold' as const };
  return {
    id: a.id, name: a.name, icon: a.icon, entry: a.entry, lifecycle: a.lifecycle,
    idleTimeoutSec: a.idleTimeoutSec, capabilities: a.capabilities, owner: a.owner,
    createdBy: a.createdBy, published: !!a.published, domains: a.domains ?? [], version: a.version,
    pendingCapabilities: a.pendingCapabilities, pendingCapabilitiesBy: a.pendingCapabilitiesBy,
    pendingAccess: a.pendingCapabilities ? appCapabilityWidening(a.capabilities, a.pendingCapabilities) : undefined,
    status: st.status, uptimeMs: st.uptimeMs, lastError: st.lastError,
  };
}
/** Strip the webhook secret for non-admins; give admins the ready-to-paste hook URL instead. */
function automationView(a: Automation, req: http.IncomingMessage, admin: boolean, canManage = true) {
  // Both credentials are stripped, not spread: `secret` is re-exposed only inside the admin hook URL, and
  // `signingSecret` is never echoed at all — it's the SOURCE's copy of a shared secret, so the console only
  // needs to know whether one is set. Anything write-only here must be destructured out; a bare `...a`
  // would have shipped it to every admin's browser and into the response cache.
  const { secret, signingSecret, ...rest } = a;
  return {
    ...rest,
    signed: !!signingSecret,
    hookUrl: admin && a.type === 'webhook' && secret ? hookUrlFor(req, a.id, secret) : undefined,
    // When it fires next: an enabled cron computes its next matching minute; a pending one-shot carries
    // its scheduled runAt. Event triggers (webhook/slack/discord) have no schedule, so it stays absent.
    nextRunAt: nextRunAtFor(a),
    // Whether THIS caller may delete/edit it — mirrors the server-side guard so the console can hide the
    // controls (owner override, else creator-only). Machine-created ones (`agent:`/`automation`) → owner-only.
    canManage,
  };
}
/** Server-side ownership guard for automations: owner manages any (break-glass); everyone else only their
 *  own. Shared by the DELETE/PATCH gate and the list view's `canManage` flag so UI and API never diverge. */
function canManageAuto(me: Member, a: Automation): boolean {
  return me.role === 'owner' || a.createdBy === me.id;
}
function nextRunAtFor(a: Automation): number | undefined {
  if (!a.enabled) return undefined;
  if (a.type === 'cron' && a.schedule) {
    try { return nextCronRun(a.schedule) ?? undefined; } catch { return undefined; }
  }
  if (a.type === 'once' && a.runAt) return a.runAt;
  return undefined;
}
function hookUrlFor(req: http.IncomingMessage, id: string, secret: string): string {
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0];
  const host = req.headers.host || '127.0.0.1';
  return `${proto}://${host}/hooks/${id}?key=${secret}`;
}

/** The public login-free URL for an artifact's share token — same host/proto derivation as invite links. */
function sharedLinkFor(req: http.IncomingMessage, token: string): string {
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0];
  const host = req.headers.host || '127.0.0.1';
  return `${proto}://${host}/shared/${token}`;
}

/**
 * Stream an artifact file to the response with inline disposition and byte-range support. Shared by the
 * authenticated console raw route and the public `/shared/<token>` route — <video>/<audio> scrubbing
 * (and Safari playback at all) depends on 206 Partial Content, and it keeps large downloads resumable.
 */
function streamArtifactFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  resolved: { absPath: string; mime: string; filename: string },
  opts: { sandbox?: boolean } = {},
): void {
  let total: number;
  try { total = fs.statSync(resolved.absPath).size; } catch { return sendJson(res, 404, { error: 'file not found' }); }
  const disposition = `inline; filename="${resolved.filename.replace(/"/g, '')}"`;
  // Public-share hardening: the file is served as a TOP-LEVEL document on the app's own origin, so an
  // HTML/SVG artifact would otherwise run script with real same-origin privileges (cookies, /api). The
  // console dodges this by rendering HTML in an iframe sandboxed WITHOUT allow-same-origin; we reproduce
  // that for the public route with `Content-Security-Policy: sandbox` (an opaque origin — scripts run but
  // can't read cookies or call same-origin APIs), plus nosniff so a mislabeled file can't be sniffed into
  // executable HTML. Rendering of images/pdf/video/markdown/text is unaffected.
  const extra: Record<string, string> = opts.sandbox
    ? { 'content-security-policy': 'sandbox allow-scripts allow-popups allow-forms allow-downloads', 'x-content-type-options': 'nosniff' }
    : {};
  const range = req.headers['range'];
  const m = typeof range === 'string' ? range.match(/^bytes=(\d*)-(\d*)$/) : null;
  if (m && (m[1] || m[2]) && total > 0) {
    let start = m[1] ? parseInt(m[1], 10) : NaN;
    let end = m[2] ? parseInt(m[2], 10) : NaN;
    if (Number.isNaN(start)) { start = total - end; end = total - 1; }   // suffix range: bytes=-N
    else if (Number.isNaN(end)) end = total - 1;                          // open range:   bytes=N-
    if (start > end || start < 0 || start >= total) {
      res.writeHead(416, { 'content-range': `bytes */${total}` });
      res.end();
      return;
    }
    end = Math.min(end, total - 1);
    const stream = fs.createReadStream(resolved.absPath, { start, end });
    stream.on('error', () => { if (!res.headersSent) sendJson(res, 500, { error: 'read failed' }); else res.end(); });
    res.writeHead(206, {
      'content-type': resolved.mime,
      'content-disposition': disposition,
      'content-range': `bytes ${start}-${end}/${total}`,
      'accept-ranges': 'bytes',
      'content-length': end - start + 1,
      ...extra,
    });
    stream.pipe(res);
    return;
  }
  const stream = fs.createReadStream(resolved.absPath);
  stream.on('error', () => { if (!res.headersSent) sendJson(res, 500, { error: 'read failed' }); else res.end(); });
  res.writeHead(200, {
    'content-type': resolved.mime,
    'content-disposition': disposition,
    'accept-ranges': 'bytes',
    'content-length': total,
    ...extra,
  });
  stream.pipe(res);
}

// ── auth helpers ─────────────────────────────────────────────────────────────
const SESSION_MAX_AGE = 30 * 24 * 60 * 60; // seconds — matches the DB session TTL
function parseCookies(req: http.IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function sessionCookie(sid: string): string {
  return `aos_sid=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MAX_AGE}`;
}
function clearCookie(): string {
  return 'aos_sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0';
}
function memberFor(os: AgentOS, req: http.IncomingMessage): Member | undefined {
  return os.team.resolveSession(parseCookies(req)['aos_sid'] || '');
}

// In-memory throttle for the public /api/auth/request-link route: at most LINK_REQ_MAX attempts per
// key (email OR client IP) within LINK_REQ_WINDOW_MS. Bounds link-minting + DM spam and slows any
// enumeration-by-timing. Process-local (fine — this is a per-tenant single process); resets on restart.
const LINK_REQ_WINDOW_MS = 15 * 60 * 1000;
const LINK_REQ_MAX = 3;
const linkReqHits = new Map<string, number[]>();
function allowLinkRequest(email: string, req: http.IncomingMessage): boolean {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const now = Date.now();
  let ok = true;
  for (const key of [`e:${email}`, `ip:${ip}`]) {
    if (!key.slice(2)) continue; // skip an empty ip
    const hits = (linkReqHits.get(key) || []).filter((t) => now - t < LINK_REQ_WINDOW_MS);
    if (hits.length >= LINK_REQ_MAX) ok = false;
    hits.push(now);
    linkReqHits.set(key, hits);
  }
  return ok;
}

// Per-IP throttle on POST /api/auth/2fa/verify, on top of the per-pending-session attempt cap: bounds
// guessing spread across many pending sessions (each needs its own one-time magic link anyway).
const MFA_REQ_WINDOW_MS = 15 * 60 * 1000;
const MFA_REQ_MAX = 20;
const mfaReqHits = new Map<string, number[]>();
function allowMfaAttempt(req: http.IncomingMessage): boolean {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim() || '-';
  const now = Date.now();
  const hits = (mfaReqHits.get(ip) || []).filter((t) => now - t < MFA_REQ_WINDOW_MS);
  hits.push(now);
  mfaReqHits.set(ip, hits);
  return hits.length <= MFA_REQ_MAX;
}

// ── per-member GitHub OAuth state (Phase 2 — docs/per-member-github-plan.md) ───
// The single-use CSRF `state` for the browser round-trip. Held in-process (the OAuth hop is seconds;
// a restart mid-flow just makes the member retry). Keyed by the random state string, so it's safe
// across tenants; we still bind {tenant, memberId} and re-check them at the callback.
const GH_STATE_TTL_MS = 10 * 60 * 1000;
const githubOauthStates = new Map<string, { tenant: string; memberId: string; exp: number; returnTo?: string }>();
function newGithubState(tenant: string, memberId: string, returnTo?: string): string {
  const state = crypto.randomBytes(24).toString('hex');
  const now = Date.now();
  // Opportunistically evict expired entries so the map can't grow unbounded.
  for (const [k, v] of githubOauthStates) if (v.exp < now) githubOauthStates.delete(k);
  githubOauthStates.set(state, { tenant, memberId, exp: now + GH_STATE_TTL_MS, returnTo });
  return state;
}
/** Consume a state (single-use): returns the stored entry only if present, unexpired, and bound to
 *  this tenant + member; else null. */
function takeGithubState(state: string, tenant: string, memberId: string): { returnTo?: string } | null {
  const hit = githubOauthStates.get(state);
  if (!hit) return null;
  githubOauthStates.delete(state);
  if (hit.exp >= Date.now() && hit.tenant === tenant && hit.memberId === memberId) return { returnTo: hit.returnTo };
  return null;
}
/** Build a post-OAuth redirect to a SAFE in-app hash route (open-redirect guard), tagged with the flag. */
function githubReturnRedirect(returnTo: string | undefined, flag: string): string {
  const safe = returnTo && /^#\/[\w/-]*$/.test(returnTo) ? returnTo : '#/connectors';
  return `/${safe}?github=${flag}`;
}
/** This server's public origin (`proto://host`), honouring an nginx/Tailscale X-Forwarded-Proto/Host. */
function publicOrigin(req: http.IncomingMessage): string {
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0];
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '127.0.0.1').split(',')[0];
  return `${proto}://${host}`;
}
/** The absolute OAuth callback URL, honouring an nginx X-Forwarded-Proto/Host in front of us. */
function githubRedirectUri(req: http.IncomingMessage): string {
  return `${publicOrigin(req)}/api/github/callback`;
}
/**
 * The GitHub App **manifest** we hand to the one-click create flow — pre-fills everything the
 * per-member OAuth path needs so the admin can't misconfigure it: our callback + manifest-redirect URLs,
 * least-privilege repo permissions (Contents + Pull requests write, Metadata read), no webhook, and no
 * OAuth-on-install (we run the per-member OAuth separately). Private app, installable org-wide.
 * See docs/per-member-github-plan.md.
 */
function githubAppManifest(req: http.IncomingMessage, os: AgentOS): Record<string, unknown> {
  const origin = publicOrigin(req);
  // NB: do NOT include `hook_attributes` — GitHub requires `hook_attributes.url` whenever the object is
  // present (even with `active:false`), so sending `{active:false}` makes GitHub reject the whole manifest
  // with "url wasn't supplied". Omitting it entirely = no webhook, which is exactly what we want.
  return {
    name: `Agentric — ${os.tenantName}`,
    url: origin,
    redirect_url: `${origin}/api/github/manifest-callback`,
    callback_urls: [`${origin}/api/github/callback`],
    setup_on_update: false,
    request_oauth_on_install: false,
    public: false,
    default_permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
    default_events: [],
  };
}

// ── per-member terminal reverse proxy (Phase A, flag on) ───────────────────────
/** Extract `<space>` from `/terminal/<space>/…` (query stripped). null if it doesn't match. */
function terminalSpace(rawUrl: string | undefined): string | null {
  const pathOnly = (rawUrl || '/').split('?')[0];
  const m = pathOnly.match(/^\/terminal\/([^/]+)\//);
  return m ? decodeURIComponent(m[1]) : null;
}
/** Resolve the cookie → member and the path → member's ttyd port, enforcing attach authz. */
function terminalTarget(os: AgentOS, tm: TerminalManager, req: http.IncomingMessage): { port: number } | { error: number } {
  const me = memberFor(os, req);
  if (!me) return { error: 401 };
  const space = terminalSpace(req.url);
  if (!space) return { error: 404 };
  const port = tm.proxyPortFor(space, me);
  return port ? { port } : { error: 403 };
}
/** Proxy a normal HTTP request (the ttyd page + its static assets) to a ttyd on `port`. */
function pipeHttpToTtyd(port: number, req: http.IncomingMessage, res: http.ServerResponse): void {
  const up = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers: req.headers }, (pr) => {
    res.writeHead(pr.statusCode || 502, pr.headers);
    pr.pipe(res);
  });
  up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end('terminal upstream unavailable'); });
  req.pipe(up);
}
/** Proxy a ttyd WebSocket upgrade to a ttyd on `port` (hand-rolled — reconstruct the 101 response). */
function pipeUpgradeToTtyd(port: number, req: http.IncomingMessage, socket: import('stream').Duplex, head: Buffer): void {
  const up = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers: req.headers });
  up.on('upgrade', (pr, upSocket, upHead) => {
    const lines = [`HTTP/1.1 ${pr.statusCode || 101} ${pr.statusMessage || 'Switching Protocols'}`];
    for (const [k, v] of Object.entries(pr.headers)) {
      if (Array.isArray(v)) v.forEach((vv) => lines.push(`${k}: ${vv}`));
      else if (v !== undefined) lines.push(`${k}: ${v}`);
    }
    socket.write(lines.join('\r\n') + '\r\n\r\n');
    if (upHead && upHead.length) socket.write(upHead);
    upSocket.pipe(socket);
    socket.pipe(upSocket);
    upSocket.on('error', () => socket.destroy());
    socket.on('error', () => upSocket.destroy());
  });
  up.on('error', () => socket.destroy());
  if (head && head.length) up.write(head);
  up.end();
}
/** Proxy a normal HTTP request (the ttyd page + its static assets) to the member's ttyd. */
function terminalProxy(os: AgentOS, tm: TerminalManager, req: http.IncomingMessage, res: http.ServerResponse): void {
  const t = terminalTarget(os, tm, req);
  if ('error' in t) return end(res, t.error);
  pipeHttpToTtyd(t.port, req, res);
}
/** Proxy the ttyd WebSocket upgrade to the member's ttyd. */
function terminalUpgrade(os: AgentOS, tm: TerminalManager, req: http.IncomingMessage, socket: import('stream').Duplex, head: Buffer): void {
  const t = terminalTarget(os, tm, req);
  if ('error' in t) return void socket.destroy();
  pipeUpgradeToTtyd(t.port, req, socket, head);
}

// ── shared-ttyd terminal proxy (flag off / local, no nginx) ──────────────────────
/** Login-gate a request to the single shared ttyd, enforcing per-session attach authz when the
 *  browser targets one (`?arg=aos-<id>`). ttyd's own static assets carry no arg → a valid login is
 *  enough. This is the same check nginx's auth_request performs in production. */
function sharedTerminalAuthz(os: AgentOS, tm: TerminalManager, req: http.IncomingMessage): boolean {
  const me = memberFor(os, req);
  if (!me) return false;
  const arg = new URL(req.url || '/', 'http://localhost').searchParams.get('arg');
  if (!arg) return true; // ttyd asset/probe — no targeted session, so a valid login suffices
  const id = arg.replace(/^aos-/, '');
  // A PAUSED session is readable, never usable: refuse the WebSocket outright rather than rely on the
  // stay-paused sentinel alone. This is the enforcement point — a direct ttyd URL (a tab left open, a
  // pasted link) reaches here without going through /api/sessions/:id/attach.
  if (tm.isPaused(id)) return false;
  return !!tm.sessionAgent(id) && tm.canOperateSession(id, me);
}
// ── hosted-app reverse proxy (/apps/<slug>/…) ──────────────────────────────────
/** Extract `<slug>` from `/apps/<slug>` or `/apps/<slug>/…` (query stripped). null if it doesn't match. */
function appSlug(rawUrl: string | undefined): string | null {
  const pathOnly = (rawUrl || '/').split('?')[0];
  const m = pathOnly.match(/^\/apps\/([a-z0-9-]+)(?:\/|$)/);
  return m ? m[1] : null;
}
/** Rewrite `/apps/<slug>/rest?q` → `/rest?q` (the path the app sees). Root `/apps/<slug>` → `/`. */
function appSubPath(rawUrl: string, slug: string): string {
  const [pathPart, query] = rawUrl.split('?');
  let rest = pathPart.slice(`/apps/${slug}`.length);
  if (!rest.startsWith('/')) rest = '/' + rest;
  return query ? `${rest}?${query}` : rest;
}
/** The headers handed to the app: drop hop-by-hop + any client-supplied identity spoof, then inject
 *  the proxy-trusted prefix + who's-logged-in. The app can rely on these being authoritative. */
function appHeaders(headers: http.IncomingHttpHeaders, slug: string, me: Member): http.IncomingHttpHeaders {
  const out: http.IncomingHttpHeaders = { ...headers };
  // A client must never be able to forge the identity the app trusts, or the mount prefix.
  for (const k of Object.keys(out)) {
    if (/^x-aos-member$|^x-aos-role$|^x-forwarded-prefix$/i.test(k)) delete out[k];
  }
  out['x-forwarded-prefix'] = `/apps/${slug}`;
  out['x-aos-member'] = me.email;
  out['x-aos-role'] = me.role;
  return out;
}
/** Proxy an HTTP request to a hosted app on `port`, rewriting the path to strip the mount prefix. */
function pipeHttpToApp(port: number, subPath: string, headers: http.IncomingHttpHeaders, req: http.IncomingMessage, res: http.ServerResponse): void {
  const up = http.request({ host: '127.0.0.1', port, method: req.method, path: subPath, headers }, (pr) => {
    res.writeHead(pr.statusCode || 502, pr.headers);
    pr.pipe(res);
  });
  up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end('app upstream unavailable'); });
  req.pipe(up);
}
/** The /apps/<slug> HTTP proxy: login-gate, resolve the app's live port (cold-start if needed), then
 *  pipe with the prefix stripped + identity injected. */
async function appProxy(os: AgentOS, apps: AppSupervisor, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const me = memberFor(os, req);
  if (!me) return end(res, 401);
  const slug = appSlug(req.url);
  if (!slug) return end(res, 404);
  // A proposed (unpublished) app is reachable ONLY by an owner/admin — the pre-publish preview. Everyone
  // else sees a published app only (ensureReady rejects unpublished).
  const allowUnpublished = me.role === 'owner' || me.role === 'admin';
  let port: number;
  try {
    port = await apps.ensureReady(slug, { allowUnpublished });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return sendJson(res, /no such app|not published/.test(msg) ? 404 : 502, { error: msg });
  }
  pipeHttpToApp(port, appSubPath(req.url || '/', slug), appHeaders(req.headers, slug, me), req, res);
}
/** Headers for a custom-domain (public) app request: strip any client-supplied identity spoof, mount at
 *  the domain ROOT (empty prefix), and carry NO logged-in member — the app is reached without a console
 *  login, so it's on its own for auth. */
function appDomainHeaders(headers: http.IncomingHttpHeaders): http.IncomingHttpHeaders {
  const out: http.IncomingHttpHeaders = { ...headers };
  for (const k of Object.keys(out)) if (/^x-aos-member$|^x-aos-role$|^x-forwarded-prefix$/i.test(k)) delete out[k];
  out['x-forwarded-prefix'] = '';
  return out;
}
/** Serve a bound custom domain: the whole domain maps to one published app at its root, public (no login).
 *  Cold-starts the app if needed. Separate origin from the console → the app can't reach the console. */
async function serveAppDomain(apps: AppSupervisor, slug: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  let port: number;
  try { port = await apps.ensureReady(slug); }
  catch (e) { return sendJson(res, /no such app|not published/.test(String(e)) ? 404 : 502, { error: 'app unavailable' }); }
  pipeHttpToApp(port, req.url || '/', appDomainHeaders(req.headers), req, res);
}
/** WebSocket upgrade twin of {@link serveAppDomain}. */
async function serveAppDomainUpgrade(apps: AppSupervisor, slug: string, req: http.IncomingMessage, socket: import('stream').Duplex, head: Buffer): Promise<void> {
  let port: number;
  try { port = await apps.ensureReady(slug); } catch { return void socket.destroy(); }
  const up = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers: appDomainHeaders(req.headers) });
  up.on('upgrade', (pr, upSocket, upHead) => {
    const lines = [`HTTP/1.1 ${pr.statusCode || 101} ${pr.statusMessage || 'Switching Protocols'}`];
    for (const [k, v] of Object.entries(pr.headers)) {
      if (Array.isArray(v)) v.forEach((vv) => lines.push(`${k}: ${vv}`));
      else if (v !== undefined) lines.push(`${k}: ${v}`);
    }
    socket.write(lines.join('\r\n') + '\r\n\r\n');
    if (upHead && upHead.length) socket.write(upHead);
    upSocket.pipe(socket); socket.pipe(upSocket);
    upSocket.on('error', () => socket.destroy());
    socket.on('error', () => upSocket.destroy());
  });
  up.on('error', () => socket.destroy());
  if (head && head.length) up.write(head);
  up.end();
}
/** The /apps/<slug> WebSocket upgrade proxy — the upgrade twin of {@link appProxy}. */
async function appUpgrade(os: AgentOS, apps: AppSupervisor | undefined, req: http.IncomingMessage, socket: import('stream').Duplex, head: Buffer): Promise<void> {
  if (!apps) return void socket.destroy();
  const me = memberFor(os, req);
  const slug = appSlug(req.url);
  if (!me || !slug) return void socket.destroy();
  let port: number;
  try { port = await apps.ensureReady(slug); } catch { return void socket.destroy(); }
  const subPath = appSubPath(req.url || '/', slug);
  const headers = appHeaders(req.headers, slug, me);
  const up = http.request({ host: '127.0.0.1', port, method: req.method, path: subPath, headers });
  up.on('upgrade', (pr, upSocket, upHead) => {
    const lines = [`HTTP/1.1 ${pr.statusCode || 101} ${pr.statusMessage || 'Switching Protocols'}`];
    for (const [k, v] of Object.entries(pr.headers)) {
      if (Array.isArray(v)) v.forEach((vv) => lines.push(`${k}: ${vv}`));
      else if (v !== undefined) lines.push(`${k}: ${v}`);
    }
    socket.write(lines.join('\r\n') + '\r\n\r\n');
    if (upHead && upHead.length) socket.write(upHead);
    upSocket.pipe(socket);
    socket.pipe(upSocket);
    upSocket.on('error', () => socket.destroy());
    socket.on('error', () => upSocket.destroy());
  });
  up.on('error', () => socket.destroy());
  if (head && head.length) up.write(head);
  up.end();
}

/** Proxy /terminal/ HTTP to the single shared ttyd (local mode). */
function sharedTerminalProxy(os: AgentOS, tm: TerminalManager, port: number, req: http.IncomingMessage, res: http.ServerResponse): void {
  if (!sharedTerminalAuthz(os, tm, req)) return end(res, memberFor(os, req) ? 403 : 401);
  pipeHttpToTtyd(port, req, res);
}
/** Proxy the /terminal/ WebSocket upgrade to the single shared ttyd (local mode). */
function sharedTerminalUpgrade(os: AgentOS, tm: TerminalManager, port: number, req: http.IncomingMessage, socket: import('stream').Duplex, head: Buffer): void {
  if (!(req.url || '').startsWith('/terminal/') || !sharedTerminalAuthz(os, tm, req)) return void socket.destroy();
  pipeUpgradeToTtyd(port, req, socket, head);
}
/** Mask a secret for display: keep only the last 4 chars. '' when unset. */
function redactSecret(v: string): string {
  if (!v) return '';
  return v.length > 4 ? '••••' + v.slice(-4) : '••••';
}
/** The integrations settings view — never returns a raw secret, only set flags + a masked hint. */
function integrationsView(os: AgentOS): {
  composio: { set: boolean; hint: string };
  webhook: { set: boolean };
  slack: { appToken: boolean; botToken: boolean; configured: boolean };
  discord: { botToken: boolean; configured: boolean };
  telegram: { botToken: boolean; configured: boolean; agentBots: string[] };
  clickup: { token: boolean; hint: string; webhookSecret: boolean; configured: boolean; hookPath: string };
  github: { clientId: boolean; clientSecret: boolean; configured: boolean; slug: string; installUrl: string; appId: boolean; privateKey: boolean; botReady: boolean; installations: { id: number; account: string; repositorySelection?: string }[]; primaryInstallationId: string };
  image: { openRouter: boolean; atlas: boolean; backend: 'openrouter' | 'atlas' | null; defaultModel: string; configured: boolean };
  video: { fal: boolean; atlas: boolean; backend: 'fal' | 'atlas' | null; defaultModel: string; configured: boolean };
  anthropic: { set: boolean; source: 'settings' | 'env' | null; model: string };
  chatRouter: boolean;
  chatContinuity: { enabled: boolean; silentMin: number; freshHours: number; doneFreshHours: number };
  chatIdleTimeoutMin: number;
  updatedAt?: number;
  updatedBy?: string;
} {
  const meta = os.settings.composioMeta();
  const slack = os.settings.slackMeta();
  const discord = os.settings.discordMeta();
  const telegram = os.settings.telegramMeta();
  const clickup = os.settings.clickupMeta();
  const gh = new GithubIdentity(os);
  const image = os.settings.imageGenMeta();
  const video = os.settings.videoGenMeta();
  return {
    composio: { set: meta.set, hint: redactSecret(os.settings.composioApiKey()) },
    webhook: { set: os.settings.composioWebhookSet() },
    slack: { appToken: slack.appToken, botToken: slack.botToken, configured: os.settings.slackConfigured() },
    discord: { botToken: discord.botToken, configured: os.settings.discordConfigured() },
    telegram: { botToken: telegram.botToken, configured: os.settings.telegramConfigured(), agentBots: os.settings.telegramAgentBots() },
    clickup: { token: clickup.token, hint: redactSecret(os.settings.clickupToken()), webhookSecret: clickup.webhookSecret, configured: os.settings.clickupConfigured(), hookPath: os.settings.clickupWebhookSecret() ? `/hooks/clickup?key=${os.settings.clickupWebhookSecret()}` : '' },
    github: { clientId: !!gh.clientId(), clientSecret: !!gh.clientSecret(), configured: gh.configured(), slug: gh.appSlug(), installUrl: gh.appSlug() ? `https://github.com/apps/${gh.appSlug()}/installations/new` : '', appId: !!gh.appId(), privateKey: !!gh.privateKey(), botReady: !!gh.loadBotToken(), installations: gh.installations(), primaryInstallationId: os.settings.githubInstallationId() || '' },
    image: { openRouter: image.openRouter, atlas: image.atlas, backend: image.backend, defaultModel: image.defaultModel, configured: os.settings.imageGenConfigured() },
    video: { fal: video.fal, atlas: video.atlas, backend: video.backend, defaultModel: video.defaultModel, configured: os.settings.videoGenConfigured() },
    anthropic: (() => { const a = os.settings.anthropicMeta(); return { set: a.set, source: a.source, model: a.model }; })(),
    chatRouter: os.settings.chatRouterEnabled(),
    chatContinuity: os.settings.chatContinuity(),
    chatIdleTimeoutMin: os.settings.chatIdleTimeoutMinutes(),
    updatedAt: meta.updatedAt,
    updatedBy: meta.updatedBy,
  };
}

/** Redact an embeddings config for the console (the API key becomes a boolean). */
function embeddingsView(e?: EmbeddingsConfig): EmbeddingsView | undefined {
  return e ? { provider: e.provider ?? 'openai', url: e.url ?? '', model: e.model ?? '', dimensions: e.dimensions, apiKeySet: !!e.apiKey } : undefined;
}
/** Build an embeddings config from a console submission, preserving a blank (unchanged) API key. */
function parseEmbeddings(eb: any, ep?: EmbeddingsConfig): EmbeddingsConfig | undefined {
  if (!eb || eb.enabled === false) return undefined;
  const apiKey = (typeof eb.apiKey === 'string' && eb.apiKey.trim()) || ep?.apiKey || undefined;
  const dimensions = eb.dimensions != null ? Number(eb.dimensions) : ep?.dimensions;
  return {
    provider: eb.provider === 'ollama' ? 'ollama' : 'openai',
    url: String(eb.url ?? ep?.url ?? '').trim(),
    model: String(eb.model ?? ep?.model ?? '').trim(),
    ...(apiKey ? { apiKey } : {}),
    ...(dimensions != null ? { dimensions } : {}),
  };
}

/**
 * The Settings → Memory view: the stored backend config with every secret redacted to a boolean
 * (`…Set`), plus who last changed it. Reflects the saved DB config; when none is saved yet, returns
 * a `sqlite` skeleton (the file default may differ, but the form edits the DB layer).
 */
/**
 * The stable migration horizon: the timestamp the active external backend became active. Local `memories`
 * rows OLDER than this were written under the previous backend and aren't in the current one — the orphans
 * the migrate button copies up. Anchoring to the switch (not a per-run `Date.now()`) is what makes the
 * migration resume-safe. `null` → no switch on record → treat the ledger as already consistent.
 */
/**
 * Which STORE a memory config points at — the identity the orphan horizon keys on. Backend type plus the
 * location of that backend's data, because those are the two ways a save can leave every existing memory
 * behind: `automem` → `automem` at a different endpoint is a different store, while a token/ranking edit
 * on the same endpoint is the same store. Credentials are deliberately NOT part of it: re-keying a store
 * doesn't move its contents, and treating it as a switch would re-migrate everything as duplicates.
 */
function memoryStoreIdentity(cfg?: MemoryConfig | null): string {
  const backend = cfg?.backend ?? 'sqlite';
  const at = backend === 'automem' ? cfg?.automem?.endpoint ?? ''
    : backend === 'libsql' ? cfg?.libsql?.url ?? ''
    : '';
  return `${backend}|${at.replace(/\/$/, '')}`;
}

function memoryOrphanHorizon(os: AgentOS): number | null {
  return os.settings.memorySwitchedAt() ?? null;
}

/** Count local rows written before `horizon` for this tenant — the un-migrated orphans. */
function countOrphans(os: AgentOS, horizon: number): number {
  return Number(os.db.prepare('SELECT count(*) AS n FROM memories WHERE tenant = ? AND created_at < ?').get<{ n: number }>(os.tenant, horizon)?.n ?? 0);
}

function memoryView(os: AgentOS): MemorySettingsView {
  const cfg = os.settings.memoryConfig() ?? { backend: 'sqlite' as const };
  const view: MemorySettingsView = { backend: cfg.backend, ...os.settings.memoryMeta() };
  if (cfg.sqlite) view.sqlite = { embeddings: embeddingsView(cfg.sqlite.embeddings) };
  if (cfg.libsql) view.libsql = { url: cfg.libsql.url ?? '', authTokenSet: !!cfg.libsql.authToken, embeddings: embeddingsView(cfg.libsql.embeddings) };
  if (cfg.automem) view.automem = { endpoint: cfg.automem.endpoint ?? '', tokenSet: !!cfg.automem.token };
  if (cfg.ranking) view.ranking = { halfLifeDays: cfg.ranking.halfLifeDays, weightByImportance: !!cfg.ranking.weightByImportance, weightByUsage: !!cfg.ranking.weightByUsage };
  if (cfg.maintenance) view.maintenance = { ...cfg.maintenance };
  view.sharedWrites = cfg.sharedWrites === 'curated' ? 'curated' : 'open';
  if (cfg.preload?.enabled) view.preload = { enabled: true, count: cfg.preload.count ?? 8 };
  return view;
}

/** Is an `ollama` executable on the server's PATH? (Best-effort: lets us say "not running" vs "not installed".) */
function ollamaInstalled(): boolean {
  const dirs = (process.env.PATH || '').split(path.delimiter).concat(['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']);
  return dirs.some((d) => d && fs.existsSync(path.join(d, 'ollama')));
}

/** Probe an Ollama server: reachable? version? which models are pulled? plus the install hint above. */
async function probeOllama(target: string): Promise<{ reachable: boolean; url: string; installed: boolean; version?: string; models?: string[] }> {
  const base = target.replace(/\/$/, '');
  const installed = ollamaInstalled();
  const get = async (pathName: string) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2500);
    try {
      const r = await fetch(base + pathName, { signal: ctrl.signal });
      return r.ok ? await r.json() : null;
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    const v = await get('/api/version');
    if (!v) return { reachable: false, url: base, installed };
    const tags = (await get('/api/tags').catch(() => null)) as { models?: { name?: string; model?: string }[] } | null;
    const models = (tags?.models ?? []).map((m) => String(m.name ?? m.model ?? '')).filter(Boolean);
    return { reachable: true, url: base, installed, version: String((v as { version?: string }).version ?? ''), models };
  } catch {
    return { reachable: false, url: base, installed };
  }
}

/**
 * The Atlas catalog, split into the text-to-image and text-to-video model ids the default-model
 * pickers offer (a `{ model, displayName, categories }[]` under `data`). Cached per key for a few
 * minutes so opening Settings doesn't re-hit Atlas each render; a key change misses the cache (keyed
 * by the key itself) and refetches. Best-effort: any failure returns empty lists (the field stays a
 * plain free-text input).
 */
// `priceUsd` is Atlas's effective (post-discount) base price — per image for TEXT-TO-IMAGE, per second
// for TEXT-TO-VIDEO — so the console can show a cost hint next to each model. null when Atlas omits it.
type AtlasModel = { id: string; label: string; priceUsd: number | null };
const atlasModelCache = new Map<string, { at: number; image: AtlasModel[]; video: AtlasModel[] }>();
const ATLAS_MODEL_TTL_MS = 5 * 60 * 1000;
type AtlasPrice = { actual?: { base_price?: string | number }; origin?: { base_price?: string | number } };
function atlasPriceUsd(price?: AtlasPrice): number | null {
  const raw = price?.actual?.base_price ?? price?.origin?.base_price;
  const n = raw != null ? Number(raw) : NaN;
  return Number.isFinite(n) ? n : null;
}
async function fetchAtlasModels(key: string): Promise<{ image: AtlasModel[]; video: AtlasModel[] }> {
  const cached = atlasModelCache.get(key);
  if (cached && Date.now() - cached.at < ATLAS_MODEL_TTL_MS) return { image: cached.image, video: cached.video };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const r = await fetch('https://api.atlascloud.ai/api/v1/models', {
      headers: { authorization: `Bearer ${key}` },
      signal: ctrl.signal,
    });
    if (!r.ok) return cached ? { image: cached.image, video: cached.video } : { image: [], video: [] };
    const body = (await r.json()) as { data?: Array<{ model?: string; displayName?: string; categories?: string[]; price?: AtlasPrice }> };
    const rows = Array.isArray(body?.data) ? body.data : [];
    const pick = (cat: string): AtlasModel[] =>
      rows
        .filter((m) => m.model && Array.isArray(m.categories) && m.categories.includes(cat))
        .map((m) => ({ id: String(m.model), label: String(m.displayName || m.model), priceUsd: atlasPriceUsd(m.price) }))
        .sort((a, b) => a.label.localeCompare(b.label));
    const out = { at: Date.now(), image: pick('TEXT-TO-IMAGE'), video: pick('TEXT-TO-VIDEO') };
    atlasModelCache.set(key, out);
    return { image: out.image, video: out.video };
  } catch {
    return cached ? { image: cached.image, video: cached.video } : { image: [], video: [] };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Turn a console submission into a full MemoryConfig, carrying forward any secret the client left
 * blank (it never sees stored secrets, so a blank field means "unchanged"). `prev` is the currently
 * stored config for the same workspace.
 */
function buildMemoryConfig(body: Record<string, any>, prev: MemoryConfig | null): MemoryConfig {
  const backend = body.backend === 'libsql' || body.backend === 'automem' ? body.backend : 'sqlite';
  let cfg: MemoryConfig;
  if (backend === 'libsql') {
    const b = body.libsql ?? {};
    const p = prev?.backend === 'libsql' ? prev.libsql : undefined;
    cfg = { backend, libsql: { url: String(b.url ?? p?.url ?? '').trim() } };
    const tok = typeof b.authToken === 'string' ? b.authToken.trim() : '';
    if (tok || p?.authToken) cfg.libsql!.authToken = tok || p?.authToken;
    const emb = parseEmbeddings(b.embeddings, p?.embeddings);
    if (emb) cfg.libsql!.embeddings = emb;
  } else if (backend === 'automem') {
    const b = body.automem ?? {};
    const p = prev?.backend === 'automem' ? prev.automem : undefined;
    const token = (typeof b.token === 'string' && b.token.trim()) || p?.token || '';
    cfg = { backend, automem: { endpoint: String(b.endpoint ?? p?.endpoint ?? '').trim(), token } };
  } else {
    const emb = parseEmbeddings(body.sqlite?.embeddings, prev?.sqlite?.embeddings);
    cfg = emb ? { backend: 'sqlite', sqlite: { embeddings: emb } } : { backend: 'sqlite' };
  }
  // Recall ranking + maintenance + shared-write policy are backend-independent — carry them on every config.
  const ranking = parseRanking(body.ranking);
  if (ranking) cfg.ranking = ranking;
  const maintenance = parseMaintenance(body.maintenance);
  if (maintenance) cfg.maintenance = maintenance;
  if (body.sharedWrites === 'curated') cfg.sharedWrites = 'curated';
  const preload = parsePreload(body.preload);
  if (preload) cfg.preload = preload;
  return cfg;
}

/** Parse the launch-time recall-preamble control; undefined unless it's explicitly enabled. */
function parsePreload(pb: any): MemoryPreload | undefined {
  if (!pb || typeof pb !== 'object' || !pb.enabled) return undefined;
  const count = Number(pb.count);
  return { enabled: true, count: Number.isFinite(count) && count > 0 ? Math.min(Math.floor(count), 25) : 8 };
}

/** Parse the recall-ranking controls; returns undefined when neither knob is on (→ no re-ranking). */
function parseRanking(rb: any): MemoryRanking | undefined {
  if (!rb || typeof rb !== 'object') return undefined;
  const r: MemoryRanking = {};
  const half = Number(rb.halfLifeDays);
  if (Number.isFinite(half) && half > 0) r.halfLifeDays = half;
  if (rb.weightByImportance) r.weightByImportance = true;
  if (rb.weightByUsage) r.weightByUsage = true;
  return r.halfLifeDays || r.weightByImportance || r.weightByUsage ? r : undefined;
}

/** Parse the maintenance controls; returns undefined unless prune or dedupe is actually enabled. */
function parseMaintenance(mb: any): MemoryMaintenance | undefined {
  if (!mb || typeof mb !== 'object') return undefined;
  const m: MemoryMaintenance = {};
  const after = Number(mb.pruneAfterDays);
  if (Number.isFinite(after) && after > 0) m.pruneAfterDays = after;
  const keep = Number(mb.keepImportance);
  if (Number.isFinite(keep) && keep >= 0 && keep <= 1) m.keepImportance = keep;
  const dq = Number(mb.dedupeThreshold);
  if (Number.isFinite(dq) && dq > 0 && dq <= 1) m.dedupeThreshold = dq;
  const every = Number(mb.everyHours);
  if (Number.isFinite(every) && every > 0) m.everyHours = every;
  return m.pruneAfterDays || m.dedupeThreshold != null ? m : undefined; // keep/every alone don't enable upkeep
}
/** Read the unparsed request body as a string (needed for webhook signature verification). */
function readRawBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => resolve(raw));
  });
}
/** Collect the request body as raw bytes (binary-safe — used for file uploads). */
function readRawBuffer(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}
/** Per-agent cap on proposals awaiting review — past it, task_create refuses rather than growing a card
 *  nobody is reading. Sized well above a legitimate run's follow-ups (live engineer: ~2/day). */
const MAX_OPEN_TASK_PROPOSALS = 25;

/** Who may accept/dismiss an agent's proposed task: the run's accountable human (the task `owner` — the
 *  same person a dispatched run of it would act as), or owner/admin oversight. */
function mayDecideProposal(me: Member, task: Pick<Task, 'owner'>): boolean {
  return isAdmin(me) || (!!task.owner && task.owner === me.id);
}

function isAdmin(m: Member): boolean {
  return m.role === 'owner' || m.role === 'admin';
}
function roleOf(v: unknown): Role | undefined {
  return v === 'owner' || v === 'admin' || v === 'member' ? v : undefined;
}
/** Validate a profile-picture upload: a base64 data-URL of a common image type, size-capped. Returns
 *  an error string, or null when acceptable. ~1.5 MB of base64 ≈ ~1.1 MB of image — the console
 *  resizes to a small square first, so this only guards against a hand-crafted oversized request. */
function validateAvatar(v: unknown): string | null {
  if (typeof v !== 'string' || !v) return 'avatar is required';
  if (!/^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(v)) return 'avatar must be a base64 image data URL';
  if (v.length > 1_500_000) return 'image too large (max ~1MB)';
  return null;
}
/** Build an absolute magic-link, honouring an nginx X-Forwarded-Proto in front of us. */
function linkFor(req: http.IncomingMessage, token: string): string {
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0];
  const host = req.headers.host || '127.0.0.1';
  return `${proto}://${host}/accept?token=${token}`;
}
function redirect(res: http.ServerResponse, location: string): void {
  res.writeHead(302, { location });
  res.end();
}
function sendHtml(res: http.ServerResponse, status: number, html: string): void {
  // The one caller is the magic-link interstitial, whose URL carries a one-time token — never let it
  // sit in a cache. Small enough that compression is pointless, so it skips `sendBody`.
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(html);
}
function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}
/** Black or white — whichever reads better on the given `#rrggbb` background (WCAG relative luminance). */
function readableOn(hex: string): '#000' | '#fff' {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.4 ? '#000' : '#fff';
}
/**
 * The interstitial shown by GET /accept. A plain confirm page — no auto-submit — so a link
 * preview / mail-scanner that renders it never consumes the token; only the "Continue" POST does.
 * Self-contained (no app bundle) and theme-aware so it works before the SPA/session exists.
 */
function acceptLandingHtml(email: string, token: string, accent?: string): string {
  const safeEmail = escapeHtml(email);
  const action = `/accept?token=${encodeURIComponent(token)}`;
  // Tenant accent (validated `#rrggbb`): tint the logo chip + Continue button so even the invite
  // interstitial matches the tenant's console colour. Overrides both light + dark defaults.
  const brand = accent && /^#[0-9a-fA-F]{6}$/.test(accent)
    ? `<style>.logo,.card button{background:${accent}!important;color:${readableOn(accent)}!important}
       .card button:hover{filter:brightness(.92)}</style>`
    : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Sign in — Agentric</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
    font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    background: #f6f7f9; color: #0b0d12; }
  .card { width: 100%; max-width: 380px; background: #fff; border: 1px solid #e6e8ec; border-radius: 14px;
    padding: 28px; box-shadow: 0 1px 3px rgba(0,0,0,.06), 0 8px 24px rgba(0,0,0,.05); text-align: center; }
  .logo { width: 40px; height: 40px; margin: 0 auto 16px; border-radius: 10px; display: grid; place-items: center;
    background: #0b0d12; color: #fff; font-weight: 700; font-size: 18px; }
  h1 { font-size: 17px; margin: 0 0 6px; }
  p { margin: 0 0 20px; color: #5b6470; font-size: 14px; }
  .email { color: #0b0d12; font-weight: 600; }
  button { width: 100%; padding: 11px 16px; border: 0; border-radius: 9px; background: #0b0d12; color: #fff;
    font-size: 15px; font-weight: 600; cursor: pointer; }
  button:hover { background: #23262e; }
  .foot { margin: 16px 0 0; font-size: 12px; color: #8a94a3; }
  @media (prefers-color-scheme: dark) {
    body { background: #0b0d12; color: #f3f5f8; }
    .card { background: #14171d; border-color: #262b33; box-shadow: none; }
    .logo { background: #f3f5f8; color: #0b0d12; }
    .email { color: #f3f5f8; }
    p { color: #9aa4b2; }
    button { background: #f3f5f8; color: #0b0d12; }
    button:hover { background: #dfe3e9; }
  }
</style>${brand}</head>
<body><div class="card">
  <div class="logo">A</div>
  <h1>Sign in to Agentric</h1>
  <p>You're accepting an invitation as <span class="email">${safeEmail}</span>.</p>
  <form method="POST" action="${action}">
    <button type="submit">Continue</button>
  </form>
  <p class="foot">If this wasn't you, you can safely close this page.</p>
</div></body></html>`;
}

// ── file-browser containment ───────────────────────────────────────────────────
/** The home root, symlinks resolved (falls back to a lexical resolve if it doesn't exist yet). */
function realRootOf(root: string): string {
  try { return fs.realpathSync(root); } catch { return path.resolve(root); }
}
/** Resolve `rel` under `root`, rejecting anything that escapes it — lexically, and (for paths
 *  that exist) again after resolving symlinks, so an in-home symlink can't point outside. */
function safeResolve(root: string, rel: string): string | null {
  const realRoot = realRootOf(root);
  const contained = (pth: string) => pth === realRoot || pth.startsWith(realRoot + path.sep);
  const target = path.resolve(realRoot, rel.replace(/^[/\\]+/, ''));
  if (!contained(target)) return null;
  if (fs.existsSync(target)) {
    let real: string;
    try { real = fs.realpathSync(target); } catch { return target; }
    return contained(real) ? real : null;
  }
  return target;
}
/** Path of `abs` relative to the home root, forward-slashed; '' for the root itself. */
function relOf(root: string, abs: string): string {
  return path.relative(realRootOf(root), abs).split(path.sep).join('/');
}

// ── http helpers ─────────────────────────────────────────────────────────────
//
// TRANSPORT: every in-memory response body funnels through `sendBody`, which adds the two things this
// server shipped without for its whole life — compression and revalidation. Measured on the live
// globex tenant (949 sessions / 473 tasks), one console load moved ~4.7 MB of JSON plus 1.82 MB of
// uncompressed app bundle, and the SPA re-polls sessions+messages every 1.5s forever. Nothing in front
// covers it either: the Mac Mini tenants run behind `tailscale serve` with no nginx at all, and the
// nginx box has `gzip on` but the default `gzip_types` (text/html only), so JS/CSS/JSON went out raw.
// Fixing it here means it holds on every deployment shape.

/** Below ~1 MTU, compressing costs more (CPU + headers) than the bytes it saves. */
const COMPRESS_MIN = 1400;
/** Worth compressing. Everything else we serve (woff2, png, ico) is already compressed. */
const COMPRESSIBLE = /^(?:text\/|application\/(?:json|javascript|xml)|image\/svg)/;
/**
 * Compressed bytes keyed by the body's ETag (its content hash), so identical payloads compress once.
 * The console polls from every open tab; without this a multi-tab session would re-gzip the same
 * ~1 MB sessions payload per tab per tick. Bounded FIFO — a hot-path cache, not a store.
 */
const GZIP_CACHE = new Map<string, Buffer>();
const GZIP_CACHE_MAX = 64;
/**
 * Compression levels, split by how often the same bytes get compressed.
 *
 * A static asset is compressed ONCE per build and then served from `FILE_CACHE` forever, so its CPU
 * cost is amortised to nothing and only the wire size matters — take the small level-6 win.
 *
 * A live JSON payload is the opposite. `/api/sessions` changes whenever any run does (8 concurrent runs
 * on the live globex tenant keep `updatedAt` moving), so nearly every 1.5s poll is a cache MISS and
 * re-compresses ~1.2 MB. Measured on that payload: level 6 costs 15.8 ms, level 4 costs 10.1 ms for
 * 5.9% more bytes, level 1 costs 6.5 ms for 18.8% more. Level 4 is the knee — it buys back a third of
 * the compression time (comparable to the entire list rebuild) for bytes nobody notices on a poll that
 * is usually a 304 anyway.
 */
const GZIP_LEVEL_STATIC = 6;
const GZIP_LEVEL_DYNAMIC = 4;
/**
 * Compress `raw`, reusing the cached bytes for an identical body.
 *
 * ASYNCHRONOUS on the miss path, and that is the whole point. `zlib.gzipSync` runs on the main thread:
 * measured on the live globex tenant's 5.03 MB `/api/sessions` payload it blocks the event loop for
 * **38 ms**, and because the ETag key changes whenever any run does, nearly every 1.5s poll is a miss.
 * At the observed ~74 full-list polls/min that is ~2.8 s per minute of hard-stalled loop — which is
 * exactly what `request-metrics` was built to attribute correctly: it showed up as a 1.66 s `maxStallMs`
 * on `/health`, `/api/messages` and every other route, none of which had done anything wrong.
 * `zlib.gzip` hands the same work to libuv's threadpool, so the loop keeps serving while it runs.
 *
 * The cache is still keyed by the body's content hash, so N tabs polling the same unchanged payload
 * compress once. A concurrent miss on the same key may compress twice (both callers started before
 * either finished); that races to the same bytes and is not worth a promise-keyed inflight map.
 */
function gzipFor(key: string, raw: Buffer, level: number, done: (out: Buffer) => void): void {
  const hit = key ? GZIP_CACHE.get(key) : undefined;
  if (hit) return done(hit);
  zlib.gzip(raw, { level }, (err, out) => {
    // A gzip failure is not a reason to fail the request — fall back to the identity bytes. The caller
    // sets `content-encoding` from what we hand back, so it stays consistent either way.
    if (err || !out) return done(raw);
    if (key) {
      if (GZIP_CACHE.size >= GZIP_CACHE_MAX) GZIP_CACHE.delete(GZIP_CACHE.keys().next().value as string);
      GZIP_CACHE.set(key, out);
    }
    done(out);
  });
}
/**
 * Write a complete in-memory body, negotiating `content-encoding` and (for a cacheable GET) an ETag.
 *
 * Compression is strictly opt-in by the CLIENT: we only gzip when the request advertised
 * `accept-encoding: gzip`. A plain `curl`, the gate hook's loopback calls and the MCP tools send no
 * such header, so they keep receiving identity bytes and are unaffected by this whole path.
 *
 * The ETag is paired with `cache-control: no-cache`, which means "you may reuse this, but ALWAYS
 * revalidate first" — never "serve it stale". So a 304 can only follow a fresh round-trip, and the
 * 1.5s poll degrades from a megabyte to a bodyless header when nothing changed.
 */
function sendBody(res: http.ServerResponse, status: number, raw: Buffer, contentType: string, cacheControl: string, level = GZIP_LEVEL_DYNAMIC): void {
  const req: http.IncomingMessage | undefined = res.req;
  const headers: Record<string, string> = { 'content-type': contentType, 'cache-control': cacheControl, vary: 'accept-encoding' };
  // Revalidation only makes sense for a successful GET; a 304 carries validators and no body.
  let etag = '';
  if (status === 200 && req?.method === 'GET') {
    etag = `W/"${crypto.createHash('sha1').update(raw).digest('base64url')}"`;
    headers.etag = etag;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { etag, 'cache-control': cacheControl, vary: 'accept-encoding' });
      return void res.end();
    }
  }
  const write = (body: Buffer, encoded: boolean): void => {
    if (encoded) headers['content-encoding'] = 'gzip';
    headers['content-length'] = String(body.length);
    res.writeHead(status, headers);
    res.end(req?.method === 'HEAD' ? undefined : body);
  };
  if (raw.length >= COMPRESS_MIN && COMPRESSIBLE.test(contentType) && /\bgzip\b/.test(String(req?.headers['accept-encoding'] || ''))) {
    // Only cache keyed by a content hash; without an ETag (a POST reply, an error) compress one-off.
    // `gzipFor` answers on the same tick for a cache hit and off the threadpool for a miss, so this is
    // the one place the response completes asynchronously. Callers already `return sendBody(...)` into a
    // void, and nothing downstream touches `res` after handing it here.
    return gzipFor(etag, raw, level, (out) => write(out, out !== raw));
  }
  write(raw, false);
}
function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  sendBody(res, status, Buffer.from(JSON.stringify(body) ?? 'null', 'utf8'), 'application/json; charset=utf-8', 'no-cache, private');
}
/**
 * Static console assets, read + compressed ONCE per build and served from memory thereafter.
 *
 * `web/dist` is immutable between deploys, so the cache is keyed by `path:mtime:size` — a rebuild
 * changes the mtime and invalidates it with no restart needed. Vite content-hashes asset filenames
 * (`main-OWHvPakq.js`), so those can be marked `immutable` for a year: today the browser re-downloads
 * the full 1.13 MB bundle on every single reload because nothing sends a caching header at all.
 */
const FILE_CACHE = new Map<string, Buffer>();
const FILE_CACHE_MAX_BYTES = 8 * 1024 * 1024;
/** A content-hashed build artifact (`name-8dGk2xQ1.js`) can never change under its own URL. */
function isFingerprinted(file: string): boolean {
  return /-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/.test(path.basename(file));
}
function sendFile(res: http.ServerResponse, file: string, contentType: string): void {
  fs.stat(file, (statErr, st) => {
    if (statErr || !st.isFile()) return sendJson(res, 404, { error: `file not found: ${path.basename(file)}` });
    const cacheControl = isFingerprinted(file) ? 'public, max-age=31536000, immutable' : 'no-cache';
    const key = `${file}:${st.mtimeMs}:${st.size}`;
    const hit = FILE_CACHE.get(key);
    if (hit) return sendBody(res, 200, hit, contentType, cacheControl, GZIP_LEVEL_STATIC);
    fs.readFile(file, (err, data) => {
      if (err) return sendJson(res, 404, { error: `file not found: ${path.basename(file)}` });
      if (st.size <= FILE_CACHE_MAX_BYTES) {
        if (FILE_CACHE.size >= 64) FILE_CACHE.delete(FILE_CACHE.keys().next().value as string);
        FILE_CACHE.set(key, data);
      }
      sendBody(res, 200, data, contentType, cacheControl, GZIP_LEVEL_STATIC);
    });
  });
}
function end(res: http.ServerResponse, status: number): void {
  res.writeHead(status);
  res.end();
}
function mime(file: string): string {
  const e = path.extname(file).toLowerCase();
  const map: Record<string, string> = {
    '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html; charset=utf-8',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
    '.json': 'application/json', '.map': 'application/json', '.woff2': 'font/woff2', '.woff': 'font/woff',
  };
  return map[e] || 'application/octet-stream';
}
/** Why a blocked task stopped + the one-click choices its ask offered — mirrors `notifyTaskEvent`'s
 *  derivation for the Inbox card, except the fallback comment is the AGENT's own (a human's reply typed
 *  since the block is an answer to the reason, not the reason). */
function taskBlock(os: AgentOS, tm: TerminalManager, t: Task): { reason?: string; options?: string[] } {
  const ask = t.blockedOn === 'human' ? tm.taskAsk(t.id) : undefined;
  const reason = ask?.prompt ?? os.tasks.lastComment(t.id, { agentOnly: true });
  return { ...(reason ? { reason } : {}), ...(ask?.options?.length ? { options: ask.options } : {}) };
}

function readBody(req: http.IncomingMessage): Promise<Record<string, any>> {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
  });
}

if (require.main === module) startServer();
