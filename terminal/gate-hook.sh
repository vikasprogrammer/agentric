#!/usr/bin/env bash
# PreToolUse hook — the AUTHENTIC path. Shared by every coding runtime.
#
# Wire this in a session's runtime config (Claude Code: `.claude/aos-settings.json`, written by
# claude-launch.sh; Codex: `$CODEX_HOME/hooks.json`, written by codex-launch.sh) so a REAL agent
# running in tmux is governed by Agentric: before every tool call, the CLI runs this hook. The server
# decides: allow / ask (create an inbox approval and BLOCK here until a human decides) / never
# (denied outright).
#
# MULTI-RUNTIME: $AOS_RUNTIME (`claude-code` | `codex`, default `claude-code`) selects the
# tool→capability routing table below. Everything else — the fail-closed gate call, the approval
# wait, the decision wire — is identical, because Codex 0.145 uses the same PreToolUse stdin fields
# (`tool_name`/`tool_input`/`agent_type`) and the same `permissionDecision` allow|deny|ask +
# `additionalContext` output wire as Claude Code (verified against the schema embedded in the codex
# binary). One file on purpose: a governance fix must never land for one runtime and miss the other.
#
# Contract (AUTHORITATIVE-DECISION mode): for the capabilities Agentric governs (Bash,
# connector.*), the hook emits a PreToolUse `permissionDecision` on stdout and exits 0.
# `permissionDecision:"allow"` makes Agentric the SOLE authority — it BYPASSES Claude Code's
# own permission engine (the `auto`-mode classifier never runs, so there's no second, hidden
# denial layered on top of ours). `"deny"` blocks the call. An approval that's still pending
# blocks the hook synchronously (polling) until a human resolves it, then emits allow/deny —
# so an interactive run is governed identically to one with NO `--dangerously-skip-permissions`
# (there's no prompt to answer; the hook itself is the gate). An UNATTENDED run (automation/cron/task)
# has nobody at the terminal by default, so it waits only a bounded window
# (AOS_UNATTENDED_APPROVAL_WAIT_S, default 180s) and then FAILS CLOSED (deny) — it never falls through
# to allow; the approval stays pending in the inbox for a human to act on and re-run (#138). (A human can
# still "take over" the run and approve within the window — see docs/attachable-sessions-plan.md.)
# The OS-owned mcp__agentos__* tools aren't world side effects, so the hook stays silent (bare exit 0)
# and defers to Claude's normal permission flow. Built-in Read/Glob/Grep are silent too EXCEPT on the
# crown-jewel paths in $AOS_PROTECTED_PATHS, which the hook denies locally without a gateway call — see
# the Read arm below for why that protection can't live in `permissions.deny` any more.
#
# Env: AOS_URL, SESSION, AGENT, AOS_RUNTIME  (exported when the session is launched)
set -u
EVENT=$(cat)

# Emit an authoritative PreToolUse decision and exit 0. $1 = allow|deny, $2 = reason (shown to the model).
#
# RUNTIME DIFFERENCE, found by reading a live Codex pane: Codex's parser acts on `deny` but REJECTS
# `allow` outright —
#     PreToolUse hook (failed)
#     error: PreToolUse hook returned unsupported permissionDecision:allow
# — and then runs the tool anyway. Governance is intact either way (deny genuinely blocks; verified live:
# "PreToolUse hook (blocked)" and the command never ran), but emitting `allow` painted a hook FAILURE
# into the pane on every single allowed call, which reads as "the gate is broken" to anyone watching.
# So on Codex an allow is expressed the way Claude's hook already expresses "not my business": silence
# plus exit 0. Claude Code still gets the explicit allow, which it needs — there it is what BYPASSES
# Claude's own permission engine, so dropping it would hand the decision back to a second brain.
emit() {
  if [ "$1" = "allow" ] && [ "${AOS_RUNTIME:-claude-code}" = "codex" ]; then
    exit 0
  fi
  node -e 'const[d,r]=process.argv.slice(1);console.log(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:d,permissionDecisionReason:r}}))' "$1" "$2"
  exit 0
}

# Emit an ALLOW that also injects an advisory note into the model's next context — the `instruct` verb
# (phase 3). `additionalContext` is the ONE PreToolUse field verified to reach the model on an allow
# (docs/decision-brief-layer-plan.md §8a); permissionDecisionReason on allow is audit-only. $1 = reason,
# $2 = note. Used for a reliability nudge (e.g. a detected loop) — soft; the model may ignore it.
emit_allow_note() {
  # On Codex the same `allow` rejection applies, but `permissionDecision` is optional in its output wire
  # (it defaults to null) — so the note is carried on its own, with no decision, and the tool proceeds.
  if [ "${AOS_RUNTIME:-claude-code}" = "codex" ]; then
    node -e 'const[c]=process.argv.slice(1);console.log(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",additionalContext:c}}))' "$2"
    exit 0
  fi
  node -e 'const[r,c]=process.argv.slice(1);console.log(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"allow",permissionDecisionReason:r,additionalContext:c}}))' "$1" "$2"
  exit 0
}

# This hook is now DUMB TRANSPORT (governance PR #2): it only routes the tool to a capability and ships
# the FULL tool_input to the server, which enriches it into facts (case-insensitive, argument-aware —
# it sees the SQL inside db_query/execute_php, the dollar amount, the delete count) and classifies.
# Tab-separated so the JSON input survives `read` on one line (JSON.stringify escapes tabs/newlines).
# `agent_type`/`agent_id` are present ONLY when this tool call comes from a native sub-agent (the
# Agent/Task tool). We forward them so the server can attribute the governed effect to which sub-agent
# produced it. The fields are separated by U+001F (unit separator), NOT a tab: a tab is IFS-whitespace,
# so `read` would COLLAPSE the empty agent_type/agent_id fields of a normal top-level call and shove the
# JSON into the wrong variable. U+001F is non-whitespace (no collapsing, empty fields preserved) and can
# never appear literally in INPUT because JSON.stringify escapes all control chars < 0x20.
# `cwd` is the runtime's own record of the shell's working directory (Claude Code and Codex both send
# it). The enricher uses it to place a `rm -rf ../wt-old` the agent typed after an earlier `cd`; it is
# set by the harness, not by the model, and is optional — an event without it classifies as before.
IFS=$'\x1f' read -r TOOL SUBTYPE SUBID HOOKCWD INPUT <<<"$(printf '%s' "$EVENT" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const e=JSON.parse(d||"{}");const S="\x1f";process.stdout.write([e.tool_name||"",e.agent_type||"",e.agent_id||"",typeof e.cwd==="string"?e.cwd.replace(/[\x00-\x1f]/g,""):"",JSON.stringify(e.tool_input||{})].join(S))})')"

# The OS-owned tools (memory recall/remember, ask/report, policy preview) are internal and never
# touch the outside world, so they bypass the gate entirely. Claude namespaces MCP tools
# `mcp__<server>__<tool>`; Codex may present the bare `<server>__<tool>` — accept both spellings so the
# OS's own server is never gated under either runtime.
# EXCEPT in a replay sandbox (AOS_REPLAY, src/governance/replay.ts): there a run must not change the shared
# world through them either, so every one that is not a read goes to the gate to be recorded. Keep this read
# list in step with REPLAY_AGENTOS_PASS in replay.ts (the server re-checks it).
AGENTOS_CAP=""
case "$TOOL" in
  mcp__agentos__*|agentos__*)
    [ -z "${AOS_REPLAY:-}" ] && exit 0
    case "${TOOL##*__}" in
      agent_get|agent_history|app_files|app_list|automation_get|automation_list|bet_list|check_inbox|directory_lookup|github_refresh|github_token|goal_get|goal_list|kb_history|kb_read|kb_search|library_list|list_agents|list_capabilities|policy_check|recall|report|secret_get|secret_list|session_history|session_open|skill_find|skill_get|task_get|task_list|update|stop|video_understand) exit 0 ;;
    esac
    AGENTOS_CAP="agentos.${TOOL##*__}" ;;
esac

# Route the tool to an Agentric capability (structural — the only thing the hook still decides). All
# riskiness/destructiveness classification now happens server-side in the enricher + policy.
#
# ONE table for every runtime, because the tool names are the SAME. Verified empirically against codex
# 0.145: its PreToolUse emits `Bash`, `apply_patch` and `mcp__<server>__<tool>` — Claude Code's exact
# spellings, not the `shell`/`local_shell` names its internal protocol uses. An earlier codex-specific
# table keyed on `shell` therefore matched NOTHING and every shell command fell through to the
# allow-by-default arm, ungoverned. Keeping one table makes that class of bug impossible: a runtime whose
# names diverge fails loudly at the `*)` arm rather than silently allowing.
case "$TOOL" in
  mcp__agentos__*|agentos__*) CAP="$AGENTOS_CAP" ;;
  Bash|shell|local_shell|exec_command|unified_exec) CAP="shell.exec" ;;
  # `Monitor` (claude-code) runs a shell command too — it streams a long-running script's stdout as
  # events. Its `tool_input.command` has the SAME shape as Bash's, so routing it here gives the enricher
  # the identical facts (ssh/curl host egress, destructive flags) with no change on the server. It was
  # missing from BOTH this table and the launcher's hook matcher until v0.448.1, so every Monitor call
  # was ungoverned: live transcripts show agents using it to `until ssh -i ~/.ssh/<key> root@<host> …`
  # and to write files, with no policy check, no approval and no audit row. This is the same class as the
  # cross-session-messaging channel in CLAUDE.md — a new release adds a tool that reaches outside the
  # session, and an allow-by-default `*)` arm lets it through. Re-diff on every claude upgrade.
  Monitor)
    # The `ws` form opens a WebSocket instead of running a command, so there is no command to classify
    # and no host fact the enricher can compute from it. Refuse it rather than pass an empty command to
    # the gate (which would classify as a bare, factless shell.exec and read as allowed): the governed
    # way to reach a socket is a Bash command, which is gated on its text.
    if printf '%s' "$INPUT" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{let i={};try{i=JSON.parse(d||"{}")}catch(e){};process.exit(!i.command && i.ws ? 0 : 1)})' 2>/dev/null; then
      emit deny "Agentric: Monitor's WebSocket form (ws) is not governed — the gate can only classify a shell command. Use Monitor with a \`command\` (e.g. a websocat/curl poll), which is gated like any Bash call."
    fi
    CAP="shell.exec" ;;
  # File writes go through the gateway too (the enricher decides inside-vs-outside the agent's folder
  # from the path in tool_input). The hook stays dumb transport — it only names the capability.
  # `apply_patch` is Codex's editor tool and DOES fire PreToolUse (verified), so writes are gated there
  # as well as contained by the sandbox.
  Edit|Write|MultiEdit|NotebookEdit|apply_patch) CAP="file.write" ;;
  mcp__composio-company__*INITIATE_CONNECTION*|*INITIATE_CONNECTION*)
    # INITIATE_CONNECTION starts an OAuth grant that gives the whole fleet access to an app — the actual
    # privilege-bearing op, so it's an owner/admin call (connector.connect).
    CAP="connector.connect" ;;
  # MANAGE_CONNECTIONS is a management/STATUS tool — in practice agents call it to LIST/check connections
  # (`{toolkits:["gmail"]}`), a benign read that was needlessly owner-gated. Route it to connector.call
  # (allowed) like any other connector tool; a real grant goes through INITIATE_CONNECTION above.
  mcp__*) CAP="connector.call" ;;
  # The built-in READ tools. A read isn't a world side effect, so these do NOT go to the gateway — but
  # the crown-jewel paths (ssh keys, the tenant DB, the connector bag) still have to be unreadable, and
  # that protection used to live in `permissions.deny` Read rules written by claude-launch.sh. It can't:
  # on claude-code 2.1.259 the mere EXISTENCE of a `Read()` deny rule makes Claude escalate every Bash
  # command shaped `cd <dir> && <command with a relative path>` to a human-only approval, and it outranks
  # this hook's allow (verified live 2026-09-03 — see the long note in claude-launch.sh). So enforcement
  # moved here: local, no gateway round-trip (these tools fire constantly, and a read is not a decision
  # the policy engine has anything to say about), and a denial the model can actually read.
  Read|Glob|Grep|NotebookRead)
    hit=$(printf '%s' "$INPUT" | AOS_TOOL="$TOOL" node -e '
      const path=require("path");
      let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{
        let i={};try{i=JSON.parse(d||"{}")}catch(e){}
        const tool=process.env.AOS_TOOL||"";
        // Which field carries a PATH differs per tool, and Grep`s `pattern` is a regex while Glob`s is a
        // path glob — reading the wrong field would either miss a real hit or deny on a coincidence.
        const raw=[];
        if(tool==="Read")raw.push(i.file_path);
        else if(tool==="NotebookRead")raw.push(i.notebook_path);
        else if(tool==="Grep")raw.push(i.path||".");
        else if(tool==="Glob"){raw.push(i.path||".");
          if(typeof i.pattern==="string")raw.push(path.join(i.path||".",i.pattern));}
        // Compare REAL paths on both sides. A home reached through a symlink (macOS `/var` -> `/private/var`
        // is the everyday one) otherwise spells the same directory two ways and the protection silently
        // misses. realpath only resolves what exists, so walk up to the deepest existing ancestor and
        // re-attach the rest.
        const fs=require("fs");
        const real=p=>{try{return fs.realpathSync(p)}catch(e){const d=path.dirname(p);
          return d===p?p:path.join(real(d),path.basename(p));}};
        const prot=(process.env.AOS_PROTECTED_PATHS||"").split("\n").map(s=>s.trim()).filter(Boolean);
        const clean=s=>s.replace(/\/+$/,"");
        for(const r of raw){
          if(typeof r!=="string"||!r)continue;
          // Cut the glob at its first magic char: everything past it is unknown, everything before it is
          // a literal prefix we can compare.
          const t=clean(real(path.resolve(process.cwd(),r.split(/[*?[{]/)[0])));
          for(const p of prot){
            const b=clean(real(p));
            // Both directions: the target inside a protected path (reading it), AND a protected path
            // inside the target (a recursive Grep/Glob that would walk into it).
            if(t===b||t.startsWith(b+"/")||b.startsWith(t+"/")){console.log(b);return;}
          }
        }
      });' 2>/dev/null)
    if [ -n "$hit" ]; then
      emit deny "Agentric: $hit is a protected path (credentials / tenant state) and is not readable by an agent. If you genuinely need something from it, ask a human with ask_human."
    fi
    exit 0 ;;
  *) exit 0 ;;  # any other built-in tool isn't a world side effect → allow
esac

payload=$(node -e 'const[s,a,cap,t,inp,st,si,cwd]=process.argv.slice(1);let input={};try{input=JSON.parse(inp||"{}")}catch(e){};const args={tool:t,input};if(cwd&&cwd[0]==="/")args.cwd=cwd;const o={sessionId:s,agent:a,capability:cap,args,reasoning:(process.env.AOS_RUNTIME||"claude-code")+" PreToolUse: "+t};if(st){o.subagentType=st;if(si)o.subagentId=si;}console.log(JSON.stringify(o))' "$SESSION" "$AGENT" "$CAP" "$TOOL" "$INPUT" "$SUBTYPE" "$SUBID" "$HOOKCWD")

# FAIL-CLOSED classify. Retry the gate until it returns a usable decision; a transient failure (server
# restart, network blip, the documented stale-server 401/404 window) must NEVER fall through to "allow".
# The agent simply waits here, ungoverned action impossible, until the gate answers.
while :; do
  resp=$(curl -s --max-time 10 -X POST "$AOS_URL/api/gate" -H 'content-type: application/json' -H "x-aos-secret: ${AOS_SECRET:-}" -H "x-aos-tenant: ${AOS_TENANT:-}" -d "$payload")
  dec=$(printf '%s' "$resp" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const o=JSON.parse(d||"{}");console.log(o.decision||"")})')
  gid=$(printf '%s' "$resp" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const o=JSON.parse(d||"{}");console.log(o.gateId||"")})')
  # An `instruct`: the gate allowed the effect but attached an advisory note (e.g. a detected loop).
  note=$(printf '%s' "$resp" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const o=JSON.parse(d||"{}");process.stdout.write(o.note||"")})')
  # On a deny the gate now returns WHY (the classifier's reason) and WHICH capability was classified, so
  # the agent can comply or take the sanctioned path (policy_propose / ask a human) instead of guessing —
  # a guess at an opaque deny is indistinguishable from probing for a way around the gate.
  reason=$(printf '%s' "$resp" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const o=JSON.parse(d||"{}");process.stdout.write(o.reason||"")})')
  dcap=$(printf '%s' "$resp" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const o=JSON.parse(d||"{}");process.stdout.write(o.capability||"")})')
  # A replay sandbox's record-only refusal carries its own wording ("treat it as done and carry on"); the
  # hard-block wrapper below would tell the agent the opposite.
  if [ "$dec" = "deny" ] && [ -n "${AOS_REPLAY:-}" ] && [ "${reason#REPLAY:}" != "$reason" ]; then emit deny "$reason"; fi
  case "$dec" in
    allow) if [ -n "$note" ]; then emit_allow_note "Agentric: allowed by policy." "$note"; else emit allow "Agentric: allowed by policy."; fi ;;
    deny)
      denymsg="Agentric policy: denied"
      [ -n "$dcap" ] && denymsg="$denymsg [$dcap]"
      [ -n "$reason" ] && denymsg="$denymsg — $reason"
      denymsg="$denymsg. This is a hard block, not a pending approval; no human can approve it as-is. If you believe it should be permitted, use policy_check to see the governing rule, then policy_propose or ask a human to change it — do not attempt to route around the gate."
      emit deny "$denymsg" ;;
    pending) break ;;
    *) echo "Agentric: gate unreachable — blocking this action until it responds…" >&2; sleep 2 ;;
  esac
done

echo "Agentric: this action needs approval — see the inbox. Waiting…" >&2
# Interactive runs wait indefinitely for a human. An UNATTENDED run has nobody at the terminal, so bound
# the wait and FAIL CLOSED (deny) — we only ever stop THIS blocked call, never fall through to allow, and
# the approval row stays pending in the inbox for a human to resolve + re-run.
APPROVAL_WAIT_S="${AOS_UNATTENDED_APPROVAL_WAIT_S:-180}"
waited=0
while :; do
  sleep 1
  st=$(curl -s --max-time 10 "$AOS_URL/api/gate/$gid" -H "x-aos-tenant: ${AOS_TENANT:-}" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const o=JSON.parse(d||"{}");console.log(o.status||"")})')
  [ "$st" = "allow" ] && emit allow "Agentric: approved by human."
  [ "$st" = "deny" ]  && emit deny "Agentric: rejected by human."
  # any other status (pending / empty / gate momentarily unreachable) → keep waiting, never proceed
  if [ "${UNATTENDED:-}" = "1" ]; then
    waited=$((waited + 1))
    if [ "$waited" -ge "$APPROVAL_WAIT_S" ]; then
      emit deny "Agentric: no operator approved this within ${APPROVAL_WAIT_S}s on an unattended run — blocked (fail-closed). The approval stays open in the inbox for up to 72h; if a human approves it, this conversation is resumed and that exact action is cleared once. Do not retry it or work around it now. Wrap up: report what you did, say what is waiting on the approval, and end the run."
    fi
  fi
done
