# Slack connector

**Status:** shipped. **Kind:** ingress (Socket Mode) + egress (reply, proactive send/DM, digest, DMs for
approvals/questions/tasks/login links).
**Code:** `src/connectors/slack.ts` (API client) · `src/edge/slack-socket.ts` (connection + dispatch) ·
`slack_threads` + `slack_bot_threads` (`src/state/db.ts`).

One company Slack app serves the whole workspace in **both directions**: the same bot token that receives
events is the identity that posts. Per-member behaviour rides on top of that single app — each inbound
event names the Slack user, which is how a run gets the right human's identity.

## Why Socket Mode

The Node server dials **out** to Slack over a WebSocket (`apps.connections.open` → a single-use `wss://`
URL). **No public URL, no inbound port** — a Tailscale-private or on-prem box that can reach
`*.slack.com` outbound works with zero ingress. Reconnects use 1 s → 30 s backoff, and a `generation`
counter makes a stale socket's handlers no-op after a token change or restart. Zero dependency: the
global `WebSocket` (Node 22+), no `ws` package.

## Setup

Owner/admin, **Settings → Integrations → Slack**. Two tokens:

| Setting key | Token | Needed for |
|---|---|---|
| `slack_app_token` | app-level `xapp-…` (`connections:write`) | opening the Socket Mode connection |
| `slack_bot_token` | bot `xoxb-…` | `chat.postMessage`, `users.info`, `conversations.*`, `files.*` |

`slackConfigured()` requires **both**. The console's Integrations page carries the app **manifest** with
the current scope list — an app created before a scope was added needs the scope added *and* a reinstall.
DMs specifically need `im:write`. The socket re-dials automatically when either token changes.

Event subscriptions: `app_mention` covers @mentions. Plain in-thread replies and channel-watch messages
only arrive if the app also subscribes to `message.channels` / `message.groups` / `message.im` **and** the
bot is in the channel.

Two scopes added in **v0.416.0** — **`files:read`** (attachments) and **`commands`** (the `/agentric`
slash command, declared in the manifest under `features.slash_commands`). An app installed before that
has neither: attachments fail closed with an explicit "the app likely lacks the `files:read` scope" audit
line, and `/agentric` simply doesn't exist. Add both, re-declare the command, reinstall.

## Ingress — mention, DM, or watched channel

For each inbound user message the socket:

1. **Strips a leading bot mention** (`<@BOTID>`) so an `/agent` prefix parses.
2. **Resolves run-as** — the identity map (`member_identities`, provider `slack`) first, then the Slack
   profile **email** → `getMemberByEmail`. Unmapped → the company identity. `canRun` is enforced on the
   resolved principal.
3. **Acks in-thread immediately**, threading on `thread_ts ?? ts` — so a mention starts a thread. The ack
   **names the agent that picked it up** (`chatAck`, shared with Discord and Telegram): in a channel where
   several agents are reachable and the auto-router, not the sender, chose one, an anonymous "On it"
   leaves the sender unable to tell who answered.
4. **Continuity first** — a follow-up inside a thread already bound in `slack_threads` continues *that*
   conversation: `Automations.continueSlackThread` finds the newest session for `channel`+`thread_ts`
   (`TerminalManager.sessionForSlackThread`) and spawns a run that `claude --resume`s the **same
   transcript**. A busy agent gets a "pick this up next" note rather than an overlapping run. This needs
   the pinned claude id — unattended runs launch with `--session-id $CLAUDE_SESSION_ID`, stored in
   `term_sessions.claude_session_id`.
5. **Else fires `slack` automations**, then falls through to the shared chat router.

Audit: `slack.connected` `{ botUserId }` on READY; `trigger.slack` per dispatch.

### Attachments (v0.416.0)

Slack marks a message carrying files with **`subtype: "file_share"`**, and the parser drops subtyped
messages (edits, joins, deletes) — so before this a pasted screenshot lost not the image but *the whole
message, text included*. `file_share` now routes as the ordinary user message it is.

Slack hands out metadata and an **authenticated URL**, never bytes: `downloadSlackFile` fetches
`url_private_download` with the bot token (≤5 files, ≤8 MB each) into the agent's own **`.inbox/`** — the
folder the console's paste-a-file path already uses — and `attachmentNote` names each by the relative path
it will have, so the agent can just `Read` it. Two failure modes are made loud rather than silent: an
unauthenticated/unscoped fetch gets Slack's **sign-in HTML with status 200**, which is reported as the
missing `files:read` scope instead of being saved as a "file"; and a non-`slack.com` host is refused
outright (the URL arrives inside an untrusted event). Audit: `slack.file.received` / `.failed` /
`.skipped`.

### Thread history — what was said before you were tagged (v0.424.0)

A mention delivers **one message**. Tag the bot on the fifth message of a live thread and, before this,
it was handed that line alone — so it either asked the human to paste the conversation back or, worse,
answered confidently about a thread it had never read. Reported from a live tenant on 2026-09-04, where
the agent replied *"I only receive the text of the message that @-mentions me"* and then guessed at a
cause.

The bot is already in the channel and already receives the event, so the rest is one authenticated call
away. `fetchThreadMessages` (`conversations.replies`) reads up to the **last 30** messages of the thread,
each clipped to 800 chars, and `threadNote` folds them into the prompt oldest-first. Senders are labelled
by the same resolution the run-as path uses, so a name in the transcript is a teammate the agent can look
up; another app's posts are named by their bot profile (`Beszel: ALERT web-3 cpu 98%`). The triggering
message is excluded — it is already in the prompt above.

Deliberately narrow, because a read costs an API call per message:
- **Only when there is history.** An un-threaded message's `thread_ts` falls back to its own `ts`; that
  message *opens* the thread, so no call is made.
- **Only past the continuity branch.** A resumed session already holds the transcript.
- **Never fatal.** A failure audits `slack.thread.unreadable` `{ channel, thread, error }` and the run
  proceeds, but the agent is *told* it is blind and why — an agent that knows a thread exists and cannot
  read it will otherwise invent a reason and tell the human a wrong one.

⚠ **Scopes are per conversation type.** `channels:history` covers **public** channels only — a private
channel needs **`groups:history`**, a group DM `mpim:history`, a DM `im:history`. All four are in the
bundled manifest, but an app created before them answers `missing_scope`. This is the trap the feature
has: with `channels:history` alone it works in every public channel and fails in every private one, so it
looks installed until the first private thread.

So the missing scope is reported **deterministically, by the server, in three places** — the agent's own
prompt is the weakest of them and never the only one:

1. **In the thread**, appended to the ack (`threadReadWarning`): *"I can only see the message that tagged
   me… the app is missing `groups:history`… an admin adds it and reinstalls."* The prompt is a *request*
   — the model may relay it, paraphrase it into something wrong, or answer as though nothing were
   missing, and the run least able to notice it is blind is exactly this one. The scope named is the one
   for **that** conversation type, and `not_in_channel` gets the different fix it needs (invite the bot)
   rather than sending an admin after a scope they already have.
2. **In the console** — `SlackSocket.status().threadScopeError` `{ channel, scope, error, at }` drives an
   amber banner on Settings → Integrations. The person who tagged the bot is rarely the person who can
   add a scope, and that admin never sees the thread.
3. **In the audit** — `slack.thread.unreadable` `{ channel, thread, error, scope }`.

The fix is always the same: add the scope in the Slack app config (OAuth & Permissions → Bot Token
Scopes) and **reinstall**.

### Replying in a thread the bot started (v0.416.0)

`slack_threads` is keyed by **session id** — one reply target per run — so a thread the *bot* opened (a
cron report posted with `slack_send`) had no row at all, and a reply under it fell through to the
unaddressed-chatter drop. **`slack_bot_threads`** is the thread-keyed index of every thread the bot has
spoken in, written at spawn and whenever `slack_reply`/`slack_send` opens a new one; `sessionForSlackThread`
unions the two.

Having spoken in a thread **is** the targeting signal: an untagged reply there is acted on with no
@mention, and when the original run is past resuming it is routed to *that thread's agent*
(`fallbackAgent`) rather than being re-classified by the intent router or answered with a roster. A thread
the bot has never posted in is still ignored in full silence.

### DM replies: which notification is being answered (v0.487.4)

A notification DM (approval, `ask` question, blocked task, an agent's `notify`, "your run finished") is
matched to a plain reply by RECIPIENT — "the newest pending thing we pinged you about" — which cannot
tell two agents apart. Slack's way of pointing at one message is to reply **in a thread under it**, so
`parseSlackEvent` exposes that as `replyToTs` (`thread_ts` when it is not the message's own `ts`) and
every DM the bot posts is recorded per message in `dm_refs`. A threaded DM reply runs only the lane the
root message was about, pinned to that approval / question / task / run; the bot's acks stay in that
thread. A thread under something an agent posted itself resolves through `slack_bot_threads`. A top-level
DM, or a thread under a message with no record, keeps the newest-first behaviour. The full outcome table
is in [discord.md](discord.md#dm-replies-which-notification-is-being-answered) — the three platforms
share `dmReplyTarget`. Pinned by `scripts/chat-dm-reply-target-test.cjs`.

### Addressing an agent (v0.416.0)

Slack **intercepts a leading `/`** as a slash command, so `/support-ops fix this` typed in a DM never
leaves the client — the one syntax the old help list advertised was the one that could not be sent. The
shared `normalizeChatCommand` now canonicalises **`@support-ops …`**, **`support-ops: …`** and a bare
**`support-ops …`** to the same `/support-ops …` shape, guarded on the first token being a real agent id
so "hello is anyone there" is not read as addressing an agent named `hello`. A single declared
**`/agentric <agent> <request>`** command arrives over the *same* Socket Mode connection (a
`slash_commands` envelope, still no public URL); its ack is posted first so its `ts` becomes the thread
root, and the spawned run is re-bound to it (`rebindSlackThread`) — so the answer and every follow-up stay
in one place.

Pinned by `scripts/slack-ingress-test.cjs`.

### Filters and channel watch (v0.390.0)

A `slack` automation's `filter` is `<scope> [when …] [unless …]`:

- **scope** — exact event type or channel id; `''` / `*` = any.
- **clauses** — the `webhook-ingress.ts` predicate grammar (`evaluatePredicates`) over the Slack event,
  with `text` = the mention-stripped body and `actor` = the resolved sender.

Naming a **channel id** also turns the automation into a **channel watch**: the socket stops dropping
non-mention messages there and calls `fireSlack(…, { channelWatch: true, router: false })`. Deliberately
narrow — only an *exactly channel-scoped* automation is woken (a `*` scope quietly eating every message in
every channel would multiply a live tenant's spend with nobody having edited anything), and the `/agent`
router never runs on a watch. Bot-posted messages are always dropped (`ev.fromBot`); an integration that
*posts* reports belongs on a webhook automation instead.

Slack filters are validated **at save time** — the predicate layer fails open at runtime, so that is the
only place a typo is caught. Pinned by `scripts/slack-content-filter-test.cjs`.

## Egress

| Tool | Exposed when | Does |
|---|---|---|
| `slack_reply` | `SLACK_REPLY=1` (Slack-triggered session) | replies on the bound thread — no channel id passed |
| `slack_react` | `SLACK_REPLY=1` | adds/removes an emoji on the message that **started** the bound thread (👀 working → ✅ done) |
| `slack_send` | `SLACK_EGRESS=1` (Slack configured) | posts to **any** channel by id or name, auto-joining public channels; `thread_ts` replies inside a thread |
| `slack_dm` | `SLACK_EGRESS=1` | DMs **any** person by Slack user id or email |

**Reactions (`slack_react`).** Marks the thread's ROOT message — the human's original message, so a
busy channel shows what's picked up / done without opening any thread. The target is the `slack_threads`
binding's `thread_ts` (`thread_ts ?? ts` at ingress), so an agent can only mark the conversation it was
triggered from. Accepts a shortcode with or without colons, the character itself, or an alias
(`check`/`done`, `working`); `already_reacted` / `no_reaction` count as success. Needs the
**`reactions:write`** bot scope — in the manifest since this release; an older app gets `missing_scope
(needed: reactions:write)` back as an add-and-reinstall instruction. One caveat: a run started by the
`/agentric` slash command is re-bound to the bot's ack (the thread root there), so its reactions land on
that ack.

**A reply under a post the agent made itself (v0.482.1).** A run that opened a thread with `slack_send`
was never launched with `slack_reply`. When a human replied there and the run was still alive, the text
was typed into it bare — indistinguishable from an operator at the keyboard — so the run answered in its
terminal, about whatever it was doing by then, and Slack saw silence. `continueSlackThread` now frames
such a reply (`slackBotThreadReply`: who, which thread, and the exact `slack_send({ channel, thread_ts })`
call that answers there) and the socket posts the ack itself. A thread the run was TRIGGERED from is
unchanged: bare text, no ack, `slack_reply` is the feedback.

`slack_send`/`slack_dm` are proactive: off-thread, unattended, no policy gate — audit only
(`slack.send` / `slack.dm` with `{ channel|to, ts, chars }`), the same posture as `slack_reply`.

Slack is also the default carrier for out-of-band notifications: approval cards
(`setApprovalNotifier` → `notifyApprovers`), agent questions (`setQuestionNotifier`), Task events
(`notifyTaskEvent`), self-service login links (`notifyLoginLink`), and the end-of-day fleet digest
(`digest_enabled` + `digest_channel` + `digest_hour`). Every one resolves its recipients through the
single `resolveRecipients(os, audience)` in `src/governance/recipients.ts` and shares `deliverDM`.

## Data model

```sql
CREATE TABLE IF NOT EXISTS slack_threads     (session_id PRIMARY KEY, channel, thread_ts, …);
CREATE TABLE IF NOT EXISTS slack_bot_threads (channel, thread_ts, session_id, …);  -- PK (channel, thread_ts)
```
`slack_threads` is bound at `createSession` and read back by `slack_reply` — one reply target per run.
`slack_bot_threads` is the inverse view, keyed by the thread: every thread the bot has spoken in, so a
reply can find its way to a run even when that run posted proactively. `sessionForSlackThread` unions
both; `knowsSlackThread` is the cheap "is this addressed to us" test.

## Gotchas

- **App Home → Messages Tab must be enabled** or the bot cannot receive or reply to DMs — check this
  before debugging DM routing.
- **Scopes are add-then-reinstall.** An older app silently lacks any scope added since it was installed.
- **`app_mention` is not enough for threads.** Plain replies need `message.*` subscriptions *and* the bot
  in-channel.
- A `*`-scoped automation is not a channel watch — only an exact channel id is (by design).
- **`file_share` is a user message, not a system one.** Any future "drop subtyped messages" rule must
  exempt it, or attachments silently take the whole message down with them.
- **`url_private_download` answers an unauthenticated fetch with HTML and status 200**, not a 401 — the
  classic way a file download "works" and yields a 40 KB sign-in page instead of the screenshot.
