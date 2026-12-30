# Insights: what the page is for (decided 2026-12-30)

The Insights page should answer two questions for the person running the agents:

1. **What do I need to fix?** A short list of things only a person can fix, ranked by what they cost.
2. **Are my agents getting better or worse?** The scorecard.

It should NOT be a queue of prompt edits to approve. This plan replaces that queue, in three steps.

## Why the direction changed

Three weeks of retros on the busiest tenant (northwind, to 2026-12-29):

- **217 retro suggestions, 217 approved, 0 rejected**, each waiting ~10 hours for a click. The owner said
  they approve without reading. A review step that never says no is not a check, it is a delay.
- **The edits show no measurable effect.** Layer 2 of `docs/eval-plan.md` (before/after each day of
  changes): 83 change days, 1 better, 0 worse. The busiest agent took 30 edits with no visible change.
  A controlled replay (layer 3: 8 past tasks under the prompt before and after one day of edits, 16 runs,
  $24) found no difference either.
- **Retros mostly tidy.** Net, they removed ~21 KB of prompt text. Harmless, but not learning.
- **The useful output goes nowhere.** Retro reports already say things like "NEEDS A HUMAN: the API keys
  still show in session transcripts", "the daily automation's prompt still says 5 threads, which conflicts
  with…", "the add-1click-app skill is out of date and contradicts my prompt". A retro can only file prompt
  edits, so these sit in a report nobody opens.

Part of "no visible effect" is the scorer: success is the agent's own report and nearly every run says
success, so a small real gain would not show. So the case is not "retros are useless", it is "a human
reviewing prompt edits buys nothing, and the human's attention belongs on what the agents cannot fix".

## Step 1: blockers (building now)

A retro files, besides edits to its own prompt, **blockers**: things holding the agent back that only a
person can fix. They are the Insights page's first tab.

**What counts as a blocker.** Something outside the agent's own prompt and memory that cost it real runs:
- `access`: a missing login, permission, credential or connection.
- `broken`: a connector, tool, service or script it depends on is failing.
- `guardrail`: a policy refusal that keeps stopping legitimate work.
- `config`: an automation's instructions, a skill or a KB page it cannot change is wrong or contradicts
  its prompt.
- `security`: something exposed that should not be (a secret in a transcript, a password in a command).
- `waiting`: a decision or approval nobody gave, and the work is stuck on it.
- `other`.

Not a blocker: anything the agent can fix itself (its prompt, its memory, a KB page it can edit), and
runtime deaths (quota, crash), which the scorecard already sets aside.

**The tool.** `retro_block({ title, kind, what, ask, evidence, updates? })`, retro runs only:
- `what`: what keeps happening and what it costs; `ask`: the one concrete thing a person should do.
- `evidence`: session ids from the retro's own pack, like a finding. The SERVER computes the cost from
  them (runs, dollars, first and last seen), never the agent.
- `updates: <id>`: the same blocker seen again. It adds the new runs to the open one instead of filing a
  duplicate. On a blocker a person marked **fixed**, it reopens it as **came back**. On one a person
  **dismissed**, it is refused with the person's note: the retro does not argue with a dismissal.
- At most 3 new blockers per retro. `retro_withdraw` also withdraws a blocker (e.g. it is resolved now).

**The pack.** Each retro sees its agent's open blockers and the ones a person fixed or dismissed in the
last 30 days, so it updates rather than re-files, and its brief now asks for blockers explicitly.

**The page.** Insights → **Blockers** (the default tab): every agent's open blockers, security first, then
by cost. Each shows the agent, the kind, what is happening, what to do, how many runs and dollars it has
cost, and the runs. Two buttons: **Fixed** and **Dismiss** (with an optional note the next retro sees).
The retro's Inbox card counts its blockers too.

**Measure it.** Per blocker: was it fixed, and did it stay fixed (no `came back` within 14 days)?
Fleet-wide: how many blockers are filed, fixed, dismissed, and how long they stay open. If people dismiss
most of them, the brief is wrong and gets tightened before anything else is built on it.

## Step 2: agents apply their own prompt edits, with automatic revert

Retro suggestions stop needing a person. A finding is applied when it is filed (through `applyAgentEdit`,
so each is a revertable revision), and the human sees it only in the agent's revision history.

Safety comes from measurement instead of review:
- The shape limits stay: no destructive edit (`assessClaudeMdEdit`), nothing past `CLAUDE_MD_BUDGET`, at
  most a small size change per day. A finding outside those limits still goes to a person.
- The scorecard watches each change day (layer 2). A day that reads **worse** is reverted automatically,
  and one card tells the owner what was reverted and why. A finding whose cited failure comes back
  (`ongoing`) is shown to the next retro, as today.
- Workspace switch, off by default, in Settings → Runtime → Nightly retros.

This replaces v2 in `docs/retro-plan.md` §6 (auto-apply earned per agent through approve rates): an
approve rate of 100% from a person who doesn't read is not evidence.

## Step 3: a grader that doesn't trust the agent

The scorecard's success is mostly the agent's own report, and nearly every run passes. Before its
verdicts (and step 2's auto-revert) can carry weight, runs need an independent grade:
- deterministic signals first (the work product exists: a PR merged, a reply sent, a ticket closed);
- then a cheap model grade of the transcript against the task, on a sample, audited against human labels
  the way the scorer was (`docs/eval-plan.md` § Scorer audits).

## Paused

The replay harness (`scripts/replay-eval.cjs`, layer 3) is built and stays. It is worth its ~$25 a test
for a big change (a model switch, a prompt rewrite, a new skill), not for a day of small edits. Its two
known gaps (Composio's saved-result reads are recorded rather than run; a SQL file written and read in one
command is recorded) are fixed when it is next needed.

## Code map (step 1)

- `src/edge/retro.ts`: `Retro.block`, blockers in the pack and the brief, `openBlockers`, `decideBlocker`.
- `src/state/db.ts`: `retro_blockers`.
- `src/memory/memory-mcp.ts`: `retro_block`; `retro_withdraw` takes a blocker id too.
- `src/server.ts`: `/api/agent/retro/block` (loopback), `/api/retro/blockers`, `/api/retro/blockers/:id/(fixed|dismiss)`.
- `web/src/App.tsx`: Insights → Blockers.
- `scripts/retro-test.cjs`: the blocker lifecycle.
