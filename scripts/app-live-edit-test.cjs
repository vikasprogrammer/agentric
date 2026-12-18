#!/usr/bin/env node
/* An agent's edit to a LIVE app goes live — the app stays published (v0.515.0).
 *
 * It used to be unpublished for re-review on every edit, so a data refresh took the tool away from every
 * member until a human re-published it. What must hold now:
 *   1. app_update / app_write_file / app_delete_file on a published app keep it published, and say so;
 *   2. a capability WIDENING on a live app is parked (pendingCapabilities) — the approved grant is
 *      unchanged, a review card is raised, and the code in the same edit still lands;
 *   3. a narrowing applies at once and supersedes a parked request;
 *   4. an owner approves (grant applied, card closed) or discards (grant unchanged) the parked request;
 *   5. on a PROPOSED app capabilities apply directly — the first publish reviews them.
 *
 * Isolated home; no ttyd.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-app-live-edit-test-'));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d !== undefined ? ' — ' + JSON.stringify(d).slice(0, 400) : ''}`));

(async () => {
  const { createHttpServer } = require(path.join(ROOT, 'dist/server.js'));
  const { TenantRegistry } = require(path.join(ROOT, 'dist/tenant-registry.js'));
  const registry = new TenantRegistry(ROOT, 0, path.join(ROOT, 'config/agent-os.config.json'));
  registry.bootAll();
  const { os: aos, tm } = registry.default();
  const server = createHttpServer(registry);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const dir = path.join(aos.paths.userAgents, 'app-builder');
  fs.mkdirSync(dir, { recursive: true });
  const manifest = { id: 'app-builder', version: '1.0.0', description: 'builds apps', principal: 'svc-app-builder', policyContext: 'default@v3', runtime: 'claude-code' };
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# app-builder\n');
  aos.registerAgent({ ...manifest, dir });

  const owner = aos.team.listMembers().find((m) => m.role === 'owner');
  const cookie = `aos_sid=${aos.team.createSession(owner.id)}`;
  const console_ = async (method, p, body) => { const r = await fetch(base + p, { method, headers: { cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, ...(await r.json().catch(() => ({}))) }; };
  const session = tm.createSession('app-builder', 'app edit test', 'task');
  const secret = aos.db.prepare('SELECT secret FROM term_sessions WHERE id = ?').get(session.id)?.secret;
  const agent = async (p, body) => { const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(secret ? { 'x-aos-secret': secret } : {}) }, body: JSON.stringify({ session: session.id, ...body }) }); return { status: r.status, ...(await r.json()) }; };
  const openCards = (slug) => aos.db.prepare("SELECT args FROM messages WHERE type = 'app.proposed' AND status = 'open'").all().filter((r) => { try { return JSON.parse(r.args).slug === slug; } catch { return false; } }).length;

  aos.apps.scaffold('crm', { name: 'CRM', createdBy: 'agent:app-builder', capabilities: { dispatchAgents: ['app-builder'] } });
  assert((await console_('POST', '/api/apps/crm/publish')).ok, 'publish crm');

  console.log('\n\x1b[1m1) code + data edits to a live app keep it published\x1b[0m');
  const up = await agent('/api/apps/update', { id: 'crm', serverJs: '// v2\n', name: 'CRM v2' });
  assert(up.ok && up.live === true && !up.unpublished, 'app_update says it is live', up);
  assert(aos.apps.get('crm').published === true, 'still published');
  assert(fs.readFileSync(path.join(aos.apps.get('crm').dir, 'app/server.js'), 'utf8') === '// v2\n' && aos.apps.get('crm').name === 'CRM v2', 'and the code + name landed');
  const wr = await agent('/api/apps/file/write', { id: 'crm', path: 'app/data.json', content: '{"rows":3}' });
  assert(wr.ok && wr.live === true && aos.apps.get('crm').published === true, 'a data-file write keeps it published', wr);
  const del = await agent('/api/apps/file/delete', { id: 'crm', path: 'app/data.json' });
  assert(del.ok && aos.apps.get('crm').published === true, 'a file delete keeps it published', del);
  assert(!openCards('crm'), 'and none of that raises a review card', openCards('crm'));

  console.log('\n\x1b[1m2) a capability widening on a live app is parked, not applied\x1b[0m');
  const wide = await agent('/api/apps/update', { id: 'crm', serverJs: '// v3\n', capabilities: { dispatchAgents: ['app-builder', 'coder'], egress: true } });
  assert(wide.ok && wide.live === true, 'the edit is accepted', wide);
  assert(JSON.stringify(wide.pendingCapabilities) === JSON.stringify(['dispatch coder', 'outbound network']), 'and names what is waiting', wide.pendingCapabilities);
  let m = aos.apps.get('crm');
  assert(m.published === true && !m.capabilities.egress && JSON.stringify(m.capabilities.dispatchAgents) === '["app-builder"]', 'the live grant is unchanged', m.capabilities);
  assert(m.pendingCapabilities && m.pendingCapabilities.egress === true && m.pendingCapabilitiesBy === 'agent:app-builder', 'the request is parked on the manifest', m.pendingCapabilities);
  assert(fs.readFileSync(path.join(m.dir, 'app/server.js'), 'utf8') === '// v3\n', 'the code in the same edit still went live');
  assert(openCards('crm') === 1, 'one access card is raised', openCards('crm'));
  const view = await console_('GET', '/api/apps/crm');
  assert(JSON.stringify(view.app?.pendingAccess) === JSON.stringify(['dispatch coder', 'outbound network']), 'the console sees the pending access', view.app);

  console.log('\n\x1b[1m3) a narrowing applies at once and drops the parked request\x1b[0m');
  const narrow = await agent('/api/apps/update', { id: 'crm', capabilities: {} });
  m = aos.apps.get('crm');
  assert(narrow.ok && (narrow.pendingCapabilities || []).length === 0, 'nothing pending after a narrowing', narrow);
  assert(!m.capabilities.dispatchAgents && !m.pendingCapabilities, 'grant narrowed, request gone', m);
  assert(!openCards('crm'), 'and its card is closed', openCards('crm'));

  console.log('\n\x1b[1m4) the owner approves or discards a parked request\x1b[0m');
  await agent('/api/apps/update', { id: 'crm', capabilities: { secrets: ['STRIPE_KEY'] } });
  assert(aos.apps.get('crm').pendingCapabilities?.secrets?.[0] === 'STRIPE_KEY', 'a secret request is parked');
  await agent('/api/apps/update', { id: 'crm', capabilities: { secrets: ['STRIPE_KEY', 'GH_TOKEN'] } });
  assert(aos.apps.get('crm').pendingCapabilities?.secrets?.length === 2 && openCards('crm') === 1, 'a second request replaces the first — still one card', openCards('crm'));
  const disc = await console_('POST', '/api/apps/crm/access/discard');
  m = aos.apps.get('crm');
  assert(disc.ok && !m.pendingCapabilities && !m.capabilities.secrets, 'discard drops it, grant unchanged', m);
  await agent('/api/apps/update', { id: 'crm', capabilities: { secrets: ['STRIPE_KEY'] } });
  const appr = await console_('POST', '/api/apps/crm/access/approve');
  m = aos.apps.get('crm');
  assert(appr.ok && !m.pendingCapabilities && m.capabilities.secrets?.[0] === 'STRIPE_KEY' && m.published, 'approve applies it and the app stays published', m);
  assert(!openCards('crm'), 'and closes the card', openCards('crm'));
  assert((await console_('POST', '/api/apps/crm/access/approve')).status === 400, 'approving with nothing waiting is refused');

  console.log('\n\x1b[1m5) a proposed app takes capabilities directly\x1b[0m');
  aos.apps.scaffold('draft', { name: 'Draft', createdBy: 'agent:app-builder' });
  const dr = await agent('/api/apps/update', { id: 'draft', capabilities: { egress: true } });
  m = aos.apps.get('draft');
  assert(dr.ok && dr.live === false && m.capabilities.egress === true && !m.pendingCapabilities && !m.published, 'applied, nothing parked, still proposed', m);

  server.close();
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
