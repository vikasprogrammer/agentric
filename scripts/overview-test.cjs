#!/usr/bin/env node
/* Overview settings: the main goal and the areas a company watches. Pins that an unwatched area survives a
 * save (the gap is the point), that a pointer to a missing goal is refused, and that only an owner may read
 * or write it. Isolated home; no ttyd. */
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
  ok(first.areas.length === 5 && first.areas.every((a) => a.goalId === null) && first.mainGoalId === null, 'starts with five areas and nothing watching them', first);
  const areas = first.areas.map((a, i) => (i === 0 ? { ...a, goalId: goal.id } : a));
  const saved = await call('PUT', { mainGoalId: goal.id, areas });
  ok(saved.status === 200 && saved.mainGoalId === goal.id, 'owner sets the main goal', saved);
  const again = await call('GET');
  ok(again.areas.length === 5 && again.areas[0].goalId === goal.id && again.areas[1].goalId === null, 'unwatched areas survive the save', again);
  ok(aos.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE type='settings.overview.updated'").get().n === 1, 'the change is audited');
  const refuse = async (name, body) => { const r = await call('PUT', body); ok(r.status === 400 && !!r.error, name, r); };
  await refuse('refuses a goal that does not exist', { mainGoalId: 'goal_nope', areas });
  await refuse('refuses an unnamed area', { mainGoalId: null, areas: [{ id: 'a', name: ' ', goalId: null }] });
  await refuse('refuses two areas with one id', { mainGoalId: null, areas: [{ id: 'a', name: 'A' }, { id: 'a', name: 'B' }] });
  await refuse('refuses more than eight areas', { mainGoalId: null, areas: Array.from({ length: 9 }, (_, i) => ({ id: `a${i}`, name: `A${i}` })) });
  ok((await call('GET')).mainGoalId === goal.id, 'a refused save changes nothing');
  ok((await call('GET', undefined, adminCookie)).status === 403 && (await call('PUT', { mainGoalId: null, areas: [] }, adminCookie)).status === 403, 'an admin can neither read nor change it');
  server.close(); registry.stopAll?.();
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(fail ? `${fail} failed` : 'all passed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
