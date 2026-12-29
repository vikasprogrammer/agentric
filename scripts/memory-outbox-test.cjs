#!/usr/bin/env node
/* A memory written while the external store is down is kept and sent later, and someone is told.
 *
 * Live northwind, 2026-12-23 to 12-29: the container runtime behind automem stopped. Each store went to the backend
 * first and to the local table only on success, so 500+ memories were lost from both, with no alert. */
const fs = require('fs'), os = require('os'), path = require('path');
const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-outbox-test-'));
process.env.AGENT_OS_HOME = HOME; process.env.AGENT_OS_TENANT = 'testco'; process.env.AOS_NO_TTYD = '1';
let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d !== undefined ? ' — ' + JSON.stringify(d).slice(0, 300) : ''}`));

const { loadAgentOS } = require(path.join(ROOT, 'dist/kernel.js'));
const { MirroredMemoryProvider, SqliteMemoryProvider } = require(path.join(ROOT, 'dist/memory'));
const { detectAlerts } = require(path.join(ROOT, 'dist/edge/alerts.js'));

(async () => {
  const aos = loadAgentOS();
  let mode = 'down', n = 0;
  const held = new Map();
  const backend = {
    async store(i) {
      if (mode === 'down') throw new Error('fetch failed');
      if (mode === 'token') throw new Error('automem POST /memory → 401 bad token');
      if (mode === 'reject' || i.content === 'poison') throw new Error('automem POST /memory → 400 too long');
      const rec = { ...i, id: `be_${++n}`, tags: i.tags ?? [], ts: i.ts ?? Date.now(), scope: i.scope ?? 'agent' };
      held.set(rec.id, rec); return rec;
    },
    async recall() { if (mode === 'down') throw new Error('fetch failed'); return [...held.values()]; },
    async update() { return null; },
    async delete({ id }) { return held.delete(id); },
    async health() { return { ok: mode === 'up', backend: 'fake' }; },
  };
  const mem = new MirroredMemoryProvider(backend, new SqliteMemoryProvider(aos.db));
  const put = (content, extra) => mem.store({ tenant: 'testco', agentId: 'eng', content, type: 'Insight', ...extra });
  const local = () => aos.db.prepare('SELECT id, content, created_at, recall_count FROM memories ORDER BY created_at, rowid').all();
  const queued = () => aos.db.prepare('SELECT COUNT(*) AS n FROM memory_outbox').get().n;
  const alert = (now) => detectAlerts(aos, now).find((a) => a.key === 'memory-store-down');

  console.log('\n1) Down: kept, readable, editable');
  const a = await put('postgres restore needs the postgis extension', { tags: ['db'], importance: 0.7 });
  const b = await put('typo here');
  const c = await put('delete me');
  assert(a.id && local().length === 3 && queued() === 3, 'the write succeeds and is queued', { local: local().length, queued: queued() });
  const hits = await mem.recall({ tenant: 'testco', agentId: 'eng', query: 'postgres restore' });
  assert(hits.length === 1 && hits[0].id === a.id, 'recall falls back to the local copy', hits);
  assert((await mem.update({ tenant: 'testco', agentId: 'eng', id: b.id, content: 'fixed' }))?.content === 'fixed', 'a queued memory can be revised');
  assert(await mem.delete({ tenant: 'testco', agentId: 'eng', id: c.id }) && queued() === 2, 'and deleted, which also drops it from the queue', queued());
  assert(!(await mem.delete({ tenant: 'testco', agentId: 'someone-else', id: a.id })), 'but not by another agent');
  let r = await mem.flushPending();
  assert(r.sent === 0 && r.remaining === 2, 'a flush while still down keeps everything', r);

  console.log('\n2) The alert');
  aos.settings.memoryConfig = () => ({ backend: 'automem' });
  assert(!alert(Date.now()), 'a restart-length gap is not an outage');
  const al = alert(Date.now() + 40 * 60_000);
  assert(al && al.severity === 'high' && /fetch failed/.test(al.body), 'after 30 minutes admins are told, with the error', al);

  console.log('\n3) Back up: sent with the original time, under the new id');
  mode = 'up';
  r = await mem.flushPending();
  assert(r.sent === 2 && r.remaining === 0 && held.size === 2, 'the queue drains', r);
  const sent = [...held.values()].find((x) => x.content.startsWith('postgres'));
  assert(sent.ts === a.ts && sent.importance === 0.7 && sent.tags.includes('db'), 'time, tags and importance survive', sent);
  assert(local().length === 2 && local().every((x) => held.has(x.id)), 'local rows take the backend id, no duplicates', local());
  assert(!alert(Date.now() + 40 * 60_000), 'the alert ends by itself');

  console.log('\n4) A rejection is not an outage');
  mode = 'reject';
  let threw = ''; try { await put('bad'); } catch (e) { threw = e.message; }
  assert(/400/.test(threw) && queued() === 0, 'a 400 still throws and is not queued', threw);
  mode = 'token'; await put('kept through a stale token');
  assert(queued() === 1, 'a 401 is queued: the token can be fixed');
  mode = 'down'; await put('poison'); await put('after poison');
  mode = 'up'; r = await mem.flushPending();
  assert(r.sent === 2 && r.rejected === 1 && r.remaining === 0, 'one refused memory does not hold up the rest', r);

  console.log('\n5) The drift check failing every time is reported');
  const drift = (now) => detectAlerts(aos, now).find((x) => x.key === 'drift-judge-down');
  const T = Date.now();
  const ev = (type, ts, data) => aos.audit.append({ ts, runId: 'r', tenant: 'testco', principal: 'eng', type, data });
  aos.settings.driftMode = () => 'nudge';
  for (let i = 0; i < 7; i++) ev('drift.judge_failed', T - 1000 * (20 - i), { via: 'api', reason: 'error' });
  assert(!drift(T), 'seven attempts is too few');
  ev('drift.judge_failed', T - 1000, { via: 'api', reason: 'error' });
  assert(drift(T), 'eight failures out of eight is not');
  assert(!drift(T + 25 * 3600_000), 'a day later it is history');
  ev('drift.judged', T - 10, { verdict: 'on_track' });
  assert(!drift(T), 'one success ends it');

  console.log(`\n${pass} passed, ${fail} failed`);
  fs.rmSync(HOME, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})();
