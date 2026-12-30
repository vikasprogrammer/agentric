#!/usr/bin/env node
/* An agent may SUGGEST the number a goal is judged by; only a human may set it.
 *
 * Before this, goal_propose had no metric field: the agent wrote the number as prose, the human activated a
 * goal with no metric, and every later goal_measure was refused until someone retyped it by hand.
 *
 * Pinned here: the suggestion travels with the draft and counts for nothing until activation; activating
 * files the dated baseline as the first reading under its real author; a metric change waits for a human
 * at EVERY maturity (an agent that could set it could move its own target); approving a stale card does
 * not undo a human's edit; and a bad metric is refused by field name.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-goalmetricprop-test-'));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';
delete process.env.AGENT_OS_SECRET_KEY;

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d !== undefined ? ' — ' + JSON.stringify(d).slice(0, 400) : ''}`));
const section = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);
const DAY = 86_400_000;
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);

(async () => {
  const { createHttpServer } = require(path.join(ROOT, 'dist/server.js'));
  const { TenantRegistry } = require(path.join(ROOT, 'dist/tenant-registry.js'));
  const { readReadingAt } = require(path.join(ROOT, 'dist/state/goal-metric.js'));
  const registry = new TenantRegistry(ROOT, 0, path.join(ROOT, 'config/agent-os.config.json'));
  registry.bootAll();
  const { os: aos, tm } = registry.default();
  const server = createHttpServer(registry);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const dir = path.join(aos.paths.userAgents, 'marketer');
  fs.mkdirSync(dir, { recursive: true });
  const manifest = { id: 'marketer', version: '1.0.0', description: 'm', principal: 'svc-marketer', policyContext: 'default@v3', runtime: 'claude-code' };
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify(manifest) + '\n');
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# M\n');
  aos.registerAgent({ ...manifest, dir });
  const session = tm.createSession('marketer', 'goal metric test', 'task');
  const secret = aos.db.prepare('SELECT secret FROM term_sessions WHERE id = ?').get(session.id).secret;
  const agent = async (p, body) => (await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-aos-secret': secret }, body: JSON.stringify({ session: session.id, ...body }) })).json();
  const owner = aos.team.listMembers().find((m) => m.role === 'owner');
  const cookie = `aos_sid=${aos.team.createSession(owner.id)}`;
  const human = async (method, p, body) => (await fetch(base + p, { method, headers: { cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json();
  const goal = (id) => aos.goals.get(id);
  const readings = (id) => aos.goals.readings(id);
  const cardFor = (id) => tm.openGoalUpdateProposals(id)[0];

  const at = ymd(Date.now() - 3 * DAY);
  const METRIC = { name: 'Google impressions, 6 test pages', unit: 'impressions per 28 days', target: 60, baseline: 18, baselineAt: at, everyDays: 28, source: 'Search Console, final data' };

  section('1) goal_propose carries the metric on a draft, and nothing can be recorded yet');
  const p1 = await agent('/api/goals/propose', { title: 'Get app pages found', body: 'why', metric: METRIC, due: '2030-02-02' });
  assert(p1.ok && goal(p1.id).status === 'draft', 'a draft is created', p1);
  const m1 = goal(p1.id).metric;
  assert(m1.name === METRIC.name && m1.target === 60 && m1.baseline === 18 && m1.everyDays === 28 && m1.source === METRIC.source && m1.unit === METRIC.unit, 'every field is stored', m1);
  assert(ymd(m1.baselineAt) === at && m1.baselineBy === 'agent:marketer', 'the baseline keeps its date and its author', m1);
  assert(ymd(goal(p1.id).dueAt) === '2030-02-02', 'and the due date lands on the goal');
  const card = aos.db.prepare("SELECT body FROM messages WHERE type = 'goal.proposed' AND session_id = ?").get(`goal:${p1.id}`);
  assert(/18/.test(card.body) && /target 60/.test(card.body) && /Search Console/.test(card.body), 'the inbox card shows the metric', card);
  assert(readings(p1.id).length === 0, 'no reading exists on a draft');
  const early = await agent('/api/goals/measure', { goalId: p1.id, value: 20 });
  assert(!early.ok && /draft/.test(early.error), 'an agent reading on a draft is refused', early);
  const earlyH = await human('POST', `/api/goals/${p1.id}/readings`, { value: 20 });
  assert(!earlyH.ok && /draft/.test(earlyH.error), 'and so is a human one', earlyH);

  section('2) the reviewer edits it, activates it, and measuring just works');
  const ed = await human('PATCH', `/api/goals/${p1.id}`, { metric: { ...METRIC, baselineAt: m1.baselineAt, target: 80 } });
  assert(ed.ok && goal(p1.id).metric.target === 80, 'the reviewer can edit the draft metric', ed);
  assert(goal(p1.id).metric.baselineBy === 'agent:marketer', 'correcting the target does not take over the agent\'s baseline');
  await human('PATCH', `/api/goals/${p1.id}`, { status: 'active' });
  const r1 = readings(p1.id);
  assert(r1.length === 1 && r1[0].value === 18 && ymd(r1[0].at) === at && r1[0].source === 'agent:marketer', 'activating records the baseline: value, original date, proposing agent', r1);
  const meas = await agent('/api/goals/measure', { goalId: p1.id, value: 25 });
  assert(meas.ok && readings(p1.id).length === 2, 'goal_measure works with no extra human step', meas);
  await human('PATCH', `/api/goals/${p1.id}`, { status: 'draft' });
  await human('PATCH', `/api/goals/${p1.id}`, { status: 'active' });
  assert(readings(p1.id).length === 2, 're-activating never files the baseline twice');

  const p2 = await agent('/api/goals/propose', { title: 'Reviewer corrects the baseline', metric: METRIC });
  await human('PATCH', `/api/goals/${p2.id}`, { metric: { ...METRIC, baseline: 21 } });
  await human('PATCH', `/api/goals/${p2.id}`, { status: 'active' });
  assert(readings(p2.id)[0].value === 21 && readings(p2.id)[0].source === owner.id, 'a baseline the reviewer rewrote is filed under the reviewer', readings(p2.id));

  section('3) without a metric, everything is as before');
  const plain = await agent('/api/goals/propose', { title: 'Ship the list' });
  assert(plain.ok && goal(plain.id).metric === undefined, 'a metric-less proposal still works', plain);
  await human('PATCH', `/api/goals/${plain.id}`, { status: 'active' });
  assert(goal(plain.id).status === 'active' && !readings(plain.id).length, 'and activates with no reading');
  const undated = await human('POST', '/api/goals', { title: 'Typed by hand', metric: { name: 'x', baseline: 5, target: 9 } });
  assert(undated.ok && !readings(undated.goal.id).length, 'a console baseline with no date stays a caption, not a reading', undated);

  section('4) goal_update({ metric }) always waits for a human');
  aos.settings.setAgentProposalTrust({ minMaturity: 0, autoApplyAt: 0, autoApply: true }, 'test');
  const u1 = await agent('/api/goals/update', { id: plain.id, rationale: 'it needs a number', metric: METRIC });
  assert(u1.ok && u1.outcome === 'pending_approval' && !goal(plain.id).metric, 'held at the top trust tier, nothing written', u1);
  const dry = await agent('/api/goals/update', { id: plain.id, rationale: 'x', metric: { ...METRIC, target: 61 }, dryRun: true });
  assert(/wait for an owner/.test(dry.message), 'dryRun says so too', dry.message);
  const ap = await human('POST', `/api/goals/proposals/${cardFor(plain.id).id}/approve`);
  assert(ap.ok && goal(plain.id).metric.target === 60, 'approval sets it', ap);
  assert(readings(plain.id).length === 1 && readings(plain.id)[0].source === 'agent:marketer', 'and on an already-active goal the baseline is filed at once', readings(plain.id));
  aos.settings.setAgentProposalTrust({ minMaturity: 0.9, autoApplyAt: 0.95, autoApply: true }, 'test');
  const low = await agent('/api/goals/update', { id: plain.id, rationale: 'raise it', metric: { target: 70 } });
  assert(low.ok && low.outcome === 'pending_approval', 'an unproven agent may still suggest a metric', low);
  const lowMixed = await agent('/api/goals/update', { id: plain.id, rationale: 'raise it', metric: { target: 71 }, title: 'New title' });
  assert(!lowMixed.ok && /maturity/.test(lowMixed.error), 'but cannot use one to slip another edit past the floor', lowMixed);

  section('5) rejecting changes nothing; approving a correction keeps history and marks the change');
  const before = JSON.stringify([goal(plain.id).metric, readings(plain.id)]);
  assert(JSON.stringify(cardFor(plain.id).fields.metric) === '{"target":70}', 'the card holds only what the agent changed', cardFor(plain.id).fields);
  await human('POST', `/api/goals/proposals/${cardFor(plain.id).id}/reject`);
  assert(JSON.stringify([goal(plain.id).metric, readings(plain.id)]) === before, 'a rejection leaves metric and readings untouched');
  await agent('/api/goals/update', { id: plain.id, rationale: 'raise it', metric: { target: 75 } });
  await human('PATCH', `/api/goals/${plain.id}`, { metric: { name: METRIC.name, unit: 'per month' } });
  await human('POST', `/api/goals/proposals/${cardFor(plain.id).id}/approve`);
  assert(goal(plain.id).metric.target === 75 && goal(plain.id).metric.unit === 'per month', 'approving does not undo a human edit made since', goal(plain.id).metric);
  const kept = aos.db.prepare('SELECT COUNT(*) AS n FROM goal_readings WHERE goal_id = ?').get(plain.id).n;
  assert(kept === 1 && !readings(plain.id).length && aos.goals.metricStatus(plain.id).setAside.count === 1, 'the reading is kept, but in the old unit it no longer counts');
  assert(aos.goals.events(plain.id).some((e) => e.kind === 'metric' && /^changed:.*target 60 → 75/.test(e.body)), 'the timeline marks the redefinition', aos.goals.events(plain.id).filter((e) => e.kind === 'metric'));
  aos.settings.setAgentProposalTrust({ minMaturity: 0, autoApplyAt: 0.95, autoApply: true }, 'test');
  await agent('/api/goals/update', { id: plain.id, rationale: 'drop the target', metric: { target: null } });
  assert(cardFor(plain.id).fields.metric.target === null, 'a cleared field survives onto the card', cardFor(plain.id).fields);
  await human('POST', `/api/goals/proposals/${cardFor(plain.id).id}/approve`);
  assert(goal(plain.id).metric.target === undefined && goal(plain.id).metric.name === METRIC.name, 'and clears on approval');

  section('6) a bad metric is refused by field name');
  const count = aos.goals.list({ tenant: aos.tenant }).length;
  for (const [metric, re] of [
    [{ target: 5 }, /metric\.name/], [{ name: 'x', target: 'lots' }, /metric\.target/], [{ name: 'x', target: true }, /metric\.target/],
    [{ name: 'x', baseline: 1, baselineAt: ymd(Date.now() + 3 * DAY) }, /metric\.baselineAt.*future/], [{ name: 'x', baselineAt: at }, /metric\.baselineAt needs/],
    [{ name: 'x', direction: 'sideways' }, /metric\.direction/], [{ name: 'x', baseline: 40, target: 10, direction: 'up' }, /metric\.direction/],
    [{ name: 'x', everyDays: 0 }, /metric\.everyDays/], [{ name: 'x', interval: '28d' }, /metric\.interval/], ['60', /metric must be an object/],
  ]) {
    const r = await agent('/api/goals/propose', { title: 'bad', metric });
    assert(!r.ok && re.test(r.error || ''), `${JSON.stringify(metric)} → ${r.error}`, r);
  }
  assert(aos.goals.list({ tenant: aos.tenant }).length === count, 'and none of them left a goal behind');
  const down = await agent('/api/goals/propose', { title: 'Fewer incidents', metric: { name: 'incidents', baseline: 40, target: 10 } });
  assert(goal(down.id).metric.direction === 'down', 'an unstated direction is read off baseline and target');
  const early8 = Date.parse('2026-12-22T08:00:00Z');
  assert(readReadingAt('2026-12-22', early8) === early8 && readReadingAt('2026-12-23', early8) === 'future', 'today is a valid date before noon UTC; tomorrow is not');

  section('7) what the agent reads back (the real MCP server)');
  const mcp = async (name, args) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'dist/memory/memory-mcp.js')], { env: { ...process.env, AOS_URL: base, AOS_SESSION: session.id, SESSION: session.id, AGENT: 'marketer', AOS_AGENT: 'marketer', AOS_SESSION_SECRET: secret, AOS_SECRET: secret }, stdio: ['pipe', 'pipe', 'inherit'] });
    const out = await new Promise((resolve, reject) => {
      let buf = '';
      const t = setTimeout(() => reject(new Error('mcp timeout')), 15_000);
      child.stdout.on('data', (d) => { buf += d; for (const l of buf.split('\n').slice(0, -1)) { try { const j = JSON.parse(l); if (j.id === 2) { clearTimeout(t); resolve(j); } } catch {} } });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }) + '\n');
    });
    child.kill();
    return out.result?.content?.[0]?.text ?? JSON.stringify(out);
  };
  aos.tasks.update(aos.tasks.create({ tenant: aos.tenant, title: 'a', goalId: p1.id, createdBy: owner.id }).id, { status: 'done', by: owner.id });
  aos.tasks.create({ tenant: aos.tenant, title: 'b', goalId: p1.id, status: 'proposed', createdBy: 'agent:marketer' });
  const [full, bare, prop] = await Promise.all([mcp('goal_get', { id: p1.id }), mcp('goal_get', { id: undated.goal.id }), mcp('goal_propose', { title: 'Via MCP', metric: METRIC })]);
  assert(full.includes(`Metric: 25 of 80 impressions per 28 days (${ymd(Date.now())})`), 'goal_get shows the latest reading of the target', full.slice(0, 500));
  assert(/Tasks: 1 of 1 done \(not counted: 1 proposed/.test(full) && !/100%/.test(full), 'tasks are a separate line, with proposals named and left out', full.slice(0, 500));
  assert(/Metric: no reading yet, target 9/.test(bare), 'a metric with no reading says so', bare.slice(0, 300));
  assert(/Suggested metric:.*target 60/.test(prop), 'goal_propose passes the metric through and echoes it', prop);
  aos.goals.update(undated.goal.id, { metric: null, by: owner.id });
  assert(/Metric: not set/.test(await mcp('goal_get', { id: undated.goal.id })), 'and "not set" when there is none');

  server.close();
  console.log(`\n${fail ? '\x1b[31m' : '\x1b[32m'}${pass} passed, ${fail} failed\x1b[0m`);
  fs.rmSync(HOME, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); fs.rmSync(HOME, { recursive: true, force: true }); process.exit(1); });
