# Agent-facing MCP tools — coverage matrix

The OS injects one stdio MCP server (`agent-os`) into every claude-code session, defined in
`src/memory/memory-mcp.ts`. Each tool is a thin loopback `fetch` to a session-scoped `/api/*` route
(session-secret + tenant gated, sitting *before* the member-auth gate in `src/server.ts`). The agent
can only ever act as its own session; the namespace/tenant/policy are enforced server-side.

> **Per-agent tool allowlist.** An agent's manifest may carry a `tools` list, in which case the OS-owned
> MCP server offers only those tools plus a small always-kept core (`report`, `update`, `ask_human`,
> `check_inbox`, `recall`, `remember`). Absent/empty ⇒ the full set below, which is the
> default everywhere. It shapes context, not permission — `tools/call` is unfiltered and the gateway
> still governs every effect. See `docs/per-agent-context.md`.


## Measuring a tool's latency

Every loopback call carries **`x-aos-tool: <tool>`** (set in `memory-mcp.ts` via an `AsyncLocalStorage`, so
concurrent tool calls can't mislabel each other). The server records it as a second dimension in
`src/edge/request-metrics.ts` — in-memory, no DB write — surfaced as `tools[]` on
`GET /api/metrics/requests` (owner/admin) and as the "Agent tool calls (MCP)" table under
**Settings → Endpoint timings**. It answers a different question from the route table: a route is what the
SERVER spends time on, a tool is what an AGENT waits on, and they don't map 1:1.

The header is **telemetry only** — authority is the session secret; the tool map is capped like the route
map, so a forged header grants nothing and can't unbound the table. Tools that block on a human or a
delegate by design (`ask_human`, `ask_agent`, `task_wait`) are flagged `blocking` and sorted below real
work: their clock is a person, not code.

Reference numbers from a 2026-08-27 sweep of all 64 tools against a scrubbed copy of a live 1k-session,
500-task, 2.2k-memory tenant (p50, end-to-end from the MCP process, ~1.5ms of which is stdio + loopback):

| tool | p50 | note |
|---|---|---|
| `recall` | **260ms** | remote automem backend (2 parallel `/recall` calls); **4ms** on the built-in `sqlite` backend |
| `remember` | **169ms** | one automem write; **2ms** on `sqlite` |
| `task_list` | 5.9ms | board query + `attachDeps` |
| `goal_get` | 4.7ms | goal + events + derived progress + linked tasks |
| `automation_list` | `GET /api/agent/automations/list` | `Automations.list` → `agentAutomationView` (`src/edge/automation-edit.ts`) | R | the READ side of the automation lanes, so ANY session — not only one opened by **Edit with agent…** — can find the id `automation_propose({ editOf })` needs. Scope `mine` (default: automations whose agent is the caller) or `all`; optional `q` text match and `type`. Credential-free by construction: the webhook key, signing secret and hook URL never appear. Capped at 50 rows. Narrowing is for relevance, not secrecy — the console already shows every member the whole list |
| `automation_get` | `GET /api/agent/automations/get` | `Automations.get` + `listRunsFor` + `openAutomationProposals` | R | one automation in full (verbatim task prompt — what a `task` edit must resend whole), next run, the last 5 runs and any proposal already awaiting review. Accepts an id or an exact name. Runs follow session visibility: the caller's own agent's runs, else what its run-as member could see in the console, else none |
| `automation_propose({ editOf, action })` | `POST /api/agent/automation/propose` | `planAutomationLifecycle` + `TerminalManager.postAutomationLifecycleProposal` | W | the **pause / resume / delete** lane. Same `automation.proposed` card (`args.lifecycle`), queue cap and approve route; refused up front when it would do nothing (pause a paused one) and for `once` one-shots (`unschedule` is their lane). Approval obeys the console's ownership rule (`canManageAuto`); pause/resume are idempotent, while a **delete 409s if the configuration changed since the proposal** (same `base` fingerprint as an edit), so a human's re-edit isn't deleted on the strength of an older look. Audited `automation.{pause,resume,delete}.proposed` / `….approved` |
| `skill_find` | 3.8ms | library + bundled catalog off disk |
| `session_history` / `session_open` | 3.5ms / 3.1ms | after v0.404.0; 21ms / 19ms before it |
| everything else | ≤3ms | |

The lesson the sweep encoded: the memory plane's cost is **network geography**, not indexing — a remote
automem is 60–100× every local tool — while the two local outliers were both "the index exists, the query
didn't use it". Re-run the sweep after touching a store: `scripts/agent-history-scope-test.cjs` pins the
scope/parity properties, but not the cost.

## Tools ↔ routes ↔ stores

| Tool | Route | Server-side | Read/Write | Notes |
|---|---|---|---|---|
| `recall` | `GET /api/memory/recall` | `MemoryProvider.recall` | R | returns each memory's `id` (handle for revise/forget) |
| `remember` | `POST /api/memory/remember` | `MemoryProvider.store` | W | `shared:true` may be downgraded in a curated workspace |
| `revise` | `POST /api/memory/revise` | `MemoryProvider.update` | W | author-guarded; audited `memory.revised` |
| `forget` | `POST /api/memory/forget` | `MemoryProvider.delete` | W | author-guarded; audited `memory.forgotten` |
| `kb_search` | `GET /api/kb/search` | `KbStore.search` + `KbStore.sections` | R | also returns the existing section/folder tree so a new page files into the established structure (discovery) |
| `kb_read` | `GET /api/kb/read` | `KbStore.read` | R | paging is MCP-side: `heading` (one section), `offset`/`limit` (lines), `outline`; an unranged read of a page >60k chars returns the outline + first 150 lines. Header lines sit above a `────` fence and are stripped server-side if pasted back into a write |
| `kb_write` | `POST /api/kb/write` | `planKbWrite` → `KbStore.write` | W | versioned; author `agent:<id>`; `section` may nest with `/` (`engineering/backend`) → folder tree. Full replacement from `body` OR `file` (a .md/.markdown/.txt inside the agent folder, no dot-folders — `readKbSourceFile`). A rewrite deleting >40% of an existing page ≥2k chars is refused without `confirmRewrite` (audited `kb.write.refused`); optional `baseRev` → conflict (`kb.write.conflict`) |
| `kb_edit` | `POST /api/kb/write` | `planKbWrite` → `KbStore.write` | W | a PATCH against the current page: anchored `edits` (each `oldString` exactly once) and/or `append` (end of page, or end of the `underHeading` section); optional `baseRev`. Same route as `kb_write`; `kb.written` records `mode: patch`. Exists because a small edit to a 149k-char page used to mean retyping it (`src/state/kb-edit.ts`) |
| `kb_history` | `GET /api/kb/history` | `KbStore.history` | R | newest-first revisions |
| `kb_revert` | `POST /api/kb/revert` | `KbStore.revert` | W | itself a new revision; audited `kb.reverted` |
| `ask_human` | `POST /api/ask` + poll | questions | W (blocking) | blocks ~1h polling for the human answer; DMs the addressee out-of-band (`question.notified`) + mirrors to the chat thread so it isn't missed. The human answers **either from the web console Inbox** (`POST /api/questions/:id/answer`, cookie-gated) **or by REPLYING to the Slack/Discord DM** — the notifier binds the question to that DM (`question_dms`), and an inbound reply from that user is matched to the newest pending bound question and recorded as the answer (`answerQuestionFromChat`, attributed to their member email, `canViewQuestion`-gated; audited `question.answered.viaDm`), then acked in-thread. A DM that isn't answering a pending question falls through to the normal chat router. Default addressee = the run's operator (`sessionOwner`); optional `to` (name/email) routes the question to a SPECIFIC other member instead (card + DM target them, and `canViewQuestion` grants them the answer) — the "ask a teammate for info / a confirmation" channel. (Renamed from `ask`; `ask` still accepted as a hidden alias.) **Durable asks (v0.452.0):** `multi` / `default` / `deadline_hours` / `goal` — see the §Known gaps entry; a question with a default or deadline survives the run end, defaults on the deadline, and its late answer reaches the agent via the wake queue. **A plain question from an UNATTENDED run is carried too (v0.534.0):** 72 h after the run ends, unless a person stopped the run; closing its task settles it. **Supersede (v0.500.0):** `supersedes: "previous"` (this run's pending questions) or comma-separated question ids (any run of the same agent) withdraws the questions this one REPLACES — cancelled with `answered_by = system:superseded:<newId>`, card shown as "replaced", audited `question.superseded`; another agent's id or an unknown id is refused before anything posts. Every ask response also lists the agent's OTHER open questions (`otherPending`) and every parked ask names its id, so the agent has what it needs to replace one. |
| `ask_agent` | `POST /api/ask-agent` + poll | `TerminalManager.askAgent`/`agentAskStatus` + `agent_asks` | W (blocking) | **synchronous agent→agent Q&A**, the machine sibling of `ask_human`: spawns the target agent as a one-off HEADLESS delegate (provenance `ask:<caller>`, run-as passthrough, every effect still gated) primed with the question, then long-polls `GET /api/ask-agent/:id` until it answers. Returns the answer inline. Optional single-line `goal` opens the delegate under a `/goal` convergence condition (it works to the objective before answering — the taskless "delegate WITH a goal" path). NO task row / board / inbox surface — an ephemeral request/response. Self-heals: a delegate that dies without answering (past a grace) → `failed` so the caller unblocks. Same wait envelope as `task_wait` (`AOS_TASK_WAIT_S`, max 6h); audited `agent.asked` |
| `answer` | `POST /api/agent/answer` | `TerminalManager.answerAgentAsk` + `agent_asks` | W | delegate-only (exposed when `ASK_ANSWER=1`, keyed on the `ask:` provenance): returns the delegate's result to the agent that asked and ends its run. The server resolves WHICH ask from the delegate's session, so it can't spoof the target; audited `agent.answered` |
| `retro_propose` | `POST /api/agent/retro/propose` | `Retro.propose` (`src/edge/retro.ts`) + `retro_findings` | W(gated) | retro-only (exposed when `RETRO=1`, keyed on the `retro:` provenance): files ONE finding about the agent itself (title · reason · evidence · `fixes` (the cited runs whose failure it prevents; recurrence is judged on those alone) · placement · anchored CLAUDE.md patch), or revises one of its own open suggestions (`replaces`; the old one becomes `superseded`). A finding on the same text as an open one is refused with that hint. Writes nothing to the agent: `evidence` must be session ids from that retro's pack, a full rewrite is refused, ≤5 per retro, and the approval requirement is decided by the server (`approvalFor`, `human` in v1). An owner/admin who can run the agent applies it from the agent page (`POST /api/retro/findings/:id/approve`, re-resolved against the current prompt, revertable revision). Audited `retro.finding.proposed`/`.applied`/`.rejected`/`.conflict`. See `docs/retro-plan.md` |
| `retro_block` | `POST /api/agent/retro/block` | `Retro.block` (`src/edge/retro.ts`) + `retro_blockers` | W | retro-only (`RETRO=1`): files ONE blocker, something holding the agent back that only a person can fix (`kind` access/broken/guardrail/config/security/waiting/other · `what` · `ask` · `evidence` from that retro's pack), priced by the server from the cited runs (a resumed conversation counts once, at its max). `updates: <rbk_…>` adds runs to one already filed and reopens a fixed one as "came back" (needs runs from this window); a dismissed one is never re-filed. ≤3 new per retro. Changes nothing about the agent; an owner/admin closes it on Insights → Blockers (`POST /api/retro/blockers/:id/fixed|dismiss`). Audited `retro.blocker.filed`/`.updated`/`.reopened`/`.fixed`/`.dismissed`/`.withdrawn`. See `docs/insights-plan.md` |
| `retro_withdraw` | `POST /api/agent/retro/withdraw` | `Retro.withdraw` (`src/edge/retro.ts`) | W | retro-only (`RETRO=1`): drops one of the agent's own OPEN suggestions, or an open blocker that is resolved, with a reason (status `withdrawn`); its prompt is untouched. Audited `retro.finding.withdrawn` / `retro.blocker.withdrawn`. See `docs/retro-plan.md` §3c |
| `check_inbox` | `GET /api/inbox` | `TerminalManager.sessionInbox` | R | non-blocking pull of this session's feed |
| `report` | `POST /api/report` | messages | W | `outcome` enum `success` / `waiting` / `partial` / `failure`; `waiting` needs `waiting_on` (who or what has the next move) and is refused without it |
| `update` | `POST /api/update` | messages | W | non-blocking progress note (session-owner scoped); optional `subject`/`step`/`of` declare the run's POSITION, which the console pairs with a server-derived forward/stuck/circling/blocked verdict (`src/state/session-progress.ts` — the agent supplies the denominator, never the verdict) |
| `publish` | `POST /api/publish` | `ArtifactStore` | W | snapshots the file to the **Library**; optional `folder` path (`reports/2024`) files it into a Library folder. **Upsert** keyed on `(agent, folder, filename)`: re-publishing the same file from the same folder overwrites that artifact in place (id + Library/`/shared` link + share flags preserved) instead of adding a duplicate; audited `artifact.updated` (vs `artifact.published` for a new one), and `publishArtifact`/the tool return `updated` |
| `skill_propose` | `POST /api/skills/propose` | `SkillsStore.propose` / `SkillsStore.proposeEdit` + messages | W | **create OR update, chosen by the name.** A NEW name drafts a `.aos-proposed` skill (never materialised) + posts a `skill.proposed` card; audited `skill.proposed`; human publishes via `POST /api/skills/:name/publish` (owner/admin) or dismisses via `DELETE /api/skills/:name`. An EXISTING name proposes an **edit**: the full replacement text is parked at `<home>/skills/.proposed-edits/<name>.json` — deliberately OUTSIDE the skill folder, since `copySkill` ships a skill's whole folder to every agent — so the LIVE skill is untouched; posts the same `skill.proposed` card (`args.edit = true`), audited `skill.edit.proposed`; human applies via `POST /api/skills/:name/edit/apply` (owner/admin; overwrites SKILL.md + same-session `refreshAgentSkills` for the proposer, audited `skill.edit.applied`) or drops it via `…/edit/discard` (`skill.edit.dismissed`). One pending edit per skill: the same agent replaces its own, a different agent is refused rather than clobbering an un-reviewed draft. Refining the proposer's OWN unpublished draft rewrites it in place (nothing live to gate; audited `skill.draft.updated`). The body REPLACES the whole SKILL.md — pair with `skill_get`. The human-facing outcome sentence is composed server-side and echoed by the tool |
| `skill_get` | `GET /api/agent/skill/read` | `TerminalManager.readSkill` → `SkillsStore.get` | R | one library skill's full SKILL.md + whether it's active for this agent, whether it's an unpublished proposal, and whether an edit is already awaiting review. The read counterpart to proposing an edit (an edit replaces the whole body, so revise the real text — the `agent_get` clobber lesson). Under `/api/agent/…` so it can't shadow a skill literally named `read` on the console's `/api/skills/:name` route |
| `host_propose` | `POST /api/hosts/propose` | `HostStore.propose` + messages | W | drafts an INACTIVE, credential-less org Host connection (`proposed=1, enabled=0` — excluded from every grant set until published) + posts a `host.proposed` inbox card to owner/admins; audited `host.proposed`. Human publishes via `POST /api/hosts/:id/publish` (owner/admin, flips it active) or dismisses via `DELETE /api/hosts/:id`. The agent CANNOT set a credential — the admin attaches the vault ref |
| `policy_propose` | `POST /api/agent/policy/propose` | `TerminalManager.proposePolicy` → `applyProposal` + messages | W | proposes a **TIGHTEN-ONLY** change to the governance ruleset — `tighten` an existing rule to a stricter outcome, `reorder` a conditional rule above the unconditional allow rules (fixes a first-match hole), or `add` a new `ask`/`never` guardrail. `applyProposal` (`src/governance/policy.ts`) refuses anything that would LOOSEN a guardrail (checked by construction **and** an exhaustive monotonicity sweep over the ruleset's arg space), touch a hard-deny `never`, change the default, or add an `allow` — so an invalid proposal is rejected up front with a reason. A valid proposal posts a `policy.proposal` inbox card (owner-addressed) carrying the delta + a before→after `preview`; **applies nothing** until an **owner** approves via `POST /api/policy/proposals/:id/approve` (re-validated against the current doc; then `AgentOS.applyPolicyDocument` snapshots to `policy_revisions`, writes the override, hot-reloads) or rejects via `…/reject`. Deduped + capped (≤10 open/agent). Agents see the raw `rules` via `GET /api/agent/policy` (`list_capabilities`) to craft the delta. Audited `policy.proposed` / `policy.proposal.approved` / `policy.proposal.rejected`; every applied edit (console, always-approve, approved proposal) is revertable via `POST /api/policy/revisions/:rev/revert` (owner) |
| `goal_measure` | `POST /api/goals/measure` | `GoalStore.addReading` + `metricStatus` | W | records one measured READING of a goal's metric — the OUTCOME record, as against `goal_events` (activity). This is the one goal write agents get besides proposing: they may report the number, they may not move the goalposts (metric/target/status stay human-owned). Every reading stores WHO took it (`agent:<id>`), so a number reported by the same agent that did the work is visibly self-reported. Refuses a non-finite value, a goal with no metric set, and a goal still in `draft` (its metric is only a suggestion). The reading also lands on the goal timeline, so a diligently-measured goal is never reported "stuck" by the activity sweep. Returns the recomputed verdict (`measuring` / `flat` / `regressing` / `achieved` / `unmeasured` / `new`). Optional **`at`** (`YYYY-MM-DD`) dates the reading to the window it MEASURES rather than the moment it was filed — the only way a new goal can carry history that was already measured, since `metricStatus` judges the last 30 days and needs a sample SPANNING the metric's interval and a dozen readings filed at once span none of it. Past-only: a future `at` is refused because it makes `staleDays` negative and would stop the staleness sweep ever reporting that goal unmeasured again; more than 2 years back is refused too, since one absurd date becomes `first` and poisons every movement figure. A dated reading is audited `backfilled: true` — an agent filing HISTORY reshapes its own apparent trend, so that stays legible. Audited `goal.measured` (with `at`) |
| `bet_propose` | `POST /api/agent/bets/propose` | `BetStore.create` | W | opens a BET on a goal — one falsifiable attempt at its number: hypothesis, lever, `expectedLift`, `baseline`, `windowDays` (7–60, clamped). Live bets per goal are capped (**4 by default**, `MAX_LIVE_BETS`; an owner may raise it to 8 in the goal room's Bets header) so a loop cannot run more experiments than it can attribute — `bet_list` returns `cap` + `live` so the slot count is known before a propose is refused. `start:false` leaves it `proposed` for a human. Audited `bet.created` `runner` names the agent that gets the work when a person starts a proposed bet. The strategist's bets are always saved `proposed`, one card per ask (docs/bets-plan.md §6) |
| `bet_list` | `POST /api/agent/bets/list` | `BetStore.list` + `assets` | R | bets with their assets and measurements in one call — read before proposing (slots are capped) and before measuring. `state` takes one state or `live` |
| `bet_update` | `POST /api/agent/bets/update` | `BetStore.update` | W | the agent's half of the judgement: the `lesson` and the final state (`kept`/`expanded`/`killed`), or edits to a running bet's hypothesis/baseline/expected lift/window. A terminal state **requires a lesson** (the next bet is chosen from these). ⚠ `observedLift`/`verdict`/`verdictNote` are NOT in the input — only the judging sweep writes them, so an agent cannot grade its own experiment; a kill on a `met` bet is allowed and both numbers land in `bet.updated`. Re-lengthening a window re-stamps the judge date off the ORIGINAL start, so judgement cannot be postponed indefinitely A bet that never ran can only be withdrawn (`killed`) by an agent; starting it is a person's call |
| `asset_record` | `POST /api/agent/bets/asset` | `BetStore.addAsset` | W | records a thing the bet shipped (page/post/listing/link) by URL — the attribution join. Idempotent per (bet, url); ≤60 per bet. An unrecorded asset cannot count for the bet, and a bet with no assets is judged `no_signal`, never failed. Audited `bet.asset.recorded` |
| `asset_measure` | `POST /api/agent/bets/measure` | `BetStore.measureAsset` | W | attaches this cycle's numbers to one asset: `value` (the metric's own unit), `secondary` (impressions/views), `position`, `indexed`, `state`. Omitted fields are left alone. The verdict is computed from exactly these, and an unmeasured asset is treated as untested rather than zero. Audited `bet.asset.measured` |
| `workflow_propose` | `POST /api/agent/workflow/propose` | `TerminalManager.proposeWorkflow` + messages | W | proposes a **WORKFLOW** — 1–6 automations that make up one ongoing FUNCTION, carried on a SINGLE `automation.proposed` card (`args.specs` + a `workflow` name) and approved as a unit. `automation_propose` is the one-part sibling and shares the same validator, card type, queue cap (≤10 open/agent), dedupe and approve/reject routes. Approval is **all-or-nothing**: `POST /api/automations/proposals/:id/approve` creates every part, and a part `Automations.add` rejects (bad cron, an agent deleted since the proposal) rolls the earlier parts back — the error names the failing part and the proposal stays open. The approver's `runAs` override applies to every part. Proposes TRIGGERS only: the judgment inside a function belongs in each part's `task` prompt, decided at runtime, so a branch never becomes its own automation. Audited `automation.proposed` / `automation.proposal.approved` / `automation.proposal.rolled_back` / `automation.proposal.rejected` |
| `automation_propose({ editOf })` | `POST /api/agent/automation/propose` | `planAutomationEdit` (`src/edge/automation-edit.ts`) + `TerminalManager.postAutomationEditProposal` | W | the **EDIT** lane — the agent sends an existing automation's id and ONLY the fields that change (name / schedule / filter / mode / runAs / task; type + agent are fixed). Merged over the live automation and validated at propose time (bad cron, schedule-on-an-event-trigger, no-op edit → refused). Rides the same `automation.proposed` card (`args.edit` + `editOf` + `before`/`after`/`changes` + a `base` fingerprint), cap and approve route; approve calls `Automations.update` under the console edit's ownership rule and **409s if the automation changed since the proposal** (excluding `enabled`), so a human's interim edit is never silently reverted. Entry point: the console's **Edit with agent…** (`POST /api/automations/:id/edit-with-agent`) opens an interactive session with the automation's own agent, briefed with its config + last 5 runs. Audited `automation.edit.session` / `automation.edit.proposed` / `automation.edit.approved`. A cron edit may also carry `precheck` (v0.507.0 — a read-only probe run before each occurrence; `""` removes it), policy-checked as `shell.exec` for the automation's agent at propose time, must be an outright allow; see `docs/connectors-and-triggers.md` § Pre-check |
| `skill_find` | `GET /api/skills/discover` | `TerminalManager.requestableSkills` (+ `searchSkillsh` when `q`) | R | the caller's installed library (each flagged `active` for this agent) + the bundled catalog — what's installable to ask for; with a `query` also returns matching **community** skills from the skills.sh directory, each with its `source` (`owner/repo`) |
| `skill_request` | `POST /api/skills/request` | `TerminalManager.requestSkill` + messages | W | **asks** an owner/admin to install a skill (never installs itself). `source` omitted ⇒ the bundled catalog (validated against it); `source: 'owner/repo'` ⇒ a **remote GitHub repo** (`browseRepo` resolves the skill + its path at request time so a typo fails fast). Dedupes an open request for the same skill+source, posts a `skill.request` card to owner/admins; audited `skill.requested`. Human installs via `POST /api/skills/requests/:id/approve` (owner/admin; catalog → `SkillsStore.install`, remote → `fetchSkill` + `installFiles`; optional `scope:'agent'`) or dismisses via `POST /api/skills/requests/:id/dismiss`. On approve, `TerminalManager.refreshAgentSkills` delivers same-session to the requester's LIVE interactive sessions (materialise into the watched `.claude/skills` + inject `/reload-skills`, claude ≥2.1.152); headless/next-launch otherwise |
| `library_list` | `GET /api/agent/artifacts` | `ArtifactStore.list` + `ArtifactStore.folders` | R | list scoped to the agent's own deliverables in the Library; also returns the tenant-wide Library folders so a `publish` files into the existing tree (discovery) |
| `session_history` | `GET /api/agent/sessions` | `TerminalManager.searchSessions` / `sessionsForAgent` / `recentSessionsForMember` | R | **episodic search** — past runs ("have I done this before?", "find the session where we fixed X"). With a `query`: ranked FTS5/bm25 over the row's title/task/report summary (`term_sessions_fts`) AND the run's own words (`session_text_fts`: prompts, replies, action hints — filled off the tick by `indexSessionText`, ≤32KB per conversation, sampled evenly so a long run's LAST topic survives); all-words matches rank first; runs of one conversation collapse to one hit; each hit carries a match `snippet`. `scope:'agent'` (default) = the caller's own runs; `scope:'member'` (+ optional `agent`) = every run the run-as human can see in the console (`canReadRow`), audited `session.searched`; a run acting for nobody gets `no_member`. Excludes the current run. Every row carries `url` — the console link, which agents must hand over verbatim |
| `session_open` | `GET /api/agent/session` | `readConversation` / `summarizeConversation` (`src/edge`) | R | opens ONE past session and returns the friendly transcript **timeline** (`readConversation` → user/assistant/activity turns, tail-capped at 60), or with `summary:true` a throwaway-claude **recap** of the whole run. Takes a bare id, `aos-<id>`, or a console URL (`normalizeSessionRef`). Allowed for the caller's own agent's runs, or a run the run-as human can see (`memberCanViewSession`, audited `session.opened`) — else **403**. Meta includes `agent` + `url`. Falls back to the raw `session-<id>.log` pane tail for a headless run with no structured transcript; summary audited `session.summarized` (`principal: agent:<id>`) |
| `schedule` | `POST /api/agent/schedule` | `Automations.schedule` (`type:'once'`) | W | one-shot deferred self-run; same agent + run-as; **resumes the scheduling conversation by default** (`resume_claude_id` → `--resume` the transcript; `resume:false` = fresh session); bounded 1 min–30 days, ≤25 pending/agent |
| `unschedule` | `POST /api/agent/schedule/cancel` | `Automations.cancelScheduled` | W | cancel a pending one, scoped to the agent |
| `wait_for` | `POST /api/agent/wait` | `AgentWaits.create` (`src/edge/waits.ts`) | W | **event-driven wait** on ONE of `pr` / `connection` / `task` (+`until`) / `secret`, with `then` = the resumed run's instruction; re-checked server-side with plain code (no session runs meanwhile), resolved into ONE pinned wake-up (`WAKE_KIND_ANSWER`) to the waiting transcript; already-true answers at once; deadline `days` (default 14, ≤30) wakes once to decide; ≤25 open/agent. `connection_request`/`secret_request` register one automatically. Audited `wait.*`. docs/inbox-plan.md §5d |
| `wait_cancel` | `POST /api/agent/wait/cancel` · `GET /api/agent/wait/list` | `AgentWaits.cancel` / `.open` | W | no `id` → lists the agent's open waits; with `id` cancels one of its own |
| `stop` | `POST /api/agent/stop` | `TerminalManager.stopSession` (`by` = agent id) | W | the session ends ITSELF — same halt as the console kill (kills tmux, cancels its pending questions/approvals, blocks auto-resume, writes a `stopped` episode). Server acks then halts ~150ms later so the reply flushes first; audited `session.stopped` with the agent id + optional `reason` |
| `handoff` | `POST /api/agent/handoff` | `TerminalManager.handoffSession` | W | move a long conversation into a FRESH session (the person types `/handoff`, or picks Operations → Hand off): opens a new session for the same agent, acting as the same person, seeded with the agent's note + the original request + a link back; carries the working mode; audited `session.handoff` on both runs. A note under 40 chars is refused |
| `list_capabilities` | `GET /api/agent/policy` | policy preview | R | |
| `policy_check` | `POST /api/agent/policy/check` | policy preview | R | dry-run, no side effects |
| `directory_lookup` | `GET /api/agent/directory` | `TeamStore` | R | people + their chat identities |
| `list_agents` | `GET /api/agent/roster` | `os.agents` (peer claude-code agents) | R | the fleet roster — every OTHER agent you can hand work to (id + description + category), so you pick the right specialist instead of guessing an id (a task/ask to a non-existent agent never runs). The agent-side companion to `directory_lookup` (people); pair it with `ask_agent` (sync Q&A) or `task_create({ assignee:"agent:<id>" })` (durable hand-off) |
| `task_create` | `POST /api/tasks/create` | `TaskStore.create` | W | files a unit of work; author `agent:<id>`; owner = run-as (delegation passthrough); `mode` headless/interactive for the dispatched run; optional `model` + `effort` (low…max) that PIN the dispatched session's runtime tuning — highest-priority override over the assignee agent's manifest + the workspace default (`resolveRuntimeTuning(agent, defaults, taskOverride)`), validated at the edge with `sanitizeRuntimeTuning`; useful to delegate background work at a cheaper/stronger tier than your own; optional `start` (ISO date) not-before — once accepted, or with `autoDispatch`, the assignee is started that day and never earlier; optional `due` (ISO date) soft deadline; optional `goalId` (link to a strategic goal; when omitted it is inherited — from the parent task, else from the filing run's own context: a goal-room run, a task-dispatched run, an automation with a goal, see `src/edge/work-context.ts` / docs/tasks-plan.md §8d) + optional `betId` (the bet this is work for; sets the goal to the bet's) + single-line `goal`/`criteria` (synonyms — the objective that drives a headless dispatch under a `/goal` convergence condition — Slice 2) + `dependsOn` (task ids this is blocked by — won't dispatch until they're done; cycle/self/missing rejected). **Async poke-back**: `poke_on_done:true` (agent→agent hand-off only) stamps the caller's agent id + pinned claude transcript on the task (`caller_agent`/`caller_claude_id`); on the delegate closing the loop (done/blocked) the task notifier hands the outcome to the **wake queue** (`Automations.pokeCaller` → `edge/wakeups.ts`), which delivers it into the caller's own live pane, else another live pane of that agent, else a `--resume` run (provenance `poke:<task>`; audited `agent.poked` with the lane in `via`) and retries anything undeliverable — the fire-and-forget counterpart to `wait` (which blocks). **The resume lane is priced by what the wake is FOR** (`kind`, docs/tasks-plan.md §3.8): a `done` completion injects into a live caller but is DROPPED at a cold one (audited `agent.poke.skipped`, `reason: 'done-cold-caller'`) — nobody is stuck, the result is on the task and the owner already has the card; a `blocked` hand-back or a delegate whose run died still resumes, since only the caller can move those. Implies `autoDispatch`. **Self-dispatch is refused**: assigning a task to YOURSELF with `autoDispatch` ends your turn and respawns you with an empty context to do work the session you are in already has loaded — the server rejects it (audited `task.self_dispatch.refused`) and tells you to do it in this turn, `schedule` it for genuinely later, or file it `autoDispatch:false` for the board. Measured on the live fleet before the guard: 104 such tasks in 7 days, 70 dispatched within 2 minutes, $1,330 of pure context reload. A goal-plan run is exempt. **A task filed WITHOUT dispatching it is a PROPOSAL** (`status: proposed`, response `proposed:true`): it sits on one Inbox card per run until the run-as human or an admin accepts it onto the board — the agent isn't blocked, and can't accept its own (docs/tasks-plan.md §Proposed tasks; off via the `task_proposals` setting). A proposal must name who should work it via `suggest` (`agent:<id>` / `me` / a member id; an `assignee` on a proposal is read the same way) — stored as `suggested_assignee`, not an assignment, refused when missing; accepting adopts it, and the agent's later `task_update({ assignee })` on a proposal only revises it |
| `task_list` | `GET /api/tasks/list` | `TaskStore.list` | R | `assignee:"me"` → self; board query/FTS |
| `task_get` | `GET /api/tasks/get` | `TaskStore.withEvents` | R | task + full activity timeline |
| `task_claim` | `POST /api/tasks/claim` | `TaskStore.claim` | W | atomic take (→ doing); loses if already claimed |
| `task_update` | `POST /api/tasks/update` | `TaskStore.update` | W | status/note/reassign/reprioritise/`start`/`due` (ISO date, or "" to clear); link/unlink `goalId`, set/clear `criteria`, replace `dependsOn` (`[]` clears); closes a dispatched loop. **`blockedOn`** (`human`\|`agent`\|`external`) declares what a `blocked` task waits on and ROUTES the wake-up: `human` cards the task owner and does NOT wake the delegating agent (it cannot make a decision only a person can), `agent`/`external` wake the caller as before, unstated keeps the old behaviour. **`scheduled`** (+ optional `scheduleId`) = one of the agent's own pending `schedule` runs finishes it: refused without one, quiet everywhere (no card, poke, overdue or cleanup), shown as **Scheduled · <time>**, and turned back into a plain block (owner DM'd, `task.schedule.lapsed`) if that run is cancelled or ends leaving it open. `schedule({ taskId })` sets it in the same call. Cleared automatically when the task leaves `blocked`. **`options`** (with `blockedOn:"human"`, max 8, needs a `note` = the question) = the answers a person can give in one click on the Inbox card and the task page, or by number in a DM; the pick is filed as their reply and restarts the task (`tasks.block_options`, cleared with the block) |
| `task_say` | `POST /api/tasks/say` | `Automations.postTaskDiscussion` → `TerminalManager.postTaskMessage` | W | posts into a task's **Discussion** (the threaded conversation on a task; `type='task.chat'`, `task` audience — EXCLUDED from the Inbox feed, so it's quiet). Parses `@mentions`: an `@member` → an addressed Inbox card + DM (`mentionMember`); an `@agent:<id>` → resumed/spawned ON the task (`continueTaskThread`, reusing the thread-continuity engine). Read the thread via `task_get`'s `discussion`; audited `task.said`. **Two-way:** a human's plain message in the room is DELIVERED into the live run working the task (typed into its pane, prefixed `[task discussion] <name>:`, or used to answer its pending `ask`); several live runs → the human is asked which one, and nothing is delivered until they pick. See `docs/tasks-plan.md` §9 |
| `task_wait` | `POST /api/tasks/wait` | `Automations.dispatchTask` + `TaskStore.get`/`latestNote` | W | **synchronous handoff**: long-polls until a task hits done/cancelled/blocked, then returns its closing note. Kicks a guarded immediate dispatch each poll if the task is stalled (not terminal, not `blocked`, agent-assigned, nothing live on it) so waiting DRIVES the work + auto-retries a crashed run (bounded by `TASK_MAX_ATTEMPTS`). Caller session stays alive on the pending call and resumes on completion (same shape as `ask`). Headless parks after `AOS_TASK_WAIT_S` (default 900s), interactive waits longer |
| `task_attach` | `POST /api/tasks/attach` | `TerminalManager.attachTaskFile` → `TaskStore.attachFromPath` | W | snapshots a file from the caller's OWN working folder onto a task (path resolved strictly under the agent folder, like `publish`); logs an `attach` event; audited `task.attached` |
| `task_dispatch` | `POST /api/tasks/dispatch` | `Automations.dispatchTask` | W | spawns a governed session NOW for an agent-assigned task (async hand-off, distinct from `task_claim`); `guard:true` (no pile-up) + `TASK_MAX_ATTEMPTS` ceiling; run-as = task owner; audited `task.dispatched` (`by:agent:<id>`) |
| `goal_list` | `GET /api/goals/list` | `GoalStore.list` | R | the strategic layer (company goals); filter by `status`/`query`; read-only |
| `goal_get` | `GET /api/goals/get` | `GoalStore.withEvents` + `.progress` + `TaskStore.tasksForGoal` | R | one goal + its full activity timeline + its **metric** with the latest reading (or `not set`) + **linked work done** (a separate line; proposed and cancelled tasks are in neither number) + the linked tasks |
| `goal_propose` | `POST /api/goals/propose` | `GoalStore.create` (status `draft`) + `TerminalManager.postGoalCard` | W | drafts a NOT-YET-ACTIVE goal + posts a `goal.proposed` inbox card to admins; owner = run-as; auto-apply + audited `goal.proposed`. Optional **`metric`** (`{name, unit, target, baseline, baselineAt, direction, everyDays, source}`, validated by `src/state/goal-metric.ts`) and `due`: shown on the card, editable on the draft, approved by activating the goal, which files the dated baseline as the first reading `parentId` places it under the goal it serves |
| `goal_update` | `POST /api/goals/update` | `TerminalManager.proposeGoalUpdate` → `GoalStore.update` | W | edit an EXISTING goal (status/title/body/target/metric/labels/dueAt/note) with a required `rationale`, **maturity-tiered** on the shared `agentProposalTrust` (like `agent_propose_update`): below `minMaturity` → refused; middle band → a `goal.update.proposed` review card (nothing applied); ≥ `autoApplyAt` → applied immediately, owner notified. **Shape beats score:** activating / abandoning / reopening a goal, or a premature `achieved`, or ANY `metric` change, ALWAYS demote to human review whatever the tier (a metric-only suggestion is also exempt from the maturity floor); only ordinary edits + `achieved`-at-100% auto-apply. Owner/admin approve at `POST /api/goals/proposals/:id/approve`. Revertable via the `goal_events` log. `dryRun` names the lane without writing |
| `agent_create` | `POST /api/agents/create` | `AgentOS.registerAgent` | W | writes `<home>/agents/<id>/{agent.json,CLAUDE.md}` + registers live; author `agent:<id>`; audited `agent.created` |
| `agent_get` | `POST /api/agents/get` | `readAgentSnapshot` | R | reads an agent's current editable config **including the full CLAUDE.md** + a `baseHash`; defaults to self, any user-home claude-code agent is readable (the same set `agent_propose_update` can target); a cross-agent read is audited `agent.config.read` |
| `agent_update` | `POST /api/agents/update` | `applyAgentEdit` + `AgentRevisions.commit` | W | **self-only** (edits the caller's OWN manifest/CLAUDE.md — a body `id` must equal the session's agent); user-home agents only; accepts `claudeMdEdits`/`claudeMdAppend` (anchored patch) as well as a full `claudeMd`; `baseHash` precondition, `dryRun`, a destructive-rewrite guard needing `confirmRewrite`, and a 40k-char growth budget; snapshots a revision; audited `agent.config.updated` While nightly retros are enabled (`retro_config.enabled`), a CLAUDE.md change here is QUEUED as a `retro_notes` row for the next retro instead of applied (reply `outcome: 'queued'`, audited `retro.note.queued`); every other field still applies |
| `agent_propose_update` | `POST /api/agent/agent/propose` | `TerminalManager.proposeAgentUpdate` | W(tiered) | **cross-agent** — proposes an edit to ANOTHER agent's listing/CLAUDE.md, routed by the **proposer's maturity** against the workspace `AgentProposalTrust` (Settings → Runtime): below `minMaturity` (0.4) **refused** (audited `agent.update.proposal.blocked`); middle band = propose-don't-apply, an owner-addressed `agent.update.proposed` card applied only when an **owner who can run the target** approves (`POST /api/agents/proposals/:id/approve`); at/above `autoApplyAt` (0.8, switchable off) **applied immediately** by `applyAgentEdit` with an admin-addressed notice after the fact (audited `agent.update.applied`) — **unless the edit's SHAPE demotes it** (a destructive rewrite, or the proposer's first-ever edit of that target, always waits for a human). Same patch/`baseHash`/`dryRun` surface as `agent_update`. All lanes share one write path (`src/state/agent-edit.ts`) + `AgentRevisions.commit`, so every outcome is revertable; user-home claude-code targets only; 10-open cap + identical-delta dedupe; a newer proposal for the same target supersedes the proposer's older open one, and a patch card is re-applied to the current prompt on approval |
| `agent_history` | `POST /api/agents/history` | `AgentRevisions.list` | R | the caller's own listing revisions (rev/author/summary/date), newest first |
| `agent_revert` | `POST /api/agents/revert` | `AgentRevisions` + `AgentOS.registerAgent` | W | **self-only**; restores a prior revision (description/prompts/tuning/CLAUDE.md), records the revert as a new revision; audited `agent.config.reverted` |
| `app_create` | `POST /api/apps/create` | `AppStore.scaffold` | W | builds a hosted app (single-file `server.js` for v1) under `<home>/apps/<slug>/`; lands **proposed** (`published:false`, inert until a human publishes); posts an `app.proposed` review card; audited `app.created` |
| `app_list` | `GET /api/apps/list` | `AppStore.list` + `AppSupervisor.statusOf` | R | the workspace's apps + live status (published?, cold/ready) so an agent can build on / not duplicate |
| `app_update` | `POST /api/apps/update` | `AppStore.save` | W | edits an app's manifest/source; on a **published** app the edit goes live (stays published, `AppSupervisor.kill` bounces it so the next open runs the new code). A capability **widening** on a live app is parked as `pendingCapabilities` + one access card, approved/discarded by an owner/admin (`POST /api/apps/:slug/access/approve\|discard`); a narrowing applies at once. Audited `app.updated` (`live`, `pendingCapabilities`) |
| `app_files` | `GET /api/apps/files` | `AppStore.listFiles`/`readFile` | R | lists an app's source tree (paths + sizes), or reads one file with `path` — for building on / editing a multi-file app |
| `app_write_file` | `POST /api/apps/file/write` | `AppStore.writeFile` | W | create/overwrite ONE source file (multi-file apps: `app/routes/…`, `app/lib/…`); path sandboxed under the app folder, manifest + `data.db` protected; editing a live app goes live on its next open (stays published); audited `app.file.written` |
| `app_delete_file` | `POST /api/apps/file/delete` | `AppStore.deleteFile` | W | delete a source file (never the entry/manifest/runtime state); audited `app.file.deleted` |
| `secret_put` | `POST /api/agent/secret/put` | `TerminalManager.putSecret` | W | shared-scope (`*`) vault write; **approval-gated** (policy `secret.put`, blocks until decided); value NEVER in audit/approval-card/policy args; audited `secret.put` (key only); `updated_by=agent:<id>`. An existing key is REPLACED in place (upsert) — flagged `replaced` in the classify args + audit (with the prior `updatedAt`/`updatedBy`) and titled `REPLACE secret "X"` on the card, so an approver can't mistake a clobber of a live credential for a first write |
| `secret_get` | `POST /api/agent/secret/get` | `TerminalManager.getSecret` | R | returns plaintext to caller; allow+audit (a policy `deny`/`ask` on `secret.get` refuses — reads never hang); audited `secret.get` (key + found, never value) |
| `secret_list` | `GET /api/agent/secret/list` | `TerminalManager.listSecrets` | R | shared (`*`) secret KEYS + metadata only, never values |
| `secret_request` | `POST /api/agent/secret/request` | `TerminalManager.requestSecret` + messages | W | an agent **asks a human about a credential KEY** — carrying only the KEY + reason, never a value, so nothing sensitive hits the transcript. **Auto-detects `mode`:** `provide` (key not in vault → human types the value; the inverse of `secret_put`), `access` (key EXISTS but scoped away → human grants; the server re-scopes the existing sealed value to the agent, no re-type) or `rotate` (arg `rotate:true` — the agent HOLDS the key but its value is being rejected → human types a replacement). Short-circuits `exists` if the agent can already `getSync` the key **and isn't rotating**, `duplicate` on an open request for the same key+agent (dedup via `json_extract`), else posts a `secret.request` card to owner/admins; audited `secret.requested` (+`mode`, +`locations` for a rotation). Human resolves via `POST /api/secrets/requests/:id/fulfill` (owner/admin): **provide** seals a typed value under the agent's principal (default; or `*`); **access** copies the existing value to the agent's principal (`grantRead`, default on) — agent-scoped, not widened; **rotate** overwrites the typed value across EVERY principal holding the key (re-derived at fulfil time; 404 if the key vanished meanwhile) and audits `secret.request.rotated`. All can `setAssignedAgents` to inject into the agent's shell at launch — rotate MERGES the requester in rather than replacing the set. VALUE never audited (only key/principal/mode/injected). Dismiss via `…/dismiss`. Delivery: `secret_get` immediately, or the injected shell env var next session |
| `connection_request` | `POST /api/agent/connection/request` | `TerminalManager.requestConnection` + messages | W | an agent **asks a human to CONNECT a Composio app** it needs — carrying only the toolkit slug + reason + scope, never a credential (a human finishes the browser OAuth). **Scope defaults to `personal`** (connected under the run's `run_as` member, for their own account); `company` is a shared connection every agent can use — only for genuine org resources. Requires a workspace Composio key. Personal needs a run-as member (a company-identity run gets steered to `company`). Short-circuits `exists` if the toolkit is already `ACTIVE` for the target entity (`listConnectedAccounts`), `duplicate` on an open request for the same toolkit+scope+agent, else posts a `connection.request` card — to the **member** for personal (only they can OAuth their own account), the **admins** tier for company; audited `connection.requested`. Human resolves via `POST /api/connections/requests/:id/fulfill` (company ⇒ owner/admin; personal ⇒ that member only): `initiateConnection` under the right entity (`serviceUserId` / member email) and returns the hosted OAuth link; audited `connection.request.fulfilled`. Dismiss via `…/dismiss` (`connection.request.dismissed`). Delivery: LIVE. The personal `composio` / company `composio-company` router session is minted per launch but resolves connections at call time, so an account connected mid-run is reachable at once. Both console connect routes register a watch (`TerminalManager.watchConnection`, polled off the scheduler tick), and every live session holding that shelf gets a notice naming the server and the account on its next governed tool call or prompt (`src/edge/connection-notice.ts`). An `exists` answer is server-composed (`connectionExistsMessage`): which server holds which account, not "next session" |
| `github_refresh` | `POST /api/agent/github/refresh` | `GithubIdentity.forceRefresh` | W | recover a live run whose injected `GH_TOKEN` (the run-as member's ~8h user token) went bad mid-flight. FORCES a refresh now (unlike the launch-time `ensureFresh`, which only fires within the expiry skew) via the stored `ghr_` refresh token, and RETURNS the fresh token so the agent can `export GH_TOKEN=…` (env can't be mutated from outside the process; the git credential helper + `gh` read `$GH_TOKEN` at call time). The token is the run's OWN identity, already injected at launch — no new exposure. Run-as-scoped: resolves the member from the session (`no_member` for company/bot runs). Typed non-ok statuses tell the agent to STOP retrying and have the human re-link GitHub: `not_connected`/`no_refresh_token`/`not_configured`/`failed`. Audited `github.token.refreshed` / `github.token.refresh_failed` (`via:'agent'`, never the token) |
| `github_token` | `POST /api/agent/github/credential` | `GithubIdentity.ensureBotToken(…, org)` | W | get a company-bot token for a NAMED ORG — the `gh` half of multi-org (`docs/github-multi-org-plan.md`). A bot token covers ONE installation; plain `git` already resolves the right one per repository through the session's credential helper, but `gh` reads `GH_TOKEN` and ignores credential helpers, so it is stuck on the primary org. Returns the token for the agent to `export GH_TOKEN=…` before a `gh`-only operation (`gh pr create`, `gh issue`, `gh api`) in another org, and says plainly that it REPLACES the ambient token for the rest of the shell. Typed refusals: `not_installed` (the App isn't on that org — not retryable, ask an owner to install it), `member_identity`, `not_configured`. **Only when `GH_ORG_TOKEN=1`** — set at launch when the App spans several orgs AND the run is on the bot lane; deliberately withheld from a run acting as a human who linked their own GitHub (their user token already spans their orgs, and a bot token would re-author their work as the bot) and from single-org tenants. Shares the route + the member guard with the git credential helper. Audited `github.bot_token.minted` (`via:'credential-helper'`) on a real mint only — a cached hour-long token is reused silently |
| `slack_reply` | `POST /api/agent/slack/reply` | SlackSocket | W | only when `SLACK_REPLY=1` (chat-triggered) |
| `discord_reply` | `POST /api/agent/discord/reply` | DiscordSocket | W | only when `DISCORD_REPLY=1` (chat-triggered) |
| `slack_react` | `POST /api/agent/slack/react` | `SlackSocket.react` → `reactions.add`/`remove` | W | add/remove an emoji on the message that STARTED the bound thread (👀 working → ✅ done). Target = the `slack_threads` root, never agent-supplied; idempotent; needs the `reactions:write` scope. Audited `slack.react`/`slack.react.failed`, no policy gate (same posture as `slack_reply`). Only when `SLACK_REPLY=1` |
| `discord_react` | `POST /api/agent/discord/react` | `DiscordSocket.react` | W | the Discord analogue — a guild-thread binding resolves to (parent channel, thread id = starter message). Audited `discord.react`. Only when `DISCORD_REPLY=1` |
| `telegram_reply` | `POST /api/agent/telegram/reply` | TelegramSocket | W | only when `TELEGRAM_REPLY=1` (chat-triggered); posts back into the bound Telegram chat as a reply, plain text |
| `clickup_reply` | `POST /api/agent/clickup/reply` | ClickupIngress | W | only when `CLICKUP_REPLY=1` (ClickUp-triggered) |
| `slack_send` | `POST /api/agent/slack/send` | `SlackSocket.sendToChannel` | W | proactive post to any channel by id/name; auto-joins public channels; optional `thread_ts` posts INSIDE a thread (the result names the ts of what was posted — the only way a run that opened a thread with `slack_send` can answer a reply under it); audited `slack.send`; only when `SLACK_EGRESS=1` (Slack configured) |
| `slack_dm` | `POST /api/agent/slack/dm` | `SlackSocket.dmMember` | W | proactive DM by Slack user id or email; audited `slack.dm`; only when `SLACK_EGRESS=1` |
| `discord_send` | `POST /api/agent/discord/send` | `DiscordSocket.sendToChannel` | W | proactive post to any channel by id; audited `discord.send`; only when `DISCORD_EGRESS=1` (Discord configured) |
| `discord_dm` | `POST /api/agent/discord/dm` | `DiscordSocket.dmMember` | W | proactive DM by Discord user id; audited `discord.dm`; only when `DISCORD_EGRESS=1` |
| `image_generate` | `POST /api/agent/image/generate` | `TerminalManager.generateImage` → `ImageBackend` + `ArtifactStore.ingest` | W | text→image (Claude can't draw natively). Governed as capability `image.generate` with `amountUsd`=estimate (the money-cap `never` rule applies), then the vendor call (OpenRouter default / Atlas alt, `resolveImageBackend`); each image is `ingest`ed into the Library (`kind:'image'`, folder `generated-images`) + an owner-scoped inbox card; audited `image.generated` with the REAL cost (OpenRouter `usage.cost`) else the estimate. Only when `IMAGE_GEN=1` (a backend key set in Settings → Integrations) |
| `image_edit` | `POST /api/agent/image/edit` | `TerminalManager.editImage` → `ImageBackend.editImage` + `ArtifactStore.ingest` | W | edit / upscale / preset an EXISTING image (source = a Library artifact id, a working-folder file, or an http(s) URL) → saved as a NEW Library image (source never changed), returns the new id. `prompt` transforms it, `scale` (2/4) upscales, `operation:"remove-background"` returns a transparent PNG. Governed as capability `image.edit` (`amountUsd` estimate, money-cap rule) then the vendor call; audited `image.edited`. Exposed with `IMAGE_GEN=1`, but the edit/upscale backend needs an **Atlas** key |
| `video_generate` | `POST /api/agent/video/generate` | `TerminalManager.generateVideo` → `VideoBackend` + `VideoJobStore` + `ArtifactStore.ingest` | W | text→video (async). Inputs beyond `prompt`: `image` (seed), `referenceImages` (reference-to-video), `aspectRatio`, `params` (model-specific, verbatim). On Atlas these are mapped onto the model's OWN published Input schema (`buildAtlasVideoBody` — field names differ per model and an unread field is silently dropped, so an input with no home is an error, not a no-op). Governed as capability `video.generate` with `amountUsd`=per-second×duration estimate (money-cap rule applies), then SUBMITS to the vendor (fal.ai default / Atlas alt, `resolveVideoBackend`) and persists an opaque job handle to `video_jobs`. Renders take minutes: a brief in-call poll catches the fast case, else returns `{status:'rendering', jobId}`; the **Automations-tick poller** (`pollVideoJobs`) finishes it — downloads the mp4, `ingest`s it (`kind:'video'`, folder `generated-videos`) + an owner inbox card, audits `video.generated` (cost = estimate; video is per-second, rarely in-band). Only when `VIDEO_GEN=1` (fal/Atlas key set) |
| `video_understand` | `POST /api/agent/video/understand` | `TerminalManager.understandVideo` → `VideoBackend` (multimodal) | W | WATCH a video and return a TEXT answer (video→text) — Claude can't see video natively; also handles a still with `kind:"image"`. `video` = a Library artifact id, a working-folder file, or an http(s) URL; optional `prompt` for what to find out ("summarise", "transcribe on-screen text"). No artifact produced. Governed as capability `video.understand` (`amountUsd` estimate, money-cap rule); audited `video.understood`. Only when `VIDEO_UNDERSTAND=1` (set when an **Atlas** multimodal key is configured) |

75 always-on tools + 18 conditional (the conditional ones — `answer`, `retro_propose`/`retro_block`/`retro_withdraw`, `slack_reply`/`discord_reply`/`telegram_reply`,
`slack_react`/`discord_react`,
`slack_send`/`slack_dm`, `discord_send`/`discord_dm`, `image_generate`/`image_edit`, `video_generate`,
`video_understand`, `github_token` — are exposed only when their env flag is set, i.e. the run is
chat-triggered, the backend/integration is configured, or (for `github_token`) the workspace App spans
several orgs). Read-only tools carry `annotations.readOnlyHint`; `forget`
carries `destructiveHint`. All schemas set `additionalProperties:false`; enum fields (`type`,
`outcome`) and numeric bounds (`importance`, `limit`) are constrained in-schema.

### Media tool resilience — timeouts + retries (`image_generate` / `image_edit` / `video_generate`)

Both media backends share `src/edge/vendor-fetch.ts` (`timedFetch` + `withRetry` + `VendorError`) and
treat every vendor call as fallible:

- **Timeouts (`AbortSignal.timeout`).** No call can hang a tool: **30s** on submit, **15s** per prediction
  poll, **60s** on the media download. A hung socket aborts and becomes a retryable error.
- **Bounded retry with backoff + jitter (3 attempts).** The submit and the download are retried on
  **transient** failures only — a network error/timeout, a **429**, or a **5xx**. Backoff is exponential
  with full jitter (~0.2s → ~4s cap).
- **Poll blips are tolerated, not fatal.** For images, a transient poll error keeps polling until the 90s
  render deadline. For **video** (polled across Automations ticks), a transient poll error returns
  `rendering` so the job survives and the **next tick re-polls** (bounded by `VIDEO_MAX_POLLS` / TTL),
  instead of the old behavior where one blip marked the whole render `failed`.
- **What is NOT retried (a real answer, surfaced as-is).** Any **4xx** (bad request / content-policy
  rejection), an explicit vendor **`failed`/`error`/`cancelled`** prediction status, or a **rejected model
  id**. Retryability is decided in one place — `VendorError.retryable` — and the image model-fallback path
  (`withModelFallback`) keys off the same error, so a bad default model still falls back to the built-in
  rather than being retried blindly.
- **Actionable image timeout.** When the 90s image render deadline is hit, the error says how long it
  waited and that the prediction (by id) *may still be in flight* — "check the Library before
  regenerating" — not a bare "timed out".
- **Error attribution.** A failure carries the **vendor** and a **retryable** flag out through
  `TerminalManager.generateImage`/`editImage`/`generateVideo` to the tool response, which prefixes the
  **actual tool** name (`image_generate error: …` / `video_generate error: …`, not `memory error: …`) and
  appends whether a plain retry is worthwhile. So the agent retries the transient ones and fixes the input
  on the terminal ones instead of guessing.

### Inbox scoping — a session's cards are addressed to its owner

Every session's inbox cards — an agent's `update`/`report`, its `ask` question, a `notification`
("Claude is waiting"), a published `artifact`, and the approval card the gate raises — are **addressed
to the session's owner** (its `run_as`, else the member who spawned it) via the `sessionOwner`
audience, not left un-addressed. This is what stops an owner/admin from being flooded by *every*
member's and admin's session activity: the default Inbox (`GET /api/messages`, scope `mine`) shows a
viewer only the cards addressed to them, so a session is "allocated" to one human. Owner/admin can flip
to `scope=all` for the oversight view (every session's cards); a plain member always sees only their
own. Approval cards/DMs route through `approvalAudience` (`src/governance/recipients.ts`): the session
owner alone when they hold approval authority for the level (an admin self-approving their own run),
else they escalate to the full approver tier — so admins stop DMing each other about self-approvable
sessions.

**Reaching someone other than the owner** is `ask_human` with `to` set to that teammate: it writes a
card addressed to them, DMs them, and — unlike the retired one-way `notify` — is answerable, so the run
gets the reply back. `notify` existed for the fire-and-forget case and was used **22 times in 2,523
memories on one live tenant and 37 in 10,907 on another**: agents reached for the tool that could not
strand them. It was retired in v0.414.5, which also un-shadowed the Notification-hook route it had been
sitting on since v0.95.0 (see `POST /api/notify` below).

### Review requests → the admin tier gets DMed (one centralized path)

The "agent asks a human to approve X" family — `secret_request` (its *provide*, *access* and *rotate* modes),
`skill_propose`, `skill_request`, `host_propose`, `policy_propose` — all post an **owner/admin-addressed
review card** (`admins` audience) AND fire an out-of-band **Slack/Discord DM to the admins**, so a
pending request reaches a person instead of sitting unseen until someone opens Settings. This is the
review-side twin of the approval/question/task notifiers. All of them route through **one** helper —
`TerminalManager.postReviewCard` (writes the card + fires the `reviewNotifier` in a single place) —
wired in `src/tenant-registry.ts` to `notifyReview`, which resolves the `admins` audience via
`resolveRecipients` and `deliverDM`s a message carrying the card's title + a deep-link to the relevant
console page (Secrets / Skills / Connections / Policy). Best-effort + audited once (`review.notified`);
the card is always written even if the push fails. Add a new review type by giving `postReviewCard` a
new `kind` and an entry in `REVIEW_PRESENTATION` — no per-tool notification wiring.

### `secret_request` — ask a human about a credential KEY (no paste)

When an agent needs a credential, it `secret_request`s the KEY (with a reason) rather than asking a
human to paste the value into chat — where it would land in the transcript. The request never carries
a value, so nothing sensitive touches the transcript, audit, or the card. It **auto-detects three modes**
so the agent doesn't have to know which case it's in, and posts a `secret.request` card to owner/admins
(Inbox + a **Secrets → Agent requests** review section):

- **provide** — the vault doesn't have the key (the inverse of `secret_put`). The human types the value
  into a password field; it is sealed under the requesting agent's principal (default — only that agent
  can `secret_get` it) or tenant-wide `*`.
- **access** — the key already **exists** in the vault but under a principal this agent can't read
  (another agent, or a person). The human **grants** access: the server reads the existing sealed value
  inside the process and writes a copy under the requesting agent's principal (`grantRead`, default on)
  — the value is never re-typed or shown, and the grant is **agent-scoped**, not widened to everyone.

- **rotate** — the agent **can** read the key but the value is dead (expired token, revoked key, rotated
  upstream). Reached only on an explicit `rotate: true`, because the `exists` short-circuit below
  otherwise answers "you already have this" — useless precisely when the value it has is the broken
  thing, leaving a human delete-then-add as the only route. The human types a **replacement**, which
  overwrites **every principal holding that key** (re-derived at fulfil time, not read off a card that
  may be hours old). Whole-key by design: a half-rotated secret is worse than a missing one, because the
  agents still resolving the stale copy fail against a credential that *looks* present. Injection
  **merges** the requester into the assignment list rather than replacing it (the provide/access lanes
  set it outright, which for a key several agents already share would silently un-inject them). Audited
  `secret.request.rotated` with the principals touched, never the value.

Every mode can also inject the value into the agent's shell at launch (reusing `secret_assignments`).
It short-circuits `exists` if the agent can already resolve the key (unless rotating), and `duplicate`
on an open request for the same key. A `rotate` for a key the vault doesn't hold has nothing to replace,
so it degrades to `provide`; a `rotate` outranks `access`, since an agent can hold a key by shell
injection *without* `secret_get` rights and must still be able to report it dead. Delivery: `secret_get`
once resolved, or the shell env var on its next session if injected. (Caveat, same as the rest of the
vault's per-principal model: an access grant copies the value — a **rotation** covers every copy, but a
console-side edit of one principal's row still does not propagate to the others.)

### `secret_put` / `secret_get` — the shared credential handoff

The A2A way to pass a password/API key/token between agents **without the value ever touching a
durable plane**. Agent A `secret_put`s a value under a KEY (stored tenant-wide, encrypted at rest);
it tells agent B the key NAME (in a task/message/report — a handle, never the value); B `secret_get`s
it and uses it read-once. The design invariant: the plaintext lives only in the vault row and the
live `secret_get` response — it is deliberately kept out of `gate.attempt`/audit, the approval card,
and the policy args (all of which persist). `secret_put` is **approval-gated** (`secret.put` → `ask`
admin in the default policy) and blocks the call until a human decides, unless an owner/admin is
already attending the run (governance P5 auto-clear). `secret_get`/`secret_list` are allow+audit.
`secret_put` on an EXISTING key is an in-place **replace** (the vault write is an upsert), not an
error — so an agent that holds a fresh value never needs a delete-then-add. Because that silently
re-points every agent resolving the key, the replacement is declared rather than assumed: `replaced` is
in the `gate.attempt`/classify args (so a workspace can write a policy rule on it), the approval card
reads `REPLACE secret "X"` and names when/by whom it was last set, and the audit carries `replaced` +
the prior `updatedAt`/`updatedBy`. Still metadata only — neither value appears anywhere.

Because the scope is shared (tenant-wide `*`), any agent can read any stored key — only put things
meant for the team, and manage/rotate them from the console **Secrets** page (agent-written keys show
`updated_by = agent:<id>`). Not yet done: generic cross-plane redaction (scrubbing a leaked value out
of memory/KB/inbox if an agent ignores the read-once guidance) — tracked as a follow-up.

Complementary admin path (not an agent tool): from **Settings → Secrets** an owner/admin can *assign* a
stored secret to specific agents (`PUT /api/secrets/agents`, `secret_assignments` table), and the OS
injects it as a shell env var into each assigned agent's session at launch — the central-grant inverse of
a manifest's `shellSecrets`, so a plain CLI (`gh`, `psql`) authenticates. Injection only: an assignment
does **not** widen `secret_get` read access.

### `schedule` — governance model

A scheduled run is a **time-shift of work the agent is already authorized to do**: same agent, same
run-as identity, just later. So it takes **no fresh approval** — but it's bounded against runaway use:
1 minute ≤ horizon ≤ 30 days, and ≤25 pending (enabled, unfired) one-shots per agent
(`SCHEDULE_*` in `automations.ts`). Each one is a normal `type:'once'` automation row, so it's
**transparent** (shows in the console Automations page), **auditable** (`automation.scheduled` /
`automation.fired`), and **reversible** (a human, or the agent via `unschedule`, can cancel it). The
scheduler `tick()` fires it once when due, then disables it. Recurring (cron) schedules remain
human-only. A future tightening could classify `schedule` through Policy for workspaces that want
sign-off on deferred runs.

### `agent_create` / `agent_get` / `agent_update` / `agent_propose_update` / `agent_history` / `agent_revert` — governance model

`agent_create` is the **agent-author's** build tool (the default *System* agent provisioned by
`src/edge/agent-author.ts`), though — like the Tasks tools — it's the general **delegation surface**
available to any agent. Creating an agent **definition escalates nothing**: the new agent still passes
every side effect through the gate, and only a **human** can run or assign it (spawn is role-gated). So
it follows the same **auto-apply + audited** posture as `kb_write` / `task_create` — no approval card —
emitting `agent.created` with `principal: agent:<id>`. Guard: strict id validation + collision check.
The new agent's `policyContext` is the tenant's enforced ruleset (`os.policy.id`), never a hardcoded
label. An optional `shellSecrets` (vault KEY names) declares the env vars the agent needs in its shell;
it declares intent only — the value is injected only when the vault grants that key to the agent, the
same as a console-declared `shellSecrets`, so it widens nothing.

`agent_update` / `agent_history` / `agent_revert` are the **self-improvement** loop — an agent refining
its OWN listing (description, starter prompts, category, icon, tuning) and CLAUDE.md system prompt when it
notices a recurring gap. They are **self-only**: the target is always the calling session's agent (a body
`id` must equal it), so **no agent can rewrite another agent's prompt or tuning** — that cross-agent side
effect would skip the gate. A human edits any agent from the console. Safety here is not an approval card
but **reversibility** (like the KB): every edit — by the agent or a human console edit — snapshots a full
revision into `agent_revisions` (`src/state/agent-revisions.ts`), so any change is auditable
(`agent.config.updated` / `agent.config.reverted`) and one-click / one-tool revertable; the console
**agent page → Revision history** panel is the human rollback. `agent_update` only touches agents under the
data home (bundled examples can't be edited) and rewrites only the fields the caller supplied. A future
tightening could classify CLAUDE.md/model self-edits through Policy for workspaces that want sign-off.

#### Editing a prompt safely — what the write tools enforce (shared by both lanes)

`claudeMd` REPLACES the entire system prompt. Until v0.316.0 that was the only way to change it, and there
was no way for an agent to READ the document it was replacing — a combination that produced two
prompt-clobbering incidents in one live session: a cross-agent proposal that submitted a 3,145-char
*fragment* over a 9,493-char prompt (with a note asking the owner to merge it by hand, which the API has
no way to honour), and a self-edit that retyped a 240-line prompt and silently dropped a section. Both were
recovered from `agent_revisions` — that safety net is the reason they were an inconvenience rather than a
loss. Four guards now stop them at the source, in `src/state/agent-edit.ts` and shared by `agent_update`,
`agent_propose_update` and the owner-approve route:

- **A read counterpart.** `agent_get` returns the target's current CLAUDE.md verbatim. Safe editing was
  previously impossible *by construction* unless the agent happened to know the on-disk path and have
  filesystem access — incidental knowledge, not part of the tool contract.
- **Patch mode, preferred over replacement.** `claudeMdEdits: [{oldString, newString}]` (harness-`Edit`
  semantics: each anchor must match **exactly once**, else refused as ambiguous or stale) and
  `claudeMdAppend`. Most real edits are additive; full replacement is now the escape hatch, not the only
  door. `resolveClaudeMd` returns `text: undefined` for a request that touches no prompt at all — callers
  must not confuse that with "replace it with the empty string".
- **Optimistic concurrency.** `agent_get` hands out a `baseHash`; passing it back makes a stale or
  concurrent read a **conflict** rather than a silent clobber. Cross-agent proposals additionally pin the
  `baseHash` onto the review card. A card written as a **patch** also stores the patch, so if the target
  moved while it waited, approving re-applies the patch to the CURRENT prompt (`rebaseProposal` → `rebased`;
  the review list shows the rebased text) and refuses with `conflict` when an anchor no longer exists —
  two patch cards approved back to back both survive. Only a **full replacement** on a moved prompt still
  returns `staleBase` + a warning (it applies — the owner may want it — but is never silent about it).
- **One pending proposal per (proposer, target).** A newer `agent_propose_update` for the same target
  marks the proposer's older open cards `superseded` (audited `agent.update.proposal.superseded`; the
  reply tells the agent), mirroring `skill_propose`. The 10-open cap counts other targets only.
- **A destructive-edit guard, on shape not authorship.** `assessClaudeMdEdit` flags a rewrite that deletes
  **>20%** of the prompt or drops an existing `#` heading. On the self-edit lane that's refused unless the
  caller passes `confirmRewrite: true`; on the cross-agent lane it **forces the gated lane regardless of
  maturity tier**, as does a proposer's first-ever edit of that particular target. Maturity predicts
  *intent*, not correctness of transcription — a maxed-out proposer submitting a fragment looks exactly
  like an accident. The diff stat (`−6,348 chars`, dropped section names) rides on the approval card so a
  human sees the damage without opening the document. `dryRun: true` reports the lane and the diff stat
  while writing nothing, which is what makes these rules discoverable instead of surprising.
- **A size budget, because self-improvement only appends.** `assessClaudeMdSize` refuses any agent-driven
  edit (self lane AND proposals, before any tier or card) that would GROW a CLAUDE.md past
  `CLAUDE_MD_BUDGET` (40,000 chars); shrinking is always accepted, `confirmRewrite` does not override it,
  and a human editing in the console is not capped. The refusal tells the agent where content belongs
  (procedure → `skill_propose`, reference → `kb_write`, one-off fact → `remember`); `agent_get` and every
  successful edit carry a note at ≥80% of the budget or over it. Audited `agent.claudemd.over_budget`.
  Motivation: on globex, `onboarding-assistant` reached 400k chars over 34 self-edits and `qa` 98k over 61
  (fleet median ~11k) — past Claude Code's 150k instruction budget, with every run paying for every rule.

**The reply is composed server-side.** Both write tools return the server's `message` verbatim rather than
composing their own sentence. An MCP server is spawned per session and lives as long as it, while the lane
is chosen by the long-running server — so a client that writes its own outcome text keeps asserting the
*old* behaviour after a server upgrade. That is precisely how a live session reported "NOTHING changes
until an owner approves it" about an edit the newer server had already applied: the truthful branch had
shipped, but that session's MCP process predated it. Composing the sentence where the decision is made
means a stale session can only be *silent* about a new outcome, never *wrong* about it — the worst failure
here is not a bad edit (those are revertable) but an agent confidently telling a human the wrong thing
about system state. Every response also carries a typed `outcome`
(`applied` | `pending_approval` | `dry_run` | `refused`) plus `bytesBefore`/`bytesAfter`/`rev`.

`agent_propose_update` is the **cross-agent** counterpart. Rewriting **another** agent's system prompt is a
genuine side effect on a different principal — a lateral-privilege / prompt-injection vector if left
ungated (agents don't share a trust level; the target may hold different `shellSecrets`/assignments). What
a proposal is *worth* is therefore decided by the **proposer's own track record**: its maturity score
(`src/state/agent-stats.ts` — autonomy × (1 − denialRate) × volumeConfidence) is compared against the
workspace `AgentProposalTrust` tiers (`src/types.ts`, stored in settings, edited in **Settings → Runtime →
Cross-agent edits**, `GET`/`PUT /api/settings/agent-proposal-trust`):

| proposer maturity | outcome |
| --- | --- |
| `< minMaturity` (default 0.40) | **refused** at `TerminalManager.proposeAgentUpdate` — no write, and no card either (an unproven agent doesn't get to fill a human's queue). Audited `agent.update.proposal.blocked`. |
| between | **propose-don't-apply**, the `policy_propose` / `automation_propose` pattern: the loopback call writes **nothing**, it posts an owner-addressed `agent.update.proposed` card carrying the field delta + rationale + the proposer's maturity. Application is **owner-only, and the owner must be able to run the target** (`os.team.canRun`) — an admin cannot approve. |
| `≥ autoApplyAt` (default 0.80, `autoApply` switchable off) | **applied immediately**, no human in the loop; an admin-addressed `notification` card reports it after the fact and names the revision to revert. Audited `agent.update.applied`. |

The top tier is deliberately expensive to reach: maturity multiplies in `volumeConfidence = runs/(runs+8)`,
so 0.80 is unreachable below ~32 runs and additionally needs near-perfect autonomy and a clean denial
record. Operators who want the pre-tier behaviour set `autoApply:false`, which keeps every proposal
owner-gated while retaining the floor.

All three lanes share ONE write path — `applyAgentEdit` in `src/state/agent-edit.ts` (sanitizers + disk
write + `os.registerAgent` + `AgentRevisions.commit`) — so an auto-applied edit is validated and
snapshotted exactly like an owner-approved one, and is equally revertable from the Revision history panel.
Authorship distinguishes them: `agent:<proposer>` on the auto lane, the approving owner (with a summary
naming the proposer) on the gated one. Same target guards as `agent_update` (user-home claude-code agents
only, never `id === self`), plus a 10-open queue cap and identical-delta dedupe. The console surfaces open
proposals on the **agent page → "Proposed edits from other agents"** card (owner-only, with a full
CLAUDE.md before→after).

### `goal_list` / `goal_get` / `goal_propose` / `goal_update` — the strategic layer

Goals are the tier **above** the task board — the tenant-wide, human-owned *direction* the whole fleet
orients to: **Goal → Task → session**. Agents **read** freely (`goal_list`/`goal_get`, which also carry the
console deep-link `…/#/goals/<id>` so an agent can hand a human a clickable link), **propose new** directions
(`goal_propose`, always a `draft`), and **edit existing** goals under a maturity tier (`goal_update`). The
load-bearing steering-wheel acts — activating, abandoning, or reopening a goal, or claiming an unfinished one
is done — stay human decisions even for the most trusted agent.

- **Read** — `goal_list` (filter by `status`/`query`) surfaces the active direction so an agent can orient
  its work toward a goal; `goal_get` returns one goal + its full activity timeline + **derived progress**
  and the tasks linked to it. Progress is never a hand-maintained number: `GoalStore.progress` computes
  `% = done ÷ non-cancelled linked LEAF tasks` (a task with sub-tasks is an umbrella, so only its leaves
  count — no double-counting), so the bar can't rot. The **active** goals are also injected into every
  agent's prompt at launch (`buildCompanyMd`, toggle Settings → `injectGoals`), so "what direction does
  this serve" needs no round-trip — `goal_list` is just the live equivalent.
- **Propose** — `goal_propose` drafts a `draft`-status goal (NOT active: not injected into prompts, not a
  planner trigger — inert until a human activates it) and posts a `goal.proposed` inbox card to admins;
  `owner` = the run-as human (delegation passthrough). Like `kb_write` / `task_create` it's **auto-apply +
  audited** (`goal.proposed`), not gate-suspended — the draft is harmless until promoted, and the append-only
  `goal_events` log is the safety net.
- **Edit** — `goal_update` changes an EXISTING goal, keyed on the proposer's **maturity** against the shared
  `agentProposalTrust` tiers (the same config that governs `agent_propose_update` — Settings → Runtime →
  Cross-agent edits): below `minMaturity` (0.4) → **refused**; middle band → a `goal.update.proposed` review
  card, **nothing applied**, an owner/admin approves at `POST /api/goals/proposals/:id/approve`; at/above
  `autoApplyAt` (0.8) → **applied immediately** via `GoalStore.update`, owner notified after. A **"shape beats
  score"** rule (mirroring the agent path's destructive-rewrite demotion) forces the steering transitions —
  **activate / abandon / reopen-to-draft / claim-`achieved`-while-unfinished** — to the human-review lane
  *whatever* the tier; the only status change a top-tier agent auto-applies is marking a goal `achieved` whose
  linked work is already 100% done (the console's "Mark achieved" affordance). Every applied edit — auto or
  approved — is event-logged in `goal_events` (author = the agent on the auto lane, the approving human on the
  gated one), so it's revertable, and `dryRun` names the lane without writing.
  The **metric** follows its own rule: agents suggest, humans set. Every `metric` change waits for a human at
  any maturity, since an agent that could set it could move its own target. The card stores only the fields
  the agent named and lays them over the metric as it stands at approval, so a human's edit in between
  survives; readings are kept and a `metric` timeline event marks the redefinition. Pinned by
  `scripts/goal-update-guard-test.cjs`.

Linkage flows the other way through the **Tasks** tools, not a goal write: an agent connects work to a goal
with `task_create({ goalId })` / `task_update({ goalId })` (a sub-task inherits its parent's `goalId`), and
deleting a goal **detaches** (never deletes) its linked tasks — real work outlives the direction it served.
Full data model, the auto-planner that turns a goal into tasks, and the human console surface: `docs/goals-plan.md`.

## Remaining gaps (not yet exposed)

- **Delegation / sub-agents.** Largely closed by the **Tasks** plane: an agent files a task assigned to
  `agent:<id>` and either lets the scheduler tick spawn a governed session (with `autoDispatch`) or kicks
  it immediately with **`task_dispatch`** — async, durable, human-passthrough run-as (the task `owner`),
  guarded (no pile-up) + attempt-ceilinged. What's still missing is **synchronous** delegation (an agent
  blocking on another's result) and per-run budget attribution + recursion-depth limiting on the
  agent-triggered spawn path (`docs/tasks-plan.md` §9).
- ~~**Episodic self-query.**~~ **Closed** by `session_history` + `session_open`: an agent lists its own
  past runs (id/title/status/rating, own-scoped) and reopens any one — the friendly transcript timeline
  or a summary — so "have I done this before, how did it go?" is answerable alongside semantic `recall`.
- **`ask` rigidity — largely CLOSED (v0.452.0, durable asks).** A question may now carry `multi` (several
  picks, answer comma-joined), a `default`, `deadline_hours` (1–168, clamped server-side; a default with no
  deadline gets the ceiling) and a `goal`. Any of the durability fields makes the question **outlive its
  run**: the session end CARRIES it instead of cancelling (`question.carried`), the scheduler resolves it at
  the deadline to the default (`question.defaulted`) or cancels it when there is none (`question.expired`),
  and an answer that lands after the asker has finished is delivered through the **wake queue**
  (`setQuestionDeliverer` → `wakeups.enqueue`) rather than into nothing. The asking side no longer blocks
  for an hour on a durable question: it waits ~30s in case a human is right there, then parks with the
  deadline + default stated. What remains: a PLAIN question (no default/deadline) still dies with its run —
  deliberately, since nobody can answer into a dead pane — so an agent that wants an answer it can wait for
  must say what happens without one.
- **Cross-agent artifact/KB read of file contents.** `library_list` returns metadata only and is
  scoped to the agent's own outputs; reading a sibling agent's published file back has no tool.
- **No generic "perform capability" tool** — by design. Effects flow through real tools + the
  PreToolUse gate hook; `policy_check`/`list_capabilities` are preview-only.
