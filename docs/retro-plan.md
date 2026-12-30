# Retros — agents review their own day and propose changes to themselves

> **Status (2026-12-17): v1 in build** — CLAUDE.md findings only. This is the first part of the Insights
> rebuild (`insights-revisit.md` §4): the self-learning loop rebuilt on observed outcomes, with a human
> approving each change and every change measured afterwards.

## 1. Why: agents already edit themselves, with no review

Agents already rewrite their own system prompts. On northwind over the last 30 days there were
**52 `agent_update` self-edits to CLAUDE.md**, 521 `lesson.stored` events and 3 `agent.claudemd.over_budget`
refusals. Every one of those edits happened **mid-run**, as a reflex right after a painful turn, with
no human in the loop. They only ever add text. The resulting prompt growth is documented in
`insights-revisit.md` §Step 5 ("prompt shape"): globex `onboarding-assistant` grew 24x to 194KB, and
`engineer` grew 10x until it was writing essay-length PR comments.

So the missing piece is not "let an agent learn and update itself". That already happens. What's
missing is that the update be:

1. **based on evidence**: observed outcomes, not the agent's own grade of its own effort;
2. **batched**: at most one change to a prompt per day, decided while looking at the whole day;
3. **able to remove text**, not only add it;
4. **reviewed** by a human before it changes the prompt;
5. **measured**: did the problem the change targeted stop happening?

## 2. Two decisions (taken 2026-12-17)

- **The retro is the only way an agent changes its own CLAUDE.md.** While retros are enabled, a mid-run
  `agent_update` touching CLAUDE.md is **queued as a note** for that night's retro rather than applied.
  Every other field (description, tuning, skills, tools) still applies immediately. Humans editing in
  the console and the cross-agent `agent_propose_update` lane are unchanged.
- **Every v1 CLAUDE.md finding needs a human**, whatever the agent's maturity. Each agent's approve
  rate is recorded, and that record is what will later decide when auto-apply can be unlocked (§6).
  Approval is computed by the server (`approvalFor`) and never declared by the agent.

## 3. The loop

```
 nightly tick ──► evidence pack (deterministic) ──► skip? ──► retro run (the agent itself, headless)
                                                              │  session_open / agent_get / recall …
                                                              ▼
                                                    retro_propose × ≤5  ─► findings (validated)
                                                              │
                                    ONE Inbox card per retro ◄┘
                                              │
                         owner/admin approve ─┴─ reject
                                 │
                 applyAgentEdit (revision, revertable)
                                 │
       recurrence: did the cited failure come back? ──► next night's pack
```

### 3a. Evidence pack — `src/edge/retro.ts` `buildPack`

Built on the server from records the OS already keeps; no LLM is involved. It covers the window since
the agent's previous retro (default 24h, at most 7 days):

| section | source | why |
|---|---|---|
| conversations, each with verdict + basis + run ids | `outcome.ts` `deriveRunOutcomes` (Insights Step 1) | outcomes are observed, not self-graded |
| denied capabilities (count) | `audit_events` `gate.decision` effect=deny on its runs | friction it keeps hitting |
| rejected approvals | `approvals` status=rejected on its runs | a human disagreed with what it tried |
| lessons it stored | `memories` tagged `lesson` | what it was going to append to its prompt anyway |
| queued self-edit notes | `retro_notes` | the mid-run `agent_update` changes that were queued (§2) |
| prompt size, budget, runs/30d, bytes×runs | CLAUDE.md, `term_sessions` | the cost of what it carries on every run |
| **open suggestions, in full** (id, reason, evidence, the patch, whether it still applies) | `retro_findings` status=proposed | so it keeps, revises or withdraws them instead of filing them again |
| other agents' pending proposals to its CLAUDE.md | `messages` `agent.update.proposed`, open | so it doesn't duplicate or fight them |
| decided findings + their recurrence verdict | `retro_findings` | "your change from 12-14 didn't fix it" |

**Infra deaths are left out.** A conversation that failed because the runtime or the box did
(`crashed`, `died-early`, `runtime-death`: a quota or auth death, or a run that never got going) is not
something a prompt change can fix. It is counted in one line of the pack, but it is not a trigger, it isn't
listed, and it can't be cited.

**Skip rule.** No retro (and no session spawned) when the agent already has `MAX_FINDINGS` (5) suggestions
awaiting review: there is nothing it could add, and a retro every night that nobody reads is spend with no
reader. Below that cap, open suggestions don't stop a retro; it sees them in full (above) and settles them
first. (v0.510.0 skipped on ANY open finding, so a retro could never revise its own suggestion in the light
of a new day.) Otherwise, no retro unless at least one of these holds:

- a non-success conversation (`failure`, `partial`, `incomplete` or `noop`) that wasn't an infra death;
- a denial or rejected approval;
- a queued note;
- the prompt is at or over 80% of budget **on a day the agent ran**, at most once a week when it is the
  only trigger (on its own it asks the same question every night);
- an earlier finding is `ongoing`.

A quiet day costs nothing. Skipped runs are still recorded, with the reason, so "why didn't it run"
can be answered.

**Dry run on a northwind snapshot (2026-12-17, packs only, nothing spawned), 34 candidate agents × 7 days:**

| version of the skip rule | retros / week | why it changed |
|---|---|---|
| first cut | 75 (32% of agent-days) | — |
| size trigger needs a day with runs | 63 | an idle agent over budget was retro'd every night with nothing to cite |
| infra deaths excluded, size trigger weekly | **33 (14%)** | 37 of `check-resolve-tickets`' 44 weekly "failures" were quota/auth deaths and never-started runs: a retro over them would have rewritten the prompt to fix a dead account |

Backpressure isn't in that number (it depends on how fast people review), so the live rate is lower.

### 3b. The retro run

The run is **the agent itself** (it knows its own prompt and its own work), spawned headless with
provenance `retro:<retroId>`. Its tool list is narrowed for this run only
(`RETRO_TOOLS`: read tools + `retro_propose`). Narrowing the tool list only shapes what it's offered;
the gate still governs every effect. It reaches nothing outside the OS: no connectors, no Composio, no
egress/media tools, no shell secrets, GitHub token or host keys, and Claude Code's Bash, Write, Edit, web and
sub-agent tools are withheld (`--disallowedTools`). It keeps Read/Grep/Glob over its own folder and
`session_open` over its runs. The task is the method plus the pack.

The method it is given:

1. Open the cited runs (`session_open`) before believing a verdict.
2. Find **causes**, not symptoms; a change has to name the run(s) that show it.
3. **Placement rule** (learned from the four hand-migrations in `insights-revisit.md`): CLAUDE.md is
   for what fires on **every** run. A conditional procedure belongs in a skill or the KB; a fact
   belongs in `remember`. In v1 only the prompt change is a finding, and the other kinds are named
   in its `report`.
4. **Consider at least one deletion**: a rule its own evidence contradicts, a stale number, a
   duplicated section, or a dated incident narrative where a one-line rule would do.
5. At most 5 findings. Zero is a fine answer.

### 3c. `retro_propose` — one finding

| field | set by | validated |
|---|---|---|
| `title` | agent | 1–120 chars |
| `reason` | agent | required; **`evidence` must cite ≥1 session id from THIS retro's pack**, else refused |
| `action` | agent | v1: `claude_md.edit` only |
| `placement` | agent | required: why this has to be in the prompt on every run |
| `claudeMdEdits` / `claudeMdAppend` | agent | anchored patch only; a full `claudeMd` rewrite is refused; anchors must resolve; must stay within `CLAUDE_MD_BUDGET` |
| `replaces` | agent | optional: the id of one of its own OPEN suggestions that this finding revises. The old one becomes `superseded` (pointing at the revision) and the revision may also cite its evidence. Only an open finding can be revised |
| `approval` | **server** | `approvalFor(action)`: `human` in v1 |

**No two open findings on the same text.** A new finding whose anchored edits overlap an open suggestion's
(same span of the current prompt) is refused with a pointer to revise that one (`replaces`); an identical
patch is refused naming the open one. Approving one of two overlapping findings would turn the other into
a conflict, and the reviewer would have to work out which was current.

**`retro_withdraw({ id, reason })`** drops one of the agent's own open suggestions (status `withdrawn`, the
reason kept as the note), e.g. when today's evidence contradicts it or the prompt moved under it. Both
are audited (`retro.finding.superseded` / `.withdrawn`) and both update the card of the retro that filed
the original; a card whose findings were all revised or withdrawn resolves as `superseded`.

A finding stores the patch, the `baseHash` it was written against, the bytes before/after, and a
**signature**: the outcome bases + denied capabilities of the runs it names in `fixes` (a subset of
`evidence`: the runs whose failure or denial the change prevents, as opposed to runs cited for context).
Only a FAILED run gives a basis. A prune or a clarification has no `fixes`, so its signature is empty. The
signature is what recurrence is counted against.

### 3d. Review

- **One Inbox card per retro** (type `retro.findings`, addressed to admins, Inbox only with no DM:
  no agent is blocked waiting on it). The card is updated in place as findings arrive and resolved
  once every finding has been decided.
- On the agent page, the **Retro findings** card lists each finding: title, reason, evidence links,
  the patch, and the byte delta, with **Approve & apply** / **Reject**. Who can approve: an owner or
  admin who can run the agent.
- **Insights** (`#/insights`, `#/insights/<agent>` filtered) is the fleet-wide review list: every
  agent's open findings in one list, oldest first, each with **Approve** / **Reject**, plus **Approve
  all** / **Reject all** over what is showing (`GET /api/retro/pending`, `POST /api/retro/findings/bulk`).
  Bulk decisions run oldest first, so two edits to one prompt land in the order they were proposed; a
  finding whose anchor has moved is flagged *no longer applies* before anyone clicks, and becomes a
  conflict without stopping the rest. The agents list carries an amber marker with each agent's count
  (`GET /api/retro/pending/counts`). The older fleet reflection page was retired in v0.514.0.
- Approving re-resolves the patch against the CURRENT prompt. A moved anchor is a `conflict` and is
  never guessed at. The change goes through `applyAgentEdit`, so it becomes a revision and can be
  reverted from the agent's History.

### 3e. Measurement (Insights Step 4's rule: measure the card, not our clicks)

For each applied finding, count conversations after `decided_at` whose verdict is `failure` and whose
basis is in the finding's signature, plus denials under the same gate RULE (capability + reason, paths
and numbers blanked) as one of the runs it fixes. The verdict is one of:

- `untracked`: the finding names no `fixes` (a prune, a clarification, or filed before `fixes` existed);
- `too-early`: fewer than 3 scorable conversations since, and no recurrence;
- `resolved`: 0 recurrences;
- `ongoing`: it came back. This goes into the next pack as "DID NOT HOLD", naming up to 3 of the runs
  so the retro can open them and check it is the same failure before touching that text again.

Why so narrow (v0.519.1, from the first live week on one tenant): counting every non-success run made
`partial` (by design for an agent told to wait for a human's go before merging) a recurrence of every
fix it had, and counting every `shell.exec` denial scored a CI-wait fix against an unrelated
protected-path read. 28 of 91 findings read "did not hold", the next packs said so, and that agent
rewrote the same two sections three nights each. A `partial` still puts a conversation in front of the
retro; it is just not evidence that a fix failed.

The other failure mode, the prompt growing back, is tracked by prompt bytes over revisions, which
`agent_revisions` already records.

## 4. Tables

- `retro_runs`: one row per retro (normally one per agent per day; a manual re-run adds another). Holds the window, the status (`skipped | running | done`), the
  reason, the pack (JSON, including the cited-able session ids), the session id and the card id.
- `retro_findings`: the findings (§3c), with status `proposed | applied | rejected | conflict`.
- `retro_notes`: queued mid-run self-edits (`pending | consumed`).

Settings: `retro_config` = `{ enabled (default false), hour (default 2, server-local), maxConcurrent (default 2) }`.

## 5. v1 scope, exit criteria, falsifier

**In:** pack + skip rule + nightly tick + manual "Run retro now"; `retro_propose` (`claude_md.edit`
only); self-edit queueing; the findings table, card and approve/reject; recurrence; settings toggle;
`scripts/retro-test.cjs`.

**Out of v1, in this order:** `memory.*` findings → `skill.*` (new/edit/remove, routed to the existing
skill-proposal path) → `automation.*` (routed to `automation_propose`) → a per-agent auto-apply tier
unlocked by the approve rate (§6) → human corrections in chat as a pack signal.

**Falsifier before enabling on a live tenant:** run retros (`POST /api/retro/run`, `force`) on a
scrubbed snapshot of northwind for one week of history, then hand-label each finding as useful or noise.
- **Exit:** at least 50% would have been approved, and net prompt bytes across the findings are ≤ 0.
- **If findings are mostly appends:** the deletion step in the method isn't working. Fix the method
  before adding another action type.

**Falsifier result (2026-12-17, northwind snapshot, 7 days of history).** 34 agents considered, 15 retros
ran (the rest skipped: quiet or no scorable runs), each 1–3 minutes with 5–12 `session_open` calls. They
filed 47 findings: **every one an anchored edit, no bare appends**, 23 of them shrinking the prompt.
- **Net prompt bytes: −10,523** (−1.8k excluding the one agent at 119% of budget, which cut 8.7k).
- **Hand-labelled: 44 approve, 1 needs a judgment call, 2 reject (94%).** The judgment call widens the
  agent's own authority (a new action it may take unasked). One reject deletes a goal reference on a false
  premise (the goal is active), which is what `replaces` exists for. The other fixes leaked keys by writing
  vault values to a plaintext file, where the right fix is a secret assignment.
- **Spot check: 7 of 8 factual claims checked against the data held; one was false.** Findings read as
  confident whether or not they are right, so the reviewer has to check claims, not just the diff. That is
  the case for §6's per-agent record rather than a blanket auto-apply.
- **Cross-agent patterns are product bugs, not prompt fixes:** a cancelled dependency still auto-dispatches
  its dependent task (two agents); a gated send on an unattended run times out and ends the run `partial`
  with a duplicate-send risk on resume (two agents); a crash-recovery "finish the task" seed was read as
  approval to merge a PR the agent had parked for a human. A retro can only route around these; the fix
  belongs in the platform.
- Prerequisite fixes found by running it: a retro run had the agent's connectors, egress, secrets and Bash
  (v0.511.0 strips them), and `--disallowedTools` with a separate value ate the task prompt.

**Then on live:** enable on northwind only. After two weeks read: approve rate, `ongoing` vs `resolved`,
prompt bytes per agent. Retire the Improver, Dreaming's guidance injection, the topic extractor and
recommendations v1 only after retros have earned it (`insights-revisit.md` Step 6).

## 6. v2: auto-apply, earned per agent

> **Superseded (2026-12-30) by `docs/insights-plan.md` step 2.** 217 of 217 findings were approved, mostly
> unread, so an approve rate is not evidence. Edits will apply within shape limits and be reverted
> automatically when the scorecard reads a change day as worse. Retros also file **blockers** now (step 1).

v1 sends every finding to a human because there is no record to trust yet. v2 lets an agent's own
findings apply without review **once that agent's record earns it**, and takes the privilege back
automatically. It is not built until v1 has produced that record on a live tenant.

**Why not before.** The prompt is re-read on every run, so it is the highest-blast-radius thing an agent
can change. The old Insights failed because its auto-applied output got the least scrutiny
(`insights-revisit.md`). The server checks that a finding cites real sessions, not that its reasoning is
right; until a human has graded enough of an agent's reasoning, the human is the only check on it. And
neither size nor deletion makes an edit safe: a wrong deletion of an every-run rule fails silently, and
small appends are how the prompts bloated.

**Unlock (per agent, computed by the server in `approvalFor`, never declared by the agent):**
- at least 10 reviewed findings, at least 90% of them approved;
- no applied finding of that agent currently reading `ongoing` (the cited failure came back);
- the workspace setting allows it (Settings → Runtime → Nightly retros, off by default).

**Shape still gates every finding, whatever the record.** A finding goes to a human if it is destructive
(`assessClaudeMdEdit`: deletes >20% or drops a `#` heading), would end over `CLAUDE_MD_BUDGET`, changes
more than a small delta (threshold set from v1's byte distribution), or is the agent's first edit of a
section it has never touched. Same rule as the cross-agent lane: maturity predicts intent, not the
correctness of a transcription.

**Apply, then notify.** An auto-applied finding goes through `applyAgentEdit` like an approved one
(revision author `retro:<id>`), and the retro card lists it as applied with a one-click revert.

**Automatic stand-down.** A human reverting an auto-applied finding, or one of them reading `ongoing`,
returns that agent to human review. It re-earns the tier from findings reviewed after the stand-down.

**Measure it.** Recurrence of auto-applied findings vs human-approved ones, per agent and fleet-wide. If
auto-applied findings come back more often, the tier closes for everyone and the thresholds are revisited.

A retro revising or withdrawing its own unreviewed suggestion was listed here first; it needs no record
(nothing goes live without approval either way) and shipped in v0.511.0 (§3a, §3c).

## 7. Code map

- `src/edge/retro.ts`: pack, skip rule, `Retro` (tick / runFor / propose / decide / recurrence), the brief.
- `src/state/db.ts`: the three tables.
- `src/types.ts` + `src/governance/settings.ts`: `RetroConfig`.
- `src/terminal.ts`: `RETRO=1` + narrowed `AOS_TOOLS` for `retro:` runs; `postRetroCard` / `updateRetroCard`.
- `src/memory/memory-mcp.ts`: `retro_propose`; `agent_update` description notes the queueing.
- `src/server.ts`: `/api/agent/retro/propose` (loopback), `/api/retro/*` (console), queueing in
  `/api/agents/update`, `/api/settings/retro`.
- `src/edge/automations.ts`: `tick()` → `Retro.tick`.
- `web/src/App.tsx`: Retro findings card on the agent page, the Inbox card link, the settings toggle.

## Measuring whether retros help

See `docs/eval-plan.md`: the agent scorecard (Insights → Scorecard) is layer 1; per-change before/after and
replay evals follow, and retro v2's auto-apply is gated on them.
