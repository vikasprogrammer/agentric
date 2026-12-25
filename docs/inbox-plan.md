# The Inbox — audit, gaps, and roadmap

The **Inbox** is the human↔agent message surface: the feed of approvals, questions, completions,
progress updates, notifications, artifacts, and skill proposals that agents and automations produce and
humans consume in the console. It is where the governed fleet *talks to people* — the counterpart to the
gateway (where agents *act on the world*).

This doc is the standing audit of that surface: how it's wired, the gaps found, what's shipped, and the
roadmap. Update the status tags as reality changes.

---

## 1. The spine (what's solid)

One `messages` table is the feed. Every row is one card. Two consumer surfaces read it:

- **Console** — `GET /api/messages` → `TerminalManager.listMessages(viewer)`, polled every 1.5s. The
  whole tenant feed, visibility-scoped per member.
- **Agent** — `GET /api/inbox` → `sessionInbox(sessionId)`, the agent's own session feed (the
  `check_inbox` MCP tool), so a run can read back answers/approvals/updates on itself.

Three design choices make it robust:

1. **Live status by join, not by copy.** An `approval`/`question` card doesn't store its own resolution
   — `listMessages` LEFT JOINs the `approvals`/`questions` tables at read time. So the card's status is
   always the single source of truth, and it **self-heals across a restart** even though the in-memory
   blocking waiter doesn't survive one. (`toMessage` derives `status` from the joined row.)
2. **Visibility = provenance + identity.** `canViewRow(spawned_by, run_as, viewer)`: owner/admin see all;
   a member sees what they spawned, what an automation they own fired, **and** any run that acted *as*
   them (`run_as`). A chat-triggered run is owned by the automation for provenance yet visible to — and
   owned by — the person it ran as.
3. **Per-member state.** Read + dismiss live in a `message_state(message_id, member_id, read_at,
   dismissed_at)` join keyed to the viewer, not as columns on the shared row (see §4.3).

### Message types

| type | written by | terminal? | needs human? |
|---|---|---|---|
| `approval` | the gate (policy → `approve`) | no | **yes** (approve/reject) |
| `question` | `ask` MCP tool | no | **yes** (answer) |
| `notification` | Claude `Notification` hook (permission/idle) | no | **yes** (attend) |
| `completed` | `report` MCP tool | yes | no |
| `update` | `update` MCP tool | no | no |
| `artifact` | `publish` MCP tool | no | no |
| `skill.proposed` | `skill_propose` MCP tool | no | review (in Skills) |
| `task` | Tasks lifecycle (`TaskStore` notifier) + legacy start rows | no | no (deep-links to the board) |

The first three are **"Needs you"**; the rest are **"Activity"**, shown in an archive that is closed by default (v0.520.0).

**Proposed bets are review cards (v0.526.2).** `bet.proposed`: one open card per goal, for its owner (or the admins, if
the owner cannot start a bet). It opens the goal's Bets tab and closes when no bet there is still `proposed`.

**Open review cards are "Needs you" too (v0.380.0).** `skill.proposed`/`skill.request`,
`agent.update.proposed`, `goal.update.proposed`, `automation.proposed`, `policy.proposal`,
`secret.request`, `host.proposed`, `connection.request` and `app.proposed` are the "an agent filed
something for a human to decide" family (`REVIEW_KINDS` in `web/src/App.tsx`, mirroring
`REVIEW_PRESENTATION` in `src/tenant-registry.ts`). While `status = 'open'` they are pending decisions that
change nothing until someone acts, so they render as action cards — each deep-linking to the page that
resolves it — instead of scrolling away as muted Activity rows. An `agent.update.proposed` is decidable in
the card itself (owner only, same gate the route enforces), because its review queue otherwise lives
inside the TARGET agent's settings page, which is the one place a reviewer has no reason to open. That
target also carries the flag on the **Agents roster** — a violet "N proposed" badge per agent, plus a
button in the composer header.

**Explicit-audience cards (`audience_kind`/`audience_id`).** Most cards inherit their visibility from the
session that wrote them (`canViewRow` on the session's provenance/run-as). A card can instead **name its
recipient** via an Audience (`member`/`admins`/`approvers`/`sessionOwner`) — then `canViewMessageRow`
resolves it through the same `resolveRecipients` used to DM, so the card is visible to exactly whom it
would be pinged (owner/admin always see all). This is how a **session-less** card reaches the right person:
a **Tasks** notification has no session, so it carries `audience = {member: assignee|owner}` and a
`session_id = 'task:<id>'` sentinel. See §4.10.

**Owner-scoped session cards + `mine`/`all` scope (v0.98.0 — §4.11).** Every session card
(`question`/`completed`/`update`/`notification`/`artifact`) now carries `audience =
{sessionOwner: <session>}`, and approval cards carry the `approvalAudience` (owner-if-approver, else
`approvers`). Visibility (`canView*`) is unchanged — owner/admin *can* still see everything — but
`listMessages(viewer, scope)` adds a **`mine`** default that narrows the feed to cards *addressed to*
the viewer (role-neutral: `isAddressedTo`, no owner/admin blanket pass). Owner/admin request `scope=all`
for the oversight view; a member's `mine` and `all` are identical. This fixes the flood where an
owner/admin saw — and was DMed about — every other person's session. See §4.11.

---

## 2. Write paths

All agent writes are session-secret-gated loopback calls to `/api/*` routes that sit *before* the
member-auth gate (`src/memory/memory-mcp.ts` → `src/server.ts` → `TerminalManager`):

- `ask` → `POST /api/ask` → `askQuestion` — **blocking** (~1h client-side poll of `/api/ask/:id`).
- `report` → `POST /api/report` → `report` — completion + outcome; stores an optional lesson memory.
- `update` → `POST /api/update` → `progress` — non-blocking progress note (`important` highlights it).
- `publish` → `POST /api/publish` → `publishArtifact` — snapshots a deliverable.
- `skill_propose` → `POST /api/skills/propose` — drafts an `.aos-proposed` skill + a card.
- The **gate** itself writes `approval` cards when policy returns `approve` (`terminal.ts` `gate` /
  `putSecret`).

---

## 3. Read + resolve paths

- **List:** `GET /api/messages` (console, per-viewer) · `GET /api/inbox` (agent, per-session).
- **Approve/reject:** `POST /api/approvals/:id` — role-gated by `canApprove(role, level)`.
- **Answer:** `POST /api/questions/:id` — visibility-gated by `canViewQuestion`.
- **Read (per-member):** `POST /api/messages/:id/read` · `POST /api/messages/read-all`.
- **Dismiss (per-member):** `POST /api/messages/:id/dismiss` · `POST /api/messages/dismiss-all` —
  refuses to dismiss an item still waiting on the human.

---

## 4. Gaps (ranked) and status

The recurring theme of the audit: **the inbox is a well-built passive store with weak *push*.** Items
land correctly; getting a human or agent to *notice* and *act* on them in time is the consistent
weakness. Ranked by impact:

### 4.1 Questions notified nobody — ✅ SHIPPED (v0.39.0)
Approvals DM approvers out-of-band; `ask` did not. A blocking `ask` sat unseen until its ~1h poll timed
out. **Fixed:** a `questionNotifier` twin DMs the run-as human (else the spawning member; a pure
automation → owner/admins). Audited `question.notified`.

### 4.2 The chat loop didn't close — ✅ SHIPPED (v0.39.0)
A Slack/Discord-triggered run's `report`/`ask`/approval went to the console, not back to the thread the
human was watching. **Fixed:** a `chatMirror` sink mirrors completion, questions, and approval gates
back into the bound `slack_threads`/`discord_threads` thread; no-op for non-chat runs.

### 4.3 Read/dismiss were inconsistent for a team — ✅ SHIPPED (v0.39.0)
Unread was a browser-local `localStorage` timestamp (didn't sync across a member's devices); dismiss was
a **global** column (one admin dismissing hid the row for everyone). **Fixed:** both moved to the
per-member `message_state` join. Legacy global `dismissed_at` still honored as a dismissed-for-all
fallback.

### 4.4 "Always approve" — teach the policy from an approval — ✅ SHIPPED (v0.40.0)
Every approval used to be one-shot: the same capability re-prompted every run, forever. **Fixed:** an
**"Always approve"** action on the approval card (owner-only) approves *this* attempt **and** writes a
persistent `allow` rule into the policy override, so future matching attempts pass the gate without a
card. The inbox becomes the **policy-authoring** surface — the natural place to codify "we've decided
this is fine." See §5 for the safety design.

### 4.5 No server-side timeout / escalation on stale items — ⏳ BATCH 2
The agent's `ask` gives up client-side at ~1h, but the `questions` row stays `pending` **forever** — a
human answering at hour 2 succeeds into a void; the run already moved on. Approvals block the gate hook
indefinitely. No `timeoutSeconds`, no session-liveness check on answer, no "this run already gave up"
signal. **Plan:** configurable `ask` timeout; mark the question `expired` when the run dies; on answer,
check the run is still alive and tell the human if not.

### 4.6 Nothing re-pings or digests stale items — ⏳ BATCH 2
The approval/question DM fires **once**, best-effort, errors swallowed. If the approver was offline it
never re-pings; no second-approver escalation; no "N items waiting Nh" digest. **Plan:** a scheduled
reminder pass (reuse the automations tick) that re-DMs / digests items pending beyond a threshold, with
escalation to the next approver tier.

### 4.7 Everything polls; nothing scales — ⏳ BATCH 3
Console re-fetches the **entire** tenant feed every 1.5s (no `since` cursor, no pagination, all held in
memory); the agent polls `/api/ask` every 2s. Fine now, won't scale. **Plan:** `GET
/api/messages?since=<ts>` delta + SSE push; virtualize/paginate the feed.

### 4.8 UI friction + no feed tools — ⏳ BATCH 3
Approve/reply buttons just `disabled=busy` until the next 1.5s poll (no optimistic update); errors are
`alert()`. No filter/search/grouping/threading in the feed. **Plan:** optimistic action state +
toasts; per-agent/per-session grouping; type filter + search.

### 4.10 No global "who receives this?" + Tasks didn't notify — ✅ SHIPPED (v0.63.1 / v0.64.0)
"Who is the receiver of a notification?" was re-derived in each DM notifier, and anything without a
session (a **Task**) had nowhere to route — inbox visibility was inferred purely from a session's
provenance. **Fixed in two steps:** (1) one `Audience` vocabulary + `resolveRecipients`
(`src/governance/recipients.ts`) is the single answer to "who receives this," consulted by every notifier
(v0.63.1). (2) Messages gained an explicit `audience` (the pull face of the same resolver), and
`TaskStore` gained a notifier so create/assign/blocked/done events land an **audience-addressed** inbox
card + DM for the right human — assignee or owner (v0.64.0). See §4 header for the audience mechanics.

### 4.11 Owner/admin flooded by everyone's session cards — ✅ SHIPPED (v0.98.0)
Because session cards were **un-addressed**, `canViewMessageRow` fell through to `canViewRow`, whose
"owner/admin see everything" rule meant an owner was DMed + inbox-carded about *every* member's and
admin's session — and every approval broadcast to *all* approvers, so admins pinged each other about
self-approvable runs. **Fixed:** (1) every session card carries `audience = {sessionOwner}`; the two
approval cards + `notifyApprovers` share `approvalAudience` (session owner if they can clear the level,
else escalate) — card audience == DM audience. (2) `listMessages(viewer, scope)` defaults to **`mine`**
(cards addressed to the viewer, via the role-neutral `isAddressedTo`); owner/admin opt into `scope=all`
for oversight (`GET /api/messages?scope=all`, gated by `inboxScope`). (3) The **`notify`** MCP tool
(`POST /api/notify` → `TerminalManager.notifyMember` + `setMemberNotifier`) is the escape hatch: an
agent loops in ONE named teammate (inbox card addressed to them + DM) when a run concerns someone other
than its owner. Console: an **My activity / All** toggle on the Inbox (owner/admin only).

### 4.12 Approvals could be pinged but not *decided* over chat — ✅ SHIPPED (v0.232.0)
The approval DM (§4.1's twin) was one-way: it told approvers to open the web Inbox to approve/reject —
only agent `ask` questions could be answered by replying to the DM (`answerQuestionFromChat` +
`question_dms`). **Fixed:** the symmetric approval path. `notifyApprovers` binds each approval to every
approver's DM channel in a new `approval_dms` table (keyed per approver, so a multi-approver broadcast
is unambiguous), and the DM now reads *"Reply 'approve' or 'deny' to decide."* An inbound Slack/Discord
DM reply is matched to the newest still-pending bound approval by `TerminalManager.decideApprovalFromChat`,
which reads the reply as an intent (`parseApprovalIntent` — conservative first-token/emoji match;
ambiguous text prompts for a clear yes/no rather than guessing), **re-checks `canApprove(role, level)`**
(defense in depth — a role downgrade since the DM yields `forbidden`), and settles the same gate the
console does — audited `approval.decided.viaDm`. Checked before the question path in both sockets;
unknown senders fall through to chat. Races the console cleanly (`resolve` no-ops once decided). Note:
only a **DM** reply decides — a reply in a mirrored *thread* still routes to `continueThread` (typed into
the live agent), matching the question path.

### 4.13 Every OTHER notice was still one-way — ✅ SHIPPED (v0.297.0)
§4.1 and §4.12 made the two notices that carry a pending DECISION answerable from the DM. Everything else
the OS pushes stayed one-way: an agent's **`notify`**, and the **session lifecycle** DMs (finished /
crashed / waiting). Reported from the field — an agent DM'd a design question through `notify` ("holding
the PR until you confirm") and the recipient had nowhere to reply: the card is an `update` with no reply
box, and a DM reply, once Slack's Messages tab was even on, fell through to the intent router and spawned
a **fresh** session that knew nothing about the run asking. **Fixed:** a third binding, `session_dms`,
written by `notifyMember`/`notifySessionEvent` (via the shared `bindDmRecipients`), and
`Automations.continueSessionDm` on the way back in — the DM-keyed analogue of thread continuity: deliver
into the live claude, else revive the SAME transcript. Checked after both decision paths (a pending
approval/question is the more specific claim on the same reply) and before the router.

Guards, since a session has no "no longer pending" state to expire against: a **24h window**
(`SESSION_DM_WINDOW_MS`) so a run that pinged you last month can't swallow today's unrelated DM; archived
and unresumable rows excluded; visibility re-checked against the current member (the binding proves we
DM'd them, not that they still work here); an explicit `/other-agent …` still redirects to the router.
On success the run's chat egress is pointed at the DM (`bindReplyChannel`, `INSERT OR IGNORE` — it never
steals a run already answering in a thread) so the reply comes back where the human is talking, and the
socket acks by agent name. Also fixed alongside: all three bindings now run **after** `deliverDM`, since
that's where a member with no linked Slack handle is auto-linked from their email — binding first
silently skipped exactly the people just reached for the first time. Covered by
`scripts/dm-continuity-test.cjs` (29 assertions, in `npm run test:governance`).

### 4.9 Agent can't be *pushed* an answer — ⏳ LATER
An agent only learns its question was answered by polling `ask` or remembering to `check_inbox`. No push,
no "N new replies since last check" cursor. Partially mitigated by `check_inbox`. **Plan:** an inbox
cursor per session; longer-term, a push channel into the run.

---

## 5. "Always approve" — design detail (§4.4)

**Trigger.** On a pending `approval` card, alongside *Approve* / *Reject*, an **"Always approve"** action
(shown only to a member who may approve that level).

**Effect** (`POST /api/approvals/:id/always`). Two steps in one call:
1. Resolve *this* approval as approved (unblocks the waiting run now) — always, even if the rule can't be
   added, since the run is what's urgent.
2. Add a persistent **`allow`** rule for the matched **capability** to the policy override, hot-reloaded
   (`os.policy.update`) so the next matching attempt returns `allow` and never lands a card.

**The safety story is rule *placement*** (`withAlwaysAllow` in `src/governance/policy.ts`). `classify` is
**first-match**, and the real policy's deny guardrails are *conditional* `never` rules on `*` (`when
destructive` / `when amountUsd > $moneyCapUsd` / `when deleteCount > $bulkDeleteCount`). So the new
`allow` rule is inserted **after all `never` rules**, never before them:
- a routine attempt of the capability now hits the `allow` → no card;
- a **destructive / over-cap / bulk-delete** attempt of the same capability still hits its conditional
  `never` first → **stays denied**. "Always approve email.send" stops prompting for ordinary sends but
  cannot send a destructive or over-budget one.

**Guardrails (non-negotiable).**
- **Placement preserves every `never`** — the allow goes after the last `never`, so no deny is shadowed
  (verified by the `withAlwaysAllow` smoke test: destructive/over-cap sends still deny post-rule).
- **Unconditional `never` refuses** — if a `never` with no `when` matches the capability (an absolute
  deny), the rule is *not* added; the attempt is still approved once, with a note to the human.
- **Owner-only** — adding a rule is a policy edit, so it takes the same `me.role === 'owner'` guard as
  `PUT /api/policy` (an admin may approve once but must not rewrite the ruleset). The button is
  owner-only in the UI, enforced server-side.
- **Idempotent** — a second "always approve" of the same capability is a no-op (returns `ruleAdded:false`).
- **Audited + reversible** — emits `policy.rule.added` (`from: inbox.always_approve`) + `policy.updated`;
  the rule shows in the console Policy editor where it can be removed.

**Why it belongs in the inbox.** The approval card is the exact moment a human forms the judgment "this
class of action is fine." Making them re-navigate to a Policy editor to codify it loses the intent. The
inbox becomes not just where policy *stops* the fleet, but where humans *teach* it — the governance
analogue of the memory/skill self-learning loop.

**Follow-ups.** v1 keys the rule on the capability id (workspace-wide). Later: narrow by agent or by an
arg predicate; visually distinguish a learned allow from a hand-authored one; let an admin propose an
always-rule for owner sign-off (mirrors `skill_propose`).

---

## 5b. Durable approvals (v0.501.0)

An unattended run's gate-hook waits `AOS_UNATTENDED_APPROVAL_WAIT_S` (180 s) and then fails closed, and the
run ends. Until v0.501.0 the run's end CANCELLED its pending approvals (`cancelPendingApprovals`), so a
human reaching the card later found it dead — fleet, 30 days: 57 of 88 approvals cancelled by the system
~17 min after asking, while the decided ones took ~4 h — and the next cron run raised the same card again.

- **Carry, don't cancel.** When an UNATTENDED run ends and the ender is not a person (no `@` in `by`), its
  pending approvals keep `status='pending'` and get `carried_at` (audited `approval.carried`). A person
  stopping the run, or an attended run ending, still cancels. The card stays in "Needs you" with a
  "the run has ended; approving resumes the agent" line (`FeedMessage.carried`).
- **One card per action.** `approvals.action_key` = sha256 of capability + tool + the tool input minus
  labels (`description`, `timeout`, …) — `approvalActionKey`. A later run of the same agent gating the same
  key while a carried card is open JOINS it (`approval.deduped`, same `gateId`) instead of raising another.
- **Hand back once.** `TerminalManager.sweepCarriedApprovals` (scheduler tick): a decided carried approval
  is delivered once (`delivered_at`). If a live gate-hook polled it in the last 5 s (a run that joined it),
  that run already has the answer (`approval.carried.used_live`). Otherwise an APPROVAL enqueues a pinned
  `answer` wake-up to the asking transcript (`approval.delivered`); a rejection wakes nobody.
- **Grant exactly that, once.** An approved carried approval is a one-shot grant: the next gate of the same
  `action_key` by the same agent within 24 h is allowed without a card and stamps `consumed_at`
  (`approval.grant_used`). Only the approve tier reaches this check, so it can never clear a `never` action.
- **Expiry.** A carried approval nobody decides is cancelled after 72 h (`approval.expired`).

Pinned by `scripts/durable-approval-test.cjs`.

## 5e. One "needs you", and the bell as a preview of the Inbox (v0.517.0)

The bell, the Inbox and the digest each had their own idea of what needs a person, so the bell could read 206
(all finished runs) while the Inbox listed four decisions the bell never showed. Now:

- **The server decides.** `listMessages` stamps `needsYou` (approval · question · proposed · blocked · review)
  on each card for the person looking (`decisionFor`, `src/state/open-decisions.ts`). The bell, tab title,
  sidebar badge, Inbox section and digest all count that flag. An approval you cannot clear is not yours: the
  member whose run raised it sees it in the archive (Activity).
- **The bell's number is decisions only.** Approvals, questions and blocked tasks are listed first, since an
  agent is held up on them. Finished runs, waiting sessions and alerts sit under Recent, uncounted. A crash
  from the last day adds a plain dot until the bell is opened. A click lands on the card (`#/inbox/<id>`).
- **Waiting sessions and alerts are not decisions.** They share the `notification` type and are told apart by
  `waiting`; the Inbox lists both in their own dismissable section.
- **A waiting card ends with its session.** `sweepStaleWaiting` runs with the reaper and covers crashes, lost
  panes and deleted sessions; a run that already reported no longer posts one when its prompt goes idle.
- **Prefs** choose what pops in and what Recent lists. They cannot hide a decision.

## 5d. Open decisions never age out of the feed (v0.516.1)

`listMessages` reads the newest 500 cards of the whole tenant, then filters to the viewer. On a tenant
writing 300+ cards a day that window is under two days, so pending approvals, questions, blocked and proposed
tasks and review cards vanished from the Inbox, the bell and the digest while agents still waited on them.
The feed is now that window PLUS every open decision of any age (`OPEN_DECISION_IDS_SQL`). Deliberately not
included: old activity and session `notification` ("Waiting on you") cards, which still age out — many of the
latter outlive their session. "Dismiss all" leaves every open decision in place. Pinned by
`scripts/inbox-open-decisions-test.cjs`, which also pins the query plan and the console/server kind lists.

## 5c. The Decisions digest (v0.502.0)

Every Inbox item is pinged ONCE when raised (approval/question/review DMs) and then sinks; fleet questions
took 7–35 h to answer and most `partial` outcomes were an agent waiting on a person. `src/edge/decisions.ts`
sends each person ONE DM a day listing what is still on them.

- **What counts** = the cards the feed flags `needsYou` for that person (§5e): approvals they can clear,
  unanswered questions, open `task.proposed`, task cards blocked on a person (or for no stated reason), open review cards.
- **When**: hourly upkeep tick, at/after `decisionsDigestHour` (server-local, default 9), once per person
  per day (guard = `decisions.digest.sent` / `.undeliverable` audit). Only if an item has waited ≥4 h and
  <14 d; older items are one "probably stale" footer line and never trigger (live inboxes held cards up to
  138 days old). No linked chat account → recorded once, not retried.
- **Speed**: the person's median time to decide (30 days, `approvals.resolved_by` + `questions.answered_by`);
  owners/admins also get one line per teammate with current items. `GET /api/decisions` serves the same
  model on demand. Toggle + hour in Insights → Daily digest (`PUT /api/dreaming { decisions }`), default ON.

Pinned by `scripts/decisions-digest-test.cjs`.

**PRs waiting to merge (v0.503.0)** — an open `wait_for({ pr })` (§5d) is the structured "this PR is
waiting on a merge" signal the digest had no source for. Each open PR wait becomes ONE `merge` item (🔀,
"merge or close", with the PR link) for the run-as member, or owners/admins when the run had none.

**What finished (v0.518.0)** — the digest also lists tasks (and runs) the person chose to hear about once a day.
The notifiers put the member's id in `daily` on the `task.notified` / `session.event.notified` audit row instead
of sending; `finishedFor` reads those rows since that person's last digest (at most 3 days), so it lists exactly
the DMs that were held. Finished work alone triggers a digest; a stale backlog still never does.

**DM choices (v0.518.0)** — `NotificationPrefs.dms`, one of `now | daily | off` per kind (`DM_CHOICES` in
`src/types.ts`; the console mirrors it, pinned by the test):

| Kind | Default | Choices |
|---|---|---|
| `taskDone` | daily | now, daily, off |
| `finished` / `waiting` / `started` (own sessions) | off | now, off (`finished` also daily) |
| `reviews` | now | now, daily (they are in the digest while open; with the digest off, sent now) |
| `alerts` | now | now, off |

Everything that asks for something is not configurable: approvals, questions, tasks blocked on a person, task
assignments, crashes, hand-offs, `notify`. The pre-0.518 `dm: true` switch reads as `now` for the three session
kinds. Pinned by `scripts/dm-choices-test.cjs`.

## 5d. Event-driven waits (v0.503.0)

The other side of a human gate: what the AGENT does while it waits. Before this it could end and hope
(127 "awaiting merge" reports in 14 days, never followed up) or `schedule` a check-back — 452 of those
fired in 14 days and 45% reported "still blocked, no change". `src/edge/waits.ts` + the `agent_waits`
table make the wait a row the scheduler re-reads with plain code:

- **Conditions**: `pr` (merged / closed-unmerged; member token → bot token → anonymous; every 10 min),
  `connection` (ACTIVE Composio account on the company or run-as shelf; every 5 min — the request card
  going `fulfilled` only means the OAuth started), `task` (`done` = done/cancelled, or `accepted` = left
  `proposed`), `secret` (a readable vault row written since, or the request card fulfilled).
- **Resolution** (`met` / `dismissed` / `expired`) enqueues ONE `WAKE_KIND_ANSWER` wake-up pinned to the
  waiting transcript, carrying the agent's own `then`. Expiry (default 14 d, ≤30) wakes once to decide.
- **Free waits**: `connection_request` and `secret_request` register one automatically (`origin:'auto'`),
  and a dismissed request card ends it as `dismissed`. Already-true conditions answer at once, store nothing.
- Same agent + kind + target (+ task `until` / connection scope) refreshes the open wait; ≤25 open/agent.
  Audited `wait.created|updated|met|dismissed|expired|cancelled`.

Pinned by `scripts/event-waits-test.cjs`.

## 6. Roadmap summary

| Batch | Scope | Status |
|---|---|---|
| **1** | Question DMs · chat loop · per-member read/dismiss | ✅ v0.39.0 |
| **Always approve** | Learn a policy `allow` from an approval card (§4.4/§5) | ✅ v0.40.0 |
| **Recipient routing** | Global `Audience`/`resolveRecipients` + explicit-audience cards + Tasks→Inbox (§4.10) | ✅ v0.63.1/v0.64.0 |
| **Approval round-trip** | Approve/reject a gated action by replying to the Slack/Discord DM (§4.12) | ✅ v0.232.0 |
| **2** | Server-side `ask` timeout/expiry · stale-item reminders + escalation | ⏳ |
| **3** | `since`-cursor + SSE push · feed filter/search/grouping · optimistic UI | ⏳ |
| **later** | Push answers to the agent · inbox cursor | ⏳ |

---

## 7. Key files

- `src/terminal.ts` — `listMessages` / `sessionInbox` / `toMessage`; `askQuestion` / `report` /
  `progress`; the `gate` (approval cards); the `approvalNotifier` / `questionNotifier` / `chatMirror`
  sinks; `markRead` / `markAllRead` / `dismissMessage` / `dismissAllMessages`.
- `src/tenant-registry.ts` — wires the sinks: `notifyApprovers`, `notifyQuestionAsked`,
  `notifyTaskOverdue`, chat mirror. Each declares an **`Audience`** and calls the shared `deliverDM`.
- `src/governance/recipients.ts` — the **global recipient resolver**: `Audience`
  (`approvers`/`admins`/`member`/`sessionOwner`) → `resolveRecipients(os, audience): Member[]`. The one
  answer to "who receives this," consulted by every out-of-band notifier (and the intended basis for a
  session-less card's visibility — §4/§7 of the tasks work).
- `src/server.ts` — the `/api/messages*`, `/api/ask`, `/api/approvals/:id`, `/api/questions/:id` routes.
- `src/state/db.ts` — `messages`, `questions`, `approvals`, `message_state` schema.
- `src/governance/policy.ts` — the rule engine "Always approve" will write into.
- `web/src/App.tsx` — `InboxPage` / `ActionItem` / `FeedItem`; `web/src/lib/api.ts` — the client.
