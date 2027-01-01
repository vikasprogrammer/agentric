# Agentric — working notes for Claude

A generic, governed operating system for running autonomous agents safely. The one invariant:
**every side effect an agent has on the world passes through a single mediated gateway** where
Policy classifies, Approvals suspends for a human, Budget debits, Identity asserts, Idempotency
dedupes, and Audit records. Remove the gateway and all of that becomes docs. Keep the core generic
and open-sourceable: `src/core` and the kernel import contracts only from `src/types.ts`, never from
brand/plugin code.

## Naming — "Agentric" is the brand, `agent-os` is the plumbing

The product is **Agentric** (agentric.io). That name is the **brand layer only**: user-facing copy
(console, README, `docs/`, agent-facing prompts, chat/bot display names, systemd `Description=`) plus
the **GitHub repo**, which is now **`vikasprogrammer/agentric`** — always pass `--repo
vikasprogrammer/agentric` to `gh` (GitHub permanently redirects the old `agent-os` URL, so existing
remotes keep working; never let a new repo claim that old name or the redirect dies).

Everything load-bearing keeps the `agent-os` identifier and MUST NOT be renamed here — the CLI binary
and npm package `agent-os`, `AGENT_OS_*` env vars, the `AOS_*` prefix, the `AgentOS` class, the
`mcp__agentos__*` tool namespace, the `/agent-os <agent>` chat command, systemd/launchd unit names
(`agent-os.service`, `com.agentos.northwind`), data homes (`~/agent-os-data/…`), `agent-os.db`, the
local checkout paths (`~/Projects/agent-os`, `~/agent-os-live`, `~/aos-wt`), and the GitHub **App**
slug `agent-os-northwind` (renaming that one changes its installation URLs and breaks per-member
GitHub auth). Those are live across the tenant boxes and baked into absolute paths; a full internal
rename is a **migration**, folded into the next box move, never a standalone sweep.

## This repo is PUBLIC — no real infrastructure in a tracked file

Every host, IP, ssh target, personal path, tenant slug and owner email in this repo is a
**placeholder**: tenants are `northwind` / `globex` / `initech` / `umbrella`, hosts are
`your-box.tailnet.ts.net` / `*.example.com`, IPs come from the RFC 5737 documentation ranges
(`203.0.113.x`, `198.51.100.x`), homes are `/home/agent-os` or `~/…`. Keep it that way — when you
document a real incident, write the placeholder, not the box you actually sshed into.

The real values live OUTSIDE the repo, on this machine only:
- **`~/.claude/agentric-fleet.local.md`** — the decoder ring (placeholder → real tenant/host/IP/App slug).
- **`~/.agentric-live.env`** (0600) — the live deploy identity `scripts/make-live.sh` sources
  (`AOS_LIVE_TENANT`, `AOS_LIVE_LABEL`, `AOS_LIVE_LOG`, …). Without it the script falls back to the
  generic `acme` defaults and fails fast with "launchd job com.agentos.acme is not loaded".
- **`~/.claude/skills/fleet-insights/`** — the maintainer skill that reads the live tenant DBs over ssh.
  It used to ship here; it carries ssh targets, so it is personal-scope now and must not come back.

The decoder ring is imported below, so on a maintainer's machine the real values are in context without
ever entering the repo; on anyone else's clone the import is simply a missing file and this stays a
placeholder-only public manual. **Never inline what it resolves to** — write the placeholder here and let
the import do the decoding.

@~/.claude/agentric-fleet.local.md

## Build / run / test

```bash
npm run build        # tsc → dist/   (npm run typecheck for --noEmit)
npm run serve        # web console + API → http://localhost:3010   (alias: agent-os serve)
npm run demo         # scripted governance demo over mock capabilities, prints the audit trail
cd web && npm run build   # the React console (web/dist is served by the Node server)
```

There is no test runner. Validate changes by: `npm run typecheck`, `cd web && npm run build`, running
`npm run demo`, and — for server/store logic — small in-process Node scripts that `require('./dist/...')`
(spin up `createHttpServer` on an ephemeral port and drive it with `fetch`; avoids tmux/ttyd and port
conflicts). Don't rely on backgrounding `agent-os serve` inside one shell call — it's flaky here.
**⚠ Isolate test scripts:** `loadAgentOS()` with no env resolves the home to **`./data` — the LIVE
default-tenant DB** (config `tenant` = `northwind`), NOT an ephemeral `:memory:` one (only the
demo/`AgentOS` with no `paths` is in-memory). A throwaway `loadAgentOS()` smoke test will therefore
write test rows into the real DB. Always `export AGENT_OS_HOME=<scratch dir>` (and `rm -rf` it) before
running such a script, or you will pollute live data.
**⚠ Also `export AOS_NO_TTYD=1`:** a script that builds a `TenantRegistry`/`startServer` spawns a ttyd per
tenant, and only `TenantRegistry.stopAll()` (wired into `startServer` alone) kills it — so a harness that
ends, or calls `process.exit`, LEAKS one. On the instawp box 86 of them accumulated over ~2 weeks and pinned
every core (1604% CPU, load 92 on 12 cores) because the ephemeral-port recipe above handed ttyd `-p 1`,
which it cannot bind and retries forever. v0.362.0 refuses an unbindable port, kills the child on exit, and
sweeps orphans every 5 min (`orphan.reaped`) — the env var is still the clean way to say "no browser
terminal in a test". Leftovers show as `ttyd … attach.sh /tmp/aos-*-test-*/tmux.sock` in `ps`.

**What a change needs to take effect (the long-running server holds old code in memory):**
- **Server/API or store code (`src/server.ts`, `src/state/*`, `src/kernel.ts`, loopback routes like
  `/api/publish`):** `npm run build` **+ restart** the server. Until you restart, a *new* loopback
  route 404s-then-falls-through to the member-login gate, so an agent's call comes back **401 "not
  authenticated"** — a stale-server symptom that masquerades as an auth bug. Quick check after
  restart: `curl -XPOST localhost:3010/api/<route> -d '{"session":"nope"}'` should give **404**
  (route present), not 401. (Prod Linux: `sudo systemctl restart agent-os`. **This Mac Mini** — the
  `northwind` tenant runs under launchd as `com.agentos.northwind` (`~/Library/LaunchAgents/com.agentos.northwind.plist`,
  KeepAlive, home `~/agent-os-data/northwind` (kept OUTSIDE the repo checkout so a spawned agent's
  parent-dir CLAUDE.md walk can't pick up this repo's own CLAUDE.md; new tenants go alongside as
  `~/agent-os-data/<slug>`), on :3010, fronted by `tailscale serve` http→3010): **"make it live" is
  `scripts/make-live.sh`** — it syncs each dedicated live checkout (`~/agent-os-live`, and any other
  tenant's own) to `origin/main`, installs only if a lockfile moved, builds both bundles, gates on
  `npm run test:governance`, restarts via `launchctl kickstart` (never `pkill`), and verifies `/health`
  reports the version it just built, printing the rollback command if it doesn't. It deploys **every
  tenant listed in `AOS_LIVE_TARGETS`** (`<tenant>:<checkout>:<port>[:<label>]`, space-separated, in the
  untracked `~/.agentric-live.env`) — a second tenant on the box silently keeping old code because the
  script only kicked one launchd label was a real recurring bug. All builds run BEFORE any restart, so a
  bad commit leaves every server untouched; `--only <tenant>` narrows it, `--dry-run` shows what would
  deploy. It also takes a **box-wide lock** (`~/.agentric-live.lock`): two concurrent runs share every
  live checkout, so the second one's `git reset --hard` lands inside the first one's build and the first
  restarts a service on a binary it never resolved — while reporting success, because it verifies
  `/health` against the version it *expected*. Two sessions did exactly this on 2026-09-17 and got away
  with it only because both were on the same sha. A second run now fails fast naming the holder; a dead
  or ancient lock clears itself, and `--force-lock` breaks one deliberately. `--dry-run`/`--help` are
  never blocked. The manual
  equivalent is `npm run build && launchctl kickstart -k gui/$(id -u)/com.agentos.northwind`; logs at
  `~/agent-os-data/northwind/server.log`; load/unload with `launchctl load -w|unload <plist>`.)
- **Agent-facing MCP tools (`src/memory/memory-mcp.ts` — `recall`/`remember`/`revise`/`forget`, the
  `kb_*` tools, `ask`/`check_inbox`/`report`/`update`/`publish`/`library_list`, `schedule`/`unschedule`,
  …; full list in `docs/agent-mcp-tools.md`):** changing a tool's SCHEMA needs `npm run build` **+ relaunch
  the session** (claude spawns the MCP server fresh per session, so a live session keeps the old tool list
  until respawned). Changing a tool's server-side `/api/*` HANDLER also needs the **server restart** above.
- **The web console (`web/src`):** `cd web && npm run build` (no server restart needed — the Node
  server serves `web/dist` off disk; just reload the browser).

Product pillars and their implementation maturity are tracked in `docs/PILLARS.md` — check it before
starting feature work, and update the status grades when a pillar's reality changes.

## Running locally on macOS (self-contained — no nginx)

The deploy box is Linux/systemd, but the default path runs on a Mac with no extra infrastructure:

```bash
brew install tmux ttyd     # the only native deps; everything else is Node built-ins
npm install && npm run build && (cd web && npm install && npm run build)
npm run serve              # → http://localhost:3010   (ttyd on :3011)
```

The single Node process fronts everything — app, JSON API, **and the browser terminal**: when the
uid-isolation flag is off (the macOS default), `src/server.ts` reverse-proxies `/terminal/` (HTTP +
the ttyd WebSocket upgrade) to the local ttyd itself, login-gated with the same per-session attach
authz nginx enforces in prod (`sharedTerminalProxy`/`sharedTerminalUpgrade`). So **nginx is only a
production concern** — locally nothing sits in front of the Node server. In prod nginx fronts
`/terminal/` and the app never receives those requests, so the shared proxy is inert there.

macOS gotchas already handled in `terminal/claude-launch.sh` (the deploy box's bash 4 / GNU coreutils
hid these): bash **3.2** errors on expanding an empty array under `set -u` — guard with
`"${ARR[@]+"${ARR[@]}"}"`, never a bare `"${ARR[@]}"` on an array that may be empty; and BSD `find`
has no GNU `-printf` — use a shell glob. Keep new per-session scripts portable to bash 3.2 + BSD
userland, or they'll pass on Linux and silently kill sessions on a Mac.

**Linux-only by design:** the Phase A per-user OS isolation (`src/edge/launcher.ts` — systemd
DynamicUser, `systemd-run`, slices, `/proc`) is gated behind `AOS_UID_ISOLATION` (off by default) and
has no macOS equivalent. On a Mac you run single-user **local mode** (`LocalSessionBackend`).

## Layout (software vs. data)

- **Software** = this repo: `src/`, `web/`, bundled example agents (`config/agents`) + default policy
  (`config/policy`).
- **Data home** = the user's state, resolved by `src/home.ts` (`$AGENT_OS_HOME` → config `home` → `./data`).
  Holds their agents, the **global skills library** (`skills/<name>/SKILL.md`), policy override,
  audit JSONL, tmux socket, and the **per-workspace SQLite DB**.
  One home + one `PORT` = one isolated instance; run several side by side.

### Multi-tenancy (the DB file is always the tenant boundary)

Two ways to run more than one tenant; both keep every store operating on one tenant's DB (no table
grew a `tenant`/`workspace_id` column):
- **Process-per-tenant (the deployment default).** Each tenant is its own `agent-os serve` process:
  distinct `AGENT_OS_HOME` + **`AGENT_OS_TENANT`** (overrides config `tenant`) + `PORT`. Fully isolated,
  simplest. `scripts/run-tenant.sh <slug> <home> <port> [owner]` wraps the env; `scripts/tailscale-serve.sh`
  fronts ≤3 of them on one Tailscale name (HTTPS 443/8443/10000 → separate origins). Runbook:
  `docs/process-per-tenant.md`.
- **Many tenants in one process** — `src/tenant-registry.ts` builds one isolated runtime per tenant
  (own DB/tmux/ttyd/cron/Slack), listed in a control plane (`src/state/control.ts` → `<home>/control/control.db`),
  routed by **subdomain** (`<slug>.<baseDomain>`, set `baseDomain` in config) or the loopback
  **`x-aos-tenant`** header (in-session agent calls have no Host — `terminal.ts` exports `AOS_TENANT`,
  the gate-hook/MCP forward it). Provisioning is superadmin-only: `agent-os tenant create` /
  `POST /api/admin/tenants` (gated by `AOS_SUPERADMIN_TOKEN`). The seed tenant (config `tenant`) keeps
  the legacy un-nested home. The registry is **dormant in process-per-tenant mode** (one tenant at the
  apex host). See `docs/scoping-model.md`.

Key modules:
- `src/types.ts` — all shared contracts (the only thing the core imports). `Role`, `Member`,
  `AgentAccess`, `canApprove()` live here.
- `src/kernel.ts` — composition root. Builds the DB, all governance planes, gateway, orchestrator.
- `src/gateway/gateway.ts` — the 7-step mediated effect boundary. The heart of the trust layer.
- `src/server.ts` — zero-dependency Node `http` server: JSON API + serves `web/dist` + terminal sessions.
- `src/terminal.ts` — tmux-backed agent sessions; routes every effect through the same gateway via the
  PreToolUse gate hook (`terminal/gate-hook.sh`). **Four real runtimes** — `claude-code`, `codex`, `opencode` and `antigravity`
  (`AgentManifest.runtime`; `CODING_RUNTIMES` in `src/types.ts` declares what each supports, probed via
  `runtimeSupports()` / `isCodingRuntime()` — never compare runtime ids). `launchAgentRuntime` picks
  `terminal/<runtime>-launch.sh` and `$HOOK` = `terminal/<spec.gateHook>`. claude-code + codex SHARE
  `gate-hook.sh`, which switches its tool→capability routing table on `$AOS_RUNTIME`. Codex holds the
  invariant differently (shell via the hook, writes via an OS sandbox, MCP server-side) and degrades on
  attach/resident-chat/cost/skills — see `docs/codex-runtime.md`. **opencode has no command-hook facility
  at all**, so its gate is a JS PLUGIN (`terminal/opencode-gate-plugin.js`, a second implementation of the
  same `/api/gate` contract — fix one, re-read the other) that the launcher copies into
  `.opencode/plugin/`. Two traps there: opencode loads **`.js` only** and ignores `.mjs`/`.ts` SILENTLY, and
  `--pure` disables plugins outright — either would yield an ungoverned agent, so the generated config
  writes every permission as `"ask"` and the PLUGIN relaxes it, making a non-loading gate fail closed
  rather than silent. Sub-agents are disabled there (opencode#6396: hooks may not fire for a sub-agent's
  calls). Runtime CLIs are installed from **Settings → Runtime → Runtimes** (owner-only, audited
  `runtime.install.*`); the agent runtime picker offers the same install when the box lacks the binary.
  See `docs/opencode-runtime.md`. **antigravity** (Google's `agy`) HAS a PreToolUse hook but its own wire
  and tool names, so `terminal/antigravity-gate-hook.sh` is an ADAPTER onto the shared `gate-hook.sh` that
  DENIES unknown tools (agy ships ~100). Its hook + a one-entry MCP hub (`terminal/antigravity-mcp-hub.js`)
  live in the GLOBAL `~/.gemini/config` as session-agnostic entries keyed off inherited env — workspace
  hooks don't load in an untrusted folder and workspace-plugin MCP never loads in the TUI. Two traps, both
  verified: agy HOT-RELOADS hooks.json and a workspace `.agents/hooks.json` `{"agentric":{"enabled":false}}`
  disables the global gate, so every `.agents/`/`~/.gemini` write is refused (adapter + engine, all
  runtimes); and agy OUTLIVES its pane, so the launcher runs it as a waited child and passes a leading
  `--log-file …/session-<id>.agy.log` for the process janitor. See `docs/antigravity-runtime.md`.
  **Adding a runtime, or upgrading a CLI? Start at `docs/adding-a-runtime.md`** — the playbook and checklist
  every harness lesson lands in (gate shapes, EVERY CLI approval layer off, prompts that hang unattended,
  revive via `attach.sh`, session id in argv for the janitor). Add each new lesson there in the same PR.
  Only claude-code auto-loads `CLAUDE.md`: codex, opencode and antigravity all get the
  agent's persona + Company context composed into **`AGENTS.md`** by their launcher. At launch it resolves each claude-code agent's
  **runtime tuning** (`resolveRuntimeTuning` in `src/types.ts`: agent manifest → workspace default → CLI
  default) and exports `CLAUDE_MODEL`/`CLAUDE_EFFORT`/`CLAUDE_PERMISSION_MODE`, which `claude-launch.sh`
  maps onto `--model`/`--effort`/`--permission-mode` (model+effort both lanes; permission-mode interactive
  only — headless keeps `--dangerously-skip-permissions`; unset → `auto`, which only tunes the fallback for
  tools the gate hook doesn't govern, never the gate itself). A fourth knob, **`outputStyle`**
  (same precedence chain, `src/edge/output-styles.ts`), is NOT a CLI flag: the launcher writes it into
  the session's `--settings` JSON as `outputStyle`, which is how Claude Code takes a style — the system
  prompt PROPER, plus its own per-turn style reminder. Built-ins (`Default`, `Concise`, `Proactive`,
  `Explanatory`, `Learning`) need no file; CUSTOM styles live in the workspace library
  (`<home>/output-styles/<Name>.md`) and are materialised into each agent's `.claude/output-styles/` at
  launch like skills. **claude-code only** — probe the `outputStyle` capability, never compare runtime ids.
  Four traps, all verified: an UNKNOWN style name is silently ignored (exit 0, runs Default), so
  `sanitizeRuntimeTuning` validating against `OutputStylesStore.names()` is the only place a typo is
  caught; a custom style DROPS Claude Code's built-in software-engineering instructions unless its
  frontmatter says `keep-coding-instructions: true`; subagents don't inherit a style; and a plugin with
  `force-for-plugin` overrides the user's choice outright (one more reason for
  `AOS_CLAUDE_CONFIG_ISOLATION=1`). The resolved style is stamped onto `term_sessions.output_style`, and
  the console reports **adoption only** — `outputStyleAdoption()`, a count of who ran what. It never
  reports a saving, deliberately: this knob REPLACED the old `verbosity`/`TERSE_OUTPUT_BRIEF` flag
  (v0.406.0), whose two ancestors both shipped cost figures that could not mean what they said
  (`output_tokens` is ~85% tool-call arguments, so narration is ~15% of it and the ceiling on any style's
  effect on spend is ~1%). Effect belongs to `npm run bench:output-style` — paired, controlled, with a
  bootstrap CI that refuses a verdict inside the noise — and to its **completeness** column ahead of its
  token column. The full autopsy is in the header of `src/edge/output-styles.ts`; read it before
  proposing a prompt-wording lever again.
  The launcher also resolves the agent's opt-in
  **`shellSecrets`** (manifest list of vault keys, e.g. `["GH_TOKEN"]`) via `injectShellSecrets` and
  exports each as a shell env var (so a plain CLI like `gh` authenticates); connectors still get theirs
  via the MCP bag. Agent-scoped principal (widening to `*`), audited `shell.secret.injected`/`unresolved`.
  A **second, admin-driven path** exports the same way: `injectAssignedSecrets` reads the
  **`secret_assignments`** table — the inverse view of `shellSecrets`, managed from **Settings → Secrets**
  (assign a stored secret to agents rather than declaring keys in each manifest). An assignment names the
  secret by its `(owner-principal, key)`, so one canonical value fans out to many agents without a
  per-agent copy; injection resolves that owner's value and exports it (audited
  `shell.secret.injected`/`unresolved` with `via:'assignment'`). Both paths are **injection only** — an
  assignment never widens who can `secret_get` a value. Then
  **`injectMemberGithub`** runs right after: if the run's **run-as member** linked their own GitHub
  account (per-member OAuth — `src/edge/github-identity.ts`, `docs/per-member-github-plan.md`), THEIR
  vault-stored user token OVERRIDES the agent bot's `GH_TOKEN`/`GITHUB_TOKEN`, so git/PRs are authored as
  the actual human (bot = fallback). Token stored under the member principal (never shared `*`), refreshed
  on demand; audited `github.token.injected`. ⚠ The **bot** half is org-SCOPED: one App can be installed
  on several orgs and each install mints its OWN token, so a push to an org the injected token doesn't
  cover 404s with a perfectly valid credential and reads as "the repo doesn't exist". `github_installation_id`
  is the PRIMARY (what launch injects, exported as `AOS_GH_ORG`); `github_installations` is the whole
  registry (`AOS_GH_ORGS`, and a prompt block naming the gap); each installation caches under
  `github_bot_token:<id>`. `ensureBotToken(nowMs?, by?, org?)` / `loadBotToken(org?)` take an org login —
  never assume the ambient `GH_TOKEN` reaches every org. **Plain `git` is covered**: on a multi-org bot run
  `configureGitCredentials` turns on `credential.useHttpPath` so git hands the helper `path=<org>/<repo>`,
  and the helper fetches that installation's token from `POST /api/agent/github/credential` (session-secret
  loopback, any failure falls back to `$GH_TOKEN`). **`gh` is NOT** — it ignores git credential helpers, so its ambient
  token stays on the primary org; the escape hatch is the conditional **`github_token({ org })`** MCP tool
  (`GH_ORG_TOKEN=1`, offered only on a multi-org bot run), which hands back that org's token to re-export. The helper is deliberately off
  for a run carrying a linked member's token, and the route refuses one too: a per-repo bot token would
  re-author that human's commits as the bot. The member OAuth lane already spans orgs.
- `src/governance/` — `policy.ts` (JSON rule engine; first-match, glob capability + `when` arg predicates,
  optional `match.agents` to scope a rule to named agents (never matches a run that names none; the sweeps check each).
  `withAlwaysAllow`/`hasHardDeny` back the Inbox **"Always approve"** — an owner appending a durable `allow`
  rule from an approval card, inserted AFTER every `never` so deny guardrails survive; `POST
  /api/approvals/:id/always`, audited `policy.rule.added`), `approvals.ts`, `audit.ts`, `team.ts`,
  `settings.ts` (Company context **+ workspace runtime defaults**: the fleet-wide model/effort/permission
  fallback, `runtimeDefaults`/`setRuntimeDefaults`), `skills.ts` (global `.claude/skills` library,
  materialised into every claude-code agent at launch by `TerminalManager` — narrowed by the agent's
  own `skills` allowlist ANDed with each skill's audience; see `docs/per-agent-context.md`, which also
  covers the sibling `tools` allowlist over the agentos MCP tool list. Both default to "everything" and
  shape CONTEXT only — neither grants or withholds a capability, the gateway still governs every
  effect), budget, identity, `policy-baseline.ts` (**baseline drift** — a tenant's persisted
  `<home>/policy/default.policy.json` is a SNAPSHOT and stops tracking the bundled default forever, so a
  rule the product RETIRES keeps firing on live tenants; the blunt `shell.exec`+`risky` rule dropped in
  v0.17.0 was still waking owners on three tenants a year later, found each time only by a human auditing
  the approvals table. A **retirement ledger** + `baselineDrift()` classify each rule as retired /
  missing / tenant-authored, audited at boot as `policy.drift.detected`. ⚠ Mind the asymmetry: ADDING a
  guardrail still belongs in the ENGINE via `stricterDecision` — never as a JSON rule — while RETIRING
  one is surfaced and left to an OWNER click (`POST /api/policy/drift/drop`), because it loosens
  governance and the same rule is pure noise on one tenant and a guardrail somebody uses on another.
  Matching is deep-equal on the shipped signature, so an EDITED rule is intent and is never offered for
  removal).
  The Inbox surface itself — its data model, the notifier/chat-mirror sinks, per-member read/dismiss, and
  the gap roadmap — is documented in `docs/inbox-plan.md`.
- `src/edge/automations.ts` — Automations: cron/webhook/composio/**slack**/**discord** triggers that spawn
  agent sessions unattended (zero-dep cron parser, scheduler tick, pile-up guard via tmux liveness, public
  `/hooks/<id>?key=`). Naming: Automation = user-facing object; Trigger = firing condition; Orchestrator
  = internal run engine. `fireSlack`/`fireComposio` dispatch inbound events to matching automations. When
  a Slack/Discord message matches **no** automation, a **generic `/agent` chat router** (`routeChat` +
  `spawnChatAgent`, toggle `chatRouterEnabled`, default on) is the fallback: the sender addresses any
  claude-code agent by name (`/pod-troubleshooter …`) and it spawns as a one-off run (provenance
  `chat:<agent>`, run-as the sender, same gate); an unaddressed/unknown name posts a help list back. So the
  whole fleet is reachable **without** a per-agent automation — automations become optional overrides. Also
  hosts **agent-scheduled one-shots** (`type:'once'` + `run_at`/`run_as`): the `schedule`/`unschedule` MCP
  tools call `Automations.schedule`/`cancelScheduled` so an agent can defer a future run of itself (same
  agent + run-as identity); `tick()` fires it once when due then disables it. Bounded by `SCHEDULE_*`
  (1 min–30 days, ≤25 pending/agent) — see the governance note in `docs/agent-mcp-tools.md`.
- `src/edge/slack-socket.ts` + `src/connectors/slack.ts` — **native Slack via Socket Mode**: one company
  Slack app (app-level `xapp-…` + bot `xoxb-…` tokens in Settings → Integrations) opens an OUTBOUND
  WebSocket to Slack — **no public URL needed** (works on a Tailscale-private/on-prem box that can reach
  `*.slack.com` outbound). On @mention/DM it fires `slack` automations **as the member who sent the
  message** (run-as resolution: the **identity map** `slack` handle first, then Slack profile email →
  `getMemberByEmail`; unmapped → company identity). A leading bot-mention (`<@BOTID>`) is stripped before
  routing so the `/agent` prefix parses. The bot posts an immediate in-thread ack (replies thread on
  `thread_ts ?? ts`, so a mention starts a thread); the agent replies via its own Slack egress tools (the
  Composio company Slackbot). **Thread continuity:** a follow-up message inside a thread already bound to a
  session (`slack_threads`) continues THAT conversation instead of re-triggering — `dispatch` calls
  `Automations.continueSlackThread` (finds the newest session for `channel`+`thread_ts` via
  `TerminalManager.sessionForSlackThread`, then spawns a run that `claude --resume`s the SAME transcript,
  keeping context; a still-busy agent gets a "pick this up next" note, no overlapping run). This needs the
  pinned claude id — headless runs now launch with `--session-id $CLAUDE_SESSION_ID` (stored in
  `term_sessions.claude_session_id`). Caveat: plain in-thread replies only reach the socket if the Slack app
  subscribes to `message.channels`/etc. AND the bot is in-channel (`app_mention` covers only @mentions). The
  **Filters + channel watch (v0.390.0):** a slack automation's `filter` is `<scope> [when …] [unless …]`
  — the scope half keeps its old meaning (exact event type or channel id, '' / `*` = any) and the clause
  half is `webhook-ingress.ts`'s predicate grammar (`evaluatePredicates`, split out of `evaluateFilter`)
  over the Slack event, with `text` = the mention-stripped body and `actor` = the resolved sender. Naming
  a channel id ALSO makes it a watch: `slack-socket.ts` stops dropping non-mention messages in that
  channel and calls `fireSlack(…, { channelWatch: true, router: false })`. Narrow on purpose — only an
  exactly-channel-scoped automation is woken (a `*` scope suddenly eating every channel message would
  multiply a live tenant's spend with nobody having edited anything) and the `/agent` router never runs
  there. Bot-posted messages are still dropped (`ev.fromBot`) — an integration that POSTS reports belongs
  on a webhook automation. Slack filters are validated at save time (the predicate layer fails open at
  runtime, so that's the only place a typo is caught). Pinned by `scripts/slack-content-filter-test.cjs`.
  **Three ingress traps Slack imposes, all fixed in v0.416.0 and all of which read to the human as the
  bot ignoring them:** (1) a message with a file carries `subtype: "file_share"`, so the rule that drops
  subtyped messages (edits/joins/deletes) used to swallow the WHOLE message, text included — `file_share`
  is now routed as the ordinary message it is, and its files are DOWNLOADED with the bot token (Slack
  hands out an authenticated URL, never bytes; needs the **`files:read`** scope) into the agent's own
  `.inbox/`, the same folder the console's paste-a-file path uses. (2) `slack_threads` is keyed by
  session id — one reply target per run — so a thread the BOT opened (`slack_send` posting a cron report)
  had no row and a reply under it hit the unaddressed-chatter drop; the thread-keyed
  **`slack_bot_threads`** index now records every thread the bot has spoken in, and *having spoken there*
  is the targeting signal — an untagged reply is acted on and stays with the agent that owns the thread
  (`fallbackAgent`), while a thread we never posted in is still ignored in silence. (3) Slack intercepts
  a leading `/` as a slash command, so `/agent-name …` typed in a DM never leaves the client:
  `normalizeChatCommand` now also accepts `@name …`, `name: …` and a bare `name …` (guarded on the first
  token being a real agent id), and one declared **`/agentric <agent> <request>`** command arrives over
  the SAME socket (`slash_commands` envelope) — its ack opens the thread the run is then bound to. Pinned
  by `scripts/slack-ingress-test.cjs`. Discord's analogues are below.
  The socket re-dials when tokens change; uses the Node 22+ global `WebSocket`
  (no `ws` dep). Slack here is INGRESS-native; Composio remains the webhook ingress lane.
- `src/edge/discord-socket.ts` + `src/connectors/discord.ts` — **native Discord via the Gateway**: a
  one-for-one mirror of the Slack path. One company bot (single `Bot …` token in Settings → Integrations)
  opens an OUTBOUND Gateway WebSocket — **no public URL** — handling the heartbeat/IDENTIFY/READY state
  machine (intents incl. the **privileged MESSAGE_CONTENT**). On @mention/DM it fires `discord`
  automations; run-as resolves the Discord user id via the **identity map** (`memberByExternalId('discord', …)`;
  unmapped → company identity — Discord exposes no user email, so there's no email fallback). A leading
  `<@BOTID>` mention is stripped before routing (so the `/agent` prefix parses). For a **guild @mention** the
  socket branches a real **thread** off the user's message (`startThread`), binds the *thread* to the session,
  and posts the ack + all `discord_reply` output **inside it** (DMs have no threads → reply-reference in the DM;
  thread-create failure → channel fallback). The `discord_reply` MCP tool is bound to `discord_threads`;
  `DISCORD_REPLY=1` exposes it. `discord.connected` records the READY guild count. Reconnect backoff + zombie
  detection mirror SlackSocket.
  **The three Slack ingress traps have Discord analogues, fixed the SAME way but by different keys
  (v0.417.0)** — attachments: Discord never drops the message (no `file_share` subtype) but
  `attachments[]` was payload-only, so files are now downloaded into the agent's `.inbox/` with **no**
  Authorization header (a signed CDN URL; the bot token has no business at that host) and at dispatch
  time (the URL EXPIRES). Untagged replies: `discord_threads` is keyed by CHANNEL, which cannot cover a
  proactive `discord_send` (no thread, and binding the whole channel would drag every unrelated message
  into the run) — so **`discord_bot_messages`** records every message an agent posts and Discord's own
  `message_reference.message_id` is the targeting signal. Slash interception: doesn't exist on Discord (an
  unknown `/command` sends as plain text), and the shared `normalizeChatCommand` aliases already apply.
  The chat ack now NAMES the agent that picked the message up (`chatAck`, shared by Slack/Discord/Telegram
  — an anonymous "On it" leaves the sender unable to tell who answered when the auto-router chose). Pinned
  by `scripts/discord-ingress-test.cjs`; full detail in `docs/connectors/slack.md` + `docs/connectors/discord.md`.
  **ClickUp + Telegram close the same attachment family (v0.419.0), each by a different mechanism** —
  ClickUp: `comment_text` is FLATTENED, so a screenshot leaves no trace in it; the files live only in the
  structured `comment` blocks, behind a presigned `*.clickup.com` URL taking NO auth header and EXPIRING.
  Telegram: worst of the four — `parseTelegramUpdate` returned null for any message with no text, so an
  UNCAPTIONED photo was dropped whole; `photo` is an array smallest-first (take the LAST), a `file_id` is
  opaque so each file costs a `getFile`, and ⚠ the resulting download URL EMBEDS THE BOT TOKEN in its path
  (never log/audit/show it). ClickUp deliberately does NOT get the untagged-reply fix: a task's comment
  section is a shared human workspace, not a thread the bot owns, so the `/command` gate stays the
  addressing rule — and its ack names the agent only when the ROUTER chose it (a steered `/support-ops …`
  keeps the quiet 👀 reaction). Pinned by `scripts/chat-attachments-test.cjs`.
  **Telegram chat watch + agent bots (v0.506.0)** — a `telegram` automation scoped to an exact chat id is a
  WATCH (the Slack channel-watch rule: unaddressed, no router, `*`/event scopes never wake); a message
  during a live watch run joins it, after it the next one starts FRESH (never a revive). Settings can name
  extra **agent bots** by vault key (watch-only child pollers; `telegram_threads.bot` makes `telegram_reply`
  answer as the receiving bot). ⚠ Group Privacy ON = the bot is never sent group messages, so the watch is
  silently deaf — `getMe.can_read_all_group_messages` → `status().canReadAll`. Pinned by
  `scripts/telegram-watch-test.cjs`; detail in `docs/connectors/telegram.md`.
  **Pre-check (v0.507.0):** a `cron` automation may carry `precheck`, a read-only shell probe run in the
  agent's folder before each occurrence — grep's contract: exit 0 = run (stdout handed to the run), 1 = skip
  (no session, `automation.precheck.skipped`), anything else/timeout/refusal = run anyway. It runs OUTSIDE
  the gate, so it is held to it instead: `shell.exec` for that agent must be an outright `allow`, checked at
  save AND before every run; env is minimal + the agent's own secrets, never the server's (vault master key).
  `src/edge/precheck.ts`, pinned by `scripts/automation-precheck-test.cjs`.
  Per-automation **execution mode**: `headless` (default) and `interactive` now run the SAME way — an
  attachable interactive claude TUI (NOT `claude -p`) with `--dangerously-skip-permissions` (the PreToolUse
  gate hook still runs + blocks risky Bash under that flag). The difference is teardown: an `headless`
  (unattended) run is closed by the SERVER at turn-end — the Stop hook (`terminal/stop-hook.sh`) beacons
  `/api/turn-idle` → `TerminalManager.markTurnIdle` kills the pane so tmux drops and the pile-up guard
  releases (parity with the old `-p` exit) UNLESS a human has taken it over / is watching / it's blocked on
  a person / **it still has background children** (`src/edge/background-work.ts`: a subagent, a forked skill
  or a `run_in_background` command, launched-but-not-yet-notified per the transcript — an agent that yields
  the turn to be woken by one used to be killed mid-work and never reached `report`; bounded 15-min grace,
  skipped once it has reported); `interactive` stays live until closed. The same file carries
  `UNATTENDED_TURN_BRIEF`, injected on this lane ONLY, telling the agent its turn boundary is a run
  boundary and to wait via `task_wait`/`ask`/`schedule` instead of yielding. `UNATTENDED=1` (was
  `HEADLESS=1`) selects the lane in `terminal/claude-launch.sh`. **Take-over** is now lossless: `POST /api/sessions/:id/interactive` →
  `claimSession` just marks the live run claimed (sticky, no kill/resume) and the console attaches to the
  still-streaming pane. See `docs/attachable-sessions-plan.md`.
- `src/memory/` — the **memory plane** (per-agent persistent recall). `index.ts` factory →
  `sqlite-provider.ts` (default; FTS5 bm25 keyword recall, **+ optional in-JS-cosine hybrid** when an
  embedder is set), `libsql-provider.ts` (native in-file vectors; opt-in `@libsql/client`),
  `automem-provider.ts` (REST to a FalkorDB+Qdrant automem deployment; opt-in — tag-isolated single
  collection, tenant-shared scope supported), shared `embedding.ts` (`Embedder` openai/ollama, cosine, RRF
  `fuse`, `planConsolidation`, the `rerank` recency/importance nudge). **Decoupling note:** the
  consolidation gardener and the Memory-hub overview counts read the local `memories` **table**
  directly (not via the provider), so an EXTERNAL backend (automem/libsql) is wrapped by
  `mirror.ts` (`MirroredMemoryProvider`) which copies every write into that table — recall goes to the
  upgraded store, consolidation keeps working. The `sqlite` backend IS the table (no wrap). A write the
  backend can't take (down, timeout, 401) is kept locally + queued in `memory_outbox`, sent by the reaper
  sweep, and alerted after 30 min (`memory-store-down`); a 4xx rejection still throws.
  Backend + ranking + maintenance (prune/dedupe) + **shared `scope` (agent | tenant)** are all config in
  **Settings → Memory**, hot-swapped live. `memory-mcp.ts` = the OS-owned stdio MCP server injected into every session — 75 always-on tools
  + 18 conditional (chat-reply / chat-react / egress / media / multi-org `github_token` / the retro-only `retro_propose`/`retro_block`/`retro_withdraw`, each exposed only when its
  env flag is set; full list in `docs/agent-mcp-tools.md`). Memory: `recall`/`remember`/`revise`/`forget` (recall returns each memory's id, the
  handle for revise/forget). Episodic self-query (the run-history companion to semantic memory):
  `session_history` searches past sessions — with a `query`, ranked FTS5/bm25 over each run's title/task/
  report summary (`term_sessions_fts`, trigger-kept) AND what was said in it (`session_text_fts`, one row per
  conversation, filled off the scheduler tick by `indexSessionText` — see `src/edge/session-search.ts`;
  ⚠ it runs ON the event loop, so every read is bounded: ≤1 MB head+tail of the file, only when its mtime
  moved, a live run at most every 10 min — v0.461.0 parsed whole transcripts and an 89 MB one cost 4.1 s).
  Scope `agent` (default) = own runs; `member` = everything the run-as human can see in the console
  (`canReadRow`, audited `session.searched`). `session_open` reopens one — the friendly transcript timeline
  (`readConversation`) or a `summary:true` recap — own-agent, or member-visible (audited `session.opened`).
  Both return the console `url` (`TerminalManager.sessionUrl`): the sessions route's detail is the TMUX name
  `aos-<id>`, so an agent-built `#/sessions/ses_…` used to land on a blank pane (the console now rewrites
  that form too). KB:
  `kb_search`/`kb_read`/`kb_write`/`kb_edit`/`kb_history`/`kb_revert` (`kb_edit` patches a page — anchored
  edits / append-under-heading — so a small change to a big page never means retyping it; `kb_write` takes
  `file` and refuses a rewrite that deletes most of a page; planner in `src/state/kb-edit.ts`). Operator/inbox:
  `ask`/`check_inbox`/`report`/`update`/`notify`/`publish`/`library_list` (session cards are
  **owner-scoped** — addressed to the run's `run_as`/spawner via the `sessionOwner` audience — so the
  Inbox default `mine` view isn't flooded; `notify({to,message})` is the escape hatch to loop in ONE
  named teammate, and owner/admin flip to `?scope=all` for oversight). Skills: `skill_propose` (draft a
  reusable playbook — Lever 6 procedural memory; lands as a NOT-YET-PUBLISHED `.aos-proposed` skill +
  a `skill.proposed` inbox card, gated behind an owner/admin publish. It is **create-or-update**: an
  EXISTING name proposes an EDIT instead of erroring — the replacement text parks in
  `<home>/skills/.proposed-edits/<name>.json`, deliberately OUTSIDE the skill folder because
  `copySkill` ships a skill's whole folder to every agent, so the LIVE skill is untouched until an
  owner/admin applies it (`POST /api/skills/:name/edit/apply`, `…/edit/discard`). One pending edit per
  skill — the same agent replaces its own, a different agent is refused rather than clobbering an
  un-reviewed draft; refining your OWN unpublished draft rewrites in place, since nothing is live to
  gate. The body REPLACES the whole SKILL.md, so `skill_get` reads the current text first — the same
  clobber lesson as `agent_get`), plus `skill_find` (discover the
  installed library + bundled catalog, and — with a `query` — matching community skills from the skills.sh
  directory) / `skill_request` (ASK an owner/admin to install a skill — never self-installs; `source`
  omitted ⇒ bundled catalog, `source:'owner/repo'` ⇒ a remote GitHub repo resolved at request time; posts a
  `skill.request` card, human installs via `POST /api/skills/requests/:id/approve` — catalog install or
  `fetchSkill`+`installFiles`. Delivery: next launch normally, but if the requesting agent has a LIVE
  interactive (resident) session, `TerminalManager.refreshAgentSkills` materialises the skill into its
  watched `.claude/skills` + injects `/reload-skills` (claude ≥2.1.152) so it's usable same-session —
  headless runs, which exit, still get it next run. `.claude/skills` is always created at launch even for
  a zero-skill agent, since claude only watches a dir that existed at startup). Scheduling: `schedule`/`unschedule`
  (one-shot deferred self-run via a `type:'once'` automation) + `wait_for`/`wait_cancel` (event-driven:
  resume this conversation when a PR merges / an app connects / a task finishes / a secret arrives —
  re-checked server-side with no session running, `src/edge/waits.ts`; `connection_request`/`secret_request`
  register one automatically) + `stop` (the session ENDS ITSELF —
  loopback to `/api/agent/stop` → the same `TerminalManager.stopSession` halt the console kill button
  performs, `by` = the agent id). Tasks (shared work queue):
  `task_create`/`task_list`/`task_get`/`task_claim`/`task_update`/`task_wait`/`task_dispatch`/`task_attach`
  (file/claim/drain durable work + attach a file from the agent's folder onto a task; an
  agent-assigned `autoDispatch` task spawns a governed session — the A2A delegation path; per-task `mode`
  headless/interactive; owner = run-as passthrough so a hand-off keeps the accountable human). `task_dispatch`
  kicks an agent-assigned task into a session NOW instead of waiting on the tick (`guard:true` pile-up brake +
  `TASK_MAX_ATTEMPTS` ceiling); **`task_wait`** (or `task_create({ wait:true })`) makes the hand-off
  SYNCHRONOUS — the caller BLOCKS until the delegate finishes and resumes with its result, each poll kicking
  the same guarded dispatch so waiting drives the work (and retries a crashed run). An agent `task_create` now
  also dispatches an `autoDispatch` hand-off immediately (parity with the console) instead of waiting for the tick. Secrets
  (shared credential handoff): `secret_put`/`secret_get`/`secret_list`/`secret_request` — an agent stores a password/key
  tenant-wide under a KEY (approval-gated `secret.put`; value kept out of audit/approval-card/policy args,
  encrypted at rest), hands the key NAME to another agent, who `secret_get`s it read-once. `secret_request`
  is the ASK counterpart for a credential the agent needs — it carries only the key + reason, never a
  value, so nothing lands in the session transcript, and **auto-detects two modes**: `provide` (the key
  isn't in the vault → a human types the value into a password field, sealed under the agent's principal
  or tenant-wide `*`) and `access` (the key EXISTS but is scoped away from the agent → a human GRANTS it;
  the server re-scopes the existing sealed value to the agent, no re-type, agent-scoped not widened). Posts
  a `secret.request` card to owner/admins (Inbox + **Settings → Secrets → Agent requests**); resolved via
  `POST /api/secrets/requests/:id/fulfill` (either mode can also inject into the agent's shell);
  short-circuits `exists`/`duplicate`, audited `secret.requested` (+`mode`) / `secret.request.fulfilled` /
  `secret.request.granted` / `secret.request.dismissed` (never the value). (Complementary,
  admin-side: **Settings → Secrets** can *assign* a stored secret to agents — `PUT /api/secrets/agents`,
  the `secret_assignments` table — so it's injected into each assigned agent's shell at launch, the
  central-grant inverse of manifest `shellSecrets`. Injection only, not a `secret_get` grant.) GitHub
  self-recovery: `github_refresh` — an agent whose injected `GH_TOKEN` (the run-as member's ~8h user
  token) goes bad mid-run (`git`/`gh` → "Bad credentials") FORCES a token refresh (`GithubIdentity.forceRefresh`
  via the stored `ghr_`, unlike launch-time `ensureFresh` which only fires within the expiry skew) and
  gets the fresh token back to `export GH_TOKEN=…` (env can't be mutated externally; the git credential
  helper + `gh` re-read `$GH_TOKEN` at call time). Its own identity, already injected — no new exposure;
  typed statuses tell it to stop retrying + have the human re-link when there's no refresh token. Agents
  (build + self-improve): `agent_create` (spin up a new governed teammate) and the **self-only**
  `agent_update`/`agent_history`/`agent_revert` — an agent refines its OWN listing (description, starter
  prompts, tuning) + CLAUDE.md system prompt and can roll back a bad self-edit; every change snapshots a
  reversible revision (`src/state/agent-revisions.ts`, the KB-style rollback backbone). To edit ANOTHER
  agent, `agent_propose_update` is the cross-agent path, and what a proposal is worth is decided by the
  **proposer's maturity** (`src/state/agent-stats.ts`) against the workspace `AgentProposalTrust` tiers
  (Settings → Runtime → Cross-agent edits): below `minMaturity` (0.4) it's **refused** outright; in the
  middle band it's propose-don't-apply — writes nothing, posts an owner-addressed `agent.update.proposed`
  card, applies only when an **owner who can run the target** approves (`POST /api/agents/proposals/:id/approve`)
  and an admin can't; at/above `autoApplyAt` (0.8, `autoApply:false` disables the tier) it **applies
  immediately** with the owner notified after the fact. All three lanes share one write path —
  `applyAgentEdit` in `src/state/agent-edit.ts` — so every outcome snapshots a revertable revision (author
  `agent:<proposer>` on the auto lane, the approver on the gated one). The top tier is the only place an
  agent changes another agent with no human in the loop; it's hard to reach by construction (maturity is
  damped by `volumeConfidence`, so ~32+ clean autonomous runs), and it's revertable, not undoable-only.
  **`claudeMd` REPLACES the whole prompt**, which produced two clobbering incidents in one live session
  (a *fragment* submitted over a teammate's 9.5KB prompt; a hand-retyped self-edit that dropped a
  section). So both write lanes now share the guards in `src/state/agent-edit.ts`: a read counterpart
  (`agent_get`, returning the prompt verbatim + a `baseHash`), anchored **patch mode**
  (`claudeMdEdits`/`claudeMdAppend` — `resolveClaudeMd`, harness-`Edit` uniqueness), a `baseHash`
  precondition so a stale read is a **conflict** not a clobber, `dryRun`, and `assessClaudeMdEdit` — a
  rewrite deleting >20% or dropping a `#` heading needs `confirmRewrite` on the self lane and **forces
  the gated lane whatever the maturity tier** on the cross-agent one (as does a proposer's first edit of
  that target: maturity predicts intent, not correctness of transcription). Both tools echo the
  **server-composed `message`** rather than writing their own outcome sentence — an MCP process outlives
  a server upgrade, which is how a live session reported "NOTHING changes until an owner approves" about
  an already-applied edit. Both lanes also refuse an edit that GROWS a prompt past `CLAUDE_MD_BUDGET` (40k chars; shrinking always allowed, humans in the console uncapped) — self-improvement only appends, and globex reached 400k. Pinned by `scripts/agent-edit-guard-test.cjs`. Goal metrics (outcome, not activity): `goal_measure` — records one measured READING of a goal's metric
  into `goal_readings`. `goals` gained `metric*` columns (name/unit/target/baseline/direction/everyDays);
  `GoalStore.metricStatus` turns readings into a deterministic verdict (`measuring`/`flat`/`regressing`/
  `achieved`/`unmeasured`/`new`) that needs a SAMPLE (≥3 readings) spanning the metric's own interval and
  a movement band (5% of the distance to target) before it will call anything failing — and `direction`
  exists because incidents/latency/churn goals go DOWN. `src/edge/goal-review.ts` sweeps measured goals
  hourly off the scheduler tick (spawn-free, arithmetic only), raising ONE standing owner-addressed card
  per goal and only when the verdict CHANGES (guard = the `goal.reviewed` audit event). The response is
  the existing Plan button — `metricBrief` puts the verdict in the strategist's prompt in words, so a
  flat goal is told to try a DIFFERENT approach rather than file more of the same. Agents report the
  number; the metric, its target and the goal's status stay human-owned. Agents may SUGGEST a metric
  (`goal_propose`/`goal_update({ metric })`): it always waits for a human, whatever the maturity, a draft goal
  refuses readings, and activation files the dated baseline as reading one (`GoalStore.recordBaseline`). Automations: `automation_list`/`automation_get` (find + read any automation, credential-free) feed `automation_propose({ editOf })` — field edits, or `action: pause|resume|delete` — all propose-don't-apply on one `automation.proposed` card. Workflows: `workflow_propose` — 1–6 automations that make up one ongoing FUNCTION, on ONE
  `automation.proposed` card approved as a unit (all-or-nothing: a part `Automations.add` rejects rolls
  the earlier ones back). Shares the validator/card/queue-cap/routes with the one-part
  `automation_propose`; proposes TRIGGERS only — the judgment stays in each part's `task` prompt, so a
  branch never becomes its own automation. The Cockpit **operator** composes one from a plain-English
  function description ("every time a ticket comes in … and sweep every 30 minutes"), which
  `classifyIntent` now reads as an `action`. Governance (propose, don't apply): `policy_propose` — an agent that spots a weak
  guardrail proposes a **TIGHTEN-ONLY** ruleset change (`tighten` a rule stricter, `reorder` a conditional
  rule above the unconditional allows — the first-match ordering fix, or `add` a new `ask`/`never`
  guardrail). `applyProposal` (`src/governance/policy.ts`) refuses any loosening (by construction + an
  exhaustive monotonicity sweep), hard-deny edit, default change, or added `allow`; a valid proposal posts
  an owner-addressed `policy.proposal` card and applies NOTHING until an **owner** approves
  (`POST /api/policy/proposals/:id/approve`, re-validated). Every applied policy edit (console,
  always-approve, approved proposal) snapshots to `policy_revisions` via `AgentOS.applyPolicyDocument` and
  is one-click revertable (owner). Plus
  `directory_lookup` (team/identity-map
  search), `list_capabilities`/`policy_check` (policy preview), `slack_reply`/`discord_reply` when
  chat-triggered, and **proactive egress** `slack_send`/`slack_dm`/`discord_send`/`discord_dm` (exposed
  whenever that platform is configured — `SLACK_EGRESS`/`DISCORD_EGRESS`) to post to ANY channel (by
  id/name, auto-joining public Slack channels) or DM ANY person (Slack: user id / email; Discord: user
  id), off-thread and unattended; audit-only (`slack.send`/`slack.dm`/`discord.send`/`discord.dm`), no
  policy gate — same posture as `slack_reply`. Each tool is a session-secret-gated loopback call to an `/api/*` route that sits BEFORE
  the member-auth gate. Canonical tool↔route↔store matrix + the governance notes:
  `docs/agent-mcp-tools.md`. See also `docs/memory-layer-plan.md`.
- `src/edge/setup.ts` — the **install wizard's** status roll-up (`GET /api/setup`, console `#/setup` +
  a dismissible banner): eight post-install steps (runtime credential → company context → Composio key →
  chat channel → GitHub App → memory layer → team → agents). The GitHub step counts EITHER half of the App
  (OAuth pair = members commit as themselves · App id + private key = the company-bot push token); the
  memory step counts only a real upgrade over the keyword-only default (an embedder on the built-in store,
  or automem/libSQL). Deliberately **read-side only** — each step is re-derived from the store
  that owns that setting and the wizard UI writes through that setting's EXISTING endpoint, so a step
  finished by CLI/another admin ticks itself and no step can disagree with its Settings page. The only
  state it owns is `settings: setup_state` (dismissal + per-step "not now" — intent isn't derivable).
  Credential detection is best-effort by design and says so: pool → box `.credentials.json` → **macOS
  Keychain** (a signed-in Mac has no creds FILE) → `ANTHROPIC_API_KEY` (reported `unknown`, not `done`).
  Pinned by `scripts/setup-wizard-test.cjs`.
- `src/state/kb.ts` — the **Knowledge Base plane** (`os.kb`): the shared, tenant-wide *living* wiki agents
  + humans co-author. Markdown on disk (`<home>/kb/<section>/<slug>.md`) + SQLite/FTS mirror, full
  **revision chain + revert**, auto-apply + audit (no gate). Agent tools `kb_search`/`kb_read`/`kb_write`/
  `kb_edit`/`kb_history`/`kb_revert`; console **Knowledge** page. See `docs/knowledge-base-plan.md`.
- `src/edge/direct-messages.ts` + `src/state/chat-rooms.ts` — **Chat** (`#/chat`, `web/src/messages.tsx`; the console label — it was "Messages" until v0.494.0, and the code still says so):
  DM an agent like a teammate. A ROOM owns its messages (`chat_rooms`/`chat_messages`/`chat_reads`); the
  governed session behind it is plumbing — warm-delivered, cold-resumed, or silently replaced with a recap
  (`term_sessions.dm_room` → `Session.dm` hides it from the lists). `sync` folds a whole turn into ONE
  agent message with its tool calls as `steps`, and reads ONLY agent prose from the transcript — human
  messages are stored at send time, which is what keeps harness-injected "user" text out. ⚠ `working`
  can read false mid-turn, so folding also waits for the transcript to go quiet (`SETTLE_MS`). Rooms
  (`kind:'room'`, `chat_participants`) hold several people + agents; an agent runs only when `@mentioned`,
  as the sender. The same engine carries the comms primitives — inline cards, Stop (`interruptTurn`),
  `/bg` runs + reminders (`chat_jobs`), the `message_send` agent tool (DM, room or a thread in one; an automation's **Post results to** binds a
  run to a conversation via `term_sessions.chat_dest` and posts its `report` summary there; a reply to such a post is routed back to THAT run by `runBehind`/`runDeliver` and folded in by a `chat_jobs` `run` lane; agent messages can carry Library artifacts — auto-attached from the turn, or `[[show: art_…]]` — and showing one shares it with the conversation's people via `shownTo`), away-pings, agent→agent relay
  capped at `MAX_AGENT_HOPS`. Several people share ONE agent session in a room, so: a message for an agent mid-turn for someone else QUEUES visibly (`chat_jobs` kind `queue`, handed over by `sweepJobs` as its own request); the process is RELAUNCHED when the speaker changes, because connectors/Composio/shell secrets are minted at launch (`term_sessions.launched_as`, `chat.identity.switch` — never under a turn in flight, see `turnInFlight`); and a per-room grant (`chat_participants.room_grant`, set only by someone who can run the agent, audited `chat.room.grant`) is what lets a room member without run rights address it there. People can put emoji **reactions** on a message (`chat_reactions`, `POST /api/chat/react`) — people only, never delivered to an agent, never unread. ⚠ Two things keep it alive with nobody looking: the scheduler tick calls
  `DirectMessages.sweep()`, and the page is PUSHED over `/api/chat/ws` (`src/edge/chat-socket.ts`,
  zero-dep; REST stays the fallback). See `docs/messages.md`; pinned by `scripts/direct-messages-test.cjs`.
- `src/state/tasks.ts` — the **Tasks plane** (`os.tasks`): the shared, tenant-wide **work queue** humans +
  agents drain together — the durable *unit of work* between "a trigger fired" (Automation) and "a session
  ran" (Session). `TaskStore` is **db-only** (no on-disk mirror — a task is structured state: status machine
  `todo→doing→blocked→done|cancelled`, priority, labels, single assignee, `owner`=run-as, per-task `mode`
  headless/interactive, `parent_id`, `auto_dispatch`) over `tasks`/`task_events`/`tasks_fts`. Edits are
  **auto-apply + audit** (safety net = the append-only `task_events` log, like KB — no approval gate); the
  atomic `claim` is the multi-worker race resolver. The **dispatcher lives on the edge**
  (`Automations.dispatchTask` + `buildTaskPrompt`): an agent-assigned `auto_dispatch` task is spawned by the
  scheduler `tick()` as a governed session (provenance `task:<id>`, `run_as = owner`, `headless = mode !==
  'interactive'`), guarded by `isAlive` (pile-up) + a `TASK_MAX_ATTEMPTS` ceiling (park `blocked`), and the
  agent **closes its own loop** with `task_update(done)`. A task an agent files WITHOUT dispatching it lands
  **`proposed`** (never dispatched/claimed) on ONE `task.proposed` Inbox card per run until the run-as human or
  an admin accepts it (→ `todo`) or dismisses it (→ `cancelled`); auto-dispatch hand-offs and `goal:` plan runs
  are never held (docs/tasks-plan.md §Proposed tasks). This is the **A2A delegation path** (support→coding
  = a task assigned to `agent:<id>`; run-as passthrough keeps the accountable human). Agent tools
  `task_create`/`task_list`/`task_get`/`task_claim`/`task_update` (author/assignee server-derived); console
  **Tasks** Kanban board (primary nav, under Agents). A `TaskStore` notifier (`setNotifier`, wired in
  tenant-registry like `setOverdueNotifier`) fires on create/(re)assign/status so **every** mutation path
  (console, MCP, dispatcher) lands an **audience-addressed Inbox card + DM** for the right human —
  assignee on create/assign, owner on blocked/done — via `notifyTaskEvent` → `postTaskCard` +
  `resolveRecipients`/`deliverDM` (agent-assigned & self-actions stay quiet). §9 futures: pool
  auto-assignment, agent-triggered `task_dispatch`, a policy brake on dispatch. See `docs/tasks-plan.md`.
- `src/state/bets.ts` — the **Bets plane** (`os.bets`): the unit between a goal and the work. A goal says
  where to get to, a task says what to do; a **bet** is one falsifiable attempt at the goal's NUMBER —
  hypothesis, `expectedLift`, window (7–60d), and the **assets** it shipped (`bet_assets`: url + the
  `value` it earns in the goal metric's unit). Lift is `Σ(asset.value) − baseline` measured on the bet's
  OWN assets, never on the goal — whole-metric attribution cannot separate two concurrent bets, and on
  the live trial three ran while the goal drifted down for unrelated reasons. **The server owns the
  number, the agent owns the words:** `judge()` computes `observedLift` + `met|short|no_signal` and those
  columns are absent from every agent write path; the agent supplies the `lesson` and the kept/expanded/
  killed call (a terminal state REQUIRES a lesson), and a disagreement with the arithmetic is recorded in
  `bet.updated` rather than prevented. `no_signal` outranks failure (no assets / no measurements / all
  unindexed = untested, which is a publishing problem, not evidence). NOT a task — a task POINTS at a bet
  (`tasks.bet_id`), because a task is done when the work is done and an `auto_dispatch` task would SPAWN.
  Judged off the scheduler tick by `src/edge/bet-review.ts` (spawn-free, one owner card per bet guarded on
  the `bet.judged` audit event, then the wake queue tells the agent to write its lesson). Agent tools
  `bet_propose`/`bet_list`/`bet_update`/`asset_record`/`asset_measure`; read side `GET /api/bets?goal=`.
  Caps: 4 live bets per goal (the DEFAULT — `settings.betsLiveCap` raises it to `MAX_LIVE_BETS_CEILING`=8,
  set from the goal room's Bets header; the cap cuts both ways, and a goal regressing in a lever with no
  free slot is held back by it, not protected), 60 assets, and re-lengthening a window re-stamps the judge
  date off the ORIGINAL start. See `docs/bets-plan.md`.
- **The old Insights page was retired in v0.514.0** (`docs/insights-revisit.md` Step 6). Gone: the
  Dreaming pass (`src/edge/dreaming.ts`) and the "learned guidance" it injected into EVERY agent's prompt
  unreviewed, config recommendations, the improvement tiles and their preview/apply tidies (memory, KB,
  library, sessions, tasks), "Is it working?", the scorecard/friction cards, and the analyst/improver/
  skill-scout agents those tiles spawned. None had been used by a human in 90 days on the two busiest
  tenants; the guidance was a second, unreviewed writer of every prompt, which retros exist to prevent.
  What it pushed unasked stays, in **Settings → Reports & alerts** (`/api/settings/reports`): the daily
  digest, the decisions DM, the proactive alerts (`src/edge/alerts.ts` over `src/edge/insights.ts`;
  `GET /api/alerts/effect` = `measurement.ts`, did anyone act on them). The automatic sweeps (task
  reconcile, session auto-archive, memory maintenance) were never part of the page and keep running.
  Old settings rows (`learned_guidance`, `dreaming_state`, `learned_recommendations`) are simply unread.
- `src/edge/retro.ts` — **nightly retros** (`docs/retro-plan.md`), the first step of the Insights rebuild:
  each agent reviews its own day and proposes changes to ITS OWN CLAUDE.md, which a human approves. The
  server builds a deterministic evidence pack from OBSERVED outcomes (`outcome.ts`, gate denials, rejected
  approvals; never the agent's own report), skips a quiet day with no session, and otherwise spawns the
  agent itself headless (`retro:<id>` provenance, narrowed `AOS_TOOLS`, `RETRO=1` exposes `retro_propose`/`retro_block`/`retro_withdraw`). Each retro sees the agent's still-open suggestions in full and keeps, revises (`replaces`) or withdraws them; only a full queue (5) skips it. A retro run reaches nothing outside the OS (no connectors, egress, secrets, Bash/Write/web).
  It also files **blockers** (`retro_block`, `retro_blockers`): what only a person can fix (missing access, a broken
  tool, a wrong automation prompt, an exposed secret), priced by the server from the cited runs, closed Fixed/Dismiss on
  **Insights → Blockers** (the default tab); a fixed one that comes back is reopened by the next retro, a dismissed one
  is never re-filed. Direction for Insights (blockers → self-applied prompt edits with auto-revert → an independent
  grader) is `docs/insights-plan.md`.
  **Insights → Automations** (`src/edge/automation-review.ts`) is the weekly numbers pass over automations:
  each one's last 7 days against the 7 before (spend per conversation, outcomes, firings vs the schedule in
  force since its last `automation.updated`/approved edit), flagged with reasons, one admin card a week.
  A finding must cite session ids from its own pack, be an anchored patch within budget, and its approval
  is decided by the SERVER (`approvalFor`, human for every v1 finding). Applied via `applyAgentEdit` after
  re-resolving against the current prompt; recurrence of the cited failure feeds the next pack. ⚠ While
  `retro_config.enabled`, `/api/agents/update` QUEUES an agent's own CLAUDE.md change (`retro_notes`)
  instead of applying it: the retro is the prompt's one writer. Off by default. Reviewed fleet-wide on **Insights → Retro suggestions** (one list, approve/reject each or all; an amber
  marker on the agents list). Pinned by `scripts/retro-test.cjs`.
- `src/edge/scorecard.ts` — the **agent scorecard** (layer 1 of `docs/eval-plan.md`): is each agent getting
  better or worse? Recomputed on demand from recorded runs via `outcome.ts` (never snapshotted, so a scorer
  fix re-draws history instead of looking like an agent change; `SCORER_VERSION` names the rules). Success =
  success ÷ (scorable − noop) with Wilson intervals; the verdict compares the last 14 days with the 28 before
  WITHIN each trigger group (Cochran–Mantel–Haenszel), and calls a change only with ≥15 comparable
  conversations per side, an interval excluding zero and ≥10 points. Hourly spawn-free sweep → one admin card
  when an agent turns `degrading` (guard: `scorecard.reviewed` audit). `changeEffects` (layer 2) gives each
  DAY of prompt changes a before/after (≤20 conversations a side, same strata; `overlaps` = later change days in
  the after-window), shown per agent and fed into the next retro pack (`effectLines`). `GET /api/scorecard`, Insights →
  Scorecard. **Layer 3, replay evals:** `scripts/replay-eval.cjs` replays past runs under two prompts in a
  sandbox server on a COPY of the tenant (`AOS_REPLAY_SANDBOX=1`: no scheduler/sockets/apps, tokens scrubbed). The
  record-only gate (`src/governance/replay.ts`) records, never runs, anything that leaves the box; remote steps are
  ALLOW-listed reads, and the gate hook routes non-read agentos tools to the gate only when `AOS_REPLAY` is set (keep
  its read list in step with `REPLAY_AGENTOS_PASS`). Pinned by `scripts/replay-gate-test.cjs`. ⚠ Check the scorer before believing a trend: the first live look showed two "collapsing" agents
  that had only got faster (`died-early` scored fast reporting runs as deaths, fixed in scorer v2). Pinned by
  `scripts/scorecard-test.cjs`.
- `src/edge/consolidation.ts` — the **consolidation gardener** (lever 4 of the learning loop): selects
  recent fleet **episodes + lessons** since a watermark (`learning.consolidated` audit) and spawns a
  governed **headless `consolidator` agent** (provisioned into `<home>/agents/consolidator`) that
  abstracts the recurring, durable patterns into SHARED memories + KB pages via its own tools. Runs on
  its own cadence from **Settings → Memory** (`/api/memory/consolidation`, `…/run`; the hours live under
  the historic `dreaming_every_hours` key) and no-ops below `MIN_ITEMS`. The wider
  **episodic↔semantic learning loop** — graded episodes (`episodeSalience` in `terminal.ts`), deliberate
  `report` **lessons**, and **retrieval reinforcement** (`rerank` `weightByUsage` + last-use recency in
  `src/memory/embedding.ts`) — is documented in `docs/memory-encoding-and-consolidation.md`.
- `src/terminal.ts` also derives the **hand-off chain** (`sessionChain` → `GET /api/sessions/:id/chain`,
  the console's chain rail): runs fold into CONVERSATIONS by `claude_session_id` (a `poke:` run RESUMES a
  transcript, so several rows are one conversation), and conversations nest under the caller that
  delegated them (`tasks.caller_claude_id` → the `task:`/`ask:` runs dispatched for it). Nothing new is
  stored. Two folding rules the live data forced: a conversation's cost is the **max** of its runs (cost
  is per-transcript and cumulative — summing multiplies one bill by the number of resumes), and its
  verdict + summary come from the SAME reporting run. `listSessions` stamps `threadId`/`parentThreadId`/
  `taskId` on every row (one batched query) so the sessions list can collapse the same way. Tested by
  `scripts/chain-model-test.cjs`.
- `src/state/db.ts` — the per-workspace SQLite database + migrations.
- `src/tenant-registry.ts` — the **multi-tenant registry**: builds + caches one full runtime per tenant
  (`AgentOS` + `TerminalManager` + `Automations` + `SlackSocket` + ttyd) and resolves the request's
  tenant (`x-aos-tenant` header → `slugForHost` subdomain → default). `startServer` builds it;
  `createHttpServer(registry)` dispatches into the right runtime via the unchanged `handle()`. `launchTtyd`
  lives here. `AGENT_OS_TENANT` overrides the seed slug (process-per-tenant). See the Multi-tenancy section above.
- `src/state/control.ts` — the **control plane** (`TenantStore`): the only NON-per-tenant store, a tiny
  separate DB at `<home>/control/control.db` listing tenants `{slug, ownerEmail, status}` with DNS-safe
  slug validation. Read at boot to build runtimes; written by superadmin provisioning.

## Persistence — per-workspace SQLite (`<home>/agent-os.db`)

Everything the live console touches persists in one SQLite DB per data home, via Node's **built-in
`node:sqlite`** (keeps the zero-dependency stance; `@types/node` v20 lacks the types, so
`src/state/sqlite.d.ts` declares the subset we use). Tables: `members`, `invites`, `auth_sessions`,
`assignments`, `member_identities` (external accounts → member, the chat run-as join key; PK
`(provider, external_id)`), `connectors`, `term_sessions`, `messages` (the inbox feed; a row may carry an
explicit `audience_kind`/`audience_id` to route a session-less card — e.g. a Tasks notification — to a
member, else visibility falls back to its session's provenance), `questions`,
`approvals`, `automations`, `slack_threads`, `discord_threads`, `artifacts`, `audit_events`,
`settings` (key→value: company context,
runtime defaults, memory config, retro config, …), `memories`
(+ `memories_fts`; columns incl. `embedding`, `recall_count`, `last_recalled_at`, `scope`), and the
KB: `kb_pages` (+ `kb_fts`) + `kb_revisions`.

Conventions when touching the DB:
- `AgentOS` always has `this.db` (real file when `paths` is set, else ephemeral `:memory:` for demo/tests).
- Each store owns its tables (`TeamStore`, `ConnectorStore`, `SqliteApprovals`, `SqliteAuditSink`,
  `TerminalManager`). Keep public method signatures stable — many callers depend on them.
- Approval **records** persist, but the blocking `decision` promise is an in-memory waiter; a gate
  suspended across a restart stays pending and the gate-hook keeps polling. The inbox derives an
  approval message's status from the `approvals` table at read time (a JOIN), so it self-heals.
- JSONL remains the durable system-of-record for audit; the `audit_events` table is a queryable mirror,
  surfaced read-only at `GET /api/audit` (owner/admin; filter by session/type/principal) + the console
  **Audit** page. Approval cards also DM whoever can approve them via Slack/Discord
  (`TerminalManager.setApprovalNotifier` → `notifyApprovers` → identity map → `dmUser`; audited `approval.notified`).
  Agent **questions** get the same out-of-band ping (`setQuestionNotifier` → `notifyQuestionAsked` → the
  run-as human, else owner/admins; audited `question.notified`), so a blocking `ask` isn't missed. **Who
  receives an out-of-band notification is resolved in ONE place** — `resolveRecipients(os, audience)` in
  `src/governance/recipients.ts` (the `Audience` vocabulary: `approvers`/`admins`/`member`/`sessionOwner`);
  every notifier declares an audience and shares `deliverDM` (identity-map → `dmUser`) rather than
  re-deriving members. And a
  chat-triggered run mirrors its completion/question/approval back into the Slack/Discord thread it came
  from (`setChatMirror` → `slack.reply`/`discord.reply` over the `slack_threads`/`discord_threads` bindings;
  no-op for non-chat runs) — read/dismiss on the shared feed are **per-member** (`message_state` join).

## Team / roles / login

Identity behind the policy's approval levels. Roles: **owner** (runs everything, approves `owner`/red,
manages team), **admin** (approves `head`/yellow, manages team & assignments, runs any agent),
**member** (runs only assigned agents, never approves). Mapping is enforced by `canApprove(role, level)`
in `src/types.ts` and `TeamStore.canRun()`.

- **Login is invite-token / magic-link.** Owner is seeded on first `serve` (`AGENT_OS_OWNER_EMAIL`,
  default `owner@localhost`); the one-time link is printed to the console + `data/server.log`. Others
  get a link from the Team page or the CLI (`agent-os invite|login-link|members`). Accepting a token
  (`GET /accept?token=…`) mints a 30-day `aos_sid` cookie session.
- **Two-factor sign-in (TOTP, opt-in per member).** `src/governance/mfa.ts` (+ `totp.ts`, and `qr.ts` — a
  zero-dep QR encoder for the setup screen). A link consumed by a member with 2FA on mints a **pending**
  session (`auth_sessions.mfa_pending=1`, 10 min) that `resolveSession`/`presence` ignore, so EVERY gate —
  member API, terminal proxy, nginx `auth_request` — treats it as logged out; only public
  `POST /api/auth/2fa/verify` accepts it and swaps it for a fresh sid. ⚠ Any NEW way of minting a login
  session must go through `acceptToken(…, { mfaRequired })` or it silently bypasses the second factor.
  Secret sealed under the vault master key (lose `secret.key` = everyone's 2FA reads as broken → reset via
  `agent-os 2fa-reset <email>`), recovery codes hashed, used TOTP steps unreplayable. Members without it
  are reminded on the `twoFactorPolicy` cadence (every new login and/or every N days; Settings →
  Governance), driven by `twoFactor.nag` on `/api/auth/me`.
- **Identity map (chat run-as).** A member can be linked to external accounts — `member_identities`
  (provider ∈ `slack|discord|email|github`), edited on the Team page (**Chat IDs**) or via
  `POST /api/team/:id/identities` + `DELETE …/:provider`. `TeamStore.memberByExternalId(provider, id)`
  is the join key chat triggers use to run a session AS the right person (one handle per provider; PK
  `(provider, external_id)` keeps it unambiguous; cascades on member removal). Discord depends on it
  (no email); Slack prefers it, then falls back to profile-email matching.
- **Run-as vs provenance (P2).** A session row separates **`spawned_by`** (PROVENANCE — `automation:<id>`
  or the console member that triggered it) from **`run_as`** (the IDENTITY it acts under). `createSession`
  takes an explicit `runAs`; identity = `runAs ?? memberOf(spawnedBy)` drives connectors/Composio/the
  isolation uid, and `canViewRow` grants the run-as member inbox/session/artifact visibility on top of
  the provenance rule (automation creator + owner/admin). So a chat-triggered run is owned by the
  automation for provenance yet acts as — and is visible to — the member who sent the message.
- **Auth in `server.ts`:** public routes are the app/assets, `/health`, `/accept`, `/hooks/<id>`
  (webhooks carry their own secret key), `/api/auth/me`, `/api/auth/logout`, `/api/auth/request-link`
  (self-service recovery — see below); every other `/api/*` requires a session (else 401). Role gates:
  approvals → `canApprove`; spawn → `canRun`; team/connector/automation mutations → owner/admin (role
  changes & member removal → owner only). Resolver identity is the member's email, not the old hardcoded
  `console-user`.
- **Getting in without an admin (self-service recovery).** Login is still invite-token / magic-link, but
  a member who lost their session no longer needs an owner to mint a fresh one: the login screen's
  **"Email me a link"** posts to public `POST /api/auth/request-link`, which mints a fresh 7-day
  magic-link for the known member and delivers it out-of-band — DM'd to their linked Slack/Discord
  (`notifyLoginLink` in `tenant-registry.ts` → `deliverDM`, identity map) AND written to `server.log`
  (the always-available fallback). The response is **always neutral** (`{ ok: true }` regardless of
  whether the email is a real member — no account enumeration) and rate-limited per email + client IP
  (`allowLinkRequest`, 3 / 15 min). Sessions **slide**: `resolveSession` bumps the 30-day expiry on
  activity (≤1 write/day) and `/api/auth/me` re-stamps the cookie on each app load, so an active user
  never hits the hard cutoff. Owner recovery of last resort is still the CLI (`agent-os login-link`).
- Generated links (invites, webhook URLs) are built from the request's `Host` + `X-Forwarded-Proto`
  headers at read time. The cookie is `HttpOnly; SameSite=Lax`, 30 days.

## Production deployment (Linux / systemd)

> The current deployment is the **Mac Mini over Tailscale** (`your-box.tailnet.ts.net`,
> launchd `com.agentos.northwind` → `tailscale serve` http→3010; see the macOS section above and
> `docs/process-per-tenant.md`). The Linux/systemd + nginx runbook below stays as the reference for a
> hardened multi-user box — the code's prod behavior (the nginx `auth_request`, `X-Original-URI`,
> `X-Forwarded-*` handling) is built around it. Substitute your own `<host>` for the example domain.

- Hosted behind nginx at **https://`<host>`** — nginx config `/etc/nginx/sites-available/<host>`;
  app runs as the `agent-os` systemd service on port 3010 (ttyd on 3011), data home `./data`.
  Deploy = `npx tsc` + `cd web && npm run build` + `sudo systemctl restart agent-os` (restart also
  (re)starts the Automations scheduler).
- No basic auth — the app's own cookie login covers everything. ttyd does NOT pass through the app,
  so nginx gates `/terminal/` with `auth_request` → an internal location proxying `/api/auth/me`
  (200 → proxy, 401 → blocked). Don't remove that block: without it the writable terminals are open
  to the internet.
- **nginx gotcha that already bit us:** `proxy_set_header` inherits from the server level ONLY if a
  location sets none of its own. Every location there sets `Upgrade`/`Connection`, so each must
  repeat `Host`/`X-Forwarded-*` explicitly — otherwise the app sees `Host: 127.0.0.1:3010` and mints
  wrong invite/webhook links. There's a comment in the config; keep it.
- **nginx gotcha that bit the umbrella deploy (2026-07-15) — conditional `Connection: upgrade`.** The
  Node server both proxies WebSockets (the terminal) and serves plain HTTP through the SAME port, so a
  hardcoded `proxy_set_header Connection "upgrade";` makes **every non-WebSocket request 502** with
  `upstream prematurely closed connection while reading response header` (the server reads `Connection:
  upgrade` on a plain request as a socket-upgrade attempt and destroys it). Fix = the standard
  `map $http_upgrade $connection_upgrade { default upgrade; "" close; }` + `proxy_set_header Connection
  $connection_upgrade;` so plain requests get `Connection: close`. Symptom is deceptive: `curl` straight
  to `127.0.0.1:3010` (and a raw `nc` HTTP/1.1 request) both return 200, only the nginx hop 502s.
- **nginx gotcha that bit umbrella again (2026-07-16) — a literal backslash before every `$variable`.**
  If the site config was generated through a shell heredoc/`sed` that escaped the `$` and the backslash
  leaked onto disk (`proxy_set_header Host \$host;`, `Upgrade \$http_upgrade;`, …), nginx emits the value
  **with a leading backslash** — `Host: \aos.example.com` — and a bogus non-empty `Upgrade: \` on EVERY
  request (empty `$http_upgrade` still yields `\`). The Node app tolerates the malformed `Host` so the
  console loads normally, but **ttyd/libwebsockets strictly validates it and 403s the WebSocket
  handshake**, so ONLY the browser terminal breaks: it renders **blank** and the access log shows
  `GET /terminal/ws → 403`, while sessions otherwise spawn fine (live tmux pane, working API — a spawn
  bug that isn't one). Nail it by tcpdumping the nginx→ttyd hop
  (`tcpdump -i lo -A 'tcp port 3011'`): healthy shows `Host: aos.example.com`, broken shows
  `Host: \aos.example.com` — the header-value backslash is the only diff (direct `curl` to ttyd with a
  clean Host = 200, through nginx = 403). Fix = strip them: `sudo sed -i 's/\\$/$/g' <site.conf>` (leaves
  a legit no-backslash `$connection_upgrade` from the conf.d map untouched), `nginx -t`, `reload`. Verify
  `/terminal/`+cookie → 200, no-cookie → 401, WS handshake (`Upgrade` + `Sec-WebSocket-Protocol: tty`) →
  101. Was isolated to umbrella (that one config was hand-written differently); jump-server + initech
  configs were clean.
- **nginx gotcha on any hand-written vhost (hooli, 2026-08-20) — a trailing slash on the ttyd
  `proxy_pass`.** The app launches ttyd with **`-b /terminal`**, so its WebSocket lives at
  **`/terminal/ws`**. Writing the location as `proxy_pass http://127.0.0.1:3011/;` (**with** the trailing
  slash) makes nginx strip the location prefix and ask ttyd for `/ws` — ttyd 404s the upgrade and drops
  the connection, so the browser terminal is a **solid black pane** and the log shows
  `GET /terminal/ws → 502` + `upstream prematurely closed connection while reading response header`.
  Sessions meanwhile spawn and run perfectly (cost accrues, transcript written), so it reads as
  "sessions are not spawning" when nothing is wrong with sessions. Fix = **drop the trailing slash**
  (`proxy_pass http://127.0.0.1:3011;`) so the URI passes through unchanged. Note the 502 string is
  identical to the umbrella `Connection: upgrade` gotcha above but the blast radius differs — that one
  502s EVERY request, this one only `/terminal/ws`. Probe ttyd directly to tell them apart:
  `curl -o /dev/null -w '%{http_code}' localhost:3011/terminal/` = 200 while `…:3011/ws` = 404 means the
  base path is `/terminal` and your `proxy_pass` is rewriting it away. Verify the fix with the same WS
  handshake as above → **101** with a cookie, **401** without.
  ⚠ **Diagnostic trap while verifying:** `curl -b <jar>` against the loopback can return a misleading
  **401** for `/terminal/` (the jar's `#HttpOnly_localhost` entry doesn't match), which looks exactly
  like a broken `auth_request`. Re-test with an explicit `-H "Cookie: aos_sid=…"` before believing it.
- **⚠ Ubuntu's `ttyd` apt package auto-enables a ROOT login shell.** `apt-get install ttyd` also installs
  and **enables** `ttyd.service` — `/usr/bin/ttyd -W -i lo -p 7681 -O login` running as **root**, entirely
  separate from the app-spawned ttyd on `TTYD_PORT`. It is loopback-bound, so not internet-reachable, but
  it is a root shell on a box that runs agents and it returns on every reboot. Disable it on any box that
  installs ttyd from apt: `sudo systemctl disable --now ttyd`.
- **Hardened-unit gotcha — `ReadWritePaths=` dirs must pre-exist.** Under `ProtectHome=read-only` the
  unit fails to start with `status=226/NAMESPACE` (`Failed to set up mount namespacing: <path>: No such
  file or directory`) if any carve-out path is missing. On a fresh box `~/.config`/`~/.cache`/`~/.claude`
  often don't exist yet — `mkdir -p` them before the first `systemctl start`.
- **⚠ `ProtectHome=read-only` silently HANGS every interactive session on the trust dialog (umbrella,
  2026-07-15).** `terminal/claude-launch.sh` pre-accepts Claude Code's one-time folder-trust dialog by
  seeding `hasTrustDialogAccepted` into **`~/.claude.json`** — a file in the HOME ROOT, written via
  atomic temp-file + rename, so it needs the home **directory** writable, not just `~/.claude`. With
  `ProtectHome=read-only` + `ReadWritePaths=…/.claude` (the sub-dir only), that write fails and is
  swallowed by the seeder's `|| true`, so trust is never recorded and every run — **interactive AND
  unattended alike** — parks forever on "Do you trust the files in this folder?". (Correction, verified
  2026-07-20: `--dangerously-skip-permissions` does NOT dodge this — it suppresses per-tool permission
  PROMPTS, not the folder-trust dialog; only the `~/.claude.json` pre-seed does. The pre-attachable
  `claude -p` headless lane sidestepped it because print-mode never shows the dialog, but the current
  UNATTENDED lane is an attachable interactive TUI, so a failed seed hangs it exactly like interactive.
  Same seed also silently misses when the home is a **symlink** — macOS `os.tmpdir()` returns
  `/var/folders/…`, a link to `/private/var/…`: Claude opens the workspace by its REAL path, so the trust
  key must be seeded under the real path (`realpathSync` the home) or the dialog still fires. This bites
  in-process test harnesses on scratch homes; prod homes are real paths.) **Deceptive symptom:** the
  session row is `running` and the tmux pane is alive, `capture-pane` shows the trust prompt. **Fix:** make the service user's home writable
  (`ReadWritePaths=/home/<svc>`) and re-lock persistence vectors (`ReadOnlyPaths=/home/<svc>/.ssh`),
  keeping `ProtectSystem=strict`. The bundled `agent-os.service` now ships this pattern.

## Multi-session development (git worktrees)

Several Claude sessions (and the fleet) edit this ONE checkout **concurrently** — two sessions writing
the same files, or one running `git switch` under another, silently clobber each other (on 2026-07-07 a
commit landed on the wrong branch this way). So the **primary checkout `~/Projects/agent-os`
is kept on `main`, clean, and never edited directly** — it exists only to sync with origin, integrate
finished work, and run the live service. **All development happens in per-session worktrees.**

`scripts/wt.sh` wraps the loop (worktrees live under `~/aos-wt/<name>`; override with `AOS_WT_HOME`):
- `scripts/wt.sh new <name>` — create `~/aos-wt/<name>` on `feat/<name>` off `origin/main`, with the
  primary checkout's `node_modules` symlinked in so typecheck/build run without an install. Develop and
  commit **there**, never in the primary checkout.
- `scripts/wt.sh list` · `scripts/wt.sh sync` (ff-pull `main` in the primary) · `scripts/wt.sh done <name>`
  (remove the worktree + delete `feat/<name>`).
- `scripts/wt.sh integrate <name…>` — spin up a fresh `batch/<ts>` worktree off `origin/main` and merge
  the named feature branches into it. Then, **merge locally, push once**: bump the version + CHANGELOG
  a single time for the whole batch, `npm run build && (cd web && npm run build) && npm run test:governance`,
  push the batch branch, and open **one consolidated PR** (`gh … --repo vikasprogrammer/agentric`,
  `gh pr merge --squash`). Never `switch`/branch the primary checkout to integrate.

"Make it live" still runs from the primary checkout after `wt.sh sync` (build + `launchctl kickstart` —
see Versioning / the macOS section).

## Versioning

Root `package.json` `version` is the single source of truth (`src/version.ts` reads it once at
boot). It surfaces at `GET /health`, `GET /api/state`, the console sidebar (next to the tenant
name), and `agent-os version`. Pre-beta convention: bump the **minor** for each feature merge and
the **patch** for fixes, in the same PR (`npm version <x.y.z> --no-git-tag-version` — never let npm
tag; tags come later with releases). Every feature/fix PR adds a line under **Unreleased** in
`CHANGELOG.md` (Keep-a-Changelog style), and the PR that bumps the version moves those entries into
a new version heading in the same commit. The sidebar version therefore tells you exactly which
build a long-running server is holding in memory — the first thing to check when a change "isn't
taking".

**What's new is generated from the changelog.** An entry a USER would notice also carries a
`**For users:**` line (or `**For admins:**` for owner/admin-only features) as the last line of its
bullet: one or two sentences of "you can now …", in plain words, optionally ending with a console link
(`[Open Tasks](#/tasks)`). `src/edge/whats-new.ts` parses those lines into the console's **What's new**
panel (sidebar, per-member unread badge). Internal fixes and refactors get no tag — the feed is only
useful while it stays short. Entries under **Unreleased** never show; they appear once the version ships.

**Bump with `npm version`, never by hand-editing `package.json`.** The lockfile also records the root
version (in `.version` AND `.packages[""].version`), and npm rewrites both on the next `npm install`.
So a hand bump leaves `package-lock.json` behind, and the drift surfaces on the DEPLOY box:
`scripts/make-live.sh` runs `npm install`, npm rewrites the lock, and the live checkout is suddenly
"dirty" — the deploy refuses until it's re-run with `--force`, which trains everyone to force past a
guard whose only job is to notice that someone edited the live checkout. `scripts/version-sync-test.cjs`
(first in `npm run test:governance`, no build needed) is the falsifier: it fails the deploy gate on
drift and prints the one-line fix.

## Gotchas

- **Claude Code ships side-effect channels the gate hook doesn't know about — assume new ones.** The gate
  hook's tool→capability table ends in `*) exit 0` ("any other built-in isn't a world side effect"), which
  is right for `Read`/`Glob`/`Grep` and wrong the moment a release adds a tool that reaches outside the
  session. **Cross-session messaging** (2.1.224) is the live example: each session binds an inbox socket
  and `SendMessage`/`ListAgents` address any session owned by the same OS user on the same machine — i.e.
  the whole fleet, across tenants, on one box — with no policy check, no audit event, and none of the
  run-as identity/owner/provenance that `task_create`/`task_wait`/`notify`/poke-back carry. Its delivery
  default keys off permission MODE, so `--dangerously-skip-permissions` (every unattended run) is the
  bypass class and a bypass→bypass pair delivers with no dialog. Shut off at the settings layer in
  `terminal/claude-launch.sh` (`crossSessionInbound: "refuse"` + `isolatePeerMachines: true`) rather than
  by denying the tools, since the same `SendMessage` also serves subagents/agent teams inside one session.
  When claude-code updates, diff the tools reference against that routing table.
- **An operator's custom pattern matches what a command DOES** (`src/governance/effect-text.ts`): pieces that
  can only read are cut before the match, and anything that could run text it built (`eval`, `xargs`, `| sh`,
  `$cmd`) is matched whole. It LOOSENS a guardrail, so extend the read-only list with care. Related trap in
  `sanitizeForIntent`: an `echo` INSIDE a quoted remote command must never blank that command
  (`ssh h "rm -rf /data; echo done"` read as harmless until v0.534.0). Pinned by `scripts/test-enrich-patterns.cjs`.
- **A command rule is only as good as the text it sees.** `ssh host 'bash -s' < wrap.sh` shows the gate nothing but
  `bash -s`; `src/governance/script-bodies.ts` reads the script (stdin, pipes, `"$(cat f)"`, scp/docker cp then run,
  heredoc then run) so every rule judges its body. And a recursive delete has three answers, not two
  (`delete-scope.ts`): the run's own folder or a scratch dir it made → allow; a real, fully spelled path → owner
  approval (`args.deleteReview`); an unresolvable target, a system folder or this tenant's own data → never.
  `destructive` stays true beside `deleteReview`, so a caller that only knows that word (`gateway.ts`) still refuses.
  Pinned by `scripts/script-body-gate-test.cjs` + `scripts/delete-review-test.cjs`.
- **A hosted tool router can hide every real action behind one tool name.** Composio's Tool Router
  exposes exactly SIX meta-tools no matter how many apps are connected, and the real action rides at
  `input.tools[].tool_slug` — so `args.tool` said `COMPOSIO_MULTI_EXECUTE_TOOL` and every plane keyed on
  it (`normalize.ts`, the enricher's `emailSend`, `briefFor`) was blind. Two of the six are arbitrary
  bash/Python on Composio's own sandbox, and the Python one can call `run_composio_tool(tool_slug=…)`
  from inside a string. `src/capabilities/composio-envelope.ts` rewrites the envelope to the real effect
  in `TerminalManager.gate` BEFORE `enrichArgs` — server-side, so it covers all three runtimes at once.
  Treat this as the general shape: when a connector is a *router*, govern what it routes to, not its name.
- **A Composio `user_id` is a SHELF, not an identity.** `service:<tenant>` vs an email says whose shelf an
  app sits on, never which account is behind it — a COMPANY connection is routinely one teammate's
  personal login (live: expresstech's company Google Sheets was a specific member's Google account, so
  an agent "acting as the company" wrote into that person's Drive). The account is unreadable from the
  connection record (every credential field returns the literal `REDACTED`) but IS disclosed by
  `COMPOSIO_MANAGE_CONNECTIONS` as `current_user_info` — cached in `composio_identities` and named in
  the console + every agent's prompt (`src/connectors/composio-identity.ts`). ⚠ Probing a toolkit with
  no ACTIVE connection **creates one**, so always derive the probe list with `activeToolkits()`.
- **Remote Control is pinned OFF for every governed session** (`remoteControlAtStartup: false` in
  `terminal/claude-launch.sh`). It normally needs an explicit `/remote-control` (`/rc`), but auto-connect
  is a **user-level** setting: the box owner flipping "Enable Remote Control for all sessions" would
  register every tenant's every interactive session as a remote session on THEIR personal claude.ai
  account — transcript mirrored to Anthropic servers, phone gets a prompt box into a governed agent.
  Deliberately NOT `disableRemoteControl` (which kills the feature outright): a human attached in the
  browser terminal can still type `/rc` on purpose. Same undeclared-input class as the `~/.claude` note
  below.
- **An agent's SHELL can read anything its OS user can — so the tenant DB and every transcript are
  guarded by INTENT, not by the filesystem.** The Read/Glob/Grep arm of the gate hook (`AOS_PROTECTED_PATHS`)
  never covered Bash; `src/governance/protected-read.ts` (v0.462.0) now denies a shell call that names the
  DB, `secret.key`, `connectors/`, `control/`, `tenants/`, `runtime-accounts/`, `claude-config/`,
  `~/.claude/projects` or a runtime login — in the command, a heredoc/`-e` body, or a script it runs — and
  login cookies/magic-link tokens are stored hashed (`tokenAtRest`), so a read that slips past can't sign
  anyone in. Replaying a live tenant's commands showed agents doing this ROUTINELY (DB queries, scraping API
  keys out of other sessions' `connectors/*.mcp.json`), so expect denials where a prompt relied on it.
  `~/.ssh`/`~/.aws` are deliberately NOT in the shell list (infra agents use keys by design). Obfuscation
  beats any intent check; the real wall is `AOS_UID_ISOLATION`.
- **An agent's `pkill` can take down every tenant on the box.** Agents share the server's OS user, and BSD
  `pkill` treats anything after the first pattern as MORE patterns: `pkill -f "next-server" -u $USER -n` matched
  every process under the home folder and killed three tenants' servers plus every tmux server, twice in an hour
  (northwind, 2026-12-23). `src/governance/process-kill.ts` denies a kill that would reach our own processes.
  When many sessions "crash" at the same second, check whether the SERVER restarted at that second too, then
  `log show … process == "launchd"` for `sent by pkill`.
- **The box owner's `~/.claude` is an undeclared input to every agent.** A session runs as the same OS user
  as the human who owns the machine, so it loads their user-scope `settings.json` — `enabledPlugins` above
  all, which drags in a plugin's subagent types, skills, slash commands and **SessionStart prompt hooks**.
  Installing a plugin for your own use silently changes how every fleet agent behaves (live example: the
  `caveman` plugin turning up as `caveman:cavecrew-reviewer(…)` subagent calls inside northwind runs, its
  prompt hook reshaping their output). `--settings` only ADDS a layer; it doesn't replace the user one.
  Fix is `AOS_CLAUDE_CONFIG_ISOLATION=1` (default off) → `CLAUDE_CONFIG_DIR=<tenant home>/claude-config`
  (`src/edge/config-isolation.ts`). Two things MUST ride along or it's worse than the leak:
  `.credentials.json` (an empty dir doesn't fall back to the box login — it hangs on the login picker) and
  `projects/` (the server resolves transcripts from ITS own env, so moving them blanks the conversation
  view + chain), both as symlinks back to `~/.claude`. Rotation wins over it — a pooled account already is
  an isolated config dir. Watch `claude.config.isolated` for `credentials: detached`.
- `node:sqlite` emits an `ExperimentalWarning` on first use; `src/cli.ts` filters just that one line.
- WAL mode creates `agent-os.db-wal`/`-shm` sidecars — all `*.db*` and `connectors/` are gitignored in
  `data/.gitignore`.
- `Date.now()`/`Math.random()`/argless `new Date()` are fine in app code, but tokens/sids use
  `crypto.randomBytes`.
- **Secrets vault master key** (`src/edge/secret-crypto.ts`): `$AGENT_OS_SECRET_KEY` (32 bytes hex/base64)
  wins; else an auto-generated `0600` `<home>/secret.key` (gitignored). **Don't lose/rotate it** — every
  value sealed under the old key fails to decrypt (and the vault fails closed → reads as unset). For tests,
  isolate `AGENT_OS_HOME` (a `loadAgentOS()` with no env writes `secret.key` into the LIVE `./data` home).
