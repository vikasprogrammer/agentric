#!/usr/bin/env node
/* Event-driven waits — "resume this conversation when X happens", checked by the server for free.
 *
 * The failure this pins (fleet review 2026-12-05, 14 days, 4 tenants): 452 self-scheduled check-back runs,
 * 203 of which (45%) reported "still blocked / no change" — a whole LLM session to read one status. And a PR
 * "awaiting founder merge" (127 reports) never told its agent it merged, so the promised follow-up never ran.
 *
 * Pinned: a wait on a PR / connection / task / secret spawns NOTHING while the condition is false (the
 * check is plain code); when it turns true ONE pinned wake-up resumes the asking transcript carrying the
 * agent's own `then`; a condition already true is answered on the spot and stores nothing; an identical
 * open wait is refreshed, not stacked; a network check is throttled; a deadline wakes the agent once to
 * decide; a dismissed request ends an auto-wait as `dismissed`; cancel works only on your own waits;
 * `secret_request` starts a wait by itself; the `/api/agent/wait` route parses and scopes; open PR waits
 * appear in the person's Decisions digest as one "merge" item per PR.
 *
 * Isolated home; no ttyd; GitHub/Composio replaced by fakes; resume spawns stubbed.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-waits-test-'));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d !== undefined ? ' — ' + JSON.stringify(d).slice(0, 300) : ''}`));

(async () => {
  const { TenantRegistry } = require(path.join(ROOT, 'dist/tenant-registry.js'));
  const { createHttpServer } = require(path.join(ROOT, 'dist/server.js'));
  const W = require(path.join(ROOT, 'dist/edge/waits.js'));
  const D = require(path.join(ROOT, 'dist/edge/decisions.js'));
  const registry = new TenantRegistry(ROOT, 0, path.join(ROOT, 'config/agent-os.config.json'));
  registry.bootAll();
  const { os: aos, tm, autos } = registry.default();
  const owner = aos.team.listMembers().find((m) => m.role === 'owner');
  const AGENT = [...aos.agents.values()][0].id;

  // No real claude: record resume spawns instead.
  const spawned = [];
  tm.createSession = (agent, title, task, spawnedBy, headless, a, b, runAs, resume) => {
    const id = `ses_res${spawned.length}`;
    spawned.push({ agent, title, task, spawnedBy, runAs, resume });
    return { id, tmux: `aos-${id}` };
  };

  // Fake network: PR states and Composio accounts we control, with call counters.
  const prs = new Map();
  const accounts = new Map();
  const calls = { pr: 0, conn: 0 };
  const deps = {
    async pr(owner_, repo, n) { calls.pr++; const v = prs.get(`${owner_}/${repo}#${n}`); return v ?? { error: 'GET pulls → 404' }; },
    async connections(entity) { calls.conn++; return accounts.get(entity) ?? []; },
  };
  const waits = new W.AgentWaits(aos, tm, autos.wakeups, deps);

  let seq = 0;
  const mkSession = () => {
    const id = `ses_wt${String(++seq).padStart(4, '0')}`;
    aos.db.prepare('INSERT INTO term_sessions (id,agent,title,task,tmux,status,headless,claude_session_id,secret,spawned_by,run_as,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, AGENT, 'run', 'run', `aos-${id}`, 'done', 1, `cs-${id}`, `sec-${id}`, 'automation:au_x', owner.id, Date.now(), Date.now());
    return id;
  };
  const spec = (x) => { const r = W.parseWaitSpec(x); if (!r.ok) throw new Error(r.error); return r.spec; };
  const start = (sid, x, then, extra = {}) => waits.create({ agent: AGENT, sessionId: sid, transcript: `cs-${sid}`, runAs: owner.id, spec: spec(x), then, ...extra });
  const row = (id) => aos.db.prepare('SELECT * FROM agent_waits WHERE id = ?').get(id);
  const wakes = (id) => aos.db.prepare('SELECT kind, transcript, message, status FROM agent_wakeups WHERE source = ?').all(`wait:${id}`);
  const count = (type) => aos.db.prepare('SELECT COUNT(*) n FROM audit_events WHERE type = ?').get(type).n;
  const T0 = Date.now();

  console.log('\n\x1b[1m1) Parsing\x1b[0m');
  assert(W.parseWaitSpec({ pr: 'https://github.com/acme/api/pull/12/files' }).spec?.target === 'acme/api#12', 'a PR URL normalises to owner/repo#n');
  assert(W.parseWaitSpec({ pr: 'acme/api#12' }).ok && !W.parseWaitSpec({ pr: 'nope' }).ok, 'short form accepted, junk refused');
  assert(!W.parseWaitSpec({ pr: 'acme/api#1', task: 'tsk_abcd1234' }).ok && !W.parseWaitSpec({}).ok, 'exactly one condition is required');

  console.log('\n\x1b[1m2) A PR wait spawns nothing until it merges, then resumes the asker once\x1b[0m');
  const s1 = mkSession();
  prs.set('acme/api#12', { state: 'open', merged: false, title: 'Fix vhost' });
  const w1 = await start(s1, { pr: 'acme/api#12' }, 'verify the fix on the test account');
  assert(w1.ok && w1.status === 'waiting', 'wait registered', w1);
  assert(count('wait.created') === 1, 'audited wait.created');
  let r = await waits.sweep(T0 + 60_000);
  assert(r.checked === 0 && calls.pr === 1, 'a PR is not re-read inside its 10-minute throttle (only the creation check ran)', { r, calls });
  r = await waits.sweep(T0 + 11 * 60_000);
  assert(r.checked === 1 && r.resolved === 0 && spawned.length === 0 && wakes(w1.id).length === 0, 'still open → checked, nothing spawned, no wake-up', { r, spawned: spawned.length });
  prs.set('acme/api#12', { state: 'closed', merged: true, title: 'Fix vhost', mergedAt: T0 + 20 * 60_000 });
  r = await waits.sweep(T0 + 22 * 60_000);
  assert(r.resolved === 1 && row(w1.id).status === 'met', 'merged → the wait is met', row(w1.id).status);
  const wk = wakes(w1.id);
  assert(wk.length === 1 && wk[0].kind === 'answer' && wk[0].transcript === `cs-${s1}`, 'ONE wake-up, pinned to the asking transcript', wk);
  assert(/MERGED/.test(wk[0].message) && /verify the fix on the test account/.test(wk[0].message), 'the message says what happened and carries the agent\'s own `then`', wk[0]?.message);
  assert(spawned.length === 1 && spawned[0].resume === `cs-${s1}` && spawned[0].runAs === owner.id, 'nothing live → the transcript is resumed as the same run-as member', spawned[0]);
  await waits.sweep(T0 + 40 * 60_000);
  assert(wakes(w1.id).length === 1 && spawned.length === 1, 'a met wait never fires again');

  console.log('\n\x1b[1m3) Already true → answered on the spot, nothing stored\x1b[0m');
  prs.set('acme/api#13', { state: 'closed', merged: false, title: 'Abandoned' });
  const w2 = await start(mkSession(), { pr: 'acme/api#13' }, 'x');
  assert(w2.ok && w2.status === 'already' && /CLOSED WITHOUT MERGING/.test(w2.detail), 'a closed PR is reported at once, as not merged', w2);
  assert(aos.db.prepare("SELECT COUNT(*) n FROM agent_waits WHERE target = 'acme/api#13'").get().n === 0, 'no row for it');

  console.log('\n\x1b[1m4) The same wait again is refreshed, not stacked\x1b[0m');
  prs.set('acme/api#14', { state: 'open', merged: false });
  const s3 = mkSession(), s4 = mkSession();
  const a3 = await start(s3, { pr: 'acme/api#14' }, 'first plan');
  const a4 = await start(s4, { pr: 'acme/api#14' }, 'second plan');
  assert(a4.status === 'updated' && a4.id === a3.id, 'same agent + same PR → the existing wait', { a3, a4 });
  assert(row(a3.id).then_text === 'second plan' && row(a3.id).transcript === `cs-${s4}`, 'with the newest plan and transcript', row(a3.id));

  console.log('\n\x1b[1m5) Connection: met on an ACTIVE account; an auto-wait ends on a dismissed card\x1b[0m');
  const s5 = mkSession();
  const c5 = await start(s5, { connection: 'googleads', scope: 'company' }, 'launch the search campaign');
  assert(c5.status === 'waiting', 'connection wait registered', c5);
  accounts.set('service:testco', [{ toolkit: 'googleads', status: 'INITIATED' }]);
  await waits.sweep(T0 + 6 * 60_000);
  assert(row(c5.id).status === 'waiting', 'an INITIATED (half-done OAuth) account does not count');
  accounts.set('service:testco', [{ toolkit: 'googleads', status: 'ACTIVE' }]);
  await waits.sweep(T0 + 12 * 60_000);
  assert(row(c5.id).status === 'met' && /CONNECTED/.test(wakes(c5.id)[0]?.message || ''), 'ACTIVE → met, agent told it is connected', row(c5.id).status);
  const s6 = mkSession();
  tm.requestConnection(s6, AGENT, { toolkit: 'metaads', scope: 'company', reasoning: 'run ads' });
  const c6 = await start(s6, { connection: 'metaads', scope: 'company' }, 'run ads', { origin: 'auto' });
  const card = aos.db.prepare("SELECT id FROM messages WHERE type = 'connection.request' AND json_extract(args,'$.toolkit') = 'metaads'").get();
  tm.setConnectionRequestStatus(card.id, 'rejected');
  await waits.sweep(T0 + 18 * 60_000);
  assert(row(c6.id).status === 'dismissed' && /DISMISSED/.test(wakes(c6.id)[0]?.message || ''), 'request card dismissed → wait ends as dismissed, and the agent is told', row(c6.id).status);

  console.log('\n\x1b[1m6) Task waits are local and immediate\x1b[0m');
  const t = aos.tasks.create({ tenant: aos.tenant, title: 'Publish the C6 post', assignee: owner.id, owner: owner.id, createdBy: `agent:${AGENT}`, status: 'proposed' });
  const s7 = mkSession();
  const tw = await start(s7, { task: t.id, until: 'accepted' }, 'start drafting');
  const td = await start(mkSession(), { task: t.id }, 'record the outcome');
  aos.tasks.update(t.id, { status: 'todo', by: owner.id });
  assert(td.id !== tw.id, 'waiting for "accepted" and for "done" on one task are two waits, not one', [tw.id, td.id]);
  await waits.sweep(T0 + 61_000);
  assert(row(tw.id).status === 'met' && row(td.id).status === 'waiting', 'accepted → the "accepted" wait is met, the "done" one keeps waiting', [row(tw.id).status, row(td.id).status]);
  aos.tasks.update(t.id, { status: 'done', by: owner.id, note: 'Published and linked from the hub.' });
  await waits.sweep(T0 + 120_000);
  assert(row(td.id).status === 'met' && /DONE/.test(wakes(td.id)[0]?.message || ''), 'done → met', row(td.id).status);

  console.log('\n\x1b[1m7) Deadlines and cancel\x1b[0m');
  prs.set('acme/api#15', { state: 'open', merged: false });
  const s8 = mkSession();
  const e8 = await start(s8, { pr: 'acme/api#15' }, 'deploy it', { days: 1 });
  await waits.sweep(T0 + 2 * 86_400_000);
  assert(row(e8.id).status === 'expired' && count('wait.expired') === 1, 'still open past the deadline → expired, audited', row(e8.id).status);
  assert(/never happened/.test(wakes(e8.id)[0]?.message || '') && /wait_for|notify/.test(wakes(e8.id)[0]?.message || ''), 'the agent is woken once to decide (re-wait, notify, or drop)', wakes(e8.id)[0]?.message);
  const k = await start(mkSession(), { pr: 'acme/api#16' }, 'x');
  assert(!waits.cancel(k.id, 'some-other-agent'), 'another agent cannot cancel it');
  assert(waits.cancel(k.id, AGENT) && row(k.id).status === 'cancelled', 'its own agent can');

  console.log('\n\x1b[1m8) Routes: wait_for, list, and secret_request starting a wait by itself\x1b[0m');
  const server = createHttpServer(registry);
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${server.address().port}`;
  const s9 = mkSession();
  const call = async (route, body) => (await fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json', 'x-aos-secret': `sec-${s9}` }, body: JSON.stringify({ session: s9, ...body }) })).json();
  const t2 = aos.tasks.create({ tenant: aos.tenant, title: 'Human work', assignee: owner.id, owner: owner.id, createdBy: owner.id });
  const viaRoute = await call('/api/agent/wait', { task: t2.id, then: 'continue' });
  assert(viaRoute.ok && viaRoute.status === 'waiting', 'POST /api/agent/wait registers a wait', viaRoute);
  const bad = await call('/api/agent/wait', { pr: 'x', then: 'y' });
  assert(bad.ok === false && /owner\/repo#123/.test(bad.error), 'a bad target is explained, not stored', bad);
  const noThen = await call('/api/agent/wait', { task: t2.id });
  assert(noThen.ok === false && /then/.test(noThen.error), '`then` is required');
  const list = await (await fetch(`${base}/api/agent/wait/list?session=${s9}`, { headers: { 'x-aos-secret': `sec-${s9}` } })).json();
  assert(list.waits?.some((w) => w.id === viaRoute.id), 'wait_cancel with no id lists it', list);
  const sec = await call('/api/agent/secret/request', { key: 'ADS_API_KEY', reasoning: 'pull ad spend' });
  assert(sec.ok && sec.waitId && row(sec.waitId)?.kind === 'secret' && row(sec.waitId)?.origin === 'auto', 'secret_request auto-registers a wait', sec);
  aos.secrets.set(aos.tenant, 'ADS_API_KEY', 'v', { principal: AGENT, updatedBy: owner.email });
  await autos.waits.sweep(Date.now() + 1000);
  assert(row(sec.waitId).status === 'met' && /secret_get "ADS_API_KEY"/.test(wakes(sec.waitId)[0]?.message || ''), 'providing the value resumes the agent with how to read it', row(sec.waitId).status);
  server.close();

  console.log('\n\x1b[1m9) Open PR waits show up in the Decisions digest\x1b[0m');
  const items = D.decisionsFor(tm, owner, aos);
  const merges = items.filter((i) => i.kind === 'merge');
  assert(merges.length === 1 && /acme\/api#14/.test(merges[0].title) && /github\.com\/acme\/api\/pull\/14/.test(merges[0].title), 'one "merge" item per open PR wait, with its link', merges);
  const text = D.renderDecisions('slack', merges.map((m) => ({ ...m, createdAt: Date.now() - 5 * 3_600_000 })), { decided: 0, medianHours: null }, [], 'https://x.example.com');
  assert(/🔀/.test(text) && /merge or close/.test(text), 'rendered as a merge decision', text);

  registry.stopAll?.();
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(`\n${fail ? '\x1b[31m' : '\x1b[32m'}${pass} passed, ${fail} failed\x1b[0m\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {} process.exit(1); });
