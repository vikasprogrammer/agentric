#!/usr/bin/env node
/* Hosted apps as sidebar shortcuts.
 *
 * A member can't read `/api/apps` (the admin management surface), yet any logged-in member can open a
 * PUBLISHED app at /apps/<slug>. The sidebar needs the list of apps a member can open, so
 * `/api/nav/apps` exposes exactly that and no more:
 *   1. a member sees published apps only, and only id/name/icon/published — no owners, capabilities,
 *      domains or status;
 *   2. an owner/admin also sees proposed apps (flagged), since the app proxy lets them preview those;
 *   3. a shortcut pins as `app:<slug>` in the member's navPins, and a maximum-length slug survives the
 *      sanitizer (it used to cap entries at 32 chars, which would have dropped `app:` + a 32-char slug).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-app-shortcuts-test-'));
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
  const { os: aos } = registry.default();
  const server = createHttpServer(registry);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const owner = aos.team.listMembers().find((m) => m.role === 'owner');
  const { member } = aos.team.invite({ email: 'member@example.com', role: 'member' });
  const ownerCookie = `aos_sid=${aos.team.createSession(owner.id)}`;
  const memberCookie = `aos_sid=${aos.team.createSession(member.id)}`;
  const req = async (cookie, method, p, body) => {
    const r = await fetch(base + p, { method, headers: { cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json().catch(() => ({})) };
  };

  const longSlug = 'a'.repeat(31) + 'z'; // 32 chars — the longest valid slug
  aos.apps.scaffold('partner-crm', { name: 'Partner CRM', icon: 'Handshake', createdBy: 'agent:app-builder', capabilities: { secrets: ['STRIPE_KEY'] } });
  aos.apps.scaffold('draft-tool', { name: 'Draft Tool', createdBy: 'agent:app-builder' });
  aos.apps.scaffold(longSlug, { name: 'Long', createdBy: 'agent:app-builder' });
  assert((await req(ownerCookie, 'POST', '/api/apps/partner-crm/publish')).json.ok === true, 'publish partner-crm');
  assert((await req(ownerCookie, 'POST', `/api/apps/${longSlug}/publish`)).json.ok === true, 'publish the long-slug app');

  console.log('\n\x1b[1m1) a member sees published apps only, and only what a shortcut needs\x1b[0m');
  const m = await req(memberCookie, 'GET', '/api/nav/apps');
  assert(m.status === 200, 'the route is open to a member', m.status);
  const ids = (m.json.apps || []).map((a) => a.id).sort();
  assert(JSON.stringify(ids) === JSON.stringify([longSlug, 'partner-crm'].sort()), 'published apps listed, the proposed one is not', ids);
  const crm = (m.json.apps || []).find((a) => a.id === 'partner-crm');
  assert(crm && crm.name === 'Partner CRM' && crm.icon === 'Handshake' && crm.published === true, 'name + icon ride along', crm);
  assert(crm && JSON.stringify(Object.keys(crm).sort()) === JSON.stringify(['icon', 'id', 'name', 'published']), 'and nothing else (no owner/capabilities/domains/status)', crm && Object.keys(crm));
  assert((await req(memberCookie, 'GET', '/api/apps')).status === 403, 'the admin management list stays closed to a member');

  console.log('\n\x1b[1m2) an owner also sees proposed apps, flagged\x1b[0m');
  const o = await req(ownerCookie, 'GET', '/api/nav/apps');
  const draft = (o.json.apps || []).find((a) => a.id === 'draft-tool');
  assert(draft && draft.published === false, 'the proposed app is listed with published:false', o.json.apps);

  console.log('\n\x1b[1m3) a shortcut pins as app:<slug>, even at max slug length\x1b[0m');
  const pins = ['feed', 'app:partner-crm', `app:${longSlug}`];
  const put = await req(memberCookie, 'PUT', '/api/me/nav', { pinned: pins });
  assert(put.status === 200, 'saving the pins succeeds', put);
  const me = await req(memberCookie, 'GET', '/api/auth/me');
  assert(JSON.stringify(me.json.navPins) === JSON.stringify(pins), 'they come back on /api/auth/me in pin order', me.json.navPins);

  server.close();
  await registry.stopAll?.();
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
