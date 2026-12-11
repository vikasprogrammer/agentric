#!/usr/bin/env node
/* Settings → Integrations → Telegram → Agent bots, over HTTP.
 *
 * The defect (v0.506.0): the agent-bot feature shipped in the socket, the settings store and the console,
 * but NOT in `PUT /api/settings/integrations` — the route silently ignored `telegramAgentBots`, so the
 * console's Save did nothing and no agent bot could ever be turned on. The socket test drove the store
 * directly and never noticed. This drives the real route.
 *
 * Isolated home; Telegram's wire is a stubbed `fetch`. */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-tg-settings-test-'));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';
delete process.env.AGENT_OS_SECRET_KEY;

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d !== undefined ? ' — ' + JSON.stringify(d).slice(0, 300) : ''}`));
const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));

const AGENT = '222:AGENTTOKEN';
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (!u.includes('api.telegram.org')) return realFetch(url, init);
  const token = (u.match(/\/bot([^/]+)\//) || [])[1];
  const method = u.split('/').pop();
  const ok = (result) => ({ ok: true, status: 200, json: async () => ({ ok: true, result }) });
  if (method === 'getMe' && token === AGENT) return ok({ id: 222, username: 'BrandBot', can_read_all_group_messages: true });
  if (method === 'getMe') return { ok: false, status: 401, json: async () => ({ ok: false, error_code: 401, description: 'Unauthorized' }) };
  if (method === 'getUpdates') { await new Promise((r) => setTimeout(r, 50)); return ok([]); }
  return ok(true);
};

const { TenantRegistry } = require(path.join(ROOT, 'dist/tenant-registry.js'));
const { createHttpServer } = require(path.join(ROOT, 'dist/server.js'));

(async () => {
  const registry = new TenantRegistry(ROOT, 0);
  registry.bootAll();
  const { os: aos, autos } = registry.get('testco');
  aos.team.bootstrapOwner('owner@localhost', 'Owner');
  const owner = aos.team.getMemberByEmail('owner@localhost');
  aos.agents.set('router', { id: 'router', name: 'Router', runtime: 'claude-code', dir: HOME });
  const server = createHttpServer(registry);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, route, body) => {
    const r = await fetch(`${base}${route}`, { method, headers: { 'content-type': 'application/json', cookie: `aos_sid=${aos.team.createSession(owner.id)}` }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  try {
    let r = await call('PUT', '/api/settings/integrations', { telegramAgentBots: ['BRAND_TELEGRAM_TOKEN'] });
    assert(r.status === 400 && /Settings → Secrets/.test(r.body.error), 'a key with no tenant-wide secret is refused, naming where to store it', r);
    aos.secrets.set(aos.tenant, 'AGENT_SCOPED', AGENT, { principal: 'agent:router', updatedBy: 'test' });
    r = await call('PUT', '/api/settings/integrations', { telegramAgentBots: 'AGENT_SCOPED' });
    assert(r.status === 400, 'an agent-scoped secret does not count (agent bots read the tenant-wide value)', r);
    r = await call('PUT', '/api/settings/integrations', { telegramAgentBots: ['not a key'] });
    assert(r.status === 400 && /vault key name/.test(r.body.error), 'a malformed key name is refused', r);
    r = await call('PUT', '/api/settings/integrations', { telegramAgentBots: Array.from({ length: 11 }, (_, i) => `K${i}`) });
    assert(r.status === 400 && /at most 10/.test(r.body.error), 'more than 10 bots is refused', r);
    r = await call('PUT', '/api/settings/integrations', { telegramAgentBots: ['not a key'], chatRouter: false });
    assert(r.status === 400 && aos.settings.chatRouterEnabled() === true, 'a refused list leaves the rest of the save unapplied', r);

    aos.secrets.set(aos.tenant, 'BRAND_TELEGRAM_TOKEN', AGENT, { principal: '*', updatedBy: 'test' });
    r = await call('PUT', '/api/settings/integrations', { telegramAgentBots: 'BRAND_TELEGRAM_TOKEN, BRAND_TELEGRAM_TOKEN' });
    assert(r.status === 200 && JSON.stringify(aos.settings.telegramAgentBots()) === '["BRAND_TELEGRAM_TOKEN"]', 'a comma string is accepted, deduped and stored', { r, stored: aos.settings.telegramAgentBots() });
    const audit = aos.db.prepare("SELECT data FROM audit_events WHERE type='telegram.agent_bots.set' ORDER BY rowid DESC LIMIT 1").get();
    assert(audit && /BRAND_TELEGRAM_TOKEN/.test(audit.data) && !/AGENTTOKEN/.test(audit.data), 'audited by key name, never the token', audit);
    r = await call('GET', '/api/settings/integrations');
    assert(JSON.stringify(r.body.telegram && r.body.telegram.agentBots) === '["BRAND_TELEGRAM_TOKEN"]', 'GET returns the saved keys (the console input reads them back)', r.body.telegram);
    await tick(150);
    r = await call('GET', '/api/settings/telegram/status');
    const ab = (r.body.agentBots || [])[0];
    assert(ab && ab.connected && ab.username === 'BrandBot', 'the save restarts the socket and the agent bot connects with NO company bot configured', r.body);

    // An agent bot keeps its watches alive when the company token is cleared.
    const w = autos.add({ agentId: 'router', name: 'watch', type: 'telegram', filter: '-1001234567890', task: 't' });
    r = await call('PUT', '/api/settings/integrations', { telegramBotToken: '' });
    assert(r.status === 200 && autos.get(w.id), 'clearing the company token keeps telegram automations while an agent bot serves them', r);
    r = await call('PUT', '/api/settings/integrations', { telegramAgentBots: [] });
    assert(r.status === 200 && aos.settings.telegramAgentBots().length === 0, 'an empty list turns agent bots off', r);
  } finally {
    server.close();
    registry.stopAll?.();
    fs.rmSync(HOME, { recursive: true, force: true });
  }
  console.log(`\n${fail ? '\x1b[31m' : '\x1b[32m'}${pass} passed, ${fail} failed\x1b[0m`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); fs.rmSync(HOME, { recursive: true, force: true }); process.exit(1); });
