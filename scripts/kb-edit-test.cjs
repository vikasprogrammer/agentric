#!/usr/bin/env node
/* Small edits to big KB pages.
 *
 * Live on globex (2026-12-01, tsk_71b703ea): kpi-collector had to add two changelog lines to
 * operations/kpi-definitions — ~149k chars — and could not. `kb_write` replaced the whole page and took
 * inline text only, so every edit meant retyping the page in one call. The history shows what that
 * produced: placeholder / literal `$(cat …)` bodies saved over the page (revs 23/25/27/30/36), and
 * stacked `kb_read` headers pasted back in as content (revs 53/54). A human made the edit by hand.
 *
 * Pins: the pure planner (patch / append-under-heading / conflict / shrink brake / header stripping),
 * the route end to end incl. `file`, the MCP tool surface (kb_edit exists, kb_read pages a big page),
 * and the /goal stand-down clause in a converging task prompt.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-kb-edit-test-'));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';
delete process.env.AGENT_OS_SECRET_KEY;

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d !== undefined ? ' — ' + JSON.stringify(d).slice(0, 400) : ''}`));

const { planKbWrite, stripReadHeaders, kbOutline, kbSection, readKbSourceFile } = require(path.join(ROOT, 'dist/state/kb-edit.js'));

const PAGE = [
  '# KPI definitions',
  '',
  'Intro.',
  '',
  '## Revenue',
  '',
  'MRR = sum of active subscriptions.',
  '',
  '## Changelog',
  '',
  '- 2026-11-01 initial',
  '',
  '## Appendix',
  '',
  '```',
  '## not a heading (code)',
  '```',
  '',
].join('\n');
const cur = { body: PAGE, rev: 7 };

console.log('\n\x1b[1m1) planner — patch, append, conflict\x1b[0m');
{
  const r = planKbWrite(cur, { edits: [{ oldString: 'sum of active subscriptions', newString: 'sum of active, paid subscriptions' }] });
  assert(r.ok && r.mode === 'patch' && r.body.includes('active, paid') && r.body.length === PAGE.length + 6, 'an anchored edit changes only its span', r);
}
{
  const r = planKbWrite(cur, { edits: [{ oldString: 'nope', newString: 'x' }] });
  assert(!r.ok && /not found/.test(r.error), 'a missing anchor is refused (stale copy)', r);
  const r2 = planKbWrite(cur, { edits: [{ oldString: '##', newString: '###' }] });
  assert(!r2.ok && /more than once/.test(r2.error), 'an ambiguous anchor is refused', r2);
}
{
  const r = planKbWrite(cur, { append: '- 2026-12-01 added churn', underHeading: 'Changelog' });
  const lines = r.ok ? r.body.split('\n') : [];
  const at = lines.indexOf('- 2026-12-01 added churn');
  assert(r.ok && at === lines.indexOf('- 2026-11-01 initial') + 1, 'append underHeading lands at the end of THAT section', r.ok && lines.slice(8, 15));
  assert(r.ok && lines[at + 1] === '' && lines[at + 2] === '## Appendix', 'and keeps the blank line before the next section');
  const r2 = planKbWrite(cur, { append: 'x', underHeading: '## changelog' });
  assert(r2.ok, 'heading match ignores #s and case');
  const r3 = planKbWrite(cur, { append: 'x', underHeading: 'not a heading (code)' });
  assert(!r3.ok && /not found/.test(r3.error), 'a "heading" inside a code fence does not count', r3);
}
{
  const r = planKbWrite(cur, { append: 'Tail line.' });
  assert(r.ok && r.body.endsWith('\n\nTail line.\n') && r.body.startsWith(PAGE.trimEnd()), 'a plain append adds at the end, every existing byte kept');
}
{
  const r = planKbWrite(cur, { append: 'x', baseRev: 6 });
  assert(!r.ok && r.conflict && /rev 7/.test(r.error), 'a stale baseRev is a conflict, not a clobber', r);
  assert(planKbWrite(cur, { append: 'x', baseRev: 7 }).ok, 'the current baseRev passes');
  assert(!planKbWrite(cur, { body: 'x', append: 'y' }).ok, 'body + patch together is refused');
  assert(!planKbWrite(cur, {}).ok, 'an empty request is refused');
  assert(!planKbWrite(null, { edits: [{ oldString: 'a', newString: 'b' }] }).ok, 'edits on a missing page are refused');
  const c = planKbWrite(null, { append: 'First line.' });
  assert(c.ok && c.mode === 'create' && c.body === 'First line.\n', 'append on a missing page creates it');
}

console.log('\n\x1b[1m2) planner — the replace brake + header stripping\x1b[0m');
{
  const big = 'Line of content.\n'.repeat(400); // ~6.8k chars
  const r = planKbWrite({ body: big, rev: 3 }, { body: '$(cat /tmp/kpi.md)' });
  assert(!r.ok && /refused/.test(r.error) && /NOT shell-expanded/.test(r.error) && /kb_edit/.test(r.error), 'a literal $(cat …) over a big page is refused, naming the cause + kb_edit', r);
  const r2 = planKbWrite({ body: big, rev: 3 }, { body: 'short', confirmRewrite: true });
  assert(r2.ok && r2.mode === 'replace', 'confirmRewrite lets a deliberate cut through');
  const r3 = planKbWrite({ body: big, rev: 3 }, { body: big + 'more\n' });
  assert(r3.ok, 'a growing full replacement is untouched');
  const r4 = planKbWrite({ body: 'tiny page', rev: 1 }, { body: 'x' });
  assert(r4.ok, 'a small page is not braked (the share means nothing there)');
}
{
  const legacy = '# KPI definitions  (operations/kpi-definitions, rev 54)\nhttps://box.example.com/#/kb/operations/kpi-definitions\ntags: kpi, ops\n\n';
  const legacy2 = '# KPI definitions  (operations/kpi-definitions, rev 53)\nhttps://box.example.com/#/kb/operations/kpi-definitions\n\n';
  const s = stripReadHeaders(legacy + legacy2 + PAGE);
  assert(s.stripped === 2 && s.body === PAGE, 'stacked legacy kb_read headers all come off', s);
  const modern = '[kb page operations/kpi-definitions · rev 8 · "KPI definitions" · 18 lines, 200 chars]\nhttp://x/#/kb/operations/kpi-definitions\n──── page body — content starts below this line ────\n';
  const m = stripReadHeaders(modern + PAGE);
  assert(m.stripped === 1 && m.body === PAGE, 'the current header format comes off too', m);
  assert(stripReadHeaders(PAGE).stripped === 0, 'a normal page (starting with its own # title) is left alone');
  const r = planKbWrite(cur, { body: legacy + PAGE + '\nNew.\n' });
  assert(r.ok && r.body.startsWith('# KPI definitions\n') && r.notes.length === 1, 'kb_write strips a pasted header and says so', r.ok && r.notes);
}
{
  const o = kbOutline(PAGE);
  assert(o.map((h) => h.text).join('|') === 'KPI definitions|Revenue|Changelog|Appendix' && o[1].line === 5, 'outline lists headings with line numbers, skipping code fences', o);
  const s = kbSection(PAGE, 'Changelog');
  assert(s.text === '## Changelog\n\n- 2026-11-01 initial' && s.startLine === 9, 'one section reads alone', s);
}

console.log('\n\x1b[1m3) file source — inside the agent folder only\x1b[0m');
const AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-kb-agent-'));
{
  fs.writeFileSync(path.join(AGENT_DIR, 'page.md'), '# From file\n\nbody\n');
  fs.mkdirSync(path.join(AGENT_DIR, '.claude'));
  fs.writeFileSync(path.join(AGENT_DIR, '.claude', 'x.md'), 'secret');
  fs.writeFileSync(path.join(AGENT_DIR, 'data.json'), '{}');
  const outside = path.join(os.tmpdir(), `aos-kb-outside-${process.pid}.md`);
  fs.writeFileSync(outside, 'outside');
  fs.symlinkSync(outside, path.join(AGENT_DIR, 'link.md'));
  assert(readKbSourceFile(AGENT_DIR, 'page.md').ok, 'a relative .md in the folder reads');
  assert(readKbSourceFile(AGENT_DIR, path.join(AGENT_DIR, 'page.md')).ok, 'so does its absolute path');
  assert(!readKbSourceFile(AGENT_DIR, '.claude/x.md').ok, 'a dot-folder is refused');
  assert(!readKbSourceFile(AGENT_DIR, 'data.json').ok, 'a non-text extension is refused');
  assert(!readKbSourceFile(AGENT_DIR, outside).ok, 'a path outside the folder is refused');
  assert(!readKbSourceFile(AGENT_DIR, 'link.md').ok, 'a symlink pointing outside is refused');
  assert(!readKbSourceFile(AGENT_DIR, '../../etc/passwd').ok, 'a traversal is refused');
  fs.rmSync(outside, { force: true });
}

console.log('\n\x1b[1m4) the /goal stand-down clause\x1b[0m');
{
  const { buildTaskPrompt } = require(path.join(ROOT, 'dist/edge/automations.js'));
  const t = { id: 'tsk_1', title: 'Add changelog lines', body: 'do it', criteria: 'two lines are on the page' };
  const p = buildTaskPrompt(t, { goalMode: true });
  assert(p.startsWith('/goal ') && /blocked, put on HOLD or cancelled/.test(p), 'a converging task prompt lets a parked task end the goal', p.slice(0, 200));
  const plain = buildTaskPrompt(t, { goalMode: false });
  assert(!/put on HOLD/.test(plain), 'a plain prompt does not carry it');
}

console.log('\n\x1b[1m5) route + MCP end to end\x1b[0m');
(async () => {
  const { createHttpServer } = require(path.join(ROOT, 'dist/server.js'));
  const { TenantRegistry } = require(path.join(ROOT, 'dist/tenant-registry.js'));
  const registry = new TenantRegistry(ROOT, 0, path.join(ROOT, 'config/agent-os.config.json'));
  registry.bootAll();
  const { os: aos, tm } = registry.default();
  const server = createHttpServer(registry);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const id = 'kpi-collector';
  const dir = path.join(aos.paths.userAgents, id);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = { id, version: '1.0.0', description: 'kpi agent', principal: `svc-${id}`, policyContext: 'default@v3', runtime: 'claude-code' };
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify(manifest, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# KPI\n');
  aos.registerAgent({ ...manifest, dir });
  const session = tm.createSession(id, 'kb test', 'task');
  const secret = aos.db.prepare('SELECT secret FROM term_sessions WHERE id = ?').get(session.id).secret;
  const call = (body) => fetch(base + '/api/kb/write', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-aos-secret': secret },
    body: JSON.stringify({ session: session.id, section: 'operations', slug: 'kpi-definitions', ...body }),
  }).then((r) => r.json());

  // A page the size of the real one.
  const filler = Array.from({ length: 1800 }, (_, i) => `- metric ${i}: ${'definition text '.repeat(4)}`).join('\n');
  const BIG = `# KPI definitions\n\n## Metrics\n\n${filler}\n\n## Changelog\n\n- 2026-11-01 initial\n`;
  const c = await call({ title: 'KPI definitions', body: BIG });
  assert(c.ok && c.rev === 1 && c.mode === 'create', 'create a ~150k-char page', { ok: c.ok, chars: BIG.length });
  const e = await call({ append: '- 2026-12-01 added churn\n- 2026-12-01 added NRR', underHeading: 'Changelog', baseRev: 1, summary: 'two changelog lines' });
  const after = aos.kb.read(aos.tenant, 'operations', 'kpi-definitions');
  assert(e.ok && e.rev === 2 && e.mode === 'patch' && after.body.endsWith('- 2026-11-01 initial\n- 2026-12-01 added churn\n- 2026-12-01 added NRR\n'), 'THE incident: two changelog lines added without resending the page', { e, tail: after.body.slice(-120) });
  const stale = await call({ append: 'x', baseRev: 1 });
  assert(!stale.ok && stale.conflict && stale.rev === 2, 'a second writer on a stale rev gets a conflict', stale);
  const clobber = await call({ body: '$(cat kpi.md)' });
  assert(!clobber.ok && /refused/.test(clobber.error) && aos.kb.read(aos.tenant, 'operations', 'kpi-definitions').rev === 2, 'a literal $(cat …) body is refused and the page is untouched', clobber);
  fs.writeFileSync(path.join(dir, 'kpi.md'), after.body.replace('- metric 0:', '- metric zero:'));
  const viaFile = await call({ file: 'kpi.md', summary: 'from file' });
  assert(viaFile.ok && viaFile.rev === 3 && aos.kb.read(aos.tenant, 'operations', 'kpi-definitions').body.includes('- metric zero:'), 'kb_write({ file }) writes the page from the agent folder', viaFile);
  const both = await call({ file: 'kpi.md', body: 'x' });
  assert(!both.ok && /not both/.test(both.error), 'body + file together is refused');
  const types = aos.db.prepare("SELECT type, data FROM audit_events WHERE type LIKE 'kb.%' ORDER BY ts").all().map((r) => r.type);
  assert(types.includes('kb.write.conflict') && types.includes('kb.write.refused') && types.filter((t) => t === 'kb.written').length === 3, 'conflict / refusal / writes are audited', types);
  const w = aos.db.prepare("SELECT data FROM audit_events WHERE type = 'kb.written' ORDER BY ts").all().map((r) => JSON.parse(r.data));
  assert(w[1].mode === 'patch' && w[2].file === 'kpi.md', 'kb.written records the mode and the source file', w);

  // ── the MCP surface ──
  const mcp = spawn(process.execPath, [path.join(ROOT, 'dist/memory/memory-mcp.js')], {
    env: { ...process.env, AOS_URL: base, SESSION: session.id, AGENT: id, AOS_SECRET: secret, AOS_TENANT: aos.tenant },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  let buf = ''; const waiters = new Map(); let nextId = 1;
  mcp.stdout.on('data', (d) => {
    buf += d; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      try { const m = JSON.parse(line); if (waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); } } catch { /* not ours */ }
    }
  });
  const rpc = (method, params) => new Promise((resolve) => { const mid = nextId++; waiters.set(mid, resolve); mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: mid, method, params }) + '\n'); });
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  const tools = (await rpc('tools/list', {})).result.tools;
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert(!!byName.kb_edit && byName.kb_edit.inputSchema.properties.underHeading, 'kb_edit is offered, with underHeading');
  assert(!byName.kb_write.inputSchema.required.includes('body') && byName.kb_write.inputSchema.properties.file, 'kb_write takes file and no longer requires body');
  const text = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result.content[0].text;
  const full = await text('kb_read', { section: 'operations', slug: 'kpi-definitions' });
  assert(full.length < 30_000 && /Outline/.test(full) && /L\d+\s+## Changelog/.test(full), 'kb_read on a big page returns the outline + opening lines, not 150k chars', { len: full.length });
  const sec = await text('kb_read', { section: 'operations', slug: 'kpi-definitions', heading: 'Changelog' });
  assert(/## Changelog\n\n- 2026-11-01 initial\n- 2026-12-01 added churn/.test(sec), 'kb_read({ heading }) returns one section', sec.slice(-200));
  const range = await text('kb_read', { section: 'operations', slug: 'kpi-definitions', offset: 5, limit: 3 });
  assert(/lines 5–7 of/.test(range) && /more: lines 8–/.test(range), 'kb_read({ offset, limit }) pages with a continuation hint', range.slice(0, 300));
  const edited = await text('kb_edit', { section: 'operations', slug: 'kpi-definitions', edits: [{ oldString: '- metric zero:', newString: '- metric 0:' }] });
  assert(/Saved operations\/kpi-definitions \(rev 4/.test(edited), 'kb_edit through the MCP tool saves a new rev', edited);
  // Paste-back of a modern header via the tool path is stripped server-side.
  fs.writeFileSync(path.join(dir, 'kpi2.md'), (await text('kb_read', { section: 'operations', slug: 'kpi-definitions', offset: 1, limit: 99999 })).replace(/\n──── more:[\s\S]*$/, ''));
  const back = await text('kb_write', { section: 'operations', slug: 'kpi-definitions', file: 'kpi2.md' });
  const now = aos.kb.read(aos.tenant, 'operations', 'kpi-definitions');
  assert(/removed 1 kb_read header/.test(back) && now.body.startsWith('# KPI definitions\n'), 'a read pasted straight back is saved without its header', { back: back.slice(0, 200), head: now.body.slice(0, 40) });
  mcp.kill();
  const cleared = tm.clearSessionGoal(session.id, 'test');
  const goalAudit = aos.db.prepare("SELECT data FROM audit_events WHERE type = 'session.goal.cleared'").all();
  assert(typeof cleared === 'boolean' && (cleared ? goalAudit.length === 1 && JSON.parse(goalAudit[0].data).delivered === true : true), 'clearSessionGoal reports delivery and audits it when it types /goal clear', { cleared, goalAudit });
  assert(tm.clearSessionGoal('ses_nope', 'test') === false, 'and is a no-op for an unknown session');

  server.close();
  console.log(`\n${fail ? '\x1b[31m' : '\x1b[32m'}${pass} passed, ${fail} failed\x1b[0m`);
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.rmSync(AGENT_DIR, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); fs.rmSync(HOME, { recursive: true, force: true }); process.exit(1); });
