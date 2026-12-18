# Adding (or upgrading) a coding runtime

A **runtime** is an agent CLI that Agentric launches in a tmux pane and governs: today `claude-code`,
`codex`, `opencode` and `antigravity`. This page is the playbook for adding a fifth, and the checklist
to re-run when an existing CLI is upgraded. It collects what the first four taught us, mostly by
breaking in production. The per-runtime pages hold the detail:
[`codex-runtime.md`](codex-runtime.md), [`opencode-runtime.md`](opencode-runtime.md),
[`antigravity-runtime.md`](antigravity-runtime.md).

**Keep this page current.** When a runtime teaches you something new (a trap, a prompt that hangs, a
process that won't die), fix it in code, then add the rule here and a line to the
[incident log](#incident-log) in the same PR. The next harness should not have to learn it again.

## The pieces

| Piece | Where | What it is |
|---|---|---|
| Spec | `CODING_RUNTIMES` in `src/types.ts` | binary, install argv, launcher, gate artifact, credential env, capabilities |
| Launcher | `terminal/<id>-launch.sh` | generates the per-session config, wires the gate, starts/resumes the CLI, holds the pane after exit |
| Gate | `terminal/gate-hook.sh`, or an adapter/plugin | turns each tool call into a `POST /api/gate` decision |
| Revive | `terminal/attach.sh` | re-launches a stopped session when its terminal is reopened |
| Janitor | `src/edge/process-janitor.ts` | kills the CLI if it outlives its pane |
| Transcript | e.g. `src/edge/codex-transcript.ts` | cost, engaged time, the console's conversation view |
| Docs + tests | `docs/<id>-runtime.md`, `scripts/<id>-*-test.cjs` | the map of what differs, and the falsifiers |

Code never compares runtime ids. It probes the spec: `runtimeSupports(runtime, cap)` and
`isCodingRuntime(runtime)`. A new runtime that declares its capabilities honestly is picked up by every
caller without touching them.

## 1. Hold the invariant: every effect through the gate

Find the CLI's pre-execution extension point and pick the shape that fits:

| The CLI has… | Do this | Example |
|---|---|---|
| A PreToolUse command hook with Claude-shaped input | Point it at the shared `gate-hook.sh`; `$AOS_RUNTIME` picks the routing table | codex |
| A command hook with its own wire format | Write an **adapter** that translates to/from the shared hook; never a second gate | antigravity |
| No command hook, only a plugin API | A **second implementation** of the `/api/gate` contract, pinned by a test | opencode |
| Nothing pre-execution | Don't ship it | |

Rules, each learned the hard way:

- **Get tool names empirically, not from the docs.** Codex's internal protocol says `shell`; its hook
  receives `Bash`. A routing table keyed on the documented name matched nothing and every command fell
  through the allow arm ungoverned. Log what the hook actually receives before writing the table.
- **Decide the unknown-tool default per CLI.** Claude Code's table ends in "allow" because a new
  built-in is usually a read. agy ships ~100 tools, several reaching outside the session, so its
  adapter denies anything unknown. Choose deny unless the CLI's tool set is small and stable.
- **Route by argument shape before name** where you can (a call with a command line is a shell call,
  whatever it's called). A renamed tool then still lands in the right lane.
- **The gate must fail closed when it isn't loaded.** opencode silently ignores a `.mjs` plugin, and
  `--pure` disables plugins outright. Its config writes every permission as `ask` and the plugin relaxes
  it, so a gate that didn't load blocks instead of allowing. Ask: "if my hook file vanished, would the
  agent run ungoverned?" The answer must be no.
- **Check whether the agent can switch the gate off.** agy hot-reloads `hooks.json`, and a workspace
  file can disable the global hook. Every path that can disable the gate goes in the refused-write list
  (adapter and engine, all runtimes).
- **Sub-agents must reach the hook too**, under some id you can attribute. If that isn't verified,
  disable sub-agents (opencode does, see opencode#6396).
- **Never fall back to a raw shell.** When the CLI exits, the launcher holds the pane with a prompt
  that can only resume or close. A shell in the pane has no gate.

## 2. Switch off every approval layer the CLI has (all of them)

Agentric is the only authority. The CLI's own prompts have nobody to answer them, and on an unattended
run they either hang the session or fail the call. Claude uses `--dangerously-skip-permissions`, codex
`approval_policy = "never"`, agy `--dangerously-skip-permissions` + a pinned `agentMode`.

**There can be more than one layer.** Codex 0.177 added a per-MCP-server approval mode
(`default_tools_approval_mode`) whose default asks before any tool not annotated `readOnlyHint`. Under
`approval_policy = "never"` that ask cannot happen, so the call fails: *"MCP tool call requires
approval, but approval policy is never"*. Every Agentric write (`task_update`, `report`, `publish`,
`remember`, …) and every connector write failed while reads worked. The fix is
`default_tools_approval_mode = "approve"` on every server.

> **Symptom to recognise: reads work, writes fail.** That pattern means a CLI approval layer keyed on
> tool annotations, not our gate. Our gate's decisions are audited (`gate.decision`); a CLI-side refusal
> never reaches the server, so the audit log is silent.

Before shipping, and after every CLI upgrade, confirm that switching off the CLI's prompts did not
switch off our gate: the hook must still fire for shell, file writes and `mcp__*`.

## 3. Pre-empt every prompt that would hang an unattended run

The unattended lane is an attachable interactive TUI, so any startup dialog parks the run forever while
the pane looks alive. Each one we've hit:

| Prompt | Runtime | Pre-emption |
|---|---|---|
| Folder trust | claude-code | seed `hasTrustDialogAccepted` in `~/.claude.json` under the **real** path (symlinked homes miss it) |
| Folder trust | codex | `[projects."<agent dir>"] trust_level = "trusted"` |
| Hook trust | codex | compute the hook's trust hash and write it into the config (`--dangerously-bypass-hook-trust` is ignored by the TUI) |
| Update available | codex | `check_for_update_on_startup = false` (it also swallowed the first keystroke) |
| Login picker | all | pre-flight the credential and refuse to launch with a message, rather than open the CLI |
| Workspace trust | antigravity | config lives in the global `~/.gemini`, keyed off inherited env, because workspace hooks don't load in an untrusted folder |

Test it by launching unattended with no human attached and reading the pane with `tmux capture-pane`.

## 4. Session identity, resume and revive

- **Know the transcript id.** Pin it at launch if the CLI accepts one (`claude --session-id`). If it
  mints its own (codex), capture it from disk and `POST /api/runtime-session`. It is stored in
  `term_sessions.claude_session_id` whatever the runtime.
- **Support `RESUME=1` + `ENV_FILE`.** The server persists every launch env as
  `<connectors>/session-<id>.env`. A launcher must source it when `RESUME=1` and resume the same
  conversation.
- **The env file must carry `AOS_RUNTIME`.** `attach.sh` reads it to pick the launcher when a stopped
  session's terminal is reopened. It used to hardcode `claude-launch.sh`, so a stopped Codex session
  came back as Claude Code in the Codex agent's folder. Add the new id to the `case` in `attach.sh` and
  to `scripts/attach-runtime-launcher-test.cjs`.
- **Make sure the old process is gone before resuming** (see section 5). Two CLIs on one transcript
  write over each other.

## 5. Process lifecycle: assume the CLI outlives its pane

Killing a tmux pane sends SIGHUP. `claude`, `agy` and `codex` have all been seen running on afterwards,
reparented and unreachable: no attach, no gate prompt, no resume. One `claude` ran 70 days and grew to
23 GB. A pane-less codex kept holding its conversation until a resume started a second one.

- **Put the session id in argv, first.** The process janitor recognises a pane-less agent from `ps`
  alone, and nothing in a plain CLI argv names the session. Use a real flag or config key that already
  carries a per-session path, so restating it changes nothing:
  - claude: `--mcp-config <connectors>/session-<id>.mcp.json`
  - agy: a leading `--log-file <connectors>/session-<id>.agy.log`
  - codex: a leading `-c sqlite_home="<connectors>/session-<id>.codex"` (its default is `$CODEX_HOME`)

  Leading, because `ps` truncates long argv (a task prompt after it would push it out).
- **Teach the janitor the pattern.** Add the regex to `parseProcessTable` in
  `src/edge/process-janitor.ts` (the `claude` kind covers every agent CLI), and a row to
  `scripts/process-janitor-test.cjs` including a hand-run CLI that must NOT match. The janitor only kills
  when the owning tenant says the pane is dead, after two sweeps and a 10-minute grace.
- **The launcher's holding loop exits when the pane is gone.** `read` returns 1 (EOF) on a dead pty;
  a detached pane blocks instead (verified). So every holding loop is
  `IFS= read -rsn1 key || { [ $? -eq 1 ] && exit 0; sleep 2; continue; }`. Without that the launcher
  shell outlives the pane too.
- **A box-owner login flow can leave a process behind as well.** `boxLogin.args` lets you put the
  scratch HOME in argv so it can be found and killed.

## 6. Generated config and the per-session home

- **Give each session its own config home** (codex: `$CODEX_HOME = <connectors>/session-<id>.codex`)
  and regenerate the config on every launch, so paths are always right after a box move.
- **Translate the session's MCP JSON** into the CLI's format. Raise the MCP startup timeout (a cold
  `node` start under load flakes on defaults, and a dropped `agentos` server silently removes every OS
  tool).
- **Share what must be shared** (codex's MCP OAuth store, the credential file) by symlinking it from the
  real home, or every run starts logged out of remote connectors.
- **Probe a new config key before relying on it.** Unknown keys are ignored by today's codex, but an
  older CLI might refuse the whole file. `codex-launch.sh` parses the generated config with
  `codex mcp list` and drops the key if that fails.
- **Never write a key you haven't seen the CLI read.** `[features] codex_hooks = true` was written for
  months; no such key exists, so it did nothing.

## 7. Credentials

Declare `credentialEnv` (config-dir var, API-key var, the credential file that must exist) and
`liveCredentialKinds` (which account kinds actually authenticate **in the TUI**: `claude` ignores its
OAuth-token env var outside print mode). The launch and resume paths both pre-flight the credential and
refuse with a reason instead of opening a login picker. `guidedLogin` / `boxLogin` only once the flow
has been walked end to end.

## 8. Context the agent sees

Only claude-code auto-loads `CLAUDE.md`. Every other launcher composes the agent's persona and the
Company context into `AGENTS.md`. Skills and sub-agents are materialised into `customizationDir` when
the runtime declares `nativeSkills` / `nativeSubagents`.

## 9. Declare capabilities honestly

Set every flag in `capabilities` (`resume`, `fork`, `attachableUnattended`, `residentChat`,
`transcript`, `mcpGate`, `fileWriteGate`, `steerOnAllow`, …) to what you have **verified**, and list what
degrades in the runtime's doc. Under `AOS_UID_ISOLATION` a runtime the isolated launcher can't wire must
be refused, never launched without its gate.

## 10. Before calling it done

Run each of these against the real CLI, not a mock. Write the version you verified against into the
runtime doc.

1. **Shell, file write and an `mcp__*` call each reach `/api/gate`**, and a deny blocks.
2. **An Agentric write tool works unattended**: `task_update`, `report`, `publish`. Read the result back.
   Reads working proves nothing (section 2).
3. **A connector write works** (a non-read-only Composio tool).
4. **No prompt on an unattended launch**: capture the pane, it should be working, not asking.
5. **Stop the session, reopen its terminal**: it resumes the same conversation on the same runtime.
6. **Kill the pane, wait two janitor sweeps**: no CLI process for that session is left
   (`pgrep -fl session-<id>`), and `orphan.reaped` was audited if one was.
7. **Approval round-trip**: an `ask`-level action raises an inbox card and resumes when approved.
8. **`npm run test:governance`** with the new runtime's tests added to `test:governance:run`.

## Re-verifying after a CLI upgrade

Pin the CLI version where you can and re-run section 10 on every bump. In particular:

- diff the tool names the hook receives against the routing table;
- `strings` the binary (or read the changelog) for new approval or permission settings, then run
  check 2;
- check that the session flag from section 5 is still in argv and still parsed;
- for codex, re-derive the hook trust hash (it is version-coupled; see `codex-runtime.md`).

## Incident log

| Date | Runtime | What happened | Rule it produced |
|---|---|---|---|
| (early) | codex | Routing table keyed on `shell`; hook received `Bash`; every command ungoverned | §1 tool names empirically |
| (early) | codex | `[features] codex_hooks = true` written for months; key doesn't exist | §6 never write an unread key |
| 2026-07-15 | claude-code | Folder-trust seed failed under a read-only home; every run parked on the dialog | §3 |
| 2026-11-19 | claude-code | Stopped session's `claude` ran 70 days pane-less, 23 GB | §5 janitor + session in argv |
| 2026-11-28 | antigravity | `agy` outlives its pane; workspace hooks.json can disable the global gate | §1, §5 |
| 2026-12-18 | codex | 0.177 per-MCP-server approval mode: all writes failed, reads worked | §2 every approval layer |
| 2026-12-18 | all | `attach.sh` revived every stopped session with `claude-launch.sh` | §4 `AOS_RUNTIME` in the env file |
| 2026-12-18 | codex | Pane-less codex held the conversation; a resume would have run a second one | §5 |
