# Native connectors — reference

How Agentric talks to the outside world, connector by connector. Each page documents the **as-built**
integration: setup, ingress path, egress tools, data model, audit events, and the gotchas that already
bit us.

| Connector | Ingress | Egress | Public URL needed? | Page |
|---|---|---|---|---|
| **Slack** | Socket Mode (outbound WS) | `slack_reply`, `slack_send`, `slack_dm`, digest, DMs | no | [slack.md](slack.md) |
| **Discord** | Gateway (outbound WS) | `discord_reply`, `discord_send`, `discord_dm`, digest, DMs | no | [discord.md](discord.md) |
| **Telegram** | long polling (`getUpdates`) | `telegram_reply` | no | [telegram.md](telegram.md) |
| **ClickUp** | webhook (`POST /hooks/clickup`) | `clickup_reply` | **yes** | [clickup.md](clickup.md) |
| **GitHub** | — (credential source) | `GH_TOKEN` in the shell + API bearer; `github_refresh` | no | [github.md](github.md) |
| **Composio** | webhook (`POST /triggers/composio`) | the SaaS long tail, via a minted Tool Router URL | for triggers only | [composio.md](composio.md) |
| **DataForSEO** | — | `dataforseo-mcp-server` over stdio, API login from the vault | no | [dataforseo.md](dataforseo.md) |

Design history and the five original use cases live in [`../connectors-and-triggers.md`](../connectors-and-triggers.md)
— note its as-built banner: the shipped tree diverged from that spec, and these pages are the current
source of truth.

## Two planes

The word "connector" used to smuggle together two opposite things. They are separate here:

- **Ingress (triggers)** — how the outside world *starts or feeds* an agent: a Slack mention, a Discord
  DM, a Telegram command, a ClickUp comment, a Composio webhook. Company-owned, configured once by an
  owner/admin.
- **Egress (connectors)** — what an agent *uses to act*: post a message, send mail, read a repo. Always an
  MCP tool call materialised into the session's `.mcp.json`, always through the gate hook.

The company app is usually **bidirectional**: the same Slack bot token that receives events is the
identity that posts.

## What every native channel shares

**One company app, per-member identity.** Each channel is configured once, workspace-wide. Per-member
behaviour rides on top of that single app: every inbound event names a sender, which is resolved to an
Agentric member and becomes the run's **run-as** identity (their personal connectors, their inbox), with
`canRun` enforced on that principal. Resolution order differs by channel:

| Channel | Sender → member |
|---|---|
| Slack | identity map (`slack`) → Slack profile **email** → `getMemberByEmail` |
| Discord | identity map (`discord`) only — a bot cannot read a user's email |
| Telegram | identity map (`telegram`) only — no email exposed |
| ClickUp | commenter **email** → `getMemberByEmail` |

Unmapped senders fall back to the company identity. The map is `member_identities`
(`IDENTITY_PROVIDERS = slack | discord | telegram | email | github`), edited on the Team page under
**Chat IDs**, one handle per provider, PK `(provider, external_id)`.

**Run-as vs provenance.** A session row separates `spawned_by` (provenance — `automation:<id>`,
`chat:<agent>`, or the console member) from `run_as` (the identity it acts under). A chat-triggered run is
owned by the automation for provenance yet acts as — and is visible to — the human who sent the message.

**The `/agent` router — automations are optional.** When an inbound message matches no automation,
`Automations.routeChat` / `routeUnmatched` parses a leading `/agent-name` and spawns that agent as a
one-off governed run. `/agent-os <agent> <request>` and the bare `/<agent> <request>` both work, on every
channel (the `/agent-os` namespace prefix is normalised away). An unaddressed or unknown name posts a help
list back. Toggle: `chatRouterEnabled` (Settings → Integrations, default on). So connecting a bot once
makes the **whole fleet** reachable; per-channel automations become overrides.

**Thread continuity.** A follow-up on a bound thread resumes the *same* transcript
(`claude --resume`, pinned via `term_sessions.claude_session_id`) instead of re-triggering. One binding
table per channel, all written at `createSession` and all read back by the reply tool so the agent never
supplies — or can spoof — a destination:

| Channel | Table | Thread key |
|---|---|---|
| Slack | `slack_threads` | channel + `thread_ts` |
| Discord | `discord_threads` | the branched thread (or channel/DM) |
| Telegram | `telegram_threads` | chat id (+ forum topic id) |
| ClickUp | `clickup_threads` | task id |

**Governance.** Every egress is an `mcp__*` call through the gate hook → policy → audit. Triggered runs
additionally obey `canRun(runAs, agentId)` before firing. The reply/send tools are session-secret-gated
loopback calls to `/api/*` routes that sit **before** the member-auth gate — see
[`../agent-mcp-tools.md`](../agent-mcp-tools.md) for the tool ↔ route ↔ store matrix. Chat egress is
audit-only, no policy gate (`slack.send`, `slack.dm`, `discord.send`, `discord.dm`, `clickup.reply`).

**Out-of-band notifications** — approvals, agent questions, task events, login links, the EOD digest —
resolve recipients in exactly one place, `resolveRecipients(os, audience)` in
`src/governance/recipients.ts` (`approvers` / `admins` / `member` / `sessionOwner`), and share `deliverDM`
(identity map → `dmUser`). Never re-derive members in a new notifier.

**Zero dependencies.** Every client uses the global `fetch` / `WebSocket` (Node 22+). No `ws`, no vendor
SDK. Every call returns `{ error }` rather than throwing, so a flaky network degrades gracefully.

## Continue, nudge, or start fresh (v0.491.0)

A **plain** message in a Slack/Discord DM or a Telegram chat used to continue whatever run it followed:
on Slack/Discord the newest run that had DM'd the sender in the last 24h (counted from the notification,
finished or not), on Telegram the chat's last run forever. `src/edge/chat-continuity.ts` now decides on
three facts — is the run mid-turn, has it reported done, how long has the conversation been quiet:

| Situation | What happens | What the sender sees |
|---|---|---|
| run is mid-turn, or quiet < 30 min | continue | the ordinary ack (Telegram: nothing) |
| in between | continue | "↪️ Continuing with **alpha** on *Q3 report* (quiet for 3h). Reply `new` to start fresh instead." |
| reported done and quiet ≥ 4h, or quiet ≥ 24h | fresh run, **same agent**, given a one-line recap of what it replaces | "🆕 Started fresh with **alpha** — the last conversation (*Q3 report*) finished 5h ago. Reply `continue` to pick that one back up." |

Quiet time runs from the LATEST of: the sender's last message in that conversation (`chat_convos.last_at`),
the run's last turn-end (`term_sessions.last_activity`), and the last time we pinged them about it.

- **`new` after a nudge** interrupts the turn the message just started and re-sends the original message
  to a fresh run. **`continue` after a fresh start** sends the original message to the previous run and
  stops the fresh one. Both offers last an hour (`OFFER_TTL_MS`); after that the word is ordinary text.
- **`new` with nothing pending** ends the conversation: the next message is routed like a first one.
  (Telegram's `/new` already did this; Slack swallows a leading `/`, so the bare word is accepted everywhere.)
- **Never judged:** a reply that points at a message (Discord's reply arrow, a Slack thread under a
  notification, Telegram's Reply), Slack/Discord channel threads, and unaddressed Telegram group chatter.
  Each is the human naming the conversation — or not talking to us at all.
- Deterministic by design — no model call. Detecting a *topic* change inside the middle band is not
  attempted; the nudge is the escape.
- Thresholds: **Settings → Integrations** (`settings: chat_continuity`; `enabled: false` restores the old
  behaviour exactly). A Slack/Discord DM older than the 24h binding window still goes to the router as
  before. Audited `chat.continued` (`nudged`, or `mode: reopened`) and `chat.fresh` (`by: rule | human`).
  Pinned by `scripts/chat-continuity-test.cjs`.

## Generic MCP connectors

Beyond the native six, `src/connectors/connectors.ts` stores arbitrary MCP servers materialised into each
session's `.mcp.json`:

- **Transport** — `stdio` (a local launch command + `env`) or `http` / `sse` (a URL + `headers`).
- **Scope** — `org` (company-wide, one shared identity, fanned into every member's sessions) or `personal`
  (`ownerMemberId`; injected only into that member's own sessions), plus the `shared` flag that lends a
  personal connector to the team **acting as its owner**.
- **Composio is the exception**: `mintsUrl('composio')` is true, so its URL is minted per launch rather
  than stored.

Credentials for stored connectors live in the gitignored data home, not the repo. A multi-tenant
deployment should move those values into the vault.

## `/agentric` helper commands (v0.432.0)

One closed verb set, answered by the server with no agent run, on every chat ingress plus ClickUp
(`src/edge/agentric-commands.ts`, `Automations.agentricCommand`). Intercepted at the top of
`fireSlack` / `fireDiscord` / `fireTelegram` (ahead of automations and the router) and in
`ClickupIngress.bridge`.

| Verb | Chat (Slack · Discord · Telegram) | ClickUp comment |
|---|---|---|
| `help` | ✅ | ✅ |
| `tasks [open\|done\|all]` | ✅ assigned to / filed by / run as you | pointer only |
| `task new <title> [@agent]` | ✅ naming an agent assigns + starts it | pointer only |
| `task <id> <text>` | ✅ into the discussion | pointer only (`/agentric <text>` does this) |
| `status` · `done` · `reopen` | ✅ with `<id>` | ✅ id optional — defaults to the ticket's task |

Strict grammar: a status verb only counts as the whole message; anything that doesn't parse routes exactly
as before (`/agentric <agent> …` → that agent). Every verb but `help` needs the sender resolved to a
member. Verbs win over agent ids — an agent named `help`/`task`/`tasks`/`done`/`reopen`/`status` is
reachable as `/<name> …`, not `/agentric <name> …`. Audited `chat.command`.
