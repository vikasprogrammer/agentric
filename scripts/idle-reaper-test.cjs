#!/usr/bin/env node
/* Idle-interactive reaper test — a detached member (headless=0) session idle past the configurable
 * timeout is closed (status→stopped), while recent/attached/disabled cases are left alone.
 *
 * Section 7 covers the CLAIM CEILING. `claimed_by IS NULL` used to exempt a claimed session from this
 * sweep unconditionally, on the reasoning that a human owns its lifecycle. Nothing ever expired a claim,
 * so someone who took a session over and closed the tab created an immortal pane: live instawp had seven
 * sessions claimed by one member, idle 143-168h, skipped by the 72h reaper every tick for a week — until
 * they and their peers filled the concurrency cap and starved every scheduled run on the tenant for a
 * month. The exemption stays; it now has a ceiling, exactly like the blocked-on-a-human one above it.
 * Isolated home; backend kill/hasClient stubbed so no real tmux is needed. */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-reap-test-'));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
delete process.env.AGENT_OS_SECRET_KEY;

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d ? ' — ' + d : ''}`));

const { loadAgentOS } = require(path.join(ROOT, 'dist/kernel.js'));
const { TerminalManager } = require(path.join(ROOT, 'dist/terminal.js'));

const aos = loadAgentOS();
const tm = new TerminalManager(aos, 'http://127.0.0.1:0', path.join(HOME, 'tmux.sock'));
// Each section below isolates ONE clock. The AGE ceiling (section 7b) would otherwise fire underneath
// them — several fixtures are deliberately 200–400h old to exercise an idle/claim/blocked rule — so it
// stays off until the section that owns it, and is switched off again afterwards.
assert(aos.settings.interactiveMaxHours() === 168, 'AGE ceiling: unset → 168h (7d) default'); // asserted here, before anything sets it
aos.settings.setInteractiveMaxHours(0);
// Stub the backend so the sweep is deterministic without a real tmux server.
let attached = new Set();               // tmux names with a "client" attached
const killed = [];
const clientActivity = new Map();      // tmux name → ms of the attached client's last input (unset = just now)
tm.backend.hasClient = (_space, tmux, since) => attached.has(tmux) && (since == null || (clientActivity.get(tmux) ?? Date.now()) >= since);
tm.backend.kill = (_space, tmux) => { killed.push(tmux); };
// Every session's pane reports ALIVE by default. `reapIdleSessions` runs crash detection first (sweep 0),
// so a stub returning an empty set marks every row `crashed` before the idle sweeps ever look at it — the
// whole file went red that way when that sweep was folded in. Sections that care override this.
tm.backend.aliveNames = () => new Set(aos.db.prepare('SELECT tmux FROM term_sessions').all().map((r) => r.tmux));

const H = 3600_000;
let n = 0;
const mkSession = (o) => {
  const id = 'ts_' + (++n);
  const cols = { id, agent: 'website-bot', title: 't', task: 'x', tmux: 'aos-' + id, status: 'running',
    headless: 0, resident: 0, claimed_by: null, last_activity: null, spawned_by: 'm_alice',
    created_at: Date.now(), updated_at: Date.now(), ...o };
  aos.db.prepare("INSERT INTO term_sessions (id,agent,title,task,tmux,status,headless,resident,claimed_by,last_activity,spawned_by,created_at,updated_at) VALUES (@id,@agent,@title,@task,@tmux,@status,@headless,@resident,@claimed_by,@last_activity,@spawned_by,@created_at,@updated_at)").run(cols);
  return id;
};
const statusOf = (id) => aos.db.prepare("SELECT status s FROM term_sessions WHERE id=?").get(id).s;

console.log('\n\x1b[1m1) Settings.interactiveIdleTimeoutHours\x1b[0m');
assert(aos.settings.interactiveIdleTimeoutHours() === 48, 'unset → 48h default');
assert(aos.settings.setInteractiveIdleTimeoutHours(72) === 72, 'set 72 → 72');
assert(aos.settings.setInteractiveIdleTimeoutHours(0) === 0, 'set 0 → 0 (disabled)');
assert(aos.settings.setInteractiveIdleTimeoutHours(99999) === 24 * 30, 'clamps to 30 days max');

console.log('\n\x1b[1m2) reaper sweep (timeout = 48h)\x1b[0m');
aos.settings.setInteractiveIdleTimeoutHours(48);
// Isolate sweep 3: the unattended backstops (24h hard ceiling, 30m no-progress) would otherwise claim
// this section's 96h-old headless control row themselves, which is sweep 2's job, not what we assert here.
aos.settings.setUnattendedMaxHours(0);
aos.settings.setUnattendedNoProgressMinutes(0);

const stale = mkSession({ created_at: Date.now() - 96 * H });                 // 4 days idle → reap
const recent = mkSession({ created_at: Date.now() - 2 * H });                 // 2h → keep
const attachedStale = mkSession({ created_at: Date.now() - 96 * H, tmux: 'aos-ATTACHED' }); attached.add('aos-ATTACHED'); // in use → keep
// A forgotten tab: a client is attached but hasn't typed since the attach 15 days ago (live initech).
const zombieAttach = mkSession({ created_at: Date.now() - 360 * H, tmux: 'aos-ZOMBIE' }); attached.add('aos-ZOMBIE'); clientActivity.set('aos-ZOMBIE', Date.now() - 360 * H);
const claimedStale = mkSession({ created_at: Date.now() - 96 * H, claimed_by: 'm_bob' }); // claim went stale → reap
const unattended = mkSession({ created_at: Date.now() - 96 * H, headless: 1 });   // sweep-2 territory, not sweep 3 → keep here
const activeByLastAct = mkSession({ created_at: Date.now() - 96 * H, last_activity: Date.now() - 1 * H }); // recent turn → keep

tm.reapIdleSessions();

assert(statusOf(stale) === 'stopped', 'detached 4-day-idle member session → stopped');
assert(killed.includes('aos-' + stale), 'its pane was killed');
assert(statusOf(recent) === 'running', 'recent (2h) session → left running');
assert(statusOf(attachedStale) === 'running', 'attached session (client present) → left running');
assert(statusOf(zombieAttach) === 'stopped', 'attached client with no input past the idle window (forgotten tab) → stopped');
// Was 'left running' — an unconditional exemption, and the leak this file now pins against. 96h idle is
// past the default 72h claim ceiling, so the take-over is abandonment.
assert(statusOf(claimedStale) === 'stopped', 'claimed take-over idle past the ceiling → stopped');
assert(statusOf(unattended) === 'running', 'headless=1 unattended → not touched by sweep 3');

// The reap is STAMPED so the console keeps the session in its owner's sidebar — a reaped session is otherwise
// just `stopped`, indistinguishable from one its human closed, and it vanished from the sidebar on reap.
{
  const row = (id) => aos.db.prepare('SELECT reaped_at, reap_reason FROM term_sessions WHERE id=?').get(id);
  assert(row(stale).reaped_at > 0 && row(stale).reap_reason === 'idle-interactive', 'reaped session is stamped reaped_at + reason', JSON.stringify(row(stale)));
  assert(row(claimedStale).reap_reason === 'claimed-abandoned', 'claimed reap carries its reason');
  assert(row(recent).reaped_at == null, 'a session left running carries no stamp');
  const alice = { id: 'm_alice', role: 'member', email: 'alice@x', name: 'Alice' };
  const listed = tm.listSessions(undefined, undefined, [stale]).find((x) => x.id === stale);
  assert(listed && listed.reapedAt > 0 && listed.reapReason === 'idle-interactive', 'listSessions exposes reapedAt/reapReason');
  // Push the reaped row past the summary's 60-row ended tail: it must still ride the poll the sidebar reads.
  for (let i = 0; i < 70; i++) mkSession({ status: 'done', created_at: Date.now(), updated_at: Date.now() + 1000 + i });
  const summaryIds = tm.sessionsSummary(alice).rows.map((x) => x.id);
  assert(summaryIds.includes(stale), 'summary poll keeps a reaped session even past the ended-tail cap');
  tm.allowResume(stale);
  assert(row(stale).reaped_at == null, 're-opening (allowResume) clears the stamp');
  tm.stopSession(claimedStale, 'm_bob');
  assert(row(claimedStale).reaped_at == null, 'a deliberate stop clears the stamp');
}
assert(statusOf(activeByLastAct) === 'running', 'old but recent last_activity → left running');

console.log('\n\x1b[1m3) disabled (timeout = 0) reaps nothing\x1b[0m');
aos.settings.setInteractiveIdleTimeoutHours(0);
const stale2 = mkSession({ created_at: Date.now() - 200 * H });
tm.reapIdleSessions();
assert(statusOf(stale2) === 'running', 'timeout 0 → even a 200h-idle session is left alone');

/* Sweep 2 — the done-orphan pane leak. An unattended run whose gate hit the fail-closed deny (or whose
 * `ask` parked) wraps up with `report`: the row goes 'done' while the approval/question stays pending
 * forever, because nothing expires an unanswered card. The block-skip used to fire on that finished run
 * and pin its tmux pane + `claude` process open indefinitely. A done run cannot consume an answer, so it
 * is reaped and its card cancelled; a still-RUNNING blocked run is untouched. */
console.log('\n\x1b[1m4) sweep 2: a done orphan blocked on an unanswered card\x1b[0m');
aos.settings.setInteractiveIdleTimeoutHours(48);
const pendingApprovalFor = (id) => {
  const { req } = aos.approvals.request({ runId: id, tenant: aos.tenant, level: 'owner', reason: 'test',
    attempt: { capabilityId: 'ssh.exec', args: {}, reasoning: '' } });
  return req.id;
};
const pendingQuestionFor = (id) => {
  const qid = 'qst_' + id;
  aos.db.prepare('INSERT INTO questions (id, run_id, tenant, agent, prompt, status, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(qid, id, aos.tenant, 'website-bot', 'which one?', 'pending', Date.now());
  return qid;
};
const qStatus = (qid) => aos.db.prepare('SELECT status s FROM questions WHERE id=?').get(qid).s;

const doneOrphan = mkSession({ headless: 1, status: 'done', spawned_by: 'automation:a1', last_activity: Date.now() - 5 * H });
const apr = pendingApprovalFor(doneOrphan);
const runningBlocked = mkSession({ headless: 1, status: 'running', spawned_by: 'automation:a1', last_activity: Date.now() - 5 * H });
const qst = pendingQuestionFor(runningBlocked);
// Sweep 2 only reaps a done orphan whose pane is genuinely still alive, so report both as live.
tm.backend.aliveNames = () => new Set(['aos-' + doneOrphan, 'aos-' + runningBlocked]);
killed.length = 0;

tm.reapIdleSessions();

assert(killed.includes('aos-' + doneOrphan), 'done orphan with a pending approval → pane killed');
assert(statusOf(doneOrphan) === 'done', 'its outcome is preserved (stays done)');
// v0.501.0: an UNATTENDED run's approval outlives the run — carried (still pending, `carried_at` set, it
// expires after 72 h) instead of cancelled, so a human who gets to it later can still approve it.
assert(aos.approvals.statusOf(apr) === 'pending' && aos.db.prepare('SELECT carried_at FROM approvals WHERE id = ?').get(apr).carried_at,
  'the approval is carried past the run (durable), not cancelled');
assert(!killed.includes('aos-' + runningBlocked), 'a still-running run blocked on a question → left alone');
assert(statusOf(runningBlocked) === 'running', '…and still running');
assert(qStatus(qst) === 'pending', '…with its question still open for an answer');

/* Sweep 3 — the BLOCKED ceiling. An interactive session waiting on a question/approval is exempt from the
 * idle reaper, and nothing expires an Inbox card, so with no ceiling it waits for ever (live initech:
 * 66 h on a question raised three days earlier). Past `blockedMaxHours`, measured from when the card was
 * RAISED, it is closed and the card cancelled — but a recent block, and an attached session, are left. */
console.log('\n\x1b[1m5) sweep 3: the blocked-on-a-card ceiling\x1b[0m');
// Section 4 pinned aliveNames to its own two panes; restore the all-alive stub or sweep 0 (crash
// detection) marks every session created below as `crashed` before the idle sweep ever sees it.
tm.backend.aliveNames = () => new Set(aos.db.prepare('SELECT tmux FROM term_sessions').all().map((r) => r.tmux));
aos.settings.setInteractiveIdleTimeoutHours(48);
assert(aos.settings.blockedMaxHours() === 72, 'unset → 72h default');
assert(aos.settings.setBlockedMaxHours(0) === 0, 'set 0 → 0 (disabled)');
assert(aos.settings.setBlockedMaxHours(99999) === 24 * 30, 'clamps to 30 days max');
aos.settings.setBlockedMaxHours(72);

const askAt = (id, ageH) => {
  const qid = 'qst_b_' + id;
  aos.db.prepare('INSERT INTO questions (id, run_id, tenant, agent, prompt, status, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(qid, id, aos.tenant, 'website-bot', 'which one?', 'pending', Date.now() - ageH * H);
  return qid;
};
// All four are far past the 48h IDLE cutoff — the only thing that differs is the block.
const blockedOld = mkSession({ created_at: Date.now() - 96 * H });        // card raised 90h ago → reap
const qOld = askAt(blockedOld, 90);
const blockedFresh = mkSession({ created_at: Date.now() - 96 * H });      // card raised 2h ago → keep waiting
const qFresh = askAt(blockedFresh, 2);
const blockedAttached = mkSession({ created_at: Date.now() - 96 * H, tmux: 'aos-WATCHED' }); attached.add('aos-WATCHED');
askAt(blockedAttached, 90);                                              // someone is there to answer → keep
const blockedApproval = mkSession({ created_at: Date.now() - 96 * H });  // an APPROVAL counts the same way
const { req: oldApr } = aos.approvals.request({ runId: blockedApproval, tenant: aos.tenant, level: 'owner',
  reason: 'test', attempt: { capabilityId: 'shell.exec', args: {}, reasoning: '' } });
aos.db.prepare('UPDATE approvals SET created_at = ? WHERE id = ?').run(Date.now() - 90 * H, oldApr.id);
killed.length = 0;

tm.reapIdleSessions();

assert(statusOf(blockedOld) === 'stopped', 'blocked 90h on a 72h ceiling → closed');
assert(qStatus(qOld) === 'cancelled', '…and its question cancelled, so the card is dismissable');
assert(statusOf(blockedFresh) === 'running', 'blocked only 2h → still waiting');
assert(qStatus(qFresh) === 'pending', '…its question still open');
assert(statusOf(blockedAttached) === 'running', 'blocked 90h but a human is attached → left alone');
assert(statusOf(blockedApproval) === 'stopped', 'a 90h-old pending APPROVAL blocks the same way');
assert(aos.approvals.statusOf(oldApr.id) === 'cancelled', '…and is cancelled on teardown');

console.log('\n\x1b[1m6) blocked ceiling disabled (0) restores the old wait-for-ever\x1b[0m');
aos.settings.setBlockedMaxHours(0);
const blockedForever = mkSession({ created_at: Date.now() - 200 * H });
askAt(blockedForever, 150);
tm.reapIdleSessions();
assert(statusOf(blockedForever) === 'running', '0 → a 150h-old block is never cut');

console.log('\n\x1b[1m7b) the LIFETIME ceiling — the backstop the idle clocks structurally cannot be\x1b[0m');
{
  // Every other clock here measures IDLENESS, and `markTurnBusy` stamps `last_activity` on EVERY tool
  // call. So a session whose agent keeps working never looks idle however old it gets. Live instawp,
  // measured after the wake-queue fix had already removed the biggest source of that traffic: 15
  // interactive sessions running at 120–1007h, every one reporting under a day idle, skipped every tick.
  aos.settings.setInteractiveIdleTimeoutHours(72);
  aos.settings.setBlockedMaxHours(72);
  aos.settings.setClaimedMaxHours(72);

  assert(aos.settings.setInteractiveMaxHours(0) === 0, 'set 0 → off');
  assert(aos.settings.setInteractiveMaxHours(99999) === 24 * 90, 'clamps to 90 days max');

  // off = the old behaviour: age alone never closes anything.
  aos.settings.setInteractiveMaxHours(0);
  const ancientOff = mkSession({ created_at: Date.now() - 1007 * H, last_activity: Date.now() - 18 * H });
  tm.reapIdleSessions();
  assert(statusOf(ancientOff) === 'running', '0 → a 1007h session with 18h idle is never cut');

  aos.settings.setInteractiveMaxHours(168);
  // THE LIVE SHAPE: ancient, but recently active — invisible to every idle-based clock.
  const ancientBusy = mkSession({ created_at: Date.now() - 1007 * H, last_activity: Date.now() - 18 * H });
  const weekOldBusy = mkSession({ created_at: Date.now() - 266 * H, last_activity: Date.now() - 19 * H });
  const youngBusy   = mkSession({ created_at: Date.now() - 120 * H, last_activity: Date.now() - 3 * H });
  tm.reapIdleSessions();
  assert(statusOf(ancientBusy) === 'stopped', '1007h old + 18h idle → closed on AGE (the live case)');
  assert(statusOf(weekOldBusy) === 'stopped', '266h old + 19h idle → closed on age');
  assert(statusOf(youngBusy) === 'running', '120h old is under the 168h ceiling → left alone');

  const ev = aos.db.prepare("SELECT data FROM audit_events WHERE type='session.reaped' AND run_id=? ORDER BY ts DESC LIMIT 1").get(ancientBusy);
  assert(ev && JSON.parse(ev.data).reason === 'max-lifetime', 'audited as max-lifetime, not idle-interactive', ev && ev.data);

  // It overrides the exemptions the other ceilings honour — past this age the session is abandoned by
  // definition, whoever claimed it or whatever it is waiting on.
  const ancientClaimed = mkSession({ created_at: Date.now() - 400 * H, last_activity: Date.now() - 1 * H, claimed_by: 'm_bob' });
  const ancientBlocked = mkSession({ created_at: Date.now() - 400 * H, last_activity: Date.now() - 1 * H });
  askAt(ancientBlocked, 1);   // asked an hour ago — nowhere near the blocked ceiling
  tm.reapIdleSessions();
  assert(statusOf(ancientClaimed) === 'stopped', 'age overrides an active take-over claim');
  assert(statusOf(ancientBlocked) === 'stopped', 'age overrides a fresh block on a human');

  // …but never the one rule that matters: somebody is literally attached right now.
  const ancientAttached = mkSession({ created_at: Date.now() - 1007 * H, last_activity: Date.now() - 1 * H, tmux: 'aos-LIFETIME-ATTACHED' });
  attached.add('aos-LIFETIME-ATTACHED');
  tm.reapIdleSessions();
  assert(statusOf(ancientAttached) === 'running', 'ATTACHED → never cut, whatever the age');

  // A human RE-OPEN restarts the age clock. Live instawp: a `qa` session created 13 days earlier was
  // resumed by its owner five times in two days and cut by this ceiling 1–30 min after every resume —
  // mid-turn — because the age was measured from creation and a resume never touched it.
  const ev2 = aos.db.prepare("SELECT data FROM audit_events WHERE type='session.reaped' AND run_id=? ORDER BY ts DESC LIMIT 1").get(ancientBusy);
  const d2 = ev2 && JSON.parse(ev2.data);
  assert(d2 && d2.lifetimeHours === 168 && !('idleHours' in d2), 'a lifetime reap names lifetimeHours, not the idle setting', ev2 && ev2.data);
  const reopened = mkSession({ created_at: Date.now() - 312 * H, last_activity: Date.now() - 1 * H, status: 'stopped' });
  tm.markResumed(reopened);   // the attach-wrapper resume path
  assert(aos.db.prepare('SELECT opened_at o FROM term_sessions WHERE id=?').get(reopened).o > Date.now() - 60_000, 'markResumed stamps opened_at');
  tm.reapIdleSessions();
  assert(statusOf(reopened) === 'running', '312h old but re-opened just now → NOT cut on age (the live case)');
  const reopenedLongAgo = mkSession({ created_at: Date.now() - 600 * H, last_activity: Date.now() - 1 * H });
  aos.db.prepare('UPDATE term_sessions SET opened_at = ? WHERE id = ?').run(Date.now() - 200 * H, reopenedLongAgo);
  tm.reapIdleSessions();
  assert(statusOf(reopenedLongAgo) === 'stopped', 're-opened 200h ago → the ceiling still applies from the re-open');

  aos.settings.setInteractiveMaxHours(0); // hand the baton back — later sections own other clocks
}

console.log('\n\x1b[1m7) the claim ceiling — a take-over expires, it is not a permanent exemption\x1b[0m');
aos.settings.setInteractiveIdleTimeoutHours(48);
aos.settings.setBlockedMaxHours(72);
assert(aos.settings.claimedMaxHours() === 72, 'unset → 72h default');
assert(aos.settings.setClaimedMaxHours(0) === 0, 'set 0 → 0 (permanent exemption restored)');
assert(aos.settings.setClaimedMaxHours(99999) === 24 * 30, 'clamps to 30 days max');

// 0 = the OLD behaviour, kept as an escape hatch for anyone who wants take-overs to be forever.
aos.settings.setClaimedMaxHours(0);
const claimedForever = mkSession({ created_at: Date.now() - 400 * H, claimed_by: 'm_bob' });
tm.reapIdleSessions();
assert(statusOf(claimedForever) === 'running', '0 → even a 400h-idle claim is never cut');

aos.settings.setClaimedMaxHours(72);
const claimedWeekOld = mkSession({ created_at: Date.now() - 168 * H, claimed_by: 'm_bob' });   // the live case
const claimedFresh = mkSession({ created_at: Date.now() - 10 * H, claimed_by: 'm_bob' });      // still theirs
const claimedAttached = mkSession({ created_at: Date.now() - 400 * H, claimed_by: 'm_bob', tmux: 'aos-CLAIMED-ATTACHED' });
attached.add('aos-CLAIMED-ATTACHED');
const claimedActive = mkSession({ created_at: Date.now() - 400 * H, claimed_by: 'm_bob', last_activity: Date.now() - 2 * H });
tm.reapIdleSessions();

assert(statusOf(claimedWeekOld) === 'stopped', 'claimed + idle a week → stopped (the instawp case)');
assert(statusOf(claimedFresh) === 'running', 'claimed + idle 10h → still theirs');
assert(statusOf(claimedActive) === 'running', 'claimed + a turn 2h ago → still theirs');
// The one rule that must never be overridden by a clock: someone is literally attached right now.
assert(statusOf(claimedAttached) === 'running', 'claimed + ATTACHED → never cut, whatever the age');

// The audit has to name the person, so a reaped take-over is traceable rather than looking like the
// janitor closing an ownerless pane.
const ev = aos.db.prepare("SELECT data FROM audit_events WHERE type='session.reaped' AND run_id=? ORDER BY ts DESC LIMIT 1").get(claimedWeekOld);
const parsed = ev ? JSON.parse(ev.data) : {};
assert(parsed.reason === 'claimed-abandoned', 'audited as claimed-abandoned, not idle-interactive', JSON.stringify(parsed));
assert(parsed.claimedBy === 'm_bob', 'and names who had claimed it');

// A ceiling SHORTER than the idle timeout must still see its own rows — the scan window is widened to the
// more permissive of the two clocks, so a claim can expire before an ordinary idle session would.
aos.settings.setInteractiveIdleTimeoutHours(200);
aos.settings.setClaimedMaxHours(24);
const claimedShortCeiling = mkSession({ created_at: Date.now() - 48 * H, claimed_by: 'm_bob' });
const unclaimedSameAge = mkSession({ created_at: Date.now() - 48 * H });
tm.reapIdleSessions();
assert(statusOf(claimedShortCeiling) === 'stopped', 'claim ceiling below the idle timeout still applies');
assert(statusOf(unclaimedSameAge) === 'running', '…and the longer idle timeout still protects unclaimed rows');

console.log('\n\x1b[1m8) crashed rows: reaped when abandoned, RESTORED when resurrected\x1b[0m');
// A crash mark is a claim, not a fact. It plants no stay-stopped sentinel (a crash must stay
// recoverable), so ttyd's reconnect re-runs attach.sh, `new-session -A` revives the pane and
// `claude --resume` carries on — while the row stays `crashed` for ever. Live insta-ai had three such
// rows, two with a human attached, the oldest marked 577h earlier. The inverse case is stayflexi's:
// a genuinely abandoned crashed pane holding ~430MB of claude for 93h that no reaper's query could see.
aos.settings.setInteractiveIdleTimeoutHours(48);
aos.settings.setClaimedMaxHours(72);
attached = new Set();
killed.length = 0;

// Only these rows report a live pane; everything else looks gone, so the older sections stay quiet.
// A killed pane really disappears here, as it does in tmux — that is what stops the sweep re-reaping and
// re-auditing a terminal row every tick (the `!alive.has(tmux)` guard is the only thing holding it, since
// a reaped `crashed`/`done` row deliberately keeps its status).
const livePanes = new Set();
tm.backend.aliveNames = () => new Set(livePanes);
tm.backend.kill = (_space, tmux) => { killed.push(tmux); livePanes.delete(tmux); };

const crashedAt = Date.now() - 90 * H;
// (a) resurrected + someone attached right now — the insta-ai case
const resAttached = mkSession({ status: 'crashed', tmux: 'aos-RES-ATTACHED', created_at: Date.now() - 577 * H, updated_at: crashedAt, last_activity: null });
livePanes.add('aos-RES-ATTACHED'); attached.add('aos-RES-ATTACHED');
// (b) resurrected + working since the mark, nobody watching
const resWorking = mkSession({ status: 'crashed', tmux: 'aos-RES-WORKING', created_at: Date.now() - 400 * H, updated_at: crashedAt, last_activity: Date.now() - 1 * H });
livePanes.add('aos-RES-WORKING');
// (c) live pane but NOTHING since the mark — genuinely abandoned, the stayflexi case
const crashedZombie = mkSession({ status: 'crashed', tmux: 'aos-CRASH-ZOMBIE', created_at: Date.now() - 93 * H, updated_at: Date.now() - 1 * H, last_activity: crashedAt });
livePanes.add('aos-CRASH-ZOMBIE');
// (d) crashed with the pane truly gone — must be left entirely alone
const crashedGone = mkSession({ status: 'crashed', tmux: 'aos-CRASH-GONE', created_at: Date.now() - 93 * H, updated_at: crashedAt, last_activity: null });

// The stale "Crashed — <agent>" card the restore has to close.
aos.db.prepare("INSERT INTO messages (id,type,session_id,agent,title,body,status,outcome,created_at) VALUES (?,?,?,?,?,?,?,?,?)")
  .run('msg_res1', 'completed', resAttached, 'website-bot', 'Crashed — website-bot', 'died', 'open', 'crashed', crashedAt);

tm.reapIdleSessions();

assert(statusOf(resAttached) === 'running', 'crashed + live pane + ATTACHED → restored to running');
assert(!killed.includes('aos-RES-ATTACHED'), '…and its pane was NOT killed');
assert(statusOf(resWorking) === 'running', 'crashed + live pane + activity since the mark → restored');
assert(!killed.includes('aos-RES-WORKING'), '…and its pane was NOT killed');
// The v0.408.1 reap must survive the restore: neither proof holds here, so it stays terminal and dies.
assert(statusOf(crashedZombie) === 'crashed', 'crashed + live pane + nothing since the mark → NOT restored');
assert(killed.includes('aos-CRASH-ZOMBIE'), '…it is reaped on sight, keeping its crashed status');
assert(statusOf(crashedGone) === 'crashed', 'crashed + pane genuinely gone → left alone');
assert(!killed.includes('aos-CRASH-GONE'), '…and not re-killed (no re-audit loop every tick)');

const card = aos.db.prepare("SELECT status FROM messages WHERE id='msg_res1'").get();
assert(card && card.status === 'resolved', 'the stale "Crashed" inbox card is closed on restore');
const rev = aos.db.prepare("SELECT data FROM audit_events WHERE type='session.restored' AND run_id=? LIMIT 1").get(resAttached);
assert(rev && JSON.parse(rev.data).via === 'attached', 'audited session.restored with the proof used');
const rev2 = aos.db.prepare("SELECT data FROM audit_events WHERE type='session.restored' AND run_id=? LIMIT 1").get(resWorking);
assert(rev2 && JSON.parse(rev2.data).via === 'activity', '…and "activity" for the unattended one');

// Idempotence: a second tick must not re-restore, re-audit or re-kill anything.

// (e) A prompt typed into a falsely-crashed session stamps last_activity and updated_at with ONE timestamp.
// Live globex, 2026-12-28: that tie failed the "since the mark" test and the session read crashed for 3h.
const resTyped = mkSession({ status: 'crashed', tmux: 'aos-RES-TYPED', created_at: Date.now() - 400 * H, updated_at: crashedAt, last_activity: crashedAt - 1 });
livePanes.add('aos-RES-TYPED');
tm.markTurnBusy(resTyped);
tm.reapIdleSessions();
assert(statusOf(resTyped) === 'running', 'crashed + live pane + a new prompt, nobody attached → restored');
assert(!killed.includes('aos-RES-TYPED'), '…and its pane was NOT killed');

// (f) Reopened inside the liveness cache window: the shared answer predates the pane, a fresh one has it.
{
  const cached = new Set(livePanes);
  const allLive = tm.backend.aliveNames;
  const justBack = mkSession({ tmux: 'aos-JUST-BACK', created_at: Date.now() - 24 * H, last_activity: Date.now() });
  const reallyDead = mkSession({ tmux: 'aos-REALLY-DEAD', created_at: Date.now() - 24 * H, last_activity: Date.now() });
  livePanes.add('aos-JUST-BACK');
  tm.backend.aliveNames = (fresh) => new Set(fresh ? livePanes : cached);
  tm.listSessions();
  assert(statusOf(justBack) === 'running', 'console poll: a stale "no pane" answer does not crash a reopened session');
  assert(statusOf(reallyDead) === 'crashed', '…while a pane that is really gone still does');
  tm.reapIdleSessions();
  assert(statusOf(justBack) === 'running', 'timer sweep: same');
  tm.backend.aliveNames = (fresh) => fresh ? null : new Set(cached);
  tm.reapIdleSessions();
  assert(statusOf(justBack) === 'running', 'a confirmation poll that fails crashes nothing');
  tm.backend.aliveNames = allLive;
}

const before = aos.db.prepare("SELECT COUNT(*) c FROM audit_events WHERE type='session.restored'").get().c;
killed.length = 0;
tm.reapIdleSessions();
assert(aos.db.prepare("SELECT COUNT(*) c FROM audit_events WHERE type='session.restored'").get().c === before, 'a second sweep restores nothing again');
assert(!killed.includes('aos-CRASH-ZOMBIE'), '…and does not re-kill the already-reaped zombie (its pane is gone now)');

// Runs LAST and async, because writeEpisode stores through the memory provider — a promise that audits
// in `.then()` — so its record lands a tick after the sweep returns. Everything above is synchronous.
(async () => {
  const settle = () => new Promise((r) => setImmediate(() => setImmediate(() => setTimeout(r, 40))));

  console.log('\n\x1b[1m9) a janitor-reaped session is REMEMBERED\x1b[0m');
  // Every OTHER teardown path writes an episode — markEnded (normal end, and teardownUnattended through
  // it), markCrashed, and stopSession (the human kill button). The idle-interactive janitor did its own
  // teardown and skipped it, so an abandoned interactive session evaporated. Measured over 30 days
  // before this: 3 of 29 reaped sessions on instapods and 18 of 136 on instawp had an episode, and those
  // came from a `report` earlier in the run, not from the reap. Episodes are what Dreaming and the
  // consolidator read, so the learning loop was seeing only sessions that ended tidily.
  aos.settings.setInteractiveIdleTimeoutHours(48);
  aos.settings.setInteractiveMaxHours(0);
  aos.settings.setClaimedMaxHours(72);
  aos.settings.setBlockedMaxHours(72);
  // Restore the file's default liveness stub. Section 8 replaces it to exercise crash detection, and
  // sweep 0 runs FIRST — leaving it in place marks these rows `crashed` before the idle sweep sees them,
  // and markCrashed would write the episode instead, so the test would pass without exercising the fix.
  tm.backend.aliveNames = () => new Set(aos.db.prepare('SELECT tmux FROM term_sessions').all().map((r) => r.tmux));

  const worked = mkSession({ created_at: Date.now() - 100 * H, task: 'How are we doing marketing-wise for InstaPods?' });
  for (let i = 0; i < 3; i++) aos.audit.append({ ts: Date.now(), runId: worked, tenant: aos.tenant, principal: 'caller', type: 'gate.decision', data: '{}' });
  tm.reapIdleSessions();
  assert(statusOf(worked) === 'stopped', 'the idle session is still reaped');
  await settle();
  const ep = aos.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE run_id=? AND type='episode.stored'").get(worked).n;
  assert(ep === 1, 'and its run is remembered — an episode is written before the pane dies', `got ${ep}`);
  // Match THIS session's own task text, not "the newest memory" — that would pass on one an earlier
  // section happened to write.
  const mem = aos.db.prepare("SELECT content FROM memories WHERE tenant=? AND content LIKE '%marketing-wise%' LIMIT 1").get(aos.tenant);
  assert(mem && /Outcome: stopped/.test(mem.content), 'the episode records that it was stopped, not that it succeeded', mem && mem.content.slice(0, 90));

  // A DELETED session leaves its audit events behind (the log is append-only) but has no row. Composing
  // from those alone would write a task-less episode attributed to an agent we can no longer name.
  const ghost = mkSession({ created_at: Date.now() - 100 * H });
  aos.audit.append({ ts: Date.now(), runId: ghost, tenant: aos.tenant, principal: 'caller', type: 'gate.decision', data: '{}' });
  aos.db.prepare('DELETE FROM term_sessions WHERE id = ?').run(ghost);
  const before = aos.db.prepare('SELECT COUNT(*) n FROM memories WHERE tenant=?').get(aos.tenant).n;
  tm.reapIdleSessions();
  await settle();
  const after = aos.db.prepare('SELECT COUNT(*) n FROM memories WHERE tenant=?').get(aos.tenant).n;
  assert(after === before, 'a deleted session writes no episode — junk addressed to nobody', `${before} -> ${after}`);

  /* The idle BACKSTOP must not reap a turn in flight. `markTurnBusy` stamps `last_activity` when a turn
   * STARTS and never again mid-turn, so a one-long-turn unattended run reads "idle since launch". Live
   * globex: a drafting run created every draft and was killed 31 min in, while updating its tracking
   * sheet, before `report` — 45 of 75 backstop reaps that month landed within 3 min of a tool call. */
  console.log('\n\x1b[1m10) idle backstop vs a turn in flight\x1b[0m');
  tm.backend.aliveNames = () => new Set(aos.db.prepare('SELECT tmux FROM term_sessions').all().map((r) => r.tmux));
  aos.settings.setChatIdleTimeoutMinutes(30);
  aos.settings.setUnattendedMaxHours(24);
  aos.settings.setUnattendedNoProgressMinutes(30);
  const M = 60_000;
  const unattendedRun = (ageMin, busyAgoMin, lastActAgoMin) => {
    const id = mkSession({ headless: 1, spawned_by: 'automation:a1', created_at: Date.now() - ageMin * M,
      last_activity: Date.now() - lastActAgoMin * M });
    aos.db.prepare('UPDATE term_sessions SET busy_since = ? WHERE id = ?').run(busyAgoMin == null ? null : Date.now() - busyAgoMin * M, id);
    return id;
  };
  // turn started 5s after launch, still running 31 min later: busy_since == last_activity (markTurnBusy)
  const longTurn = unattendedRun(31, 31 - 0.1, 31 - 0.1);
  // the Stop beacon landed 40 min ago and nothing has happened since: the classic straggler
  const straggler = unattendedRun(60, null, 40);
  // a turn that started 3h ago and has emitted nothing since (no re-stamp): wedged, not working
  const wedged = unattendedRun(200, 180, 180);
  // a later turn (busy_since newer than the last turn-end) — e.g. woken by a background-task notification
  const secondTurn = unattendedRun(90, 35, 35);
  killed.length = 0;
  tm.reapIdleSessions();
  await settle();
  assert(!killed.includes('aos-' + longTurn) && statusOf(longTurn) === 'running', 'a 31-min first turn still in flight → left running');
  assert(!killed.includes('aos-' + secondTurn) && statusOf(secondTurn) === 'running', 'a later turn in flight past the timeout → left running');
  assert(killed.includes('aos-' + straggler), 'a run idle 40 min after its turn ENDED → still reaped (the backstop works)');
  assert(killed.includes('aos-' + wedged), 'a turn silent past MID_TURN_MAX_MS → reaped (wedged, not working)');
  const reason = aos.db.prepare("SELECT data FROM audit_events WHERE run_id=? AND type='session.reaped'").get(straggler);
  assert(reason && /idle-backstop/.test(reason.data), 'the straggler is audited as idle-backstop', reason && reason.data);

  console.log(`\n${fail === 0 ? '\x1b[32m' : '\x1b[31m'}IDLE REAPER: ${pass}/${pass + fail} passed\x1b[0m`);
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
  process.exit(fail === 0 ? 0 : 1);
})();
