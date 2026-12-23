#!/usr/bin/env node
/**
 * An agent's shell can't take down the server that governs it.
 *
 * northwind, 2026-12-23: `pkill -f "next-server" -u $USER -n`, meant for a dev server, ran twice in an hour.
 * BSD pkill reads everything after the first pattern as MORE patterns, so the user name matched every path
 * under the home folder: three tenants' servers and every tmux server died, and each live run was reported
 * as crashed. Pinned: that line is denied on macOS and allowed on Linux (where it is correct); other ways to
 * hit the same processes are denied; the specific kills agents run every day are not; the gate and the
 * policy preview agree.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aos-process-kill-test-')));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';

let failed = 0;
const check = (name, ok, detail) => {
  if (ok) return console.log(`  ok   ${name}`);
  failed++;
  console.log(`  FAIL ${name}${detail !== undefined ? `\n       ${JSON.stringify(detail)}` : ''}`);
};

const { massKillHit, massKillDecision, vitalProcesses } = require(path.join(ROOT, 'dist/governance/process-kill.js'));
const vital = vitalProcesses('/Users/sam/agent-os-data/acme', ['node', '/Users/sam/agent-os-live/dist/cli.js', 'serve', '--port=3010']);
const on = (platform) => (cmd, scripts = []) => massKillHit(cmd, scripts, { vital, platform, user: 'sam', home: '/Users/sam' });
const mac = on('darwin');
const linux = on('linux');

console.log('\x1b[1mDenied\x1b[0m');
const INCIDENT = 'kill $(cat $E/web.pid); pkill -f "next-server" -u $USER -n 2>/dev/null; lsof -tiTCP:13000 -sTCP:LISTEN | xargs kill 2>/dev/null';
check('the incident, on macOS', !!mac(INCIDENT), mac(INCIDENT));
check('the message names the option-order trap', /stops reading options/.test(mac(INCIDENT) || ''));
check('the user name alone is enough', !!mac('pkill -f next-server sam'));
for (const [name, cmd] of [
  ['pkill node', 'pkill node'], ['pkill -9 tmux', 'pkill -9 tmux'], ['a path every process shares', 'pkill -f /Users/sam'],
  ['$HOME', 'pkill -f "$HOME"'], ['a variable set in the same command', 'P=agent-os-data; pkill -f "$P"'],
  ['the server entry point', 'pkill -f "dist/cli.js serve"'], ['a user with no pattern', 'pkill -u "$USER"'],
  ['inverse match', 'pkill -v -f keepme'], ['killall node', 'killall -9 node'], ['killall by user', 'killall -u sam'],
  ['kill every pid', 'kill -9 -1'], ['kill -- -1', 'kill -- -1'], ['pgrep into xargs kill', 'pgrep -f node | xargs kill -9'],
  ['kill $(pgrep)', 'kill $(pgrep -f cli.js)'], ['inside bash -c', `bash -c 'sleep 1; pkill -f node'`],
  ['tmux kill-server', 'tmux kill-server'], ['tmux kill-server on our socket', 'tmux -S /Users/sam/agent-os-data/acme/tmux.sock kill-server'],
  ['after sudo', 'sudo pkill -f node'], ['an empty pattern', 'pkill -f ""'],
]) { check(`${name} (macOS)`, !!mac(cmd), cmd); check(`${name} (Linux)`, !!linux(cmd), cmd); }
check('in a script the command runs', !!mac('bash stop.sh', [{ path: '/w/stop.sh', body: 'pkill -f next-server -u $USER' }]));

console.log('\n\x1b[1mAllowed\x1b[0m');
check('the incident line on Linux, where the options are honoured', !linux('pkill -f "next-server" -u $USER -n'), linux('pkill -f "next-server" -u $USER -n'));
for (const cmd of [
  'pkill -f "next dev -p 4555"', 'pkill -n -u $USER -f "next-server"', `pkill -f 'http.server 8792' 2>/dev/null; true`,
  'S=/private/tmp/x/scratchpad; pkill -f "user-data-dir=$S/stealth-profile"', 'pkill -f -- "--user-data-dir=$PWD/stealth-profile"',
  'pkill -f "php8.3 -c $M/php.ini -S 127.0.0.1:8899"', `pkill -f 'chrome.*ab'; pkill -f agent-browser`, 'pkill -P 3779481',
  `pkill -9 -u "$(id -u)" -f 'nginx: master process /usr/sbin/nginx -c /etc/nginx/nginx.conf'`, `pkill -f '^sleep 30$'`,
  `pkill -u $(id -u) -f 'cprof'`, 'kill 1234', 'kill -9 $(cat x.pid)', 'kill -1 4321', 'kill %1', 'lsof -ti:4555 | xargs kill', 'pgrep -f node | head',
  `ssh deploy@10.0.0.4 'pkill node; tmux kill-server'`, 'tmux -L mytest kill-server', 'killall "Google Chrome for Testing"',
  'git commit -m "stop using pkill node"', 'echo pkill node', 'grep -rn "pkill node" docs', `pkill -f "$PATTERN"`,
  `cat > README.md <<'EOF'\npkill node\ntmux kill-server\nEOF\ngit add README.md`,
]) { check(`${cmd.replace(/\n/g, '⏎').slice(0, 88)}`, !mac(cmd) && !linux(cmd), [mac(cmd), linux(cmd)]); }
check('a Python file that mentions it', !mac('python3 x.py', [{ path: '/w/x.py', body: 'pkill node' }]));
check('ssh.exec is exempt', massKillDecision('ssh.exec', 'pkill node', []).effect === 'allow');

console.log('\n\x1b[1mWired\x1b[0m');
const { loadAgentOS } = require(path.join(ROOT, 'dist/kernel.js'));
const { TerminalManager } = require(path.join(ROOT, 'dist/terminal.js'));
const o = loadAgentOS();
const tm = new TerminalManager(o, 'http://127.0.0.1:1', path.join(HOME, 'tmux.sock'));
const agent = 'researcher';
o.agents.set(agent, { id: agent, name: agent, runtime: 'claude-code', dir: HOME });
const now = Date.now();
o.db.prepare("INSERT INTO term_sessions (id, agent, title, task, tmux, status, created_at) VALUES ('ses_pk', ?, 't', 't', 'aos-ses_pk', 'running', ?)").run(agent, now);
const input = { tool: 'Bash', input: { command: 'pkill -f node' } };
Promise.resolve(tm.gate('ses_pk', agent, 'shell.exec', input, 'test')).then((r) => {
  check('the gate denies it', r.decision === 'deny' && /Agentric itself/.test(r.reason || ''), r);
  check('the policy preview agrees', tm.policyCheck('ses_pk', agent, 'shell.exec', input).effect === 'deny');
  return tm.gate('ses_pk', agent, 'shell.exec', { tool: 'Bash', input: { command: 'pkill -f "next dev -p 4555"' } }, 'test');
}).then((r) => check('the gate allows a specific kill', r.decision === 'allow', r))
  .catch((e) => check('gate ran', false, String(e.stack)))
  .finally(() => {
    try { fs.rmSync(HOME, { recursive: true, force: true }); } catch { /* scratch */ }
    console.log(failed ? `\n${failed} failed` : '\nall passed');
    process.exit(failed ? 1 : 0);
  });
