/**
 * TenantRegistry — runs MANY tenants in ONE process. Each tenant gets a full, isolated runtime
 * (its own AgentOS + DB + tmux socket + ttyd + cron scheduler + Slack socket), exactly what
 * `startServer` used to build for a single tenant. The HTTP server resolves the tenant per request
 * (subdomain, or the loopback `x-aos-tenant` header) and dispatches into that tenant's runtime, so
 * all existing single-tenant logic runs unchanged inside each instance.
 *
 * The list of tenants lives in the control-plane DB (`src/state/control.ts`). The DEFAULT tenant
 * (config `tenant`) keeps the legacy un-nested home, so existing installs need no migration; every
 * other tenant nests under `<home>/tenants/<slug>/`.
 */
import { replaySandbox } from './governance/replay';
import { DirectMessages, setChatPinger } from './edge/direct-messages';
import * as fs from 'fs';
import * as path from 'path';
import { spawn, ChildProcess } from 'child_process';
import { AgentOS, loadAgentOS, readRootConfig, RootConfig } from './kernel';
import { exampleCapabilities } from './capabilities/examples';
import { TerminalManager, DmRef, recordDmRef, ApprovalNotice, QuestionNotice, QuestionAnswerNotice, MemberNotice, SessionEventNotice, TransferNotice, ReviewNotice, renderOptions } from './terminal';
import { Automations } from './edge/automations';
import { WAKE_KIND_ANSWER, WAKE_KIND_DONE } from './edge/wakeups';
import { AppSupervisor } from './edge/app-supervisor';
import { InsightAlert } from './edge/alerts';
import { SlackSocket } from './edge/slack-socket';
import { ClickupIngress } from './edge/clickup-ingress';
import { DiscordSocket } from './edge/discord-socket';
import { TelegramSocket } from './edge/telegram-socket';
import { sendMessage as telegramSend, telegramDmKey } from './connectors/telegram';
import { DmKind, Member, Task } from './types';
import { TaskNotice } from './state/tasks';
import { GoalNotice } from './state/goals';
import { Audience, approvalAudience, resolveRecipients } from './governance/recipients';
import { ChatPlatform, chatLink, consolePage } from './governance/chat-links';
import { controlHome, resolvePaths, resolveTenantPaths } from './home';
import { ensureNpmBoundary } from './edge/npm-boundary';
import { warmConnectorPackages } from './connectors/npx-warm';
import { TenantRecord, TenantStore } from './state/control';
import { requestMetrics } from './edge/request-metrics';

/** An answer that unblocks a task is delivered by dispatching it; while the asking run's pane is still
 *  winding down, retry this often for this long (~5 min) before injecting into the live pane instead. */
const ANSWER_DISPATCH_RETRY_MS = Number(process.env.AOS_ANSWER_RETRY_MS) || 15_000; // env override: tests only
const ANSWER_DISPATCH_RETRIES = 20;

export interface TenantRuntime {
  record: TenantRecord;
  os: AgentOS;
  tm: TerminalManager;
  autos: Automations;
  apps: AppSupervisor;
  slack: SlackSocket;
  discord: DiscordSocket;
  telegram: TelegramSocket;
  clickup: ClickupIngress;
  ttyd: ChildProcess | null;
  ttydPort: number;
  /** The owner's one-time login token, set only when this build seeded a fresh tenant DB. */
  firstLogin?: string;
}

export class TenantRegistry {
  private readonly cfg: RootConfig;
  private readonly store: TenantStore;
  private readonly runtimes = new Map<string, TenantRuntime>();
  private readonly defaultSlug: string;
  /** Loopback base every in-session agent call hits; the tenant is carried in `x-aos-tenant`. */
  private readonly loopbackBase: string;
  /** Next ttyd port for a non-default tenant (default keeps PORT+1 / TTYD_PORT for back-compat). */
  private nextTtydPort: number;

  constructor(
    private readonly baseDir: string,
    private readonly basePort: number,
    private readonly configPath = 'config/agent-os.config.json',
  ) {
    this.cfg = readRootConfig(configPath, baseDir);
    // The process's tenant id. `AGENT_OS_TENANT` overrides the repo config's `tenant`, so the
    // process-per-tenant model can run many self-contained instances off one repo: each gets its
    // own AGENT_OS_HOME + AGENT_OS_TENANT + PORT (see docs/process-per-tenant.md). The registry is
    // dormant in that mode — one tenant at the apex host, no subdomain/path routing needed.
    this.defaultSlug = process.env.AGENT_OS_TENANT || this.cfg.tenant;
    this.store = new TenantStore(path.join(controlHome(baseDir, this.cfg), 'control.db'));
    this.loopbackBase = `http://127.0.0.1:${basePort}`;
    this.nextTtydPort = basePort + 1000;
  }

  /** Build every known tenant's runtime. Seeds the default tenant on a fresh control plane. */
  bootAll(): void {
    if (!this.store.get(this.defaultSlug)) {
      const ownerEmail = process.env.AGENT_OS_OWNER_EMAIL || 'owner@localhost';
      this.store.create({ slug: this.defaultSlug, ownerEmail, displayName: this.defaultSlug, skipValidation: true });
    }
    for (const rec of this.store.list()) {
      try {
        this.runtimes.set(rec.slug, this.build(rec));
      } catch (e) {
        console.error(`[tenant:${rec.slug}] failed to start: ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  get(slug: string): TenantRuntime | undefined {
    return this.runtimes.get(slug);
  }
  /** The default/seed tenant's runtime — the fallback when a request carries no tenant signal. */
  default(): TenantRuntime | undefined {
    return this.runtimes.get(this.defaultSlug);
  }
  isDefault(slug: string): boolean {
    return slug === this.defaultSlug;
  }

  /**
   * Map a request Host header to a tenant slug. With `baseDomain` configured, `<slug>.<base>` → slug
   * and the apex (or `www.`) → '' (the default tenant) — so the prod apex host is never mistaken for
   * a tenant. Without `baseDomain` (local dev), `<slug>.localhost` → slug and a bare host → default.
   * Returns '' to mean "no tenant signal → use the default tenant".
   */
  slugForHost(host: string): string {
    const hostname = String(host || '').split(':')[0].trim().toLowerCase();
    if (!hostname) return '';
    const base = this.cfg.baseDomain?.toLowerCase();
    if (base) {
      if (hostname === base || hostname === `www.${base}`) return '';
      if (hostname.endsWith(`.${base}`)) return hostname.slice(0, -(base.length + 1)).split('.')[0];
      return ''; // unrecognised host → default tenant
    }
    // No baseDomain configured = local dev: only `<slug>.localhost` is a tenant. An IP literal,
    // bare `localhost`, or any real domain → '' (default tenant). Prod MUST set baseDomain to route
    // by subdomain — this guard stops arbitrary Host headers from conjuring a tenant.
    if (hostname.endsWith('.localhost')) {
      const sub = hostname.slice(0, -'.localhost'.length);
      if (sub && sub !== 'www') return sub.split('.')[0];
    }
    return '';
  }
  /** Resolve a request Host to a published app that has bound it as a custom domain — the whole domain
   *  serves that app at its root (a separate origin from the console). Cached ~10s so it doesn't re-scan
   *  every app manifest per request; only PUBLISHED apps' domains are live. */
  private appDomains?: { at: number; map: Map<string, { tenant: string; slug: string }> };
  appForHost(host: string): { rt: TenantRuntime; slug: string } | undefined {
    const hostname = String(host || '').split(':')[0].trim().toLowerCase();
    if (!hostname || !hostname.includes('.')) return undefined;
    const now = Date.now();
    if (!this.appDomains || now - this.appDomains.at > 10_000) {
      const map = new Map<string, { tenant: string; slug: string }>();
      for (const rt of this.runtimes.values()) {
        for (const app of rt.os.apps.list()) {
          if (!app.published) continue;
          for (const d of app.domains ?? []) if (!map.has(d)) map.set(d, { tenant: rt.record.slug, slug: app.id });
        }
      }
      this.appDomains = { at: now, map };
    }
    const hit = this.appDomains.map.get(hostname);
    if (!hit) return undefined;
    const rt = this.runtimes.get(hit.tenant);
    return rt ? { rt, slug: hit.slug } : undefined;
  }
  /** Drop the app-domain cache so a just-saved binding takes effect immediately (called after edits). */
  invalidateAppDomains(): void {
    this.appDomains = undefined;
  }
  /** A host that must NOT be bindable as a custom app domain — it would shadow the console: the base
   *  domain + its subdomains (tenant hosts), localhost, an IP literal, or the pinned public URL host. */
  isReservedDomain(host: string): boolean {
    const h = String(host || '').split(':')[0].trim().toLowerCase();
    if (!h) return true;
    const base = this.cfg.baseDomain?.toLowerCase();
    if (base && (h === base || h === `www.${base}` || h.endsWith(`.${base}`))) return true;
    if (h === 'localhost' || h.endsWith('.localhost')) return true;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return true;
    const pub = process.env.AGENT_OS_PUBLIC_URL || this.cfg.publicUrl || '';
    if (pub) { try { if (h === new URL(pub).hostname.toLowerCase()) return true; } catch { /* ignore */ } }
    return false;
  }
  list(): TenantRecord[] {
    return this.store.list();
  }
  forEach(fn: (rt: TenantRuntime) => void): void {
    for (const rt of this.runtimes.values()) fn(rt);
  }

  /** Provision a NEW tenant: persist it, build its runtime, and return its owner's one-time link. */
  create(input: { slug: string; ownerEmail: string; displayName?: string }): { record: TenantRecord; loginUrl?: string } {
    const rec = this.store.create(input); // throws on invalid/reserved/duplicate slug
    let runtime: TenantRuntime;
    try {
      runtime = this.build(rec);
    } catch (e) {
      this.store.remove(rec.slug); // don't leave a half-provisioned tenant in the registry
      throw e;
    }
    this.runtimes.set(rec.slug, runtime);
    return { record: rec, loginUrl: runtime.firstLogin ? this.loginUrl(rec.slug, runtime.firstLogin) : undefined };
  }

  /** Tear down a tenant's runtime (does NOT delete its data on disk — that stays for recovery). */
  remove(slug: string): boolean {
    if (this.isDefault(slug)) throw new Error('cannot remove the default tenant');
    const rt = this.runtimes.get(slug);
    if (rt) {
      try { rt.ttyd?.kill(); } catch { /* best-effort */ }
      try { rt.slack.stop(); } catch { /* best-effort */ }
      try { rt.discord.stop(); } catch { /* best-effort */ }
      try { rt.telegram.stop(); } catch { /* best-effort */ }
      try { rt.autos.stop(); } catch { /* best-effort */ }
      try { rt.apps.stop(); } catch { /* best-effort */ }
      this.runtimes.delete(slug);
    }
    return this.store.remove(slug);
  }

  /** Stop every tenant's background services + ttyd (process shutdown). */
  stopAll(): void {
    for (const rt of this.runtimes.values()) {
      try { rt.ttyd?.kill(); } catch { /* best-effort */ }
      try { rt.slack.stop(); } catch { /* best-effort */ }
      try { rt.discord.stop(); } catch { /* best-effort */ }
      try { rt.telegram.stop(); } catch { /* best-effort */ }
      try { rt.autos.stop(); } catch { /* best-effort */ }
      try { rt.apps.stop(); } catch { /* best-effort */ }
    }
  }

  /** Build one tenant's full runtime — the per-tenant half of what `startServer` once did inline. */
  private build(rec: TenantRecord): TenantRuntime {
    const isDefault = this.isDefault(rec.slug);
    const paths = isDefault ? resolvePaths(this.baseDir, this.cfg) : resolveTenantPaths(this.baseDir, this.cfg, rec.slug);
    fs.mkdirSync(paths.home, { recursive: true });
    fs.mkdirSync(paths.audit, { recursive: true });
    fs.mkdirSync(paths.skills, { recursive: true });
    // Stop an agent's `npm install` from climbing out of the data home into the software checkout (the
    // home is often `<checkout>/data`) — see src/edge/npm-boundary.ts.
    if (ensureNpmBoundary(paths.home)) console.log(`  npm boundary written: ${paths.home}/package.json (tenant ${rec.slug})`);

    // Human label: AGENT_OS_TENANT_NAME (process-per-tenant) wins, else the control-plane display name.
    const tenantName = process.env.AGENT_OS_TENANT_NAME || rec.displayName;
    const os = loadAgentOS(this.configPath, this.baseDir, { tenant: rec.slug, tenantName, paths });
    os.registerCapabilities(exampleCapabilities);

    const firstLogin = os.team.bootstrapOwner(rec.ownerEmail, 'Owner');
    if (firstLogin) {
      const link = this.loginUrl(rec.slug, firstLogin);
      console.log(`\n  ► First-run owner login (tenant ${rec.slug}, ${rec.ownerEmail}):\n    ${link}\n`);
      try { fs.appendFileSync(paths.logFile, `[${new Date().toISOString()}] owner login link: ${link}\n`); } catch { /* best-effort */ }
    }

    // Baseline drift, audited ONCE per boot. The whole point of the module is that nobody goes looking:
    // the console surfaces it when someone opens the Policy page, and this makes it findable in the audit
    // trail (and in a fleet sweep) even when nobody ever does. Report only — it never edits the ruleset.
    const drift = os.policyDrift();
    if (drift && !drift.clean) {
      os.audit.append({
        ts: Date.now(), runId: '-', tenant: os.tenant, principal: 'system', type: 'policy.drift.detected',
        data: {
          retired: drift.retired.map((r) => ({ capability: r.rule.match.capability, action: r.rule.action, since: r.since })),
          missing: drift.missing.map((r) => r.match.capability),
          tenantRules: drift.tenant.length,
        },
      });
      for (const r of drift.retired) {
        console.log(`  ⚠ ${rec.slug}: policy still enforces a rule retired in v${r.since} — \`${r.rule.match.capability}\` → ${r.rule.action}. Settings → Policy to drop it.`);
      }
    }

    const ttydPort = isDefault ? (Number(process.env.TTYD_PORT) || this.basePort + 1) : this.nextTtydPort++;
    // The tenant's public console origin — resolved once here (no request Host in a background DM) and
    // closed over by every notifier so its deep-links point at the deployment's REAL external URL.
    const consoleOrigin = this.consoleOrigin(rec.slug);
    const tm = new TerminalManager(os, this.loopbackBase, paths.tmuxSocket, consoleOrigin);
    const autos = new Automations(os, tm);
    // A replay sandbox (governance/replay.ts) boots on a COPY of a live tenant: nothing in it may fire on its
    // own. No scheduler (cron automations, task dispatch, retros, waits), no hosted apps, no chat sockets
    // (a second Slack socket-mode connection would take a share of the LIVE tenant's events).
    const sandbox = replaySandbox();
    if (!sandbox) autos.start();
    // Fetch npx connectors' packages now, so the first session doesn't time out on a cold install.
    if (!sandbox) warmConnectorPackages(os);
    // Hosted apps: the supervisor spawns each app on demand + idle-reaps it. In-session/app loopback
    // calls carry the tenant via x-aos-tenant, so it's exported into every app's env.
    const apps = new AppSupervisor(os.apps, {
      loopbackBase: this.loopbackBase, tenant: rec.slug,
      // Inject a published app's DECLARED vault secrets into its process env at launch (principal
      // `app:<slug>` → tenant-wide `*`). Injection only — never widens who can read the value.
      resolveSecret: (principal, key) => os.secrets.getSync(os.tenant, principal, key),
      onSecretEvent: (slug, type, key) => os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: `app:${slug}`, type: `app.secret.${type}`, data: { app: slug, key } }),
    });
    if (!sandbox) apps.start();
    const slack = new SlackSocket(os, autos);
    if (!sandbox) void slack.start();
    const discord = new DiscordSocket(os, autos);
    if (!sandbox) void discord.start();
    // Native Telegram ingress (long poll — dials OUT to api.telegram.org, no public URL): the exact
    // analogue of the Discord Gateway socket. Fires `telegram` automations / the /agent chat router.
    const telegram = new TelegramSocket(os, autos);
    if (!sandbox) void telegram.start();
    // Native ClickUp ingress (webhook, not a socket — nothing to start/dial): the `/hooks/clickup` route
    // calls clickup.dispatch(); clickup.reply() posts an agent's answer back on the bound task.
    const clickup = new ClickupIngress(os, autos, consoleOrigin);
    // Chat approval notifications (M5): when a risky action lands an approval card, DM whoever can
    // approve it — via their linked Slack/Discord account (identity map). Best-effort, off the hot path.
    tm.setApprovalNotifier((notice) => { void notifyApprovers(os, tm, slack, discord, consoleOrigin, notice); });
    // Question notifications: when an agent asks the human a question, DM the person the run acts for so
    // a blocking `ask` doesn't sit unseen until it times out — the question-side twin of the above.
    tm.setQuestionNotifier((notice) => { void notifyQuestionAsked(os, tm, slack, discord, consoleOrigin, notice); });
    // Messages away-ping: an agent's DM to someone who isn't looking reaches them on Slack/Discord.
    setChatPinger(os, (member, text) => { void deliverDM(slack, discord, os, [member], text).catch(() => 0); });
    // A run with a Messages destination (an automation's "Post results to") reports how it ended there.
    tm.setRunResultSink((sessionId, agent, kind, outcome, summary) => { new DirectMessages(os, tm).runResult(sessionId, agent, kind, outcome, summary); });
    // Chat loop: mirror completions/questions/approvals back to the Slack/Discord thread a chat-triggered
    // run is bound to. `text` is a per-platform builder so an embedded deep-link uses each platform's
    // masked-link syntax. Both replies no-op when the session has no bound thread (non-chat runs).
    tm.setChatMirror((sessionId, text) => {
      const render = (p: ChatPlatform) => (typeof text === 'function' ? text(p) : text);
      void slack.reply(sessionId, render('slack'));
      void discord.reply(sessionId, render('discord'));
      void telegram.reply(sessionId, render('telegram'));
      void clickup.reply(sessionId, render('clickup'));
    });
    // Deadline notifications: when a task passes its due date, DM its owner (the human it runs as) once,
    // so a missed deadline surfaces off the board. Owner-less → owner/admins. Mirrors the question path.
    autos.setOverdueNotifier((task) => { void notifyTaskOverdue(os, slack, discord, consoleOrigin, task); });
    // Stale-prompt escalation: each scheduler tick, re-nudge approvals/questions that have blocked an
    // agent past the threshold — reusing the same approval/question notifiers wired above so the reminder
    // re-binds the reply-to-decide DM. One reminder per item (durable marker); off the tenant registry
    // because it needs the TerminalManager that owns the questions table + the approval notice path.
    autos.setStalePromptSweeper((now) => { tm.escalateStalePrompts(now); });
    // A question answered (or defaulted) AFTER its run finished has nowhere to land on its own, so it
    // goes through the WAKE QUEUE — the single place that decides how to reach an agent (inject into a
    // live pane, else resume the transcript). This is what makes a durable `ask` worth having: the human
    // can answer an hour later and the agent is actually told. A run with no pinned transcript can't be
    // resumed, so the queue refuses it and the answer stays readable via `check_inbox`.
    // An answer belongs to the conversation that ASKED it — the session row's pinned claude transcript.
    // Both lanes below resume exactly that transcript; neither may pick "the agent's newest run" (another
    // session of the same agent would take the answer as its own instruction).
    const askerTranscript = (sessionId: string): { transcript: string | null; runAs: string | null } | undefined =>
      os.db
        .prepare('SELECT claude_session_id AS transcript, run_as AS runAs FROM term_sessions WHERE id = ?')
        .get<{ transcript: string | null; runAs: string | null }>(sessionId);
    const liveOn = (transcript: string): boolean =>
      os.db
        .prepare('SELECT id FROM term_sessions WHERE claude_session_id = ? ORDER BY created_at DESC LIMIT 20')
        .all<{ id: string }>(transcript)
        .some((r) => tm.reachable(r.id));
    tm.setQuestionDeliverer((n) => {
      // The answer also unblocked the task this run had parked: deliver it by dispatching THE TASK, which
      // resumes the ASKING run's transcript. A wake-queue resume would be a second run the task's
      // one-live-run guard can't see — and an auto-dispatch tick would then start a third on it.
      if (n.taskId) {
        const who = n.defaulted ? 'nobody answered, so the default applied' : `answered by ${n.by}`;
        const extra = `Your question (${n.questionId}, asked in session ${n.sessionId}) was answered (${who}) and the task is back on the board:\n\nQ: ${n.prompt}\nA: ${n.answer}\n\nPick the work back up from here.`;
        const resume = askerTranscript(n.sessionId)?.transcript ?? undefined;
        // The asking run usually still holds its pane for a few seconds after parking the task (turn-end
        // reap), and the one-live-run guard rightly refuses a second session meanwhile. Retry until it is
        // gone; a pane that never goes (a human attached) gets the answer injected instead.
        const taskId = n.taskId;
        let tries = 0;
        const attempt = (): void => {
          const t = os.tasks.get(taskId);
          if (!t || t.status !== 'todo') return; // someone else picked it up / closed it meanwhile
          // The one-live-run guard only sees `task:<id>` runs. An asker that claimed the task from a chat or
          // cron run is invisible to it, so check the transcript itself: resuming it while its pane is still
          // up would put a second claude on one conversation. Same wait as the guard's.
          const r = resume && liveOn(resume)
            ? { ok: false, reason: 'already working on this transcript' }
            : autos.dispatchTask(taskId, { guard: false, by: n.by, extra, resume, resumeAgent: n.agent });
          if (r.ok) return;
          if (/already working/.test(r.reason ?? '') && ++tries < ANSWER_DISPATCH_RETRIES) {
            setTimeout(attempt, ANSWER_DISPATCH_RETRY_MS).unref?.();
            return;
          }
          deliverViaWakeup(n);
        };
        attempt();
        return;
      }
      deliverViaWakeup(n);
    });
    const deliverViaWakeup = (n: QuestionAnswerNotice): void => {
      const row = askerTranscript(n.sessionId);
      if (!row?.transcript) return;
      const who = n.defaulted ? 'nobody answered, so the default applied' : `answered by ${n.by}`;
      autos.wakeups.enqueue({
        agent: n.agent,
        source: `question:${n.questionId}`,
        kind: WAKE_KIND_ANSWER,
        transcript: row.transcript,
        runAs: row.runAs ?? undefined,
        title: 'Answer to your question',
        message: `Your question (${n.questionId}, asked in session ${n.sessionId}) has been answered (${who}).\n\nQ: ${n.prompt}\nA: ${n.answer}\n\n`
          + 'Pick the work back up from here — this is the decision you were waiting on.',
      });
    };
    // A human approved an approval whose (unattended) run had already given up and ended — a CARRIED
    // approval. Resume the conversation that asked, pinned to its transcript like a durable answer; the
    // approval stands as a one-shot grant for that exact action, so the resumed run can perform it. A
    // rejection is recorded but spawns nothing: the run already ended without the action.
    tm.setApprovalDeliverer((n) => {
      if (!n.approved) return;
      const row = askerTranscript(n.sessionId);
      if (!row?.transcript) return;
      autos.wakeups.enqueue({
        agent: n.agent,
        source: `approval:${n.approvalId}`,
        kind: WAKE_KIND_ANSWER,
        transcript: row.transcript,
        runAs: row.runAs ?? undefined,
        title: 'Your approval came through',
        message: `The approval you were waiting on (${n.approvalId}, session ${n.sessionId}) was APPROVED by ${n.by} after your run had ended`
          + `${n.headline ? ` — "${n.headline}"` : ''}.\n\nApproved action (\`${n.capability}\`):\n${n.action}\n\n`
          + 'Run exactly that action now — it is cleared once, for the next 24 hours, without another card — then finish the work it was blocking and report.',
      });
    });
    // Task lifecycle → Inbox: a create/assign/status change lands an audience-addressed inbox card for
    // the right human (assignee/owner) — routed via resolveRecipients — and DMs them. Fires for EVERY
    // mutation path (console, agent MCP, dispatcher) because the sink lives on the store, not the routes.
    wireTaskNotices(os, tm, autos, slack, discord, consoleOrigin);
    // Goal lifecycle → Inbox. Same sink shape as Tasks, one rung up the ladder: a goal whose work all
    // finished (the tick's completion sweep) or that someone closed reaches the human accountable for it.
    // Until this was wired the store's notifier had no consumer, so goal state changed silently.
    os.goals.setNotifier((notice) => { void notifyGoalEvent(os, tm, slack, discord, consoleOrigin, notice); });
    // Agent → teammate: when an agent uses the `notify` tool, the inbox card is written inline (addressed
    // to the target member); this sink DMs that member on their linked Slack/Discord too.
    tm.setMemberNotifier((notice) => { void notifyMember(os, tm, slack, discord, notice); });
    // Agent review requests → chat: when an agent files a credential/skill/host/policy request or proposal
    // for owner/admin review, DM the admin tier (the inbox card is written inline by postReviewCard). The
    // review-side twin of the approval/question DMs — before this a pending request only sat in the inbox.
    tm.setReviewNotifier((notice) => { void notifyReview(os, slack, discord, consoleOrigin, notice); });
    // Session lifecycle → chat: when one of a member's sessions starts waiting / finishes / crashes, DM
    // the run's owner IF they opted into `dm` notifications (default off — the inbox bell already covers
    // it). The complete/waiting/crashed twin of the always-on approval/question DMs above.
    tm.setSessionEventNotifier((notice) => { void notifySessionEvent(os, tm, slack, discord, consoleOrigin, notice); });
    // Session hand-off: when a run is transferred to another member, DM the new owner — they inherit
    // accountability for something they didn't start, so it can't only land in a console view.
    tm.setTransferNotifier((notice) => { void notifySessionTransferred(os, tm, slack, discord, consoleOrigin, notice); });
    const ttyd = launchTtyd(paths.tmuxSocket, ttydPort, paths.connectors);
    console.log(`  [tenant:${rec.slug}] home=${paths.home}  ttyd=:${ttydPort}`);
    return { record: rec, os, tm, autos, apps, slack, discord, telegram, clickup, ttyd, ttydPort, firstLogin: firstLogin ?? undefined };
  }

  /** Build a tenant's accept-link. Default tenant → apex localhost; others → its subdomain. */
  loginUrl(slug: string, token: string): string {
    if (this.isDefault(slug)) return `http://localhost:${this.basePort}/accept?token=${token}`;
    if (this.cfg.baseDomain) return `https://${slug}.${this.cfg.baseDomain}/accept?token=${token}`;
    return `http://${slug}.localhost:${this.basePort}/accept?token=${token}`;
  }

  /**
   * The public origin (`scheme://host[:port]`, no trailing slash) of a tenant's console — the base for
   * deep-links in out-of-band chat DMs, which fire from a background scheduler/gate with no request Host
   * to derive from. Priority: `AGENT_OS_PUBLIC_URL` env / config `publicUrl` (the deployment's REAL
   * external URL, e.g. a Tailscale name) pins the seed tenant's origin; a `baseDomain` gives every other
   * tenant its own subdomain; otherwise a localhost dev fallback (links open only on the box but stay
   * clickable). Unlike `loginUrl`, this prefers the pinned URL for the default tenant so a deployed box
   * whose real host is NOT localhost still emits reachable links.
   */
  consoleOrigin(slug: string): string {
    const pinned = (process.env.AGENT_OS_PUBLIC_URL || this.cfg.publicUrl || '').trim().replace(/\/+$/, '');
    if (this.isDefault(slug)) return pinned || (this.cfg.baseDomain ? `https://${this.cfg.baseDomain}` : `http://localhost:${this.basePort}`);
    if (this.cfg.baseDomain) return `https://${slug}.${this.cfg.baseDomain}`;
    return pinned || `http://${slug}.localhost:${this.basePort}`;
  }
}

/**
 * Deliver one text to a resolved member set over each member's linked Slack/Discord/Telegram account
 * (identity map), best-effort. The single copy of the identity-map DM loop the three notifiers used to
 * inline; returns the delivered-DM count for the caller's audit line. Recipient resolution is NOT done
 * here — callers pass an already-resolved set (see {@link resolveRecipients}) so WHO and HOW-to-reach
 * stay separate concerns.
 *
 * Telegram takes no socket parameter, unlike its two siblings: outbound is stateless (`sendMessage` is a
 * bare POST to `api.telegram.org` with the bot token) so it reads the token off `os.settings` here. That
 * keeps the lane out of all twelve notifier signatures — every push that already reaches Slack/Discord
 * (sign-in links, approvals, questions, tasks, goals, reviews, session events) reaches Telegram too,
 * with no per-notifier threading to forget. A member's Telegram DM only lands if they've started a chat
 * with the bot, so a failure here is normal and silent, exactly like an unreachable Discord DM.
 */
async function deliverDM(slack: Pick<SlackSocket, 'dmUser' | 'userIdForEmail'>, discord: Pick<DiscordSocket, 'dmUser'>, os: AgentOS, recipients: Member[], text: string | ((platform: ChatPlatform) => string), ref?: DmRef): Promise<number> {
  // `text` may be a per-platform builder so a message can carry a masked deep-link, whose syntax differs
  // between Slack mrkdwn (`<url|label>`) and Discord markdown (`[label](url)`). A plain string is sent as-is.
  const render = (platform: ChatPlatform) => (typeof text === 'function' ? text(platform) : text);
  let dms = 0;
  for (const m of recipients) {
    const ids = os.team.externalIdsFor(m.id);
    let slackId = ids.find((i) => i.provider === 'slack')?.externalId;
    const discordId = ids.find((i) => i.provider === 'discord')?.externalId;
    // No linked Slack handle? Discover it from the member's (verified) email via users.lookupByEmail and
    // persist it to the identity map, so this reaches them now AND never needs the lookup again. Slack is
    // the only platform we can auto-link — Discord exposes no email, so an unlinked Discord member stays
    // manual (the "Complete your profile" nudge asks them to link it). Discord has no email fallback.
    if (!slackId && m.email) {
      const found = await slack.userIdForEmail(m.email);
      if (found) {
        os.team.setIdentity(m.id, 'slack', found, 'auto:slack-email');
        os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: 'system', type: 'identity.autolinked', data: { member: m.id, provider: 'slack', externalId: found } });
        slackId = found;
      }
    }
    // `ref` = what this DM is about, recorded against the posted message so a REPLY to it reaches that
    // exact approval/question/task/run. Each platform names the message its own way: Discord's reply
    // arrow, a Slack thread under it, Telegram's swipe-to-reply.
    if (slackId && (await slack.dmUser(slackId, render('slack'), ref)).ok) dms++;
    if (discordId && (await discord.dmUser(discordId, render('discord'), ref)).ok) dms++;
    // A private chat's id IS the user id, so the identity-map handle doubles as the DM target. No-ops
    // when Telegram isn't configured (`telegramBotToken()` empty → `sendMessage` returns an error).
    const telegramId = ids.find((i) => i.provider === 'telegram')?.externalId;
    if (telegramId) {
      const sent = await telegramSend(os.settings.telegramBotToken(), telegramId, render('telegram'));
      if ('ok' in sent) { dms++; recordDmRef(os.db, 'telegram', telegramDmKey(telegramId, sent.id), telegramId, ref); }
    }
  }
  return dms;
}

/**
 * Run `bind` once per (recipient × linked chat account) — the shared loop behind the three DM bindings
 * (`question_dms`, `approval_dms`, `session_dms`), which turn a one-way push into something the human can
 * REPLY to. Always call it AFTER {@link deliverDM}: that's where a member with no linked Slack handle is
 * auto-linked from their email, so binding beforehand skips exactly the people who were just reached for
 * the first time. Pure over the identity map; the caller decides what a binding means.
 */
function bindDmRecipients(os: AgentOS, recipients: Member[], bind: (provider: 'slack' | 'discord' | 'telegram', externalId: string, memberId: string) => void): void {
  for (const m of recipients) {
    for (const i of os.team.externalIdsFor(m.id)) {
      // Telegram belongs here for the same reason it belongs in `deliverDM`: the inbound half already
      // accepts it (`decideApprovalFromChat`/`answerQuestionFromChat`/`continueSessionDm` all take
      // 'telegram', as do the three bind*Dm writers), so leaving it out bound nothing and a Telegram-only
      // member's "approve" reply could never be matched back to the approval it answered.
      if (i.provider === 'slack' || i.provider === 'discord' || i.provider === 'telegram') bind(i.provider, i.externalId, m.id);
    }
  }
}

/**
 * DM a member their own freshly-minted sign-in link, on their linked Slack/Discord/Telegram account —
 * the delivery half of the self-service "email me a link" recovery path (server.ts `POST
 * /api/auth/request-link`). Best-effort; the caller ALSO logs the link to server.log so an owner with
 * box access can always recover even with no chat identity linked — and with NO chat platform connected
 * at all, that log line (or `agent-os login-link <email>` on the box) is the whole recovery path.
 * Returns the delivered-DM count.
 */
export async function notifyLoginLink(os: AgentOS, slack: Pick<SlackSocket, 'dmUser' | 'userIdForEmail'>, discord: Pick<DiscordSocket, 'dmUser'>, member: Member, link: string): Promise<number> {
  const text =
    `🔑 Your Agentric sign-in link (valid 7 days, single use):\n${link}\n` +
    `If you didn't request this, you can ignore it — the link is harmless until it's opened.`;
  const dms = await deliverDM(slack, discord, os, [member], text);
  os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: 'system', type: 'auth.link.notified', data: { member: member.id, dms } });
  return dms;
}

/**
 * DM everyone who can approve a freshly-raised approval, on their linked Slack/Discord account. Best-
 * effort: the approvers set comes from the {@link resolveRecipients} `approvers` audience
 * (`canApprove(role, level)`); `deliverDM` reaches them via the identity map. Off the gate's hot path
 * (the caller fires-and-forgets). Audited once.
 */
export async function notifyApprovers(os: AgentOS, tm: Pick<TerminalManager, 'bindApprovalDm'>, slack: Pick<SlackSocket, 'dmUser' | 'userIdForEmail'>, discord: Pick<DiscordSocket, 'dmUser'>, consoleOrigin: string, notice: ApprovalNotice): Promise<void> {
  // Route to the SAME audience the inbox card uses (approvalAudience): the session owner alone when they
  // can clear this level (an admin self-approving their own run), else the full approver tier — so we
  // stop DMing every admin about every other admin's self-approvable session.
  const approvers = resolveRecipients(os, approvalAudience(os, notice.sessionId, notice.level));
  if (!approvers.length) return;
  // Plain text + backticks render fine in both Slack mrkdwn and Discord markdown (no */** ambiguity).
  const dot = notice.riskClass === 'red' ? '🔴' : '🟡';
  const inbox = consolePage(consoleOrigin, 'inbox');
  // Lead with the decision-brief headline (WHAT the agent wants) when we have it; the capability + terse
  // reason are the secondary "why". Falls back to the old capability-first line for notices without a brief.
  const text = (p: ChatPlatform) =>
    `${dot} ${notice.riskClass.toUpperCase()} approval — ${notice.agent}: ${notice.headline || `\`${notice.capability}\``}` +
    `\n\`${notice.capability}\` (${notice.level})${notice.reason ? ` — ${notice.reason}` : ''}` +
    `\n*Reply "approve" or "deny"* to decide, or open the ${chatLink(p, inbox, 'Agentric Inbox')}.`;
  const dms = await deliverDM(slack, discord, os, approvers, text, { kind: 'approval', id: notice.approvalId, sessionId: notice.sessionId });
  // Bind the approval to each approver's DM channel so they can resolve it by REPLYING "approve"/"deny"
  // to the DM — the reply is matched back to this approval on inbound (TerminalManager.decideApprovalFromChat).
  // AFTER `deliverDM`, deliberately: that's where a member with no linked Slack handle gets auto-linked
  // from their email, so binding first silently skipped exactly those people — DM'd, but their reply
  // unmatched.
  bindDmRecipients(os, approvers, (provider, externalId, memberId) => tm.bindApprovalDm(notice.approvalId, provider, externalId, memberId));
  os.audit.append({ ts: Date.now(), runId: notice.sessionId, tenant: os.tenant, principal: 'system', type: 'approval.notified', data: { capability: notice.capability, level: notice.level, approvers: approvers.length, dms } });
}

/**
 * DM the human a blocking agent question is waiting on, on their linked Slack/Discord account — the
 * question-side twin of {@link notifyApprovers}. Targets the `sessionOwner` audience (the run's `run_as`,
 * else a member who spawned it); if the run has no human owner (a pure automation), falls back to the
 * `admins` audience so the question still reaches someone. Best-effort, off the ask hot path. Audited once.
 */
export async function notifyQuestionAsked(os: AgentOS, tm: Pick<TerminalManager, 'bindQuestionDm'>, slack: Pick<SlackSocket, 'dmUser' | 'userIdForEmail'>, discord: Pick<DiscordSocket, 'dmUser'>, consoleOrigin: string, notice: QuestionNotice): Promise<void> {
  // A question `ask`ed to a SPECIFIC teammate DMs that member; otherwise the run's operator.
  let targets = resolveRecipients(os, notice.to ? { kind: 'member', id: notice.to } : { kind: 'sessionOwner', id: notice.sessionId });
  if (!targets.length) targets = resolveRecipients(os, { kind: 'admins' });
  if (!targets.length) return;
  const inbox = consolePage(consoleOrigin, 'inbox');
  // Choices reach chat as a numbered list. They already render as one-click buttons in the console, but a
  // DM got only the prose — so a four-way decision arrived as an essay to be answered with another essay.
  const choices = notice.options?.length ? renderOptions(notice.options) : '';
  const text = (p: ChatPlatform) =>
    `❓ Agent ${notice.agent} is waiting on your answer:\n${notice.prompt}` +
    (choices ? `\n\n${choices}` : '') +
    `\n\n*Reply to this message to answer*${choices ? ' — just the number is enough' : ''}, or open the ${chatLink(p, inbox, 'Agentric Inbox')}.`;
  const dms = await deliverDM(slack, discord, os, targets, text, { kind: 'question', id: notice.questionId, sessionId: notice.sessionId });
  // Bind the question to each recipient's DM channel so they can answer by REPLYING to the DM (the reply
  // is matched back to this question on inbound — see TerminalManager.answerQuestionFromChat). AFTER
  // `deliverDM` for the auto-link reason described in {@link notifyApprovers}.
  bindDmRecipients(os, targets, (provider, externalId, memberId) => tm.bindQuestionDm(notice.questionId, provider, externalId, memberId));
  os.audit.append({ ts: Date.now(), runId: notice.sessionId, tenant: os.tenant, principal: 'system', type: 'question.notified', data: { agent: notice.agent, targets: targets.length, dms } });
}

/**
 * DM the owner of a task that just passed its due date, on their linked Slack/Discord account — the
 * deadline-side sibling of {@link notifyQuestionAsked}. Targets the task `owner` (the `member` audience);
 * an owner-less (or deleted-owner) task falls back to the `admins` audience so the miss still reaches
 * someone. Best-effort, fired once per task from the scheduler sweep (the once-guard lives in the DB).
 */
export async function notifyTaskOverdue(os: AgentOS, slack: Pick<SlackSocket, 'dmUser' | 'userIdForEmail'>, discord: Pick<DiscordSocket, 'dmUser'>, consoleOrigin: string, task: Task): Promise<void> {
  let targets = task.owner ? resolveRecipients(os, { kind: 'member', id: task.owner }) : [];
  if (!targets.length) targets = resolveRecipients(os, { kind: 'admins' });
  if (!targets.length) return;
  const due = task.dueAt ? new Date(task.dueAt).toISOString().slice(0, 10) : 'its deadline';
  const url = consolePage(consoleOrigin, 'tasks', task.id);
  const text = (p: ChatPlatform) =>
    `⏰ Task overdue — \`${task.title}\` (${task.id}) passed ${due} and is still ${task.status}.` +
    `\nOpen it in the ${chatLink(p, url, 'Agentric console')} to reprioritise, reassign, or extend it.`;
  const dms = await deliverDM(slack, discord, os, targets, text);
  os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: 'system', type: 'task.overdue.notified', data: { id: task.id, targets: targets.length, dms } });
}

/**
 * Split recipients of one kind of routine news by what each chose ({@link NotificationPrefs}.dms). `daily`
 * goes on the audit row as `daily: [member ids]`, which is what the digest reads back (edge/decisions.ts
 * `finishedFor`), so exactly the DMs that were held are the ones it lists.
 */
function byDmChoice(os: AgentOS, members: Member[], kind: DmKind): { now: Member[]; daily: string[] } {
  const when = (m: Member) => os.team.notificationPrefs(m.id).dms[kind];
  return { now: members.filter((m) => when(m) === 'now'), daily: members.filter((m) => when(m) === 'daily').map((m) => m.id) };
}

/** Is `who` a human teammate (a member id) rather than an agent (`agent:<id>`) or nobody? */
function isHumanMember(who: string | undefined): who is string {
  return !!who && !who.startsWith('agent:');
}

/**
 * Map a {@link TaskNotice} to the inbox card it warrants — WHO should hear about it (an {@link Audience}),
 * the card copy, and whether it is worth a DM — or `null` when the change doesn't merit a notification.
 * The routing:
 * - **created / assigned** → the human assignee ("assigned to you"); agent/unassigned tasks notify nobody
 *   (an agent-owned task announces itself by dispatching a session, not a card).
 * - **status → blocked** → the owner, but WHAT it says now depends on who the block is on (see below);
 *   → **done** → the owner ("finished").
 * Actor-suppression (don't notify yourself) is applied by the caller against `notice.by`.
 *
 * `blocked` used to be one undifferentiated "Task blocked — needs you" DM on every park, which ignored the
 * `blockedOn` field entirely and so claimed a person was needed for waits no person could end. Three cases
 * now, and only the first is an ask:
 * - `blockedOn: 'human'` → the ask: card + DM, carrying the agent's reason so "needs you" says what for.
 * - parked behind unfinished dependencies → **nothing**. It is self-clearing (`sweepSettledBlocked`), and a
 *   notification about a machine wait is pure noise on the one human who can't shorten it.
 * - anything else → a card, no DM: a durable record in the Inbox for a park nobody is blocked on, without
 *   interrupting someone's day for it.
 */
function taskCard(n: TaskNotice, unmetDeps: number): { audience: Audience; title: string; event: string; dm: boolean } | null {
  const t = n.task;
  if ((n.kind === 'created' || n.kind === 'assigned') && isHumanMember(t.assignee)) {
    // A proposal isn't work yet: its Inbox review card speaks for it, and the assignee hears on ACCEPT.
    if (t.status === 'proposed') return null;
    return { audience: { kind: 'member', id: t.assignee }, event: n.kind, dm: true, title: n.kind === 'created' ? 'New task assigned to you' : 'Task assigned to you' };
  }
  // Accepting a proposal is the moment it becomes someone's work — the "assigned to you" it held back.
  if (n.kind === 'status' && n.detail === 'proposed→todo' && isHumanMember(t.assignee)) {
    return { audience: { kind: 'member', id: t.assignee }, event: 'assigned', dm: true, title: 'New task assigned to you' };
  }
  if (n.kind === 'status' && isHumanMember(t.owner)) {
    const owner: Audience = { kind: 'member', id: t.owner };
    if (t.status === 'blocked') {
      // Waiting on its own scheduled run: planned, not stuck — nobody is told. When that wait LAPSES (the
      // run was cancelled, or ran and left it open) the plan the owner was counting on fell through: DM.
      if (t.blockedOn === 'scheduled') return null;
      if (n.detail?.startsWith('wait:scheduled→')) return { audience: owner, event: 'blocked', dm: true, title: 'Task blocked — its scheduled run did not finish it' };
      if (t.blockedOn === 'human') return { audience: owner, event: 'blocked', dm: true, title: 'Task blocked — needs you' };
      if (unmetDeps > 0) return null; // waiting on another task: self-clearing, tell nobody
      return { audience: owner, event: 'blocked', dm: false, title: t.blockedOn === 'agent' ? 'Task blocked — waiting on an agent' : 'Task blocked' };
    }
    if (t.status === 'done') return { audience: owner, event: 'done', dm: true, title: 'Task done' };
  }
  return null;
}

/**
 * Wire the Tasks store's single notifier to its three sinks. Exported (rather than inlined in the tenant
 * build) so a test can drive the REAL fan-out — which sink fires for which transition is the behaviour
 * worth pinning, and it is invisible if the wiring only exists inside the registry closure.
 *
 * Order matters only in that the inbox card is written first: it is the durable record a human reads, and
 * the two agent-facing sinks may spawn or interrupt runs.
 */
export function wireTaskNotices(
  os: AgentOS,
  tm: TerminalManager,
  autos: Automations,
  slack: Pick<SlackSocket, 'dmUser' | 'userIdForEmail'>,
  discord: Pick<DiscordSocket, 'dmUser'>,
  consoleOrigin: string,
): void {
  os.tasks.setNotifier((notice) => {
    void notifyTaskEvent(os, tm, slack, discord, consoleOrigin, notice);
    // A proposal decided ANYWHERE (card, board, drag, the agent withdrawing it) closes its Inbox card.
    if (notice.kind === 'status' && notice.detail?.startsWith('proposed→')) tm.syncTaskProposalCards(notice.task.id);
    // A block resolved ANYWHERE (a DM reply, the card's buttons, the board, the settled-deps sweep, the
    // agent itself) closes its "needs you" card — otherwise the Inbox keeps asking for work already done.
    if (notice.kind === 'status') tm.syncTaskBlockedCards(notice.task.id);
    // …and a block a HUMAN resolved settles the question its run asked alongside it, so "needs your
    // input" doesn't outlive "task blocked" for the same decision. An agent leaving its own block is not
    // an answer to its own question.
    if (notice.kind === 'status' && notice.detail?.startsWith('blocked→') && !notice.by.startsWith('agent:')) {
      tm.resolveTaskQuestions(notice.task.id, notice.by, notice.note);
    }
    if (notice.kind === 'status' && (notice.task.status === 'done' || notice.task.status === 'cancelled')) tm.settleQuestionsForClosedTask(notice.task.id, notice.by);
    // Async poke-back: a delegate that closed a `poke_on_done` hand-off wakes the CALLER agent with the
    // outcome, so a fire-and-forget delegation never has to poll.
    maybePokeCaller(autos, os, notice);
    // A HOLD/cancel has to reach the agent DOING the work, not just the task row.
    maybeHoldDelegate(tm, os, notice);
  });
}

/**
 * Task lifecycle → Inbox. Writes an audience-addressed inbox card for the human a task change concerns
 * (assignee/owner) and DMs them on their linked chat account. The card is written SYNCHRONOUSLY (before
 * the awaited DM) so it's durable even if the process exits right after; the DM is best-effort. Skips
 * entirely when the change warrants no card or the only recipient is the actor who made it.
 */
export async function notifyTaskEvent(os: AgentOS, tm: Pick<TerminalManager, 'postTaskCard' | 'bindTaskDm' | 'taskAsk'>, slack: Pick<SlackSocket, 'dmUser' | 'userIdForEmail'>, discord: Pick<DiscordSocket, 'dmUser'>, consoleOrigin: string, notice: TaskNotice): Promise<void> {
  const t = notice.task;
  const blocking = notice.kind === 'status' && t.status === 'blocked';
  const card = taskCard(notice, blocking ? os.tasks.unmetDeps(t.id).length : 0);
  if (!card) return;
  // Resolve the receiver, then drop the actor themselves — nobody needs a card for their own action.
  const recipients = resolveRecipients(os, card.audience).filter((m) => m.id !== notice.by);
  if (!recipients.length) return;
  const agentLabel = t.assignee?.startsWith('agent:') ? t.assignee.slice('agent:'.length) : 'tasks';
  // The WHY, for a block — and for a block ON A HUMAN, the actual ASK. Prefer the question the run put to
  // a person (`ask_human`, which carries the decision AND its one-click choices) over the agent's last
  // comment, which is a progress log written for the task's event trail. v0.444.0 shipped the comment and
  // the first live block proved it wrong: the comment ended "Unblock by answering the Inbox question",
  // about a question the run's end had just cancelled.
  const ask = blocking && t.blockedOn === 'human' ? tm.taskAsk(t.id) : undefined;
  const reason = blocking ? (ask?.prompt ?? os.tasks.lastComment(t.id)) : undefined;
  requestMetrics.phase('task:notify.card', () =>
    tm.postTaskCard({ taskId: t.id, agent: agentLabel, title: card.title, body: t.title, audience: card.audience, event: card.event, reason, options: ask?.options }));
  if (!card.dm) {
    os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: 'system', type: 'task.notified', data: { id: t.id, event: card.event, recipients: recipients.length, dms: 0, quiet: true } });
    return;
  }
  // "Task done" is news, not an ask: by default it waits for the daily digest. Everything else here is
  // someone's work arriving or stopping, and goes out now.
  const split = card.event === 'done' ? byDmChoice(os, recipients, 'taskDone') : { now: recipients, daily: [] };
  // Deep-link straight to the task's permalink (`#/tasks/<id>`), so the DM is one tap from the board.
  const url = consolePage(consoleOrigin, 'tasks', t.id);
  const isAsk = blocking && t.blockedOn === 'human';
  const choices = ask?.options?.length ? renderOptions(ask.options) : '';
  const text = (p: ChatPlatform) =>
    `${isAsk ? '🚧' : '📋'} ${card.title} — \`${t.title}\` (${t.id}).` +
    (reason ? `\n${clipReason(reason, choices ? 700 : 500)}` : '') +
    (choices ? `\n\n${choices}` : '') +
    (isAsk
      ? `\n\n*Reply to this message to unblock it* — ${choices ? 'just the number, or your own words' : 'your reply'} is filed as a comment and the task goes back on the board. Or open it in the ${chatLink(p, url, 'Agentric console')}.`
      : `\nOpen it in the ${chatLink(p, url, 'Agentric console')}.`);
  const dms = split.now.length ? await deliverDM(slack, discord, os, split.now, text, { kind: 'task', id: t.id }) : 0;
  // Bind the task to each recipient's DM so their reply UNBLOCKS it (see TerminalManager.unblockTaskFromChat).
  // Only for a human-blocked task: that is the one case where a reply has an unambiguous meaning. AFTER
  // `deliverDM`, for the same auto-link reason as the question/approval binds.
  if (isAsk) bindDmRecipients(os, recipients, (provider, externalId, memberId) => tm.bindTaskDm(t.id, provider, externalId, memberId));
  os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: 'system', type: 'task.notified', data: { id: t.id, event: card.event, recipients: recipients.length, dms, ...(split.daily.length ? { daily: split.daily } : {}) } });
}

/** An ask (or a task comment) is written for the console, not for a DM — clip it so one verbose note
 *  doesn't become a wall of text in someone's chat. The full text is on the card and the task itself.
 *  Cuts on a PARAGRAPH break where there is one in the last third, else a sentence end, else a word — the
 *  first live block clipped mid-list ("…2 live candidates on prod (whatsapp-bot, …"), which reads as
 *  truncation damage rather than a summary. */
function clipReason(text: string, max = 500): string {
  const body = text.trim();
  if (body.length <= max) return body;
  const head = body.slice(0, max);
  const floor = Math.floor(max * 0.66);
  const para = head.lastIndexOf('\n\n');
  if (para >= floor) return head.slice(0, para).trimEnd() + '\n\n…';
  const sentence = Math.max(head.lastIndexOf('. '), head.lastIndexOf('.\n'));
  if (sentence >= floor) return head.slice(0, sentence + 1) + ' …';
  return head.replace(/\s+\S*$/, '') + ' …';
}

/**
 * Goal lifecycle → Inbox. The strategic twin of {@link notifyTaskEvent}: writes an audience-addressed card
 * for the human a goal change concerns and DMs them.
 *
 * Only two kinds are routed, and both are things a human must ACT on:
 * - **ready** → the goal's every linked task finished, so its owner (else the admin tier, since an
 *   unowned goal still needs closing) is asked to sign it off or plan the gap. This is the notice that
 *   makes derived completion real — without it a finished goal just sits `active` forever.
 * - **status → achieved | abandoned** → the owner, so a close someone else performed doesn't go unseen.
 *
 * `created`/`proposed` are deliberately silent here: a goal an admin just typed needs no card back, and
 * the agent `goal_propose` route already posts its own review card inline.
 */
async function notifyGoalEvent(os: AgentOS, tm: Pick<TerminalManager, 'postGoalCard'>, slack: Pick<SlackSocket, 'dmUser' | 'userIdForEmail'>, discord: Pick<DiscordSocket, 'dmUser'>, consoleOrigin: string, notice: GoalNotice): Promise<void> {
  const g = notice.goal;
  const owned: Audience = isHumanMember(g.owner) ? { kind: 'member', id: g.owner } : { kind: 'admins' };
  let card: { audience: Audience; title: string; line: string; type: 'goal.ready' | 'goal.proposed' } | null = null;
  if (notice.kind === 'ready') {
    // A task the board clean-up archived is off the board, not done, so it must not read as a finished goal.
    const { done, archived } = os.goals.progress(g.id);
    card = archived
      ? { audience: owned, type: 'goal.ready', title: 'Goal has no work left',
          line: `🎯 **${g.title}** has no open tasks: ${done} done, ${archived} archived unfinished. Close it, or plan what's still missing.` }
      : { audience: owned, type: 'goal.ready', title: 'Goal complete — ready to close',
          line: `🎯 Every task under **${g.title}** is done. Close it out (or plan what's still missing).` };
  } else if (notice.kind === 'status' && isHumanMember(g.owner) && (g.status === 'achieved' || g.status === 'abandoned')) {
    card = {
      audience: { kind: 'member', id: g.owner }, type: 'goal.proposed',
      title: g.status === 'achieved' ? 'Goal achieved' : 'Goal abandoned',
      line: `🎯 Goal **${g.title}** was marked ${g.status}.`,
    };
  }
  if (!card) return;
  const recipients = resolveRecipients(os, card.audience).filter((m) => m.id !== notice.by);
  if (!recipients.length) return;
  tm.postGoalCard({ goalId: g.id, agent: 'goals', title: card.title, body: g.target ? `${g.title} — target: ${g.target}` : g.title, audience: card.audience, type: card.type });
  const url = consolePage(consoleOrigin, 'goals', g.id);
  const text = (p: ChatPlatform) => `${card!.line}\nOpen it in the ${chatLink(p, url, 'Agentric console')}.`;
  const dms = await deliverDM(slack, discord, os, recipients, text);
  os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: 'system', type: 'goal.notified', data: { id: g.id, kind: notice.kind, status: g.status, recipients: recipients.length, dms } });
}

/**
 * Park the RUN, not just the row. A task moved to `blocked`/`cancelled` by anyone other than the agent
 * executing it (a manager calling HOLD, a human hitting stop) has to reach the live dispatched session —
 * otherwise the row reads "blocked" while the agent keeps building. Delivered into the pane by the same
 * send-keys channel a thread follow-up uses; a dead/finished run is simply skipped.
 */
function maybeHoldDelegate(tm: TerminalManager, os: AgentOS, notice: TaskNotice): void {
  if (notice.kind !== 'status') return;
  const t = notice.task;
  if (t.status !== 'blocked' && t.status !== 'cancelled') return;
  if (notice.detail?.startsWith('wait:')) return;      // a change of wait, not a park: nothing to interrupt
  if (!t.lastSessionId) return;
  if (!tm.reachable(t.lastSessionId)) return;         // nothing running to interrupt (the PANE, not the row)
  // A headless task with criteria runs under `/goal`, whose evaluator re-prompts at every stop until the
  // condition holds — which a parked task never will. End the goal whoever parked it (the agent itself
  // included). The prompt's stand-down clause covers the same ground from the evaluator's side.
  const underGoal = !!t.criteria && t.mode !== 'interactive';
  if (notice.by === t.assignee) {                     // the delegate parked itself — it already knows
    if (underGoal) tm.clearSessionGoal(t.lastSessionId, notice.by);
    return;
  }
  if (underGoal) tm.clearSessionGoal(t.lastSessionId, notice.by);
  const note = os.tasks.latestNote(t.id) || '(no reason given)';
  const who = notice.by.startsWith('agent:') ? notice.by.slice('agent:'.length) : (os.team.getMember(notice.by)?.name ?? 'a teammate');
  const verb = t.status === 'cancelled' ? 'CANCELLED' : 'put on HOLD';
  const ok = tm.deliverToResident(t.lastSessionId,
    `⛔ ${who} ${verb} the task you are working (${t.id}). Reason: ${note} — stop what you are doing, do not deploy or publish anything, and confirm you have stood down.`);
  os.audit.append({
    ts: Date.now(), runId: t.lastSessionId, tenant: os.tenant,
    principal: notice.by.startsWith('agent:') ? notice.by : `member:${notice.by}`,
    type: 'task.hold.delivered', data: { task: t.id, status: t.status, delivered: ok },
  });
}

/**
 * Async poke-back. When a delegate closes a `poke_on_done` hand-off — the task reaches a terminal-for-now
 * state (done, or blocked and handed back) — resume the CALLER agent's transcript with the outcome, so a
 * fire-and-forget delegation wakes the caller instead of making it poll. No-op unless the task carries a
 * caller + its pinned claude id (only agent→agent hand-offs with poke opted in do). The delegate (assignee)
 * is the actor, so `maybePokeCaller` never wakes the caller for its own edits.
 *
 * This is a PRODUCER, nothing more: it hands the message to {@link Automations.pokeCaller} → the wake
 * queue (`edge/wakeups.ts`), which owns the destination — the caller's own pane, another live pane of that
 * agent, or a `--resume` — and retries anything it cannot deliver. Deciding that here is what produced
 * four lane-choice bugs; don't reintroduce a liveness check on this side.
 */
function maybePokeCaller(autos: Automations, os: AgentOS, notice: TaskNotice): void {
  if (notice.kind !== 'status') return;
  const t = notice.task;
  if (!t.pokeOnDone || !t.callerAgent || !t.callerClaudeId) return;
  if (t.status !== 'done' && t.status !== 'blocked') return;
  // The delegate is USUALLY the actor — but not always: a caller that parks or closes its own hand-off
  // (a manager blocking work it just delegated) would otherwise wake ITSELF with news it authored. 14 of
  // these self-pokes across the fleet in 30 days, each one a spurious session. The actor decides.
  if (notice.by === t.callerAgent) return;
  // A delegate blocked on a HUMAN decision has nothing for the caller AGENT to do. The owner is already
  // told (taskCard → "Task blocked — needs you" + DM), so waking the caller on top of that only spends a
  // resumed run restating the block. Measured twice on northwind 2026-08-17: `tsk_f81b27d7` ("blocked on
  // human approval for the merge") woke prod-monitor, which answered "Leaving this blocked — I am not
  // merging it and neither should any agent"; `tsk_5aa0fd20` ("no deletions without founder sign-off")
  // woke agent-author identically. `agent`/`external` still wake the caller — there it can re-scope, route
  // around, or chase the blocker — and an UNSTATED blocker keeps the old behaviour, so this only ever
  // narrows on an explicit declaration.
  if (t.status === 'blocked' && (t.blockedOn === 'human' || t.blockedOn === 'scheduled')) {
    // `scheduled`: the delegate has the work in hand — a run of its own is due to finish it, and the
    // completion poke comes then. Waking the caller now would hand back work nobody needs to touch.
    os.audit.append({
      ts: Date.now(), runId: '-', tenant: os.tenant, principal: 'system', type: 'agent.poke.skipped',
      data: { caller: t.callerAgent, source: t.id, reason: t.blockedOn === 'scheduled' ? 'scheduled' : 'blocked-on-human', owner: t.owner ?? null },
    });
    return;
  }
  const delegate = t.assignee?.startsWith('agent:') ? t.assignee.slice('agent:'.length) : (t.assignee ?? 'the delegate');
  const note = os.tasks.latestNote(t.id) || '(no note left)';
  const goal = t.criteria ? ` — goal "${t.criteria}"` : '';
  const message = t.status === 'done'
    ? `✅ Really done: ${delegate} finished the task you handed off (${t.id}: "${t.title}")${goal}.\n\n` +
      `Result: ${note}\n\nPick your own work back up from here.`
    : `⛔ Handed back: ${delegate} is BLOCKED on the task you handed off (${t.id}: "${t.title}")${goal}.\n\n` +
      `Why: ${note}\n\nDecide how to proceed — unblock it, re-scope it, or take it on yourself.`;
  const verb = t.status === 'done' ? 'done' : 'blocked';
  const shortTitle = t.title.length > 48 ? `${t.title.slice(0, 47)}…` : t.title;
  const title = `Poke ← ${delegate} ${verb}: ${shortTitle}`;
  // The `kind` is what the queue prices the wake-up by: a completion injects into a live caller but never
  // resurrects a cold one (nobody is stuck, and the result is durable in the task); a hand-back does, since
  // the caller is the only one who can move it. See the "Not every wake-up is worth a claude" note in
  // `edge/wakeups.ts` for the measurement that drew the line.
  const kind = t.status === 'done' ? WAKE_KIND_DONE : 'poke-blocked';
  autos.pokeCaller({ callerAgent: t.callerAgent, callerClaudeId: t.callerClaudeId, runAs: t.owner, message, source: t.id, title, kind });
}

/**
 * DM the admins about a proactive insight alert (the Inbox card is posted separately by the tick). The
 * intelligence layer coming to the human — a struggling agent, a capability that keeps getting rejected.
 */
/** The daily Decisions digest DM (src/edge/decisions.ts) — one member, through the shared deliverDM path. */
export function deliverDecisionsDM(os: AgentOS, slack: Pick<SlackSocket, 'dmUser' | 'userIdForEmail'>, discord: Pick<DiscordSocket, 'dmUser'>, member: Member, text: (platform: ChatPlatform) => string): Promise<number> {
  return deliverDM(slack, discord, os, [member], text);
}

export async function notifyInsightAlert(os: AgentOS, slack: Pick<SlackSocket, 'dmUser' | 'userIdForEmail'>, discord: Pick<DiscordSocket, 'dmUser'>, consoleOrigin: string, alert: InsightAlert): Promise<void> {
  const recipients = byDmChoice(os, resolveRecipients(os, { kind: 'admins' }), 'alerts').now;
  if (!recipients.length) return;
  const url = consolePage(consoleOrigin, 'insights');
  const icon = alert.severity === 'high' ? '🚨' : '⚠️';
  const text = (p: ChatPlatform) => `${icon} ${alert.title}\n${alert.body}\nOpen ${chatLink(p, url, 'Insights')}.`;
  const dms = await deliverDM(slack, discord, os, recipients, text);
  os.audit.append({ ts: Date.now(), runId: '-', tenant: os.tenant, principal: 'system', type: 'insights.alert.notified', data: { key: alert.key, recipients: recipients.length, dms } });
}

/**
 * DM the one teammate an agent deliberately notified via the `notify` tool. The inbox card is already
 * written (addressed to that member) by {@link TerminalManager.notifyMember}; this is the out-of-band
 * push to their linked Slack/Discord. Single named recipient — never a broadcast. Best-effort, audited.
 */
export async function notifyMember(os: AgentOS, tm: Pick<TerminalManager, 'bindSessionDm'>, slack: Pick<SlackSocket, 'dmUser' | 'userIdForEmail'>, discord: Pick<DiscordSocket, 'dmUser'>, notice: MemberNotice): Promise<void> {
  const targets = resolveRecipients(os, { kind: 'member', id: notice.to });
  if (!targets.length) return;
  const bell = notice.important ? '❗' : '📨';
  const text = `${bell} Message from agent ${notice.agent}:\n${notice.message}\n_Reply here to answer ${notice.agent}_, or open the Agentric console → Inbox.`;
  const dms = await deliverDM(slack, discord, os, targets, text, { kind: 'session', sessionId: notice.sessionId });
  // Bind the run to this DM so a reply reaches the AGENT rather than the router (see
  // Automations.continueSessionDm) — the reason the message above can promise "reply here".
  bindDmRecipients(os, targets, (provider, externalId, memberId) => tm.bindSessionDm(notice.sessionId, provider, externalId, memberId));
  os.audit.append({ ts: Date.now(), runId: notice.sessionId, tenant: os.tenant, principal: 'system', type: 'member.notified', data: { to: notice.to, important: notice.important, dms } });
}

/** Per-{@link ReviewNotice} DM presentation: the icon + the console page the review lands on. All the
 *  cards live in the Inbox, but each has a natural home in Settings where the human acts on it (grant a
 *  secret, publish a skill/host, approve a policy change), so the deep-link points there. */
const REVIEW_PRESENTATION: Record<ReviewNotice['kind'], { icon: string; page: string }> = {
  'secret.request': { icon: '🔑', page: 'settings/secrets' },
  'skill.proposed': { icon: '🧩', page: 'skills' },
  'skill.request': { icon: '🧩', page: 'skills' },
  'host.proposed': { icon: '🌐', page: 'connectors' },
  'policy.proposal': { icon: '🛡️', page: 'settings/policy' },
  'automation.proposed': { icon: '⚡', page: 'automations' },
  'agent.update.proposed': { icon: '✏️', page: 'agents' },
  'goal.update.proposed': { icon: '🎯', page: 'goals' },
  'connection.request': { icon: '🔌', page: 'connectors' },
  // Not a request either — the OS reporting that a connection it depends on has lapsed.
  'connection.expired': { icon: '🔌', page: 'connectors' },
  // Not an agent's request at all — the OS itself reporting on its own version (see edge/update-watch.ts).
  'task.proposal.urgent': { icon: '⏰', page: 'tasks' },
  'system.update': { icon: '⬆️', page: 'settings/updates' },
};

/**
 * DM the owner/admin tier about an agent's request/proposal awaiting review (a credential, skill, host, or
 * policy change) — the review-side twin of {@link notifyApprovers}/{@link notifyMember}. The inbox card is
 * already written (addressed to `admins`) by {@link TerminalManager.postReviewCard}; this is the out-of-band
 * push so a pending request reaches a human instead of only sitting in the inbox until someone opens
 * Settings. Targets the notice's own `audience` (a personal connection request → the run's member) and
 * falls back to the `admins` tier via {@link resolveRecipients}. Best-effort, audited once.
 */
export async function notifyReview(os: AgentOS, slack: Pick<SlackSocket, 'dmUser' | 'userIdForEmail'>, discord: Pick<DiscordSocket, 'dmUser'>, consoleOrigin: string, notice: ReviewNotice): Promise<void> {
  // Someone who chose `daily` finds it in the digest, which lists open reviews; with the digest off there
  // is no other push, so it still goes out now.
  const everyone = resolveRecipients(os, notice.audience ?? { kind: 'admins' });
  const recipients = os.settings.decisionsDigestEnabled() ? byDmChoice(os, everyone, 'reviews').now : everyone;
  if (!recipients.length) return;
  const { icon, page } = REVIEW_PRESENTATION[notice.kind];
  // A notice about ONE named object carries its own deep-link (an `agent.update.proposed` → that agent's
  // settings page). Otherwise fall back to the kind's page, where the reviewer finds the card in a list.
  const url = notice.link ? consolePage(consoleOrigin, notice.link.page, notice.link.detail) : consolePage(consoleOrigin, page);
  const label = notice.link?.label ?? 'Agentric console';
  const lead = notice.link?.label ? 'Review it on' : 'Review it in the';
  const text = (p: ChatPlatform) =>
    // An OS-raised notice has no agent behind it — "(agent system)" would be noise, so drop the byline.
    `${icon} ${notice.title}${notice.agent && notice.agent !== 'system' ? ` (agent ${notice.agent})` : ''}` +
    (notice.summary && notice.summary !== notice.title ? `\n${notice.summary}` : '') +
    `\n${lead} ${chatLink(p, url, label)}.`;
  const dms = await deliverDM(slack, discord, os, recipients, text);
  os.audit.append({ ts: Date.now(), runId: notice.sessionId, tenant: os.tenant, principal: 'system', type: 'review.notified', data: { kind: notice.kind, agent: notice.agent, recipients: recipients.length, dms } });
}

/**
 * DM the owner of a session that just changed state (started waiting / finished / crashed), on their
 * linked Slack/Discord — the lifecycle twin of {@link notifyMember}. Two tiers by kind:
 * - **started / waiting / completed** are routine beats: owner-only and OPT-IN per kind (`dms.started` /
 *   `.waiting` / `.finished`), since the console already shows them and DMing every finish would flood.
 * - **crashed** is a FAILURE signal, so it's always-on and escalates — like an unanswered question. The
 *   owner hears it whatever their DM choices, and a run with NO human owner (a pure automation/task)
 *   falls back to the `admins` tier, so an unattended agent that dies at 3am still reaches a person
 *   instead of failing silently (the largest silent class before this).
 * Best-effort, audited.
 */
export async function notifySessionEvent(os: AgentOS, tm: Pick<TerminalManager, 'bindSessionDm'>, slack: Pick<SlackSocket, 'dmUser' | 'userIdForEmail'>, discord: Pick<DiscordSocket, 'dmUser'>, consoleOrigin: string, notice: SessionEventNotice): Promise<void> {
  const owner = resolveRecipients(os, { kind: 'sessionOwner', id: notice.sessionId });
  const split = notice.kind === 'crashed'
    ? { now: owner.length ? owner : resolveRecipients(os, { kind: 'admins' }), daily: [] }
    : byDmChoice(os, owner, notice.kind === 'completed' ? 'finished' : notice.kind);
  const targets = split.now;
  if (split.daily.length) {
    os.audit.append({ ts: Date.now(), runId: notice.sessionId, tenant: os.tenant, principal: 'system', type: 'session.event.notified', data: { kind: notice.kind, agent: notice.agent, targets: 0, dms: 0, daily: split.daily } });
  }
  if (!targets.length) return;
  const icon = notice.kind === 'waiting' ? '🔔' : notice.kind === 'crashed' ? '💥' : notice.kind === 'started' ? '🚀' : '✅';
  const url = consolePage(consoleOrigin, 'sessions');
  const text = (p: ChatPlatform) => `${icon} ${notice.title}\n${notice.message}\n_Reply here to pick it back up with ${notice.agent}_, or open it in the ${chatLink(p, url, 'Agentric console')}.`;
  const dms = await deliverDM(slack, discord, os, targets, text, { kind: 'session', sessionId: notice.sessionId });
  // Bind the run to this DM so a reply resumes THAT conversation — "it crashed" / "it finished" is exactly
  // the moment a human wants to say "retry it" or "now do the other half" (see Automations.continueSessionDm).
  bindDmRecipients(os, targets, (provider, externalId, memberId) => tm.bindSessionDm(notice.sessionId, provider, externalId, memberId));
  os.audit.append({ ts: Date.now(), runId: notice.sessionId, tenant: os.tenant, principal: 'system', type: 'session.event.notified', data: { kind: notice.kind, agent: notice.agent, targets: targets.length, dms } });
}

/**
 * DM the member a session was just handed off to. Always-on (unlike the routine session-event beats,
 * which follow the DM choices): a transfer is one person deliberately making another accountable for a
 * run, so it's an ask, not a lifecycle notification. Single named recipient — never a broadcast; the
 * previous owner isn't notified (they performed or authorised the hand-off). The DM is bound to the
 * session so the new owner can reply straight into the conversation they just inherited. Best-effort,
 * audited.
 */
export async function notifySessionTransferred(os: AgentOS, tm: Pick<TerminalManager, 'bindSessionDm'>, slack: Pick<SlackSocket, 'dmUser' | 'userIdForEmail'>, discord: Pick<DiscordSocket, 'dmUser'>, consoleOrigin: string, notice: TransferNotice): Promise<void> {
  const targets = resolveRecipients(os, { kind: 'member', id: notice.to });
  if (!targets.length) return;
  const what = notice.title ? `“${notice.title}” (${notice.agent})` : `a ${notice.agent} session`;
  const url = consolePage(consoleOrigin, 'sessions', notice.sessionId);
  const text = (p: ChatPlatform) => `🤝 ${notice.byName} handed you ${what} — you're now the owner.
_Reply here to pick it up with ${notice.agent}_, or open it in the ${chatLink(p, url, 'Agentric console')}.`;
  const dms = await deliverDM(slack, discord, os, targets, text, { kind: 'session', sessionId: notice.sessionId });
  bindDmRecipients(os, targets, (provider, externalId, memberId) => tm.bindSessionDm(notice.sessionId, provider, externalId, memberId));
  os.audit.append({ ts: Date.now(), runId: notice.sessionId, tenant: os.tenant, principal: 'system', type: 'session.transfer.notified', data: { to: notice.to, agent: notice.agent, dms } });
}

/**
 * Launch a ttyd bound to one tenant's tmux socket on `ttydPort`.
 *
 * Two refusals up front, both learned from a live box that accumulated **86 orphaned ttyd burning 1604%
 * CPU** (load 92 on 12 cores, everything the fleet did came back seconds late):
 *
 *  - **An unusable port.** A test harness follows the documented recipe and passes port `0` for an
 *    ephemeral port; `TenantRegistry` derives `basePort + 1`, so ttyd was handed **`-p 1`** — privileged,
 *    never bindable — and spun retrying forever instead of exiting. A port it cannot bind is not a
 *    degraded browser terminal, it is a busy-loop, so don't start one.
 *  - **`AOS_NO_TTYD=1`.** An in-process test never wants a browser terminal; make saying so one env var
 *    rather than a teardown everybody forgets.
 *
 * And the child is killed when THIS process exits. `TenantRegistry.stopAll()` already does that on a
 * graceful shutdown, but it is only wired into `startServer` — a harness that builds a registry directly
 * (or calls `process.exit`) skipped it, and ttyd outlived the run and even its `rm -rf`'d scratch home.
 */
export function launchTtyd(tmuxSocket: string, ttydPort: number, sessionDir: string): ChildProcess | null {
  if (process.env.AOS_NO_TTYD === '1') return null;
  if (!Number.isInteger(ttydPort) || ttydPort < 1024 || ttydPort > 65535) {
    console.log(`  (ttyd not started — :${ttydPort} is not a bindable port; browser terminal disabled)`);
    return null;
  }
  try {
    const attach = path.resolve(__dirname, '../terminal/attach.sh');
    const child = spawn(
      'ttyd',
      ['-p', String(ttydPort), '-i', '127.0.0.1', '-b', '/terminal', '-a', '-W',
       // Keep the WS alive through idle proxies (nginx/the app proxy) and auto-reattach after a blip:
       // the tmux session persists, so on reconnect ttyd re-attaches to the live session (the backend
       // even resumes claude in-place — see terminal.ts). Leaving disableReconnect on meant a single
       // dropped socket (laptop sleep, network hiccup, CPU starvation) blanked the terminal until a full
       // page reload, which reads as "the session got killed" even though the agent is still running.
       '-P', '30', '-t', 'disableReconnect=false', '-t', 'disableLeaveAlert=true', '-t', 'fontSize=14',
       // Pass-through xterm.js option: while claude has mouse events active (we keep the wheel for
       // in-app scroll via CLAUDE_CODE_DISABLE_MOUSE_CLICKS), xterm.js disables selection unless the
       // user holds the force-selection modifier — on macOS that's Option, and ONLY when this option
       // is on. Without it there's no way to select text on a Mac, so copy is impossible. ttyd forwards
       // any unknown -t key onto terminal.options[key], so this reaches xterm.js directly.
       '-t', 'macOptionClickForcesSelection=true',
       'bash', attach, tmuxSocket],
      { stdio: 'ignore', env: { ...process.env, AOS_SESSION_DIR: sessionDir } },
    );
    child.on('error', () => console.log('  (ttyd failed to start — browser terminal disabled)'));
    // Last-resort teardown: never let a ttyd outlive the process that owns it, whatever path exits.
    const reap = () => { try { child.kill(); } catch { /* already gone */ } };
    process.once('exit', reap);
    child.once('exit', () => process.removeListener('exit', reap)); // don't leak a listener per relaunch
    return child;
  } catch {
    return null;
  }
}
