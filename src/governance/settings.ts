/**
 * Workspace settings — instance-wide config that lives in the per-workspace DB.
 *
 * The headline setting is the **Company context**: one shared markdown document (voice, facts,
 * conventions, links — and, if you like, how this workspace uses memory) that every claude-code
 * agent inherits, injected at session launch via `claude --append-system-prompt-file`. Editing it
 * once beats duplicating the same prose across every agent's CLAUDE.md.
 *
 * Backed by a key→value `settings` table (same constructor-takes-Db pattern as the other stores),
 * so adding more instance-level settings later is just another key.
 */
import { TwoFactorPolicy, DEFAULT_TWO_FACTOR_POLICY, sanitizeTwoFactorPolicy } from './mfa';
import { Db } from '../state/db';
import { ChatContinuityConfig, sanitizeChatContinuity } from '../edge/chat-continuity';
import { AgentProposalTrust, Branding, RetroConfig, sanitizeRetroConfig, EnrichPattern, GithubInstallationRecord, MemoryConfig, Recommendation, RouterConfig, RuntimeTuning, sanitizeAgentProposalTrust, sanitizeBranding, sanitizeGithubInstallation, sanitizeRuntimeTuning } from '../types';

const COMPANY_KEY = 'company_md';
const REVIEW_KEY = 'code_review_md'; // the fleet-wide code-review policy (how agents review a diff/PR)
const COMPOSIO_KEY = 'composio_api_key';
const COMPOSIO_WEBHOOK_KEY = 'composio_webhook_secret';
const ANTHROPIC_KEY_KEY = 'anthropic_api_key'; // first-party Claude key for the Cockpit ask tier + router tie-break
const ANTHROPIC_MODEL_KEY = 'anthropic_model'; // which Claude model the direct-API path uses (default Haiku)
const DEFAULT_ANTHROPIC_MODEL = 'claude-haiku-4-5'; // kept in sync with src/edge/llm.ts DEFAULT_ANTHROPIC_MODEL
const SLACK_APP_TOKEN_KEY = 'slack_app_token'; // xapp-… (Socket Mode, connections:write)
const SLACK_BOT_TOKEN_KEY = 'slack_bot_token'; // xoxb-… (chat.postMessage, users.info)
const DISCORD_BOT_TOKEN_KEY = 'discord_bot_token'; // Bot … (Gateway connect + post messages)
const TELEGRAM_BOT_TOKEN_KEY = 'telegram_bot_token';
const TELEGRAM_AGENT_BOTS_KEY = 'telegram_agent_bots'; // JSON array of vault keys, each holding one more bot's token // <botid>:<hash> from @BotFather (long-poll + post messages)
const CLICKUP_TOKEN_KEY = 'clickup_api_token'; // pk_… (read task comments + post replies)
const CLICKUP_WEBHOOK_KEY = 'clickup_webhook_secret'; // the ?key= that authenticates the inbound ClickUp Automation POST
const GITHUB_CLIENT_ID_KEY = 'github_client_id'; // the company GitHub App / OAuth App client id (per-member OAuth)
const GITHUB_APP_SLUG_KEY = 'github_app_slug'; // the created App's slug (from the manifest flow) → the Install-on-repos link
const GITHUB_APP_ID_KEY = 'github_app_id'; // the GitHub App's numeric App ID (for the company-bot installation-token minter)
const GITHUB_INSTALLATION_ID_KEY = 'github_installation_id'; // the App installation to mint bot tokens against (auto-resolved)
const GITHUB_INSTALLATIONS_KEY = 'github_installations'; // every org/user the App is installed on (the multi-org registry)
const IMAGE_OPENROUTER_KEY = 'image_openrouter_key'; // OpenRouter Unified Image API key (default backend)
const IMAGE_ATLAS_KEY = 'image_atlas_key'; // Atlas Cloud key (alt backend; covers video later)
const IMAGE_MODEL_KEY = 'image_default_model'; // workspace default image model id (backend-specific); '' = adapter default
const VIDEO_FAL_KEY = 'video_fal_key'; // fal.ai key (default video backend; queue API)
const VIDEO_MODEL_KEY = 'video_default_model'; // workspace default video model id (backend-specific); '' = adapter default
const MEMORY_KEY = 'memory_config'; // the live memory backend (JSON MemoryConfig; overrides the file default)
const MEMORY_SWITCH_KEY = 'memory_backend_switched_at'; // ts the active external backend became active — the stable orphan horizon for migration
const RUNTIME_DEFAULTS_KEY = 'runtime_defaults'; // workspace-wide model/effort/permission fallback (JSON RuntimeTuning)
const SUBAGENT_DEFAULT_KEY = 'subagent_default'; // fleet-wide sub-agent posture: 'all' (default) | 'none'
const SESSION_METRICS_KEY = 'session_metrics'; // sessions-list money column: 'cost' | 'tokens' | 'both'
const AUDIT_RETENTION_KEY = 'audit_retention_days'; // days of audit_events MIRROR to keep (0 = keep all)
/** Default mirror window. Covers every read window the product has (longest: Insights' 30 days) with margin. */
export const AUDIT_RETENTION_DEFAULT_DAYS = 90;
const RETRO_CONFIG_KEY = 'retro_config'; // nightly self-retros (JSON RetroConfig, docs/retro-plan.md)
const AGENT_PROPOSAL_TRUST_KEY = 'agent_proposal_trust'; // cross-agent edit tiers keyed on proposer maturity (JSON AgentProposalTrust)

/** What the sessions list shows in its money column: dollar cost, token total, or both. */
export type SessionMetrics = 'cost' | 'tokens' | 'both';
/** Settings → Runtime → attribution in agent-authored commits and PRs (see `commitAttribution()`). */
export type CommitAttribution = 'session-link' | 'none';
const DREAMING_KEY = 'dreaming_every_hours'; // self-learning cadence in hours; 0/unset = off
const UPDATE_WATCH_KEY = 'update_watch'; // JSON {mode, everyHours} — the self-update watcher
const RUNTIME_WATCH_KEY = 'runtime_watch'; // JSON {mode, everyHours} — the agent-runtime CLI watcher
const GATE_REVIEWED_KEY = 'gate_reviewed_runtime_version'; // claude CLI version the gate table was last OK'd against
const GOALS_INJECT_KEY = 'goals_inject'; // whether active goals ride in every agent's prompt (default on)
const GOALS_AUTOPLAN_KEY = 'goals_autoplan'; // whether the scheduler auto-plans stuck goals (default OFF — opt-in)
const DIGEST_ENABLED_KEY = 'digest_enabled'; // whether the end-of-day fleet digest posts to Slack ('on'|'off')
const INSIGHTS_ALERTS_KEY = 'insights_alerts'; // proactive intelligence alerts → admins' Inbox ('on'|'off', default on)
const DIGEST_CHANNEL_KEY = 'digest_channel'; // Slack channel (id or name) the EOD digest posts to; '' = unset
const DIGEST_DISCORD_CHANNEL_KEY = 'digest_discord_channel'; // Discord channel id the EOD digest posts to; '' = unset
const DECISIONS_DIGEST_KEY = 'decisions_digest'; // per-person daily Decisions DM: 'off' disables (default on)
const DECISIONS_DIGEST_HOUR_KEY = 'decisions_digest_hour'; // server-local hour (0–23); default 9
const DIGEST_HOUR_KEY = 'digest_hour'; // server-local hour (0–23) the EOD digest fires at; default 18
const DREAMING_STATE_KEY = 'dreaming_state'; // compounding self-learning state (cumulative totals/topics/recent)
const LEARNED_GUIDANCE_KEY = 'learned_guidance'; // distilled imperatives injected into every agent's prompt
const LEARNED_APPLY_KEY = 'learned_guidance_apply'; // 'off' to stop injecting (default on once guidance exists)
const RECOMMENDATIONS_KEY = 'learned_recommendations'; // { open: Recommendation[], dismissed: string[] }
const GOVERNANCE_KEY = 'governance_thresholds'; // numeric caps the never-tier policy rules read (JSON GovernanceThresholds)
const HOST_GOV_KEY = 'host_governance_enabled'; // master switch for Phase 2b host-egress governance ('1'|'0')
const DRIFT_MODE_KEY = 'drift_nudge_mode'; // off | observe | nudge — the rabbit-hole focus check (edge/drift.ts)
const SEMANTIC_GUARD_KEY = 'semantic_guard_enabled'; // master switch for the prompt-injection semantic guard ('1'|'0')
const FILE_WRITE_GUARD_KEY = 'file_write_guard';
const ENRICH_PATTERNS_KEY = 'enrich_patterns'; // operator regex→boolean-fact rules the enricher applies (JSON EnrichPattern[])
const BRANDING_KEY = 'ui_branding'; // per-tenant web-console accent colour + favicon badge (JSON Branding)
const TWO_FACTOR_KEY = 'two_factor_policy'; // reminder cadence for members without 2FA (JSON TwoFactorPolicy)
const SETUP_KEY = 'setup_state'; // install-wizard state: dismissal + per-step "not now" (JSON SetupState)

/** Numeric governance caps the policy's never-tier rules reference by name (e.g. `$moneyCapUsd`).
 *  Live-editable in Settings → Governance; resolved at classify time by the policy engine. */
/** How the self-update watcher behaves on this box. See `Settings.updateWatch`. */
export type UpdateWatchMode = 'off' | 'notify' | 'ask';
export interface UpdateWatchConfig { mode: UpdateWatchMode; everyHours: number }
/** Notify-only, every 6h: the half that cannot break anything, and silence was the actual failure. */
export const UPDATE_WATCH_DEFAULT: UpdateWatchConfig = { mode: 'notify', everyHours: 6 };
/** Same posture for the runtime CLI, on a slower beat — the npm registry moves less often than a repo. */
export const RUNTIME_WATCH_DEFAULT: UpdateWatchConfig = { mode: 'notify', everyHours: 12 };

export interface GovernanceThresholds {
  /** A single payment/refund at or below this (USD) may be approved; above it is refused outright. */
  moneyCapUsd: number;
  /** A delete of at most this many items may be approved; above it is refused outright. */
  bulkDeleteCount: number;
  /** An email to more than this many EXTERNAL recipients escalates to the red (owner) approval tier. */
  emailBulkCap: number;
}

export const DEFAULT_GOVERNANCE_THRESHOLDS: GovernanceThresholds = { moneyCapUsd: 500, bulkDeleteCount: 25, emailBulkCap: 10 };

const EMAIL_ORG_DOMAINS_KEY = 'email_org_domains'; // internal email domains (JSON string[]); email.send to these is green
const CHAT_CONTINUITY_KEY = 'chat_continuity'; // JSON thresholds for continue / nudge / start-fresh in chat
const CHAT_ROUTER_KEY = 'chat_router_enabled'; // generic Slack/Discord `/agent` router fallback ('off' disables)
const COMMIT_ATTRIBUTION_KEY = 'commit_attribution'; // AI/Agentric attribution in commits + PRs ('none' hides it; unset = 'session-link')
const TASK_PROPOSALS_KEY = 'task_proposals'; // agent-filed board items wait for a human accept ('off' = straight to todo)
const ROUTER_CONFIG_KEY = 'router_config'; // auto-router tuning (JSON RouterConfig): enabled/minScore/margin/llm
const CHAT_IDLE_MIN_KEY = 'chat_idle_timeout_min'; // resident (warm) chat session idle-kill, minutes
const BETS_LIVE_CAP_KEY = 'bets_live_cap'; // live bets per goal override; unset → the default in src/state/bets.ts
const MAX_CONCURRENT_KEY = 'max_concurrent_sessions'; // whole-box concurrency cap override; unset → RAM-derived default, 0 → unlimited
const SESSION_ARCHIVE_DAYS_KEY = 'session_archive_after_days'; // auto-archive finished sessions older than this; unset → 30, 0 → off
const INTERACTIVE_IDLE_HOURS_KEY = 'interactive_idle_timeout_hours'; // auto-close a detached member session idle past this; unset → 48h, 0 → off
const UNATTENDED_MAX_HOURS_KEY = 'unattended_max_runtime_hours'; // hard runtime ceiling for a headless/unattended run (stuck-mid-turn backstop); unset → 24h, 0 → off
const BLOCKED_MAX_HOURS_KEY = 'blocked_max_hours'; // force-close an interactive session waiting this long on an unanswered card; unset → 72h, 0 → off
const INTERACTIVE_MAX_HOURS_KEY = 'interactive_max_hours'; // hard AGE ceiling for a detached interactive session; unset → 168h, 0 → off
const CLAIMED_MAX_HOURS_KEY = 'claimed_max_hours'; // force-close a CLAIMED interactive session idle this long; unset → 72h, 0 → off (permanent take-over exemption)
const UNATTENDED_NO_PROGRESS_MIN_KEY = 'unattended_no_progress_minutes'; // reap a headless run that never made a tool call (never-started: rate-limit/trust-hang/lost-prompt); unset → 30m, 0 → off
const KILL_SWITCH_KEY = 'kill_switch'; // workspace-wide emergency stop (JSON KillSwitchState)
const SUPPRESSED_BUILTINS_KEY = 'suppressed_builtins'; // built-in agent ids an admin deleted (JSON string[]); boot won't re-seed them

/** The workspace emergency stop. When engaged, the gate denies EVERY action, fleet-wide, until cleared. */
export interface KillSwitchState {
  engaged: boolean;
  reason?: string;
  updatedAt?: number;
  updatedBy?: string;
}

export interface CompanySettings {
  /** The company-wide markdown context. Empty string when unset. */
  companyMd: string;
  /**
   * The fleet-wide **code-review policy** — how agents should review a diff / PR (which tool, cost
   * posture, what to check). Empty string when unset; `buildCompanyMd` then injects a sensible default
   * instead. A separate document from `companyMd` so it can carry its own guidance without bloating the
   * general context, and be edited/cleared independently.
   */
  reviewMd: string;
  updatedAt?: number;
  updatedBy?: string;
  /** Last-touched metadata for the review policy specifically (independent of the company doc). */
  reviewUpdatedAt?: number;
  reviewUpdatedBy?: string;
}

interface SettingRow {
  value: string;
  updated_at: number;
  updated_by: string | null;
}

export class SettingsStore {
  constructor(private readonly db: Db) {}

  private getRow(key: string): SettingRow | undefined {
    return this.db.prepare('SELECT value, updated_at, updated_by FROM settings WHERE key = ?').get<SettingRow>(key);
  }

  set(key: string, value: string, by?: string): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      )
      .run(key, value, Date.now(), by ?? null);
  }

  /** The version a member last opened "What's new" at (null = never) — what separates new from seen. */
  whatsNewSeen(memberId: string): string | null {
    return this.getRow(`whats_new_seen:${memberId}`)?.value || null;
  }
  setWhatsNewSeen(memberId: string, version: string): void {
    this.set(`whats_new_seen:${memberId}`, version, memberId);
  }

  /** The Company context document + the code-review policy + who last touched each. */
  company(): CompanySettings {
    const row = this.getRow(COMPANY_KEY);
    const review = this.getRow(REVIEW_KEY);
    return {
      companyMd: row?.value ?? '',
      updatedAt: row?.updated_at,
      updatedBy: row?.updated_by ?? undefined,
      reviewMd: review?.value ?? '',
      reviewUpdatedAt: review?.updated_at,
      reviewUpdatedBy: review?.updated_by ?? undefined,
    };
  }

  setCompany(md: string, by?: string): CompanySettings {
    this.set(COMPANY_KEY, md, by);
    return this.company();
  }

  /** The fleet-wide code-review policy ('' = fall back to the built-in default in `buildCompanyMd`). */
  setReview(md: string, by?: string): CompanySettings {
    this.set(REVIEW_KEY, md, by);
    return this.company();
  }

  // ── integration credentials (instance-wide secrets used by connectors/triggers) ──
  // One company Composio key powers every Composio-backed connector; per-member isolation comes from
  // the Tool Router `user_id` (the spawning member's email), not from separate keys. Slack app
  // credentials (signing secret, bot token) will follow the same key→value pattern here.

  /** The workspace Composio API key, or '' when unset. */
  composioApiKey(): string {
    return this.getRow(COMPOSIO_KEY)?.value?.trim() ?? '';
  }

  /** Whether a Composio key is set + who last touched it (never returns the secret itself). */
  composioMeta(): { set: boolean; updatedAt?: number; updatedBy?: string } {
    const row = this.getRow(COMPOSIO_KEY);
    return { set: !!row?.value, updatedAt: row?.updated_at, updatedBy: row?.updated_by ?? undefined };
  }

  setComposioApiKey(key: string, by?: string): void {
    this.set(COMPOSIO_KEY, key.trim(), by);
  }

  /** Signing secret (Svix `whsec_…`) for verifying Composio webhook/trigger deliveries. '' when unset. */
  composioWebhookSecret(): string {
    return this.getRow(COMPOSIO_WEBHOOK_KEY)?.value?.trim() ?? '';
  }
  composioWebhookSet(): boolean {
    return !!this.getRow(COMPOSIO_WEBHOOK_KEY)?.value;
  }
  setComposioWebhookSecret(secret: string, by?: string): void {
    this.set(COMPOSIO_WEBHOOK_KEY, secret.trim(), by);
  }

  // ── Anthropic (Cockpit ask / router tie-break) ───────────────────────────────────
  // A first-party Claude key so the `ask` tier + the router's LLM tie-break can call /v1/messages
  // directly (fast, no session) instead of spawning the concierge. Set here in Settings, or via the
  // ANTHROPIC_API_KEY env var (the settings value wins). See src/edge/llm.ts.

  /** The workspace Anthropic API key: the Settings value first, else the `ANTHROPIC_API_KEY` env. '' when unset. */
  anthropicKey(): string {
    return this.getRow(ANTHROPIC_KEY_KEY)?.value?.trim() || (process.env.ANTHROPIC_API_KEY || '').trim();
  }
  /** The Claude model the direct-API path uses (default Haiku — fast + cheap for a workspace Q&A). */
  anthropicModel(): string {
    return this.getRow(ANTHROPIC_MODEL_KEY)?.value?.trim() || DEFAULT_ANTHROPIC_MODEL;
  }
  /** Whether a key is set + where it came from + the model — never returns the secret itself. */
  anthropicMeta(): { set: boolean; source: 'settings' | 'env' | null; model: string; updatedAt?: number; updatedBy?: string } {
    const row = this.getRow(ANTHROPIC_KEY_KEY);
    const inSettings = !!row?.value?.trim();
    const inEnv = !inSettings && !!(process.env.ANTHROPIC_API_KEY || '').trim();
    return { set: inSettings || inEnv, source: inSettings ? 'settings' : inEnv ? 'env' : null, model: this.anthropicModel(), updatedAt: row?.updated_at, updatedBy: row?.updated_by ?? undefined };
  }
  setAnthropicKey(key: string, by?: string): void {
    this.set(ANTHROPIC_KEY_KEY, key.trim(), by);
  }
  setAnthropicModel(model: string, by?: string): void {
    this.set(ANTHROPIC_MODEL_KEY, model.trim() || DEFAULT_ANTHROPIC_MODEL, by);
  }

  // ── native Slack (Socket Mode) ───────────────────────────────────────────────────
  // One company Slack app, configured once here, shared across the whole workspace. The app-level
  // token opens the outbound Socket-Mode WebSocket (no public URL needed); the bot token posts
  // replies + resolves the triggering Slack user's email → an Agentric member (per-member run-as).

  /** App-level token (`xapp-…`) for Socket Mode, or '' when unset. */
  slackAppToken(): string {
    return this.getRow(SLACK_APP_TOKEN_KEY)?.value?.trim() ?? '';
  }
  /** Bot token (`xoxb-…`) for chat.postMessage / users.info, or '' when unset. */
  slackBotToken(): string {
    return this.getRow(SLACK_BOT_TOKEN_KEY)?.value?.trim() ?? '';
  }
  /** Both tokens present — the minimum to open a Socket-Mode connection and reply. */
  slackConfigured(): boolean {
    return !!this.slackAppToken() && !!this.slackBotToken();
  }
  /** Which Slack tokens are set + who last touched them (never returns the tokens themselves). */
  slackMeta(): { appToken: boolean; botToken: boolean; updatedAt?: number; updatedBy?: string } {
    const app = this.getRow(SLACK_APP_TOKEN_KEY);
    const bot = this.getRow(SLACK_BOT_TOKEN_KEY);
    const updatedAt = Math.max(app?.updated_at ?? 0, bot?.updated_at ?? 0) || undefined;
    const updatedBy = (app?.updated_at ?? 0) >= (bot?.updated_at ?? 0) ? app?.updated_by : bot?.updated_by;
    return { appToken: !!app?.value, botToken: !!bot?.value, updatedAt, updatedBy: updatedBy ?? undefined };
  }
  setSlackAppToken(token: string, by?: string): void {
    this.set(SLACK_APP_TOKEN_KEY, token.trim(), by);
  }
  setSlackBotToken(token: string, by?: string): void {
    this.set(SLACK_BOT_TOKEN_KEY, token.trim(), by);
  }

  // ── native Discord (Gateway) ───────────────────────────────────────────────────
  // One company Discord bot, configured once here, shared across the whole workspace. The single bot
  // token both opens the outbound Gateway WebSocket (no public URL needed) and posts replies. Unlike
  // Slack there is no separate app-level token — Discord uses one bot token for both.

  /** Bot token (`Bot …`) for the Gateway + posting messages, or '' when unset. */
  discordBotToken(): string {
    return this.getRow(DISCORD_BOT_TOKEN_KEY)?.value?.trim() ?? '';
  }
  /** The bot token present — the minimum to open a Gateway connection and reply. */
  discordConfigured(): boolean {
    return !!this.discordBotToken();
  }
  /** Whether the Discord token is set + who last touched it (never returns the token itself). */
  discordMeta(): { botToken: boolean; updatedAt?: number; updatedBy?: string } {
    const bot = this.getRow(DISCORD_BOT_TOKEN_KEY);
    return { botToken: !!bot?.value, updatedAt: bot?.updated_at ?? undefined, updatedBy: bot?.updated_by ?? undefined };
  }
  setDiscordBotToken(token: string, by?: string): void {
    this.set(DISCORD_BOT_TOKEN_KEY, token.trim(), by);
  }

  // ── native Telegram (long polling) ─────────────────────────────────────────────
  // One company Telegram bot, configured once here, shared across the whole workspace. The single bot
  // token both opens the outbound long-poll (`getUpdates`, no public URL needed) and posts replies. Like
  // Discord there is no separate app-level token — @BotFather issues one `<botid>:<hash>` token for both.

  /** Bot token (`<botid>:<hash>`) for long-polling + posting messages, or '' when unset. */
  telegramBotToken(): string {
    return this.getRow(TELEGRAM_BOT_TOKEN_KEY)?.value?.trim() ?? '';
  }
  /** The bot token present — the minimum to long-poll and reply. */
  telegramConfigured(): boolean {
    return !!this.telegramBotToken();
  }
  /** Whether the Telegram token is set + who last touched it (never returns the token itself). */
  telegramMeta(): { botToken: boolean; updatedAt?: number; updatedBy?: string } {
    const bot = this.getRow(TELEGRAM_BOT_TOKEN_KEY);
    return { botToken: !!bot?.value, updatedAt: bot?.updated_at ?? undefined, updatedBy: bot?.updated_by ?? undefined };
  }
  setTelegramBotToken(token: string, by?: string): void {
    this.set(TELEGRAM_BOT_TOKEN_KEY, token.trim(), by);
  }
  /**
   * Agent bots: more Telegram bots beyond the company one, each named by the VAULT key that holds its
   * token (stored tenant-wide in Settings → Secrets). A brand bot a partner already talks to ("Salon King"
   * in a supplier group) keeps its identity; the OS polls it and wakes the automations scoped to its chats.
   * Only key NAMES live here — the token itself stays sealed in the vault.
   */
  telegramAgentBots(): string[] {
    try {
      const v = JSON.parse(this.getRow(TELEGRAM_AGENT_BOTS_KEY)?.value || '[]');
      return Array.isArray(v) ? [...new Set(v.map((k) => String(k).trim()).filter(Boolean))] : [];
    } catch { return []; }
  }
  setTelegramAgentBots(keys: string[], by?: string): void {
    this.set(TELEGRAM_AGENT_BOTS_KEY, JSON.stringify([...new Set(keys.map((k) => k.trim()).filter(Boolean))]), by);
  }

  // ── native ClickUp (webhook ingress) ───────────────────────────────────────────
  // One company ClickUp API token (pk_…), configured once here, shared across the workspace. Unlike
  // Slack/Discord there is NO outbound socket — ClickUp ingress is a webhook: a ClickUp Automation
  // ("comment added" → POST /hooks/clickup?key=…&task_id=…) drives it. The token reads the triggering
  // comment (the Automation payload carries no text) and posts the agent's reply; the `webhookSecret`
  // is the ?key= that authenticates the inbound POST (auto-generated on first save if empty).

  /** ClickUp API token (`pk_…`) for reading comments + posting replies, or '' when unset. */
  clickupToken(): string {
    return this.getRow(CLICKUP_TOKEN_KEY)?.value?.trim() ?? '';
  }
  /** The shared secret that must appear as `?key=` on the inbound ClickUp Automation POST, or '' when unset. */
  clickupWebhookSecret(): string {
    return this.getRow(CLICKUP_WEBHOOK_KEY)?.value?.trim() ?? '';
  }
  /** Token present — the minimum to enrich comments and reply. (The webhook secret gates ingress auth.) */
  clickupConfigured(): boolean {
    return !!this.clickupToken();
  }
  /** Whether the ClickUp token/secret are set + who last touched them (never returns the values). */
  clickupMeta(): { token: boolean; webhookSecret: boolean; updatedAt?: number; updatedBy?: string } {
    const tok = this.getRow(CLICKUP_TOKEN_KEY);
    const sec = this.getRow(CLICKUP_WEBHOOK_KEY);
    const updatedAt = Math.max(tok?.updated_at ?? 0, sec?.updated_at ?? 0) || undefined;
    const updatedBy = (tok?.updated_at ?? 0) >= (sec?.updated_at ?? 0) ? tok?.updated_by : sec?.updated_by;
    return { token: !!tok?.value, webhookSecret: !!sec?.value, updatedAt, updatedBy: updatedBy ?? undefined };
  }
  setClickupToken(token: string, by?: string): void {
    this.set(CLICKUP_TOKEN_KEY, token.trim(), by);
  }
  setClickupWebhookSecret(secret: string, by?: string): void {
    this.set(CLICKUP_WEBHOOK_KEY, secret.trim(), by);
  }

  // ── per-member GitHub (user-to-server OAuth) ─────────────────────────────────
  // The company GitHub App's client id (a plain setting); the matching client secret + each member's
  // user token live in the encrypted vault (see edge/github-identity.ts). Together they let a member
  // link their own GitHub account so a run-as session pushes/opens PRs AS that human, not a shared bot.

  /** The GitHub App / OAuth App client id, or '' when unset. */
  githubClientId(): string {
    return this.getRow(GITHUB_CLIENT_ID_KEY)?.value?.trim() ?? '';
  }
  setGithubClientId(value: string, by?: string): void {
    this.set(GITHUB_CLIENT_ID_KEY, value.trim(), by);
  }
  /** Whether the client id is set + who last touched it (never returns any secret). */
  githubMeta(): { clientId: boolean; updatedAt?: number; updatedBy?: string } {
    const row = this.getRow(GITHUB_CLIENT_ID_KEY);
    return { clientId: !!row?.value, updatedAt: row?.updated_at, updatedBy: row?.updated_by ?? undefined };
  }
  /** The created App's slug (manifest flow), or '' — drives the "Install on your repos" link. */
  githubAppSlug(): string {
    return this.getRow(GITHUB_APP_SLUG_KEY)?.value?.trim() ?? '';
  }
  setGithubAppSlug(slug: string, by?: string): void {
    this.set(GITHUB_APP_SLUG_KEY, slug.trim(), by);
  }
  /** The GitHub App's numeric App ID — the App-level credential the company-bot minter signs a JWT as. */
  githubAppId(): string {
    return this.getRow(GITHUB_APP_ID_KEY)?.value?.trim() ?? '';
  }
  setGithubAppId(v: string, by?: string): void {
    this.set(GITHUB_APP_ID_KEY, v.trim(), by);
  }
  /** The installation to mint bot tokens against (auto-resolved from listInstallations), or ''. */
  githubInstallationId(): string {
    return this.getRow(GITHUB_INSTALLATION_ID_KEY)?.value?.trim() ?? '';
  }
  setGithubInstallationId(v: string, by?: string): void {
    this.set(GITHUB_INSTALLATION_ID_KEY, v.trim(), by);
  }

  // The App can be installed on MANY orgs, and each install mints its own token. This row is the whole
  // set; `github_installation_id` above keeps its original meaning as the PRIMARY — the one whose token
  // is injected as GH_TOKEN at launch. Two plain settings rows, so a one-org tenant is unchanged and a
  // rollback needs no migration. See docs/github-multi-org-plan.md.

  /** Every installation the App has, as last seen from `GET /app/installations`. Empty when unknown. */
  githubInstallations(): GithubInstallationRecord[] {
    const raw = this.getRow(GITHUB_INSTALLATIONS_KEY)?.value;
    if (!raw) return [];
    try {
      const arr = JSON.parse(raw) as unknown;
      return Array.isArray(arr) ? arr.map(sanitizeGithubInstallation).filter((i): i is GithubInstallationRecord => !!i) : [];
    } catch {
      return [];
    }
  }
  setGithubInstallations(list: GithubInstallationRecord[], by?: string): GithubInstallationRecord[] {
    const clean = list.map(sanitizeGithubInstallation).filter((i): i is GithubInstallationRecord => !!i);
    this.set(GITHUB_INSTALLATIONS_KEY, JSON.stringify(clean), by);
    return clean;
  }

  // ── image generation ─────────────────────────────────────────────────────────────
  // Keys for the `image_generate` capability's backend. OpenRouter (default) reports the real per-
  // request cost in-band; Atlas is the alternative (and the future video lane). Either key present
  // ⇒ the tool is offered to sessions. Backend selection lives in resolveImageBackend (edge/image-gen).

  /** OpenRouter Unified Image API key, or '' when unset. */
  openRouterKey(): string {
    return this.getRow(IMAGE_OPENROUTER_KEY)?.value?.trim() ?? '';
  }
  /** Atlas Cloud key, or '' when unset. */
  atlasKey(): string {
    return this.getRow(IMAGE_ATLAS_KEY)?.value?.trim() ?? '';
  }
  /** Workspace default image model id (backend-specific), or '' to use the adapter's own default. */
  imageDefaultModel(): string {
    return this.getRow(IMAGE_MODEL_KEY)?.value?.trim() ?? '';
  }
  /** At least one backend key present → the tool is exposed. */
  imageGenConfigured(): boolean {
    return !!this.openRouterKey() || !!this.atlasKey();
  }
  /** Which backend a run would use (Atlas is primary when set; else OpenRouter) — for the console + status. */
  imageGenBackend(): 'openrouter' | 'atlas' | null {
    if (this.atlasKey()) return 'atlas';
    if (this.openRouterKey()) return 'openrouter';
    return null;
  }
  /** Whether each image key is set (never returns the secret) + the default model + last editor. */
  imageGenMeta(): { openRouter: boolean; atlas: boolean; backend: 'openrouter' | 'atlas' | null; defaultModel: string; updatedAt?: number; updatedBy?: string } {
    const or = this.getRow(IMAGE_OPENROUTER_KEY);
    const at = this.getRow(IMAGE_ATLAS_KEY);
    const newest = [or, at].filter(Boolean).sort((a, b) => (b!.updated_at ?? 0) - (a!.updated_at ?? 0))[0];
    return {
      openRouter: !!or?.value,
      atlas: !!at?.value,
      backend: this.imageGenBackend(),
      defaultModel: this.imageDefaultModel(),
      updatedAt: newest?.updated_at ?? undefined,
      updatedBy: newest?.updated_by ?? undefined,
    };
  }
  setOpenRouterKey(key: string, by?: string): void {
    this.set(IMAGE_OPENROUTER_KEY, key.trim(), by);
  }
  setAtlasKey(key: string, by?: string): void {
    this.set(IMAGE_ATLAS_KEY, key.trim(), by);
  }
  setImageDefaultModel(model: string, by?: string): void {
    this.set(IMAGE_MODEL_KEY, model.trim(), by);
  }

  // ── video generation ─────────────────────────────────────────────────────────────
  // fal.ai is the default video backend (verified queue contract + catalog); Atlas (the shared image
  // key) is the alternative. Either present ⇒ the `video_generate` tool is offered. OpenRouter does NOT
  // do video, so image being configured doesn't imply video is.

  /** fal.ai API key, or '' when unset. */
  falKey(): string {
    return this.getRow(VIDEO_FAL_KEY)?.value?.trim() ?? '';
  }
  /** Workspace default video model id (backend-specific), or '' to use the adapter's own default. */
  videoDefaultModel(): string {
    return this.getRow(VIDEO_MODEL_KEY)?.value?.trim() ?? '';
  }
  /** A video-capable backend key present (fal, or the shared Atlas key) → the tool is exposed. */
  videoGenConfigured(): boolean {
    return !!this.falKey() || !!this.atlasKey();
  }
  /** Which backend a video run would use (fal wins when both set). */
  videoGenBackend(): 'fal' | 'atlas' | null {
    if (this.falKey()) return 'fal';
    if (this.atlasKey()) return 'atlas';
    return null;
  }
  /** Whether each video key is set (never the secret) + the default model + last editor. */
  videoGenMeta(): { fal: boolean; atlas: boolean; backend: 'fal' | 'atlas' | null; defaultModel: string; updatedAt?: number; updatedBy?: string } {
    const fal = this.getRow(VIDEO_FAL_KEY);
    const at = this.getRow(IMAGE_ATLAS_KEY);
    const newest = [fal, at].filter(Boolean).sort((a, b) => (b!.updated_at ?? 0) - (a!.updated_at ?? 0))[0];
    return {
      fal: !!fal?.value,
      atlas: !!at?.value,
      backend: this.videoGenBackend(),
      defaultModel: this.videoDefaultModel(),
      updatedAt: newest?.updated_at ?? undefined,
      updatedBy: newest?.updated_by ?? undefined,
    };
  }
  setFalKey(key: string, by?: string): void {
    this.set(VIDEO_FAL_KEY, key.trim(), by);
  }
  setVideoDefaultModel(model: string, by?: string): void {
    this.set(VIDEO_MODEL_KEY, model.trim(), by);
  }

  // ── memory backend ───────────────────────────────────────────────────────────────
  // The live memory backend (sqlite / libsql / automem), editable from Settings → Memory and
  // applied without a restart. Stored here as the full MemoryConfig JSON (secrets included, like
  // the Slack tokens above) so it survives a restart and overrides the file default. The server
  // redacts secrets before sending the config to the console; this returns the full object for the
  // kernel to rebuild the provider.

  /** The stored memory config, or null when none has been saved (→ fall back to the file default). */
  memoryConfig(): MemoryConfig | null {
    const raw = this.getRow(MEMORY_KEY)?.value;
    if (!raw) return null;
    try {
      return JSON.parse(raw) as MemoryConfig;
    } catch {
      return null;
    }
  }

  /** Who last changed the memory backend (never returns secrets — the config itself stays server-side). */
  memoryMeta(): { updatedAt?: number; updatedBy?: string } {
    const row = this.getRow(MEMORY_KEY);
    return { updatedAt: row?.updated_at, updatedBy: row?.updated_by ?? undefined };
  }

  setMemoryConfig(cfg: MemoryConfig, by?: string): void {
    this.set(MEMORY_KEY, JSON.stringify(cfg), by);
  }

  /** The timestamp the active external backend became active (set only on a real backend TYPE switch — not
   *  a token/ranking re-save). The stable horizon for identifying "orphan" local rows the migration must
   *  copy up: rows written BEFORE this are from the previous backend and aren't in the current one.
   *  `undefined` → no switch on record (treat the ledger as already consistent). */
  memorySwitchedAt(): number | undefined {
    const n = Number(this.getRow(MEMORY_SWITCH_KEY)?.value);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  }

  stampMemorySwitch(ts: number, by?: string): void {
    this.set(MEMORY_SWITCH_KEY, String(ts), by);
  }

  // ── runtime defaults ───────────────────────────────────────────────────────────
  // The workspace-wide model / effort applied to every claude-code agent that
  // doesn't override the field in its own manifest. One place to retune the whole fleet (e.g. drop
  // everyone to a cheaper model, or raise effort) without editing each agent.json. An empty/missing
  // setting means "no workspace default" → each unset field falls through to the claude CLI's own default.

  /** The stored runtime defaults (model/effort/permission), or `{}` when none saved. */
  runtimeDefaults(): RuntimeTuning {
    const raw = this.getRow(RUNTIME_DEFAULTS_KEY)?.value;
    if (!raw) return {};
    try {
      return sanitizeRuntimeTuning(JSON.parse(raw) as Record<string, unknown>).tuning;
    } catch {
      return {};
    }
  }

  /** Who last changed the runtime defaults. */
  runtimeDefaultsMeta(): { updatedAt?: number; updatedBy?: string } {
    const row = this.getRow(RUNTIME_DEFAULTS_KEY);
    return { updatedAt: row?.updated_at, updatedBy: row?.updated_by ?? undefined };
  }

  setRuntimeDefaults(tuning: RuntimeTuning, by?: string): RuntimeTuning {
    this.set(RUNTIME_DEFAULTS_KEY, JSON.stringify(tuning), by);
    return this.runtimeDefaults();
  }

  // ── cross-agent edit trust (agent_propose_update) ──────────────────────────────
  // How much the cross-agent propose path trusts the PROPOSER, keyed on its maturity score: refuse
  // below the floor, owner review in the middle band, self-apply at the top (see AgentProposalTrust).
  // Unset → the shipped defaults, so a tenant that never opens this gets floor 0.4 / auto-apply 0.8.

  /** The live tiers (stored JSON, else the defaults). Always fully populated — never partial. */
  agentProposalTrust(): AgentProposalTrust {
    const raw = this.getRow(AGENT_PROPOSAL_TRUST_KEY)?.value;
    if (!raw) return sanitizeAgentProposalTrust({});
    try {
      return sanitizeAgentProposalTrust(JSON.parse(raw) as Record<string, unknown>);
    } catch {
      return sanitizeAgentProposalTrust({});
    }
  }

  retroConfig(): RetroConfig {
    const raw = this.getRow(RETRO_CONFIG_KEY)?.value;
    if (!raw) return sanitizeRetroConfig({});
    try { return sanitizeRetroConfig(JSON.parse(raw) as Record<string, unknown>); } catch { return sanitizeRetroConfig({}); }
  }

  setRetroConfig(cfg: Partial<RetroConfig>, by?: string): RetroConfig {
    this.set(RETRO_CONFIG_KEY, JSON.stringify(sanitizeRetroConfig({ ...this.retroConfig(), ...cfg })), by);
    return this.retroConfig();
  }

  setAgentProposalTrust(cfg: Partial<AgentProposalTrust>, by?: string): AgentProposalTrust {
    const clean = sanitizeAgentProposalTrust({ ...this.agentProposalTrust(), ...cfg });
    this.set(AGENT_PROPOSAL_TRUST_KEY, JSON.stringify(clean), by);
    return this.agentProposalTrust();
  }

  /** Fleet-wide sub-agent posture. `'all'` (default): every claude-code agent may spawn every WILLING
   *  teammate (those not opted out via `spawnableAsSubagent:false`) as a native sub-agent, unless it
   *  narrows the set with its own `usableSubagents` list. `'none'`: an agent spawns only the teammates
   *  it explicitly lists. Read at each launch by the sub-agent materialiser. See docs/subagents-plan.md. */
  subagentDefault(): 'all' | 'none' {
    return this.getRow(SUBAGENT_DEFAULT_KEY)?.value === 'none' ? 'none' : 'all';
  }

  setSubagentDefault(mode: 'all' | 'none', by?: string): 'all' | 'none' {
    this.set(SUBAGENT_DEFAULT_KEY, mode === 'none' ? 'none' : 'all', by);
    return this.subagentDefault();
  }

  // ── Sessions-list display preference ───────────────────────────────────────────
  // Which money figure the sessions list shows per run: the dollar cost, the token total, or both.
  // Workspace-wide (a viewing preference, not per-member) so a whole team sees the same columns.
  // Defaults to 'both' — the behaviour before this setting existed.

  /** The sessions-list money column preference; 'both' when unset or invalid. */
  sessionMetrics(): SessionMetrics {
    const v = this.getRow(SESSION_METRICS_KEY)?.value;
    return v === 'cost' || v === 'tokens' || v === 'both' ? v : 'both';
  }

  /** Persist the sessions-list money column preference. Invalid input is coerced to 'both'. */
  setSessionMetrics(value: string, by?: string): SessionMetrics {
    const v: SessionMetrics = value === 'cost' || value === 'tokens' ? value : 'both';
    this.set(SESSION_METRICS_KEY, v, by);
    return v;
  }

  // ── Audit mirror retention ───────────────────────────────────────────────────────
  // How many days of the QUERYABLE audit_events mirror to keep. The JSONL sink keeps every event forever
  // (that is the system of record), so this bounds a cache, not the audit trail. Default 90 days: long
  // enough for every window the product actually reads (Insights/measurement work in 7-30 day windows,
  // the digest in days) and short enough that the table plateaus instead of growing with tenant lifetime.
  // `0` = keep everything, the behaviour before this setting existed.

  /** Days of audit mirror to retain; 90 when unset, 0 when explicitly disabled. */
  auditRetentionDays(): number {
    const raw = this.getRow(AUDIT_RETENTION_KEY)?.value;
    if (raw == null || raw.trim() === '') return AUDIT_RETENTION_DEFAULT_DAYS;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) return AUDIT_RETENTION_DEFAULT_DAYS;
    return Math.floor(n);
  }

  /** Persist the audit-mirror retention window. Negative/garbage falls back to the default; 0 = keep all. */
  setAuditRetentionDays(value: number, by?: string): number {
    const n = Number.isFinite(value) && value >= 0 ? Math.floor(value) : AUDIT_RETENTION_DEFAULT_DAYS;
    this.set(AUDIT_RETENTION_KEY, String(n), by);
    return n;
  }

  // ── UI branding ──────────────────────────────────────────────────────────────────
  // Per-tenant accent colour + favicon badge for the web console, so several tenants running side by
  // side are distinguishable at a glance. Display-only (no secrets) → served unauthenticated via
  // GET /api/branding so the client themes itself even before login. Empty/missing → default look.

  /** The stored branding (accent colour + badge), or `{}` when none saved. */
  branding(): Branding {
    const raw = this.getRow(BRANDING_KEY)?.value;
    if (!raw) return {};
    try {
      return sanitizeBranding(JSON.parse(raw) as Record<string, unknown>);
    } catch {
      return {};
    }
  }

  /** Who last changed the branding. */
  brandingMeta(): { updatedAt?: number; updatedBy?: string } {
    const row = this.getRow(BRANDING_KEY);
    return { updatedAt: row?.updated_at, updatedBy: row?.updated_by ?? undefined };
  }

  setBranding(b: Branding, by?: string): Branding {
    this.set(BRANDING_KEY, JSON.stringify(sanitizeBranding(b)), by);
    return this.branding();
  }

  // ── two-factor reminder policy ─────────────────────────────────────────────────────
  // How insistently members WITHOUT 2FA are reminded to turn it on (src/governance/mfa.ts). Default:
  // on every new login + every 7 days — sessions slide for an active user, so "every login" alone would
  // nag someone who never signs out exactly once.
  twoFactorPolicy(): TwoFactorPolicy {
    const raw = this.getRow(TWO_FACTOR_KEY)?.value;
    if (!raw) return { ...DEFAULT_TWO_FACTOR_POLICY };
    try { return sanitizeTwoFactorPolicy(JSON.parse(raw)); } catch { return { ...DEFAULT_TWO_FACTOR_POLICY }; }
  }
  setTwoFactorPolicy(p: unknown, by?: string): TwoFactorPolicy {
    this.set(TWO_FACTOR_KEY, JSON.stringify(sanitizeTwoFactorPolicy(p)), by);
    return this.twoFactorPolicy();
  }

  // ── self-learning (Dreaming) cadence ─────────────────────────────────────────────
  // How often the periodic reflection pass runs, in hours. 0 / unset → off (manual "run now" only).
  /** Hours between automatic self-learning passes; 0 when disabled. */
  dreamingEveryHours(): number {
    const n = Number(this.getRow(DREAMING_KEY)?.value);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  setDreamingEveryHours(hours: number, by?: string): void {
    this.set(DREAMING_KEY, String(Number.isFinite(hours) && hours > 0 ? Math.floor(hours) : 0), by);
  }

  /** The compounding self-learning state (cumulative totals/topics/recent), or null on first run. The
   *  dreamer reads it, folds the new window in, and writes it back — so the KB page is a pure render of
   *  this state and even survives a page delete. */
  dreamingState(): Record<string, unknown> | null {
    const raw = this.getRow(DREAMING_STATE_KEY)?.value;
    if (!raw) return null;
    try { return JSON.parse(raw) as Record<string, unknown>; } catch { return null; }
  }
  setDreamingState(state: Record<string, unknown>, by?: string): void {
    this.set(DREAMING_STATE_KEY, JSON.stringify(state), by);
  }

  // ── self-update watcher ──────────────────────────────────────────────────────────
  // Nothing ever asked "is this box behind?" on a timer — `checkForUpdate` only ran when a human had the
  // console open, which on a headless remote is never. Boxes therefore drifted for weeks with no signal
  // (the fleet has repeatedly been found 13+ versions behind). Two modes, because the safe half and the
  // useful half are different asks:
  //   notify — post an Inbox card + DM when the checkout falls behind. No apply. The drift alarm.
  //   ask    — additionally raise an OWNER approval; approving it applies the update on the box itself.
  //            One tap from a phone replaces an ssh session, and the approval IS the human's choice of
  //            moment, which is why this tier needs no quiet-window logic.
  // `off` disables it entirely. Default is `notify`: it is the half that cannot break anything, and
  // silence was the actual failure.

  /** The self-update watcher's mode + cadence. Defaults to `notify` every 6h. */
  updateWatch(): UpdateWatchConfig {
    return this.readWatch(UPDATE_WATCH_KEY, UPDATE_WATCH_DEFAULT);
  }

  setUpdateWatch(cfg: Partial<UpdateWatchConfig>, by?: string): UpdateWatchConfig {
    return this.writeWatch(UPDATE_WATCH_KEY, this.updateWatch(), cfg, by);
  }

  /** Shared parse for a watcher config row — garbage or a missing row falls back to the default. */
  private readWatch(key: string, fallback: UpdateWatchConfig): UpdateWatchConfig {
    const raw = this.getRow(key)?.value;
    if (!raw) return { ...fallback };
    try {
      const p = JSON.parse(raw) as Partial<UpdateWatchConfig>;
      const mode = p.mode === 'off' || p.mode === 'ask' || p.mode === 'notify' ? p.mode : fallback.mode;
      const h = Number(p.everyHours);
      return { mode, everyHours: Number.isFinite(h) && h > 0 ? Math.floor(h) : fallback.everyHours };
    } catch { return { ...fallback }; }
  }

  /** Shared write for a watcher config row — a partial patch over the current value. */
  private writeWatch(key: string, cur: UpdateWatchConfig, cfg: Partial<UpdateWatchConfig>, by?: string): UpdateWatchConfig {
    const mode = cfg.mode === 'off' || cfg.mode === 'ask' || cfg.mode === 'notify' ? cfg.mode : cur.mode;
    const h = Number(cfg.everyHours);
    const next: UpdateWatchConfig = { mode, everyHours: Number.isFinite(h) && h > 0 ? Math.floor(h) : cur.everyHours };
    this.set(key, JSON.stringify(next), by);
    return next;
  }

  // ── agent-runtime CLI watcher ────────────────────────────────────────────────────
  // Same two modes as `updateWatch`, over a different subject: the `claude` CLI every session launches.
  // Deliberately a SEPARATE setting, because the risk is not the same. Updating Agentric moves code we
  // wrote and test; updating the runtime CLI can add TOOLS — new side-effect channels that the gate
  // hook's tool→capability table has no row for and that therefore fall to its `*) exit 0` arm
  // ungoverned (cross-session messaging in claude 2.1.224 was exactly this). So a box may reasonably
  // want its own code current and its runtime pinned, and there is no unattended tier here at all.

  /** The runtime-CLI watcher's mode + cadence. Defaults to `notify` every 12h. */
  runtimeWatch(): UpdateWatchConfig {
    return this.readWatch(RUNTIME_WATCH_KEY, RUNTIME_WATCH_DEFAULT);
  }

  setRuntimeWatch(cfg: Partial<UpdateWatchConfig>, by?: string): UpdateWatchConfig {
    return this.writeWatch(RUNTIME_WATCH_KEY, this.runtimeWatch(), cfg, by);
  }

  /**
   * The `claude` CLI version the gate hook's tool routing was last signed off against — stamped when an
   * owner APPROVES a runtime upgrade, since approving IS the review. Lets the next card say "routing was
   * last checked against X, you are moving to Y" instead of a standing, ignorable warning.
   */
  gateReviewedRuntimeVersion(): string {
    return this.getRow(GATE_REVIEWED_KEY)?.value?.trim() || '';
  }
  setGateReviewedRuntimeVersion(version: string, by?: string): void {
    this.set(GATE_REVIEWED_KEY, version.trim(), by);
  }

  // ── install wizard ───────────────────────────────────────────────────────────────
  // The ONLY state the setup wizard owns. Whether a step is done is always re-derived from the store
  // that owns that setting (src/edge/setup.ts), so the checklist can never disagree with the Settings
  // page behind it; what can't be derived is intent — "I know about Slack and I don't want it" — which
  // is what `skipped` and `dismissedAt` record.

  /** Wizard dismissal + the steps the operator explicitly deferred. */
  setupState(): { dismissedAt?: number; skipped: string[] } {
    const raw = this.getRow(SETUP_KEY)?.value;
    if (!raw) return { skipped: [] };
    try {
      const j = JSON.parse(raw) as { dismissedAt?: unknown; skipped?: unknown };
      return {
        dismissedAt: typeof j.dismissedAt === 'number' ? j.dismissedAt : undefined,
        skipped: Array.isArray(j.skipped) ? j.skipped.filter((s): s is string => typeof s === 'string') : [],
      };
    } catch { return { skipped: [] }; }
  }
  setSetupState(next: { dismissedAt?: number; skipped: string[] }, by?: string): void {
    this.set(SETUP_KEY, JSON.stringify(next), by);
  }

  // ── daily digest (the "what got done today" standup) ─────────────────────────────
  // A tenant-wide end-of-day summary — the per-session changelog (from episodes) + Dreaming's learned
  // guidance — posted once a day to a Slack channel. It rides the same hourly upkeep tick as Dreaming;
  // the dashboard/KB render live on demand, only the Slack post is time-gated (digestHour + a once-per-
  // day `digest.posted` audit guard). Time is server-local (the deploy box's tz); a per-tenant tz can
  // layer on later. Enabled only takes effect once a channel is set.

  /** Whether the EOD digest posts to Slack. Off by default (opt-in — it posts to a channel). */
  digestEnabled(): boolean {
    return this.getRow(DIGEST_ENABLED_KEY)?.value === 'on';
  }
  setDigestEnabled(on: boolean, by?: string): boolean {
    this.set(DIGEST_ENABLED_KEY, on ? 'on' : 'off', by);
    return this.digestEnabled();
  }
  /** Whether the intelligence layer pushes proactive alerts (struggling agent, recurring rejections, …) to
   *  the admins' Inbox. Default ON (it's the point — the OS comes to you), throttled per-key server-side. */
  insightsAlertsEnabled(): boolean {
    return this.getRow(INSIGHTS_ALERTS_KEY)?.value !== 'off';
  }
  setInsightsAlertsEnabled(on: boolean, by?: string): boolean {
    this.set(INSIGHTS_ALERTS_KEY, on ? 'on' : 'off', by);
    return this.insightsAlertsEnabled();
  }
  /** The Slack channel (id like `C123…` or a name like `#fleet`) the digest posts to; '' when unset. */
  digestChannel(): string {
    return this.getRow(DIGEST_CHANNEL_KEY)?.value?.trim() ?? '';
  }
  setDigestChannel(channel: string, by?: string): void {
    this.set(DIGEST_CHANNEL_KEY, channel.trim(), by);
  }
  /** The Discord channel id the digest posts to; '' when unset. (Discord has no name lookup — id only.) */
  digestDiscordChannel(): string {
    return this.getRow(DIGEST_DISCORD_CHANNEL_KEY)?.value?.trim() ?? '';
  }
  setDigestDiscordChannel(channel: string, by?: string): void {
    this.set(DIGEST_DISCORD_CHANNEL_KEY, channel.trim(), by);
  }
  /** Server-local hour (0–23) the EOD digest fires at; default 18 (6pm). */
  digestHour(): number {
    const n = Number(this.getRow(DIGEST_HOUR_KEY)?.value);
    return Number.isInteger(n) && n >= 0 && n <= 23 ? n : 18;
  }
  setDigestHour(hour: number, by?: string): number {
    const n = Number(hour);
    const clamped = Number.isFinite(n) ? Math.min(Math.max(Math.floor(n), 0), 23) : 18;
    this.set(DIGEST_HOUR_KEY, String(clamped), by);
    return this.digestHour();
  }
  /** Whether each person gets the daily "Decisions waiting on you" DM (src/edge/decisions.ts). Default ON:
   *  it only fires for someone with an item that has waited 4h+, once a day, so a quiet tenant sends nothing. */
  decisionsDigestEnabled(): boolean {
    return this.getRow(DECISIONS_DIGEST_KEY)?.value !== 'off';
  }
  setDecisionsDigestEnabled(on: boolean, by?: string): boolean {
    this.set(DECISIONS_DIGEST_KEY, on ? 'on' : 'off', by);
    return this.decisionsDigestEnabled();
  }
  /** Server-local hour (0–23) the Decisions DM goes out at; default 9 (start of the working day). */
  decisionsDigestHour(): number {
    const n = Number(this.getRow(DECISIONS_DIGEST_HOUR_KEY)?.value);
    return Number.isInteger(n) && n >= 0 && n <= 23 ? n : 9;
  }
  setDecisionsDigestHour(hour: number, by?: string): number {
    const n = Number(hour);
    this.set(DECISIONS_DIGEST_HOUR_KEY, String(Number.isFinite(n) ? Math.min(Math.max(Math.floor(n), 0), 23) : 9), by);
    return this.decisionsDigestHour();
  }
  /** Who last touched the digest config (never a secret — the channel is not sensitive). */
  digestMeta(): { updatedAt?: number; updatedBy?: string } {
    const rows = [this.getRow(DIGEST_ENABLED_KEY), this.getRow(DIGEST_CHANNEL_KEY), this.getRow(DIGEST_DISCORD_CHANNEL_KEY), this.getRow(DIGEST_HOUR_KEY)].filter(Boolean) as SettingRow[];
    const newest = rows.sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))[0];
    return { updatedAt: newest?.updated_at, updatedBy: newest?.updated_by ?? undefined };
  }

  // ── learned guidance (the closed loop) ───────────────────────────────────────────
  // The Dreamer distils its cumulative learnings into a few actionable imperatives, stored here and
  // injected into every claude-code agent's system prompt at launch (so the fleet's experience shapes
  // future behavior). Visible + toggleable — it's prompting, not auto-rewriting policy/budgets.

  /** The distilled guidance block injected into every agent's prompt; '' when none yet. */
  learnedGuidance(): string {
    return this.getRow(LEARNED_GUIDANCE_KEY)?.value ?? '';
  }
  setLearnedGuidance(text: string, by?: string): void {
    this.set(LEARNED_GUIDANCE_KEY, text, by);
  }
  /** Whether learned guidance is injected into agent prompts. Default true (off only if explicitly set). */
  applyLearnings(): boolean {
    return this.getRow(LEARNED_APPLY_KEY)?.value !== 'off';
  }
  setApplyLearnings(on: boolean, by?: string): void {
    this.set(LEARNED_APPLY_KEY, on ? 'on' : 'off', by);
  }

  /** Whether the active goals ride in every agent's prompt (the "direction" channel). Default true. */
  injectGoals(): boolean {
    return this.getRow(GOALS_INJECT_KEY)?.value !== 'off';
  }
  setInjectGoals(on: boolean, by?: string): void {
    this.set(GOALS_INJECT_KEY, on ? 'on' : 'off', by);
  }
  /** Whether the scheduler auto-plans "stuck" active goals via the strategist. Default OFF (opt-in —
   *  it spawns governed agent sessions, which cost money). */
  autoPlanGoals(): boolean {
    return this.getRow(GOALS_AUTOPLAN_KEY)?.value === 'on';
  }
  setAutoPlanGoals(on: boolean, by?: string): void {
    this.set(GOALS_AUTOPLAN_KEY, on ? 'on' : 'off', by);
  }

  /** Open config recommendations + dismissed ids. The dreamer regenerates `open` each pass (minus the
   *  dismissed); a human Applies or Dismisses each — nothing auto-applies. */
  recommendations(): { open: Recommendation[]; dismissed: string[] } {
    const raw = this.getRow(RECOMMENDATIONS_KEY)?.value;
    if (!raw) return { open: [], dismissed: [] };
    try {
      const v = JSON.parse(raw) as { open?: Recommendation[]; dismissed?: string[] };
      return { open: v.open ?? [], dismissed: v.dismissed ?? [] };
    } catch {
      return { open: [], dismissed: [] };
    }
  }
  setRecommendations(value: { open: Recommendation[]; dismissed: string[] }, by?: string): void {
    this.set(RECOMMENDATIONS_KEY, JSON.stringify(value), by);
  }

  // ── governance thresholds ────────────────────────────────────────────────────────
  // Numeric caps the never-tier policy rules reference by name ($moneyCapUsd / $bulkDeleteCount).
  // Kept here (not hard-coded in the policy JSON) so an owner can retune the caps live without
  // editing rules; the policy engine resolves them at classify time. Unset → DEFAULT_*.

  /** The live governance caps, merged over the defaults so a partial save can't drop a field. */
  governanceThresholds(): GovernanceThresholds {
    const raw = this.getRow(GOVERNANCE_KEY)?.value;
    if (!raw) return { ...DEFAULT_GOVERNANCE_THRESHOLDS };
    try {
      const v = JSON.parse(raw) as Partial<GovernanceThresholds>;
      return {
        moneyCapUsd: Number.isFinite(v.moneyCapUsd) ? Number(v.moneyCapUsd) : DEFAULT_GOVERNANCE_THRESHOLDS.moneyCapUsd,
        bulkDeleteCount: Number.isFinite(v.bulkDeleteCount) ? Number(v.bulkDeleteCount) : DEFAULT_GOVERNANCE_THRESHOLDS.bulkDeleteCount,
        emailBulkCap: Number.isFinite(v.emailBulkCap) ? Number(v.emailBulkCap) : DEFAULT_GOVERNANCE_THRESHOLDS.emailBulkCap,
      };
    } catch {
      return { ...DEFAULT_GOVERNANCE_THRESHOLDS };
    }
  }

  governanceMeta(): { updatedAt?: number; updatedBy?: string } {
    const row = this.getRow(GOVERNANCE_KEY);
    return { updatedAt: row?.updated_at, updatedBy: row?.updated_by ?? undefined };
  }

  /** Persist new caps (clamped to non-negative integers) and return the resolved set. */
  setGovernanceThresholds(t: Partial<GovernanceThresholds>, by?: string): GovernanceThresholds {
    const cur = this.governanceThresholds();
    const clamp = (n: unknown, fallback: number) => {
      const v = Number(n);
      return Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback;
    };
    const next: GovernanceThresholds = {
      moneyCapUsd: clamp(t.moneyCapUsd, cur.moneyCapUsd),
      bulkDeleteCount: clamp(t.bulkDeleteCount, cur.bulkDeleteCount),
      emailBulkCap: clamp(t.emailBulkCap, cur.emailBulkCap),
    };
    this.set(GOVERNANCE_KEY, JSON.stringify(next), by);
    return next;
  }

  // ── host-egress governance master switch (Phase 2b — docs/host-connections-plan.md) ──
  // OFF by default: registering hosts (Phase 2a) is inert until an admin flips this on, so the new
  // gate behaviour (parsing ssh/curl targets, reclassifying to net.connect/ssh.exec) can bake safely.
  hostGovernanceEnabled(): boolean {
    return this.getRow(HOST_GOV_KEY)?.value === '1';
  }

  setHostGovernanceEnabled(on: boolean, by?: string): boolean {
    this.set(HOST_GOV_KEY, on ? '1' : '0', by);
    return on;
  }

  // ── semantic guard (prompt-injection) master switch (semantic-guard.ts, docs/semantic-guard-plan.md) ──
  // OFF by default: the enricher always computes the `injectionSuspect` fact, but the gate only combines
  // an `ask` (engine-level, so it reaches every tenant regardless of a persisted policy) once an admin
  // flips this on — so the CLEAR-CUT patterns can bake against the live fleet's audit trail before they
  // start pausing work.
  semanticGuardEnabled(): boolean {
    return this.getRow(SEMANTIC_GUARD_KEY)?.value === '1';
  }

  setSemanticGuardEnabled(on: boolean, by?: string): boolean {
    this.set(SEMANTIC_GUARD_KEY, on ? '1' : '0', by);
    return on;
  }

  // ── drift focus check (edge/drift.ts) ──
  // Default `nudge`: the note is advisory (the agent may ignore it) and the human escalation is one card
  // per drifting streak, so the loop is safe to run everywhere. `observe` records verdicts without
  // touching the run — the mode to bake a tenant in; `off` stops judging (and its model spend) entirely.
  driftMode(): 'off' | 'observe' | 'nudge' {
    const v = this.getRow(DRIFT_MODE_KEY)?.value;
    return v === 'off' || v === 'observe' ? v : 'nudge';
  }

  setDriftMode(mode: 'off' | 'observe' | 'nudge', by?: string): 'off' | 'observe' | 'nudge' {
    this.set(DRIFT_MODE_KEY, mode, by);
    return mode;
  }

  // ── file-write guard, tier 2 (file-guard.ts) ──
  // The crown-jewel DENY tier is always on and needs no switch — nothing legitimate writes to `~/.ssh`
  // or the workspace DB. THIS toggle only controls the softer "ask before writing anywhere outside the
  // agent's own folder" tier, which genuinely can interrupt real work (agents write to cloned repos and
  // scratch dirs), so it's OFF by default: the `outsideWorkdir` fact is always computed and audited, and
  // an operator flips this on once they've seen what it would have paused.
  fileWriteGuardEnabled(): boolean {
    return this.getRow(FILE_WRITE_GUARD_KEY)?.value === '1';
  }

  setFileWriteGuardEnabled(on: boolean, by?: string): boolean {
    this.set(FILE_WRITE_GUARD_KEY, on ? '1' : '0', by);
    return on;
  }

  // ── custom governance patterns (operator regex → boolean fact the enricher sets) ──
  // The extension seam that keeps the enricher generic: a workspace declares its OWN dangerous ops as
  // DATA here (a prod-deploy path, a suspend-user CLI), the enricher sets the fact, and policy gates on
  // it — no brand code in `enricher.ts`. Read on every classify (hot; no restart).
  enrichPatterns(): EnrichPattern[] {
    const raw = this.getRow(ENRICH_PATTERNS_KEY)?.value;
    if (!raw) return [];
    try {
      const v = JSON.parse(raw);
      if (!Array.isArray(v)) return [];
      return v
        .filter((p) => p && typeof p.pattern === 'string' && typeof p.fact === 'string' && p.fact.trim())
        .map((p) => ({
          pattern: String(p.pattern),
          fact: String(p.fact).trim(),
          scope: ['shell', 'connector', 'any'].includes(p.scope) ? p.scope : 'any',
        }));
    } catch {
      return [];
    }
  }

  /** Replace the custom patterns. Rejects an invalid regex so a bad rule can't silently no-op. */
  setEnrichPatterns(patterns: EnrichPattern[], by?: string): EnrichPattern[] {
    const clean: EnrichPattern[] = [];
    for (const p of Array.isArray(patterns) ? patterns : []) {
      if (!p || typeof p.pattern !== 'string' || !p.pattern.trim() || typeof p.fact !== 'string' || !p.fact.trim()) continue;
      try {
        new RegExp(p.pattern, 'i');
      } catch {
        throw new Error(`invalid regex: ${p.pattern}`);
      }
      const scope = ['shell', 'connector', 'any'].includes(p.scope as string) ? (p.scope as EnrichPattern['scope']) : 'any';
      clean.push({ pattern: String(p.pattern), fact: String(p.fact).trim(), scope });
    }
    this.set(ENRICH_PATTERNS_KEY, JSON.stringify(clean), by);
    return clean;
  }

  // ── email org domains (internal recipients for the email.send policy tier) ───────
  // The workspace's own email domains. An `email.send` to one of these classifies internal (green);
  // anything else is external (yellow — needs approval). Explicit config wins; when unset the gate
  // derives a sensible default from members' own (non-public) email domains. `@` and case ignored.

  /** The configured internal domains (may be empty → the gate falls back to member-derived domains). */
  emailOrgDomains(): string[] {
    const raw = this.getRow(EMAIL_ORG_DOMAINS_KEY)?.value;
    if (!raw) return [];
    try {
      const v = JSON.parse(raw) as unknown;
      return Array.isArray(v) ? this.normalizeDomains(v.map(String)) : [];
    } catch {
      return [];
    }
  }

  emailOrgDomainsMeta(): { updatedAt?: number; updatedBy?: string } {
    const row = this.getRow(EMAIL_ORG_DOMAINS_KEY);
    return { updatedAt: row?.updated_at, updatedBy: row?.updated_by ?? undefined };
  }

  /** Persist the internal-domain list (deduped, lowercased, `@`/whitespace stripped). */
  setEmailOrgDomains(domains: string[], by?: string): string[] {
    const clean = this.normalizeDomains(domains);
    this.set(EMAIL_ORG_DOMAINS_KEY, JSON.stringify(clean), by);
    return clean;
  }

  private normalizeDomains(domains: string[]): string[] {
    return [...new Set(domains.map((d) => String(d).trim().toLowerCase().replace(/^@/, '')).filter(Boolean))];
  }

  // ── chat router (generic Slack/Discord front door) ───────────────────────────────
  // When ON (default), a Slack/Discord message that matches NO automation falls back to the generic
  // `/agent` router: the sender addresses any claude-code agent by name; an unaddressed/unknown name
  // gets a help list. Lets the whole fleet be reachable without a per-agent automation.

  /** Whether the generic `/agent` chat router handles unmatched Slack/Discord messages (default true). */
  chatRouterEnabled(): boolean {
    return this.getRow(CHAT_ROUTER_KEY)?.value !== 'off';
  }

  setChatRouterEnabled(on: boolean, by?: string): boolean {
    this.set(CHAT_ROUTER_KEY, on ? 'on' : 'off', by);
    return this.chatRouterEnabled();
  }

  // ── chat continuity ───────────────────────────────────────────────────────────────
  // When a plain chat message continues the conversation it lands in, continues with a "reply `new`"
  // nudge, or starts a fresh run. Defaults + the rule itself: src/edge/chat-continuity.ts.

  chatContinuity(): ChatContinuityConfig {
    let raw: Partial<ChatContinuityConfig> | undefined;
    try { raw = JSON.parse(this.getRow(CHAT_CONTINUITY_KEY)?.value || '{}'); } catch { raw = undefined; }
    return sanitizeChatContinuity(raw);
  }

  setChatContinuity(patch: Partial<ChatContinuityConfig>, by?: string): ChatContinuityConfig {
    const next = sanitizeChatContinuity({ ...this.chatContinuity(), ...patch });
    this.set(CHAT_CONTINUITY_KEY, JSON.stringify(next), by);
    return next;
  }

  // ── task proposals ────────────────────────────────────────────────────────────────
  // When ON (default), a task an AGENT files without auto-dispatch lands as `proposed` — an Inbox card a
  // human accepts or dismisses — instead of going straight onto the board. Agent→agent hand-offs that
  // dispatch are unaffected either way (a caller may be blocked on them via task_wait).

  /** Whether agent-filed, non-dispatching tasks need a human's accept before they join the board. */
  /** What agents put in the commits and pull requests they author. `session-link` (default) keeps the
   *  runtime's own AI attribution and asks for an "Agentric session: <url>" line in each PR description,
   *  the traceability link back to the audited run. `none` hides all of it — the right call when commits
   *  are authored as the human (per-member GitHub) on a public repo, where an internal console URL is a
   *  leak and the trailer is noise someone strips by hand. The audit trail is unaffected either way. */
  commitAttribution(): CommitAttribution {
    return this.getRow(COMMIT_ATTRIBUTION_KEY)?.value === 'none' ? 'none' : 'session-link';
  }

  setCommitAttribution(mode: CommitAttribution, by?: string): CommitAttribution {
    this.set(COMMIT_ATTRIBUTION_KEY, mode === 'none' ? 'none' : 'session-link', by);
    return this.commitAttribution();
  }

  taskProposalsEnabled(): boolean {
    return this.getRow(TASK_PROPOSALS_KEY)?.value !== 'off';
  }

  setTaskProposalsEnabled(on: boolean, by?: string): boolean {
    this.set(TASK_PROPOSALS_KEY, on ? 'on' : 'off', by);
    return this.taskProposalsEnabled();
  }

  /** Auto-router config: when an unaddressed chat/ticket message matches no automation and no explicit
   *  `/agent` prefix, infer the best-fit agent (see src/edge/router.ts). Stored as JSON; `{}` when
   *  unset → all defaults. `enabled` unset → follows the `/agent` chat-router switch above. */
  routerConfig(): RouterConfig {
    const raw = this.getRow(ROUTER_CONFIG_KEY)?.value;
    if (!raw) return {};
    try {
      return JSON.parse(raw) as RouterConfig;
    } catch {
      return {};
    }
  }

  setRouterConfig(cfg: RouterConfig, by?: string): RouterConfig {
    this.set(ROUTER_CONFIG_KEY, JSON.stringify(cfg ?? {}), by);
    return this.routerConfig();
  }

  /** Whether automatic agent-routing is on: explicit `router_config.enabled`, else it rides on the
   *  `/agent` chat-router master switch (so the front door and its inference default on together). */
  autoRouteEnabled(): boolean {
    const c = this.routerConfig();
    return c.enabled ?? this.chatRouterEnabled();
  }

  /** How long a resident (warm) Slack/Discord thread session is kept alive after its last turn before
   *  the idle reaper kills it. Default 30 min; clamped to a sane 1 min–24 h. 0 disables residence
   *  (every reply cold-starts) — an escape hatch, not the default. */
  chatIdleTimeoutMinutes(): number {
    const n = Number(this.getRow(CHAT_IDLE_MIN_KEY)?.value);
    if (!Number.isFinite(n)) return 30; // unset → default
    if (n <= 0) return 0;               // explicit 0 → residence off
    return Math.min(Math.max(Math.round(n), 1), 24 * 60);
  }

  setChatIdleTimeoutMinutes(minutes: number, by?: string): number {
    const n = Number(minutes);
    const clamped = !Number.isFinite(n) || n < 0 ? 30 : n === 0 ? 0 : Math.min(Math.max(Math.round(n), 1), 24 * 60);
    this.set(CHAT_IDLE_MIN_KEY, String(clamped), by);
    return this.chatIdleTimeoutMinutes();
  }

  // ── live bets per goal (docs/bets-plan.md) ───────────────────────────────────────
  // How many bets one goal may have running at once. The cap exists so a loop cannot run more
  // experiments than a human can act on, but it is an OPERATOR number: a goal that is regressing in a
  // lever with no free slot is held back by the cap, not protected by it. Resolution (default and
  // clamp) lives with the store — `resolveLiveBetCap` in src/state/bets.ts — so this returns the raw
  // override only, exactly like the concurrency cap above.

  /** The operator-set live-bet cap, or `null` when unset (→ `MAX_LIVE_BETS`). */
  betsLiveCap(): number | null {
    const raw = this.getRow(BETS_LIVE_CAP_KEY)?.value;
    if (raw == null || raw.trim() === '') return null; // unset → the default
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 1) return null;     // garbage → treat as unset
    return Math.floor(n);
  }

  /** Set (or clear, with `null`) the live-bet cap override. The store clamps to 1..ceiling. */
  setBetsLiveCap(n: number | null, by?: string): number | null {
    const v = Number(n);
    if (n == null || !Number.isFinite(v) || v < 1) this.set(BETS_LIVE_CAP_KEY, '', by);
    else this.set(BETS_LIVE_CAP_KEY, String(Math.floor(v)), by);
    return this.betsLiveCap();
  }

  // ── whole-box concurrency cap (docs/concurrency-cap-plan.md) ─────────────────────
  // The max number of live sessions the scheduler will let run at once. Every live session holds a
  // tmux pane + a `claude` process (hundreds of MB), so enough of them swap/OOM the box. This is the
  // OPERATOR override; the effective cap is resolved live by `Automations.concurrencyCap()` as
  // env → this setting → RAM-derived default, so a change here takes effect on the next tick with no
  // restart. Distinct from the model/effort runtime defaults (those are per-agent tuning) but surfaced
  // in the same Settings → Runtime panel.

  /** The operator-set concurrency cap, or `null` when unset (→ the resolver uses the RAM-derived
   *  default). An explicit `0` means UNLIMITED (opt out of the cap); `N>0` caps live sessions at N. */
  maxConcurrentSessions(): number | null {
    const raw = this.getRow(MAX_CONCURRENT_KEY)?.value;
    if (raw == null || raw.trim() === '') return null; // unset → derived default
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) return null;     // garbage → treat as unset
    return Math.floor(n);                              // 0 = unlimited; N>0 = cap
  }

  /** Set (or clear, with `null`) the operator concurrency cap. `0` = unlimited; `N>0` = cap; `null`/
   *  negative/garbage clears the override so the RAM-derived default applies again. */
  setMaxConcurrentSessions(n: number | null, by?: string): number | null {
    const v = Number(n);
    if (n == null || !Number.isFinite(v) || v < 0) this.set(MAX_CONCURRENT_KEY, '', by); // clear → derived default
    else this.set(MAX_CONCURRENT_KEY, String(Math.floor(v)), by);
    return this.maxConcurrentSessions();
  }

  /** How long a detached member (interactive) session may sit idle before the reaper closes it. Unlike a
   *  resident chat session (minutes) or an unattended run (turn-end), a member's own attachable session has
   *  no auto-teardown — a forgotten one holds a `claude` process for days, hogging RAM and a concurrency-cap
   *  slot. Default **48 h**; clamped 1 h–30 days. `0` disables the reaper. The session is only closed when
   *  nobody's attached and it isn't blocked on a person, and it stays Resumable, so this is a janitor, not a
   *  guillotine. */
  interactiveIdleTimeoutHours(): number {
    const n = Number(this.getRow(INTERACTIVE_IDLE_HOURS_KEY)?.value);
    if (!Number.isFinite(n)) return 48; // unset → default
    if (n <= 0) return 0;               // explicit 0 → disabled
    return Math.min(Math.max(Math.round(n), 1), 24 * 30);
  }

  /** Auto-archive a finished session this many days after its last activity (stopped/crashed ones after
   *  three times as long) — see `autoArchiveSessions`. Default **30**; clamped 7–365; `0` disables. */
  sessionArchiveAfterDays(): number {
    const n = Number(this.getRow(SESSION_ARCHIVE_DAYS_KEY)?.value);
    if (!Number.isFinite(n)) return 30;
    if (n <= 0) return 0;
    return Math.min(Math.max(Math.round(n), 7), 365);
  }

  setSessionArchiveAfterDays(days: number, by?: string): number {
    const n = Number(days);
    const clamped = !Number.isFinite(n) || n < 0 ? 30 : n === 0 ? 0 : Math.min(Math.max(Math.round(n), 7), 365);
    this.set(SESSION_ARCHIVE_DAYS_KEY, String(clamped), by);
    return this.sessionArchiveAfterDays();
  }

  setInteractiveIdleTimeoutHours(hours: number, by?: string): number {
    const n = Number(hours);
    const clamped = !Number.isFinite(n) || n < 0 ? 48 : n === 0 ? 0 : Math.min(Math.max(Math.round(n), 1), 24 * 30);
    this.set(INTERACTIVE_IDLE_HOURS_KEY, String(clamped), by);
    return this.interactiveIdleTimeoutHours();
  }

  /** Hard runtime ceiling (hours) for an UNATTENDED (headless) run — the stuck-mid-turn backstop. Unlike the
   *  idle-based reapers, this reaps a headless run purely on wall-clock age, so a run that hangs mid-turn and
   *  never beacons a turn-end (`last_activity` stays NULL → invisible to the idle-straggler sweep) can't
   *  linger for days holding ~500 MB + a cap slot. Applies ONLY to headless/unattended runs — a member's
   *  headed interactive session is never cut mid-work; it keeps the idle-based janitor
   *  (`interactiveIdleTimeoutHours`), which only closes a *detached* one. Default **24 h**; clamped 1 h–30 d;
   *  `0` disables. */
  unattendedMaxHours(): number {
    const n = Number(this.getRow(UNATTENDED_MAX_HOURS_KEY)?.value);
    if (!Number.isFinite(n)) return 24; // unset → default
    if (n <= 0) return 0;               // explicit 0 → disabled
    return Math.min(Math.max(Math.round(n), 1), 24 * 30);
  }

  setUnattendedMaxHours(hours: number, by?: string): number {
    const n = Number(hours);
    const clamped = !Number.isFinite(n) || n < 0 ? 24 : n === 0 ? 0 : Math.min(Math.max(Math.round(n), 1), 24 * 30);
    this.set(UNATTENDED_MAX_HOURS_KEY, String(clamped), by);
    return this.unattendedMaxHours();
  }

  /**
   * Hours an INTERACTIVE session may sit blocked on an unanswered question/approval before the janitor
   * closes it anyway. The idle reaper deliberately skips a session that is waiting on a person — but
   * nothing expires an Inbox card, so that exemption had no floor: a session blocked on a question nobody
   * answers waits for ever, holding a `claude` process and a concurrency-cap slot (live initech: 66 h
   * and counting on a question raised three days earlier). Past this ceiling the wait is an abandonment,
   * so the session is closed and its card cancelled — which is also what makes the card dismissable
   * instead of hanging in the Inbox. Measured from when the OLDEST pending card was raised.
   *
   * Default **72 h**, matching `STALE_PROMPT_MAX_MS` — the age at which the reminder sweep already gives
   * up on a prompt and stops nagging. Clamped 1 h–30 d; `0` disables (restoring the old wait-for-ever).
   * A session with someone attached is never cut by this: a human is right there to answer.
   */
  blockedMaxHours(): number {
    const n = Number(this.getRow(BLOCKED_MAX_HOURS_KEY)?.value);
    if (!Number.isFinite(n)) return 72; // unset → default
    if (n <= 0) return 0;               // explicit 0 → disabled
    return Math.min(Math.max(Math.round(n), 1), 24 * 30);
  }

  setBlockedMaxHours(hours: number, by?: string): number {
    const n = Number(hours);
    const clamped = !Number.isFinite(n) || n < 0 ? 72 : n === 0 ? 0 : Math.min(Math.max(Math.round(n), 1), 24 * 30);
    this.set(BLOCKED_MAX_HOURS_KEY, String(clamped), by);
    return this.blockedMaxHours();
  }

  /**
   * Hours after which a **claimed** interactive session that nobody has touched is treated as abandoned
   * rather than owned — the ceiling on the take-over exemption.
   *
   * Claiming a session ("take over" in the console) hands its lifecycle to a human, and the idle reaper
   * skipped `claimed_by IS NOT NULL` rows unconditionally so it could not close something a person was
   * driving. Unconditionally is the problem: nothing ever expires a claim, so a human who takes a session
   * over and closes the tab creates an immortal pane. Live instawp: seven sessions claimed by one member,
   * idle **143–168 h**, skipped by the 72 h reaper every tick for a week, until they and their peers had
   * filled the concurrency cap and starved every scheduled run on the tenant.
   *
   * This is the same shape as the blocked-on-a-human exemption directly above, which was unconditional
   * for the same reason and got the same treatment: keep the exemption, give it a ceiling.
   *
   * Default **72 h**, matching {@link blockedMaxHours} — three days without a keystroke is abandonment,
   * not ownership. Clamped 1 h–30 d; `0` disables (restoring the permanent exemption). A session with
   * someone **attached** is never cut by this, whatever the clock says: they are right there.
   */
  claimedMaxHours(): number {
    const n = Number(this.getRow(CLAIMED_MAX_HOURS_KEY)?.value);
    if (!Number.isFinite(n)) return 72; // unset → default
    if (n <= 0) return 0;               // explicit 0 → disabled (permanent take-over exemption)
    return Math.min(Math.max(Math.round(n), 1), 24 * 30);
  }

  /**
   * Hard AGE ceiling for a detached interactive session, measured from its last human re-open (`opened_at`,
   * else `created_at`) — the backstop the
   * idle clock cannot be.
   *
   * Every other ceiling in this family measures IDLENESS, and idleness is stamped by `markTurnBusy` on
   * **every tool call**. So a session whose agent is still working — or is woken periodically — never goes
   * idle, however old it gets, and {@link interactiveIdleTimeoutHours} never sees it. Live instawp,
   * measured after the wake-queue fix had already removed the largest source of that activity: 18 sessions
   * still `running`, 15 of them interactive, ages **1007 h / 266 h / 263 h / 166 h / 120 h** — and every
   * one reporting only 18–24 h idle, so the 72 h reaper skipped them on every tick. The oldest had been
   * open **42 days**.
   *
   * Age is the honest question for those: not "has it been quiet long enough" but "has this been open
   * longer than any real piece of work". Like the ceilings above it, this one **overrides** the claimed and
   * blocked-on-a-human exemptions — past it the session is abandoned by definition — but it never cuts one
   * with somebody **attached**, which remains the only unconditional exemption in the sweep.
   *
   * Default **168 h** (7 days): comfortably longer than the 72 h idle/claim/blocked ceilings, so it only
   * ever catches what they structurally cannot. Clamped 1 h–90 d; `0` disables.
   */
  interactiveMaxHours(): number {
    const n = Number(this.getRow(INTERACTIVE_MAX_HOURS_KEY)?.value);
    if (!Number.isFinite(n)) return 168; // unset → default
    if (n <= 0) return 0;                // explicit 0 → disabled
    return Math.min(Math.max(Math.round(n), 1), 24 * 90);
  }

  setInteractiveMaxHours(hours: number, by?: string): number {
    const n = Number(hours);
    const clamped = !Number.isFinite(n) || n < 0 ? 168 : n === 0 ? 0 : Math.min(Math.max(Math.round(n), 1), 24 * 90);
    this.set(INTERACTIVE_MAX_HOURS_KEY, String(clamped), by);
    return this.interactiveMaxHours();
  }

  setClaimedMaxHours(hours: number, by?: string): number {
    const n = Number(hours);
    const clamped = !Number.isFinite(n) || n < 0 ? 72 : n === 0 ? 0 : Math.min(Math.max(Math.round(n), 1), 24 * 30);
    this.set(CLAIMED_MAX_HOURS_KEY, String(clamped), by);
    return this.claimedMaxHours();
  }

  /** Minutes after which a headless/unattended run that has made ZERO progress — never a completed turn
   *  (`last_activity` NULL) AND never a single governed tool call (`gate.attempt`) — is reaped as
   *  `stuck-no-progress`. This is the fast net for a run that never actually STARTED: the account hit its
   *  Claude usage limit ("you've hit your weekly limit" → zero tools), a trust-dialog hang, or a lost
   *  prompt. Without it such a zombie only clears at the 24 h `unattendedMaxHours` ceiling — for a whole
   *  day it holds a ~500 MB claude process + a concurrency-cap slot, and during a usage-limit window every
   *  cron tick spawns another. A genuinely-working long first turn emits `gate.attempt` on its first tool,
   *  so it is NOT caught (the zero-tool signal is what distinguishes "hung" from "busy"). Default **30 min**;
   *  clamped 5 min–24 h; `0` disables. */
  unattendedNoProgressMinutes(): number {
    const n = Number(this.getRow(UNATTENDED_NO_PROGRESS_MIN_KEY)?.value);
    if (!Number.isFinite(n)) return 30; // unset → default
    if (n <= 0) return 0;               // explicit 0 → disabled
    return Math.min(Math.max(Math.round(n), 5), 24 * 60);
  }

  setUnattendedNoProgressMinutes(minutes: number, by?: string): number {
    const n = Number(minutes);
    const clamped = !Number.isFinite(n) || n < 0 ? 30 : n === 0 ? 0 : Math.min(Math.max(Math.round(n), 5), 24 * 60);
    this.set(UNATTENDED_NO_PROGRESS_MIN_KEY, String(clamped), by);
    return this.unattendedNoProgressMinutes();
  }

  // ── kill switch (workspace emergency stop) ───────────────────────────────────────
  // A single boolean that, when engaged, makes the gate deny EVERY action across the whole workspace
  // (governance-model.md — the operational control we lacked). Reversible: clear it and agents resume.

  /** Current emergency-stop state (defaults to disengaged). */
  killSwitch(): KillSwitchState {
    const row = this.getRow(KILL_SWITCH_KEY);
    if (!row?.value) return { engaged: false };
    try {
      const v = JSON.parse(row.value) as { engaged?: boolean; reason?: string };
      return { engaged: !!v.engaged, reason: v.reason, updatedAt: row.updated_at, updatedBy: row.updated_by ?? undefined };
    } catch {
      return { engaged: false, updatedAt: row.updated_at, updatedBy: row.updated_by ?? undefined };
    }
  }

  /** Engage or release the emergency stop. */
  setKillSwitch(engaged: boolean, reason: string | undefined, by?: string): KillSwitchState {
    this.set(KILL_SWITCH_KEY, JSON.stringify({ engaged: !!engaged, reason: reason?.trim() || undefined }), by);
    return this.killSwitch();
  }

  // ── suppressed built-in agents (durable removal tombstone) ───────────────────────
  // A built-in agent is seeded from the catalog into the data home on boot, so deleting its folder
  // isn't durable — the next boot restores it. When an admin deletes one we record its id here as a
  // tombstone; `seedBuiltinAgents` skips any id on this list, so the removal sticks. Re-installing the
  // agent from the library clears the tombstone.

  /** The built-in agent ids an admin has deleted (so boot won't re-seed them). */
  suppressedBuiltins(): string[] {
    const raw = this.getRow(SUPPRESSED_BUILTINS_KEY)?.value;
    if (!raw) return [];
    try {
      const v = JSON.parse(raw) as unknown;
      return Array.isArray(v) ? [...new Set(v.map(String).filter(Boolean))] : [];
    } catch {
      return [];
    }
  }

  /** Tombstone a built-in id so boot won't re-seed it. Idempotent. */
  suppressBuiltin(id: string, by?: string): string[] {
    const next = [...new Set([...this.suppressedBuiltins(), id])];
    this.set(SUPPRESSED_BUILTINS_KEY, JSON.stringify(next), by);
    return next;
  }

  /** Clear a built-in's tombstone (e.g. on re-install), so boot seeds it again. Idempotent. */
  unsuppressBuiltin(id: string, by?: string): string[] {
    const next = this.suppressedBuiltins().filter((x) => x !== id);
    this.set(SUPPRESSED_BUILTINS_KEY, JSON.stringify(next), by);
    return next;
  }

}
