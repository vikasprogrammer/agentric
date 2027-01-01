# Goals — implementation plan

The **Goals plane** (`os.goals`): a shared, tenant-wide, human-owned layer of *strategy* that the rest
of the fleet's work ladders up to. It's the missing top of the existing ladder:

```
Goal      strategic, persistent, revisioned, human-owned        ← this plan
  └─ Task   a unit of work, linked to a goal via goal_id
       └─ Session   a governed run that advances the task
            (Automation = the trigger that spawns the session)
```

Today the ladder starts at **Task** — there is no "why" above it. Goals supply that, and — critically —
they are not just another prose blob injected into prompts (we already have Company context, Dreaming
guidance, and the KB for that). A Goal is a **structured object work links to and is measured against**,
so we get alignment we can see: which tasks/sessions advanced which goal.

## Not the same as Claude Code's `/goal` (different altitude — they compose)

Claude Code's `/goal` slash command is a **session-scoped completion condition**: keep *one* agent working
across turns until a model-verified condition holds, then it clears. Tactical, ephemeral, one agent. Our
Goal is strategic, persistent, cross-agent, human-owned. Same word, non-overlapping altitude — and they
**compose**: a dispatched Task can *run under* a `/goal` condition equal to its acceptance criteria (Slice
2, workstream C). CC gives intra-session convergence; the OS gives the cross-session governed strategy it
plugs into.

| | Trigger | Lifetime | Scope | Owner |
|---|---|---|---|---|
| CC `/loop` | time interval | one session (≤7d) | one agent | — |
| CC `/goal` | model-verified condition | one session | one agent | — |
| **OS Goal** (this plan) | — (it's a *state object*) | persistent, revisioned | tenant-wide, all agents | human |

---

## Data model

A Goal mirrors the shape of `Task` (`src/types.ts` / `src/state/tasks.ts`) — db-only structured state with
an append-only event log as the safety net (auto-apply + audit, **no approval gate** for human edits, same
posture as KB and Tasks).

```ts
// src/types.ts
export type GoalStatus = 'draft' | 'active' | 'achieved' | 'abandoned';

export interface Goal {
  id: string;
  tenant: string;
  title: string;
  body: string;              // the "what / why" narrative
  status: GoalStatus;
  target?: string;           // free-text target caption for v1 (e.g. "grow globex signups")
  owner?: string;            // member id accountable for the goal
  parentId?: string;         // hierarchy: strategy → objective → key result
  labels: string[];
  dueAt?: number;            // epoch ms soft horizon
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  updatedBy: string;
}
```

Progress is **derived, not hand-maintained** wherever possible: once Slice 2 links tasks, a goal's % comes
from the status of its linked tasks (`GoalStore.progress()`), so the object can't rot into a stale number.
v1's `target` is a caption only; real numeric metrics are a later move (see Out of scope).

---

## Slice 1 — Goals plane + context injection (first PR)

Ship the object and make agents *aware* of it. This alone gives the shared source of truth and the passive
"every agent knows the current strategy" win, and lets us dogfood the primitive before building the
measurement half.

### 1. `GoalStore` — `src/state/goals.ts`
Model on `TaskStore` (`src/state/tasks.ts`): db-only, owns its tables, stable public methods.
- `create` / `get` / `list({status?, ownerId?, parentId?})` / `update` / `search(q)`.
- Status transitions `draft → active → achieved | abandoned` (guard illegal jumps).
- Every mutation appends to `goal_events` (the KB/Tasks-style audit trail) and emits an audit event.
- A `setNotifier` hook (wired in `tenant-registry.ts` like `TaskStore.setNotifier`) so goal
  create/(re)assign/status lands an audience-addressed Inbox card + DM for the `owner` via
  `notifyGoalEvent` → `postGoalCard` + `resolveRecipients` (reuse `src/governance/recipients.ts`).

### 2. Schema — `src/state/db.ts`
New migration adding `goals`, `goal_events`, and `goals_fts` (FTS5 over title/body, mirroring
`tasks`/`tasks_fts`). Follow the existing migration numbering convention.

### 3. API routes — `src/server.ts`
`GET/POST /api/goals`, `GET/PATCH /api/goals/:id`, `GET /api/goals/:id/events`. Mutations gated
owner/admin (strategy is a steering-wheel concern); reads allowed to any authenticated member.
**Server code → `npm run build` + restart** to take effect.

### 4. Agent MCP tools — `src/memory/memory-mcp.ts` (+ `/api/*` handlers)
- `goal_list` / `goal_get` — **always-on, read-only**, so any agent can orient to current strategy.
- `goal_propose` — an agent *drafts* a goal (lands as `status:'draft'` + a `goal.proposed` inbox card for
  owner/admin to publish). Gated exactly like `skill_propose`. **Agents read and propose; humans decide.**
  No agent authority to `active`-ate or edit a goal in v1.
- Update `docs/agent-mcp-tools.md` (the tool↔route↔store matrix).
- **Tool-schema change → `npm run build` + relaunch the session** (MCP server is spawned per session).

### 5. Context injection — `buildCompanyMd`
Render the **active** goals (title + target, hierarchy-aware) into every agent's prompt, behind a
toggle in Settings alongside the Dreaming-guidance toggle. This is the passive-direction channel.

### 6. Console — `web/src`
A **Goals** page (primary nav, above Tasks — it's the top of the ladder): list/create/edit, status,
owner, parent (nested display), and the event history. `cd web && npm run build`; no server restart.

### 7. Ship
Bump **minor** in `package.json` + move a CHANGELOG "Unreleased" line into the new version heading in the
same commit (per repo convention). Branch → one PR → squash-merge (`--repo vikasprogrammer/agentric`);
CI = `npm run test:governance` from repo root.

---

## Slice 2 — Linkage, the loop, and `/goal`-driven convergence (second PR)

Where goals stop being decoration and start steering + measuring work.

> **Status (v0.108.0):** **A (linkage + derived progress)** and **C (`/goal` convergence)** shipped —
> they're the tightly-coupled core (linkage enables progress; `/goal` enables convergence) and C was
> already spiked. **B (the Dreaming goal-lens)** is deferred to a fast-follow: it reasons over linkage
> data that only exists once A is in use, and it touches the self-learning engine's config-recommendation
> semantics (a separable, riskier surface). Section B below is the remaining work.

### A. Goal ↔ Task linkage
- Add nullable `goal_id` to `tasks` (`src/state/tasks.ts` + `db.ts` migration).
- `TaskStore.tasksForGoal(goalId)`; `GoalStore.progress(goalId)` derives % from linked-task status.
- `task_create` (MCP + console) gains optional `goal_id`; the Tasks Kanban gains a goal filter/label; the
  Goals page expands each goal to its linked tasks.

### B. The Dreaming loop
- The deterministic Dreaming pass (`src/edge/dreaming.ts`) gains a **goal lens**: "goal G has had no linked-
  task activity in N days", "sessions X/Y/Z advanced G" — emitted as **Apply/Dismiss recommendations** on
  the existing `/api/dreaming*` rail. No new UI rail; reuse the recommendation surface.
- Optionally add a contribution-to-goal axis to agent stats (`src/state/agent-stats.ts`) — nice-to-have,
  can trail.

### C. `/goal`-as-task-convergence  ✅ *viability confirmed by spike (see below)*

Reuse Claude Code's `/goal` primitive as the bottom rung: a dispatched Task runs under a `/goal` completion
condition equal to its acceptance criteria, so the agent **autonomously converges** (an independent Haiku
evaluator judges the transcript each turn via a Stop hook) instead of running once and hoping.

**Spike result (2026-07-11, `claude` 2.1.207).** Ran
`claude -p $'/goal <condition>\n\n<prose>' --dangerously-skip-permissions`. Debug log confirmed:
- the Stop-hook fired (`hook_event_name:"Stop"`) and an **independent evaluator ran**
  (`Hooks: Model response: {"ok":true,"reason":"…contains the exact token…"}`);
- `/goal` consumed **line 1 as the condition** (evaluator quoted exactly that, not the trailing prose);
- the **trailing prose still took effect** as the work directive (agent obeyed it) — so condition *and*
  task context both land in one `-p`;
- `--dangerously-skip-permissions` engaged the hook with **no trust dialog** (`permission_mode:"bypassPermissions"`).

So the mixed `command + prose` shape parses. **C stays in Slice 2 — no fallback path needed.**

**Implementation:**

1. **New task field `criteria?: string`** (nullable) — `Task`/`TaskRow` in `src/types.ts` +
   `src/state/tasks.ts` + a `tasks` column migration. There is no acceptance-criteria field today
   (`body` is prose, not a verifiable condition). `/goal` is **opt-in per task**: only tasks with
   `criteria` set run under it — keeps the extra evaluator turns/cost off simple tasks.
   **Validate single-line** (strip newlines) on the editor: `/goal` delimits its condition at the first
   newline, so a multi-line criterion would spill into the prose body.

2. **`buildTaskPrompt()` — `src/edge/automations.ts:221`** (the one assembly point; the string flows
   base64 → `TASK_B64` env → `claude -p "$TASK"` verbatim, no sanitization). When `criteria` is set,
   `mode === 'headless'`, and the fleet `claude` supports `/goal`, prepend the confirmed shape:

   ```
   /goal <task.criteria>          ← line 1: the completion condition

   You are working task <id>: <title>
   <body>
   When finished, call task_update({ id:"<id>", status:"done", note:"…" }) in the same turn you satisfy it.
   If you cannot proceed, call task_update({ id:"<id>", status:"blocked", note:"<why>" }).
   ```

   Otherwise emit today's plain prompt unchanged.

3. **Feature-detect the version.** `/goal` is CC ≥ **2.1.139**; read `claude --version` at launch (or cache
   it on the `TerminalManager`) and only emit the `/goal` line when supported — else fall back to the plain
   prompt rather than shipping a dead command to an older binary.

4. **Reconcile the two completion models.** `/goal` clears on the *evaluator*; the OS closes its loop on
   `task_update(done)`. Keep **`task_update(done)` as the system-of-record** and fold the OS closure *into
   the condition's turn* (the "in the same turn you satisfy it" instruction), so there's no window where the
   goal clears before the task is recorded. If a session clears the goal but exits without `task_update`, the
   **existing safety net** (`guard`/`isAlive` pile-up brake + `TASK_MAX_ATTEMPTS` ceiling → park `blocked`)
   already re-dispatches or parks it — no new failure mode.

5. **Console / observability.** Criteria field on the task editor; a "converging (◎)" badge on tasks running
   under `/goal`. The evaluator's per-turn reasons live only in the CC session transcript — surface nothing
   new in v1.

**Deliberately out of C's scope:** `/goal` on `interactive` tasks (a cron won't re-fire while an interactive
session is alive; convergence there stays manual).

---

## Slice 3 — the strategy agent (the outbound edge)  ✅ Phase 1 shipped (v0.114.0)

Slices 1–2 gave goals an **inbound** edge only: work links *up* to a goal and progress flows up. Nothing
flowed *down* — you had to hand-file and hand-link every task, which is why goals felt like a place work
reports to rather than something you *use*. Slice 3 adds the **outbound** edge: a goal can plan itself.

**The insight:** this is a *role*, not plumbing — a **strategy agent** ("goal steward") whose job is
goal → work. And it's mostly an agent definition, not engine code: it reuses `goal_get`, `list_agents`,
`task_create`, and the consolidation gardener's "provision a governed headless agent + spawn it" mold.

**Phase 1 (shipped):**
- **`Strategist`** (`src/edge/strategist.ts`) — provisions a headless `strategist` agent on first use and
  spawns it against a goal. Triggered by **"Plan this goal"** on the Goal page → `POST /api/goals/:id/plan`
  (owner/admin; audited `goal.planned`), run-as the human who clicked.
- Its contract (CLAUDE.md): read the goal + progress + already-linked tasks → identify the GAP → **file**
  the tasks to close it, linked to the goal, assigned to specialists. **File-only** (a human dispatches);
  proposes sub-goals via `goal_propose` but never activates them; idempotent on re-run.
- Two supporting rules so its plans measure cleanly: **`goalId` inheritance** (a sub-task inherits its
  parent's goal) and **leaf-progress** (`GoalStore.progress()` counts only leaf linked tasks, so an
  umbrella grouping doesn't inflate the bar).
- **Task dependencies** (v0.117.0) make the plan an *enforced pipeline*: the strategist sets `dependsOn`
  on tasks that must wait for earlier ones, and the dispatcher only spawns a task once its blockers are
  done — so a plan runs in order instead of all-at-once. This is what makes bounded auto-dispatch (Phase 2)
  safe: the tick can walk a goal's tasks in dependency order.

**Decoupled from Dreaming — deliberately.** An assessment of the self-learning subsystem found Dreaming is
a *deterministic tally aggregator, dormant by default, with zero goal awareness* — it cannot act as an
intelligent "this goal is stalled → plan it" sensor. So the strategist is **human-triggered and stands
alone**. The only reusable asset borrowed from that subsystem is the spawn-a-governed-agent scaffolding.

**Phase 2 (shipped, v0.121.0):** the **goal auto-planner**. On the scheduler tick, `Automations.sweepStuckGoals`
finds active goals with **no open work** that have sat idle past a grace window (`GoalStore.stuck`) and runs
the strategist to draft a plan — **file-only** (never dispatches), as the goal's owner, bounded by a per-tick
cap + per-goal cooldown + the whole-box concurrency cap. **Opt-in** via the "Auto-plan stuck goals" toggle
(Settings-backed `autoPlanGoals`, default OFF — it spawns sessions). A plain deterministic check on the goal's
own data — NOT wired to Dreaming. Activity-based stall (open-but-stale tasks) is a documented future knob;
this v1 triggers only on "no open work" (never-planned, or all tasks finished but goal not achieved).

**Phase 3 (later, separate concern):** if/when Dreaming gains real LLM reasoning, fold stall-judgment into
it — a Dreaming upgrade tracked against its 🟡 Partial grade, not a blocker for goals.

---

## Slice 4 — completion (shipped, v0.285.0)

Slices 1–3 could plan a goal and measure it, but a goal could never *finish*. `progress()` computed
100% and **nothing consumed it**: `achieved` was reachable only by hand-picking it from a dropdown
inside the drawer. On the live globex tenant a goal sat 6/6 done and `active` for 19 days — still
injected into every agent's prompt as current direction, and still a re-plan candidate.

**The model: completion is derived, proposed, and human-confirmed.** No auto-flip. "Every task I filed
is done" ≠ "the outcome was achieved" (the plan may have been incomplete, and `target` is a caption
nothing verifies), and goal state is human-owned — the same posture as agents proposing but not
activating goals.

- **`GoalStore.readyToClose(tenant)`** — active goals whose every non-cancelled *leaf* linked task is
  done (≥1). Derived, no schema change; matches `progress()`'s 100% exactly. ⚠ Tasks the board clean-up archived
  are `cancelled` too, so "ready" can mean "the rest was dropped": `progress().archived` counts them and every
  surface that announces the goal must say so.
- **`stuck()` no longer means "no OPEN work".** It meant "never planned" *and* "all work finished",
  so the auto-planner would file fresh tasks for a completed goal. Now it's "**no work filed at all**"
  (never planned, or all cancelled); the finished case routes to the human instead.
- **`announceReady(goalId)`** — appends a `ready` goal_event and fires the notifier, once per
  *completion streak*: suppressed while a `ready` event sits newer than the newest linked task's
  `updated_at`, so later work that also completes announces again. The tick's `sweepCompletedGoals`
  drives it (always on — it spawns nothing).
- **The notifier is finally wired.** `GoalStore.setNotifier` had **no consumer** — goal state changed
  silently. `notifyGoalEvent` (tenant-registry, mirroring `notifyTaskEvent`) now routes `ready` →
  the owner (else admins) and `achieved`/`abandoned` → the owner, as an inbox card + DM.
- **Prompt injection skips completed goals** — `buildCompanyMd` filters `readyToClose` out of the
  active set, so a finished goal stops steering the fleet while it waits for sign-off.
- **Console** — a "Ready to close" chip on the row, a page-level banner, and a drawer sign-off box with
  **Mark achieved** (+ an optional outcome note, patched with the status so the timeline records *why*)
  or **Not yet — plan the gap** (reuses the strategist steering box). An active goal with no tasks now
  reads "No work planned" instead of a bare dash — the two empty states are different asks.
- **Insights** — the goals tile splits *ready to close* / *no work planned* / *no progress in 7+ days*,
  and the "unstick" list excludes finished goals.

## Slice 5 — the goal ROOM: plan → run → watch → talk, without leaving the goal (shipped, v0.366.0)

Slices 1–4 made a goal plannable and closable, but *operating* one meant a tour of the console: file the
plan from the goal, then go to the Tasks board to dispatch each task, then to Sessions to watch it, then
back to the goal to see whether the bar moved. And the goal's own Activity tab — the one place that should
tell you what happened — held only its status flips: on the live instapods tenant, a goal with 7 tasks
being planned, dispatched, blocked and finished under it showed **two** events (`→draft`, `draft→active`)
and read as dead.

Four moves, no new primitive and no new storage:

- **Run the work from the goal.** Each linked task row carries its own run control, driven by
  **`Automations.canDispatch(id, {guard})`** — the guard cascade extracted out of `dispatchTask` as a
  *pure* predicate, so the console asks the exact question the dispatcher enforces instead of re-deriving
  it (the two could only drift). Every refusal carries a **code** (`unassigned` · `deps` · `closed` ·
  `attempts` · `live` · `pool`), because the codes are different next actions for the person on the row.
  `GET /api/goals/:id` returns a `runs` map: `{can, reason, code, attempts, live}` per task, with
  `guard:false` (a human pressing the button un-parks a `blocked` task — that IS the un-park) *and* the
  member's own `canRun`, so nobody is offered a button that could only 403. The attempt-ceiling **park**
  stays on `dispatchTask`: asking must not mutate.
- **Watch it there too.** **`TerminalManager.liveTaskRuns(taskIds)`** answers per-task liveness in ONE
  query + ONE tmux poll (the `busyTaskAgents` lesson — a per-row `reachable()` on a 5s refresh would
  fork+exec tmux forever for an identical answer). A live row shows a spinning elapsed clock that links
  into the session; it is never offered a second dispatch, which is the pile-up the guard would refuse.
  **"Run all ready · N"** dispatches everything currently dispatchable, sequentially, behind a two-step
  confirm that names N first — the fleet's worst cost surprises were fan-outs nobody counted.
- **The goal's activity tells the work's story.** **`GoalStore.timeline(goalId)`** merges `goal_events`
  with the *milestones* of every linked task — filed / started / blocked / done / cancelled / reopened —
  **derived at read time**, not copied on write: nothing can drift, and every goal that predates this
  code gets its whole history retroactively (which is what the empty tab actually needed). Deliberately
  narrow: comments, assignments, due-date edits, the overdue mark and the stranded marker stay on the
  task. The one thing that rides along is the **note attached to a blocked/done transition** — the
  *reason*, which is what a goal reader came for. `withEvents` (so console **and** agent `goal_get`) now
  returns the merged timeline; `events()` still gives the goal's own rows.
- **A chat inside the goal.** A fourth tab: one **warm conversation with the strategist** about this goal
  (`POST /api/goals/:id/chat` → `Strategist.discuss`, a **resident** session with provenance `goal:<id>`,
  run-as the member). The same provenance a plan run carries — the discriminator is `resident`, so the
  vocabulary stays "a session under a goal is `goal:<id>`" instead of minting a prefix every decoder has
  to learn. Follow-ups deliver into the same transcript via `chatSend`, so context accumulates like a
  Slack thread; `fresh:true` opens a new one when a conversation wedges. The conversation contract lives
  in the **prompt**, not the persona: the persona's "never dispatch work" is right for an unattended plan
  run and wrong when a human is in the room asking, and a prompt can override it without rewriting a file
  already provisioned (and possibly hand-edited) on every live tenant. Owner/admin, like every goal
  mutation — this chat can file and dispatch real work, and it reaches it through the same governed tools.

Also here: **a headless dispatch no longer navigates away** (Tasks board *and* goal room). A headless run
works to completion and exits — there is nothing to drive — so opening its terminal yanked you off the
board you were working; an interactive dispatch, which exists to be driven, still opens. Pinned by
`scripts/goal-room-test.cjs` (59 assertions: the timeline merge + what it excludes, `canDispatch`'s codes
and purity, the ceiling park, batched liveness vs `reachable`, the room payload, and the chat binding).

## Out of scope (both slices)

- ~~**Agent-authored strategy with real authority.** Humans own goals + acceptance criteria; agents `goal_list`/
  `goal_get`/`goal_propose` only. No `goal_update`/activation by agents.~~ **Superseded (v0.317.0):** agents
  now have a **maturity-tiered** `goal_update` — the same three-lane trust model as `agent_propose_update`
  (`agentProposalTrust`). It is NOT open write: below the maturity floor it's refused, and a **"shape beats
  score"** rule keeps the steering-wheel transitions (activate / abandon / reopen / premature-`achieve`) in the
  human-review lane at *every* tier. Only ordinary edits and rubber-stamping an already-100%-done goal as
  `achieved` auto-apply for a proven agent (owner notified, revertable via `goal_events`). Acceptance criteria
  (`criteria`/`/goal`) remain a per-task field, not goal state. See `docs/agent-mcp-tools.md`.
- **Structured numeric metrics.** v1 uses task-completion-derived progress + a free-text `target` caption.
  Real metrics (a number an automation writes, dashboards) come later, once we know what's worth measuring.
- **Per-agent missions.** If direction turns out to be role-specific rather than company-wide, that's the
  agent manifest — a separate later move; don't conflate it with tenant strategy now.

## Open decisions

1. **Metric model** — confirm v1 stays task-completion-derived + free-text target (recommended), deferring
   real numeric metrics.
2. **Sequencing** — ship Slice 1 solo to dogfood goals-as-context before building linkage + the loop
   (recommended, matches the minor-per-feature cadence), or land both together.
