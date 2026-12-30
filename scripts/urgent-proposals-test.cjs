#!/usr/bin/env node
/* Urgent proposed tasks nobody has decided (src/edge/urgent-proposals.ts): who is told, when, how often, and
 * that board cleanup never archives one the workspace owners have not been told about.
 * Isolated home; no tmux, no claude, no network. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-urgent-test-'));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';
delete process.env.AGENT_OS_SECRET_KEY;

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d ? ' — ' + d : ''}`));
const { TenantRegistry } = require(path.join(ROOT, 'dist/tenant-registry.js'));
const { sweepUrgentProposals } = require(path.join(ROOT, 'dist/edge/urgent-proposals.js'));
const { planTaskHygiene } = require(path.join(ROOT, 'dist/edge/task-hygiene.js'));
const registry = new TenantRegistry(ROOT, 0);
registry.bootAll();
const { os: aos, tm } = registry.get('testco');
const H = 3_600_000, T0 = Date.now();

const mkMember = (email, role) => {
  const { member } = aos.team.invite({ email, role });
  aos.db.prepare("UPDATE members SET status='active' WHERE id=?").run(member.id);
  return aos.team.getMember(member.id);
};
const owner = mkMember('owner@testco.dev', 'owner');
const ana = mkMember('ana@testco.dev', 'member');
const gone = mkMember('gone@testco.dev', 'member');
aos.db.prepare("UPDATE members SET status='invited' WHERE id=?").run(gone.id);

let pushes = [];
tm.setReviewNotifier((n) => pushes.push(n));
const mk = (title, priority, who, at = T0) => {
  const t = aos.tasks.create({ tenant: aos.tenant, title, body: '', createdBy: 'agent:engineer', status: 'proposed', priority, owner: who });
  aos.db.prepare('UPDATE tasks SET created_at = ?, updated_at = ? WHERE id = ?').run(at, at, t.id);
  return t.id;
};
const sweep = (h) => { pushes = []; return sweepUrgentProposals(aos, tm, T0 + h * H); };
const card = () => aos.db.prepare("SELECT * FROM messages WHERE session_id = 'system:urgent-proposals' AND status = 'open'").all();
const decide = (id, status) => aos.db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, id);

console.log('\n\x1b[1mUrgent proposals\x1b[0m');
const p0 = mk('Block the exposed upload hole', 0, ana.id);
const p1 = mk('Merge the retention fix', 1, ana.id);
const p2 = mk('Tidy the runbook', 2, ana.id);

sweep(1);
assert(pushes.length === 0, 'nothing in the first hour');
sweep(3);
assert(pushes.length === 1 && pushes[0].audience.id === ana.id && pushes[0].summary.includes('exposed upload') && !pushes[0].summary.includes('retention'), 'an urgent one reaches the responsible person after 2 hours; a high one is not due yet', JSON.stringify(pushes));
sweep(4);
assert(pushes.length === 0, '…once, not every hour');
sweep(25);
assert(pushes.some((p) => p.audience.kind === 'approvers' && p.audience.level === 'owner' && p.summary.includes('exposed upload')), 'still undecided after a day, the owners hear of it', JSON.stringify(pushes));
assert(pushes.some((p) => p.audience.id === ana.id && p.summary.includes('retention') && !p.summary.includes('exposed upload')), 'the high one reaches the person after a day', JSON.stringify(pushes));
assert(card().length === 1, 'the owners have one card');
sweep(73);
assert(pushes.length === 1 && card().length === 1 && card()[0].title.startsWith('2 urgent'), 'the high one joins that card after three days, and it is still one card', JSON.stringify(card().map((c) => c.title)));
assert(!card()[0].body.includes('runbook'), 'an ordinary proposal is never pushed');

const seenBy = (m) => tm.listMessages(m, 'mine').some((x) => x.sessionId === 'system:urgent-proposals');
assert(seenBy(owner) && !seenBy(ana), 'only owners see the card');

decide(p0, 'todo');
sweep(74);
assert(pushes.length === 0 && card().length === 1 && !card()[0].body.includes('exposed upload') && card()[0].body.includes('retention'), 'a decided one leaves the card quietly');
decide(p1, 'cancelled');
sweep(75);
assert(card().length === 0, 'nothing left, the card closes');

console.log('\n\x1b[1mNobody responsible, and batching\x1b[0m');
const base = 100;
mk('No owner', 0, undefined, T0 + base * H);
mk('Owner never joined', 1, gone.id, T0 + base * H);
sweep(base + 3);
assert(pushes.length === 1 && pushes[0].audience.kind === 'approvers' && pushes[0].summary.includes('No owner'), 'with nobody responsible the owners are told at the earlier time', JSON.stringify(pushes));
const a = mk('High A', 1, ana.id, T0 + base * H), b = mk('High B', 1, ana.id, T0 + (base + 5) * H);
sweep(base + 25);
assert(pushes.filter((p) => p.audience.id === ana.id).length === 1, 'High A goes out');
sweep(base + 30);
assert(!pushes.some((p) => p.audience.id === ana.id), 'High B waits for the next batch instead of a second DM 5 hours later');
sweep(base + 38);
assert(pushes.some((p) => p.audience.id === ana.id && p.summary.includes('High B') && !p.summary.includes('High A')), '…and goes in it');

console.log('\n\x1b[1mBoard cleanup\x1b[0m');
const D = 24 * H;
const silent = mk('Urgent, owners never told', 1, ana.id, T0 - 40 * D);
const plain = mk('Ordinary and old', 2, ana.id, T0 - 40 * D);
const archived = (at) => planTaskHygiene(aos, at).archive.map((i) => i.id);
assert(!archived(T0).includes(silent) && archived(T0).includes(plain), 'an urgent proposal is not archived on silence alone; an ordinary one still is');
sweepUrgentProposals(aos, tm, T0 + 200 * H);
assert(!archived(T0 + 200 * H + 13 * D).includes(silent), 'nor within 14 days of the owners being told');
assert(archived(T0 + 200 * H + 14 * D).includes(silent), 'it is after that');
void a; void b; void p2;

console.log(`\n${fail ? '\x1b[31m' : '\x1b[32m'}${pass} passed, ${fail} failed\x1b[0m`);
fs.rmSync(HOME, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
