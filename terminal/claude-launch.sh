#!/usr/bin/env bash
# Real-Claude launcher — opens an interactive `claude` session DIRECTLY IN THE AGENT'S FOLDER,
# governed by Agentric. This is the authentic path: a real agent in a real shell, but every
# Bash tool call passes through the gateway via a PreToolUse hook (risky ones pause for inbox
# approval), so even a fully autonomous claude can't do anything risky un-approved.
#
# Env (exported by the server when it spawns the tmux session):
#   AOS_URL    base url of the agent-os server   (e.g. http://127.0.0.1:3010)
#   SESSION    session id
#   AGENT      agent id (matches the manifest / its folder name)
#   TASK_B64   base64-encoded task text (becomes claude's opening prompt)
#   AGENT_DIR  the agent's folder — claude opens here and writes its memory/scratch here
#   HOOK       absolute path to gate-hook.sh (the PreToolUse gate)
#   UNATTENDED "1" → an unattended automation/cron/task run: an INTERACTIVE, attachable TUI (so a human
#              can take it over live) run with --dangerously-skip-permissions; the server tears it down
#              at turn-end via the Stop hook (no `claude -p`). unset/empty → a member's own interactive
#              session. (RESIDENT is the warm-chat variant; both share the unattended lane below.)
set -u
# RESUME path: ttyd's attach wrapper (attach.sh) re-launches us against a session whose tmux shell
# was killed (stopped/ended). The new tmux session does NOT inherit the original launch env, so
# recover it from the persisted file before doing anything else. Sets AGENT_DIR/HOOK/AOS_*/
# MCP_CONFIG/COMPANY_FILE/CLAUDE_SESSION_ID exactly as the first launch had them.
RESUMED_FROM_ENV=
if [ "${RESUME:-}" = "1" ] && [ -n "${ENV_FILE:-}" ] && [ -f "${ENV_FILE}" ]; then
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  # The per-session $TMPDIR (TerminalManager.sessionTmpRoot) is swept once the pane is gone, so a revived
  # pane may name a dir that no longer exists — recreate it, or fall back to the inherited temp dir.
  if [ -n "${TMPDIR:-}" ] && ! mkdir -p -m 700 "$TMPDIR" 2>/dev/null; then unset TMPDIR TMP TEMP; fi
  # attach.sh browser-reattach resurrect: the sourced env carries the ORIGINAL launch TASK, which is
  # ALREADY in the transcript we're about to `--resume`. The unattended/resident resume branch below must
  # NOT re-seed it (doing so replays the first prompt — e.g. re-pasting the Slack/Discord trigger message).
  # A server-driven follow-up (reviveResident/chatSend) instead spawns a FRESH pane with a genuinely new
  # $TASK and no ENV_FILE, so this stays unset there and its new message IS seeded.
  RESUMED_FROM_ENV=1
fi
# The `claude` CLI is commonly installed under ~/.local/bin; make sure it's findable even
# when the parent process (e.g. a hardened systemd unit) ships a minimal PATH.
export PATH="$HOME/.local/bin:$PATH"
# Session shims (gh with a live token, ssh/scp with granted host keys) must win over ~/.local/bin.
[ -n "${AOS_SHIM_DIR:-}" ] && export PATH="$AOS_SHIM_DIR:$PATH"
# The opening task prompt. Prefer TASK_FILE (a path the server materialised) over the inline TASK_B64
# env: LocalSessionBackend puts every env var on the `tmux new-session` command line, which tmux caps at
# ~16KB, so a large base64 task there made new-session fail and the run never launched. TASK_B64 is kept
# as a fallback for sessions whose persisted resume env predates TASK_FILE.
if [ -n "${TASK_FILE:-}" ] && [ -f "${TASK_FILE}" ]; then
  TASK=$(cat "${TASK_FILE}")
else
  TASK=$(printf '%s' "${TASK_B64:-}" | base64 -d 2>/dev/null)
fi

cyan() { printf '\033[36m%s\033[0m\n' "$1"; }
dim()  { printf '\033[2m%s\033[0m\n' "$1"; }
red()  { printf '\033[31m%s\033[0m\n' "$1"; }

cd "$AGENT_DIR" 2>/dev/null || { red "agent folder not found: $AGENT_DIR"; exec bash; }

# Browser self-cleanup (root-cause fix for the agent-browser daemon leak). The `agent-browser` skill
# starts a persistent headless-Chrome daemon that double-forks (setsid) OUT of this pane's process
# group, so `tmux kill-session` at teardown can't reach it and it survives — burning CPU (swiftshader)
# + RAM — until reboot/OOM. Fix: this session OWNS its browser and shuts it down when the launcher exits.
# The signal traps make cleanup run on the SIGHUP/SIGTERM `tmux kill-session` sends (both trappable) as
# well as a clean exit — only an un-trappable SIGKILL (OOM) slips past, and AGENT_BROWSER_IDLE_TIMEOUT_MS
# is the net for that.
#
# Scoping is by the per-session AGENT_BROWSER_NAMESPACE (set by the server; re-derived from SESSION here
# so it's right on the RESUME path too). Note `agent-browser close --all` keys off the *socket dir*, not
# the namespace — and several agents (qa/engineer/site-porter/…) relocate AGENT_BROWSER_SOCKET_DIR to a
# writable per-session dir because their real HOME is read-only under systemd ProtectHome — so a plain
# `close --all` here (which has the server's default socket dir, not the agent's) would miss those. So we
# find THIS session's daemons by the namespace env they inherit, recover each one's OWN socket dir from
# its /proc environ, and close it there (with a force-kill fallback). Namespace-scoped, so it never
# touches another live session's browser. /proc is Linux-only; the plain close first covers the
# default-socket-dir case (incl. macOS).
export AGENT_BROWSER_NAMESPACE="${AGENT_BROWSER_NAMESPACE:-aos-${SESSION:-}}"
aos_browser_cleanup() {
  command -v agent-browser >/dev/null 2>&1 || return 0
  local ns="${AGENT_BROWSER_NAMESPACE:-}"
  agent-browser close --all >/dev/null 2>&1            # default-socket-dir daemons (namespace-scoped)
  [ -n "$ns" ] || return 0
  # Custom-socket-dir daemons (Linux): match this session's namespace, recover its socket dir, close there.
  local pid envf sd hm
  for pid in $(pgrep -f 'agent-browser-' 2>/dev/null); do
    envf="/proc/$pid/environ"
    [ -r "$envf" ] || continue
    tr '\0' '\n' < "$envf" 2>/dev/null | grep -qx "AGENT_BROWSER_NAMESPACE=$ns" || continue
    sd=$(tr '\0' '\n' < "$envf" 2>/dev/null | sed -n 's/^AGENT_BROWSER_SOCKET_DIR=//p' | head -1)
    hm=$(tr '\0' '\n' < "$envf" 2>/dev/null | sed -n 's/^HOME=//p' | head -1)
    env AGENT_BROWSER_NAMESPACE="$ns" ${sd:+AGENT_BROWSER_SOCKET_DIR="$sd"} ${hm:+HOME="$hm"} agent-browser close --all >/dev/null 2>&1
    kill -0 "$pid" 2>/dev/null && kill -TERM "$pid" 2>/dev/null   # straggler fallback
  done
  return 0
}
trap aos_browser_cleanup EXIT
trap 'exit 129' HUP
trap 'exit 143' TERM
trap 'exit 130' INT

# Wire the gate as a project-local PreToolUse hook. claude inherits AOS_URL/SESSION/AGENT from
# this shell's env, so the hook can reach the gateway and tag the right session. We regenerate
# the settings each launch so the hook path is always correct (and portable across machines).
# Pre-allow EVERY OS-owned tool so they're friction-free in interactive sessions — a single
# `mcp__agentos` entry approves all tools that server exposes (present and future: memory, KB, tasks,
# inbox, schedule, agent_*, secret_*, the conditional slack/discord tools, …). They're internal and
# safe to pre-allow at Claude's permission layer: every one goes through the loopback API, which derives
# identity from the session row and enforces the REAL governance server-side (e.g. secret_put still
# blocks for human approval; memory reads/writes only this agent's own namespace) — so approving them
# here only silences Claude's own prompt, it does NOT bypass Agentric policy. The gate hook likewise
# `exit 0`s mcp__agentos__* (they aren't world side effects), so without this pre-allow the tools NOT
# on the old explicit list (revise/forget/update/check_inbox/schedule/agent_*/secret_*/…) prompted in
# interactive sessions. Enumerating a partial list caused exactly that gap; the server name covers all.
# The Notification hook lives beside the gate hook; derive its path so it's correct on every machine.
NOTIFY_HOOK="$(dirname "$HOOK")/notify-hook.sh"
# The Stop hook (fires when claude finishes a turn) lives beside them — it beacons /api/turn-idle so the
# server can tear down an UNATTENDED run at turn-end (parity with the old `claude -p` exit).
STOP_HOOK="$(dirname "$HOOK")/stop-hook.sh"
# The lifecycle hook covers the rest of the turn/session state machine — UserPromptSubmit (a turn is
# STARTING), StopFailure (the turn died on an API error, so no Stop ever fires) and SessionEnd (the run
# is over, with claude's own reason). Together with the Stop hook these are what make the console's
# "working / ready / done" honest instead of inferred from a latched flag + a tmux poll.
LIFECYCLE_HOOK="$(dirname "$HOOK")/lifecycle-hook.sh"
# The Agentric status line renderer (native claude statusLine) lives beside the hooks too.
STATUSLINE="$(dirname "$HOOK")/statusline.js"
# NO OS-level Bash sandbox. Governance is the gate hook (PreToolUse), which is now the SOLE
# authority: it emits an authoritative `permissionDecision` per Bash/connector call, so we don't
# also wrap the shell in Seatbelt/bubblewrap. The old sandbox was never a real boundary anyway —
# it walled the filesystem but NOT network egress (Claude's sandbox default is "prompt-then-allow"
# per domain, so `curl https://anywhere` returned 200), so it mostly added confusing double-denials
# (it blocked reads the policy allowed, e.g. an agent's own `~/.ssh` key for a sanctioned prod SSH)
# while giving a false sense of containment. Real OS containment, where we want it, is the Linux
# per-user uid-isolation path (src/edge/launcher.ts, AOS_UID_ISOLATION) — not this.
#
# Crown-jewel paths (ssh keys, the tenant DB, the connector bag) still have to be unreadable, but that
# is enforced by the GATE HOOK, not by `permissions.deny` Read rules — see AOS_PROTECTED_PATHS below.
# Bash reads are governed by the gate hook's intent check, not by a filesystem wall.
#
# WHY NOT `permissions.deny`, which is where this lived until v0.415.0: on claude-code 2.1.259 a single
# `Read()` deny rule anywhere in the settings makes Claude escalate EVERY Bash command shaped
# `cd <dir> && <command with a relative path>` to a **human-only** approval — "grep on 'internal/' after
# a cd would search a directory that cannot be determined here, and a Read() deny rule is configured;
# only you can approve running it anyway". It can't statically prove the relative target resolves
# outside a denied path, so it fails closed. An absolute `cd` does not help; the relative *target* is
# what trips it. That shape is most of what an agent types, and the dialog is upstream of us: verified
# live on 2026-09-03 (session ses_d985eefa4b8c4165) that the gate hook had ALREADY returned
# `permissionDecision:"allow"` for the exact command (`gate.attempt`/`gate.decision` at 12:28:22) and
# Claude escalated anyway at 12:28:37 — i.e. `permissions.deny` outranks a hook allow, the same
# precedence that keeps deny rules in force under --dangerously-skip-permissions. So the interactive
# lane parked on a Yes/No a human had to answer, for an ordinary grep.
#
# Moving the same protection into the hook removes the trigger and is strictly better besides: a
# blocked read now carries a model-visible reason instead of an opaque refusal, and it lands in the
# audit trail, which a `permissions.deny` hit never did.
H="$HOME"
PROTECTED="$H/.ssh
$H/.aws
$H/.gnupg
$H/.claude
$H/.gemini/antigravity-cli/antigravity-oauth-token
$H/.gemini/antigravity-cli/brain
$H/.gemini/antigravity-cli/conversations"
DATA_HOME="$(cd "$AGENT_DIR/../.." 2>/dev/null && pwd)"
if [ -n "$DATA_HOME" ]; then
  # agent-os.db's WAL/SHM sidecars are separate files — name them, or a read of `agent-os.db-wal`
  # walks straight past a rule that only covers the base file. secret.key is the vault master key (missing
  # here until v0.462.0). Bash reads of the same set are denied server-side (governance/protected-read.ts).
  PROTECTED="$PROTECTED
$DATA_HOME/connectors
$DATA_HOME/control
$DATA_HOME/tenants
$DATA_HOME/agent-os.db
$DATA_HOME/agent-os.db-wal
$DATA_HOME/agent-os.db-shm
$DATA_HOME/secret.key"
fi
export AOS_PROTECTED_PATHS="$PROTECTED"
# Deny the native AskUserQuestion tool: it renders a multiple-choice picker in the TUI and BLOCKS the
# turn until someone presses Enter at the keyboard — but an Agentric run has no human at the terminal
# (chat/automation/task/Slack runs are unattended; even an attached session interacts via the console).
# So it hangs the run forever and never reaches the Inbox. Denied here, the agent asks via `ask_human`
# (governed → Inbox card + DM, blocks for the answer) or in plain prose — both work everywhere. (deny
# rules apply even under --dangerously-skip-permissions.) This is a TOOL-name rule, not a `Read()` one,
# so it does not trip the compound-command escalation described above.
DENY_LINE=", \"deny\": [ \"AskUserQuestion\" ]"
mkdir -p .claude
# Write to a NON-auto-discovered filename and load it via the `--settings` FLAG (see COMMON_ARGS below).
# Claude's workspace-TRUST gate ignores the permissions.allow entries of an AUTO-DISCOVERED
# .claude/settings.json in an untrusted folder — and agent folders are freshly created and never get the
# interactive trust dialog, so it printed "Ignoring N permissions.allow entries" and the OS tools
# (recall/remember/…) lost their pre-allow (prompting in interactive sessions). Settings provided via the
# --settings flag are NOT trust-gated, so the pre-allows are honored. (Hooks + deny rules apply either
# way — only `allow` is gated — verified.) Clear any stale auto-discovered file from older launches.
rm -f .claude/settings.json
# CROSS-SESSION MESSAGING (claude ≥ 2.1.224) is OFF for governed runs. Claude Code binds a per-session
# inbox socket and lets any session reach any other on the same machine via its `SendMessage`/`ListAgents`
# tools. Every Agentric run is a claude session owned by the SAME OS user on the SAME box, so out of the
# box the whole fleet — across tenants — is mutually addressable through a channel the gateway never sees:
# the gate hook's tool→capability table has no row for `SendMessage`, so it falls to the `*)` arm and the
# call is unaudited, un-policed, and carries none of the run-as identity, owner or provenance that the
# governed A2A path (`task_create`/`task_wait`/`notify`/poke-back) records. Worse, the default that
# decides delivery keys off permission MODE: an unattended run uses --dangerously-skip-permissions, i.e.
# the bypass class, and a bypass→bypass pair is DELIVERED with no dialog. So `refuse` here — Claude Code
# still binds the socket but drops everything arriving on it. A value from the --settings flag wins over
# user settings, and project/local `refuse` would win over us, which is the safe direction.
# `isolatePeerMachines` requires explicit approval before a message leaves the box (cross-machine sends
# are reply-only and need Remote Control, so with inbound refused this can't actually fire — it's the
# belt to the braces, and it can't hang an unattended run).
# NOT denied: the `SendMessage`/`ListAgents` TOOLS. The same `SendMessage` serves subagents and agent
# teams inside one session, so a permissions deny would take those out too. Outbound stays available and
# lands nowhere, because every governed session refuses. Governing it properly — an `agent.message`
# capability in the gate hook's routing table, policy-gated and audited — is the follow-up.
#
# BYPASS-MODE CONFIRMATION: the unattended lane runs --dangerously-skip-permissions, and claude asks for a
# one-time "yes, I accept" before entering that mode. It's suppressed on a box whose OWNER has accepted it
# in their own user settings — which is exactly the inherited state config isolation removes (a
# tenant-owned CLAUDE_CONFIG_DIR starts with no settings.json), so an unattended run would park on a dialog
# nobody is there to answer. Declaring it HERE makes the lane self-sufficient: same behaviour on a fresh
# box, an isolated config dir, or a rotated account dir. It is not a governance change — it suppresses the
# interactive confirmation of a mode this lane already runs in, and every effect still passes the
# PreToolUse gate hook, which decides authoritatively regardless of permission mode.
# OUTPUT STYLE (RuntimeTuning.outputStyle → src/edge/output-styles.ts). Claude Code takes a style as the
# `outputStyle` SETTING, not a CLI flag, so it rides the same --settings file as everything else here. A
# built-in name (`Concise`, `Proactive`, …) needs no file; a CUSTOM one is a .md the server materialised
# into .claude/output-styles/ before launch. Unset (or `Default`) emits no key at all, which leaves any
# lower settings layer untouched. Belt-and-braces re-filter of the name: it is already validated at the
# API edge against the installed styles, and this keeps a hand-set env var from breaking the JSON.
# NOTE: an UNKNOWN style is silently ignored by claude (exit 0, runs as Default) — nothing here can warn.
OUTPUT_STYLE_LINE=""
if [ -n "${CLAUDE_OUTPUT_STYLE:-}" ]; then
  SAFE_STYLE="${CLAUDE_OUTPUT_STYLE//[^A-Za-z0-9 _-]/}"
  if [ -n "$SAFE_STYLE" ]; then
    OUTPUT_STYLE_LINE="  \"outputStyle\": \"$SAFE_STYLE\","
  fi
fi
# COMMIT/PR ATTRIBUTION (Settings → Runtime → "Attribution in commits & PRs", src/governance/settings.ts).
# Claude Code appends a `Co-Authored-By: Claude` trailer to commits and a "Generated with Claude Code"
# footer to PR descriptions on its own. A workspace that set attribution to `none` (one member on a
# public plugin repo removed those by hand in 10 sessions in a month) gets both hidden here: empty
# `attribution.commit`/`attribution.pr` is the setting's own "hide" value, and the deprecated
# `includeCoAuthoredBy` rides along for an older CLI. The brief drops the Agentric session-link line too.
ATTRIBUTION_LINE=""
if [ "${CLAUDE_ATTRIBUTION:-}" = "none" ]; then
  ATTRIBUTION_LINE='  "attribution": { "commit": "", "pr": "" },
  "includeCoAuthoredBy": false,'
fi
# REMOTE CONTROL (claude.ai/code + the Claude mobile app driving a local session) is OFF for governed
# runs. It only activates on an explicit `/remote-control` (`/rc`) — EXCEPT when auto-connect is on, and
# auto-connect is a USER-level setting: the box owner flipping "Enable Remote Control for all sessions"
# in their own ~/.claude/settings.json would silently register EVERY tenant's every interactive session
# as a remote session on THEIR personal claude.ai account, mirroring each transcript to Anthropic servers
# and handing a phone a prompt box into a governed agent — the same undeclared-input class as
# `enabledPlugins` (see AOS_CLAUDE_CONFIG_ISOLATION). So we pin auto-connect off here; a --settings value
# wins over user settings, and project/local `false` wins even over managed settings, so the safe
# direction holds. NOT `disableRemoteControl` — that kills the feature outright, and a human who has
# attached to a session in the browser terminal should still be able to type `/rc` deliberately.
# ANCESTOR CLAUDE.md FILES ARE NOT THIS AGENT'S INSTRUCTIONS. Claude Code walks UP from the cwd and
# loads every CLAUDE.md / CLAUDE.local.md / .claude/CLAUDE.md / .claude/rules/ it finds. An agent's
# instructions are its OWN CLAUDE.md plus the composed system prompt (Company context, briefs) — nothing
# above the agent folder is meant to reach it. But the default data home is `./data`, i.e. INSIDE the
# software checkout, so on any such box every agent also loaded the repo's own maintainer CLAUDE.md
# (~83k chars of dev notes): live on globex it pushed a 98k-char agent prompt to 181k, over Claude Code's
# 150k instruction budget, and every run on every agent paid ~20k tokens for text written for us.
# `claudeMdExcludes` (picomatch against the absolute path; User/Project/Local types only) names each
# ancestor's instruction files — both the logical and the physical path, since claude opens the
# workspace by its real path (the macOS /var → /private/var symlink). A path holding a JSON- or
# glob-significant character is skipped rather than risk a broken settings file.
CLAUDE_MD_EXCLUDES=""
_aos_add_ancestor_excludes() {
  local d="$1" parent
  while :; do
    parent="$(dirname "$d")"
    [ "$parent" = "$d" ] && break
    d="$parent"
    case "$d" in *[\"\\\*\?\[\]\{\}\(\)\!]*) continue ;; esac
    local base="${d%/}"
    for f in CLAUDE.md CLAUDE.local.md .claude/CLAUDE.md '.claude/rules/**'; do
      CLAUDE_MD_EXCLUDES="$CLAUDE_MD_EXCLUDES${CLAUDE_MD_EXCLUDES:+, }\"$base/$f\""
    done
  done
}
_aos_add_ancestor_excludes "$(pwd -L)"
_AOS_PHYS="$(pwd -P)"
[ "$_AOS_PHYS" != "$(pwd -L)" ] && _aos_add_ancestor_excludes "$_AOS_PHYS"
CLAUDE_MD_EXCLUDES_LINE=""
[ -n "$CLAUDE_MD_EXCLUDES" ] && CLAUDE_MD_EXCLUDES_LINE="  \"claudeMdExcludes\": [ $CLAUDE_MD_EXCLUDES ],"
cat > .claude/aos-settings.json <<JSON
{
$OUTPUT_STYLE_LINE
$CLAUDE_MD_EXCLUDES_LINE
$ATTRIBUTION_LINE
  "remoteControlAtStartup": false,
  "crossSessionInbound": "refuse",
  "isolatePeerMachines": true,
  "skipDangerousModePermissionPrompt": true,
  "permissions": {
    "allow": ["mcp__agentos"]$DENY_LINE
  },
  "hooks": {
    "PreToolUse": [
      { "matcher": "Bash|Monitor|Edit|Write|MultiEdit|NotebookEdit|Read|Glob|Grep|NotebookRead|mcp__.*", "hooks": [ { "type": "command", "command": "bash '$HOOK'" } ] }
    ],
    "Notification": [
      { "hooks": [ { "type": "command", "command": "bash '$NOTIFY_HOOK'" } ] }
    ],
    "Stop": [
      { "hooks": [ { "type": "command", "command": "bash '$STOP_HOOK'" } ] }
    ],
    "UserPromptSubmit": [
      { "hooks": [ { "type": "command", "command": "bash '$LIFECYCLE_HOOK'" } ] }
    ],
    "StopFailure": [
      { "hooks": [ { "type": "command", "command": "bash '$LIFECYCLE_HOOK'" } ] }
    ],
    "SessionEnd": [
      { "hooks": [ { "type": "command", "command": "bash '$LIFECYCLE_HOOK'" } ] }
    ]
  },
  "statusLine": { "type": "command", "command": "node '$STATUSLINE'", "padding": 1, "refreshInterval": 5 }
}
JSON

# Pre-accept every first-run gate for this session: the folder-TRUST dialog for this agent folder, the
# onboarding/theme picker, and whatever upsell claude is currently showing. Freshly-created agent folders
# have never been trusted, so claude would open with "Do you trust the files in this folder?" — and BOTH
# lanes need this seed to dodge it. (--dangerously-skip-permissions does NOT dodge the trust dialog; it
# only suppresses per-tool permission PROMPTS. The pre-attachable `claude -p` headless lane sidestepped
# the dialog because print-mode never shows it, but the current UNATTENDED lane is an attachable
# interactive TUI, so a missing seed hangs it exactly like interactive — verified 2026-07-20.)
#
# The seeding itself lives in seed-config.js so it can be unit-tested — it got this wrong once, in a way
# that only showed up on a live box: it wrote `~/.claude.json` while a rotated session (CLAUDE_CONFIG_DIR
# set to a pooled credential dir) read the account's own copy, so every prompt fired anyway. Idempotent,
# atomic, and never fatal — a failure here must not block the session. NOTE: this only bypasses one-time
# UI gates; the PreToolUse gate hook + deny rules above still govern every effect.
SEED_CONFIG="$(dirname "$HOOK")/seed-config.js"
if command -v node >/dev/null 2>&1; then
  node "$SEED_CONFIG" "$AGENT_DIR" 2>/dev/null || true
fi

clear
cyan "┌─ Agentric · governed claude ────────────────────────────────"
cyan "│ agent:   $AGENT"
cyan "│ session: $SESSION"
cyan "│ folder:  $AGENT_DIR"
cyan "│ task:    $TASK"
cyan "└─────────────────────────────────────────────────────────────"
echo
dim "Real claude, opened in this agent's folder. Every Bash call is gated by Agentric;"
dim "risky ones pause here and surface as an inbox approval. Attach and type to take over."
echo

if ! command -v claude >/dev/null 2>&1; then
  red "the 'claude' CLI is not on PATH — install it or adjust PATH, then re-run."
  exec bash
fi

# Connectors: if the OS materialised an .mcp.json for this session, hand it to claude so the
# agent gains the user's Slack/Gmail/etc. tools. --strict-mcp-config = use ONLY this config.
MCP_ARGS=()
if [ -n "${MCP_CONFIG:-}" ] && [ -f "${MCP_CONFIG}" ]; then
  MCP_ARGS=(--mcp-config "$MCP_CONFIG" --strict-mcp-config)
  dim "connectors: $(grep -o '"[a-z0-9-]*": {' "$MCP_CONFIG" | tr -d '":{ ' | paste -sd, -)"
fi

# Company context: the workspace-wide CLAUDE.md (voice, facts, conventions) every agent inherits.
# Appended to claude's system prompt so it doesn't have to live in each agent's folder.
SYS_ARGS=()
if [ -n "${COMPANY_FILE:-}" ] && [ -s "${COMPANY_FILE}" ]; then
  SYS_ARGS=(--append-system-prompt-file "$COMPANY_FILE")
  dim "company context: applied"
fi

# Skills: the OS synced the global skills library into .claude/skills/ before launch (there's no
# per-invocation skills flag — claude auto-discovers project-level .claude/skills/<name>/SKILL.md).
if [ -d .claude/skills ]; then
  # Portable directory listing — BSD `find` (macOS) has no GNU `-printf`, so iterate with a shell glob.
  SKILLS=$(cd .claude/skills 2>/dev/null && for d in */; do [ -d "$d" ] && printf '%s\n' "${d%/}"; done | sort | paste -sd, -)
  [ -n "$SKILLS" ] && dim "skills: $SKILLS"
fi

# Tell Agentric the run ended → the Inbox shows a completion card (unless the agent already
# reported a richer outcome via the `report` tool) and the session is marked idle.
notify_ended() {
  curl -s -X POST "$AOS_URL/api/ended" -H 'content-type: application/json' -H "x-aos-secret: ${AOS_SECRET:-}" -H "x-aos-tenant: ${AOS_TENANT:-}" \
    -d "$(node -e 'console.log(JSON.stringify({session:process.argv[1]}))' "$SESSION")" >/dev/null 2>&1 || true
}

# Tell Agentric a stopped session was reconnected → flip the row back to running in the console.
notify_resumed() {
  curl -s -X POST "$AOS_URL/api/resumed" -H 'content-type: application/json' -H "x-aos-secret: ${AOS_SECRET:-}" -H "x-aos-tenant: ${AOS_TENANT:-}" \
    -d "$(node -e 'console.log(JSON.stringify({session:process.argv[1]}))' "$SESSION")" >/dev/null 2>&1 || true
}

# Per-agent runtime tuning, resolved by the server (agent manifest → workspace default) and passed
# in as env. Model + effort apply to both lanes (COMMON_ARGS below). An empty var means "inherit" — we
# add no flag, so the claude CLI's own default stands. CLAUDE_PERMISSION_MODE is handled separately,
# AFTER the headless branch exits, so `--permission-mode` lands on the INTERACTIVE lane only. It doesn't
# weaken governance: the gate hook still emits an authoritative PreToolUse decision for every governed
# tool (which bypasses Claude's own permission engine); the mode only tunes the fallback for the tools
# the hook leaves alone (Read/WebFetch/…), and `auto` keeps an idle pane from hanging on a native prompt.
RUNTIME_ARGS=()
[ -n "${CLAUDE_MODEL:-}" ]  && RUNTIME_ARGS+=(--model "$CLAUDE_MODEL")
[ -n "${CLAUDE_EFFORT:-}" ] && RUNTIME_ARGS+=(--effort "$CLAUDE_EFFORT")
# Built-in tools this run may not use (a retro run: no shell, no writes, no web, no sub-agents).
# Must be the `=` form: the flag is variadic, so a separate value lets it swallow the task prompt that
# follows as more tool names (every word became a "deny rule" and the session started with no task).
[ -n "${CLAUDE_DISALLOWED_TOOLS:-}" ] && RUNTIME_ARGS+=("--disallowedTools=$CLAUDE_DISALLOWED_TOOLS")
[ -n "${CLAUDE_MODEL:-}${CLAUDE_EFFORT:-}" ] && \
  dim "tuning: model=${CLAUDE_MODEL:-default} effort=${CLAUDE_EFFORT:-default}"

# bash 3.2 (macOS default) errors on expanding an EMPTY array under `set -u`; the `[@]+` guard
# expands to nothing when MCP_ARGS/SYS_ARGS are empty instead of tripping "unbound variable".
COMMON_ARGS=(--settings .claude/aos-settings.json "${MCP_ARGS[@]+"${MCP_ARGS[@]}"}" "${SYS_ARGS[@]+"${SYS_ARGS[@]}"}" "${RUNTIME_ARGS[@]+"${RUNTIME_ARGS[@]}"}")

# RESUME pre-flight. A resurrection (attach.sh → this script with RESUME=1) never passes through the
# server's launch path, so the credential check that guards a fresh spawn has never seen it: on a box whose
# macOS login keychain is locked, claude comes up "Not logged in", burns a turn and ends at $0 — the exact
# silent failure the launch pre-flight exists to stop. Ask the server, which owns the one implementation of
# "is this credential readable", over the same loopback + session-secret channel as /api/ended.
#
# Fails OPEN on purpose: no AOS_URL, an unreachable server, a timeout or any unparseable answer proceeds
# exactly as before. Only an explicit ok:false stops the launch, so this can never wedge a fleet.
preflight_credentials() {
  [ -n "${AOS_URL:-}" ] && [ -n "${SESSION:-}" ] || return 0
  local body out msg
  body=$(node -e 'console.log(JSON.stringify({session:process.argv[1],configDir:process.argv[2]||""}))' \
    "$SESSION" "${CLAUDE_CONFIG_DIR:-}" 2>/dev/null) || return 0
  out=$(curl -s -m 5 -X POST "$AOS_URL/api/credential-check" -H 'content-type: application/json' \
    -H "x-aos-secret: ${AOS_SECRET:-}" -H "x-aos-tenant: ${AOS_TENANT:-}" -d "$body" 2>/dev/null) || return 0
  msg=$(printf '%s' "$out" | node -e '
    let s = "";
    process.stdin.on("data", (d) => { s += d; });
    process.stdin.on("end", () => {
      try { const j = JSON.parse(s); if (j && j.ok === false) process.stdout.write(String(j.message || "credentials are not readable")); } catch {}
    });' 2>/dev/null) || return 0
  [ -n "$msg" ] || return 0
  red "Not started — $msg"
  dim "Fix the credential (Settings → Runtime → Runtime accounts), then reopen this session."
  return 1
}
# RESUME preparation — BEFORE the credential pre-flight, because it can change which credential dir we
# run under. Two ways a resume used to go wrong with nothing in the server's path to notice (attach.sh
# resurrects in pure shell):
#   1. ACCOUNT. Credentials bind once, at launch: the persisted env pins CLAUDE_CONFIG_DIR to the account
#      the run started on. Remove, disable or re-add that account and every resume still went there and
#      came up "Not logged in · Please run /login". The server moves it to a usable pool account and hands
#      back the new dir.
#   2. TRANSCRIPT. `claude --resume` only looks under $CLAUDE_CONFIG_DIR/projects/. If the conversation is
#      elsewhere (a re-added account's old dir is moved aside to `<name>.orphan-*`, or the run moved
#      accounts), claude finds nothing, we fall back to `--session-id` below and the human gets a BLANK
#      conversation under the same id. The server copies it into place.
# Fails open: no AOS_URL, an unreachable server or any odd answer resumes exactly as before.
prepare_resume() {
  [ -n "${AOS_URL:-}" ] && [ -n "${SESSION:-}" ] || return 0
  local body out dir
  body=$(node -e 'console.log(JSON.stringify({session:process.argv[1],configDir:process.argv[2]||""}))' \
    "$SESSION" "${CLAUDE_CONFIG_DIR:-}" 2>/dev/null) || return 0
  out=$(curl -s -m 15 -X POST "$AOS_URL/api/resume-prepare" -H 'content-type: application/json' \
    -H "x-aos-secret: ${AOS_SECRET:-}" -H "x-aos-tenant: ${AOS_TENANT:-}" -d "$body" 2>/dev/null) || return 0
  dir=$(printf '%s' "$out" | node -e '
    let s = "";
    process.stdin.on("data", (d) => { s += d; });
    process.stdin.on("end", () => { try { const j = JSON.parse(s); if (j && typeof j.configDir === "string") process.stdout.write(j.configDir); } catch {} });' 2>/dev/null) || return 0
  if [ -n "$dir" ] && [ -d "$dir" ]; then
    export CLAUDE_CONFIG_DIR="$dir"
    dim "runtime account: the session's login is unusable — resuming on $(basename "$dir")"
  fi
  return 0
}
if [ "${RESUME:-}" = "1" ] && [ -n "${CLAUDE_SESSION_ID:-}" ]; then prepare_resume; fi

if [ "$RESUMED_FROM_ENV" = "1" ] && ! preflight_credentials; then
  # Hold the pane open rather than exiting: ttyd re-dials the instant a pane dies, which would spin this
  # same refusal in a loop. A shell lets the human read the reason and close the tab.
  exec bash
fi

if [ "${RESIDENT:-}" = "1" ] || [ "${UNATTENDED:-}" = "1" ]; then
  # UNATTENDED lane — the single path for every run with no human at the keyboard: automation/cron/task
  # runs (UNATTENDED=1) AND warm chat sessions (RESIDENT=1). An INTERACTIVE, ATTACHABLE claude (NOT
  # `claude -p`), so a person can "take over" a live run by simply attaching — no kill, no resume, no lost
  # turn. Unattended, so --dangerously-skip-permissions (there's no one to answer a native prompt) — the
  # SAME PreToolUse gate hook still runs and still BLOCKS risky Bash for inbox approval under the flag, so
  # Bash stays governed; the flag only removes prompts claude can't ask.
  #
  # Teardown is SERVER-driven, not by the process exiting: when claude finishes a turn the Stop hook beacons
  # /api/turn-idle and the server closes an unattended run (kills this pane → tmux drops → the automations
  # pile-up guard releases, parity with the old `-p` exit) UNLESS a human has taken it over / is watching /
  # it's blocked on a person. A RESIDENT (chat) run instead stays warm for send-keys follow-ups until the
  # idle reaper. Seeded with $TASK; RESUME=1 continues a prior transcript (chat thread continuity).
  export CLAUDE_CODE_NO_FLICKER=1
  export CLAUDE_CODE_DISABLE_MOUSE_CLICKS=1
  RES_ARGS=(--dangerously-skip-permissions "${COMMON_ARGS[@]}")
  if [ "${RESIDENT:-}" = "1" ]; then
    dim "resident warm chat session — unattended (gate hook still governs); kept warm for fast follow-ups"
  else
    dim "unattended run — attachable TUI (gate hook still governs); take it over anytime. Closes at turn-end."
  fi
  echo
  if [ "${RESUME:-}" = "1" ] && [ -n "${CLAUDE_SESSION_ID:-}" ]; then
    notify_resumed
    if [ -n "${RESUMED_FROM_ENV:-}" ]; then
      # Browser reattach: resume the conversation WITHOUT re-seeding $TASK (it's the original prompt,
      # already in the transcript) — the human just wants to land back in the live TUI. The fallback still
      # seeds so a lost transcript gets a prompt, mirroring the interactive lane below.
      claude --resume "$CLAUDE_SESSION_ID" "${RES_ARGS[@]}" \
        || claude --session-id "$CLAUDE_SESSION_ID" "${RES_ARGS[@]}" ${TASK:+"$TASK"}
    else
      # Server-driven follow-up (reviveResident/chatSend): $TASK is a genuinely NEW message → seed it.
      claude --resume "$CLAUDE_SESSION_ID" "${RES_ARGS[@]}" ${TASK:+"$TASK"} \
        || claude --session-id "$CLAUDE_SESSION_ID" "${RES_ARGS[@]}" ${TASK:+"$TASK"}
    fi
  elif [ -n "${CLAUDE_SESSION_ID:-}" ]; then
    claude --session-id "$CLAUDE_SESSION_ID" "${RES_ARGS[@]}" "$TASK"
  else
    claude "${RES_ARGS[@]}" "$TASK"
  fi
  notify_ended
  exit 0
fi

# INTERACTIVE lane only (the unattended/resident branch above already exited). Add the permission mode
# here — NOT in COMMON_ARGS — so it never touches the unattended `--dangerously-skip-permissions` run.
# Defaults to `auto` if the env is unset (e.g. resuming a session launched before this knob existed).
COMMON_ARGS+=(--permission-mode "${CLAUDE_PERMISSION_MODE:-auto}")
dim "permission mode: ${CLAUDE_PERMISSION_MODE:-auto} (gate hook still governs every side effect)"

# Fullscreen rendering for the TUI. Inside tmux, claude's normal renderer degrades — the scrollbar
# vanishes and the mouse wheel scrolls the input history instead of the conversation. Fullscreen mode
# draws to the alternate screen and restores proper scroll + selection in the browser terminal.
# Harmless in the headless lane above (no TUI), so exporting it here in the interactive path keeps it
# scoped to the sessions that actually render a TUI.
export CLAUDE_CODE_NO_FLICKER=1

# Clipboard: copy has to go THROUGH ttyd's xterm.js, and this ttyd (1.7.7) copies ONLY off its own
# `onSelectionChange` (it runs document.execCommand("copy") on the xterm.js selection). It registers
# NO OSC 52 handler, so claude's own copy-on-select escape is silently dropped — letting claude capture
# the mouse means xterm.js never gets a selection and nothing reaches the browser clipboard at all.
# So we must hand selection to xterm.js. DISABLE_MOUSE_CLICKS (not full DISABLE_MOUSE) keeps claude's
# WHEEL capture — so in-app scroll still works — while releasing click/drag to the terminal. But while
# mouse events are active xterm.js disables its selection service, and the ONLY way to override that is
# its `shouldForceSelection` modifier: on macOS that's OPTION held during the drag, and ONLY when the
# xterm option `macOptionClickForcesSelection` is on (Shift is the non-Mac modifier — it does nothing on
# a Mac). ttyd doesn't set that option by default, so we pass it via `-t macOptionClickForcesSelection`
# in launchTtyd (src/tenant-registry.ts). Net: in-app scroll works, and OPTION+drag selects in xterm.js,
# which ttyd copies to the user's machine (✂ overlay). For the copy to actually land the terminal iframe
# must carry `allow="clipboard-write"` (web/src/App.tsx) or the browser blocks execCommand in the frame.
export CLAUDE_CODE_DISABLE_MOUSE_CLICKS=1

# Interactive session in this folder, governed by the local hook. We pin claude to a session id
# WE chose (CLAUDE_SESSION_ID) so a stopped session can later be resumed in-place by that id.
# NOTE: do NOT `exec` claude. When claude exits we fall back to a live shell so the tmux session
# stays alive — otherwise the pane dies and ttyd would loop showing "Reconnecting".
if [ "${RESUME:-}" = "1" ] && [ -n "${CLAUDE_SESSION_ID:-}" ]; then
  # Reconnect to a conversation that already exists. Whether $TASK is re-seeded turns on WHO asked,
  # which is exactly what RESUMED_FROM_ENV distinguishes (the unattended lane above makes the same
  # split — keep the two in step):
  #   - RESUMED_FROM_ENV — a BROWSER REATTACH (attach.sh re-launched us off the persisted env). $TASK is
  #     the ORIGINAL prompt, already in the transcript; re-seeding it would re-run the whole run. Open
  #     the TUI and stop.
  #   - otherwise — the SERVER launched this run and $TASK is a genuinely NEW prompt (a task re-dispatch
  #     with mode:interactive, whose prompt is "you are RESUMING … continue and finish"). Dropping it
  #     opened the TUI on the old transcript with an empty composer: no turn ever started, no
  #     UserPromptSubmit, no Stop — so the row kept the `busy_since` stamped at launch and the console
  #     read "working" on a session that would never do anything (2026-08-17, fleet-janitor).
  # If resume fails (e.g. claude never persisted a turn before it was stopped), fall back to a fresh
  # session under the same id, seeded either way — a lost transcript needs a prompt.
  # RESUME is checked BEFORE FORK_FROM on purpose: a forked session persists FORK_FROM in its launch
  # env, but a later reattach must resume THIS branch in place (RESUME=1), never re-fork the parent.
  notify_resumed
  dim "resuming claude session $CLAUDE_SESSION_ID …"
  echo
  if [ -n "${RESUMED_FROM_ENV:-}" ]; then
    claude --resume "$CLAUDE_SESSION_ID" "${COMMON_ARGS[@]}" \
      || claude --session-id "$CLAUDE_SESSION_ID" "${COMMON_ARGS[@]}" ${TASK:+"$TASK"}
  else
    claude --resume "$CLAUDE_SESSION_ID" "${COMMON_ARGS[@]}" ${TASK:+"$TASK"} \
      || claude --session-id "$CLAUDE_SESSION_ID" "${COMMON_ARGS[@]}" ${TASK:+"$TASK"}
  fi
elif [ -n "${FORK_FROM:-}" ] && [ -n "${CLAUDE_SESSION_ID:-}" ]; then
  # FORK (first launch only): branch a NEW conversation ($CLAUDE_SESSION_ID) off an existing one
  # ($FORK_FROM). `--fork-session` copies the parent's history into OUR chosen new id and leaves the
  # parent transcript untouched, so both diverge independently. Seeded with $TASK — the follow-up
  # instruction that kicks off the branch (may be empty → just opens the forked conversation). A later
  # reconnect sets RESUME=1 (handled above), so the fork happens exactly once. If the fork fails (e.g.
  # the parent transcript is gone), fall back to a fresh session under the new id seeded with $TASK.
  dim "forking claude session $FORK_FROM → $CLAUDE_SESSION_ID …"
  echo
  claude --resume "$FORK_FROM" --fork-session --session-id "$CLAUDE_SESSION_ID" "${COMMON_ARGS[@]}" ${TASK:+"$TASK"} \
    || claude --session-id "$CLAUDE_SESSION_ID" "${COMMON_ARGS[@]}" "$TASK"
elif [ -n "${CLAUDE_SESSION_ID:-}" ]; then
  claude --session-id "$CLAUDE_SESSION_ID" "${COMMON_ARGS[@]}" "$TASK"
else
  claude "${COMMON_ARGS[@]}" "$TASK"
fi
notify_ended

# SECURITY: do NOT drop to a raw shell when claude exits. A tmux shell is NOT Seatbelt-sandboxed and
# has NO PreToolUse gate hook, so `exec bash` here would hand whoever is attached full, ungoverned
# access as the app user — reading ~/.ssh, the workspace DB, every tenant's data, the network — a
# complete bypass of BOTH the sandbox and the approval gate. (On Linux the uid-isolation path confines
# even a fallback shell; this is the macOS local-mode equivalent.) Keep the pane alive — so ttyd doesn't
# loop "Reconnecting" — with a no-shell holding prompt that can ONLY re-open claude (resume) or close.
echo
while true; do
  dim "claude session ended — press [r] to resume, [q] to close the tab."
  key=""
  IFS= read -rsn1 key || { [ $? -eq 1 ] && exit 0; sleep 2; continue; }   # 1 = EOF = the pane is gone (a detached pane blocks); exit, or this shell outlives it
  case "$key" in
    r|R)
      # Same preparation as a fresh resume: [r] reopens the conversation under whatever dir we hold, and
      # without this a transcript that was moved or left empty is never staged, so [r] fails forever.
      [ -n "${CLAUDE_SESSION_ID:-}" ] && prepare_resume
      notify_resumed
      claude --resume "${CLAUDE_SESSION_ID:-}" "${COMMON_ARGS[@]}" \
        || claude --session-id "${CLAUDE_SESSION_ID:-}" "${COMMON_ARGS[@]}" "$TASK"
      notify_ended
      ;;
    q|Q) exit 0 ;;
    *) : ;;   # ignore any other key — never spawn a shell
  esac
done
