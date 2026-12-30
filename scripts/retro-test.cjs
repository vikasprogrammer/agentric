#!/usr/bin/env node
/* Retros (docs/retro-plan.md): each agent reviews its own day and proposes changes to itself, and a human
 * approves them.
 *
 * Pins the parts that make it safe to turn on:
 *   1. the evidence pack is built from OBSERVED outcomes, and a quiet day spawns nothing;
 *   2. a finding must cite runs from its own retro's pack, as an anchored patch, within the budget;
 *   3. nothing touches the prompt until a human approves, and the approval re-resolves against the
 *      CURRENT prompt (a moved anchor is a conflict, never a guess);
 *   4. one Inbox card per retro, kept in step;
 *   5. while retros are on, a mid-run self-edit of CLAUDE.md is QUEUED, not applied, and lands in the pack;
 *   6. recurrence: an applied finding whose cited failure comes back reads `ongoing`.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const { spawnSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-retro-test-'));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';
delete process.env.AGENT_OS_SECRET_KEY;

// Every createSession here launches a real (doomed) tmux session on the scratch socket. Kill that tmux
// server — and any client still attached to it — before removing the home, or it outlives the test.
const cleanup = () => {
  spawnSync('tmux', ['-S', path.join(HOME, 'tmux.sock'), 'kill-server'], { stdio: 'ignore' });
  spawnSync('pkill', ['-f', `tmux -u -S ${path.join(HOME, 'tmux.sock')}`], { stdio: 'ignore' });
  fs.rmSync(HOME, { recursive: true, force: true });
};

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d !== undefined ? ' — ' + JSON.stringify(d).slice(0, 500) : ''}`));

const { buildPack, buildTask, skipReason, listFindings, recurrence } = require(path.join(ROOT, 'dist/edge/retro.js'));

const PROMPT = [
  '# Support drafter',
  '',
  'You draft replies to support tickets.',
  '',
  '## Method',
  '',
  'Read the ticket, draft a reply, save it as a draft.',
  '',
  '## Gotchas',
  '',
  'On 2026-11-02 the billing API returned 502 for an hour and I retried forty times before giving up.',
  '',
].join('\n');

(async () => {
  const { createHttpServer } = require(path.join(ROOT, 'dist/server.js'));
  const { TenantRegistry } = require(path.join(ROOT, 'dist/tenant-registry.js'));
  const registry = new TenantRegistry(ROOT, 0, path.join(ROOT, 'config/agent-os.config.json'));
  registry.bootAll();
  const { os: aos, tm, autos } = registry.default();
  const server = createHttpServer(registry);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const db = aos.db;

  const mk = (id, prompt) => {
    const dir = path.join(aos.paths.userAgents, id);
    fs.mkdirSync(dir, { recursive: true });
    const manifest = { id, version: '1.0.0', description: `${id} agent`, principal: `svc-${id}`, policyContext: 'default@v3', runtime: 'claude-code' };
    fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify(manifest, null, 2) + '\n');
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), prompt);
    aos.registerAgent({ ...manifest, dir });
    return id;
  };
  const diskOf = (id) => fs.readFileSync(path.join(aos.paths.userAgents, id, 'CLAUDE.md'), 'utf8');
  let n = 0;
  // A finished run with a human verdict — the one outcome basis that needs no transcript.
  const run = (agent, rating, at, title = 'ticket run') => {
    const id = `ses_synthetic${String(++n).padStart(4, '0')}`;
    db.prepare("INSERT INTO term_sessions (id, agent, title, task, tmux, status, spawned_by, claude_session_id, rating, created_at, updated_at) VALUES (?, ?, ?, 'task', ?, 'done', 'automation:x', ?, ?, ?, ?)")
      .run(id, agent, title, `aos-${id}`, `convo-${id}`, rating, at, at + 60_000);
    return id;
  };
  const deny = (runId, capability, reason) => aos.audit.append({ ts: Date.now(), runId, tenant: aos.tenant, principal: 'agent:x', type: 'gate.decision', data: { capability, decision: { effect: 'deny', ...(reason ? { reason } : {}) }, effect: 'deny' } });

  const AGENT = mk('support-drafter', PROMPT);
  const QUIET = mk('quiet-bot', '# Quiet\n\nDo the thing.\n');
  const now = Date.now();
  const H = 3_600_000;

  console.log('\n\x1b[1m1) the evidence pack, and the skip rule\x1b[0m');
  const bad1 = run(AGENT, 'down', now - 5 * H, 'Draft reply to #4411');
  const good1 = run(AGENT, 'up', now - 4 * H, 'Draft reply to #4412');
  const bad2 = run(AGENT, 'down', now - 3 * H, 'Draft reply to #4413');
  deny(bad2, 'email.send');
  run(QUIET, 'up', now - 4 * H);
  run(QUIET, 'up', now - 3 * H);

  const pack = buildPack(aos, AGENT, now - 24 * H, now);
  assert(pack.counts.scorable === 3 && pack.counts.nonSuccess === 2, 'conversations are scored from observed outcomes (2 rated down of 3)', pack.counts);
  assert(pack.conversations[0].verdict === 'failure' && pack.conversations[0].basis === 'human-rating', 'non-success conversations come first, with the basis that decided them', pack.conversations[0]);
  assert(pack.sessionIds.includes(bad1) && pack.sessionIds.includes(good1), 'every run in the window is citable');
  assert(pack.denials.length === 1 && pack.denials[0].capability === 'email.send' && pack.denials[0].runs[0] === bad2, 'gate denials are counted per capability, with their runs', pack.denials);
  assert(pack.triggers.length >= 2 && skipReason(pack) === null, 'failures + a denial are triggers: not a quiet day', pack.triggers);
  const quietPack = buildPack(aos, QUIET, now - 24 * H, now);
  assert(/quiet day/.test(skipReason(quietPack) || ''), 'all-success, no friction, nothing queued: skipped', skipReason(quietPack));

  // Infra deaths are not the agent's doing: a prompt change cannot fix a dead account or a crashed pane.
  const CRASHY = mk('crashy-bot', '# Crashy\n');
  const crashed = [];
  for (const h of [6, 5]) {
    const id = `ses_crash${h}`;
    db.prepare("INSERT INTO term_sessions (id, agent, title, task, tmux, status, spawned_by, claude_session_id, created_at, updated_at) VALUES (?, ?, 'cron', 'task', ?, 'crashed', 'automation:x', ?, ?, ?)")
      .run(id, CRASHY, `aos-${id}`, `convo-${id}`, now - h * H, now - h * H + 5_000);
    crashed.push(id);
  }
  const crashPack = buildPack(aos, CRASHY, now - 24 * H, now);
  assert(crashPack.counts.infra === 2 && crashPack.counts.nonSuccess === 0 && !crashPack.sessionIds.includes(crashed[0]), 'runtime/box deaths are counted apart, not citable, not "failures"', crashPack.counts);
  assert(skipReason(crashPack), 'and a day of only infra deaths is not a retro', crashPack.triggers);

  const BIG = mk('big-idle-bot', '# Big\n\n' + 'x'.repeat(36_000));
  const idle = buildPack(aos, BIG, now - 24 * H, now);
  assert(skipReason(idle) && !idle.triggers.length, 'an idle agent over 80% of budget is NOT retro\'d daily: no runs, nothing to cite', idle.triggers);

  const skipped = autos.retro.runFor(QUIET, { now });
  assert(!skipped.spawned && skipped.retroId, 'a quiet day records a skipped retro and spawns nothing', skipped);
  assert(db.prepare("SELECT status FROM retro_runs WHERE id = ?").get(skipped.retroId).status === 'skipped', 'the skip is recorded with its reason, so "why didn\'t it run" has an answer');

  console.log('\n\x1b[1m2) the retro run and retro_propose\x1b[0m');
  // An org connector every normal run of this agent would get: the retro must not.
  aos.connectors.add({ type: 'custom', label: 'crm', command: 'node', args: ['crm.js'] });
  const started = autos.retro.runFor(AGENT, { now, since: now - 24 * H });
  assert(started.spawned && started.sessionId, 'a day with failures spawns the agent\'s retro', started.reason);
  const prov = db.prepare('SELECT spawned_by, headless, title, task FROM term_sessions WHERE id = ?').get(started.sessionId);
  assert(prov.spawned_by === `retro:${started.retroId}` && prov.headless === 1, 'as the agent itself, headless, with retro: provenance', prov);
  assert(/session ids/.test(prov.task) && prov.task.includes(bad1) && /Consider at least one deletion/.test(prov.task), 'the task carries the method and the evidence, with citable ids');
  // The retro reaches nothing outside the OS: only the agentos server, no egress flags, no connectors.
  const mcpFile = path.join(HOME, 'connectors', `session-${started.sessionId}.mcp.json`);
  for (let i = 0; i < 50 && !fs.existsSync(mcpFile); i++) await new Promise((r) => setTimeout(r, 100));
  const mcp = fs.existsSync(mcpFile) ? JSON.parse(fs.readFileSync(mcpFile, 'utf8')) : null;
  assert(mcp && Object.keys(mcp.mcpServers).join() === 'agentos', 'a retro run gets ONLY the OS tool server (no connectors, no Composio)', mcp && Object.keys(mcp.mcpServers));
  const env = mcp?.mcpServers.agentos.env ?? {};
  assert(env.RETRO === '1' && /retro_propose/.test(env.AOS_TOOLS || '') && !env.SLACK_EGRESS && !env.IMAGE_GEN, 'with retro_propose, the narrowed offer, and no egress tools', env.AOS_TOOLS);

  const again = autos.retro.runFor(AGENT, { now, force: true });
  assert(!again.spawned && /already running/.test(again.reason), 'never two retros for one agent at once', again);

  const secret = db.prepare('SELECT secret FROM term_sessions WHERE id = ?').get(started.sessionId).secret;
  const propose = (body, session = started.sessionId, sec = secret) => fetch(base + '/api/agent/retro/propose', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-aos-secret': sec }, body: JSON.stringify({ session, ...body }),
  }).then((r) => r.json());

  const good = {
    title: 'Check ticket status before drafting',
    reason: 'Both down-rated runs drafted replies to tickets a human had already closed.',
    evidence: [bad1, bad2],
    fixes: [bad1, bad2],
    placement: 'Every run drafts a reply, so every run needs the check first.',
    claudeMdEdits: [{ oldString: 'Read the ticket, draft a reply, save it as a draft.', newString: 'Read the ticket; if it is already closed, stop. Otherwise draft a reply and save it as a draft.' }],
  };
  let r = await propose({ ...good, evidence: ['ses_notmine'] });
  assert(!r.ok, 'evidence outside the pack is refused');
  r = await propose({ ...good, fixes: [bad1, good1] });
  assert(!r.ok && /subset of evidence/.test(r.error), 'fixes must be among the cited evidence', r);
  r = await propose({ ...good, evidence: ['ses_notmine'] });
  assert(!r.ok && /not runs from this retro/.test(r.error), 'evidence outside the pack is refused', r);
  r = await propose({ ...good, claudeMd: 'everything new' });
  assert(!r.ok && /full CLAUDE.md rewrite/.test(r.error), 'a full rewrite cannot be a finding', r);
  r = await propose({ ...good, action: 'skill.new' });
  assert(!r.ok && /aren't supported yet/.test(r.error), 'a not-yet-supported action is refused with a pointer to report', r);
  r = await propose({ ...good, placement: '' });
  assert(!r.ok && /placement is required/.test(r.error), 'the placement case is required');
  r = await propose({ ...good, claudeMdEdits: [{ oldString: 'never was there', newString: 'x' }] });
  assert(!r.ok && /not found/.test(r.error), 'an anchor that does not resolve is refused', r);
  r = await propose({ ...good, claudeMdAppend: 'x'.repeat(41_000), claudeMdEdits: undefined });
  assert(!r.ok && /budget|40,000|40000/.test(r.error), 'growth past the budget is refused', r);

  let first = await propose(good);
  assert(first.ok && first.approval === 'human' && /NOTHING has changed/.test(first.message), 'a valid finding is filed, needs a human, and says so', first);
  assert(diskOf(AGENT) === PROMPT, 'and the prompt is untouched');
  // An open finding no longer stops the next retro: that retro sees it in full instead.
  const waitPack = buildPack(aos, AGENT, now - 24 * H, now);
  assert(skipReason(waitPack) === null, 'an open finding does not skip the next retro (below the queue cap)', skipReason(waitPack));
  assert(waitPack.open.length === 1 && waitPack.open[0].id === first.id && waitPack.open[0].applies && waitPack.open[0].patch.claudeMdEdits?.length === 1, 'the next pack carries the open finding in full', waitPack.open);
  assert(!waitPack.prior.some((f) => f.id === first.id), 'and keeps it out of the decided history');
  const brief = buildTask(waitPack, 'today');
  assert(brief.includes('Your open suggestions') && brief.includes(first.id) && /Settle your open suggestions first/.test(brief), "the brief lists it by id and says to keep, revise or withdraw it");
  const dup = await propose(good);
  assert(!dup.ok && /identical/.test(dup.error) && dup.error.includes(first.id), 'an identical finding is refused, naming the open one', dup);
  const clash = await propose({ ...good, title: 'Same text, other words', claudeMdEdits: [{ oldString: 'Read the ticket, draft a reply, save it as a draft.', newString: 'Read the ticket and draft.' }] });
  assert(!clash.ok && /touches the same text/.test(clash.error) && clash.error.includes(`replaces: "${first.id}"`), 'a new finding on the same text as an open one is refused with the replaces hint', clash);
  const revised = await propose({ ...good, title: 'Check ticket status first (revised)', replaces: first.id, claudeMdEdits: [{ oldString: 'Read the ticket, draft a reply, save it as a draft.', newString: 'Read the ticket; if it is already closed, stop. Otherwise draft a reply and save it as a draft, never send.' }] });
  assert(revised.ok && /^Revised "Check ticket status before drafting"/.test(revised.message), 'replaces: revises the open finding', revised);
  const old = db.prepare('SELECT status, note FROM retro_findings WHERE id = ?').get(first.id);
  assert(old.status === 'superseded' && old.note.includes(revised.id), 'which is marked superseded, pointing at its revision', old);
  r = await propose({ ...good, title: 'again', replaces: first.id });
  assert(!r.ok && /already superseded/.test(r.error), 'a superseded finding cannot be revised again', r);
  first = revised;
  const withdraw = (body) => fetch(base + '/api/agent/retro/withdraw', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-aos-secret': secret }, body: JSON.stringify({ session: started.sessionId, ...body }),
  }).then((x) => x.json());
  const extra = await propose({ ...good, title: 'Append a sign-off rule', claudeMdEdits: undefined, claudeMdAppend: '\nSign every draft as Support.\n' });
  assert(extra.ok, 'an append can sit beside an open edit', extra);
  r = await withdraw({ id: extra.id });
  assert(!r.ok && /reason is required/.test(r.error), 'withdrawing needs a reason', r);
  r = await withdraw({ id: extra.id, reason: 'The evidence never showed a missing sign-off.' });
  const ex = db.prepare('SELECT status, note FROM retro_findings WHERE id = ?').get(extra.id);
  assert(r.ok && ex.status === 'withdrawn' && /never showed/.test(ex.note), 'retro_withdraw drops an open finding, with its reason', { r, ex });
  r = await withdraw({ id: extra.id, reason: 'again' });
  assert(!r.ok && /already withdrawn/.test(r.error), 'and only an open one', r);
  assert(db.prepare("SELECT COUNT(*) n FROM audit_events WHERE type IN ('retro.finding.superseded','retro.finding.withdrawn')").get().n === 2, 'both are audited');

  const prune = await propose({
    title: 'Cut the 502 incident story',
    reason: 'A dated incident narrative, re-read on every run; the rule is already in memory.',
    evidence: [good1],
    placement: 'Removing it from the every-run prompt is the point.',
    claudeMdEdits: [{ oldString: 'On 2026-11-02 the billing API returned 502 for an hour and I retried forty times before giving up.', newString: 'Stop after 3 retries on a 5xx.' }],
  });
  assert(prune.ok && prune.bytesAfter < prune.bytesBefore, 'a deletion is a first-class finding (bytes go down)', prune);
  const sigOf = (id) => JSON.parse(db.prepare('SELECT signature FROM retro_findings WHERE id = ?').get(id).signature);
  const pruneSig = sigOf(prune.findingId ?? prune.id);
  assert(!pruneSig.bases.length && !pruneSig.caps.length, 'a prune names no fixes, so nothing will score it', pruneSig);

  const other = mk('other-bot', '# Other\n');
  const otherRun = tm.createSession(other, 'not a retro', 'task');
  const otherSecret = db.prepare('SELECT secret FROM term_sessions WHERE id = ?').get(otherRun.id).secret;
  r = await propose(good, otherRun.id, otherSecret);
  assert(!r.ok && /only works inside a retro/.test(r.error), 'retro_propose outside a retro run is refused', r);

  console.log('\n\x1b[1m3) one Inbox card per retro\x1b[0m');
  const cards = db.prepare("SELECT id, title, status, audience_kind FROM messages WHERE type = 'retro.findings'").all();
  assert(cards.length === 1 && /proposes 2 changes/.test(cards[0].title) && cards[0].audience_kind === 'admins', 'two findings → ONE admin card, kept in step', cards);

  console.log('\n\x1b[1m4) review: approve re-resolves, conflicts never guess\x1b[0m');
  const owner = aos.team.listMembers().find((m) => m.role === 'owner');
  const cookie = `aos_sid=${aos.team.createSession(owner.id)}`;
  const list = await fetch(base + `/api/retro/findings?agent=${AGENT}`, { headers: { cookie } }).then((x) => x.json());
  assert(list.findings.filter((f) => f.status === 'proposed').length === 2 && list.canApprove && list.runs[0].findings === 2, 'the agent page lists findings + runs', { n: list.findings?.length, runs: list.runs?.length });
  const pend = await fetch(base + '/api/retro/pending', { headers: { cookie } }).then((x) => x.json());
  assert(pend.findings.length === 2 && pend.findings.every((f) => f.agent === AGENT && f.applies && f.canApprove) && pend.findings[0].createdAt <= pend.findings[1].createdAt, 'the fleet list (Insights) has every open finding, oldest first, flagged applies + canApprove', pend.findings?.map((f) => [f.agent, f.applies, f.canApprove]));
  const counts = await fetch(base + '/api/retro/pending/counts', { headers: { cookie } }).then((x) => x.json());
  assert(counts.counts[AGENT] === 2 && Object.keys(counts.counts).length === 1, 'and the agents list gets a per-agent count', counts);
  // A human edits the prompt between the proposal and the approval, near (not on) the first anchor.
  fs.writeFileSync(path.join(aos.paths.userAgents, AGENT, 'CLAUDE.md'), diskOf(AGENT).replace('You draft replies to support tickets.', 'You draft replies to support tickets, politely.'));
  const ap = await fetch(base + `/api/retro/findings/${first.id}/approve`, { method: 'POST', headers: { cookie } }).then((x) => x.json());
  assert(ap.ok && ap.status === 'applied' && ap.rev, 'approving applies it as a revision', ap);
  assert(diskOf(AGENT).includes('if it is already closed, stop') && diskOf(AGENT).includes('politely'), "re-applied to the CURRENT prompt: the human's newer edit survives");
  // Now break the second finding's anchor before approving it.
  fs.writeFileSync(path.join(aos.paths.userAgents, AGENT, 'CLAUDE.md'), diskOf(AGENT).replace('retried forty times', 'retried 40 times'));
  const before = diskOf(AGENT);
  const cf = await fetch(base + `/api/retro/findings/${prune.id}/approve`, { method: 'POST', headers: { cookie } }).then((x) => x.json());
  assert(!cf.ok && cf.conflict && diskOf(AGENT) === before, 'a moved anchor is a conflict and nothing is written', cf);
  const card = db.prepare("SELECT title, status FROM messages WHERE type = 'retro.findings'").get();
  assert(card.status === 'approved' && /all 2 findings reviewed/.test(card.title), 'once every finding is decided the card resolves', card);
  const twice = await fetch(base + `/api/retro/findings/${first.id}/reject`, { method: 'POST', headers: { cookie } }).then((x) => x.json());
  assert(!twice.ok, 'a decided finding cannot be decided again');

  console.log('\n\x1b[1m4b) approve all / reject all\x1b[0m');
  // Two fresh open findings with valid anchors, one with a dead anchor, and one for another agent.
  const clone = (id, agentId, patch, at) => db.prepare("INSERT INTO retro_findings (id, retro_id, agent, title, reason, evidence, action, placement, payload, base_hash, bytes_before, bytes_after, approval, status, signature, created_at) SELECT ?, retro_id, ?, title || ' ' || ?, reason, evidence, action, placement, ?, base_hash, bytes_before, bytes_after, approval, 'proposed', signature, ? FROM retro_findings WHERE id = ?").run(id, agentId, id, JSON.stringify(patch), at, first.id);
  const t0 = Date.now();
  clone('rf_b2', AGENT, { claudeMdEdits: [{ oldString: 'if it is already closed, stop', newString: 'if it is already closed, stop and say so' }] }, t0 + 2);
  clone('rf_b1', AGENT, { claudeMdAppend: '## Bulk\n\nfirst' }, t0 + 1);
  clone('rf_b3', AGENT, { claudeMdEdits: [{ oldString: 'text that is not there', newString: 'x' }] }, t0 + 3);
  const pend2 = await fetch(base + '/api/retro/pending', { headers: { cookie } }).then((x) => x.json());
  assert(pend2.findings.find((f) => f.id === 'rf_b3').applies === false, 'a dead anchor is flagged "no longer applies" before anyone clicks');
  const bulk = await fetch(base + '/api/retro/findings/bulk', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ ids: ['rf_b3', 'rf_b2', 'rf_b1', 'rf_nope'], approve: true }) }).then((x) => x.json());
  const by = Object.fromEntries(bulk.results.map((r) => [r.id, r]));
  assert(bulk.results.map((r) => r.id).join() === 'rf_b1,rf_b2,rf_b3,rf_nope', 'approve all decides oldest first, whatever order the ids came in', bulk.results.map((r) => r.id));
  assert(by.rf_b1.ok && by.rf_b2.ok && by.rf_b3.conflict && !by.rf_nope.ok, 'each lands on the prompt the previous one left; a conflict does not stop the rest', bulk.results);
  assert(diskOf(AGENT).includes('## Bulk') && diskOf(AGENT).includes('stop and say so'), 'both edits are in the prompt');
  clone('rf_r1', AGENT, { claudeMdAppend: '## Nope' }, t0 + 4);
  const rej = await fetch(base + '/api/retro/findings/bulk', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ ids: ['rf_r1'], approve: false }) }).then((x) => x.json());
  assert(rej.results[0].ok && rej.results[0].status === 'rejected' && !diskOf(AGENT).includes('## Nope'), 'reject all rejects and writes nothing', rej);
  const { member } = aos.team.invite({ email: 'member@example.com', role: 'member' });
  const mc = `aos_sid=${aos.team.createSession(member.id)}`;
  const [d1, d2] = await Promise.all([
    fetch(base + '/api/retro/pending', { headers: { cookie: mc } }),
    fetch(base + '/api/retro/findings/bulk', { method: 'POST', headers: { cookie: mc, 'content-type': 'application/json' }, body: JSON.stringify({ ids: ['rf_r1'], approve: true }) }),
  ]);
  assert(d1.status === 403 && d2.status === 403, 'a member can neither list nor decide them', [d1.status, d2.status]);

  console.log('\n\x1b[1m5) while retros are on, a mid-run self-edit is queued\x1b[0m');
  aos.settings.setRetroConfig({ enabled: true });
  const work = tm.createSession(AGENT, 'normal work', 'task');
  const workSecret = db.prepare('SELECT secret FROM term_sessions WHERE id = ?').get(work.id).secret;
  const selfEdit = (body) => fetch(base + '/api/agents/update', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-aos-secret': workSecret }, body: JSON.stringify({ session: work.id, ...body }),
  }).then((x) => x.json());
  const promptNow = diskOf(AGENT);
  const q = await selfEdit({ claudeMdAppend: '## Lesson\n\nAlways double-check the customer email.' });
  assert(q.ok && q.outcome === 'queued' && diskOf(AGENT) === promptNow, 'a CLAUDE.md self-edit is QUEUED and the prompt is unchanged', q);
  const mixed = await selfEdit({ description: 'Drafts support replies', claudeMdAppend: '## Another\n\nnote' });
  assert(mixed.ok && mixed.outcome === 'applied' && /QUEUED/.test(mixed.message) && diskOf(AGENT) === promptNow, 'other fields still apply now; the prompt part is queued', mixed);
  assert(aos.agents.get(AGENT).description === 'Drafts support replies', 'the description did change');
  const notes = db.prepare("SELECT COUNT(*) AS n FROM retro_notes WHERE agent = ? AND status = 'pending'").get(AGENT).n;
  assert(notes === 2, 'both notes wait for the retro', notes);
  const notePack = buildPack(aos, AGENT, now, Date.now() + 1);
  assert(notePack.notes.length === 2 && /double-check the customer email/.test(notePack.notes[0].summary) && skipReason(notePack) === null, 'queued notes are in the next pack, and alone make it worth a run', notePack.notes);
  aos.settings.setRetroConfig({ enabled: false });
  const off = await selfEdit({ claudeMdAppend: '## Direct\n\nnow' });
  assert(off.ok && off.outcome === 'applied' && diskOf(AGENT).includes('## Direct'), 'with retros off, self-edits apply exactly as before', off);

  console.log('\n\x1b[1m6) recurrence: did the cited failure come back?\x1b[0m');
  let f = listFindings(aos, AGENT).find((x) => x.id === first.id);
  assert(f.recurrence && f.recurrence.verdict === 'too-early', 'just applied, nothing since: too-early', f.recurrence);
  // Backdate the decision a minute so a run 'after' it can sit safely in the past (outcomes exclude the future).
  db.prepare('UPDATE retro_findings SET decided_at = decided_at - 60000 WHERE id = ?').run(first.id);
  run(AGENT, 'down', Date.now() - 30_000, 'Draft reply to #4499');
  f = listFindings(aos, AGENT).find((x) => x.id === first.id);
  assert(f.recurrence.verdict === 'ongoing' && f.recurrence.recurrences === 1, 'the same failure basis after it was applied: ongoing', f.recurrence);
  const nextPack = buildPack(aos, AGENT, now, Date.now() + 120_000);
  assert(nextPack.triggers.some((t) => /did not hold/.test(t)), 'and the next retro is told its fix did not hold', nextPack.triggers);
  assert(f.recurrence.runs && f.recurrence.runs.length === 1, 'and is shown which run recurred, to open before rewriting', f.recurrence);
  assert(/DID NOT HOLD: 1 failure of the same kind .*ses_synthetic/.test(buildTask(nextPack, 'today')), 'the pack names that run', '');

  console.log('\n\x1b[1m7) a partial run is not a failure coming back\x1b[0m');
  // Live, week one: an agent told to "wait for the human's go before merging" ends many runs `partial` by
  // design. Counted as recurrence, every fix it had read DID NOT HOLD and its retros rewrote the same text.
  const PARTIAL = mk('pr-shipper', '# PR shipper\n\nOpen the PR, then wait for the go.\n');
  const reported = (outcome, at) => { const id = run(PARTIAL, null, at); db.prepare('UPDATE term_sessions SET outcome = ? WHERE id = ?').run(outcome, id); return id; };
  const decidedAt = Date.now() - 10 * 60_000;
  for (let i = 0; i < 4; i++) reported('partial', decidedAt + (i + 1) * 60_000);
  const fixedRun = reported('blocked', decidedAt - 60 * 60_000);
  const sig = { bases: ['reported'], caps: [], fixes: [fixedRun] };
  let rec = recurrence(aos, PARTIAL, [{ id: 'f1', decidedAt, signature: sig }]).get('f1');
  assert(rec.verdict === 'resolved' && rec.recurrences === 0 && rec.after === 4, '4 partial runs since: held, not "came back 4×"', rec);
  const failedRun = reported('blocked', decidedAt + 6 * 60_000);
  rec = recurrence(aos, PARTIAL, [{ id: 'f1', decidedAt, signature: sig }]).get('f1');
  assert(rec.verdict === 'ongoing' && rec.recurrences === 1 && rec.runs[0] === failedRun, 'a reported failure with the same basis still counts', rec);
  rec = recurrence(aos, PARTIAL, [{ id: 'f2', decidedAt, signature: { bases: [], caps: [], fixes: [] } }]).get('f2');
  assert(rec.verdict === 'untracked', 'a finding that cited no failure (a prune) gets no verdict', rec);
  // Filed before `fixes` existed, a finding never said what it fixed; guessing from its evidence produced
  // only false alarms live, so it is untracked.
  rec = recurrence(aos, PARTIAL, [{ id: 'f3', decidedAt, signature: { bases: ['reported'], caps: ['shell.exec'] } }]).get('f3');
  assert(rec.verdict === 'untracked', 'a finding with no `fixes` (filed before it existed) is untracked', rec);

  console.log('\n\x1b[1m8) a denial recurs only under the same rule\x1b[0m');
  const citedDenied = reported('success', decidedAt - 30 * 60_000);
  deny(citedDenied, 'shell.exec', 'any action: destructive');
  const otherRule = reported('success', decidedAt + 7 * 60_000);
  deny(otherRule, 'shell.exec', 'Agentric: /Users/x/home/runtime-accounts is a protected path');
  const capsOnly = { bases: [], caps: ['shell.exec'], fixes: [citedDenied] };
  rec = recurrence(aos, PARTIAL, [{ id: 'f4', decidedAt, signature: capsOnly }]).get('f4');
  assert(rec.verdict !== 'ongoing', 'a shell.exec denial under a DIFFERENT rule is not the cited one coming back', rec);
  const sameRule = reported('success', decidedAt + 8 * 60_000);
  deny(sameRule, 'shell.exec', 'any action: destructive');
  rec = recurrence(aos, PARTIAL, [{ id: 'f4', decidedAt, signature: capsOnly }]).get('f4');
  assert(rec.verdict === 'ongoing' && rec.recurrences === 1 && rec.runs[0] === sameRule, 'the same rule denying again is', rec);
  const p2 = buildPack(aos, PARTIAL, decidedAt - 2 * H, Date.now() + 1);
  assert(p2.denials.length === 2 && p2.denials.every((d) => d.capability === 'shell.exec' && d.reason), 'the pack lists denials per rule, with the reason', p2.denials);
  assert(/protected path/.test(buildTask(p2, 'today')) && !/\/Users\/x/.test(buildTask(p2, 'today')), 'reasons are shown with paths blanked', '');

  console.log('\n\x1b[1m9) blockers: what only a person can fix\x1b[0m');
  const BLOCKED = mk('blocked-bot', '# Blocked\n\nRefund customers through Stripe.\n');
  const t9 = Date.now();
  const costRun = (title, at, cost, convo) => {
    const id = run(BLOCKED, 'down', at, title);
    db.prepare('UPDATE term_sessions SET cost_usd = ?, claude_session_id = COALESCE(?, claude_session_id) WHERE id = ?').run(cost, convo ?? null, id);
    return id;
  };
  const s1 = costRun('Refund #1', t9 - 5 * H, 1.5, 'convo-shared');
  const s2 = costRun('Refund #1 (resumed)', t9 - 4 * H, 2.5, 'convo-shared');
  const s3 = costRun('Refund #2', t9 - 3 * H, 1.0);
  const bStart = autos.retro.runFor(BLOCKED, { now: t9, since: t9 - 24 * H });
  assert(bStart.spawned, 'a blocked agent gets its retro', bStart.reason);
  assert(/retro_block/.test(buildTask(bStart.pack, 'today')) && /only a person can fix/.test(buildTask(bStart.pack, 'today')), 'the brief asks for blockers');
  const bSecret = db.prepare('SELECT secret FROM term_sessions WHERE id = ?').get(bStart.sessionId).secret;
  const block = (body, session = bStart.sessionId, sec = bSecret) => fetch(base + '/api/agent/retro/block', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-aos-secret': sec }, body: JSON.stringify({ session, ...body }),
  }).then((x) => x.json());
  const stripe = { title: 'No Stripe access for refunds', kind: 'access', what: 'Every refund run stops at the Stripe call: the connection is missing.', ask: 'Connect Stripe for the support account in Connections.', evidence: [s1, s2, s3] };
  r = await block({ ...stripe, evidence: [bad1] });
  assert(!r.ok && /not runs from this retro/.test(r.error), 'a blocker must cite its own retro\'s runs', r);
  r = await block({ ...stripe, kind: 'vibes' });
  assert(!r.ok && /kind must be one of/.test(r.error), 'an unknown kind is refused', r);
  r = await block({ ...stripe, ask: '' });
  assert(!r.ok && /ask is required/.test(r.error), 'the concrete ask is required', r);
  r = await block(stripe, started.sessionId, secret);
  assert(!r.ok && /another agent|not runs/.test(r.error), "another agent's retro cannot file it", r);
  const b1 = await block(stripe);
  assert(b1.ok && b1.id.startsWith('rbk_') && /3 runs, \$3\.50/.test(b1.message), 'filed and priced by the server: a resumed conversation counts once, at its highest cost', b1);
  assert(diskOf(BLOCKED).includes('Refund customers'), 'filing a blocker changes nothing about the agent');
  r = await block({ ...stripe, title: 'no stripe access, for refunds!' });
  assert(!r.ok && r.error.includes(`updates: "${b1.id}"`), 'the same blocker again is refused with the updates hint', r);
  const others = [];
  for (const t of ['Slack bot not in #support', 'Refund policy page is out of date']) others.push(await block({ ...stripe, title: t, kind: 'config' }));
  assert(others.every((x) => x.ok), 'up to 3 new blockers per retro', others);
  r = await block({ ...stripe, title: 'A fourth one', kind: 'other' });
  assert(!r.ok && /at most 3/.test(r.error), 'a fourth new blocker is refused', r);
  r = await block({ updates: b1.id, evidence: [s3], what: 'Still no Stripe: two more refunds stalled.' });
  assert(r.ok && /Updated/.test(r.message), 'updates adds runs to an open blocker (not counted as new)', r);
  const bCard = db.prepare("SELECT title, status, args FROM messages WHERE type = 'retro.findings' AND title LIKE 'blocked-bot%'").get();
  assert(bCard && /blocked on 3 things only a person can fix/.test(bCard.title) && bCard.status === 'open' && JSON.parse(bCard.args).blockers === 3, "the retro's card counts its blockers", bCard);
  let bp = buildPack(aos, BLOCKED, t9 - 24 * H, t9 + 1);
  assert(bp.blockers.filter((b) => b.status === 'open').length === 3 && buildTask(bp, 'today').includes(b1.id), 'the next pack lists open blockers by id');
  assert(skipReason(bp) === null || !/await review/.test(skipReason(bp) || ''), 'open blockers do not count toward the review backpressure');
  const { listBlockers, rankBlockers } = require(path.join(ROOT, 'dist/edge/retro.js'));
  const lb = listBlockers(aos, { agent: BLOCKED, status: 'open' });
  const stripeRow = lb.find((b) => b.id === b1.id);
  assert(stripeRow.runs === 3 && stripeRow.costUsd === 3.5, 'cost: one conversation resumed twice counts once at its max ($2.50) + $1.00', stripeRow);
  const ranked = rankBlockers([{ ...stripeRow, kind: 'access', costUsd: 9 }, { ...stripeRow, id: 'sec', kind: 'security', costUsd: 0 }]);
  assert(ranked[0].id === 'sec', 'security ranks first whatever it cost', ranked.map((b) => b.id));

  // A person closes them.
  const sec = (k) => db.prepare('SELECT * FROM retro_blockers WHERE id = ?').get(k);
  const listed = await fetch(base + '/api/retro/blockers?status=open', { headers: { cookie } }).then((x) => x.json());
  assert(listed.blockers?.length === 3 && listed.blockers.every((b) => b.agent === BLOCKED && b.status === 'open'), 'GET /api/retro/blockers lists the open ones', listed);
  const fx = await fetch(base + `/api/retro/blockers/${b1.id}/fixed`, { method: 'POST', headers: { cookie } }).then((x) => x.json());
  assert(fx.ok && sec(b1.id).status === 'fixed' && sec(b1.id).decided_by === owner.email, 'a person marks it fixed', fx);
  const cnt = await fetch(base + '/api/retro/pending/counts', { headers: { cookie } }).then((x) => x.json());
  assert(cnt.blockers?.[BLOCKED] === 2, 'the agents-list counts carry open blockers', cnt);
  let d;
  d = autos.retro.decideBlocker(others[0].id, 'dismissed', 'owner@example.com', 'the bot is in #support-team on purpose');
  assert(d.ok && sec(others[0].id).note.includes('on purpose'), 'or dismisses it, with a note', d);
  d = autos.retro.decideBlocker(b1.id, 'dismissed', owner.email);
  assert(!d.ok && /already fixed/.test(d.error), 'only an open blocker is decided', d);
  const bw = await fetch(base + '/api/agent/retro/withdraw', { method: 'POST', headers: { 'content-type': 'application/json', 'x-aos-secret': bSecret }, body: JSON.stringify({ session: bStart.sessionId, id: others[1].id, reason: 'The page was updated this morning.' }) }).then((x) => x.json());
  assert(bw.ok && sec(others[1].id).status === 'withdrawn', 'retro_withdraw withdraws an open blocker', bw);

  // The next retro: a dismissed one cannot be re-filed; a fixed one that is back reopens as "came back".
  db.prepare("UPDATE term_sessions SET status = 'done' WHERE id = ?").run(bStart.sessionId);
  const t10 = t9 + 2 * H;
  const s4 = costRun('Refund #3', t10 - 30 * 60_000, 0.8);
  const bStart2 = autos.retro.runFor(BLOCKED, { now: t10, force: true });
  assert(bStart2.spawned, 'the next retro runs', bStart2.reason);
  bp = bStart2.pack;
  const brief2 = buildTask(bp, 'tomorrow');
  assert(brief2.includes('Blockers a person closed recently') && brief2.includes('on purpose'), 'and is shown what a person closed, with their note');
  const bSecret2 = db.prepare('SELECT secret FROM term_sessions WHERE id = ?').get(bStart2.sessionId).secret;
  const block2 = (body) => block(body, bStart2.sessionId, bSecret2);
  r = await block2({ ...stripe, title: 'Slack bot not in #support', kind: 'config', evidence: [s4] });
  assert(!r.ok && /dismissed/.test(r.error) && /on purpose/.test(r.error), 're-filing a dismissed blocker is refused, quoting the person', r);
  r = await block2({ updates: others[0].id, evidence: [s4] });
  assert(!r.ok && /dismissed/.test(r.error), 'and so is updating it', r);
  r = await block2({ updates: b1.id, evidence: [s1] });
  assert(!r.ok && /cite the runs from this window/.test(r.error), 'reopening a fixed blocker needs NEW runs', r);
  r = await block2({ updates: b1.id, evidence: [s4] });
  const back = sec(b1.id);
  assert(r.ok && back.status === 'open' && back.reopened === 1 && back.note.includes(`came back after ${owner.email} marked it fixed`), 'a fixed blocker that is back reopens as "came back"', { r, back });
  const card2 = db.prepare("SELECT title FROM messages WHERE type = 'retro.findings' AND title LIKE 'blocked-bot%' ORDER BY created_at DESC LIMIT 1").get();
  assert(/blocked on 1 thing/.test(card2.title), "the reopened blocker is on today's card", card2);
  assert(db.prepare("SELECT COUNT(*) n FROM audit_events WHERE type IN ('retro.blocker.filed','retro.blocker.updated','retro.blocker.fixed','retro.blocker.dismissed','retro.blocker.withdrawn','retro.blocker.reopened')").get().n === 8, 'every step is audited');

  server.close();
  try { registry.stopAll?.(); } catch { /* best effort */ }
  console.log(`\n${fail ? '\x1b[31m' : '\x1b[32m'}${pass} passed, ${fail} failed\x1b[0m`);
  cleanup();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); cleanup(); process.exit(1); });
