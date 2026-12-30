/**
 * The per-workspace database. One SQLite file per data home (`<home>/agent-os.db`), opened
 * through Node's built-in `node:sqlite` — so the OS keeps its zero-dependency stance while
 * gaining real, queryable, restart-surviving storage for everything the live console touches:
 * the team & login tables, agent assignments, connectors, terminal sessions, the inbox feed,
 * approvals, and an audit mirror.
 *
 * The DB is per home (like the tmux socket and audit dir) so multiple instances never collide.
 * It is the single connection the stores share; each store owns its own tables.
 */
import { createHash } from 'crypto';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'fs';
import * as path from 'path';

export type Db = DatabaseSync;

/** Open (creating if needed) the workspace DB at `file` and run idempotent migrations. */
export function openDb(file: string): Db {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  migrate(db);
  return db;
}

/** All tables, created if absent. Adding a column later = a new `ALTER TABLE … IF NOT…` here. */
function migrate(db: Db): void {
  db.exec(`
    -- People with access to this workspace.
    CREATE TABLE IF NOT EXISTS members (
      id         TEXT PRIMARY KEY,
      email      TEXT UNIQUE NOT NULL,
      name       TEXT NOT NULL,
      role       TEXT NOT NULL,           -- owner | admin | member
      status     TEXT NOT NULL,           -- invited | active
      created_at INTEGER NOT NULL
    );

    -- One-time magic-link tokens (invite a new member OR re-auth an existing one).
    CREATE TABLE IF NOT EXISTS invites (
      token       TEXT PRIMARY KEY,
      email       TEXT NOT NULL,
      role        TEXT NOT NULL,
      invited_by  TEXT,
      created_at  INTEGER NOT NULL,
      expires_at  INTEGER NOT NULL,
      accepted_at INTEGER
    );

    -- Login sessions (the aos_sid cookie). Distinct from terminal/tmux sessions below.
    CREATE TABLE IF NOT EXISTS auth_sessions (
      sid        TEXT PRIMARY KEY,
      member_id  TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

    -- Which roles / members may run a given agent. JSON-text arrays.
    CREATE TABLE IF NOT EXISTS assignments (
      agent_id        TEXT PRIMARY KEY,
      allowed_roles   TEXT NOT NULL,      -- JSON string[]
      allowed_members TEXT NOT NULL       -- JSON string[] (member ids)
    );

    -- The identity map: external accounts (Slack/Discord/email/github) a member is known by. This is
    -- the join key a chat trigger uses to run AS the right person. PRIMARY KEY (provider, external_id)
    -- guarantees one external id resolves to at most ONE member, so run-as is never ambiguous. Cleaned
    -- up when the member is removed (TeamStore.removeMember).
    CREATE TABLE IF NOT EXISTS member_identities (
      provider    TEXT NOT NULL,          -- slack | discord | telegram | email | github
      external_id TEXT NOT NULL,          -- the provider-side id/handle
      member_id   TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      created_by  TEXT,
      PRIMARY KEY (provider, external_id)
    );
    CREATE INDEX IF NOT EXISTS idx_member_identities_member ON member_identities (member_id);

    -- Two-factor sign-in (TOTP) per member — src/governance/mfa.ts. secret/pending_secret are sealed
    -- under the vault master key (never plaintext: an agent's shell can reach this file); recovery codes
    -- are stored only as tokenAtRest hashes. last_step blocks replay of an already-used code.
    -- nag_dismissed_at drives the "turn on 2FA" reminder cadence (Settings → Governance).
    CREATE TABLE IF NOT EXISTS member_mfa (
      member_id        TEXT PRIMARY KEY,
      secret           TEXT,
      enabled_at       INTEGER,
      last_step        INTEGER,
      recovery         TEXT NOT NULL DEFAULT '[]',
      pending_secret   TEXT,
      pending_at       INTEGER,
      nag_dismissed_at INTEGER
    );

    -- User-registered MCP connectors (Slack / GitHub / Composio / …) + the credentials they carry.
    -- stdio connectors use command/args/env; remote (http|sse) connectors use url/headers.
    CREATE TABLE IF NOT EXISTS connectors (
      id          TEXT PRIMARY KEY,
      type        TEXT NOT NULL,
      label       TEXT NOT NULL,
      description TEXT NOT NULL,
      transport   TEXT NOT NULL DEFAULT 'stdio',  -- stdio | http | sse
      command     TEXT NOT NULL,
      args        TEXT NOT NULL,          -- JSON string[]
      url         TEXT NOT NULL DEFAULT '',       -- remote: MCP endpoint URL
      headers     TEXT NOT NULL DEFAULT '{}',     -- remote: JSON Record<string,string> (auth headers)
      env         TEXT NOT NULL,          -- JSON Record<string,string>
      enabled     INTEGER NOT NULL,       -- 0 | 1
      scope       TEXT NOT NULL DEFAULT 'org',    -- org (company-wide) | personal (one member's own)
      owner_member_id TEXT,               -- the owning member (personal scope only; NULL for org)
      created_at  INTEGER NOT NULL
    );

    -- Composio connections a member has marked "available to the team" (composio-shares.ts). A
    -- connected account's owning entity is immutable on Composio's side, so sharing can't be a move —
    -- it's this marker, enforced at launch by minting an extra Tool Router session under the OWNER's
    -- entity that is allowlisted to its toolkit and pinned to its id. One row = one shared connection.
    CREATE TABLE IF NOT EXISTS composio_shares (
      id              TEXT PRIMARY KEY,       -- the Composio connected-account id (ca_…)
      toolkit         TEXT NOT NULL,          -- toolkit slug (gmail, linkedin, …) — the allowlist entry
      user_id         TEXT NOT NULL,          -- the Composio entity that owns it (the owner's email)
      owner_member_id TEXT NOT NULL,          -- our member id for that owner (prunes with the member)
      name            TEXT NOT NULL DEFAULT '', -- handle/alias at share time, for display
      shared_by       TEXT NOT NULL,          -- email of whoever flipped the switch
      created_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_composio_shares_owner ON composio_shares (owner_member_id);

    -- What each Composio connected account REALLY is (composio-identity.ts). Composio's entity id says
    -- whose SCOPE an account sits in (service:<tenant> = company, an email = that member's own) — it
    -- says nothing about which third-party account is actually behind it, and the API redacts the token
    -- payload. So a company Google Sheets connection can be an individual's personal Google account, and
    -- for a long time nothing anywhere recorded that: the console showed the opaque Composio word-id and
    -- agents acted through it blind. This caches the account the Tool Router itself reports
    -- (current_user_info), plus the live status, so both the console and every agent's prompt can name
    -- the real identity without a round trip. Cache only — Composio remains the source of truth.
    CREATE TABLE IF NOT EXISTS composio_identities (
      id         TEXT PRIMARY KEY,        -- the Composio connected-account id (ca_…)
      user_id    TEXT NOT NULL,           -- the Composio entity it sits under (scope, not identity)
      toolkit    TEXT NOT NULL,           -- toolkit slug (gmail, googlesheets, …)
      account    TEXT NOT NULL DEFAULT '',-- the REAL account behind it (email / login / account name)
      status     TEXT NOT NULL DEFAULT '',-- last seen status (ACTIVE / EXPIRED / …)
      checked_at INTEGER NOT NULL,        -- when we last resolved it
      notified_at INTEGER                 -- when we last told a human it had expired (dedupes the card)
    );
    CREATE INDEX IF NOT EXISTS idx_composio_identities_user ON composio_identities (user_id);

    -- Company Composio connections that are really ONE person's account (composio-claims.ts) — the exact
    -- inverse of composio_shares. Someone completes the hosted OAuth on the company shelf while signed in
    -- to their own Google/Slack account, and the result is a connection every agent can act through
    -- wearing that individual's identity. The entity is immutable on Composio's side, so this cannot be a
    -- move: it is a marker the launcher enforces by minting everyone ELSE's company session without it.
    CREATE TABLE IF NOT EXISTS composio_claims (
      id         TEXT PRIMARY KEY,       -- the Composio connected-account id (ca_...) on the company entity
      toolkit    TEXT NOT NULL,          -- toolkit slug — what gets disabled or re-pinned for everyone else
      user_id    TEXT NOT NULL,          -- the company service entity (unchanged; it cannot be moved)
      member_id  TEXT NOT NULL,          -- the member it really belongs to (prunes with the member)
      account    TEXT NOT NULL DEFAULT '', -- resolved account at claim time, for display
      claimed_by TEXT NOT NULL,          -- email of the owner/admin who filed it
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_composio_claims_member ON composio_claims (member_id);

    -- Host connections — reachable destinations (SSH box / internal HTTP / DB) an agent may talk to,
    -- as a first-class governed thing (docs/host-connections-plan.md). Phase 2a stores them; the
    -- governance that reads them (net.connect/ssh.exec + allow-list) is Phase 2b. Mirrors connectors'
    -- org/personal/shared ownership. Column is "pattern" (match is a SQLite keyword) = destination matcher.
    CREATE TABLE IF NOT EXISTS hosts (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      pattern     TEXT NOT NULL,                 -- hostname glob | CIDR | host[:port]
      protocol    TEXT NOT NULL DEFAULT 'any',   -- ssh | http | postgres | any
      credential  TEXT NOT NULL DEFAULT '',      -- vault ref (secret:KEY); injected at launch in Phase 2c
      posture     TEXT NOT NULL DEFAULT 'ask',   -- allow | ask | never (default tier for reaching this host)
      enabled     INTEGER NOT NULL DEFAULT 1,    -- 0 | 1
      scope       TEXT NOT NULL DEFAULT 'org',   -- org (company-wide) | personal (one member's own)
      owner_member_id TEXT,                      -- the owning member (personal scope only; NULL for org)
      shared      INTEGER NOT NULL DEFAULT 0,    -- a personal host shared with the whole team
      proposed    INTEGER NOT NULL DEFAULT 0,    -- proposed by an agent (host_propose), inactive until an owner/admin publishes
      proposed_by TEXT,                          -- the proposing agent (agent:<id>)
      proposed_reason TEXT,                      -- the agent's stated reason (shown on the review card)
      created_at  INTEGER NOT NULL
    );

    -- Auto-approval list — "always approve THIS action" by decision-brief signature (auto-approvals.ts).
    -- A pending APPROVE whose signature is here is cleared without a card. Never sees a deny (never-tier).
    CREATE TABLE IF NOT EXISTS auto_approvals (
      id          TEXT PRIMARY KEY,
      signature   TEXT NOT NULL UNIQUE,          -- the brief signature (capability|verb|targetKind|key)
      capability  TEXT NOT NULL,
      label       TEXT NOT NULL,                 -- human phrase for the Settings list
      example     TEXT,                          -- an example headline from the source approval
      added_by    TEXT NOT NULL,                 -- member email
      added_at    INTEGER NOT NULL,
      hits        INTEGER NOT NULL DEFAULT 0,    -- times it has auto-cleared an approval
      last_hit_at INTEGER
    );

    -- Terminal-native agent sessions (each a tmux shell).
    CREATE TABLE IF NOT EXISTS term_sessions (
      id         TEXT PRIMARY KEY,
      agent      TEXT NOT NULL,
      title      TEXT NOT NULL,
      task       TEXT NOT NULL,
      tmux       TEXT NOT NULL,
      status     TEXT NOT NULL,           -- running | done | stopped | crashed
      spawned_by TEXT,                    -- member id
      secret     TEXT,                    -- per-session bearer for the loopback agent endpoints (0d)
      created_at INTEGER NOT NULL
    );

    -- The inbox feed: tasks · updates · approvals.
    CREATE TABLE IF NOT EXISTS messages (
      id          TEXT PRIMARY KEY,
      type        TEXT NOT NULL,          -- task | update | approval
      session_id  TEXT NOT NULL,
      agent       TEXT NOT NULL,
      title       TEXT NOT NULL,
      body        TEXT NOT NULL,
      status      TEXT NOT NULL,          -- open | pending | approved | rejected
      approval_id TEXT,
      capability  TEXT,
      args        TEXT,                   -- JSON
      level       TEXT,                   -- head | owner
      created_at  INTEGER NOT NULL
    );

    -- Agent→human questions (the ask-human channel). Like approvals, the blocking promise is an
    -- in-memory waiter; status/answer derive from this row so the inbox self-heals across restarts.
    CREATE TABLE IF NOT EXISTS questions (
      id          TEXT PRIMARY KEY,
      run_id      TEXT NOT NULL,           -- session id
      tenant      TEXT NOT NULL,
      agent       TEXT NOT NULL,
      prompt      TEXT NOT NULL,
      status      TEXT NOT NULL,           -- pending | answered
      answer      TEXT,
      answered_by TEXT,
      created_at  INTEGER NOT NULL,
      answered_at INTEGER
    );

    -- Agent-to-agent questions (the ask-agent channel): a live agent delegates a question/task to another
    -- agent and blocks on the answer — the machine-facing sibling of the questions table. The delegate runs
    -- as a one-off governed session (delegate_run_id) that answers via the answer tool; the caller polls this
    -- row. No board/inbox surface — it's an ephemeral request/response, not a durable task.
    CREATE TABLE IF NOT EXISTS agent_asks (
      id              TEXT PRIMARY KEY,
      tenant          TEXT NOT NULL,
      caller_run_id   TEXT NOT NULL,          -- the asking agent's session id
      caller_agent    TEXT NOT NULL,
      target_agent    TEXT NOT NULL,          -- the agent asked
      question        TEXT NOT NULL,
      status          TEXT NOT NULL,          -- pending | answered | failed
      answer          TEXT,
      delegate_run_id TEXT,                   -- the spawned delegate session that answers
      run_as          TEXT,                   -- accountable human (run-as passthrough), NULL = company
      created_at      INTEGER NOT NULL,
      answered_at     INTEGER
    );

    -- Approval requests routed by policy and resolved by an owner/admin.
    CREATE TABLE IF NOT EXISTS approvals (
      id          TEXT PRIMARY KEY,
      run_id      TEXT NOT NULL,
      tenant      TEXT NOT NULL,
      level       TEXT NOT NULL,          -- head | owner
      capability  TEXT NOT NULL,
      args        TEXT NOT NULL,          -- JSON
      reasoning   TEXT,
      reason      TEXT NOT NULL,
      status      TEXT NOT NULL,          -- pending | approved | rejected
      resolved_by TEXT,
      created_at  INTEGER NOT NULL
    );

    -- Automations: triggers that auto-invoke agent sessions (cron schedule or inbound webhook).
    CREATE TABLE IF NOT EXISTS automations (
      id              TEXT PRIMARY KEY,
      agent_id        TEXT NOT NULL,
      name            TEXT NOT NULL,
      type            TEXT NOT NULL,      -- cron | webhook | composio | slack
      schedule        TEXT,               -- 5-field cron expression (cron type)
      secret          TEXT,               -- shared key for /hooks/<id> (webhook type)
      task            TEXT NOT NULL,      -- task template for the spawned session
      enabled         INTEGER NOT NULL,   -- 0 | 1
      mode            TEXT NOT NULL DEFAULT 'interactive',  -- interactive | headless
      created_by      TEXT,               -- member id
      created_at      INTEGER NOT NULL,
      last_fired_at   INTEGER,
      last_session_id TEXT
    );

    -- Native Slack egress binding: the channel/thread a Slack-triggered session should reply into.
    -- Written when a slack automation spawns a session; read by the agentos slack_reply tool so the
    -- agent posts back to the SAME thread without ever being handed (or able to spoof) a channel id.
    CREATE TABLE IF NOT EXISTS slack_threads (
      session_id TEXT PRIMARY KEY,
      channel    TEXT NOT NULL,
      thread_ts  TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    -- Every Slack thread the bot is PART OF, keyed by the thread itself rather than by session.
    -- slack_threads is keyed by session_id (one reply target per run) and is written only when a
    -- message TRIGGERS a run — so a thread the bot itself opened (a cron report posted with slack_send,
    -- a proactive nudge) had no row, and a human replying in it was dropped as unaddressed chatter. This
    -- table is the "have we spoken here" index: a reply in any thread listed here is addressed to us,
    -- even when the run that posted has long since ended.
    CREATE TABLE IF NOT EXISTS slack_bot_threads (
      channel    TEXT NOT NULL,
      thread_ts  TEXT NOT NULL,
      session_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (channel, thread_ts)
    );
    CREATE INDEX IF NOT EXISTS idx_slack_bot_threads_session ON slack_bot_threads (session_id);

    -- Native Discord egress binding (the analogue of slack_threads): the channel + message a
    -- Discord-triggered session should reply into. Written when a discord automation spawns a session;
    -- read by the agentos discord_reply tool so the agent posts back to the SAME channel as a reply to
    -- the triggering message, without ever being handed (or able to spoof) a channel id.
    CREATE TABLE IF NOT EXISTS discord_threads (
      session_id TEXT PRIMARY KEY,
      channel    TEXT NOT NULL,
      message_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    -- Every message the BOT has posted to Discord, keyed by the message itself. Discord's analogue of
    -- slack_bot_threads: there is no thread root on a plain channel post, but a human replying to one of
    -- our messages carries message_reference.message_id, and that reference is the targeting signal —
    -- a reply to something an agent wrote is addressed to that agent, @mention or not. Without this a
    -- proactive discord_send (a cron report) was a dead end: every reply under it was dropped as
    -- ordinary guild chatter.
    CREATE TABLE IF NOT EXISTS discord_bot_messages (
      channel    TEXT NOT NULL,
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (channel, message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_discord_bot_messages_session ON discord_bot_messages (session_id);

    -- Native ClickUp egress binding (the analogue of slack_threads): the task a ClickUp-triggered
    -- session should reply into. Written when a /agentname comment on a task spawns a session; read by
    -- the agentos clickup_reply tool so the agent posts its answer back as a comment on the SAME task,
    -- without ever being handed (or able to spoof) a task id.
    CREATE TABLE IF NOT EXISTS clickup_threads (
      session_id TEXT PRIMARY KEY,
      task_id    TEXT NOT NULL,
      comment_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    -- Webhook ingress bookkeeping (src/edge/webhook-ingress.ts). Deliveries a webhook automation has
    -- already accepted, so a source's retry (or an at-least-once re-delivery) is acknowledged instead of
    -- spawning a second run for the same event. Pruned on write past DEDUPE_TTL_MS — this is a short
    -- retry-absorbing window, not a permanent ledger; the audit trail is the durable record.
    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      automation_id TEXT NOT NULL,
      delivery_key  TEXT NOT NULL,
      session_id    TEXT,              -- the run it started (NULL when it continued an existing one)
      created_at    INTEGER NOT NULL,
      PRIMARY KEY (automation_id, delivery_key)
    );
    CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_ts ON webhook_deliveries (created_at);

    -- Which session is handling a given source-side conversation (ticket/issue id), so a follow-up event
    -- on that conversation continues THAT run instead of racing a second agent onto the same ticket. The
    -- webhook analogue of slack_threads/clickup_threads, keyed by the source's own id rather than ours.
    CREATE TABLE IF NOT EXISTS webhook_threads (
      automation_id TEXT NOT NULL,
      thread_key    TEXT NOT NULL,
      session_id    TEXT NOT NULL,
      created_at    INTEGER NOT NULL,
      PRIMARY KEY (automation_id, thread_key)
    );
    CREATE INDEX IF NOT EXISTS idx_webhook_threads_session ON webhook_threads (session_id);

    -- Native Telegram egress binding (the analogue of discord_threads): the chat (+ forum topic +
    -- triggering message) a Telegram-triggered session should reply into. Written when a telegram
    -- automation / chat run spawns a session; read by the agentos telegram_reply tool so the agent posts
    -- back to the SAME chat as a reply, without ever being handed (or able to spoof) a chat id.
    -- message_thread_id is the supergroup forum-topic id ('' when none); message_id is the reply target.
    CREATE TABLE IF NOT EXISTS telegram_threads (
      session_id        TEXT PRIMARY KEY,
      chat_id           TEXT NOT NULL,
      message_thread_id TEXT NOT NULL,
      message_id        TEXT NOT NULL,
      created_at        INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_telegram_threads_chat ON telegram_threads (chat_id, message_thread_id);

    -- Binds an ask_human question to the Slack/Discord DM we sent about it, so the human can answer by
    -- REPLYING in that DM (not just via the web Inbox). Written when the question is DM'd (one row per
    -- provider we notified); read on an inbound DM: the sender's external id → the newest still-pending
    -- bound question, which we then answer. Keyed (question_id, provider); a question drops out of the
    -- match once it's no longer pending (join on questions.status), so no cleanup is needed.
    CREATE TABLE IF NOT EXISTS question_dms (
      question_id TEXT NOT NULL,
      tenant      TEXT NOT NULL,
      provider    TEXT NOT NULL,          -- 'slack' | 'discord'
      external_id TEXT NOT NULL,          -- the recipient's Slack/Discord user id (the DM sender on reply)
      member_id   TEXT,                   -- the member we DM'd (for the answered-by attribution)
      created_at  INTEGER NOT NULL,
      PRIMARY KEY (question_id, provider)
    );
    CREATE INDEX IF NOT EXISTS idx_question_dms_lookup ON question_dms (provider, external_id, created_at);

    -- The approval-side twin of question_dms: binds an approval card to the Slack/Discord DM we sent
    -- whoever can approve it, so a human can APPROVE/REJECT by REPLYING in that DM (not just via the web
    -- Inbox). Written when the approval is DM'd (one row per approver × provider); read on an inbound DM:
    -- the sender's external id → the newest still-pending bound approval, whose reply text (approve/deny)
    -- resolves the gate. Keyed (approval_id, provider, external_id) so several approvers can each be bound;
    -- an approval drops out of the match once it's no longer pending (join on approvals.status), no cleanup.
    CREATE TABLE IF NOT EXISTS approval_dms (
      approval_id TEXT NOT NULL,
      tenant      TEXT NOT NULL,
      provider    TEXT NOT NULL,          -- 'slack' | 'discord'
      external_id TEXT NOT NULL,          -- the approver's Slack/Discord user id (the DM sender on reply)
      member_id   TEXT,                   -- the member we DM'd (for the resolved-by attribution)
      created_at  INTEGER NOT NULL,
      PRIMARY KEY (approval_id, provider, external_id)
    );
    CREATE INDEX IF NOT EXISTS idx_approval_dms_lookup ON approval_dms (provider, external_id, created_at);

    -- The task-side twin of question_dms: binds a task that is BLOCKED ON A HUMAN to the Slack/Discord DM
    -- we sent its owner, so they can unblock it by REPLYING in that DM — their reply becomes the task's
    -- next comment and the task goes back to 'todo' (and, for an auto-dispatch agent task, straight back
    -- out to a session). Before this the blocked notification was the one pending-decision DM with no
    -- inbound half at all: the human was told they were needed and given nothing to answer with, so every
    -- unblock meant opening the console and hand-flipping a status dropdown.
    -- Keyed (task_id, provider, external_id) like approval_dms, so several recipients can each be bound; a
    -- task drops out of the match once it is no longer blocked (join on tasks.status), so no cleanup.
    CREATE TABLE IF NOT EXISTS task_dms (
      task_id     TEXT NOT NULL,
      tenant      TEXT NOT NULL,
      provider    TEXT NOT NULL,          -- 'slack' | 'discord' | 'telegram'
      external_id TEXT NOT NULL,          -- the recipient's chat user id (the DM sender on reply)
      member_id   TEXT,                   -- the member we DM'd (for the unblocked-by attribution)
      created_at  INTEGER NOT NULL,
      PRIMARY KEY (task_id, provider, external_id)
    );
    CREATE INDEX IF NOT EXISTS idx_task_dms_lookup ON task_dms (provider, external_id, created_at);

    -- The third DM binding, and the general one: binds a SESSION to a Slack/Discord DM we sent someone
    -- ABOUT that run, so a reply in that DM reaches the run instead of the /agent router. question_dms
    -- and approval_dms cover the two cases where the DM carries a pending DECISION; this covers every
    -- other notice a run pushes at a human — an agent's notify, "your run finished / crashed" — which
    -- were one-way: the human was pinged, replied, and their reply either vanished or spawned a FRESH
    -- session with none of the context. Written when such a notice is DM'd (one row per recipient ×
    -- provider); read on an inbound DM: the sender's external id → the newest recently-bound resumable
    -- session, which the message is then delivered into (see Automations.continueSessionDm).
    --
    -- Unlike its two siblings there is no status column to join against — a session is never "no longer
    -- pending" — so the match is bounded by TIME instead (SESSION_DM_WINDOW_MS in terminal.ts): a binding
    -- goes stale rather than being cleaned up, and an out-of-the-blue DM long after the notice falls
    -- through to the router the way it always did.
    CREATE TABLE IF NOT EXISTS session_dms (
      session_id  TEXT NOT NULL,
      tenant      TEXT NOT NULL,
      provider    TEXT NOT NULL,          -- 'slack' | 'discord'
      external_id TEXT NOT NULL,          -- the recipient's Slack/Discord user id (the DM sender on reply)
      member_id   TEXT,                   -- the member we DM'd (re-checked for visibility on the way back in)
      created_at  INTEGER NOT NULL,
      PRIMARY KEY (session_id, provider, external_id)
    );
    CREATE INDEX IF NOT EXISTS idx_session_dms_lookup ON session_dms (provider, external_id, created_at);

    -- WHICH notification a DM reply answers. The four bindings above are keyed by RECIPIENT, so an inbound
    -- DM could only ever be matched to "the newest thing we pinged this person about" — and a person with
    -- two agents pinging them had their reply to the first one delivered to the second (or swallowed as
    -- the answer to an unrelated pending question, because the lanes are also tried in a fixed order).
    -- A chat reply names the message it replies to (Discord message_reference.message_id), so each DM
    -- we send is recorded here with what it was ABOUT; an inbound reply that carries a reference is then
    -- routed to exactly that approval / question / task / run. kind = 'notice' marks a DM with nothing
    -- behind it (an insight alert, an overdue task): a reply to one must not fall into another agent's
    -- pending question either. See TerminalManager.dmReplyTarget.
    CREATE TABLE IF NOT EXISTS dm_refs (
      provider    TEXT NOT NULL,          -- 'discord' | 'slack' (message ts) | 'telegram' (chat:message id)
      message_id  TEXT NOT NULL,          -- the DM message WE posted
      external_id TEXT NOT NULL,          -- who we sent it to (must equal the replier)
      kind        TEXT NOT NULL,          -- 'approval' | 'question' | 'task' | 'session' | 'notice'
      ref_id      TEXT,                   -- approval / question / task id ('' for session + notice)
      session_id  TEXT,                   -- the run behind it, when there is one
      created_at  INTEGER NOT NULL,
      PRIMARY KEY (provider, message_id)
    );

    -- One row per chat CONVERSATION (not per run): when a plain message continues it, is continued with
    -- a nudge, or starts fresh, and what the last ack offered. See src/edge/chat-continuity.ts.
    CREATE TABLE IF NOT EXISTS chat_convos (
      provider        TEXT NOT NULL,      -- 'slack' | 'discord' | 'telegram'
      conv_key        TEXT NOT NULL,      -- 'dm:<user id>' (Slack/Discord DM) | 'chat:<chat id>:<topic>' (Telegram)
      session_id      TEXT,               -- the run the last message went to
      prev_session_id TEXT,               -- the run a fresh start replaced (what 'continue' reopens)
      last_text       TEXT,               -- the last human message (what 'new' / 'continue' re-sends)
      offer           TEXT,               -- 'new' | 'continue' | '' : the escape the last ack offered
      offer_at        INTEGER,
      last_at         INTEGER NOT NULL,   -- last human message: the quiet-time anchor
      PRIMARY KEY (provider, conv_key)
    );

    -- Console chat ("Messages"): a ROOM is a durable conversation; kind 'dm' = one member + one agent
    -- (the member's "contact"). Messages live HERE, not in a session transcript, so the session behind a
    -- room can be reaped, resumed or replaced without the conversation changing. See src/edge/direct-messages.ts.
    CREATE TABLE IF NOT EXISTS chat_rooms (
      id              TEXT PRIMARY KEY,
      kind            TEXT NOT NULL DEFAULT 'dm',
      member_id       TEXT NOT NULL,          -- dm: the human side (owner of the contact)
      agent           TEXT NOT NULL,          -- dm: the agent side
      session_id      TEXT,                   -- the session currently carrying this room (hidden from the user)
      synced_turns    INTEGER NOT NULL DEFAULT 0,  -- transcript turns of session_id already folded into chat_messages
      synced_mark     TEXT,                   -- cheap "did anything change" signature of the last sync
      hidden          INTEGER NOT NULL DEFAULT 0,  -- contact removed (history kept)
      created_at      INTEGER NOT NULL,
      last_message_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_rooms_dm ON chat_rooms (member_id, agent) WHERE kind = 'dm';
    CREATE TABLE IF NOT EXISTS chat_messages (
      seq         INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id     TEXT NOT NULL,
      author_kind TEXT NOT NULL,              -- 'member' | 'agent'
      author_id   TEXT NOT NULL,
      body        TEXT NOT NULL,
      meta        TEXT,                       -- JSON: { steps: [...] } — the work behind an agent message
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_messages_room ON chat_messages (room_id, seq);
    -- Who is in a multi-party room (kind 'room'). An AGENT row is also that agent's LANE in the room: the
    -- session carrying it there, the transcript sync cursor, and how far into the room it has been shown.
    CREATE TABLE IF NOT EXISTS chat_participants (
      room_id      TEXT NOT NULL,
      kind         TEXT NOT NULL,             -- 'member' | 'agent'
      id           TEXT NOT NULL,
      session_id   TEXT,
      synced_turns INTEGER NOT NULL DEFAULT 0,
      synced_mark  TEXT,
      seen_seq     INTEGER NOT NULL DEFAULT 0,
      added_at     INTEGER NOT NULL,
      PRIMARY KEY (room_id, kind, id)
    );
    CREATE INDEX IF NOT EXISTS idx_chat_participants_who ON chat_participants (kind, id);
    -- Work a conversation started that outlives the turn: a background run ('bg') whose result is posted
    -- back when it ends, or a reminder ('remind') delivered at due_at.
    CREATE TABLE IF NOT EXISTS chat_jobs (
      id          TEXT PRIMARY KEY,
      room_id     TEXT NOT NULL,
      kind        TEXT NOT NULL,              -- 'bg' | 'remind'
      agent       TEXT NOT NULL DEFAULT '',
      member_id   TEXT NOT NULL,              -- who asked — the run-as of whatever it starts
      request     TEXT NOT NULL,
      session_id  TEXT,
      status      TEXT NOT NULL,              -- running | scheduled | done | failed | cancelled
      due_at      INTEGER,
      created_at  INTEGER NOT NULL,
      finished_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_chat_jobs_open ON chat_jobs (status, room_id);
    CREATE TABLE IF NOT EXISTS chat_reads (
      room_id       TEXT NOT NULL,
      member_id     TEXT NOT NULL,
      last_read_seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (room_id, member_id)
    );
    -- Emoji reactions: one row per (message, member, emoji). People only — an agent is never woken by one.
    CREATE TABLE IF NOT EXISTS chat_reactions (
      room_id    TEXT NOT NULL,
      seq        INTEGER NOT NULL,
      member_id  TEXT NOT NULL,
      emoji      TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (room_id, seq, member_id, emoji)
    );

    -- The deliverables gallery: artifacts agents explicitly publish (a PDF/Markdown/image now;
    -- a multi-file site/app later). Each row is a snapshot copied into <home>/artifacts/<id>/.
    -- Carries full provenance (session + agent + source) — the SAME shape as the messages table, so
    -- the inbox per-member visibility rule (canViewSpawn) scopes the gallery with no new logic.
    CREATE TABLE IF NOT EXISTS artifacts (
      id          TEXT PRIMARY KEY,
      session_id  TEXT NOT NULL,           -- which run produced it
      agent       TEXT NOT NULL,           -- which agent
      source      TEXT,                    -- member id | automation:<id> (the session's spawned_by)
      kind        TEXT NOT NULL,           -- 'file' now; 'site'/'app' later (multi-file/interactive)
      title       TEXT NOT NULL,
      description TEXT,
      filename    TEXT NOT NULL,           -- original basename / entry file (e.g. index.html)
      rel_path    TEXT NOT NULL,           -- path under <home>/artifacts/ (<id>/<filename>)
      mime        TEXT NOT NULL,
      bytes       INTEGER NOT NULL,
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_artifacts_created ON artifacts(created_at);

    -- In-flight video renders. Video generation is ASYNC (renders take minutes), so a request can't
    -- always complete inside one call: we persist the vendor job here so a background poller (the
    -- Automations tick) can finish it — surviving the initial poll cap AND a server restart. On
    -- completion the bytes are ingested into artifacts (kind=video) and artifact_id is set.
    -- provider_ref is an OPAQUE JSON handle (request id + poll url, etc.) so the row is vendor-neutral.
    CREATE TABLE IF NOT EXISTS video_jobs (
      id           TEXT PRIMARY KEY,        -- our job id
      session_id   TEXT NOT NULL,           -- run that requested it
      agent        TEXT NOT NULL,
      source       TEXT,                    -- run_as | automation:<id> (gallery + inbox provenance)
      backend      TEXT NOT NULL,           -- 'fal' | 'atlas' | 'replicate'
      model        TEXT NOT NULL,
      prompt       TEXT NOT NULL,
      provider_ref TEXT NOT NULL,           -- opaque JSON handle the adapter uses to poll
      status       TEXT NOT NULL,           -- 'rendering' | 'done' | 'failed' | 'expired'
      cost_usd     REAL,                    -- estimate until known; actual on completion
      artifact_id  TEXT,                    -- set once the finished video is ingested
      error        TEXT,
      attempts     INTEGER NOT NULL DEFAULT 0,  -- poll attempts (bounds the poller)
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL,
      expires_at   INTEGER NOT NULL         -- give up (mark 'expired') after this hard cap
    );
    CREATE INDEX IF NOT EXISTS idx_video_jobs_status ON video_jobs(status);

    -- Per-agent MCP tool usage, counted not evented (src/edge/tool-usage.ts). The loopback tools bypass
    -- the gate and only the writing ones audit anything, so READ tools were invisible; this is the
    -- histogram that makes "which tools does this agent use" answerable without doubling audit volume.
    CREATE TABLE IF NOT EXISTS tool_usage (
      tenant TEXT NOT NULL,
      agent  TEXT NOT NULL,
      tool   TEXT NOT NULL,
      day    TEXT NOT NULL,          -- YYYY-MM-DD, UTC
      n      INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (tenant, agent, tool, day)
    );

    -- A queryable mirror of the audit event stream (JSONL remains the durable system of record).
    CREATE TABLE IF NOT EXISTS audit_events (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      ts        INTEGER NOT NULL,
      run_id    TEXT NOT NULL,
      tenant    TEXT NOT NULL,
      type      TEXT NOT NULL,
      principal TEXT,
      data      TEXT NOT NULL             -- JSON
    );
    CREATE INDEX IF NOT EXISTS idx_audit_run ON audit_events(run_id);

    -- Workspace-wide settings (key→value). Holds the Company context injected into every
    -- claude-code agent, and a home for future instance-level config.
    CREATE TABLE IF NOT EXISTS settings (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      updated_by TEXT
    );

    -- The secrets vault — credentials encrypted at rest (AES-256-GCM; see src/edge/secret-crypto.ts).
    -- Namespaced by (tenant, principal, key); principal '*' = tenant-wide. Values are NEVER stored or
    -- returned in plaintext; value_enc is base64(iv ‖ tag ‖ ciphertext) under the workspace master key.
    CREATE TABLE IF NOT EXISTS secrets (
      tenant     TEXT NOT NULL,
      principal  TEXT NOT NULL,            -- agent/member principal, or '*' for tenant-wide
      key        TEXT NOT NULL,
      value_enc  TEXT NOT NULL,            -- base64(iv ‖ tag ‖ ciphertext)
      updated_at INTEGER NOT NULL,
      updated_by TEXT,                     -- the member email that set it
      PRIMARY KEY (tenant, principal, key)
    );

    -- Which agents a stored secret is INJECTED into (as a shell env var named after its key) at launch.
    -- The inverse view of an agent's manifest shellSecrets, managed from the Secrets page: assigning
    -- agent X to a secret makes the OS resolve the secret's value and export it into X's session shell,
    -- so a plain CLI authenticates without X's manifest listing it. owner is the secret's principal
    -- ((owner,key) -> which value to inject; '*' for a tenant-wide secret). No read-access change: this
    -- drives injection only, never secret_get. Rows for a since-deleted agent are harmless (never
    -- match a launch); cleaned up when the secret itself is deleted.
    CREATE TABLE IF NOT EXISTS secret_assignments (
      tenant TEXT NOT NULL,
      owner  TEXT NOT NULL,                 -- the secret's principal (its canonical location), '*' = tenant-wide
      key    TEXT NOT NULL,
      agent  TEXT NOT NULL,                 -- the agent id the secret is injected into at launch
      PRIMARY KEY (tenant, owner, key, agent)
    );

    -- Persistent agent memory (the SQLite backend of the memory plane). One row per memory,
    -- namespaced by (tenant, agent_id) so an agent only ever recalls its own.
    CREATE TABLE IF NOT EXISTS memories (
      id         TEXT PRIMARY KEY,
      tenant     TEXT NOT NULL,
      agent_id   TEXT NOT NULL,          -- the AUTHOR (provenance), even for shared rows
      content    TEXT NOT NULL,
      tags       TEXT NOT NULL,          -- JSON string[]
      type       TEXT,
      importance REAL,
      metadata   TEXT,                   -- JSON
      created_at INTEGER NOT NULL,
      scope      TEXT NOT NULL DEFAULT 'agent'  -- 'agent' (private to agent_id) | 'tenant' (shared tenant-wide)
    );
    CREATE INDEX IF NOT EXISTS idx_mem_agent ON memories(tenant, agent_id, created_at);
    -- Memories an external backend could not take; the row itself is in memories. See memory/mirror.ts.
    CREATE TABLE IF NOT EXISTS memory_outbox (id TEXT PRIMARY KEY, queued_at INTEGER NOT NULL, last_error TEXT);

    -- Full-text index over content+tags for ranked (bm25) recall. External-content FTS5:
    -- the virtual table holds only the index; triggers keep it in sync with the memories table.
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      content, tags, content='memories', content_rowid='rowid'
    );
    CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
      INSERT INTO memories_fts(rowid, content, tags) VALUES (new.rowid, new.content, new.tags);
    END;
    CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, content, tags) VALUES('delete', old.rowid, old.content, old.tags);
    END;
    CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, content, tags) VALUES('delete', old.rowid, old.content, old.tags);
      INSERT INTO memories_fts(rowid, content, tags) VALUES (new.rowid, new.content, new.tags);
    END;

    -- Knowledge base: the shared, tenant-wide, LIVING wiki (vs. memory's private per-agent state).
    -- One row per current page; the body also lives on disk at rel_path. Edits are non-destructive —
    -- every version is snapshotted into kb_revisions, so any change is auditable + revertable.
    CREATE TABLE IF NOT EXISTS kb_pages (
      id         TEXT PRIMARY KEY,
      tenant     TEXT NOT NULL,
      section    TEXT NOT NULL,            -- flat folder namespace, e.g. 'engineering'
      slug       TEXT NOT NULL,            -- url-safe; unique within (tenant, section)
      title      TEXT NOT NULL,
      tags       TEXT NOT NULL,            -- JSON string[]
      body       TEXT NOT NULL,            -- current markdown (mirror of the .md file for FTS + speed)
      rel_path   TEXT NOT NULL,            -- kb/<section>/<slug>.md
      rev        INTEGER NOT NULL,         -- current revision number (starts at 1)
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      updated_by TEXT NOT NULL,            -- member id | agent:<id> | automation:<id>
      read_count INTEGER NOT NULL DEFAULT 0, -- times an agent has fetched the page (auto-archive signal)
      last_read_at INTEGER                 -- when an agent last fetched it (epoch ms); NULL = never
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_kb_slug ON kb_pages(tenant, section, slug);

    -- Every prior version of a page. Append-only — the rollback + audit backbone.
    CREATE TABLE IF NOT EXISTS kb_revisions (
      id         TEXT PRIMARY KEY,
      page_id    TEXT NOT NULL,
      rev        INTEGER NOT NULL,
      title      TEXT NOT NULL,
      tags       TEXT NOT NULL,
      body       TEXT NOT NULL,            -- full snapshot (pages are small; cheap + simple)
      summary    TEXT,                     -- one-line "what changed" from the writer
      author     TEXT NOT NULL,            -- member id | agent:<id> | automation:<id>
      created_at INTEGER NOT NULL,
      UNIQUE(page_id, rev)
    );
    CREATE INDEX IF NOT EXISTS idx_kb_rev_page ON kb_revisions(page_id, rev);

    -- Agent config revision history: every prior version of an agent's "listing" (description, starter
    -- prompts, CLAUDE.md system prompt, tuning). Append-only full snapshots — the rollback + audit
    -- backbone that makes a self-editing agent safe (safety = reversibility, like the KB above).
    CREATE TABLE IF NOT EXISTS agent_revisions (
      id              TEXT PRIMARY KEY,
      tenant          TEXT NOT NULL,
      agent_id        TEXT NOT NULL,
      rev             INTEGER NOT NULL,
      description     TEXT NOT NULL,
      category        TEXT,
      icon            TEXT,
      model           TEXT,
      effort          TEXT,
      permission_mode TEXT,
      example_prompts TEXT NOT NULL,          -- JSON string[]
      shell_secrets   TEXT NOT NULL,          -- JSON string[]
      claude_md       TEXT NOT NULL,          -- full CLAUDE.md snapshot
      summary         TEXT,                   -- one-line "what changed"
      author          TEXT NOT NULL,          -- member email | agent:<id> | system
      created_at      INTEGER NOT NULL,
      UNIQUE(agent_id, rev)
    );
    CREATE INDEX IF NOT EXISTS idx_agent_rev ON agent_revisions(agent_id, rev);

    -- Full-document snapshots of the policy ruleset — the revert backbone for governance edits (human
    -- edits, "Always approve" learns, and owner-approved agent proposals). One rev counter per DB (the DB
    -- is already the tenant boundary). See src/state/policy-revisions.ts.
    CREATE TABLE IF NOT EXISTS policy_revisions (
      id          TEXT PRIMARY KEY,
      tenant      TEXT NOT NULL,
      rev         INTEGER NOT NULL,
      document    TEXT NOT NULL,          -- full PolicyDocument JSON snapshot
      summary     TEXT,                   -- one-line "what changed"
      author      TEXT NOT NULL,          -- member email | agent:<id> | system
      created_at  INTEGER NOT NULL,
      UNIQUE(rev)
    );

    -- FTS5 over title+tags+body for ranked search (mirrors memories_fts).
    CREATE VIRTUAL TABLE IF NOT EXISTS kb_fts USING fts5(
      title, tags, body, content='kb_pages', content_rowid='rowid'
    );
    CREATE TRIGGER IF NOT EXISTS kb_ai AFTER INSERT ON kb_pages BEGIN
      INSERT INTO kb_fts(rowid, title, tags, body) VALUES (new.rowid, new.title, new.tags, new.body);
    END;
    CREATE TRIGGER IF NOT EXISTS kb_ad AFTER DELETE ON kb_pages BEGIN
      INSERT INTO kb_fts(kb_fts, rowid, title, tags, body) VALUES('delete', old.rowid, old.title, old.tags, old.body);
    END;
    -- Scoped to content columns: a read_count/last_read_at bump on fetch must NOT re-tokenize the page.
    CREATE TRIGGER IF NOT EXISTS kb_au AFTER UPDATE OF title, tags, body ON kb_pages BEGIN
      INSERT INTO kb_fts(kb_fts, rowid, title, tags, body) VALUES('delete', old.rowid, old.title, old.tags, old.body);
      INSERT INTO kb_fts(rowid, title, tags, body) VALUES (new.rowid, new.title, new.tags, new.body);
    END;

    -- Tasks: the shared, tenant-wide, durable UNIT OF WORK — the noun between "a trigger fired" and
    -- "a session ran". Humans + agents co-own one board; a task with an agent assignee + auto_dispatch
    -- spawns a governed session that works it to completion. State is structured (status machine +
    -- activity log), so — unlike KB — there's no on-disk markdown mirror; the DB is the record.
    CREATE TABLE IF NOT EXISTS tasks (
      id            TEXT PRIMARY KEY,               -- short uuid (8)
      tenant        TEXT NOT NULL,
      title         TEXT NOT NULL,
      body          TEXT NOT NULL DEFAULT '',       -- markdown description / acceptance criteria
      status        TEXT NOT NULL DEFAULT 'todo',   -- proposed | todo | doing | blocked | done | cancelled
      priority      INTEGER NOT NULL DEFAULT 2,     -- 0 urgent … 3 low (sort key)
      labels        TEXT NOT NULL DEFAULT '[]',     -- JSON string[]
      assignee      TEXT,                           -- NULL (unassigned) | member id | 'agent:<id>'
      owner         TEXT,                           -- member id the dispatched session runs AS (run_as); NULL = company
      parent_id     TEXT,                           -- sub-task parent (nullable)
      mode          TEXT NOT NULL DEFAULT 'headless',-- how a dispatched session runs: headless | interactive
      model         TEXT,                           -- override the dispatched session's model (NULL = agent/workspace default)
      effort        TEXT,                           -- override the dispatched session's reasoning effort (low…max)
      auto_dispatch INTEGER NOT NULL DEFAULT 0,     -- 1 = the tick may spawn a session for it
      due_at        INTEGER,                        -- optional soft deadline (epoch ms)
      attempts      INTEGER NOT NULL DEFAULT 0,     -- dispatch attempts (backoff / give-up guard)
      last_session_id TEXT,                         -- the session currently/last working it (pile-up guard)
      created_by    TEXT NOT NULL,                  -- member id | 'agent:<id>'
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL,
      updated_by    TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_board ON tasks(tenant, status, priority);
    CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON tasks(tenant, assignee);
    CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id);

    -- Append-only activity log: comments, status changes, claims, dispatches, links. The Tasks analog
    -- of kb_revisions — a timeline, not full snapshots. This is the reversibility/audit backbone.
    CREATE TABLE IF NOT EXISTS task_events (
      id         TEXT PRIMARY KEY,
      task_id    TEXT NOT NULL,
      kind       TEXT NOT NULL,                     -- comment | status | claim | dispatch | assign | link
      body       TEXT,                              -- note text, or "todo→doing", or "task:<child>"
      author     TEXT NOT NULL,                     -- member id | 'agent:<id>' | 'automation:<id>' | 'system'
      session_id TEXT,                              -- the run that produced this event, when applicable
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_task_events ON task_events(task_id, created_at);

    -- FTS5 over title+body+labels for board search (mirrors kb_fts exactly).
    CREATE VIRTUAL TABLE IF NOT EXISTS tasks_fts USING fts5(
      title, body, labels, content='tasks', content_rowid='rowid'
    );
    CREATE TRIGGER IF NOT EXISTS tasks_ai AFTER INSERT ON tasks BEGIN
      INSERT INTO tasks_fts(rowid, title, body, labels) VALUES (new.rowid, new.title, new.body, new.labels);
    END;
    CREATE TRIGGER IF NOT EXISTS tasks_ad AFTER DELETE ON tasks BEGIN
      INSERT INTO tasks_fts(tasks_fts, rowid, title, body, labels) VALUES('delete', old.rowid, old.title, old.body, old.labels);
    END;
    CREATE TRIGGER IF NOT EXISTS tasks_au AFTER UPDATE ON tasks BEGIN
      INSERT INTO tasks_fts(tasks_fts, rowid, title, body, labels) VALUES('delete', old.rowid, old.title, old.body, old.labels);
      INSERT INTO tasks_fts(rowid, title, body, labels) VALUES (new.rowid, new.title, new.body, new.labels);
    END;

    -- Files attached to a task (humans upload from the console; agents snapshot from their working
    -- folder via task_attach). Each row is a file copied into <home>/task-attachments/<task_id>/<id>-
    -- <filename> — same on-disk snapshot model as artifacts, keyed to the task instead of a session.
    CREATE TABLE IF NOT EXISTS task_attachments (
      id          TEXT PRIMARY KEY,
      task_id     TEXT NOT NULL,
      tenant      TEXT NOT NULL,
      filename    TEXT NOT NULL,           -- original basename (display + download name)
      rel_path    TEXT NOT NULL,           -- path under <home>/task-attachments/ (<task_id>/<id>-<filename>)
      mime        TEXT NOT NULL,
      bytes       INTEGER NOT NULL,
      uploaded_by TEXT NOT NULL,           -- member id | 'agent:<id>'
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_task_attachments ON task_attachments(task_id, created_at);

    -- Cached GitHub PR status for the pull requests a task references (src/edge/task-prs.ts). The LINKS
    -- themselves are not stored — they're parsed out of the task's body/activity/Discussion on read, so
    -- they work retroactively and can't drift from what was actually written. This table is a pure CACHE
    -- of what GitHub says about each PR (every row is reconstructible with one API call), keyed by
    -- '<owner>/<repo>#<number>' lowercased and shared across the tasks that mention the same PR.
    CREATE TABLE IF NOT EXISTS github_prs (
      id         TEXT PRIMARY KEY,      -- '<owner>/<repo>#<number>' lowercased
      tenant     TEXT NOT NULL,
      owner      TEXT NOT NULL,
      repo       TEXT NOT NULL,
      number     INTEGER NOT NULL,
      url        TEXT NOT NULL,
      state      TEXT,                  -- open | closed (GitHub's own; merged is the flag below)
      draft      INTEGER,
      merged     INTEGER,
      title      TEXT,
      author     TEXT,                  -- GitHub login that opened it
      merged_at  INTEGER,
      updated_at INTEGER,               -- GitHub's updated_at (epoch ms)
      fetched_at INTEGER,               -- when WE last asked (drives the TTL)
      error      TEXT                   -- last failure, e.g. '404' = this workspace's token can't see it
    );

    -- Task dependencies: task_id is blocked by depends_on (both in this tenant). A task is READY to dispatch
    -- only when every depends_on is done/cancelled — the enforced-pipeline edge a strategist's plan sets.
    CREATE TABLE IF NOT EXISTS task_deps (
      task_id    TEXT NOT NULL,   -- the dependent (blocked) task
      depends_on TEXT NOT NULL,   -- the blocker it waits on
      PRIMARY KEY (task_id, depends_on)
    );
    CREATE INDEX IF NOT EXISTS idx_task_deps_on ON task_deps(depends_on);

    -- Goals — the strategic layer work ladders up to (Goal → Task → Session). Human-owned, tenant-wide,
    -- persistent. Mirrors the Tasks shape: db-only structured state + an append-only event log as the
    -- audit/rollback backbone (auto-apply + audited, no gate). Slice 2 links a task up via tasks.goal_id;
    -- v1 is the object + its own timeline. See docs/goals-plan.md.
    CREATE TABLE IF NOT EXISTS goals (
      id         TEXT PRIMARY KEY,               -- short uuid (8)
      tenant     TEXT NOT NULL,
      title      TEXT NOT NULL,
      body       TEXT NOT NULL DEFAULT '',       -- markdown "what / why"
      status     TEXT NOT NULL DEFAULT 'active', -- draft | active | achieved | abandoned
      target     TEXT,                           -- free-text target caption (v1); numeric metrics later
      owner      TEXT,                           -- member id accountable for the goal
      parent_id  TEXT,                           -- hierarchy: strategy → objective → key result (nullable)
      labels     TEXT NOT NULL DEFAULT '[]',     -- JSON string[]
      due_at     INTEGER,                        -- optional soft horizon (epoch ms)
      created_by TEXT NOT NULL,                  -- member id | 'agent:<id>'
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      updated_by TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_goals_board ON goals(tenant, status);
    CREATE INDEX IF NOT EXISTS idx_goals_parent ON goals(parent_id);

    -- Append-only activity log for a goal (status changes, edits, comments, task links) — the Goals
    -- analog of task_events / kb_revisions. The reversibility/audit backbone.
    CREATE TABLE IF NOT EXISTS goal_events (
      id         TEXT PRIMARY KEY,
      goal_id    TEXT NOT NULL,
      kind       TEXT NOT NULL,                  -- status | comment | edit | link
      body       TEXT,                           -- note text, or "active→achieved", or "task:<id>"
      author     TEXT NOT NULL,                  -- member id | 'agent:<id>' | 'system'
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_goal_events ON goal_events(goal_id, created_at);

    -- Measured readings of a goal's metric over time — the OUTCOME record, as opposed to goal_events
    -- (which records activity). A goal without readings can only be judged on whether work happened;
    -- with them it can be judged on whether the number moved. Append-only: a wrong reading is corrected
    -- by taking another one, never by editing history, because a metric someone can quietly rewrite is
    -- worth less than no metric at all.
    -- ── Retros: each agent reviews its own day and proposes changes to itself (docs/retro-plan.md) ──
    -- One row per retro (normally one per agent per day; a manual re-run adds another), skipped ones included, so "why didn't it run" has an answer. The pack is
    -- the deterministic evidence the run was handed; a finding may only cite session ids that are in it.
    CREATE TABLE IF NOT EXISTS retro_runs (
      id         TEXT PRIMARY KEY,
      agent      TEXT NOT NULL,
      day        TEXT NOT NULL,                 -- server-local YYYY-MM-DD the retro belongs to
      since      INTEGER NOT NULL,
      until      INTEGER NOT NULL,
      status     TEXT NOT NULL,                 -- skipped | running | done
      reason     TEXT,                          -- why it was skipped, or which triggers fired
      pack       TEXT NOT NULL,                 -- JSON RetroPack
      session_id TEXT,
      card_id    TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_retro_runs_agent ON retro_runs(agent, day);
    -- A finding = one proposed change, with the evidence it cites. Approval is decided by the SERVER.
    CREATE TABLE IF NOT EXISTS retro_findings (
      id           TEXT PRIMARY KEY,
      retro_id     TEXT NOT NULL,
      agent        TEXT NOT NULL,
      title        TEXT NOT NULL,
      reason       TEXT NOT NULL,
      evidence     TEXT NOT NULL,               -- JSON string[] of session ids (all from the retro's pack)
      action       TEXT NOT NULL,               -- v1: claude_md.edit
      placement    TEXT,                        -- the agent's case for it living in the prompt
      payload      TEXT NOT NULL,               -- JSON ClaudeMdPatch
      base_hash    TEXT,
      bytes_before INTEGER,
      bytes_after  INTEGER,
      approval     TEXT NOT NULL,               -- human | auto
      status       TEXT NOT NULL,               -- proposed | applied | rejected | conflict | superseded | withdrawn
      signature    TEXT,                        -- JSON { bases, caps } — what recurrence is counted against
      rev          INTEGER,
      decided_by   TEXT,
      decided_at   INTEGER,
      note         TEXT,
      replaces     TEXT,                        -- the open finding this one revised (it is now superseded)
      created_at   INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_retro_findings_agent ON retro_findings(agent, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_retro_findings_retro ON retro_findings(retro_id);
    -- A mid-run self-edit of CLAUDE.md, queued for the next retro while retros are enabled.
    CREATE TABLE IF NOT EXISTS retro_notes (
      id         TEXT PRIMARY KEY,
      agent      TEXT NOT NULL,
      session_id TEXT,
      payload    TEXT NOT NULL,                 -- JSON { claudeMdEdits?, claudeMdAppend?, claudeMd? }
      status     TEXT NOT NULL,                 -- pending | consumed
      retro_id   TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_retro_notes_agent ON retro_notes(agent, status);
    -- A blocker = something holding an agent back that only a person can fix (docs/insights-plan.md step 1).
    -- Filed by a retro with evidence from its pack; cost is computed by the server from that evidence.
    CREATE TABLE IF NOT EXISTS retro_blockers (
      id          TEXT PRIMARY KEY,
      retro_id    TEXT NOT NULL,                -- the retro that filed it (a later one may add evidence)
      agent       TEXT NOT NULL,
      kind        TEXT NOT NULL,                -- access | broken | guardrail | config | security | waiting | other
      title       TEXT NOT NULL,
      what        TEXT NOT NULL,                -- what keeps happening, and what it costs
      ask         TEXT NOT NULL,                -- the one concrete thing a person should do
      evidence    TEXT NOT NULL,                -- JSON string[] of session ids, newest last
      status      TEXT NOT NULL,                -- open | fixed | dismissed | withdrawn
      reopened    INTEGER NOT NULL DEFAULT 0,   -- times it came back after a person marked it fixed
      first_seen  INTEGER NOT NULL,
      last_seen   INTEGER NOT NULL,
      decided_by  TEXT,
      decided_at  INTEGER,
      note        TEXT,
      last_retro  TEXT,                         -- the retro that last filed or updated it (its card lists it)
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_retro_blockers_agent ON retro_blockers(agent, status);

    CREATE TABLE IF NOT EXISTS goal_readings (
      id       TEXT PRIMARY KEY,
      goal_id  TEXT NOT NULL,
      value    REAL NOT NULL,
      at       INTEGER NOT NULL,               -- when the value was TRUE (may predate the row)
      source   TEXT NOT NULL,                  -- member id | 'agent:<id>' | 'automation:<id>'
      note     TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_goal_readings ON goal_readings(goal_id, at DESC);

    -- FTS5 over title+body+labels for the Goals page search (mirrors tasks_fts exactly).
    -- ── Bets: the unit between a goal and the work (docs/bets-plan.md) ────────────────────────────
    -- A goal says WHERE to get to and a task says what to do; neither can answer "did that change
    -- anything?". A bet is one falsifiable attempt at a goal's number: a hypothesis, the things it put
    -- into the world (its ASSETS), a window, an expected lift, and — at the end of that window — a
    -- verdict computed from the assets' own measurements rather than from whole-goal movement. Two bets
    -- running at once cannot take credit for each other, which whole-metric attribution cannot avoid.
    --
    -- Deliberately NOT a task: a task is done when the work is done, a bet is done when the number has
    -- been judged, usually weeks later. Folding the two broke the task status machine and let the
    -- dispatcher spawn a session for a bet (see the module header in src/state/bets.ts).
    CREATE TABLE IF NOT EXISTS bets (
      id            TEXT PRIMARY KEY,
      tenant        TEXT NOT NULL,
      goal_id       TEXT NOT NULL,                 -- the number this bet is trying to move
      title         TEXT NOT NULL,
      hypothesis    TEXT NOT NULL DEFAULT '',      -- one sentence: why this should work
      lever         TEXT,                          -- free text: comparison pages | indexing fix | tool page | …
      state         TEXT NOT NULL DEFAULT 'proposed', -- proposed | waiting | running | judging | kept | expanded | killed
      expected_lift REAL,                          -- in the goal metric's own unit, per its interval
      window_days   INTEGER NOT NULL DEFAULT 21,
      baseline      REAL,                          -- the assets' own rate before the bet started
      observed_lift REAL,                          -- computed at judge time from the assets
      verdict       TEXT,                          -- met | short | no_signal — ARITHMETIC, server-owned
      verdict_note  TEXT,                          -- how the number was reached (server-composed)
      lesson        TEXT,                          -- what to carry forward — the agent's/human's words
      started_at    INTEGER,
      judge_at      INTEGER,                       -- started_at + window; the sweep fires on this
      judged_at     INTEGER,
      parent_id     TEXT,                          -- the bet this one expands (kept → expanded)
      created_by    TEXT NOT NULL,                 -- member id | 'agent:<id>'
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_bets_goal ON bets(tenant, goal_id, state);
    CREATE INDEX IF NOT EXISTS idx_bets_due ON bets(state, judge_at);

    -- Everything a bet put into the world, and that asset's own numbers. This is the attribution join:
    -- lift is measured HERE, never on the goal, so a bet is judged on what it actually shipped.
    CREATE TABLE IF NOT EXISTS bet_assets (
      id           TEXT PRIMARY KEY,
      tenant       TEXT NOT NULL,
      bet_id       TEXT NOT NULL,
      task_id      TEXT,                           -- the work that produced it, when there was one
      kind         TEXT NOT NULL DEFAULT 'page',   -- page | post | listing | link | other
      url          TEXT NOT NULL,
      state        TEXT NOT NULL DEFAULT 'live',   -- live | removed | redirected
      indexed      INTEGER,                        -- 1 / 0 / NULL = not checked
      value        REAL,                           -- the metric this asset earns (clicks/day, signups, …)
      secondary    REAL,                           -- the upstream number (impressions, views) — context
      position     REAL,                           -- rank, where the channel has one
      measured_at  INTEGER,
      published_at INTEGER,
      created_at   INTEGER NOT NULL,
      UNIQUE (bet_id, url)
    );
    CREATE INDEX IF NOT EXISTS idx_bet_assets ON bet_assets(bet_id, state);

    CREATE VIRTUAL TABLE IF NOT EXISTS goals_fts USING fts5(
      title, body, labels, content='goals', content_rowid='rowid'
    );
    CREATE TRIGGER IF NOT EXISTS goals_ai AFTER INSERT ON goals BEGIN
      INSERT INTO goals_fts(rowid, title, body, labels) VALUES (new.rowid, new.title, new.body, new.labels);
    END;
    CREATE TRIGGER IF NOT EXISTS goals_ad AFTER DELETE ON goals BEGIN
      INSERT INTO goals_fts(goals_fts, rowid, title, body, labels) VALUES('delete', old.rowid, old.title, old.body, old.labels);
    END;
    CREATE TRIGGER IF NOT EXISTS goals_au AFTER UPDATE ON goals BEGIN
      INSERT INTO goals_fts(goals_fts, rowid, title, body, labels) VALUES('delete', old.rowid, old.title, old.body, old.labels);
      INSERT INTO goals_fts(rowid, title, body, labels) VALUES (new.rowid, new.title, new.body, new.labels);
    END;

    -- Which agents a library skill is scoped to (the skill artifact itself stays on disk under
    -- home/skills/name). Same join-table shape as assignments (members->agents). A skill with
    -- NO rows here is materialised into EVERY claude-code agent (the default & today's behavior);
    -- rows present scope it to exactly those agent ids. Rows referencing a since-deleted agent are
    -- harmless -- they simply never match a launch. Cleaned up when the skill is removed.
    CREATE TABLE IF NOT EXISTS skill_assignments (
      skill TEXT NOT NULL,
      agent TEXT NOT NULL,
      PRIMARY KEY (skill, agent)
    );

    -- Per-member inbox state (read + dismiss). The messages feed is SHARED (every owner/admin sees the
    -- same rows), so read/dismiss can't be a single column on the message — one admin dismissing would
    -- hide it for all. This join table keys both to (message, member): each viewer has their own
    -- read-line and their own dismissed set. Legacy global messages.dismissed_at is still honored as a
    -- dismissed-for-all fallback so pre-migration dismissals don't resurface.
    CREATE TABLE IF NOT EXISTS message_state (
      message_id   TEXT NOT NULL,
      member_id    TEXT NOT NULL,
      read_at      INTEGER,
      dismissed_at INTEGER,
      PRIMARY KEY (message_id, member_id)
    );

    -- Per-member preferences (JSON blob). Today it holds notification prefs (which session events ping
    -- me, whether toasts/sound/DM fire); a single row per member keyed by member id. Absent row = the
    -- code defaults (see DEFAULT_NOTIFICATION_PREFS). Kept separate from the shared settings table
    -- because these are per-person, not workspace-wide.
    CREATE TABLE IF NOT EXISTS member_prefs (
      member_id    TEXT PRIMARY KEY,
      prefs        TEXT NOT NULL,
      updated_at   INTEGER NOT NULL
    );

    -- The agent WAKE QUEUE (src/edge/wakeups.ts). One row per "something this agent was waiting on has
    -- happened" — today a delegate closing a poke_on_done hand-off. Producers only ever INSERT here;
    -- a single deliverer picks the destination (own pane → any pane of that agent → resume) and marks
    -- the row delivered. Making the wake-up durable is the point: an undeliverable one stays pending
    -- and the scheduler retries it, instead of the fire-time decision that produced four lane-choice
    -- bugs (v0.307.0 / v0.334.1 / v0.334.2 / v0.354.1 — see the module header).
    -- (agent, source, kind) is the dedupe key while pending: a delegate flip-flopping done→blocked→done
    -- wakes its caller once, with the latest message.
    CREATE TABLE IF NOT EXISTS agent_wakeups (
      id                TEXT PRIMARY KEY,
      tenant            TEXT NOT NULL,
      agent             TEXT NOT NULL,          -- the CALLER agent id (bare, no agent: prefix)
      source            TEXT NOT NULL,          -- what woke it — a task id today
      kind              TEXT NOT NULL,          -- wake class: 'poke-done' | 'poke-blocked' | 'poke-stranded'
                                                -- (legacy 'poke'; room for 'approval', …). 'poke-done' is
                                                -- inject-only — it never spawns a resume (edge/wakeups.ts).
      transcript        TEXT NOT NULL,          -- caller's pinned claude session id — the resume target
      run_as            TEXT,                   -- member the woken run acts as (identity passthrough)
      title             TEXT,                   -- session title for the resume lane
      message           TEXT NOT NULL,          -- must stand alone: a sibling session has no shared context
      status            TEXT NOT NULL,          -- 'pending' | 'delivered' | 'expired' | 'dropped'
      attempts          INTEGER NOT NULL DEFAULT 0,
      delivered_via     TEXT,                   -- 'inject' | 'inject-sibling' | 'resume' | 'none'
      delivered_session TEXT,                   -- the session that received it
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_wakeups_pending ON agent_wakeups (status, agent);

    -- Event-driven WAITS (edge/waits.ts): "resume this conversation when X happens" — a PR merges, an app
    -- connects, a task finishes, a secret arrives. The scheduler re-reads each condition with plain code
    -- (no model call) and, when it resolves, enqueues ONE pinned wake-up to the waiting transcript. Replaces
    -- self-scheduled "is it done yet?" check-back runs (45% of which found nothing had changed).
    CREATE TABLE IF NOT EXISTS agent_waits (
      id            TEXT PRIMARY KEY,
      tenant        TEXT NOT NULL,
      agent         TEXT NOT NULL,          -- bare agent id
      session_id    TEXT NOT NULL,          -- the run that started waiting
      transcript    TEXT NOT NULL,          -- its pinned claude session id — what the wake-up resumes
      run_as        TEXT,                   -- member the resumed run acts as
      kind          TEXT NOT NULL,          -- 'pr' | 'connection' | 'task' | 'secret'
      target        TEXT NOT NULL,          -- 'owner/repo#n' | toolkit slug | task id | vault key
      scope         TEXT,                   -- connection: 'company' | 'personal'
      until_state   TEXT,                   -- task: 'done' | 'accepted'
      then_text     TEXT NOT NULL,          -- what to do when it resolves (the resumed run's instruction)
      label         TEXT NOT NULL,
      status        TEXT NOT NULL,          -- 'waiting' | 'met' | 'dismissed' | 'expired' | 'cancelled'
      origin        TEXT NOT NULL,          -- 'tool' (wait_for) | 'auto' (connection/secret request)
      checks        INTEGER NOT NULL DEFAULT 0,
      last_error    TEXT,
      detail        TEXT,                   -- what the resolving check found
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL,
      expires_at    INTEGER NOT NULL,
      next_check_at INTEGER NOT NULL,
      resolved_at   INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_waits_due ON agent_waits (status, next_check_at);
    CREATE INDEX IF NOT EXISTS idx_waits_agent ON agent_waits (agent, status);

    -- Runtime account POOL for launch-time credential rotation, generic across coding runtimes. Each row is
    -- one set of credentials for a given runtime (claude-code | codex | …) the launcher can run a session
    -- under; when one hits its usage limit the selector rotates to the next available account for the SAME
    -- runtime, exported via that runtime's own credential env vars (CodingRuntimeSpec.credentialEnv). INERT
    -- until a runtime has ≥1 row — with an empty pool the launcher uses the box default, i.e. today's behavior.
    CREATE TABLE IF NOT EXISTS runtime_accounts (
      runtime       TEXT NOT NULL,          -- CodingRuntimeId: 'claude-code' | 'codex' | …
      name          TEXT NOT NULL,          -- operator-chosen label, e.g. 'primary' / 'overflow-1'
      kind          TEXT NOT NULL,          -- 'oauth' (a credential dir) | 'apikey' (a vault-held key)
      config_dir    TEXT,                   -- kind=oauth: dir exported via the runtime's configDirVar
      api_key_ref   TEXT,                   -- kind=apikey: secrets-vault key exported via the runtime's apiKeyVar
      enabled       INTEGER NOT NULL DEFAULT 1,
      status        TEXT NOT NULL DEFAULT 'available',  -- 'available' | 'limited'
      limited_until INTEGER,                -- epoch ms the usage limit resets (parsed from the limit message)
      last_used_at  INTEGER,
      created_at    INTEGER NOT NULL,
      PRIMARY KEY (runtime, name)
    );
  `);

  // What a `blocked` task waits on ('human' | 'agent' | 'external'), declared by the delegate that blocked
  // it. Routes the wake-up: `human` cards the owner only, since waking the caller agent for a decision it
  // cannot make just spends a resumed run. NULL on older rows = unstated = wake the caller, as before.
  addColumn(db, 'tasks', 'blocked_on', 'TEXT');
  // `blocked_on = 'scheduled'`: when the agent's own one-shot run is due, and which automation it is.
  addColumn(db, 'tasks', 'resume_at', 'INTEGER');
  addColumn(db, 'tasks', 'resume_ref', 'TEXT');
  // `blocked_on = 'human'`: JSON string[] — the answers the agent offered, one button each. Cleared with the block.
  addColumn(db, 'tasks', 'block_options', 'TEXT');
  addColumn(db, 'bets', 'runner', 'TEXT'); // the agent that gets the work when a person starts a proposed bet
  // Durable approvals (see TerminalManager.carryPendingApprovals): an approval raised by an UNATTENDED run
  // outlives it. `carried_at` = the run ended with it still pending; `action_key` = the exact action (so a
  // later run asking the same thing joins the open card, and an approval grants exactly that action once);
  // `delivered_at` = the decision was handed back to the agent; `consumed_at` = the granted action ran.
  addColumn(db, 'approvals', 'carried_at', 'INTEGER');
  addColumn(db, 'approvals', 'delivered_at', 'INTEGER');
  addColumn(db, 'approvals', 'consumed_at', 'INTEGER');
  // Which Telegram bot a run's chat binding belongs to: '' = the company bot, else the vault key of an
  // agent bot (Settings → Integrations → Telegram → Agent bots). telegram_reply answers as that bot.
  addColumn(db, 'telegram_threads', 'bot', "TEXT NOT NULL DEFAULT ''");
  addColumn(db, 'approvals', 'action_key', 'TEXT');
  // The goal's METRIC — the number the goal is actually judged on. `target` (free text) stays as the
  // human caption; these give it a machine-readable counterpart so a goal can be reviewed on movement
  // rather than on activity. All nullable: a goal with no metric behaves exactly as it did before.
  addColumn(db, 'goals', 'metric', 'TEXT');            // what is measured, e.g. 'organic sessions / mo'
  addColumn(db, 'goals', 'metric_unit', 'TEXT');       // display suffix, e.g. '%', 'ms', 'sessions'
  addColumn(db, 'goals', 'metric_target', 'REAL');     // the number that means done
  addColumn(db, 'goals', 'metric_baseline', 'REAL');   // where it stood when the goal was set
  addColumn(db, 'goals', 'metric_direction', 'TEXT');  // 'up' (default) | 'down' — which way is better
  addColumn(db, 'goals', 'metric_every_days', 'INTEGER'); // how often a reading is expected; NULL = 14
  addColumn(db, 'goals', 'metric_source', 'TEXT');        // where the number is read from
  addColumn(db, 'goals', 'metric_baseline_at', 'INTEGER'); // when the baseline was true; dated → becomes the first reading
  addColumn(db, 'goals', 'metric_baseline_by', 'TEXT');   // who reported the baseline (member id | 'agent:<id>')
  // The unit a number was given in. A goal whose unit changes keeps its old readings and bets, but they no
  // longer count toward it. NULL = the metric had no unit, which counts.
  const unstamped = (['goal_readings', 'bets'] as const).filter((t) => addColumn(db, t, 'unit', 'TEXT'));
  for (const t of unstamped) stampUnits(db, t);

  // Idempotent column additions for the inbox feed (older DBs won't have these).
  addColumn(db, 'messages', 'source', 'TEXT');        // provenance: member id | automation:<id>
  addColumn(db, 'messages', 'question_id', 'TEXT');   // links a 'question' message to its row
  addColumn(db, 'messages', 'outcome', 'TEXT');       // for 'completed' messages: success|failure|partial|unknown
  addColumn(db, 'messages', 'dismissed_at', 'INTEGER'); // when a human dismissed it from the inbox (NULL = visible)
  // Explicit recipient routing (see docs/inbox-plan.md): when set, the card's visibility is governed by
  // this Audience (member/admins/approvers/sessionOwner), NOT by its session's provenance — the path a
  // session-less card (e.g. a Tasks notification, session_id='task:<id>') reaches the right person.
  addColumn(db, 'messages', 'audience_kind', 'TEXT');  // Audience.kind | NULL = fall back to session visibility
  addColumn(db, 'messages', 'audience_id', 'TEXT');    // the audience's member id / approval level (kind-dependent)

  // Who a question is addressed to: a member id when the agent `ask`ed a SPECIFIC teammate (not the run's
  // operator). NULL = the default sessionOwner routing. Lets `canViewQuestion` grant that member the answer.
  addColumn(db, 'questions', 'audience_id', 'TEXT');

  // Execution mode for automations (older DBs predate it — default preserves their interactive behavior).
  addColumn(db, 'automations', 'mode', "TEXT NOT NULL DEFAULT 'interactive'");
  addColumn(db, 'automations', 'filter', 'TEXT'); // composio: trigger slug / slack: event type|channel to match ('' = any)
  // One-shot scheduled tasks (type 'once'): when to fire, and the run-as identity to fire it under.
  addColumn(db, 'automations', 'run_at', 'INTEGER'); // fire time for a one-shot 'once' automation (epoch ms)
  addColumn(db, 'automations', 'run_as', 'TEXT');    // member id the fired session should act as (one-shot)
  addColumn(db, 'automations', 'resume_claude_id', 'TEXT'); // claude session id a one-shot resumes (context continuity)
  // Webhook ingress (see src/edge/webhook-ingress.ts). `filter` above is reused for the event filter;
  // these two add authenticity and conversation continuity. Both NULL on an existing webhook automation,
  // which keeps its previous behaviour exactly: URL-key auth, no continuity.
  addColumn(db, 'automations', 'signing_secret', 'TEXT'); // shared secret the source signs the body with ('' / NULL = URL key only)
  addColumn(db, 'automations', 'thread_path', 'TEXT');    // dot path to the conversation id in the payload ('' = no continuity)

  // Remote-MCP transport for connectors (older DBs are all stdio: command/args/env).
  addColumn(db, 'connectors', 'transport', "TEXT NOT NULL DEFAULT 'stdio'");
  addColumn(db, 'connectors', 'url', "TEXT NOT NULL DEFAULT ''");
  addColumn(db, 'connectors', 'headers', "TEXT NOT NULL DEFAULT '{}'");

  // Connector ownership (older DBs predate org/personal split — all existing rows default to org,
  // i.e. company-wide, preserving today's "shared by everyone" behavior).
  addColumn(db, 'connectors', 'scope', "TEXT NOT NULL DEFAULT 'org'");
  addColumn(db, 'connectors', 'owner_member_id', 'TEXT');

  // A personal connector the owner has SHARED with the whole team: injected into every member's
  // sessions (acting as the owner, since the stored creds are theirs), not just the owner's own.
  // Default 0 = private (today's behavior). Only meaningful for scope='personal'.
  addColumn(db, 'connectors', 'shared', 'INTEGER NOT NULL DEFAULT 0');

  // Host proposals (host_propose): an agent-drafted host, inactive until an owner/admin publishes.
  addColumn(db, 'hosts', 'proposed', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'hosts', 'proposed_by', 'TEXT');
  addColumn(db, 'hosts', 'proposed_reason', 'TEXT');

  // Presence: last time a browser request rode this auth session (throttled to ≤1 write/min in
  // TeamStore.resolveSession). A member is "online" when any of their sessions was seen recently.
  addColumn(db, 'auth_sessions', 'last_seen_at', 'INTEGER');

  // Two-factor sign-in. A magic link consumed by a member with 2FA on mints a PENDING session
  // (mfa_pending=1, 10-minute TTL) that resolveSession refuses — it only unlocks POST /api/auth/2fa/verify,
  // which swaps it for a full session. `mfa_attempts` caps guesses per pending session. `nag_seen`
  // records that THIS login already showed the enable-2FA reminder (the "every login" cadence).
  addColumn(db, 'auth_sessions', 'mfa_pending', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'auth_sessions', 'mfa_attempts', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'auth_sessions', 'nag_seen', 'INTEGER NOT NULL DEFAULT 0');

  // Per-session bearer secret for the loopback agent endpoints (0d). Older rows have none → the
  // server fails open for them (they predate the secret), but every new session mints one.
  addColumn(db, 'term_sessions', 'secret', 'TEXT');

  // Run-as identity (P2): the member a session ACTS AS (their connectors/Composio/inbox/isolation),
  // distinct from `spawned_by` which stays PROVENANCE (the automation/console that triggered it).
  // NULL → identity falls back to memberOf(spawned_by). Older rows predate it → NULL (no change).
  addColumn(db, 'term_sessions', 'run_as', 'TEXT');

  // The claude conversation id we pin this run to (`claude --session-id`), so a later run can RESUME
  // the SAME transcript (`claude --resume`) and keep context — the backbone of chat-thread continuity
  // (a Slack/Discord follow-up in a bound thread continues the same conversation). NULL for older rows
  // and non-claude runs → those can't be resumed and fall back to a fresh spawn.
  addColumn(db, 'term_sessions', 'claude_session_id', 'TEXT');

  // Last-touched timestamp: bumped on every status transition (report/end/stop/resume/crash) so the
  // sessions list can sort by recent activity, not just creation. Backfilled to created_at for existing
  // rows; the UPDATE is idempotent (only touches NULLs) so it's a no-op after the first boot.
  addColumn(db, 'term_sessions', 'updated_at', 'INTEGER');
  db.exec('UPDATE term_sessions SET updated_at = created_at WHERE updated_at IS NULL');

  // Resident (warm) chat session: an INTERACTIVE claude kept alive after it answers so a thread
  // follow-up is delivered by typing into it (tmux send-keys) — fast, and one session row per thread
  // instead of a fresh cold run per reply. The idle reaper kills these after the configured timeout.
  // 0 for normal one-shot runs.
  addColumn(db, 'term_sessions', 'resident', 'INTEGER NOT NULL DEFAULT 0');
  // Last time a resident session saw a turn (spawn or a delivered follow-up) — the idle-reaper clock.
  // NULL for non-resident rows (never reaped on idle).
  addColumn(db, 'term_sessions', 'last_activity', 'INTEGER');
  // Whether the run launched headless (`claude -p`, non-interactive → exits when done) vs an
  // attachable interactive TUI. Persists what was previously a launch-only argument so the console can
  // badge each session's mode. Older rows default 0 (interactive) — a cosmetic backfill only.
  addColumn(db, 'term_sessions', 'headless', 'INTEGER NOT NULL DEFAULT 0');

  // Session status vocabulary widened: running|idle → running|done|stopped|crashed. Legacy terminal
  // rows collapsed every non-running end state into 'idle'; we can't retro-classify how they actually
  // ended, so map them to the benign 'done'. Idempotent — after the first boot there are no 'idle' rows.
  db.exec("UPDATE term_sessions SET status = 'done' WHERE status = 'idle'");

  // Optional embedding for semantic recall on the (zero-dep) sqlite backend: a packed Float32
  // vector. NULL when no embedder is configured (→ keyword-only) or the row predates one.
  addColumn(db, 'memories', 'embedding', 'BLOB');

  // Usage tracking for memory maintenance (prune the never-recalled & stale; keep what's used).
  addColumn(db, 'memories', 'recall_count', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'memories', 'last_recalled_at', 'INTEGER');
  // Visibility scope: 'agent' (private, the default & today's behavior) | 'tenant' (shared workspace-wide).
  // The index must come AFTER addColumn — on an existing DB the column doesn't exist until now.
  addColumn(db, 'memories', 'scope', "TEXT NOT NULL DEFAULT 'agent'");
  db.exec('CREATE INDEX IF NOT EXISTS idx_mem_scope ON memories(tenant, scope, created_at)');

  // Hot-path poll indexes. The console polls /api/messages (listMessages) and /api/sessions
  // (listSessions) every 1.5s per open tab, and node:sqlite is synchronous — a slow query on these
  // blocks the WHOLE server event loop. On a data-heavy tenant these were full table scans + sorts.
  // These indexes make each poll an indexed range scan matching its WHERE + ORDER BY:
  //  • messages:      WHERE dismissed_at IS NULL ORDER BY created_at DESC   (the inbox feed)
  //  • term_sessions: WHERE archived_at  IS NULL ORDER BY created_at DESC   (the session list)
  //  • audit_events:  the per-live-session insight tallies (stampInsights) — WHERE run_id=? [AND type=?]
  //    ORDER BY ts DESC. The existing idx_audit_run (run_id only) is left in place; this composite
  //    additionally serves the type-filtered + ts-ordered lookups.
  // (message_state's (message_id, member_id) join is already served by its composite PRIMARY KEY.)
  // Every column an index below references must already exist. `dismissed_at` is in the base messages
  // schema, but `term_sessions.archived_at` is added by a LATER addColumn (further down this same pass),
  // so on a FRESH DB the idx_sessions_live create used to run before the column existed and crashed boot
  // ("no such column: archived_at") — breaking new-tenant provisioning + every scratch-home harness.
  // Ensure it here (addColumn is idempotent) so the index build is safe regardless of ordering.
  addColumn(db, 'term_sessions', 'archived_at', 'INTEGER');
  db.exec('CREATE INDEX IF NOT EXISTS idx_messages_feed ON messages(dismissed_at, created_at)');
  // The feed's second half, open decisions of any age (src/state/open-decisions.ts): one lookup per pending
  // approval / question / blocked task, and the open review cards by type.
  db.exec('CREATE INDEX IF NOT EXISTS idx_messages_approval ON messages(approval_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_messages_question ON messages(question_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_messages_type_status ON messages(type, status)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_live ON term_sessions(archived_at, created_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_audit_run_type ON audit_events(run_id, type, ts)');

  // How a dispatched task session runs (headless work-to-completion vs. an attachable interactive TUI).
  // Older `tasks` rows (created before this column) default to today's behavior: headless.
  addColumn(db, 'tasks', 'mode', "TEXT NOT NULL DEFAULT 'headless'");

  // Per-task runtime tuning: a delegator can pin the model / reasoning effort of the dispatched
  // session (e.g. a cheap background sweep on a small model, a hard task on max effort), overriding
  // the assignee agent's manifest + the workspace default. Nullable — older rows fall back as before.
  addColumn(db, 'tasks', 'model', 'TEXT');
  addColumn(db, 'tasks', 'effort', 'TEXT');

  // Slice 2 — link a task up to the strategic Goal it advances (nullable; older rows have none), and an
  // optional single-line acceptance `criteria` that, when set on a headless task, drives its dispatched
  // session under a Claude Code `/goal` completion condition (autonomous convergence). See goals-plan.md.
  addColumn(db, 'tasks', 'goal_id', 'TEXT');
  addColumn(db, 'tasks', 'criteria', 'TEXT');

  // Async poke-back: when one AGENT delegates a task to another (task_create with poke_on_done), we
  // stamp the caller's agent id + its pinned claude transcript id here. On the delegate closing the loop
  // (task_update → done/blocked), the notifier `--resume`s the caller's transcript with a "really done"
  // poke, so a fire-and-forget hand-off wakes the caller instead of the caller having to poll. Nullable;
  // a task with no caller (human-filed, or poke off) never pokes. See docs/tasks-plan.md.
  addColumn(db, 'tasks', 'caller_agent', 'TEXT');
  addColumn(db, 'tasks', 'caller_claude_id', 'TEXT');
  addColumn(db, 'tasks', 'poke_on_done', 'INTEGER NOT NULL DEFAULT 0');

  // Human verdict on a finished run — the ground-truth signal for the agent maturity score (a person
  // who oversaw the run says it did / didn't do what they wanted). One verdict per session, latest wins.
  // Feeds src/state/agent-stats.ts as the HIGHEST-confidence outcome layer, above the agent's own
  // self-report and even a task result.
  addColumn(db, 'term_sessions', 'rating', 'TEXT');       // 'up' | 'down' | NULL (unrated)
  addColumn(db, 'term_sessions', 'rated_by', 'TEXT');     // member id who gave the verdict
  addColumn(db, 'term_sessions', 'rated_at', 'INTEGER');  // when (epoch ms)

  // Take-over: a human "claimed" an unattended run to watch/steer it live. Setting this makes the
  // session STICKY — the turn-end (`markTurnIdle`) and idle backstop reapers never tear it down, so a
  // claimed run keeps its live TUI instead of being auto-closed when it goes idle. NULL = unclaimed
  // (the default; every existing row). See docs/attachable-sessions-plan.md.
  addColumn(db, 'term_sessions', 'claimed_by', 'TEXT');    // member id who took it over (NULL = unclaimed)
  addColumn(db, 'term_sessions', 'claimed_at', 'INTEGER'); // when (epoch ms)

  // What the run cost, computed from its claude transcript's per-request token `usage` × model rates
  // (src/edge/session-cost.ts). Filled once the session reaches a terminal state — lazily on first read
  // in listSessions, then persisted — so both the sessions list and automation-run history can surface
  // spend without re-parsing the transcript each poll. NULL = not computed yet (still running, or no
  // transcript). The token columns are the breakdown behind cost_usd.
  addColumn(db, 'term_sessions', 'cost_usd', 'REAL');            // total USD (NULL = unknown/not yet computed)
  addColumn(db, 'term_sessions', 'input_tokens', 'INTEGER');     // uncached input tokens
  addColumn(db, 'term_sessions', 'output_tokens', 'INTEGER');    // output tokens
  addColumn(db, 'term_sessions', 'cache_read_tokens', 'INTEGER'); // cache-read input tokens
  addColumn(db, 'term_sessions', 'cache_write_tokens', 'INTEGER'); // cache-write input tokens

  // Profile picture: a small square `data:image/…;base64,…` URL. NULL → the UI shows the member's
  // initial. Members set their own from the Team page; owners/admins may set anyone's.
  addColumn(db, 'members', 'avatar', 'TEXT');

  // KB fetch counter: every time an agent opens a page (kb_read) we bump these. A never/rarely-read
  // page is a candidate for auto-archive later. Older pages default to 0 / never-read.
  addColumn(db, 'kb_pages', 'read_count', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'kb_pages', 'last_read_at', 'INTEGER');
  // The bump is an UPDATE; re-scope the FTS reindex trigger to content columns only so a fetch doesn't
  // re-tokenize the body. `CREATE TRIGGER IF NOT EXISTS` above leaves an existing DB's old un-scoped
  // trigger in place, so drop + recreate it here.
  db.exec('DROP TRIGGER IF EXISTS kb_au');
  db.exec(`CREATE TRIGGER kb_au AFTER UPDATE OF title, tags, body ON kb_pages BEGIN
    INSERT INTO kb_fts(kb_fts, rowid, title, tags, body) VALUES('delete', old.rowid, old.title, old.tags, old.body);
    INSERT INTO kb_fts(rowid, title, tags, body) VALUES (new.rowid, new.title, new.tags, new.body);
  END`);

  // Artifacts folders: a '/'-separated folder path ('' = root) that groups the gallery into a
  // browsable tree. Pure organizing metadata — the on-disk <id>/<filename> layout is unchanged.
  // Existing artifacts default to '' (root).
  addColumn(db, 'artifacts', 'folder', "TEXT NOT NULL DEFAULT ''");

  // Generated-media cost: the USD a generated artifact (image/video) cost to produce, so the gallery
  // can show what each deliverable spent. NULL for published (non-generated) artifacts. Nullable REAL.
  addColumn(db, 'artifacts', 'cost_usd', 'REAL');

  // Sharing an artifact beyond its producer. `shared_team` (0/1) makes it visible to EVERY member of
  // the tenant in the Library (on top of the provenance rule); `share_token`, when set, mints a public,
  // login-free link — `/shared/<token>`, served before the member gate — that anyone with the URL can
  // view/download. Both default off: an artifact stays scoped to its producer (canViewSpawn) until an
  // owner/admin/producer explicitly shares it. The unique partial index makes the token an O(1) lookup
  // key for the public route (and guarantees no two artifacts collide on a token).
  addColumn(db, 'artifacts', 'shared_team', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'artifacts', 'share_token', 'TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_artifacts_share_token ON artifacts(share_token) WHERE share_token IS NOT NULL');
  // Public-link expiry: a public share auto-revokes after a fixed TTL (7 days) so a link can't stay
  // world-reachable forever. Set when the link is minted; the public route rejects an expired token
  // immediately and the scheduler sweep clears it from the row. NULL = no public link (nothing to expire).
  addColumn(db, 'artifacts', 'share_expires_at', 'INTEGER');
  // Soft-archive for Library declutter: an archived artifact is hidden from the gallery but its row +
  // files survive, so archiving is fully reversible (unarchive). NULL = live. (The Insights Library tile
  // archives orphaned/never-shared clutter; a human can always restore it.)
  addColumn(db, 'artifacts', 'archived_at', 'INTEGER');

  // Session insights — what a finished run actually did, so the sessions list can say more than
  // "done" (which only means the process exited). All are stamped ONCE when the run reaches a terminal
  // state and never recomputed; NULL = not yet stamped.
  //  · outcome/report_summary — the agent's OWN verdict, from its end-of-session `report`
  //    (`session.reported` audit event). 'unknown' when a run ended without reporting, which is itself
  //    the signal that nobody closed the loop. Distinct from `status`.
  //  · active_ms / turns / tool_calls — the run's shape, from the same transcript walk that prices it
  //    (src/edge/session-cost.ts). `active_ms` is ENGAGED time, not wall-clock.
  //  · gov_* — the governance fingerprint, counted off this run's audit stream. `gov_approvals IS NULL`
  //    is the "not yet stamped" marker for all four (a run with no governed activity stamps zeros).
  addColumn(db, 'term_sessions', 'outcome', 'TEXT');           // success | failure | partial | unknown | …
  addColumn(db, 'term_sessions', 'report_summary', 'TEXT');    // the report's one-line summary
  addColumn(db, 'term_sessions', 'active_ms', 'INTEGER');      // engaged time (idle gaps excluded)
  addColumn(db, 'term_sessions', 'turns', 'INTEGER');          // real user prompts (not tool_results)
  addColumn(db, 'term_sessions', 'tool_calls', 'INTEGER');     // tool_use blocks the agent issued
  addColumn(db, 'term_sessions', 'gov_actions', 'INTEGER');    // gate.decision — governed effects
  addColumn(db, 'term_sessions', 'gov_approvals', 'INTEGER');  // approval.requested — human gates hit
  addColumn(db, 'term_sessions', 'gov_denied', 'INTEGER');     // policy denials + rejected approvals
  addColumn(db, 'term_sessions', 'gov_errors', 'INTEGER');     // episode/session errors

  // Session insights, tier 2 — the run's context + its human-latency cost. Same stamping discipline as
  // the tier-1 columns above (once at terminal, live rows re-derived per poll).
  //  · model/effort — the runtime tuning the run launched with (from its `session.tuning` audit event),
  //    so "which model / how hard did it think" reads next to cost now that both are per-task overridable.
  //    NULL = the run left that lane on the workspace default (nothing to show).
  //  · blocked_ms — total time the run sat BLOCKED on a human: approval gates (paired
  //    `approval.requested`→`approval.resolved` audit spans) + `ask` questions (`answered_at - created_at`).
  //    The governed-OS latency nothing else surfaces. `gov_approvals IS NULL` still marks "not stamped".
  //  · artifacts — how many deliverables the run published (rows in `artifacts` for this session).
  addColumn(db, 'term_sessions', 'model', 'TEXT');             // e.g. claude-opus-4-8
  addColumn(db, 'term_sessions', 'effort', 'TEXT');            // low | medium | high | …
  addColumn(db, 'term_sessions', 'blocked_ms', 'INTEGER');     // total human-wait (approvals + questions)
  addColumn(db, 'term_sessions', 'artifacts', 'INTEGER');      // deliverables published by the run
  // Soft-archive for the Sessions-list declutter (Insights): an archived session is hidden from the
  // list but its row + transcript survive, so archiving is reversible (unarchive) AND keeps every
  // reference intact — task-reconcile's `tasks.last_session_id` join, audit, cost. NULL = live.
  addColumn(db, 'term_sessions', 'archived_at', 'INTEGER');
  // The rotation-pool account this run launched under (RuntimeAccountStore) — so limit detection at
  // teardown can park the RIGHT account. NULL = launched on the box's default single account.
  addColumn(db, 'term_sessions', 'runtime_account', 'TEXT');

  // Runtime-account health cache (RuntimeAccountStore): the last validation result + usage snapshot, so
  // the console can show "valid / invalid / weekly 63% used · resets …" per key without re-hitting the
  // provider on every page load. Written at add-time (validate before it enters the pool), on an explicit
  // Refresh, and when a live run's teardown detects the credential went bad.
  addColumn(db, 'runtime_accounts', 'last_checked_at', 'INTEGER'); // epoch ms of the last validation call
  addColumn(db, 'runtime_accounts', 'check_ok', 'INTEGER');        // 1 = last validation authenticated, 0 = failed
  addColumn(db, 'runtime_accounts', 'check_note', 'TEXT');         // human-readable status / auto-disable reason
  addColumn(db, 'runtime_accounts', 'usage_json', 'TEXT');         // cached RuntimeUsage snapshot (weekly/session)

  // Stale-prompt escalation: a once-per-item marker so the scheduler's re-nudge sweep DMs the approver /
  // operator EXACTLY ONCE when an approval or question has sat pending past the threshold, and never
  // re-alarms across restarts (same discipline as `markOverdueNotified` on tasks). NULL = not yet
  // re-nudged; a timestamp = we already sent the reminder. A resolved/answered row is skipped by status.
  addColumn(db, 'approvals', 'escalated_at', 'INTEGER');       // when the stale-approval reminder fired
  addColumn(db, 'questions', 'escalated_at', 'INTEGER');       // when the stale-question reminder fired

  // A question that OUTLIVES its run (docs/inbox-plan.md → durable asks). Until these, every pending
  // question died with the session that raised it (~5 min on an unattended run), so a human who answered
  // an hour later was answering a cancelled card. A question carrying a deadline or a default is kept
  // pending across the run end, resolved to its default when it expires, and delivered to the agent
  // through the wake queue when it is answered late.
  addColumn(db, 'questions', 'kind', 'TEXT');            // yes_no | one | many | number | text (default: text)
  addColumn(db, 'questions', 'options', 'TEXT');         // JSON string[] — the choices, previously card-args only
  addColumn(db, 'questions', 'default_answer', 'TEXT');  // what applies if nobody answers by expires_at
  addColumn(db, 'questions', 'expires_at', 'INTEGER');   // when the default applies (NULL = no deadline)
  addColumn(db, 'questions', 'goal_id', 'TEXT');         // the goal this decision belongs to, if any

  // Which BET this task is work for (src/state/bets.ts). Nullable and inert: a task with no bet behaves
  // exactly as before, and the bet never spawns anything — only its tasks do.
  addColumn(db, 'tasks', 'bet_id', 'TEXT');
  // A retro finding that revises an earlier, still-unreviewed one (docs/retro-plan.md §3c).
  addColumn(db, 'retro_findings', 'replaces', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_bet ON tasks(bet_id)');
  // The goal an automation's runs WORK FOR (docs/tasks-plan.md §8d). Every task one of its runs files
  // inherits it, so recurring work lands under the goal it serves without each run naming it. NULL =
  // operational work that serves no goal — most automations, by design.
  addColumn(db, 'automations', 'goal_id', 'TEXT');

  // The Claude Code OUTPUT STYLE the run LAUNCHED with ('Default' | 'Concise' | a library style),
  // stamped from the `session.tuning` audit alongside model/effort. It is the join key adoption groups
  // on — without it on the row, "which agents ran which style" needs a JSON scan of the audit stream per
  // session. NULL = a run from before the knob existed, or one on a runtime with no output styles:
  // attributable to no style, and deliberately excluded from the counts.
  addColumn(db, 'term_sessions', 'output_style', 'TEXT');
  // …and on the revision snapshot, so reverting an agent restores the style it was saved with rather
  // than silently leaving the current one in place.
  addColumn(db, 'agent_revisions', 'output_style', 'TEXT');
  // The columns these replaced — `term_sessions.verbosity` / `agent_revisions.verbosity`, the retired
  // terse-narration flag (v0.406.0). Left in place rather than dropped: SQLite's DROP COLUMN rewrites
  // the whole table, and the historical rows are the only surviving record of which live runs launched
  // under the terse brief. Nothing reads or writes them any more. `addColumn` is a no-op on a fresh DB
  // where they never existed, which is the correct end state.
  addColumn(db, 'term_sessions', 'verbosity', 'TEXT');
  addColumn(db, 'agent_revisions', 'verbosity', 'TEXT');
  // Context-shaping allowlists (AgentManifest.skills / .tools) — snapshotted so a revert restores the
  // agent's offer alongside its prompt. JSON arrays; '[]' reads as "everything", matching a manifest
  // that never declared one, so every pre-existing revision stays correct without a backfill.
  addColumn(db, 'agent_revisions', 'skills', "TEXT NOT NULL DEFAULT '[]'");
  addColumn(db, 'agent_revisions', 'tools', "TEXT NOT NULL DEFAULT '[]'");

  // WHEN the current turn started (epoch ms), NULL between turns. For a WARM chat session the pane stays
  // alive across turns, so `alive` stops meaning "working" — this is the honest replacement: set when a
  // turn is handed to the runtime (launch or send-keys delivery), cleared by the Stop-hook turn-end
  // beacon (`markTurnIdle`). Drives `Session.working`, which is what the chat UI spins on.
  addColumn(db, 'term_sessions', 'busy_since', 'INTEGER');
  // One-time cleanup: `busy_since` was a ONE-WAY LATCH for every lane except a warm chat. It was cleared
  // only inside `markTurnIdle`'s resident branch, so a member's interactive session (which returns before
  // that branch) and every finished unattended run kept the flag set forever — live northwind had 24 of
  // its 25 most recent rows, `done` and `stopped` ones included, carrying a `busy_since` hours old, and
  // the console drew a spinner on all of them. Every end path now clears it; this NULLs the ones already
  // latched: anything terminal, plus any turn older than the 2h wedged-turn ceiling. A genuinely
  // in-flight turn (running, started within the window) is untouched, so this is safe on a live box.
  db.exec("UPDATE term_sessions SET busy_since = NULL WHERE busy_since IS NOT NULL AND (status IN ('done','stopped','crashed','paused') OR busy_since < (CAST(strftime('%s','now') AS INTEGER) * 1000) - 7200000)");

  // Private-to-owners agents: when 1, ONLY the owner role runs/sees the agent (admins excluded, the
  // role/member grants void) — the tightest tier below the owner+admin default. NULL/0 = default floor.
  addColumn(db, 'assignments', 'owner_only', 'INTEGER');       // 1 = owner-role-only

  // One-time cleanup: `term_sessions.run_as` must hold a MEMBER id, but the old createSession fallback
  // took any non-`automation:` provenance, so prefixed system triggers (`chat:<agent>`, `task:<id>`, …)
  // were written into the identity column — a value no consumer can match. `resolveActingMember` now
  // prevents new ones; this NULLs the ones already stored, which is what an ownerless run should have
  // said all along. Scoped to colon-bearing values so a legitimate id can never be caught by it (a
  // member id never contains ':'), and so the sweep is a no-op on every already-clean workspace.
  db.exec("UPDATE term_sessions SET run_as = NULL WHERE run_as IS NOT NULL AND instr(run_as, ':') > 0");
  // Second shape of the same bug: an EMAIL in the identity column (a caller handed `createSession` an
  // email as provenance). It has no colon, so the sweep above misses it, and it matches no member id —
  // the same silent identity loss. Here the human IS recoverable, so canonicalise rather than NULL:
  // resolve the email to its member id (lowercased, matching TeamStore.getMemberByEmail). An email that
  // resolves to nobody is left alone — it may be the only trace of a since-removed member, and unlike a
  // provenance string it isn't structurally impossible for a human to have owned that run.
  db.exec(`UPDATE term_sessions SET run_as = (SELECT m.id FROM members m WHERE m.email = lower(term_sessions.run_as))
             WHERE run_as IS NOT NULL AND instr(run_as, '@') > 0
               AND EXISTS (SELECT 1 FROM members m WHERE m.email = lower(term_sessions.run_as))`);

  // Same shape, one table over: `tasks.owner` is the accountable human and is read as a MEMBER id
  // everywhere (`resolveRecipients` → `getMember`, `t.owner === me.id` on the board, `dispatchTask`
  // passing it through as the session's run-as). `POST /api/app/dispatch` stored an EMAIL there, so a
  // run triggered from a hosted app notified nobody and never matched its own owner's board. The route
  // now stores an id; this canonicalises the rows already written, on the same terms as the sweep above
  // — an email that resolves to no member is left alone rather than discarded.
  db.exec(`UPDATE tasks SET owner = (SELECT m.id FROM members m WHERE m.email = lower(tasks.owner))
             WHERE owner IS NOT NULL AND instr(owner, '@') > 0
               AND EXISTS (SELECT 1 FROM members m WHERE m.email = lower(tasks.owner))`);

  // Nothing posts a `connection.expired` Inbox card since v0.510.1 (an expired Composio connection is
  // audited and shown on Connections, not raised in NEEDS YOU). Retire the ones older builds left open
  // — they "clear themselves once nothing is expired", so on a shelf whose app stays dead they would
  // otherwise stand forever. Idempotent; a no-op once swept.
  db.exec(`UPDATE messages SET status = 'resolved' WHERE type = 'connection.expired' AND status = 'open'`);

  // WHEN an approval was decided (epoch ms), NULL while pending. `questions` already records `answered_at`;
  // this brings approvals to parity so the unified feed (src/state/feed.ts) can order a RESOLVED decision
  // by when you decided it, not by when it was raised — without a per-row scan of `audit_events`.
  addColumn(db, 'approvals', 'resolved_at', 'INTEGER');

  // Indices the feed view leans on: sessions ordered by recency within a state, pending decisions, and the
  // session→task→goal attribution join (tasks.last_session_id). All IF NOT EXISTS, so a no-op on re-run.
  db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_status_updated ON term_sessions(status, updated_at)');
  // An agent's OWN run history (`session_history`, `sessionBelongsToAgent`) is a per-agent, newest-first
  // read; without this it scanned every session row in the tenant.
  db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_agent ON term_sessions(agent, created_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status, created_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_questions_status ON questions(status, created_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_last_session ON tasks(last_session_id)');

  // The hand-off CHAIN's three lookups — every one of them a full SCAN of `term_sessions`/`tasks` before
  // this, repeated ONCE PER NODE of the walk (`GET /api/sessions/:id/chain` measured 66 ms average on the
  // live instawp tenant, 4,193 sessions, and the walk re-runs the same scans for the climb and again for
  // every child). A conversation is `claude_session_id`, a delegation is `spawned_by = task:<id>`/`ask:<id>`,
  // and the caller one level up is `tasks.caller_claude_id`.
  db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_claude ON term_sessions(claude_session_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_spawned_by ON term_sessions(spawned_by)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_caller ON tasks(caller_claude_id)');
  // …and the `ask_agent` edge: delegate → caller (the climb + the sessions-list stamp) and caller → its
  // delegates (the descent). Unindexed, both were a scan of `agent_asks` per node / per list poll.
  db.exec('CREATE INDEX IF NOT EXISTS idx_agent_asks_delegate ON agent_asks(delegate_run_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_agent_asks_caller ON agent_asks(caller_run_id, created_at)');

  // audit_events by TYPE. The existing index is (run_id, type, ts) — useless to the many callers that ask
  // "when did this type last happen" / "how many since T" WITHOUT a run: the digest, the alert staleness
  // checks, dreaming's watermark, measurement, the Audit page's type filter. Those were full scans of the
  // largest table in the DB (337k rows / 195 MB on the live fleet; `SELECT DISTINCT type` measured 147ms
  // with a warm cache), and every one of them runs on a timer inside the single-threaded event loop.
  // Also serves the retention sweep, which deletes by `ts` alone.
  db.exec('CREATE INDEX IF NOT EXISTS idx_audit_type_ts ON audit_events(type, ts)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_events(ts)');

  // audit_events by (type, run_id) — the shape the per-agent maturity roll-up asks for, and the reason
  // `GET /api/agents/stats` measured **1,966 ms average** on the live instawp tenant (576k audit rows):
  // it read every `gate.attempt`/`gate.decision` ROW to count them, materialising 238 MB of `data` JSON
  // per call and JSON.parsing all of it. Grouped in SQL over this COVERING index the same roll-up is a
  // 40 ms index-only scan and the `data` column is never touched. (It is a separate index from
  // idx_audit_type_ts because a `ts` second column can't answer "count per run".)
  db.exec('CREATE INDEX IF NOT EXISTS idx_audit_type_run ON audit_events(type, run_id)');
  // The one predicate the roll-up still can't answer from a count: WHICH runs hit a policy deny. Denies
  // are ~0.2% of `gate.decision` rows, so a PARTIAL index over just those is tiny — and the predicate is
  // a LIKE, deliberately NOT json_extract: an index build that parses JSON would abort the whole
  // migration on the first malformed `data` row ever written. The LIKE is a pre-filter; the caller
  // re-checks each of the few matches with a real JSON.parse, so a false positive can't skew a stat.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_audit_deny ON audit_events(run_id)
             WHERE type = 'gate.decision' AND data LIKE '%"effect":"deny"%'`);

  // The record a task MIRRORS outside Agentric — `clickup:<ticket id>` today. Find-or-create needs a
  // stable link and nothing else provides one (labels aren't unique; `clickup_threads` binds SESSIONS, not
  // tasks). The partial UNIQUE index is what makes a racing duplicate webhook a constraint violation the
  // caller swallows instead of a second task for one ticket. NULL for every ordinary task.
  addColumn(db, 'tasks', 'external_key', 'TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_external_key ON tasks(tenant, external_key) WHERE external_key IS NOT NULL');

  // PAUSE (status `paused`): a session whose claude was killed to give the box its memory back, with the
  // conversation left on disk so a deliberate resume brings it back via `claude --resume`. Deliberately a
  // STATUS rather than a flag over `stopped`: a paused run is not a finished one, and folding it into
  // `stopped` would have scored it `incomplete` in the outcome roll-up, counted it against the agent's
  // maturity, and let the 14-day stale-session tidy archive a conversation somebody meant to come back to.
  // `paused_by` is the member who did it (the console says "paused by …"); `paused_at` is when, and is the
  // flag every "is this paused" check reads through the status, not through these columns.
  addColumn(db, 'term_sessions', 'paused_at', 'INTEGER');
  addColumn(db, 'term_sessions', 'paused_by', 'TEXT');

  // REAPED_AT: when the idle-interactive janitor closed this session out from under its human (and why —
  // `idle-interactive` / `claimed-abandoned` / `blocked-timeout` / `max-lifetime`). A reaped session is
  // otherwise just `stopped`/`done`, indistinguishable from one its human finished, so it fell out of the
  // sidebar the moment the pane died and the person who walked away could not find their work again. The
  // console keeps a stamped row in the sidebar until it is re-opened (`allowResume` clears the stamp) or
  // stopped/closed by a human. Never read by any behavioural check — display only.
  addColumn(db, 'term_sessions', 'reaped_at', 'INTEGER');
  addColumn(db, 'term_sessions', 'reap_reason', 'TEXT');

  // OPENED_AT: when a human last deliberately brought this session back (attach-resume, unpause, a crashed
  // pane restored by someone attached). The interactive LIFETIME ceiling measures age from here, falling
  // back to `created_at` — measured from `created_at` alone, a session older than the ceiling was reaped
  // on the next sweep after EVERY resume, so a long-lived conversation a human kept coming back to could
  // never be used for more than ~30 minutes at a time.
  addColumn(db, 'term_sessions', 'opened_at', 'INTEGER');

  // MODE: a person's working restriction on a running session — 'draft' (nothing goes out under anyone's
  // name) or 'readonly' (that, plus no local changes); NULL = normal. Enforced at the gate
  // (governance/session-mode.ts), so it holds across turns, compactions and resumes.
  addColumn(db, 'term_sessions', 'mode', 'TEXT');
  // SPEAKER: the member who sent the conversation's latest human turn (console terminal Enter beacon, chat
  // composer, inject box). A shared session can be driven by several people; this is who the agent is
  // acting for right now — `gh`/`git` use their GitHub identity (TerminalManager.githubMemberFor).
  addColumn(db, 'term_sessions', 'speaker', 'TEXT');
  // The console chat room (chat_rooms.id) this session carries, if any — survives the room moving on to a
  // newer session, so every session a DM ever used stays out of the Sessions lists.
  addColumn(db, 'term_sessions', 'dm_room', 'TEXT');
  addColumn(db, 'term_sessions', 'chat_dest', 'TEXT');   // JSON {room, thread?, sent}: where this run's results post in Messages
  // Every thread read asks "which sessions has this conversation used" — without this it scanned the whole
  // sessions table (12k rows on a busy tenant) on each read and each socket tick. Partial: almost no row has one.
  db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_dm_room ON term_sessions(dm_room) WHERE dm_room IS NOT NULL');
  addColumn(db, 'automations', 'post_to', 'TEXT');         // JSON PostTo: the Messages conversation an automation's runs report into
  addColumn(db, 'automations', 'precheck', 'TEXT');        // cron only: shell probe run before a spawn (src/edge/precheck.ts)
  addColumn(db, 'chat_rooms', 'name', 'TEXT');
  addColumn(db, 'chat_rooms', 'orchestrate', 'TEXT');
  addColumn(db, 'chat_rooms', 'summary', 'TEXT');                // room: the orchestrator's rolling summary of the conversation…
  addColumn(db, 'chat_rooms', 'summary_seq', 'INTEGER NOT NULL DEFAULT 0'); // …and the last message it covers
  addColumn(db, 'chat_jobs', 'data', 'TEXT');                    // JSON — a fan-out's { seq, replies }            // room: auto | suggest | off — how untagged messages reach agents (NULL = auto)
  addColumn(db, 'chat_messages', 'thread_id', 'INTEGER');        // a reply: the seq of the message it replies under (NULL = main stream)
  addColumn(db, 'chat_messages', 'mentions', 'TEXT');            // ',memberId,memberId,' — the PEOPLE this message @mentions
  db.exec('CREATE INDEX IF NOT EXISTS idx_chat_messages_thread ON chat_messages (room_id, thread_id)');
  addColumn(db, 'chat_jobs', 'thread_id', 'INTEGER');            // the thread a background run / reminder was started in
  addColumn(db, 'chat_reads', 'notify', 'TEXT');                 // this member's level for the room: all | mentions | mute (NULL = all)
  addColumn(db, 'chat_reads', 'pinged_at', 'INTEGER');           // an away-ping went to this member and hasn't been read yet
  addColumn(db, 'chat_rooms', 'pinged_at', 'INTEGER');           // dm: an away-ping went out and hasn't been read yet
  addColumn(db, 'chat_participants', 'hop', 'INTEGER NOT NULL DEFAULT 0'); // agent lane: hops from a human in the turn it is answering
  addColumn(db, 'term_sessions', 'launched_as', 'TEXT');       // the member whose accounts the LIVE process was launched with (run_as can move per turn; this cannot)
  addColumn(db, 'chat_participants', 'room_grant', 'INTEGER');  // agent lane: 1 = everyone in the room may talk to it here (NULL/0 = only people who can run it)
  addColumn(db, 'chat_participants', 'acting', 'TEXT');          // agent lane: the member that turn acts for // kind 'room': its name; NULL = an unnamed group

  // SUGGESTED_ASSIGNEE: who an agent thinks should work the task it PROPOSED ('agent:<id>' | member id).
  // Kept apart from `assignee` on purpose: a proposal is not work yet, so the agent's pick is advice the
  // reviewer weighs, and assigning someone on the board is the human's act that accepts it (→ todo).
  // Adopted as the assignee when a proposal is accepted without one. NULL on every human-filed task.
  addColumn(db, 'tasks', 'suggested_assignee', 'TEXT');

  // START_AT: "not before" — the day the work should begin, as opposed to `due_at` (when it should be over,
  // which no dispatcher reads). With an agent assignee + auto_dispatch the tick starts the task when it
  // arrives; until then every guarded dispatch and every claim is refused. NULL = no start date.
  addColumn(db, 'tasks', 'start_at', 'INTEGER');

  // BOARD CLEANUP (src/edge/task-hygiene.ts): an archived task is `cancelled` + these. Kept as columns
  // rather than a seventh status because every "is it open?" query in the codebase already treats
  // cancelled as closed — an archived task can't dispatch, be claimed or count toward a goal without
  // anyone having to remember a new state. `archived_from` is the status to restore it to.
  addColumn(db, 'tasks', 'archived_at', 'INTEGER');
  addColumn(db, 'tasks', 'archived_reason', 'TEXT');
  addColumn(db, 'tasks', 'archived_from', 'TEXT');

  // SESSION SEARCH (`session_history`): ranked keyword search over past runs. Two indexes, because the
  // two halves of a session change at very different rates:
  //   - term_sessions_fts — external-content FTS over the row's own prose (title, seed task, report
  //     summary), kept in step by triggers. The UPDATE trigger is scoped to those columns AND to a real
  //     change: term_sessions is rewritten constantly (activity stamps, cost, turn state), and an
  //     un-scoped trigger would re-tokenize a whole seed task on every hook beacon.
  //   - session_text_fts — what was actually SAID in the run (prompts, replies, the files/URLs it
  //     touched), one row per CONVERSATION (`claude_session_id`, else the session id), filled off the
  //     scheduler tick by TerminalManager.indexSessionText. Title + task alone missed the case that
  //     motivated this: a long interactive run titled after its first job whose later work (a PayPal
  //     webhook fix) existed only in the transcript, so an agent asked to find it read the live DB and
  //     grepped other agents' transcripts from Bash instead.
  const hadSessionFts = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'term_sessions_fts'").get();
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS term_sessions_fts USING fts5(
      title, task, report_summary, content='term_sessions', content_rowid='rowid', tokenize='porter unicode61'
    );
    CREATE TRIGGER IF NOT EXISTS term_sessions_fts_ai AFTER INSERT ON term_sessions BEGIN
      INSERT INTO term_sessions_fts(rowid, title, task, report_summary) VALUES (new.rowid, new.title, new.task, new.report_summary);
    END;
    CREATE TRIGGER IF NOT EXISTS term_sessions_fts_ad AFTER DELETE ON term_sessions BEGIN
      INSERT INTO term_sessions_fts(term_sessions_fts, rowid, title, task, report_summary) VALUES ('delete', old.rowid, old.title, old.task, old.report_summary);
    END;
    CREATE TRIGGER IF NOT EXISTS term_sessions_fts_au AFTER UPDATE OF title, task, report_summary ON term_sessions
      WHEN old.title IS NOT new.title OR old.task IS NOT new.task OR old.report_summary IS NOT new.report_summary BEGIN
      INSERT INTO term_sessions_fts(term_sessions_fts, rowid, title, task, report_summary) VALUES ('delete', old.rowid, old.title, old.task, old.report_summary);
      INSERT INTO term_sessions_fts(rowid, title, task, report_summary) VALUES (new.rowid, new.title, new.task, new.report_summary);
    END;
    CREATE VIRTUAL TABLE IF NOT EXISTS session_text_fts USING fts5(convo UNINDEXED, body, tokenize='porter unicode61');
    -- Watermark per conversation: re-read a transcript only once its rows show activity after this.
    CREATE TABLE IF NOT EXISTS session_text_index (
      convo      TEXT PRIMARY KEY,
      indexed_at INTEGER NOT NULL,
      bytes      INTEGER NOT NULL DEFAULT 0
    );
  `);
  // Existing rows predate the triggers — index them once, on the boot that creates the table.
  if (!hadSessionFts) db.exec("INSERT INTO term_sessions_fts(term_sessions_fts) VALUES ('rebuild')");
  // v0.461.2: the transcript file's mtime at the last read (unchanged file → no re-read) and when that read
  // happened (a live run is re-read at most every 10 min). See TerminalManager.indexSessionText.
  const preBounded = !(db.prepare('PRAGMA table_info(session_text_index)').all() as Array<{ name: string }>).some((c) => c.name === 'mtime');
  addColumn(db, 'session_text_index', 'mtime', 'INTEGER');
  addColumn(db, 'session_text_index', 'read_at', 'INTEGER');
  // Rows written by v0.461.0 hold digests made under the old rules (harness markup included) and would
  // never be re-read while their run stays quiet — start the transcript half over once.
  if (preBounded) db.exec('DELETE FROM session_text_index; DELETE FROM session_text_fts;');

  // BEARER TOKENS AT REST (v0.462.0): login session ids and magic-link tokens used to sit in the DB raw, so
  // anything that could read the file — an agent's shell runs as the same OS user — could sign in as any
  // member, owners included. Hash the existing rows in place: a cookie or link already handed out keeps
  // working, because TeamStore now hashes what it's given before looking it up. Idempotent (the `h1:`
  // tag marks a hashed row).
  for (const [table, col] of [['auth_sessions', 'sid'], ['invites', 'token']] as const) {
    const raw = db.prepare(`SELECT ${col} AS v FROM ${table} WHERE ${col} NOT LIKE 'h1:%'`).all() as Array<{ v: string }>;
    if (!raw.length) continue;
    const upd = db.prepare(`UPDATE ${table} SET ${col} = ? WHERE ${col} = ?`);
    db.exec('BEGIN');
    try {
      for (const r of raw) upd.run(tokenAtRest(r.v), r.v);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
}

/** How a bearer token (login session id, magic-link token) is stored: a SHA-256, tagged so a migrated row
 *  is distinguishable from a raw one. See TeamStore. */
export function tokenAtRest(raw: string): string {
  return 'h1:' + createHash('sha256').update(raw).digest('hex');
}

/** Add a column only if it isn't already present (SQLite has no ADD COLUMN IF NOT EXISTS). */
function addColumn(db: Db, table: string, col: string, decl: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (cols.some((c) => c.name === col)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`);
  return true;
}

/** Work out the unit each older row was given in, once: the goal's unit today, then back through its logged
 *  unit changes ("changed: …, unit USD/month → %, …"), newest first. */
function stampUnits(db: Db, table: 'goal_readings' | 'bets'): void {
  db.exec(`UPDATE ${table} SET unit = (SELECT metric_unit FROM goals WHERE goals.id = ${table}.goal_id)`);
  const changes = db.prepare("SELECT goal_id, body, created_at FROM goal_events WHERE kind = 'metric' AND body LIKE 'changed: %' ORDER BY created_at DESC")
    .all<{ goal_id: string; body: string; created_at: number }>();
  for (const c of changes) {
    const from = /^changed: (?:name .*?, )?unit (.*?) → /.exec(c.body)?.[1];
    if (from) db.prepare(`UPDATE ${table} SET unit = ? WHERE goal_id = ? AND created_at < ?`).run(from === 'not set' ? null : from, c.goal_id, c.created_at);
  }
}
