#!/usr/bin/env node
/* LIVE-SESSION CONNECTION NOTICE (src/edge/connection-notice.ts).
 *
 * The incident: a member connected their work Gmail at COMPANY level while an agent was running and
 * said "added". The agent kept querying its personal `composio` namespace, saw only the personal Gmail,
 * and told them a new session was needed. The account was reachable all along, through `composio-company`.
 *
 * What has to hold:
 *   1. A console connect is watched; only an ACTIVE account that was NOT there at the start is news.
 *   2. Every live session that holds the entity's namespace is told which server reaches it and whose
 *      account it is; a session that can't hold it (another member's personal shelf) hears nothing.
 *   3. The notice rides the next governed tool call (merged with any other note) or the next prompt,
 *      exactly once.
 *   4. `connection_request` on an app that is already there says WHERE it is, not "next session".
 *
 * Run: node scripts/connection-notice-test.cjs   (needs `npm run build` first) */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-connnotice-test-'));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';
delete process.env.AGENT_OS_SECRET_KEY;

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d ? ' — ' + d : ''}`));
const eq = (a, b, name) => assert(a === b, name, `got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);

const N = require(path.join(ROOT, 'dist/edge/connection-notice.js'));

console.log('\n\x1b[1mConnectWatches — only a new ACTIVE account is news\x1b[0m');
{
  const w = new N.ConnectWatches();
  const t = 1_700_000_000_000;
  w.add('service:testco', 'gmail', ['ca_old'], t);
  const [d] = w.due(t);
  assert(!!d, 'a fresh watch is due immediately');
  eq(w.due(t + 1000).length, 0, 'not polled again inside the poll gap');
  const accts = [
    { id: 'ca_old', toolkit: 'gmail', status: 'ACTIVE' },
    { id: 'ca_pending', toolkit: 'gmail', status: 'INITIATED' },
    { id: 'ca_slack', toolkit: 'slack', status: 'ACTIVE' },
  ];
  eq(N.ConnectWatches.fresh(d, accts).length, 0, 'existing / initiated / other-toolkit accounts are not news');
  eq(N.ConnectWatches.fresh(d, [...accts, { id: 'ca_new', toolkit: 'GMAIL', status: 'active' }]).join(), 'ca_new', 'a new ACTIVE account is (case-insensitive)');
  w.add('service:testco', 'gmail', ['ca_new'], t + 2000);
  eq([...w.due(t + 2000)[0].known].join(), 'ca_old', 'a second click keeps the ORIGINAL known set');
  eq(w.due(t + N.CONNECT_WATCH_TTL_MS + 5000).length, 0, 'an expired watch is dropped');
  eq(w.size(), 0, '…and forgotten');
}

console.log('\n\x1b[1mSessionNotices — once, deduped, bounded\x1b[0m');
{
  const b = new N.SessionNotices();
  b.park('s1', 'A', 1); b.park('s1', 'A', 2); b.park('s1', 'B', 3);
  eq(b.take('s1', 4), 'A\n\nB', 'duplicates collapse, order kept');
  eq(b.take('s1', 5), undefined, 'taken exactly once');
  b.park('s2', 'old', 0);
  eq(b.take('s2', N.NOTICE_TTL_MS + 1), undefined, 'a stale notice is dropped');
  for (let i = 0; i < 9; i++) b.park('s3', `n${i}`, 10 + i);
  eq(b.take('s3', 30).split('\n\n').length, N.MAX_NOTICES_PER_SESSION, 'capped per session');
}

console.log('\n\x1b[1mcomposeConnectionNotice — names the server and the account\x1b[0m');
{
  const txt = N.composeConnectionNotice({
    toolkit: 'gmail',
    target: { namespace: 'composio-company', shelf: "the company's", accounts: ['work@example.com'] },
    newAccounts: ['work@example.com'],
    reachableNow: true,
    others: [{ namespace: 'composio', shelf: 'your own (Pat)', accounts: ['pat@example.org'] }],
  });
  assert(txt.includes('`composio-company`') && txt.includes('mcp__composio-company__'), 'names the namespace and its tool prefix');
  assert(txt.includes('work@example.com') && txt.includes('pat@example.org'), 'lists the account on every namespace');
  assert(/THIS session/.test(txt) && /no restart/.test(txt), 'says it is usable without a restart');
  const pinned = N.composeConnectionNotice({ toolkit: 'gmail', target: { namespace: 'composio-company', shelf: "the company's", accounts: [] }, newAccounts: [], reachableNow: false, others: [] });
  assert(/NEW session will/.test(pinned) && !/no restart/.test(pinned), 'a pinned namespace says plainly it needs a new session');
}

(async () => {
  // Composio stub: connected_accounts per user_id, mutable so the OAuth can "land" mid-test.
  const shelves = { company: [{ id: 'ca_slack', toolkit: { slug: 'slack' }, status: 'ACTIVE' }], 'owner@example.com': [{ id: 'ca_personal', toolkit: { slug: 'gmail' }, status: 'ACTIVE' }] };
  let CO = '';
  let listCalls = 0;
  const stub = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/api/v3/connected_accounts') {
      listCalls++;
      res.setHeader('content-type', 'application/json');
      const uid = u.searchParams.get('user_ids');
      return res.end(JSON.stringify({ items: shelves[uid === CO ? 'company' : uid] ?? [] }));
    }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  process.env.COMPOSIO_API_BASE = `http://127.0.0.1:${stub.address().port}`;

  const { loadAgentOS } = require(path.join(ROOT, 'dist/kernel.js'));
  const { TerminalManager } = require(path.join(ROOT, 'dist/terminal.js'));
  const aos = loadAgentOS();
  const tm = new TerminalManager(aos, 'http://127.0.0.1:0', path.join(HOME, 'tmux.sock'), 'https://aos.example.com');
  CO = require(path.join(ROOT, 'dist/connectors/composio.js')).serviceUserId(aos.tenant);
  aos.settings.setComposioApiKey('test-key', 'owner@example.com');
  const owner = aos.team.invite({ email: 'owner@example.com', role: 'owner' }).member;
  const other = aos.team.invite({ email: 'other@example.com', role: 'member' }).member;
  aos.composioIdentities.upsert([{ id: 'ca_personal', userId: owner.email, toolkit: 'gmail', account: 'owner@example.com', status: 'ACTIVE' }]);
  // The identity probe mints a Tool Router session; stand in for it with what it would cache.
  tm.refreshComposioConnections = async (entities) => {
    for (const e of entities) if (e.userId === CO) aos.composioIdentities.upsert([{ id: 'ca_work', userId: CO, toolkit: 'gmail', account: 'work@example.com', status: 'ACTIVE' }]);
    return { resolved: 1, expired: 0 };
  };
  // No tmux in a test: a `running` row stands for a live pane.
  tm.reachable = (id) => aos.db.prepare('SELECT status FROM term_sessions WHERE id = ?').get(id)?.status === 'running';
  const dir = path.join(HOME, 'agent-sales');
  fs.mkdirSync(dir, { recursive: true });
  aos.agents.set('sales', { id: 'sales', name: 'sales', runtime: 'claude-code', dir });
  fs.mkdirSync(aos.paths.connectors, { recursive: true });
  let seq = 0;
  const mkRun = (member, servers, status = 'running') => {
    const id = `ses_cn_${++seq}`;
    const t = Date.now();
    aos.db.prepare(`INSERT INTO term_sessions (id,agent,title,task,tmux,status,spawned_by,run_as,launched_as,headless,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, 'sales', 'drafts', 'put drafts in my work inbox', `t${seq}`, status, member, member, member, 0, t, t);
    if (servers) fs.writeFileSync(path.join(aos.paths.connectors, `session-${id}.mcp.json`), JSON.stringify({ mcpServers: Object.fromEntries(servers.map((s) => [s, { type: 'http', url: 'x' }])) }));
    return id;
  };
  const mine = mkRun(owner.id, ['composio', 'composio-company', 'agentos']);
  const theirs = mkRun(other.id, ['composio', 'composio-company', 'agentos']);
  const noComposio = mkRun(owner.id, ['agentos']);
  const ended = mkRun(owner.id, ['composio', 'composio-company'], 'done');

  console.log('\n\x1b[1mexists answer — WHERE, not "next session"\x1b[0m');
  {
    const msg = tm.connectionExistsMessage(mine, 'gmail', 'personal');
    assert(/THIS session/.test(msg) && !/next session/.test(msg), 'says usable now', msg);
    assert(msg.includes('`composio` (your own): owner@example.com'), 'names the server holding the account', msg);
    assert(/DIFFERENT gmail account/.test(msg), 'tells it how to get a second account');
  }

  console.log('\n\x1b[1mcompany connect lands while sessions are live\x1b[0m');
  await tm.watchConnection(CO, 'gmail');
  eq(await tm.pollConnectionWatches(), 0, 'nothing new yet → no notice');
  assert(tm.takeSessionNotice(mine) === undefined, 'no notice parked before the OAuth lands');
  shelves.company.push({ id: 'ca_work', toolkit: { slug: 'gmail' }, status: 'ACTIVE' });
  // The watch has a poll gap; step past it.
  const realNow = Date.now;
  Date.now = () => realNow() + 20_000;
  eq(await tm.pollConnectionWatches(), 1, 'the new account is detected');
  Date.now = realNow;

  const audits = (type) => aos.db.prepare('SELECT run_id, data FROM audit_events WHERE type = ? ORDER BY ts, id').all(type).map((r) => ({ run: r.run_id, ...JSON.parse(r.data) }));
  const noticed = audits('connector.connected.noticed');
  eq(noticed.map((n) => n.run).sort().join(), [mine, theirs].sort().join(), 'every live session holding the company namespace is told; ended and composio-less ones are not');
  eq(audits('connector.connected')[0]?.sessionsNotified, 2, 'one summary audit with the count');

  // Delivery #1: the next governed tool call, merged with whatever else it carries.
  const g = tm.gate(mine, 'sales', 'shell.exec', { tool: 'Bash', input: { command: 'ls' } }, 'look');
  eq(g.decision, 'allow', 'the call is still allowed');
  assert(typeof g.note === 'string' && g.note.includes('`composio-company`') && g.note.includes('work@example.com'), 'the gate note names the server and the account', g.note);
  assert(/`composio` \([^)]*own\): owner@example\.com/.test(g.note), 'and lists the personal Gmail beside it, on `composio`', g.note);
  if (process.env.SHOW) console.log(g.note);
  const g2 = tm.gate(mine, 'sales', 'shell.exec', { tool: 'Bash', input: { command: 'pwd' } }, 'look');
  eq(g2.note, undefined, 'delivered exactly once');
  // A sub-agent's call must not swallow the parent's notice.
  const sub = tm.gate(theirs, 'sales', 'shell.exec', { tool: 'Bash', input: { command: 'ls' } }, 'look', { type: 'Explore', id: 'a1' });
  eq(sub.note, undefined, 'a sub-agent call does not take the notice');
  eq(tm.takeSessionNotice(theirs)?.includes('`composio-company`'), true, '…which is still there for the next prompt');

  console.log('\n\x1b[1mpersonal connect reaches only that member\'s runs\x1b[0m');
  await tm.watchConnection(other.email, 'notion');
  shelves[other.email] = [{ id: 'ca_notion', toolkit: { slug: 'notion' }, status: 'ACTIVE' }];
  Date.now = () => realNow() + 60_000;
  eq(await tm.pollConnectionWatches(), 1, 'detected');
  Date.now = realNow;
  eq(tm.takeSessionNotice(mine), undefined, 'the owner\'s run is not told about a teammate\'s personal app');
  const n = tm.takeSessionNotice(theirs);
  assert(!!n && n.includes('`composio`') && !n.includes('`composio-company` ('), 'the teammate\'s own run is told, on `composio`', n);

  console.log('\n\x1b[1mfailure modes\x1b[0m');
  {
    const before = listCalls;
    eq(await tm.pollConnectionWatches(), 0, 'no watches → no Composio calls');
    eq(listCalls, before, '…none at all');
    aos.settings.setComposioApiKey('', 'owner@example.com');
    await tm.watchConnection(CO, 'slack');
    eq(await tm.pollConnectionWatches(), 0, 'no API key → no watch, no notice');
  }

  stub.close();
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); fs.rmSync(HOME, { recursive: true, force: true }); process.exit(1); });
