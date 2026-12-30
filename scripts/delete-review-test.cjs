// Which recursive deletes go to the owner, which stay refused, and which need nobody (delete-scope.ts).
// Run: npm run build && node scripts/delete-review-test.cjs
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const ROOT = path.join(__dirname, '..');
// Not under /tmp or $TMPDIR: those are scratch already, and this is about folders that are not.
const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.aos-delete-review-')));
process.env.AGENT_OS_HOME = path.join(HOME, 'data');
process.env.AOS_NO_TTYD = '1';
const { isReviewableDelete, madeByThisRun } = require(path.join(ROOT, 'dist/governance/delete-scope.js'));
const { enrichArgs } = require(path.join(ROOT, 'dist/governance/enricher.js'));
let failed = 0;
const check = (name, ok, detail) => { if (ok) return console.log(`  ok   ${name}`); failed++; console.log(`  FAIL ${name}${detail ? `  (${detail})` : ''}`); };
const kind = (command, extra = {}) => { const f = enrichArgs('shell.exec', { tool: 'Bash', input: { command }, ...extra }, [], '/srv/agents/a'); return !f.destructive ? 'pass' : f.deleteReview ? 'review' : 'never'; };

console.log('Targets');
for (const t of ['/root/qa-probe', '/root/qa-probe/', '/opt/app/data', '/opt/app/cache/*', '/home/svc/old-release', '~/.cache/x', '/etc/systemd/system/app.service.d', '/var/www/old', '/root/fs55*']) check(`review ${t}`, isReviewableDelete(t));
for (const t of ['/', '/*', '~', '~/', '~/*', '/etc', '/root/', '/root/*', '/opt', '/home/svc', '/home/svc/*', '/home/*/x', '/var/www', '/var/lib/mysql/app', '/var/lib/docker', '/usr/bin/x', '/usr/local', '/boot/x', '/dev/sda', '/root/.ssh', '/home/svc/.ssh/keys', '~/.aws', '/etc/ssh/x', '/opt/../etc', '/x/$NAME', '/x/`a`', '../x', 'x', '', '/root/*x', '/srv/data/agent-os.db', '/srv/data/connectors']) check(`refuse ${JSON.stringify(t)}`, !isReviewableDelete(t));

console.log('Commands');
const eq = (name, cmd, want, extra) => check(name, kind(cmd, extra) === want, `got ${kind(cmd, extra)}`);
eq('a named folder on a server', "ssh root@203.0.113.12 'rm -rf /root/qa-probe'", 'review');
eq('through a variable set in the command', "W=/root/.q14; ssh h \"rm -rf $W\"", 'review');
eq('cd elsewhere, relative target', "ssh h 'cd /opt/app && rm -rf data'", 'review');
eq('cd to the agent folder, relative target', 'cd /srv/agents/a/w && rm -rf build', 'pass');
eq('one bad target refuses the lot', "ssh h 'rm -rf /root/qa-probe /etc'", 'never');
eq('unknown variable', 'rm -rf "$W/x"', 'never');
eq('beside a DROP DATABASE', "ssh h 'rm -rf /root/x; mysql -e \"DROP DATABASE app\"'", 'never');
eq('beside mkfs', "ssh h 'rm -rf /root/x; mkfs.ext4 /dev/sdb'", 'never');
eq('shared memory is scratch', "ssh h 'rm -rf /dev/shm/probe'", 'pass');
check('a caller cannot assert the review itself', enrichArgs('shell.exec', { tool: 'Bash', deleteReview: ['/x/y'], input: { command: 'rm -rf /' } }, [], '/w').deleteReview === undefined);
check('an unreadable target says so', enrichArgs('shell.exec', { tool: 'Bash', input: { command: 'rm -rf "$W/x"' } }, [], '/w').deleteUnclear === true);

console.log('Made by this run');
const started = Date.now() - 1000;
const mine = path.join(HOME, 'mine'); fs.mkdirSync(path.join(mine, 'sub'), { recursive: true });
const later = Date.now() + 60_000;
check('created after the run started', madeByThisRun(mine, started, 'rm -rf x'));
check('created before it', !madeByThisRun(mine, later, 'rm -rf x'));
check('not there yet', madeByThisRun(path.join(HOME, 'nope'), started, 'rm -rf x && git worktree add x'));
check('not there yet, but the command moves something', !madeByThisRun(path.join(HOME, 'nope'), started, 'mv /data nope && rm -rf nope'));
fs.symlinkSync('/etc', path.join(HOME, 'link'));
check('a symlink', !madeByThisRun(path.join(HOME, 'link'), started, ''));
check('a system folder', !madeByThisRun('/opt/nope-aos', started, ''));
check('the data home', !madeByThisRun(path.join(HOME, 'data', 'agents', 'other', 'nope'), started, '', path.join(HOME, 'data')));
check('home itself', !madeByThisRun(os.homedir(), 1, ''));

console.log('The gate');
const { loadAgentOS } = require(path.join(ROOT, 'dist/kernel.js'));
const { TerminalManager } = require(path.join(ROOT, 'dist/terminal.js'));
const aos = loadAgentOS();
const tm = new TerminalManager(aos, 'http://127.0.0.1:0', path.join(HOME, 't.sock'), 'https://aos.example.com');
const dir = path.join(HOME, 'data', 'agents', 'ops'); fs.mkdirSync(dir, { recursive: true });
aos.agents.set('ops', { id: 'ops', name: 'ops', runtime: 'claude-code', dir });
const owner = aos.team.listMembers()[0] ?? aos.team.seedOwner?.('owner@example.com');
const add = (id, by) => aos.db.prepare(`INSERT INTO term_sessions (id,agent,title,task,tmux,status,spawned_by,run_as,headless,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(id, 'ops', 't', 't', id, 'running', by, null, 1, started, started);
add('ses_auto', 'automation:x'); if (owner) add('ses_own', owner.id);
const gate = (sid, command) => tm.gate(sid, 'ops', 'shell.exec', { tool: 'Bash', input: { command, description: 'tidy up' } }, 'test');
const r = gate('ses_auto', "ssh root@203.0.113.12 'rm -rf /root/qa-probe'");
check('a remote delete waits for approval', r.decision === 'pending', JSON.stringify(r));
const ap = aos.db.prepare("SELECT level, reason FROM approvals ORDER BY created_at DESC LIMIT 1").get();
check('…the owner\'s, naming the path', ap?.level === 'owner' && /\/root\/qa-probe/.test(ap.reason), JSON.stringify(ap));
const card = aos.db.prepare("SELECT args FROM messages WHERE type='approval' ORDER BY rowid DESC LIMIT 1").get();
const brief = JSON.parse(card.args).brief;
check('…the card headline names path and server, not the agent\'s label', brief.headline === 'Delete /root/qa-probe on root@203.0.113.12', brief.headline);
check('…"always approve" is for these paths only', /\|delete\|paths\|\/root\/qa-probe on root@/.test(brief.signature), brief.signature);
if (owner) check('a run the owner started still asks', gate('ses_own', "ssh root@203.0.113.12 'rm -rf /root/qa-two'").decision === 'pending');
const no = gate('ses_auto', 'rm -rf "$W/x"');
check('an unreadable target is refused, with what to do', no.decision === 'deny' && /full literal path/.test(no.reason), JSON.stringify(no));
check('rm -rf / is refused', gate('ses_auto', "ssh root@h 'rm -rf /'").decision === 'deny');
check('the workspace\'s own data is refused', gate('ses_auto', `rm -rf ${path.join(HOME, 'data', 'kb', 'x')}`).decision === 'deny');
check('a folder this run made goes without asking', gate('ses_auto', `rm -rf ${mine}`).decision === 'allow');
check('policy_check agrees', tm.policyCheck('ses_auto', 'ops', 'shell.exec', { tool: 'Bash', input: { command: "ssh h 'rm -rf /root/qa-probe'" } }).effect === 'approve');
check('a pre-check may not delete', tm.precheckDecision('ops', 'au_x', "ssh h 'rm -rf /root/qa-probe'").effect !== 'allow');

tm.stopAll?.();
fs.rmSync(HOME, { recursive: true, force: true });
if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
console.log('\nall delete-review checks passed');
