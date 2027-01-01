#!/usr/bin/env node
/* Overview settings: the company's main goal. Pins that a pointer to a missing goal is refused, that a row saved
 * with the old areas still gives its main goal, and that only an owner may read or write it. Isolated home; no ttyd. */
const fs = require('fs'), os = require('os'), path = require('path');
const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-overview-test-'));
Object.assign(process.env, { AGENT_OS_HOME: HOME, AGENT_OS_TENANT: 'testco', AOS_NO_TTYD: '1' });
setTimeout(() => { console.error('timed out'); process.exit(1); }, 60_000).unref();
let fail = 0;
const ok = (c, name, d) => { if (!c) fail++; console.log(`  ${c ? '✓' : '✗'} ${name}${c || d === undefined ? '' : ' — ' + JSON.stringify(d)}`); };

(async () => {
  const { TenantRegistry } = require(path.join(ROOT, 'dist/tenant-registry.js'));
  const { createHttpServer } = require(path.join(ROOT, 'dist/server.js'));
  const registry = new TenantRegistry(ROOT, 0, path.join(ROOT, 'config/agent-os.config.json'));
  registry.bootAll();
  const { os: aos } = registry.default();
  const server = createHttpServer(registry);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (token) => (await fetch(`${base}/accept?token=${token}`, { method: 'POST', redirect: 'manual' })).headers.get('set-cookie').split(';')[0];
  const owner = aos.team.listMembers().find((m) => m.role === 'owner');
  const ownerCookie = await login(aos.team.issueLoginLink(owner.email).token);
  const admin = aos.team.invite({ email: 'admin@example.com', role: 'admin', invitedBy: owner.id });
  const adminCookie = await login(admin.token);
  const call = async (method, body, cookie = ownerCookie) => {
    const r = await fetch(`${base}/api/overview`, { method, headers: { cookie, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: r.status, ...(await r.json()) };
  };
  const goal = aos.goals.create({ tenant: aos.tenant, title: 'Revenue', createdBy: owner.id });

  const first = await call('GET');
  ok(first.mainGoalId === null && first.areas === undefined, 'starts with no main goal', first);
  const saved = await call('PUT', { mainGoalId: goal.id });
  ok(saved.status === 200 && saved.mainGoalId === goal.id && (await call('GET')).mainGoalId === goal.id, 'owner sets the main goal', saved);
  ok(aos.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE type='settings.overview.updated'").get().n === 1, 'the change is audited');
  const list = await (await fetch(`${base}/api/goals`, { headers: { cookie: ownerCookie } })).json();
  ok(list.mainGoalId === goal.id && !!list.trends, 'the Goals list gets the same main goal and trends', list);
  const bad = await call('PUT', { mainGoalId: 'goal_nope' });
  ok(bad.status === 400 && !!bad.error && (await call('GET')).mainGoalId === goal.id, 'refuses a goal that does not exist, and changes nothing', bad);
  aos.settings.setOverview({ mainGoalId: goal.id, areas: [{ id: 'trust', name: 'Trust', goalId: null }] });
  ok(aos.settings.overview().mainGoalId === goal.id && aos.settings.overview().areas === undefined, 'a row saved with the old areas keeps its main goal');
  ok((await call('GET', undefined, adminCookie)).status === 403 && (await call('PUT', { mainGoalId: null }, adminCookie)).status === 403, 'an admin can neither read nor change it');

  // How a number is moving. The history below is the live shape that broke the first forecast: monthly
  // readings that turn daily. A straight-line fit jumped by hundreds when the oldest reading left its window.
  const { trend, forecast } = require(path.join(ROOT, 'dist/state/trend.js'));
  const DAY = 86_400_000, T0 = Date.UTC(2026, 0, 1);
  const series = (...pts) => pts.map(([d, value], i) => ({ id: `r${i}`, goalId: 'g', value, at: T0 + d * DAY, source: 'x', createdAt: i }));
  const monthly = [[0, 2171], [31, 2079], [61, 2174], [85, 2345], [86, 2364]];
  const due = T0 + 273 * DAY;
  let prev = forecast(trend(series(...monthly), 'up'), due), biggest = 0;
  ok(prev && prev.low < prev.high && prev.low > 2364, 'a forecast is a range', prev);
  for (let d = 87; d <= 100; d++) {
    monthly.push([d, 2364]);
    const next = forecast(trend(series(...monthly), 'up'), due);
    biggest = Math.max(biggest, next.low - prev.low, next.high - prev.high);
    prev = next;
  }
  ok(biggest <= 60, 'flat readings never make the forecast jump up', biggest);
  ok(trend(series([0, 1], [1, 2], [2, 3]), 'up').standing === 'early' && forecast(trend(series([0, 1], [1, 2], [2, 3]), 'up'), due) === null, 'three readings in three days are too early to call');
  ok(trend(series([0, 57], [60, 29], [90, 36]), 'up').standing === 'recovering', 'down over the quarter but up this month reads as recovering');
  ok(trend(series([0, 300], [31, 400], [61, 470]), 'down').standing === 'worse', 'a rising number is worse when it should go down');
  ok(trend(series([0, 100], [60, 160], [90, 140]), 'up').standing === 'slipping', 'up over the quarter but down this month reads as slipping');
  ok(trend(series([0, 100], [45, 101], [90, 102]), 'up').standing === 'flat', 'a 2% move is flat');
  const fixed = trend([...series([0, 80], [30, 75], [61, 67.4]), { ...series([61, 71.7])[0], createdAt: 99 }], 'up');
  ok(fixed.value === 71.7, 'a corrected reading replaces the one at the same time', fixed);

  // The endpoint: no forecast for a goal that is closed or that nobody measures any more.
  const main = aos.goals.create({ tenant: aos.tenant, title: 'MRR', createdBy: owner.id, dueAt: Date.now() + 100 * DAY, metric: { name: 'MRR', target: 500, everyDays: 1 } });
  const measure = (daysAgo, value) => aos.db.prepare('INSERT INTO goal_readings (id, goal_id, value, at, source, created_at) VALUES (?,?,?,?,?,?)').run(`x${daysAgo}`, main.id, value, Date.now() - daysAgo * DAY, 'x', Date.now());
  measure(60, 100); measure(30, 150); measure(10, 180);
  await call('PUT', { mainGoalId: main.id });
  ok((await call('GET')).forecast === null, 'no forecast when the last reading is overdue');
  measure(0, 200);
  const live = await call('GET');
  ok(live.forecast && live.readings.length === 4 && live.trends[main.id].standing === 'better', 'a measured goal gets a range', live.forecast);
  aos.goals.update(main.id, { status: 'abandoned', by: owner.id });
  ok((await call('GET')).forecast === null, 'no forecast for an abandoned goal');

  // Agents: the main goal and what it depends on survive the prompt's cap, however old their last edit.
  aos.goals.update(main.id, { status: 'active', by: owner.id });
  const child = aos.goals.create({ tenant: aos.tenant, title: 'Child of MRR', createdBy: owner.id, parentId: main.id });
  for (let i = 0; i < 15; i++) aos.goals.create({ tenant: aos.tenant, title: `Busy goal ${i}`, createdBy: owner.id });
  aos.db.prepare('UPDATE goals SET updated_at = 1 WHERE id IN (?,?,?)').run(main.id, child.id, goal.id);
  const { tm } = registry.default();
  const section = () => tm.buildCompanyMd('x').split('# Company goals')[1].split('\n\n').slice(2, 3)[0].split('\n').filter((l) => l.startsWith('- '));
  const lines = section();
  ok(lines.length === 12 && lines[0].startsWith('- MAIN GOAL: MRR') && lines[1] === '- Child of MRR (behind the main goal)', 'agents see the main goal, then the goals under it', lines.slice(0, 4));
  ok(tm.buildCompanyMd('x').includes('MRR: 200 on') && tm.buildCompanyMd('x').includes('the main goal comes first'), 'with its current number');
  await call('PUT', { mainGoalId: null });
  ok(section().length === 12 && section()[0].startsWith('- Busy goal') && !tm.buildCompanyMd('x').includes('the main goal comes first'), 'with no main goal the list is unchanged: most recent first');
  const under = async (id, parentId) => (await fetch(`${base}/api/goals/${id}`, { method: 'PATCH', headers: { cookie: ownerCookie, 'content-type': 'application/json' }, body: JSON.stringify({ parentId }) })).status;
  ok(await under(main.id, child.id) === 400 && await under(main.id, main.id) === 400 && await under(goal.id, main.id) === 200 && aos.goals.get(goal.id).parentId === main.id, 'a goal can be put under another, never under itself or its own child');
  server.close(); registry.stopAll?.();
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(fail ? `${fail} failed` : 'all passed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
