#!/usr/bin/env node
/* Asking for bigger bets (src/edge/bet-asks.ts), and agents suggesting a goal for an Overview area.
 *
 * What must hold: an ask happens only when the bets cannot close the gap or the number falls with none running;
 * it cannot repeat, burst or run while a person still has bets to decide; and NOTHING an agent does can start a
 * bet that waits for a person. Starting one hands the work to its runner exactly once.
 * Isolated home; sessions are stubbed, so no agent runs.
 */
const fs = require('fs'), os = require('os'), path = require('path');
const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-betasks-test-'));
Object.assign(process.env, { AGENT_OS_HOME: HOME, AGENT_OS_TENANT: 'testco', AOS_NO_TTYD: '1' });
let fail = 0;
const ok = (c, name, d) => { if (!c) fail++; console.log(`  ${c ? '✓' : '✗'} ${name}${c || d === undefined ? '' : ' ' + JSON.stringify(d).slice(0, 400)}`); };
const DAY = 86_400_000;

(async () => {
  const { TenantRegistry } = require(path.join(ROOT, 'dist/tenant-registry.js'));
  const { createHttpServer } = require(path.join(ROOT, 'dist/server.js'));
  const { betGap, goalsToAsk, BET_ASK_BY } = require(path.join(ROOT, 'dist/edge/bet-asks.js'));
  const registry = new TenantRegistry(ROOT, 0, path.join(ROOT, 'config/agent-os.config.json'));
  registry.bootAll();
  const rt = registry.default(), { os: aos, tm } = rt, autos = rt.autos ?? rt.automations;
  const server = createHttpServer(registry);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const owner = aos.team.listMembers().find((m) => m.role === 'owner');
  const cookie = (await fetch(`${base}/accept?token=${aos.team.issueLoginLink(owner.email).token}`, { method: 'POST', redirect: 'manual' })).headers.get('set-cookie').split(';')[0];
  const call = async (method, route, body, headers = { cookie }) => { const r = await fetch(base + route, { method, headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };

  const spawned = [];
  const session = (agent, prov, task = '') => {
    const id = `ses_ask${spawned.length}`;
    aos.db.prepare('INSERT INTO term_sessions (id, agent, title, task, tmux, status, spawned_by, created_at, secret, updated_at, run_as, headless) VALUES (?,?,?,?,?,?,?,?,?,?,?,1)')
      .run(id, agent, 't', task, `aos-${id}`, 'running', prov, Date.now(), `sec-${id}`, Date.now(), owner.id);
    spawned.push({ id, agent, prov, task });
    return { id };
  };
  tm.createSession = (agent, _title, task, prov) => session(agent, prov, task);
  const as = (s) => (route, body) => call('POST', route, { session: s.id, ...body }, { 'x-aos-secret': `sec-${s.id}` });
  const worker = [...aos.agents.values()].find((a) => a.runtime === 'claude-code').id;

  const mkGoal = (title, values, metric = {}, extra = {}) => {
    const g = aos.goals.create({ tenant: aos.tenant, title, owner: owner.id, createdBy: owner.id, metric: { name: title, target: 100, direction: 'up', everyDays: 1, ...metric }, ...extra });
    values.forEach((v, i) => aos.goals.addReading(g.id, v, 'x', { at: Date.now() - (values.length - 1 - i) * 30 * DAY }));
    return aos.goals.get(g.id);
  };
  const bet = (g, o = {}) => aos.bets.create({ tenant: aos.tenant, goalId: g.id, title: 'b', createdBy: owner.id, ...o });

  console.log('When more bets are needed');
  const short = mkGoal('Clicks', [40, 45, 50]);
  ok(!betGap(aos, short).reason, 'a rising number with no bets is left alone', betGap(aos, short));
  bet(short, { expectedLift: 5 });
  ok(betGap(aos, short).reason === 'short' && betGap(aos, short).missing === 50 && betGap(aos, short).promised === 5, 'bets that add up to too little are short', betGap(aos, short));
  const enough = mkGoal('Enough', [40, 45, 50]); bet(enough, { expectedLift: 60 });
  ok(!betGap(aos, enough).reason, 'bets that can close the gap are enough');
  const unsaid = mkGoal('Unsaid', [40, 45, 50]); bet(unsaid);
  ok(!betGap(aos, unsaid).reason, 'a bet with no prediction is not called too small');
  const down = mkGoal('Churn', [10, 14, 20], { target: 5, direction: 'down' });
  ok(betGap(aos, down).reason === 'worse' && betGap(aos, down).missing === 15, 'a number getting worse with nothing running', betGap(aos, down));
  const parent = mkGoal('Parent', [90, 70, 50]), child = mkGoal('Child', [40, 45, 50], {}, { parentId: parent.id }); bet(child, { expectedLift: 80 });
  ok(!betGap(aos, parent).reason, 'a bet on a goal below counts for a falling parent', betGap(aos, parent));
  const stale = mkGoal('Stale', [90, 70, 50]); aos.db.prepare('UPDATE goal_readings SET at = at - ? WHERE goal_id = ?').run(20 * DAY, stale.id);
  ok(!betGap(aos, stale).reason, 'a number nobody updates is a measuring problem, not a bet problem');

  console.log('The scheduler');
  ok(goalsToAsk(aos).map((g) => g.id).join() === [down.id, short.id].join(), 'falling numbers come first', goalsToAsk(aos).map((g) => g.title));
  const sweep = (n = 0) => { autos.lastBetAskSweep = 0; autos.sweepBetAsks(new Date(Date.now() + n)); };
  sweep();
  ok(!spawned.length, 'it asks for nothing until an owner turns it on');
  ok((await call('POST', '/api/goals/ask-for-bets', { on: true })).askForBets === true && (await call('GET', '/api/goals')).askForBets === true, 'an owner turns it on');
  sweep();
  await new Promise((r) => setTimeout(r, 20));
  ok(spawned.length === 1 && spawned[0].agent === 'strategist' && spawned[0].prov === `bets:${down.id}`, 'one ask at a time', spawned.map((s) => s.prov));
  ok(spawned[0].task.includes('getting worse') && !spawned[0].task.includes('\\n'), 'the brief says why');
  sweep(); sweep(); await new Promise((r) => setTimeout(r, 20));
  ok(spawned.length === 2 && spawned[1].prov === `bets:${short.id}`, 'never the same goal twice in a fortnight', spawned.map((s) => s.prov));
  const third = mkGoal('Third', [90, 70, 50]);
  ok(!goalsToAsk(aos).length && goalsToAsk(aos, Date.now() + DAY + 1000)[0]?.id === third.id, 'at most two asks a day, then the next goal');
  ok(aos.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE type='bets.asked' AND principal=?").get(BET_ASK_BY).n === 2, 'each ask is in the audit log');

  console.log('Only a person starts a bet');
  const ask = as(spawned[0]);
  const good = { goalId: down.id, title: 'Win back', hypothesis: 'h', expectedLift: 10, runner: worker, start: true };
  ok(/runner/.test((await ask('/api/agent/bets/propose', { ...good, runner: undefined })).error), 'an asked bet names who does the work');
  ok(/cannot run/.test((await ask('/api/agent/bets/propose', { ...good, runner: 'nobody' })).error), 'and that agent must exist');
  const p1 = await ask('/api/agent/bets/propose', good);
  ok(p1.bet?.state === 'proposed' && !p1.bet.startedAt, 'start:true from an asked agent is still only a proposal', p1);
  await ask('/api/agent/bets/propose', { ...good, title: 'Two' });
  const cards = () => aos.db.prepare("SELECT COUNT(*) n FROM messages WHERE session_id=? AND status IN ('open','pending')").get(`system:bets-proposed-${down.id}`).n;
  ok(cards() === 1, 'one inbox card for the whole ask', cards());
  const needs = (g) => tm.listMessages(owner).find((m) => m.sessionId === `system:bets-proposed-${g.id}` && m.status === 'open');
  ok(needs(down)?.needsYou === 'review' && needs(down).args.goalId === down.id && !needs(down).body.includes('**'), 'and it is a decision under "Needs you", not an alert', needs(down));
  await ask('/api/agent/bets/propose', { ...good, title: 'Three' });
  ok(/already wait/.test((await ask('/api/agent/bets/propose', { ...good, title: 'Four' })).error), 'at most three wait at once');
  const other = as(session(worker, 'automation:x'));
  for (const state of ['running', 'waiting', 'judging', 'kept']) ok((await other('/api/agent/bets/update', { betId: p1.bet.id, state, lesson: 'x' })).status === 403, `no agent can move it to ${state}`);
  ok(aos.bets.get(p1.bet.id).state === 'proposed', 'it is still waiting');
  ok(/waiting for you/.test((await call('POST', `/api/goals/${down.id}/ask-for-bets`)).error || '') || /already working/.test((await call('POST', `/api/goals/${down.id}/ask-for-bets`)).error || ''), 'no second ask while the first is open');

  const board = await call('GET', `/api/bets?goal=${down.id}`);
  ok(board.bets[0].runBy === worker && board.gap.proposed === 3 && !!board.askBlocked && !!board.askedAt, 'the board says who will do it and why asking is off', board);
  const before = spawned.length;
  const started = await call('PATCH', `/api/bets/${p1.bet.id}`, { state: 'running' });
  const task = aos.tasks.get(started.taskId);
  ok(started.bet.state === 'running' && !!started.bet.judgeAt && task?.assignee === `agent:${worker}` && task.betId === p1.bet.id && task.owner === owner.id, 'starting it gives the runner one task, as the person who started it', { started, task });
  ok(spawned.length === before + 1 && spawned.at(-1).agent === worker, 'and the work begins');
  await call('PATCH', `/api/bets/${p1.bet.id}`, { state: 'running' });
  ok(aos.tasks.list({ tenant: aos.tenant, limit: 50 }).filter((t) => t.betId === p1.bet.id).length === 1, 'pressing start again adds nothing');
  for (const b of aos.bets.list(aos.tenant, { goalId: down.id, state: 'proposed' })) await call('PATCH', `/api/bets/${b.id}`, { state: 'killed' });
  const no = aos.bets.list(aos.tenant, { goalId: down.id, state: 'killed' });
  ok(no.length === 2 && no.every((b) => /Declined before it started/.test(b.lesson)) && cards() === 0, 'declining needs no lesson, is remembered, and clears the card', no);
  ok((await other('/api/agent/bets/update', { betId: no[0].id, state: 'running' })).status === 403 && aos.bets.get(no[0].id).state === 'killed', 'an agent cannot revive a declined bet');
  const own = await other('/api/agent/bets/propose', { goalId: enough.id, title: 'Own', expectedLift: 1 });
  ok(own.bet?.state === 'running', "an agent's own bet still starts as before", own);

  const held = await other('/api/agent/bets/propose', { goalId: enough.id, title: 'Held', expectedLift: 1, start: false });
  ok(held.bet?.state === 'proposed' && needs(enough)?.needsYou === 'review', 'a bet any agent leaves for a person asks for that person', needs(enough));
  await other('/api/agent/bets/update', { betId: held.bet.id, state: 'killed', lesson: 'not needed' });
  ok(!needs(enough), 'and the card goes when the agent withdraws it');
  const { TerminalManager } = require(path.join(ROOT, 'dist/terminal.js'));
  const boot = () => new TerminalManager(aos, 'http://127.0.0.1:0', path.join(HOME, 'heal.sock'));
  const late = aos.bets.create({ tenant: aos.tenant, goalId: third.id, title: 'Late', createdBy: 'agent:x', start: false });
  for (const g of [third, enough]) tm.postSystemCard({ topic: `bets-proposed-${g.id}`, type: 'notification', title: 'old', body: 'x', audience: { kind: 'member', id: owner.id }, args: { goalId: g.id }, notify: false });
  boot();
  ok(needs(third)?.needsYou === 'review' && !needs(enough), 'a restart moves an old alert to "Needs you", and closes one with nothing left to decide', { late: late.id, third: needs(third), enough: needs(enough) });

  const topic = `system:bets-proposed-${third.id}`;
  aos.bets.create({ tenant: aos.tenant, goalId: third.id, title: 'Later', createdBy: 'agent:x', start: false });
  aos.db.prepare('DELETE FROM messages WHERE session_id = ?').run(topic);
  boot(); boot();
  const made = aos.db.prepare('SELECT * FROM messages WHERE session_id = ?').all(topic);
  ok(made.length === 1 && needs(third)?.needsYou === 'review' && / and 1 more\./.test(made[0].body), 'a restart adds the card that waiting bets never had, once', made);
  aos.db.prepare("UPDATE messages SET status = 'cancelled' WHERE session_id = ?").run(topic);
  boot();
  ok(!needs(third), 'and does not bring back one that was closed');

  console.log('Suggesting a goal for an Overview area');
  const areas = [{ id: 'trust', name: 'Trust', goalId: null }, { id: 'money', name: 'Money', goalId: short.id }];
  ok(!tm.buildCompanyMd('x').includes('no goal watches yet'), 'agents are told nothing until the owner sets the page up');
  await call('PUT', '/api/overview', { mainGoalId: short.id, areas });
  ok(tm.buildCompanyMd('x').includes('no goal watches yet: Trust (area "trust")'), 'then they see the empty area');
  ok(/already has a goal/.test((await other('/api/goals/propose', { title: 'X', area: 'money' })).error) && !aos.goals.list({ tenant: aos.tenant, status: 'draft' }).length, 'a filled area refuses, and no stray goal is made');
  ok(/"trust"/.test((await other('/api/goals/propose', { title: 'X', area: 'nope' })).error), 'an unknown area names the ones that are empty');
  ok(/no goal watches/.test(tm.buildCompanyMd('x')) && (await other('/api/goals/update', { id: enough.id, area: 'trust', rationale: 'It shows it.' })).ok, 'an agent suggests a goal that exists, whatever its track record');
  ok(!tm.buildCompanyMd('x').includes('no goal watches yet') && /already suggested/.test((await other('/api/goals/propose', { title: 'Y', area: 'trust' })).error), 'one suggestion per area');
  const page = await call('GET', '/api/overview');
  ok(page.suggestions.length === 1 && page.suggestions[0].by === worker && page.areas[0].goalId === null && page.gaps[enough.id], 'the owner sees it and nothing changed by itself', page.suggestions);
  ok((await call('POST', '/api/overview/decline', { areaId: 'trust', goalId: enough.id })).ok && !(await call('GET', '/api/overview')).suggestions.length, 'the owner declines');
  ok(/already declined/.test((await other('/api/goals/update', { id: enough.id, area: 'trust', rationale: 'Again.' })).error), 'and it is not suggested again');
  const drafted = await other('/api/goals/propose', { title: 'Reviews', body: 'why', area: 'trust' });
  const list = await fetch(`${base}/api/goals/list?session=${spawned[0].id}`, { headers: { 'x-aos-secret': `sec-${spawned[0].id}` } }).then((r) => r.json());
  ok(drafted.ok && (await call('GET', '/api/overview')).suggestions[0]?.goalId === drafted.id && list.overview.mainGoalId === short.id, 'a new goal can be proposed for an area', drafted);

  server.close(); registry.stopAll?.();
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(fail ? `${fail} failed` : 'all passed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
