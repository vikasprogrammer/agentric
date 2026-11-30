#!/usr/bin/env node
/* Auto-archive test — finished sessions leave the Sessions list by AGE, on their own.
 *
 * The manual declutter tile only helps a tenant whose owner clicks it. One that never did reached 12,753
 * listed sessions, and every list the console builds scales with that number. This pins the standing
 * rule (`autoArchiveSessions`, src/edge/session-tidy.ts): clean `done` after N days of no activity,
 * stopped/crashed after 3×N, and never a running run, one waiting on a person, or a conversation's
 * current session. Isolated home; no tmux. */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-autoarchive-test-'));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';
delete process.env.AGENT_OS_SECRET_KEY;

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d ? ' — ' + d : ''}`));

const { loadAgentOS } = require(path.join(ROOT, 'dist/kernel.js'));
const { TerminalManager } = require(path.join(ROOT, 'dist/terminal.js'));
const { autoArchiveSessions, FAILED_ARCHIVE_FACTOR } = require(path.join(ROOT, 'dist/edge/session-tidy.js'));

const aos = loadAgentOS();
const tm = new TerminalManager(aos, 'http://127.0.0.1:0', path.join(HOME, 'tmux.sock'));
const db = aos.db;
const DAY = 86_400_000;
const NOW = Date.now();
let n = 0;
const mk = (status, ageDays, o = {}) => {
  const id = 'as_' + (++n);
  const at = NOW - ageDays * DAY;
  db.prepare('INSERT INTO term_sessions (id,agent,title,task,tmux,status,headless,spawned_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(id, 'helper', 't', 'x', 'aos-' + id, status, 1, 'm_alice', o.createdAt ?? at, o.updatedAt === null ? null : (o.updatedAt ?? at));
  return id;
};
const archived = (id) => db.prepare('SELECT archived_at a FROM term_sessions WHERE id = ?').get(id).a != null;

console.log('\n\x1b[1m1) the setting\x1b[0m');
assert(aos.settings.sessionArchiveAfterDays() === 30, 'unset → 30 days');
assert(aos.settings.setSessionArchiveAfterDays(3) === 7 && aos.settings.setSessionArchiveAfterDays(9999) === 365, 'clamped to 7–365');
assert(aos.settings.setSessionArchiveAfterDays(0) === 0, '0 turns it off');
assert(aos.settings.setSessionArchiveAfterDays(30) === 30, 'and back');

console.log('\n\x1b[1m2) what is archived, and what never is\x1b[0m');
const oldDone = mk('done', 40), newDone = mk('done', 10);
const oldStopped = mk('stopped', 40), veryOldStopped = mk('stopped', 100), veryOldCrashed = mk('crashed', 95);
const oldRunning = mk('running', 200);
const touched = mk('done', 0, { createdAt: NOW - 300 * DAY });          // created long ago, used today
const noUpdated = mk('done', 50, { updatedAt: null });                   // falls back to created_at
const asking = mk('done', 60), approving = mk('done', 60);
db.prepare("INSERT INTO questions (id, run_id, tenant, agent, prompt, status, created_at) VALUES ('q1', ?, 'testco', 'helper', 'well?', 'pending', ?)").run(asking, NOW);
db.prepare("INSERT INTO approvals (id, run_id, tenant, level, capability, args, reason, status, created_at) VALUES ('a1', ?, 'testco', 'head', 'shell.exec', '{}', 'r', 'pending', ?)").run(approving, NOW);
const dmLane = mk('done', 90), roomLane = mk('done', 90);
const room = aos.chatRooms.ensureDm('m_alice', 'helper');
db.prepare('UPDATE chat_rooms SET session_id = ? WHERE id = ?').run(dmLane, room.id);
db.prepare("INSERT INTO chat_participants (room_id, kind, id, session_id, added_at) VALUES (?, 'agent', 'helper', ?, ?)").run(room.id, roomLane, NOW);

assert(autoArchiveSessions(aos, tm, 0, NOW).archived === 0 && !archived(oldDone), 'off (0 days) archives nothing');
const r = autoArchiveSessions(aos, tm, 30, NOW);
assert(archived(oldDone) && archived(noUpdated), 'a cleanly finished session past the limit is archived');
assert(!archived(newDone), 'a recent one is not');
assert(!archived(touched), 'age counts from the LAST activity, not creation');
assert(FAILED_ARCHIVE_FACTOR === 3 && !archived(oldStopped) && archived(veryOldStopped) && archived(veryOldCrashed), 'a stopped or crashed run stays three times as long, then goes too');
assert(!archived(oldRunning), 'a running session is never archived, however old');
assert(!archived(asking) && !archived(approving), 'nor one still waiting on a person');
assert(!archived(dmLane) && !archived(roomLane), 'nor the session a conversation would resume');
assert(r.archived === 4, 'the count is exact', String(r.archived));
const ev = db.prepare("SELECT data FROM audit_events WHERE type = 'sessions.tidied' ORDER BY ts DESC LIMIT 1").get();
const d = ev && JSON.parse(ev.data);
assert(d && d.via === 'auto' && d.archived === 4 && d.afterDays === 30 && d.failedAfterDays === 90, 'it is audited as an automatic pass', ev && ev.data);
assert(autoArchiveSessions(aos, tm, 30, NOW).archived === 0, 'a second pass finds nothing — and writes no audit event');
assert(db.prepare("SELECT COUNT(*) c FROM audit_events WHERE type = 'sessions.tidied'").get().c === 1, 'one event, not one per pass');

console.log('\n\x1b[1m3) it is a hide, not a delete\x1b[0m');
assert(db.prepare('SELECT COUNT(*) c FROM term_sessions').get().c === n, 'every row survives');
assert(tm.unarchiveSession(oldDone) && !archived(oldDone), 'and one click restores it');

console.log(`\n${fail ? '\x1b[31m' : '\x1b[32m'}${pass} passed, ${fail} failed\x1b[0m`);
fs.rmSync(HOME, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
