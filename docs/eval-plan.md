# Eval plan: are the agents getting better or worse?

Retros change an agent's prompt every night (`docs/retro-plan.md`). Nothing yet says whether those
changes, or any other change, made the agent better. On the first live tenant, 160+ retro findings were
approved in one-minute batches without being read, so the human review measured nothing either. This plan
builds the measurement in three layers, cheapest first, and then lets the measurement take over most of
that review.

## What the live data says (northwind, 6 weeks to 2026-12-27)

- **Volume decides what can be measured.** Two agents run about 90 conversations a week; most run 7 to 15.
  At 10 runs a week, a weekly success rate moves by ±25 points on noise alone. Week-on-week comparisons
  per agent are not evidence, and a scorecard that shows them as trends would teach people to read noise.
- **A degraded agent went unnoticed for three weeks**, or seemed to: one agent's success rate read 14-25%
  from 71%. Nothing in the console flagged it.
- **The scorer was wrong, not the agent.** That collapse, and a 94% → 41% fall on the busiest agent, were
  both the `died-early` rule (`src/edge/outcome.ts`): an automation run under 30 s that called a tool was
  scored a runtime death, on the evidence that no such run had ever called `report`. Agents got faster:
  193 runs in six weeks finished in about 25 s with 7 to 10 tool calls and reported success, and every one
  was scored a failure. It also fed the runtime-death alert and every retro pack for those agents. So the
  first rule of this plan: **check the scorer before believing a trend it draws.**

## Layer 1: the scorecard (observational, no extra spend)

One row per agent, recomputed on demand from the runs already recorded. Nothing is snapshotted: every
week is scored by the CURRENT rules, so a scorer fix re-scores history instead of showing up as a jump in
the agent's line. `SCORER_VERSION` in `outcome.ts` names the rules a scorecard was drawn with.

Per agent:

- **Success rate** = success ÷ (scorable − noop − waiting), with a Wilson 95% interval, for each of the last six
  weeks and for two comparison windows: the **last 14 days** against the **28 days before**. `noop`
  (a run that called nothing) is shown beside it, not inside it: an automation that wakes, finds nothing
  and stops should not read as a failure, and a broken one that does nothing every time shows up as a
  noop share instead. `waiting` (its part is done, someone else has the next move) has no result yet, so it is
  left out too; before scorer v4 it was `partial` and made a slow owner look like a weak agent.
- **Cost per successful conversation** (a conversation's cost is the max of its runs: cost is cumulative
  per transcript), **approvals asked per run** and **gate denials per run** for the same two windows.
- **Unknown share**, so a rate sitting on a large residual of undecided runs is visibly weak.
- **What changed and when**: every prompt revision in the window, labelled by who made it (retro, a
  person, the agent itself, the system) and whether it changed the model or effort.

**The verdict** (`improving`, `degrading`, `steady`, `too few runs`) compares the two windows **within the
same kind of work**: runs are grouped by trigger (each automation separately, then task / poke / goal /
other), the difference is taken inside each group and combined with Cochran–Mantel–Haenszel weights. That
stops "more hard tickets this fortnight" from reading as the agent getting worse. It calls a change only
when both windows hold at least 15 comparable conversations, the 95% interval of the difference excludes
zero, and the difference is at least 10 points. Anything else is `steady` or `too few runs`, said plainly.

**One card per agent, only on a change of verdict.** Off the scheduler tick (hourly, spawn-free), an agent
that turns `degrading` gets one owner/admin card naming the drop, the kind of work it is in and the
changes made just before it. The card closes when the agent recovers. The guard is the
`scorecard.reviewed` audit event, the same pattern as the goal review, so a restart never re-alarms.

**Where it lives:** Insights gets a Scorecard tab beside the retro suggestions (`GET /api/scorecard`).

## Layer 2: did this change work? (observational, per change)

**Shipped (v0.531.0, first half):** each day an agent's instructions changed is a change point (retros
apply several edits a night, which cannot be told apart from outside). Up to 20 attempted conversations
before it are compared with up to 20 after, inside each kind of work, with the same evidence rule as the
agent verdict at a lower sample bar (8 a side); later change days inside the after-window are counted as
`overlaps`. It shows on the scorecard under each agent and goes into the agent's next retro pack as "What
happened after your recent changes", with an instruction to read the runs and consider putting the old
text back when a day reads WORSE. On the busiest tenant's first six weeks: 83 change days, 40 no clear
change, 24 too early, 18 too few runs, 1 better, none worse. The busiest agent took 21 retro edits in a
week without a measurable effect either way, which is itself the finding: most prompt edits do not move
the number, and layer 3 is what can tell a small real effect from none.

Still to do in this layer:

Generalise the retro recurrence check (`recurrence()` in `retro.ts`), which today can judge only 6 of 163
applied findings because most findings fix no specific failed run:

- Each retro finding states what would show it worked: a failure that should stop, a cost that should
  fall, a denial that should go away. A finding that can name nothing measurable is a fact correction, and
  is labelled as such instead of being counted as a fix.
- A change whose after-window is clearly worse is flagged on the scorecard and to the reviewer, with a
  one-click revert (revisions already make every prompt change revertable).

This only answers for agents with volume. For the rest it says "not enough runs to tell", and that is
the honest answer.

## Layer 3: replay evals (controlled, costs tokens)

The only layer that can say a change CAUSED an improvement, and the only one that works for low-volume
agents.

- **Eval sets from real work.** Per agent, a frozen set of 10 to 30 past tasks: recent successes (to catch
  regressions) and the failures its retros cited (to check a fix). Each item keeps the task text, the
  inputs the run saw, and what the good run did.
- **Record-only gate.** Every side effect already passes the gateway, so a replay runs the agent with the
  gate in a mode that records each intended effect and executes none, returning canned results for reads
  where it can. This is the piece to build; everything else reuses existing machinery.
- **Paired comparison.** Old prompt against new prompt on the same items, judged against the recorded good
  run (did it reach the same outcome, take the same effects, at what cost), with the bootstrap interval
  and refusal-to-call-noise logic `npm run bench:output-style` already has.
- Start with the two high-volume agents, where layer 2 can cross-check layer 3.

**Built (v0.532.0): the record-only gate and the harness.** `scripts/replay-eval.cjs` copies the tenant's DB
and the agent's folder into a scratch home and boots a server on it with `AOS_REPLAY_SANDBOX=1`: no scheduler,
no chat sockets, no hosted apps, chat tokens and identity links scrubbed, memory on the local table, and the box's
own claude login (`--pool` for the tenant's pooled logins, which on macOS needs a process that can read the
login keychain). It replays past runs' task text under two prompts (`current`, `rev:<n>`, `day:<date>`,
`file:<path>`), alternating arm order per item, and reports success, cost and recorded effects per item with a
paired bootstrap interval across items.

What the sandbox gate (`src/governance/replay.ts`) records instead of running:

- every outward effect draft mode knows (sends, posts, PR/issue writes, `git push`, POST/PUT/DELETE), plus
  deploys, workflow runs, reruns and cloud CLI changes;
- anything run on another box (ssh, `incus`/`docker`/`kubectl exec`, heredocs and input files fed to them)
  unless every step is a known read: allow-listed, not deny-listed, because a miss lands on a customer's server;
- writes into a live home or checkout, named or reached by `cd`, including through a script the run wrote;
- local code that writes over the network; connector write actions and connectors that run code elsewhere;
- any action the policy would hold for a person (nobody answers a replay); a policy deny stays a deny;
- Agentric's own tools other than reads and `report` (the hook routes them to the gate only in a sandbox).

The agent is told the action was recorded and to carry on as if it succeeded. Checked against a week of the
X
and the 30% that change something (its own watermark and reports, ticket UPDATEs, drafts, sends) were recorded.

First run (2026-12-28): one 2h support sweep replayed under the prompt from before the Dec 28 retro edits and
under the current one. Both read the real ticket DB and inbox, both reported success, and each recorded exactly
one effect, its update of the live watermark, which stayed untouched. $1.56 and $1.92, about a minute each.

Known limits: reads hit today's world, so a replay of an old incident sees the incident already fixed; the
shell classifier is text matching and can be beaten by obfuscated code, which is why the sandbox also takes away
the chat tokens, the scheduler and the live DB rather than relying on the gate alone; and claude's own
auto-memory for a replay lands under the shared login's project folder for the sandbox path.

## Closing the loop with retros

Once layers 2 and 3 exist, the approval rule changes (retro plan v2):

- A low-risk finding (a fact correction, removing stale text, a small edit within budget) is replayed; if
  it is no worse, it applies automatically and appears in a daily digest.
- A finding that makes the replay worse is rejected or reverted, and the reviewer is told.
- A human still decides anything touching safety rules, permissions or another agent, and large growth.

## Scorer audits

Every trend on the scorecard is only as good as the outcome rules under it, so the rules are checked against
blind labels: `scripts/outcome-label-sample.cjs` draws conversations no earlier round touched, stratified by
the rule that decided them; labellers who never see the derived verdicts judge each one from its task and
transcript; `scripts/outcome-label-score.cjs` scores the rules, weighting each stratum by its share of all
conversations (the strata the sample was DRAWN from, kept in the labels file as `_strata`).

**Round 4 (2026-12-27, scorer v2 → v3, `scripts/outcome-labels-4.json`).** 60 conversations from the busiest
tenant, 56 judgeable. Population-weighted agreement: **94% exact, 95% on whether the work landed**; the
agent's own report, which decides 97% of verdicts, agreed on 19 of 20. Two rules were wrong in a way the
labels made plain, and v3 fixes both: all 3 `crashed` runs and the 1 `stopped-midway` run had finished,
closing their own task hours or days before a server restart killed the pane. v3 changes 3 verdicts in the
30-day corpus, too few to move the headline. Left open for the next round: 19 runs a month report
`partial` yet close their task as done; both labelled examples were successes, too few to change the rule.

## Order of work

1. **Scorer fix + scorecard + degradation card** (this PR). Fixes `died-early` (a run that reported is not
   dead) and stops `retro:` runs being scored as the agent's own work.
2. **Scorer audit.** Done for v2 (round 4, above); repeat on fresh conversations whenever the rules change.
3. **Per-change before/after** on the scorecard and in the retro pack (done); findings state their measure.
4. **Record-only gate + replay harness** (built; first eval runs on the support agent). Next: an item set
   per agent kept frozen, and engineer replays in a scratch checkout at the original commit.
5. **Retro v2 auto-apply** gated on layers 2 and 3.
