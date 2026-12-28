#!/usr/bin/env node
/* `blockedOn: 'scheduled'` — a task waiting on a run of its own is planned, not stuck.
 *
 * Live trigger (instapods 2026-12-27): social-media had a post ready and a one-shot `schedule` run set for
 * Monday 14:00 UTC to publish it and close the task. With only human/agent/external to pick from it parked
 * the task `blocked`/`external`, so the board filed an on-track task under "Needs you" as "waiting on
 * something outside" — and its Monday due date (00:00 UTC) made it overdue fourteen hours before the run.
 *
 * Pins:
 *  - the server resolves `scheduled` to one of the agent's OWN pending runs, or refuses (never on its word);
 *  - the store refuses `scheduled` without a run, and clears the run when the task leaves blocked;
 *  - quiet everywhere: no owner card, no caller poke, not overdue before its run, not a settled block,
 *    not touched by board cleanup, counted as queued;
 *  - entering it closes an open "blocked" card;
 *  - the sweep follows a rescheduled run, waits while the run is live, and LAPSES it back to a plain block
 *    (owner carded, audited) when the run is removed, or ran and left the task open.
 *
 * Isolated home; the session backend is stubbed, so no tmux and no real `claude` are involved.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-task-scheduled-test-'));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';
delete process.env.AGENT_OS_SECRET_KEY;

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d !== undefined ? ' — ' + JSON.stringify(d).slice(0, 300) : ''}`));

const { loadAgentOS } = require(path.join(ROOT, 'dist/kernel.js'));
const { TerminalManager } = require(path.join(ROOT, 'dist/terminal.js'));
const { Automations } = require(path.join(ROOT, 'dist/edge/automations.js'));
const { wireTaskNotices } = require(path.join(ROOT, 'dist/tenant-registry.js'));
const { pendingScheduledRun } = require(path.join(ROOT, 'dist/server.js'));
const { planTaskHygiene } = require(path.join(ROOT, 'dist/edge/task-hygiene.js'));
const { SCHEDULED_FIRE_GRACE_MS, SCHEDULED_RUN_GRACE_MS } = require(path.join(ROOT, 'dist/types.js'));

const aos = loadAgentOS();
const tm = new TerminalManager(aos, 'http://127.0.0.1:0', path.join(HOME, 'tmux.sock'));
const livePanes = new Set();
tm.backend.aliveNames = () => new Set(livePanes);
tm.backend.injectText = () => true;
tm.backend.spawn = (_s, o) => { livePanes.add(o.tmuxName); };
tm.backend.kill = (_s, tmux) => { livePanes.delete(tmux); };
tm.backend.capturePane = () => '';
tm.backend.hasClient = () => false;

aos.agents.set('caller', { id: 'caller', name: 'Caller', runtime: 'claude-code', dir: HOME });
aos.agents.set('poster', { id: 'poster', name: 'Poster', runtime: 'claude-code', dir: HOME });
aos.team.bootstrapOwner('alice@testco.dev', 'Alice');
const alice = aos.team.getMemberByEmail('alice@testco.dev');

const spawned = [];
tm.createSession = (agent, title, task, spawnedBy) => { spawned.push({ agent, spawnedBy }); return { id: 'ses_x' + spawned.length, tmux: 'aos-ses_x' + spawned.length }; };

const autos = new Automations(aos, tm);
wireTaskNotices(aos, tm, autos, { dmUser: async () => false, userIdForEmail: async () => null }, { dmUser: async () => false }, 'http://localhost:0');

const HOUR = 3_600_000;
const handOff = (title, extra = {}) => aos.tasks.create({
  tenant: aos.tenant, title, assignee: 'agent:poster', owner: alice.id,
  createdBy: 'agent:caller', callerAgent: 'agent:caller', callerClaudeId: 'cs-caller', pokeOnDone: true, ...extra,
}).id;
const cards = (id) => aos.db.prepare(`SELECT title, status, args FROM messages WHERE type = 'task' AND session_id = ? ORDER BY created_at`).all(`task:${id}`);
const openBlockedCards = (id) => cards(id).filter((c) => c.status === 'open' && /"event":"blocked"/.test(c.args || ''));
const audits = (type) => aos.db.prepare(`SELECT data FROM audit_events WHERE type = ?`).all(type).map((r) => JSON.parse(r.data));
const schedule = (agent, runAt, task = 'post it') => autos.schedule({ agentId: agent, name: 'later', task, runAt, createdBy: 'automation' });

(async () => {
  console.log('pendingScheduledRun — never on the agent\'s word');
  const t0 = handOff('Post the video');
  let r = pendingScheduledRun(autos, 'poster', t0);
  assert('error' in r && /Nothing is scheduled/.test(r.error), 'no pending run → refused, pointing at `schedule`', r);
  const runA = schedule('poster', Date.now() + 6 * HOUR);
  r = pendingScheduledRun(autos, 'poster', t0);
  assert(!('error' in r) && r.ref === runA.id && r.at === runA.runAt, 'the one pending run is picked', r);
  r = pendingScheduledRun(autos, 'caller', t0);
  assert('error' in r, "another agent's run is not yours");
  r = pendingScheduledRun(autos, 'poster', t0, 'au_nope');
  assert('error' in r && /not a pending scheduled run/.test(r.error), 'a wrong scheduleId is refused');
  const runB = schedule('poster', Date.now() + 3 * HOUR, `finish ${t0}`);
  r = pendingScheduledRun(autos, 'poster', t0);
  assert(!('error' in r) && r.ref === runB.id, 'of several, the one whose instruction names the task wins', r);
  const t1 = handOff('Unrelated');
  r = pendingScheduledRun(autos, 'poster', t1);
  assert('error' in r && /scheduleId/.test(r.error), 'of several with none naming it → asks which');

  console.log('store — scheduled needs a run, and is quiet');
  aos.tasks.update(t0, { status: 'doing', by: 'agent:poster' });
  aos.tasks.update(t0, { status: 'blocked', blockedOn: 'scheduled', by: 'agent:poster' });
  let t = aos.tasks.get(t0);
  assert(t.status === 'blocked' && t.blockedOn === undefined, 'scheduled without a run → an unstated block, never a fake schedule', t.blockedOn);
  aos.tasks.update(t0, { status: 'todo', by: alice.id });
  const pokesBefore = audits('agent.poked').length;
  spawned.length = 0;
  aos.tasks.update(t0, { status: 'blocked', blockedOn: 'scheduled', resume: { at: runB.runAt, ref: runB.id }, dueAt: Date.now() - HOUR, by: 'agent:poster' });
  t = aos.tasks.get(t0);
  assert(t.blockedOn === 'scheduled' && t.resumeAt === runB.runAt && t.resumeRef === runB.id, 'scheduled with its run', t);
  assert(openBlockedCards(t0).length === 0, 'no "blocked" card for the owner');
  assert(spawned.length === 0 && audits('agent.poked').length === pokesBefore, 'the caller is not woken');
  assert(audits('agent.poke.skipped').some((d) => d.source === t0 && d.reason === 'scheduled'), 'poke skip audited as scheduled');
  assert(!aos.tasks.overdue(aos.tenant, Date.now()).some((x) => x.id === t0), 'not overdue before its run');
  assert(aos.tasks.overdue(aos.tenant, runB.runAt + SCHEDULED_FIRE_GRACE_MS + 60_000).some((x) => x.id === t0), 'overdue once its run is well past');
  const counts = aos.tasks.counts(aos.tenant);
  assert(counts.blocked === 0 && counts.todo >= 1, 'counted as queued, not blocked', counts);
  aos.db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(Date.now() - 60 * 24 * HOUR, t0);
  const plan = planTaskHygiene(aos);
  assert(!plan.archive.some((x) => x.id === t0) && !plan.settle.some((x) => x.id === t0), 'board cleanup leaves it alone however old');
  const dep = handOff('dep');
  aos.tasks.update(t0, { dependsOn: [dep], by: 'agent:poster' });
  aos.tasks.update(dep, { status: 'done', by: 'agent:poster' });
  assert(!aos.tasks.settledBlocked(aos.tenant).some((x) => x.id === t0), 'not swept back to todo as a settled block');
  aos.tasks.update(t0, { dependsOn: [], by: 'agent:poster' });

  console.log('entering scheduled from a real block closes its card');
  const t2 = handOff('Was external');
  aos.tasks.update(t2, { status: 'blocked', blockedOn: 'human', by: 'agent:poster' });
  assert(openBlockedCards(t2).length === 1, 'a human block cards the owner');
  aos.tasks.update(t2, { blockedOn: 'scheduled', resume: { at: runA.runAt, ref: runA.id }, by: 'agent:poster' });
  assert(aos.tasks.get(t2).blockedOn === 'scheduled' && openBlockedCards(t2).length === 0, 'now scheduled, and the card is closed', cards(t2));
  aos.tasks.update(t2, { status: 'done', by: 'agent:poster' });
  t = aos.tasks.get(t2);
  assert(t.blockedOn === undefined && t.resumeAt === undefined && t.resumeRef === undefined, 'leaving blocked clears the schedule', t);

  console.log('sweep — follows, waits, lapses');
  // follows a rescheduled run
  const moved = runB.runAt + 2 * HOUR;
  aos.db.prepare('UPDATE automations SET run_at = ? WHERE id = ?').run(moved, runB.id);
  autos.sweepScheduledTasks(Date.now());
  assert(aos.tasks.get(t0).resumeAt === moved && aos.tasks.get(t0).blockedOn === 'scheduled', 'a rescheduled run is followed');
  // fired, and its run is still live → wait
  const firedAt = moved + 1000;
  aos.db.prepare(`INSERT INTO term_sessions (id,agent,title,task,tmux,status,headless,resident,spawned_by,created_at,updated_at) VALUES ('ses_run','poster','t','x','aos-ses_run','running',1,0,?,?,?)`).run(`automation:${runB.id}`, firedAt, firedAt);
  aos.db.prepare('UPDATE automations SET last_fired_at = ?, last_session_id = ?, enabled = 0 WHERE id = ?').run(firedAt, 'ses_run', runB.id);
  livePanes.add('aos-ses_run');
  autos.sweepScheduledTasks(firedAt + SCHEDULED_RUN_GRACE_MS + 60_000);
  assert(aos.tasks.get(t0).blockedOn === 'scheduled', 'while its run is live, still scheduled');
  // the run ended and left the task open → lapse
  livePanes.delete('aos-ses_run');
  aos.db.prepare(`UPDATE term_sessions SET status = 'done' WHERE id = 'ses_run'`).run();
  autos.sweepScheduledTasks(firedAt + SCHEDULED_RUN_GRACE_MS + 60_000);
  t = aos.tasks.get(t0);
  assert(t.status === 'blocked' && t.blockedOn === undefined && t.resumeAt === undefined, 'run ended with it open → a plain block again', t);
  const lapseCard = openBlockedCards(t0)[0];
  assert(lapseCard && /scheduled run did not finish it/.test(lapseCard.title), 'the owner is carded about the lapse', cards(t0));
  assert(audits('task.schedule.lapsed').some((d) => d.id === t0 && /ended with this still open/.test(d.reason)), 'audited task.schedule.lapsed');
  assert(/No longer scheduled/.test(aos.tasks.lastComment(t0) || ''), 'the timeline says why');
  // removed before it fired → lapse
  const t3 = handOff('Cancelled run');
  const runC = schedule('poster', Date.now() + 5 * HOUR);
  aos.tasks.update(t3, { status: 'blocked', blockedOn: 'scheduled', resume: { at: runC.runAt, ref: runC.id }, by: 'agent:poster' });
  autos.sweepScheduledTasks(Date.now());
  assert(aos.tasks.get(t3).blockedOn === 'scheduled', 'a pending run leaves it scheduled');
  autos.cancelScheduled(runC.id, 'poster');
  autos.sweepScheduledTasks(Date.now());
  assert(aos.tasks.get(t3).blockedOn === undefined && audits('task.schedule.lapsed').some((d) => d.id === t3 && /no longer exists/.test(d.reason)), 'its run removed → lapses');
  // never started (deferred past the fire grace) → lapse
  const t4 = handOff('Never fired');
  const runD = schedule('poster', Date.now() + 2 * 60_000);
  aos.tasks.update(t4, { status: 'blocked', blockedOn: 'scheduled', resume: { at: runD.runAt, ref: runD.id }, by: 'agent:poster' });
  autos.sweepScheduledTasks(runD.runAt + SCHEDULED_FIRE_GRACE_MS - 60_000);
  assert(aos.tasks.get(t4).blockedOn === 'scheduled', 'a run a little late is still awaited');
  autos.sweepScheduledTasks(runD.runAt + SCHEDULED_FIRE_GRACE_MS + 60_000);
  assert(aos.tasks.get(t4).blockedOn === undefined, 'a run that never started within the grace → lapses');

  console.log(`\n${pass} passed, ${fail} failed`);
  fs.rmSync(HOME, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); fs.rmSync(HOME, { recursive: true, force: true }); process.exit(1); });
