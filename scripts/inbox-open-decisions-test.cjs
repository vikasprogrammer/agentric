#!/usr/bin/env node
/* The inbox feed keeps every OPEN DECISION, however many newer cards the tenant has written.
 *
 * The bug: `listMessages` took the newest 500 cards of the whole tenant and only then filtered to the
 * viewer, so on a tenant writing 300+ cards a day a pending approval left the Inbox, the bell and the
 * Decisions digest in under two days. Isolated home; pure over the DB (no tmux, no claude). */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-open-decisions-test-'));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';
delete process.env.AGENT_OS_SECRET_KEY;

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d ? ' — ' + d : ''}`));

const { loadAgentOS } = require(path.join(ROOT, 'dist/kernel.js'));
const { TerminalManager } = require(path.join(ROOT, 'dist/terminal.js'));
const { decisionsFor } = require(path.join(ROOT, 'dist/edge/decisions.js'));
const { REVIEW_KINDS, OPEN_DECISION_IDS_SQL } = require(path.join(ROOT, 'dist/state/open-decisions.js'));

const aos = loadAgentOS();
const tm = new TerminalManager(aos, 'http://127.0.0.1:0', path.join(HOME, 'tmux.sock'));
const db = aos.db;
const mk = (email, role) => {
  const { member } = aos.team.invite({ email, role });
  db.prepare("UPDATE members SET status='active' WHERE id=?").run(member.id);
  return aos.team.getMember(member.id);
};
const owner = mk('owner@testco.dev', 'owner');
const kriti = mk('kriti@testco.dev', 'member');
const dan = mk('dan@testco.dev', 'member');

const DAY = 86400000, T = Date.now() - 5 * DAY;
const msg = (id, type, o = {}) => db.prepare(
  'INSERT INTO messages (id,type,session_id,agent,title,body,status,approval_id,question_id,args,level,audience_kind,audience_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
).run(id, type, o.session ?? 'system:x', 'bot', id, '', o.status ?? 'open', o.approval ?? null, o.question ?? null,
  o.args ? JSON.stringify(o.args) : null, o.level ?? null, o.ak ?? 'member', o.ai ?? kriti.id, o.at ?? T);
const approval = (id, status) => db.prepare(
  "INSERT INTO approvals (id,run_id,tenant,capability,args,level,reason,status,created_at) VALUES (?,'r','testco','x','{}','head','why',?,?)").run(id, status, T);
const question = (id, status) => db.prepare(
  "INSERT INTO questions (id,run_id,tenant,agent,prompt,status,created_at) VALUES (?,'r','testco','bot','?',?,?)").run(id, status, T);

approval('ap1', 'pending'); msg('m-ap', 'approval', { status: 'pending', approval: 'ap1', level: 'head', ak: 'approvers', ai: 'head' });
// Resolved, but the card's own status column was never updated: the approvals row is what counts.
approval('ap2', 'approved'); msg('m-ap-done', 'approval', { status: 'pending', approval: 'ap2', level: 'head', ak: 'approvers', ai: 'head' });
question('q1', 'pending'); msg('m-q', 'question', { status: 'pending', question: 'q1' });
question('q2', 'answered'); msg('m-q-done', 'question', { status: 'pending', question: 'q2' });
const task = (title, status) => {
  const t = aos.tasks.create({ tenant: 'testco', title, createdBy: owner.id });
  db.prepare('UPDATE tasks SET status=? WHERE id=?').run(status, t.id);
  return t.id;
};
const tb = task('stuck', 'blocked'), td = task('moved on', 'doing');
msg('m-blocked', 'task', { session: `task:${tb}`, args: { taskId: tb, event: 'blocked' } });
// Waiting on another agent or on something outside (a date, a build): nothing for a person to decide.
const machineWaits = ['external', 'agent'].map((on) => {
  const id = task(`waits on ${on}`, 'blocked');
  db.prepare('UPDATE tasks SET blocked_on=? WHERE id=?').run(on, id);
  msg(`m-wait-${on}`, 'task', { session: `task:${id}`, args: { taskId: id, event: 'blocked' } });
  return `m-wait-${on}`;
});
const th = task('needs her', 'blocked');
db.prepare("UPDATE tasks SET blocked_on='human' WHERE id=?").run(th);
msg('m-blocked-human', 'task', { session: `task:${th}`, args: { taskId: th, event: 'blocked' } });
msg('m-assigned', 'task', { session: `task:${tb}`, args: { taskId: tb, event: 'assigned' } });
msg('m-unblocked', 'task', { session: `task:${td}`, args: { taskId: td, event: 'blocked' } });
const tp = task('proposed', 'proposed');
msg('m-proposed', 'task.proposed', { args: { tasks: [{ id: tp, title: 'proposed' }] } });
msg('m-review', 'skill.request', { ak: 'admins', ai: null });
msg('m-retro', 'retro.findings', { ak: 'admins', ai: null });
msg('m-review-done', 'skill.request', { ak: 'admins', ai: null, status: 'approved' });
msg('m-idle', 'notification', {});
msg('m-old-update', 'update', {});

const ids = (v, scope) => new Set(tm.listMessages(v, scope).map((m) => m.id));
const has = (v, want, scope) => { const got = ids(v, scope); return want.filter((i) => !got.has(i)); };

console.log('\nbefore the window fills, everything is in the feed');
assert(tm.listMessages(kriti).length === 11, 'every card addressed to her is listed once', String(tm.listMessages(kriti).length));
assert(machineWaits.every((i) => tm.listMessages(kriti).find((m) => m.id === i)?.needsYou === undefined), 'a task waiting on an agent or a date is listed, but not as needing her');

db.exec('BEGIN');
for (let i = 0; i < 600; i++) msg(`n${i}`, 'update', { ai: dan.id, at: T + DAY + i });
db.exec('COMMIT');

console.log('\n600 newer cards for someone else');
const HERS = ['m-q', 'm-blocked', 'm-blocked-human', 'm-proposed'], OWNERS = ['m-ap', 'm-review', 'm-retro'];
assert(!has(kriti, HERS).length, 'her open decisions are still listed', has(kriti, HERS).join());
assert(!has(owner, OWNERS).length, "the owner's are too", has(owner, OWNERS).join());
assert(!has(owner, [...HERS, ...OWNERS], 'all').length, 'and all of them in the oversight view');
const gone = [...machineWaits, 'm-ap-done', 'm-q-done', 'm-assigned', 'm-unblocked', 'm-review-done', 'm-idle', 'm-old-update'];
const all = ids(owner, 'all');
assert(!gone.some((i) => all.has(i)), 'resolved cards and plain activity age out', gone.filter((i) => all.has(i)).join());
assert(![...HERS, ...OWNERS].some((i) => ids(dan).has(i) || ids(dan, 'all').has(i)), 'nobody sees a decision that is not theirs');
assert(!OWNERS.some((i) => ids(kriti, 'all').has(i)), 'nor does a member see the admin ones');
const list = tm.listMessages(owner, 'all');
assert(list.every((m, i) => !i || list[i - 1].createdAt >= m.createdAt) && new Set(list.map((m) => m.id)).size === list.length, 'newest first, no duplicates');
assert(list.find((m) => m.id === 'm-blocked')?.args.taskStatus === 'blocked', 'an old blocked card is hydrated like a new one');

console.log('\nthe Decisions digest reads the same list');
const kinds = (v) => decisionsFor(tm, v).map((d) => d.kind).sort().join();
assert(kinds(kriti) === 'blocked,blocked,proposed,question', 'hers', kinds(kriti));
assert(kinds(owner) === 'approval,review,review', "the owner's, retro suggestions included", kinds(owner));

console.log('\ndismissing');
tm.dismissAllMessages(kriti); tm.dismissAllMessages(owner);
assert(!has(kriti, HERS).length && !has(owner, OWNERS).length, '"dismiss all" leaves open decisions in place');
assert(tm.dismissMessage('m-review', owner) === 'ok' && !ids(owner).has('m-review'), 'one dismissed on purpose stays gone');

console.log('\none "needs you" flag, set by the server for the person looking');
const sess = (id, status, runAs) => db.prepare("INSERT INTO term_sessions (id,agent,title,task,tmux,status,headless,secret,spawned_by,run_as,created_at,updated_at) VALUES (?,'bot','run','run',?,?,0,?,?,?,?,?)")
  .run(id, `aos-${id}`, status, `s-${id}`, runAs.id, runAs.id, Date.now(), Date.now());
const NOW = Date.now();
sess('ses_k', 'stopped', kriti);
approval('ap3', 'pending'); msg('n-ap', 'approval', { session: 'ses_k', status: 'pending', approval: 'ap3', level: 'head', ak: 'approvers', ai: 'head', at: NOW });
msg('n-alert', 'notification', { session: 'system:update', ak: 'admins', ai: null, at: NOW });
const find = (v, id) => tm.listMessages(v).find((m) => m.id === id);
assert(find(owner, 'n-ap')?.needsYou === 'approval', 'an approval needs whoever can clear it');
assert(find(kriti, 'n-ap') && !find(kriti, 'n-ap').needsYou, 'the member whose run raised it sees it, uncounted');
assert(!find(owner, 'n-alert').needsYou && !find(owner, 'n-alert').waiting, 'an alert is neither a decision nor a waiting session');
assert(tm.listMessages(kriti).filter((m) => m.needsYou).length === decisionsFor(tm, kriti).length, 'the digest lists exactly the flagged cards');

console.log('\nwaiting cards end with their session');
sess('ses_run', 'running', kriti); sess('ses_done', 'done', kriti);
tm.notify('ses_run', 'bot', 'idle_prompt', 'hello'); tm.notify('ses_done', 'bot', 'idle_prompt', 'hello');
const waits = () => tm.listMessages(kriti).filter((m) => m.waiting).map((m) => m.sessionId).sort().join();
assert(waits() === 'ses_run', 'a live session waits; one that already reported does not', waits());
tm.notify('ses_done', 'bot', 'permission_prompt', 'may I?');
assert(waits() === 'ses_done,ses_run', 'though a permission prompt always shows', waits());
msg('w-dead', 'notification', { session: 'ses_k', at: NOW }); db.prepare("UPDATE messages SET title='Waiting — bot' WHERE id='w-dead'").run();
tm.sweepStaleWaiting(new Set(['aos-ses_run', 'aos-ses_done']));
assert(waits() === 'ses_done,ses_run', 'the sweep drops the card of a stopped session only', waits());
tm.sweepStaleWaiting(null);
assert(waits() === 'ses_done,ses_run', 'unknown liveness removes nothing');
tm.sweepStaleWaiting(new Set(['aos-ses_run']));
assert(waits() === 'ses_run' && !!find(owner, 'n-alert'), 'a done session whose pane is gone loses its card; alerts stay', waits());

console.log('\nthe definition and its query');
const web = fs.readFileSync(path.join(ROOT, 'web/src/App.tsx'), 'utf8');
const block = web.slice(web.indexOf('const REVIEW_KINDS'), web.indexOf('\n}\n', web.indexOf('const REVIEW_KINDS')));
const consoleKinds = [...block.matchAll(/^ {2}'([\w.]+)':/gm)].map((m) => m[1]).sort().join();
assert(consoleKinds === [...REVIEW_KINDS].sort().join(), "the console's review kinds match the server's", consoleKinds);
const plan = db.prepare(`EXPLAIN QUERY PLAN ${OPEN_DECISION_IDS_SQL}`).all().map((r) => r.detail);
assert(!plan.some((d) => /^SCAN [mt]\b/.test(d)), 'no arm scans the whole messages or tasks table', plan.join(' | '));
assert(['approval', 'question', 'session'].every((k) => plan.some((d) => d.includes(`idx_messages_${k} (`))), 'pending items look their cards up, not the reverse', plan.join(' | '));

console.log(`\n${fail ? '\x1b[31m' : '\x1b[32m'}${pass} passed, ${fail} failed\x1b[0m`);
try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
process.exit(fail ? 1 : 0);
