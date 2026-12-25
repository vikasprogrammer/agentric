#!/usr/bin/env node
/* Task proposals — a task an AGENT files without dispatching it waits for a person's accept.
 *
 * The defect it answers: on the live fleet agents file ~all tasks (instapods, 14 days: 140 of 140, 0 by a
 * human), and half are board items nobody agreed to — `engineer` alone left 31 unassigned `todo`s. They
 * are usually real findings, but they skipped triage and read as committed work.
 *
 * So a non-dispatching agent task lands `proposed`: never dispatched or claimed, grouped onto ONE Inbox
 * card per run, accepted (→ todo) or dismissed (→ cancelled) by the run's accountable human or an admin.
 *
 * What must NOT regress, and is asserted: an auto-dispatch hand-off (a caller may be blocked on it in
 * task_wait — holding it would hang the caller on a click), a goal-plan/goal-room run (a human asked for
 * that plan), a human's own task, and the whole lane switched off by the workspace setting.
 * Isolated home; no tmux, no claude, no ttyd — the routes are driven over real HTTP.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-task-proposals-test-'));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';
delete process.env.AGENT_OS_SECRET_KEY;

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d !== undefined ? ' — ' + JSON.stringify(d).slice(0, 300) : ''}`));

const { TenantRegistry } = require(path.join(ROOT, 'dist/tenant-registry.js'));
const { createHttpServer } = require(path.join(ROOT, 'dist/server.js'));

(async () => {
  const registry = new TenantRegistry(ROOT, 0);
  registry.bootAll();
  const { os: aos, tm, autos } = registry.get('testco');

  aos.team.bootstrapOwner('owner@localhost', 'Owner');
  const owner = aos.team.getMemberByEmail('owner@localhost');
  const alice = aos.team.invite({ email: 'alice@example.com', role: 'member' }).member;
  const bob = aos.team.invite({ email: 'bob@example.com', role: 'member' }).member;
  const cookie = (m) => `aos_sid=${aos.team.createSession(m.id)}`;

  aos.agents.set('engineer', { id: 'engineer', name: 'Engineer', runtime: 'claude-code', dir: HOME });
  aos.agents.set('qa', { id: 'qa', name: 'QA', runtime: 'claude-code', dir: HOME });
  const addSession = (id, secret, runAs, spawnedBy) => aos.db.prepare(
    'INSERT INTO term_sessions (id,agent,title,task,tmux,status,headless,resident,secret,run_as,spawned_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).run(id, 'engineer', 'run', 'work', 'aos-' + id, 'running', 1, 0, secret, runAs, spawnedBy, Date.now(), Date.now());
  addSession('ses_a', 'sec-a', alice.id, alice.id);        // a run alice started — she is accountable
  addSession('ses_b', 'sec-b', null, 'automation:au_1');   // a company-identity cron run — admins decide
  addSession('ses_g', 'sec-g', alice.id, 'goal:gl_1');      // a goal-plan run a human asked for

  const dispatched = [];
  const realDispatch = autos.dispatchTask.bind(autos);
  autos.dispatchTask = (id, opts) => { dispatched.push(id); return { ok: true }; };

  const server = createHttpServer(registry);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const SECRETS = { ses_a: 'sec-a', ses_b: 'sec-b', ses_g: 'sec-g' };
  const agentPost = (route, session, body) => fetch(`${base}${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-aos-secret': SECRETS[session] },
    body: JSON.stringify({ session, ...body }),
  }).then((r) => r.json());
  const create = (session, body) => agentPost('/api/tasks/create', session, body);
  const member = async (m, method, route, body) => {
    const r = await fetch(`${base}${route}`, { method, headers: { 'content-type': 'application/json', cookie: cookie(m) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const cards = (session) => aos.db.prepare("SELECT * FROM messages WHERE type = 'task.proposed' AND session_id = ? ORDER BY created_at").all(session);
  const taskCards = (taskId) => aos.db.prepare("SELECT * FROM messages WHERE type = 'task' AND session_id = ?").all(`task:${taskId}`);

  console.log('\n\x1b[1m1) an agent board item lands as a PROPOSAL, not work\x1b[0m');
  const r1 = await create('ses_a', { title: 'GET /api/pods caps at 20', body: 'found while fixing X', suggestedAssignee: 'me' });
  {
    assert(r1.ok === true && r1.proposed === true, 'accepted by the route, flagged proposed', r1);
    const t = aos.tasks.get(r1.id);
    assert(t.status === 'proposed', 'status is proposed', t.status);
    assert(t.owner === alice.id, "owner = the run's accountable human", t.owner);
    const c = cards('ses_a');
    assert(c.length === 1 && c[0].status === 'open', 'one open Inbox card for the run', c.length);
    assert(c[0].audience_kind === 'member' && c[0].audience_id === alice.id, "addressed to the run-as human, not the whole admin tier", c[0]);
    const ev = aos.db.prepare("SELECT count(*) n FROM audit_events WHERE type = 'task.proposed'").get().n;
    assert(ev === 1, 'audited as task.proposed', ev);
  }

  console.log('\n\x1b[1m2) ONE card per run — a busy run does not flood the inbox\x1b[0m');
  const r2 = await create('ses_a', { title: 'Split the backfill skipped bucket', assignee: 'agent:qa' });
  const r3 = await create('ses_a', { title: 'Ask the team about env saves', assignee: bob.id });
  {
    const c = cards('ses_a');
    assert(c.length === 1, 'still one card after three filings', c.length);
    const args = JSON.parse(c[0].args);
    assert(args.tasks.length === 3, 'the card lists all three', args.tasks.map((x) => x.title));
    assert(/3 tasks/.test(c[0].title), 'and its title counts them', c[0].title);
    const rb = await create('ses_b', { title: 'cron finding', suggestedAssignee: 'agent:qa' });
    const cb = cards('ses_b');
    assert(cb.length === 1 && cb[0].audience_kind === 'admins', 'a company-identity run gets its own card, addressed to admins', cb[0]);
    assert(rb.proposed === true, 'and is proposed too', rb);
  }

  console.log('\n\x1b[1m3) a proposal is not workable until accepted\x1b[0m');
  {
    assert(taskCards(r3.id).length === 0, 'the human assignee got NO "assigned to you" yet', taskCards(r3.id).length);
    const claim = await agentPost('/api/tasks/claim', 'ses_a', { id: r1.id });
    assert(claim.ok === false, 'an agent cannot claim it', claim);
    const can = autos.canDispatch(r2.id, { guard: false });
    assert(can.ok === false && can.code === 'proposed', 'no dispatch path runs it, a human console dispatch included', can);
    const up = await agentPost('/api/tasks/update', 'ses_a', { id: r1.id, status: 'todo' });
    assert(up.ok === false && /human/.test(up.error || ''), 'the agent cannot accept its own proposal', up);
    assert(aos.tasks.get(r1.id).status === 'proposed', 'and it is still proposed');
    const back = await agentPost('/api/tasks/update', 'ses_a', { id: r2.id, note: 'more detail' });
    assert(back.ok === true, 'but it may still refine it (a note / details)', back);
  }

  console.log('\n\x1b[1m4) what must NOT regress\x1b[0m');
  {
    const h = await create('ses_a', { title: 'verify PR 12', assignee: 'agent:qa', autoDispatch: true });
    assert(h.ok === true && !h.proposed, 'an auto-dispatch hand-off is NOT held — a caller may be waiting on it', h);
    assert(aos.tasks.get(h.id).status === 'todo', 'it is todo', aos.tasks.get(h.id).status);
    assert(dispatched.includes(h.id), 'and dispatches immediately');
    const g = await create('ses_g', { title: 'plan step 1', assignee: 'agent:qa' });
    assert(g.ok === true && !g.proposed && aos.tasks.get(g.id).status === 'todo', 'a goal-plan run files straight to the board', g);
    const mine = await member(alice, 'POST', '/api/tasks', { title: 'my own task' });
    assert(mine.body.task && mine.body.task.status === 'todo', "a human's own task is todo from birth", mine.body);
  }

  console.log('\n\x1b[1m5) deciding: who may, and what each verdict does\x1b[0m');
  {
    const deny = await member(bob, 'POST', '/api/tasks/proposals/decide', { ids: [r1.id], action: 'accept' });
    assert(deny.status === 403, 'a bystander member cannot decide someone else\'s proposal', deny);
    assert(aos.tasks.get(r1.id).status === 'proposed', 'and nothing moved');
    const patchDeny = await member(bob, 'PATCH', `/api/tasks/${r1.id}`, { status: 'todo' });
    assert(patchDeny.status === 403, 'the board PATCH is gated the same way — no side door', patchDeny);

    const ok = await member(alice, 'POST', '/api/tasks/proposals/decide', { ids: [r3.id], action: 'accept' });
    assert(ok.status === 200 && ok.body.decided.length === 1, 'the run-as human accepts one', ok);
    assert(aos.tasks.get(r3.id).status === 'todo', 'accepted → todo');
    assert(taskCards(r3.id).length === 1, 'NOW the human assignee gets "assigned to you"', taskCards(r3.id).length);
    assert(cards('ses_a')[0].status === 'open', 'the card stays open while others are undecided');

    const listed = tm.listMessages(alice, 'mine').find((m) => m.type === 'task.proposed');
    const st = Object.fromEntries(listed.args.tasks.map((x) => [x.id, x.status]));
    assert(st[r3.id] === 'todo' && st[r1.id] === 'proposed', 'the inbox card shows each task\'s LIVE status', st);
    // The card snapshots only id/title/assignee; what a reviewer decides ON (why, urgency, deadline) is
    // hydrated from the live task — a bare truncated title is not decidable.
    const row1 = listed.args.tasks.find((x) => x.id === r1.id);
    assert(row1.body === 'found while fixing X' && row1.priority === 2 && typeof row1.createdAt === 'number', 'a row carries the live body, priority and filing time', row1);
    const due = Date.now() + 2 * 3600_000;
    const rich = await create('ses_a', { title: 'SLA follow-up', suggestedAssignee: 'me', body: 'x'.repeat(5000), priority: 0, dueAt: due, labels: ['sla'], criteria: 'customer replied to' });
    const richRow = tm.listMessages(alice, 'mine').find((m) => m.type === 'task.proposed').args.tasks.find((x) => x.id === rich.id);
    assert(richRow.dueAt === due && richRow.priority === 0 && richRow.labels[0] === 'sla' && richRow.criteria === 'customer replied to', 'deadline, labels and definition of done ride along', richRow);
    assert(richRow.body.length < 1300 && richRow.body.endsWith('…'), 'a long body is capped for the card', richRow.body.length);
    aos.tasks.update(rich.id, { title: 'SLA follow-up (renamed)', by: 'owner' });
    const renamed = tm.listMessages(alice, 'mine').find((m) => m.type === 'task.proposed').args.tasks.find((x) => x.id === rich.id);
    assert(renamed.title === 'SLA follow-up (renamed)', 'the title is live too, not the filing snapshot', renamed.title);
    aos.tasks.update(rich.id, { status: 'cancelled', by: 'owner' }); // out of the way, without a card-decision audit row

    await member(alice, 'POST', '/api/tasks/proposals/decide', { ids: [r1.id], action: 'dismiss' });
    assert(aos.tasks.get(r1.id).status === 'cancelled', 'dismissed → cancelled (the record survives)');
    // The last one decided on the BOARD, not the card — the card must still close.
    const viaBoard = await member(owner, 'PATCH', `/api/tasks/${r2.id}`, { status: 'todo' });
    assert(viaBoard.status === 200, 'an admin can accept from the board', viaBoard);
    assert(cards('ses_a')[0].status === 'approved', 'every task decided → the card closes, however they were decided', cards('ses_a')[0].status);
    const acc = aos.db.prepare("SELECT count(*) n FROM audit_events WHERE type IN ('task.proposal.accepted','task.proposal.dismissed')").get().n;
    assert(acc === 3, 'every decision is audited — card and board alike', acc);
  }

  console.log('\n\x1b[1m6) "dismiss all" on a card, and a deleted proposal closes its card\x1b[0m');
  {
    const cb = cards('ses_b')[0];
    const all = await member(owner, 'POST', '/api/tasks/proposals/decide', { messageId: cb.id, action: 'dismiss' });
    assert(all.status === 200 && all.body.decided.length === 1, 'messageId decides every task on that card', all);
    assert(cards('ses_b')[0].status === 'rejected', 'all dismissed → the card reads rejected', cards('ses_b')[0].status);

    addSession('ses_d', 'sec-d', alice.id, alice.id); SECRETS.ses_d = 'sec-d';
    const d = await create('ses_d', { title: 'to be deleted', suggestedAssignee: 'me' });
    const del = await member(owner, 'DELETE', `/api/tasks/${d.id}`);
    assert(del.status === 200, 'an admin deletes the proposal', del);
    assert(cards('ses_d')[0].status === 'rejected', 'and its card closes rather than asking about a task that is gone', cards('ses_d')[0].status);
  }

  console.log('\n\x1b[1m6b) re-assign from the card, and "Accept & run"\x1b[0m');
  {
    addSession('ses_r', 'sec-r', alice.id, alice.id); SECRETS.ses_r = 'sec-r';
    const p1 = await create('ses_r', { title: 'reassign me', suggestedAssignee: bob.id });
    const bad = await member(alice, 'POST', '/api/tasks/proposals/decide', { ids: [p1.id], action: 'assign', assignee: 'agent:nope' });
    assert(bad.status === 400, 'an unknown assignee is refused', bad);
    const byBob = await member(bob, 'POST', '/api/tasks/proposals/decide', { ids: [p1.id], action: 'assign', assignee: bob.id });
    assert(byBob.status === 403 && !aos.tasks.get(p1.id).assignee, 'a bystander cannot re-point it', byBob);
    const cleared = await member(alice, 'POST', '/api/tasks/proposals/decide', { ids: [p1.id], action: 'assign', assignee: null });
    assert(cleared.status === 200 && !aos.tasks.get(p1.id).assignee && aos.tasks.get(p1.id).status === 'proposed', 'null clears the pick and leaves it proposed', aos.tasks.get(p1.id));
    assert(taskCards(p1.id).length === 0, 'and nobody hears about work no one accepted', taskCards(p1.id).length);

    const p0 = await create('ses_r', { title: 'assign from the card', suggestedAssignee: 'agent:qa' });
    const toBob = await member(alice, 'POST', '/api/tasks/proposals/decide', { ids: [p0.id], action: 'assign', assignee: bob.id });
    const t0 = aos.tasks.get(p0.id);
    assert(toBob.status === 200 && toBob.body.reassigned.includes(p0.id) && !toBob.body.decided.length && t0.assignee === bob.id && t0.status === 'proposed', 'picking an assignee on the card re-points it but leaves it proposed', t0);
    assert(taskCards(p0.id).length === 0, 'and nobody hears about it before it is accepted', taskCards(p0.id).length);
    assert(cards('ses_r')[0].status === 'open', 'so the review card stays up for Accept / Accept & run', cards('ses_r')[0].status);
    const acc0 = await member(alice, 'POST', '/api/tasks/proposals/decide', { ids: [p0.id], action: 'accept' });
    assert(acc0.status === 200 && acc0.body.decided.includes(p0.id) && aos.tasks.get(p0.id).status === 'todo' && aos.tasks.get(p0.id).assignee === bob.id, 'Accept then puts it on the board with the new pick', aos.tasks.get(p0.id));
    assert(taskCards(p0.id).length === 1, 'and the new assignee hears about it exactly once', taskCards(p0.id).length);

    const noAgent = await member(owner, 'POST', '/api/tasks/proposals/decide', { ids: [p1.id], action: 'accept', run: true });
    assert(noAgent.body.error && aos.tasks.get(p1.id).status === 'proposed', 'Accept & run without an agent assignee accepts nothing', noAgent.body);
    const memberRun = await member(alice, 'POST', '/api/tasks/proposals/decide', { ids: [p1.id], action: 'accept', run: true, assignee: 'agent:qa' });
    assert(/not assigned to run/.test(memberRun.body.error || '') && aos.tasks.get(p1.id).status === 'proposed', 'a member who cannot run that agent does not half-accept it', memberRun.body);
    assert(aos.tasks.get(p1.id).assignee === 'agent:qa', 'though the re-assignment they asked for still lands');

    dispatched.length = 0;
    const go = await member(owner, 'POST', '/api/tasks/proposals/decide', { ids: [p1.id], action: 'accept', run: true });
    assert(go.status === 200 && go.body.decided.includes(p1.id) && aos.tasks.get(p1.id).status === 'todo', 'Accept & run accepts it', go.body);
    assert(dispatched.includes(p1.id) && go.body.dispatched.length === 1, 'and dispatches it in the same click', go.body);
    const rev = aos.db.prepare("SELECT count(*) n FROM audit_events WHERE type = 'task.proposal.reassigned'").get().n;
    assert(rev === 2, 'each re-assignment is audited (clearing an already-empty pick is not one)', rev);
  }

  console.log('\n\x1b[1m9) a proposal SUGGESTS who should work it; assigning on the board accepts it\x1b[0m');
  {
    addSession('ses_s', 'sec-s', alice.id, alice.id); SECRETS.ses_s = 'sec-s';
    const none = await create('ses_s', { title: 'no pick' });
    assert(none.ok === false && /suggest/.test(none.error || '') && /engineer/.test(none.error || ''), 'a proposal with no suggestion is refused, with the roster', none);
    const ghost = await create('ses_s', { title: 'ghost pick', suggestedAssignee: 'agent:nope' });
    assert(ghost.ok === false && /no agent "nope"/.test(ghost.error || ''), 'an unknown suggested agent is refused', ghost);

    const s1 = await create('ses_s', { title: 'qa should look', suggestedAssignee: 'agent:qa' });
    const t1 = aos.tasks.get(s1.id);
    assert(s1.ok && s1.proposed && s1.suggestedAssignee === 'agent:qa', 'filed as a proposal, the pick echoed back', s1);
    assert(!t1.assignee && t1.suggestedAssignee === 'agent:qa', 'recorded as a SUGGESTION, not an assignee', t1);
    const viaAssignee = await create('ses_s', { title: 'legacy arg', assignee: 'agent:qa' });
    const t2 = aos.tasks.get(viaAssignee.id);
    assert(!t2.assignee && t2.suggestedAssignee === 'agent:qa', 'an assignee on a proposal is read as the suggestion too', t2);
    const listed = tm.listMessages(alice, 'mine').find((m) => m.type === 'task.proposed' && m.sessionId === 'ses_s');
    assert(listed.args.tasks.find((x) => x.id === s1.id).suggestedAssignee === 'agent:qa', 'the Inbox card carries the suggestion');

    const rev = await agentPost('/api/tasks/update', 'ses_s', { id: s1.id, assignee: 'agent:engineer' });
    const t1b = aos.tasks.get(s1.id);
    assert(rev.ok && !t1b.assignee && t1b.suggestedAssignee === 'agent:engineer' && t1b.status === 'proposed', 'the agent re-pointing it only revises its suggestion', t1b);

    const acc = await member(alice, 'POST', '/api/tasks/proposals/decide', { ids: [viaAssignee.id], action: 'accept' });
    const t2b = aos.tasks.get(viaAssignee.id);
    assert(acc.status === 200 && t2b.status === 'todo' && t2b.assignee === 'agent:qa', 'accepting adopts the suggestion as the assignee', t2b);

    const nosy = await member(bob, 'PATCH', `/api/tasks/${s1.id}`, { assignee: bob.id });
    assert(nosy.status === 403 && aos.tasks.get(s1.id).status === 'proposed' && !aos.tasks.get(s1.id).assignee, 'a bystander cannot accept it by assigning', nosy);
    const pick = await member(alice, 'PATCH', `/api/tasks/${s1.id}`, { assignee: 'agent:qa' });
    const t1c = aos.tasks.get(s1.id);
    assert(pick.status === 200 && t1c.status === 'todo' && t1c.assignee === 'agent:qa', 'assigning on the board moves the proposal to todo', t1c);
    const ev = aos.db.prepare("SELECT data FROM audit_events WHERE type = 'task.proposal.accepted' AND data LIKE ?").all(`%${s1.id}%`);
    assert(ev.length === 1 && /"via":"assign"/.test(ev[0].data), 'audited as an accept, via assign', ev);

    const s3 = await create('ses_s', { title: 'run it', suggestedAssignee: 'agent:qa' });
    dispatched.length = 0;
    const go = await member(owner, 'POST', '/api/tasks/proposals/decide', { ids: [s3.id], action: 'accept', run: true });
    assert(go.status === 200 && dispatched.includes(s3.id) && aos.tasks.get(s3.id).assignee === 'agent:qa', 'Accept & run dispatches to the suggested agent', go.body);

    const s4 = await create('ses_s', { title: 'dismiss me', suggestedAssignee: 'agent:qa' });
    await member(alice, 'PATCH', `/api/tasks/${s4.id}`, { status: 'cancelled' });
    assert(!aos.tasks.get(s4.id).assignee, 'dismissing does not adopt the suggestion', aos.tasks.get(s4.id));
    const s5 = await create('ses_s', { title: 'status accept', suggestedAssignee: 'agent:qa' });
    await member(alice, 'PATCH', `/api/tasks/${s5.id}`, { status: 'todo' });
    assert(aos.tasks.get(s5.id).assignee === 'agent:qa', 'moving it to todo from the status picker adopts it too', aos.tasks.get(s5.id));
  }

  console.log('\n\x1b[1m6c) a start date: accepting schedules it, nothing starts early\x1b[0m');
  {
    const DAY = 86_400_000, soon = Date.now() + 3 * DAY;
    const decide = (who, body) => member(who, 'POST', '/api/tasks/proposals/decide', body);
    const setStart = (id, at) => aos.db.prepare('UPDATE tasks SET start_at = ? WHERE id = ?').run(at, id);
    const queued = (id) => aos.tasks.dispatchable('testco').some((t) => t.id === id);
    addSession('ses_t', 'sec-t', alice.id, alice.id); SECRETS.ses_t = 'sec-t';
    const a = await create('ses_t', { title: 'dated by the agent', suggestedAssignee: 'agent:qa', startAt: soon });
    const b = await create('ses_t', { title: 'only a deadline', suggestedAssignee: 'agent:qa', dueAt: soon });
    const row = tm.listMessages(owner, 'all').find((m) => m.type === 'task.proposed' && m.sessionId === 'ses_t').args.tasks.find((x) => x.id === a.id);
    assert(row.startAt === soon, 'the agent\'s start date reaches the card', row);

    const past = await decide(owner, { action: 'start', starts: { [b.id]: Date.now() - 1000 } });
    assert(past.status === 400, 'a start date in the past is refused', past);
    const nosy = await decide(bob, { action: 'start', starts: { [b.id]: soon } });
    assert(nosy.status === 403 && !aos.tasks.get(b.id).startAt, 'a bystander cannot set one', nosy);
    await decide(alice, { action: 'start', starts: { [b.id]: soon } });
    assert(aos.tasks.get(b.id).startAt === soon && aos.tasks.get(b.id).status === 'proposed', 'setting one leaves it proposed', aos.tasks.get(b.id));

    const cannot = await decide(alice, { action: 'accept', ids: [a.id] });
    assert(/not assigned to run/.test(cannot.body.error || '') && aos.tasks.get(a.id).status === 'proposed', 'scheduling needs the right to run that agent', cannot.body);
    dispatched.length = 0;
    const ok = await decide(owner, { action: 'accept', ids: [a.id] });
    const t = aos.tasks.get(a.id);
    assert(ok.body.scheduled.includes(a.id) && t.status === 'todo' && t.autoDispatch && t.assignee === 'agent:qa', 'accepting it schedules it', t);
    assert(!dispatched.length && !queued(a.id), 'and nothing starts now', dispatched);
    assert(autos.canDispatch(a.id, { guard: true }).code === 'scheduled', 'an agent or the tick cannot start it early');
    assert(autos.canDispatch(a.id, { guard: false }).ok, 'a person can', autos.canDispatch(a.id, { guard: false }));
    addSession('ses_q', 'sec-q', alice.id, alice.id); SECRETS.ses_q = 'sec-q';
    aos.db.prepare("UPDATE term_sessions SET agent = 'qa' WHERE id = 'ses_q'").run();
    const claim = await agentPost('/api/tasks/claim', 'ses_q', { id: a.id });
    assert(!claim.ok && /does not start before/.test(claim.error), 'its own agent cannot claim it early', claim);
    const wait = await agentPost('/api/tasks/wait', 'ses_q', { id: a.id });
    assert(!wait.ok && /scheduled/.test(wait.error), 'waiting on it returns at once', wait);
    setStart(a.id, Date.now() - 1000);
    assert(queued(a.id), 'when the date arrives the tick picks it up');

    await member(owner, 'PATCH', `/api/tasks/${a.id}`, { startAt: soon });
    await member(owner, 'PATCH', `/api/tasks/${a.id}`, { startAt: null });
    assert(!queued(a.id) && !aos.tasks.get(a.id).startAt, 'clearing the date un-schedules it instead of starting it', aos.tasks.get(a.id));
    const denied = await member(alice, 'PATCH', `/api/tasks/${a.id}`, { startAt: soon });
    assert(denied.status === 403, 'the board gates scheduling the same way', denied);

    const plain = await create('ses_t', { title: 'no date at all', suggestedAssignee: 'agent:qa' });
    await decide(owner, { action: 'accept', ids: [plain.id] });
    assert(!aos.tasks.get(plain.id).autoDispatch && !queued(plain.id), 'without a date, accepting still starts nothing', aos.tasks.get(plain.id));

    const made = await member(owner, 'POST', '/api/tasks', { title: 'mine, later', assignee: 'agent:qa', startAt: soon });
    assert(made.body.task.autoDispatch && !queued(made.body.task.id), 'a person can file a scheduled task directly', made.body);
    aos.tasks.markDispatched(made.body.task.id, 'ses_x');
    assert(!aos.tasks.get(made.body.task.id).startAt, 'running it early drops the date, so a retry is not held back');

    const od = aos.tasks.create({ tenant: 'testco', title: 'due the day it starts', createdBy: owner.id, startAt: Date.now() - 1000, dueAt: Date.now() - 9 * 3_600_000 });
    assert(!aos.tasks.overdue('testco', Date.now()).some((x) => x.id === od.id), 'a task due the day it starts is not overdue that morning');
  }

  console.log('\n\x1b[1m7) nothing moves INTO proposed; goals ignore it; the queue is capped\x1b[0m');
  {
    const td = aos.tasks.create({ tenant: 'testco', title: 'plain', createdBy: owner.id });
    const into = await member(owner, 'PATCH', `/api/tasks/${td.id}`, { status: 'proposed' });
    assert(into.status === 400, 'a human cannot park a real task as "proposed"', into);
    const intoA = await agentPost('/api/tasks/update', 'ses_a', { id: td.id, status: 'proposed' });
    assert(intoA.ok === false, 'nor can an agent', intoA);

    const goal = aos.goals.create({ tenant: 'testco', title: 'G', createdBy: owner.id });
    aos.tasks.create({ tenant: 'testco', title: 'real', goalId: goal.id, createdBy: owner.id });
    aos.tasks.create({ tenant: 'testco', title: 'maybe', goalId: goal.id, createdBy: 'agent:engineer', status: 'proposed' });
    const pg = aos.goals.progress(goal.id);
    assert(pg.counted === 1, 'an unaccepted proposal does not count against a goal', pg);

    addSession('ses_c', 'sec-c', alice.id, alice.id); SECRETS.ses_c = 'sec-c';
    let last;
    for (let i = 0; i < 30; i++) { last = await create('ses_c', { title: `flood ${i}`, suggestedAssignee: 'me' }); if (!last.ok) break; }
    assert(last.ok === false && /waiting for a human/.test(last.error || ''), 'past 25 open proposals the agent is told to stop', last);
    const open = aos.tasks.openProposals('testco', 'agent:engineer');
    assert(open <= 26, 'the queue stays bounded', open);
    const dup = cards('ses_c');
    assert(dup.length === 1, 'and 25 filings are still ONE card', dup.length);
  }

  console.log('\n\x1b[1m8) the workspace switch turns the lane off\x1b[0m');
  {
    const sw = await member(owner, 'PUT', '/api/settings/task-proposals', { enabled: false });
    assert(sw.status === 200 && sw.body.enabled === false, 'owner turns it off', sw);
    const swDeny = await member(alice, 'PUT', '/api/settings/task-proposals', { enabled: true });
    assert(swDeny.status === 403, 'a member cannot flip it', swDeny);
    addSession('ses_e', 'sec-e', alice.id, alice.id); SECRETS.ses_e = 'sec-e';
    const off = await create('ses_e', { title: 'straight on' });
    assert(off.ok === true && !off.proposed && aos.tasks.get(off.id).status === 'todo', 'off → an agent task is todo again', off);
    assert(cards('ses_e').length === 0, 'and no card is posted');
  }

  autos.dispatchTask = realDispatch;
  server.close();
  await registry.stopAll?.();
  console.log(`\n${pass} passed, ${fail} failed`);
  fs.rmSync(HOME, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
