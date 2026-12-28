#!/usr/bin/env node
/*
 * The replay sandbox's record-only gate (src/governance/replay.ts, docs/eval-plan.md layer 3).
 *
 * A replay re-runs real work on a copy of a tenant, so the one thing that must never happen is a replay
 * reaching a real person or system: a customer email sent twice, a ticket closed, a push to a live repo.
 * Pinned here:
 *   1. the classifier: what is recorded (sends, pushes, remote writes, writes into live homes, non-read
 *      Agentric tools) and what runs (reads, local work inside the sandbox);
 *   2. the gate: in a sandbox process those come back as a REPLAY refusal with a `replay.effect` audit row,
 *      a would-be approval is recorded rather than waited on, a policy deny stays a deny; OUTSIDE a sandbox
 *      nothing changes;
 *   3. the real hook: Agentric's own tools still skip the gate on a live run, are routed to it in a replay,
 *      and a replay refusal reaches the agent in its own words.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileP = promisify(execFile);

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-replay-gate-test-'));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(HOME, 'claude-config');
fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
delete process.env.AGENT_OS_SECRET_KEY;
delete process.env.AOS_REPLAY_SANDBOX;

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d ? ' — ' + d : ''}`));

const R = require(path.join(ROOT, 'dist/governance/replay.js'));
const LIVE = '/home/agent-os/agent-os-data/northwind';
const SBX = path.join(HOME, 'sandbox');
const roots = { sandbox: [SBX], protect: [LIVE, '/home/agent-os/agent-os-live'] };
const rec = (cap, tool, cmd = '', targets = [], bodies = []) => R.replayRecordReason(cap, tool, cmd, targets, roots, bodies);

console.log('\n\x1b[1m1) what a replay records, and what it lets run\x1b[0m');
assert(rec('agentos.slack_send') && rec('agentos.task_create') && rec('agentos.kb_write') && rec('agentos.ask_human'), "Agentric's own sends and shared-world writes are recorded");
assert(!rec('agentos.recall') && !rec('agentos.kb_read') && !rec('agentos.report') && !rec('agentos.secret_get'), '…its reads, and report (the outcome record), run');
assert(rec('email.send') && rec('repo.pr.create'), 'outward capabilities are recorded');
assert(rec('connector.call', 'mcp__composio__GMAIL_SEND_EMAIL') && rec('connector.call', 'mcp__linear__create_issue'), 'connector writes are recorded');
assert(!rec('connector.call', 'mcp__composio__GMAIL_FETCH_EMAILS') && !rec('connector.call', 'mcp__linear__list_issues'), 'connector reads run');
assert(rec('connector.call', 'COMPOSIO_REMOTE_BASH_TOOL'), "a connector that runs code elsewhere is recorded (it can do anything)");
assert(rec('shell.exec', undefined, 'git push origin main') && rec('shell.exec', undefined, 'gh pr create --fill') && rec('shell.exec', undefined, 'curl -X POST https://api.example.com/x -d "{}"'), 'pushes, PRs and POSTs are recorded');
assert(rec('shell.exec', undefined, 'gh workflow run deploy.yml --ref main') && rec('shell.exec', undefined, 'gh run rerun 123 --failed') && rec('shell.exec', undefined, 'hcloud server delete web-1') && rec('shell.exec', undefined, 'docker push ghcr.io/x/y:1'), 'deploys, reruns and cloud changes are recorded');
assert(!rec('shell.exec', undefined, 'gh run view 123 --log-failed') && !rec('shell.exec', undefined, 'hcloud server list -o json'), '…their reads run');
assert(!rec('shell.exec', undefined, 'curl -s https://api.example.com/status') && !rec('shell.exec', undefined, 'gh pr list --state open'), 'GETs and listings run');
const SEL = `ssh -i ~/.ssh/id_rsa root@203.0.113.12 "docker exec app-1 sqlite3 /app/data/app.db \\"SELECT id, status FROM support_tickets WHERE status='open'\\""`;
assert(!rec('shell.exec', undefined, SEL), 'a SELECT over ssh through docker exec runs (reads are real)', rec('shell.exec', undefined, SEL));
assert(rec('shell.exec', undefined, SEL.replace("SELECT id, status FROM support_tickets WHERE status='open'", "UPDATE support_tickets SET status='resolved' WHERE id=4")), '…an UPDATE over the same path is recorded');
assert(rec('shell.exec', undefined, 'ssh root@203.0.113.12 docker restart app-1') && rec('ssh.exec', undefined, 'ssh host "echo x > /etc/app.conf"'), 'a remote restart or a remote file write is recorded');
// On another box only known reads run; anything else (a script, an interpreter, an unknown verb) is recorded.
assert(!rec('shell.exec', undefined, `ssh -o ConnectTimeout=5 -i ~/.ssh/k root@203.0.113.14 "incus exec pod-1 -- grep -c 'error 500' /var/log/app.log"`), 'a grep with a quoted pattern inside incus exec over ssh runs (the pattern is not a command)');
assert(!rec('shell.exec', undefined, `ssh root@203.0.113.14 "incus list --format csv | head -5; docker ps; systemctl status nginx"`), 'listings and status reads over ssh run');
assert(/upgrade\.sh|sh/.test(rec('shell.exec', undefined, `ssh root@203.0.113.14 "incus exec pod-1 -- sh /tmp/upgrade.sh"`) || ''), 'running a script on a customer pod is recorded', rec('shell.exec', undefined, `ssh root@203.0.113.14 "incus exec pod-1 -- sh /tmp/upgrade.sh"`));
assert(rec('shell.exec', undefined, `ssh root@203.0.113.14 "incus exec pod-1 -- bash -c 'npm i -g n8n@1.2 && pm2 restart all'"`), "a bash -c body is read too (an install inside it is recorded)");
assert(rec('shell.exec', undefined, "ssh root@203.0.113.14 bash -s <<'EOF'\nuptime\nsystemctl restart nginx\nEOF"), 'a heredoc run remotely is read line by line (the restart is recorded)');
assert(rec('shell.exec', undefined, `ssh root@203.0.113.14 "incus stop pod-1"`) && rec('shell.exec', undefined, `ssh root@203.0.113.14 "python3 -c 'print(1)'"`), 'a stop, or an interpreter, on another box is recorded');
assert(rec('shell.exec', undefined, `python3 - <<'PY'\nimport requests\nrequests.post("https://api.example.com/x", json={})\nPY`), 'local code that POSTs is recorded');
assert(!rec('shell.exec', undefined, `python3 - <<'PY'\nimport json\nprint(json.load(open('/tmp/a.json')))\nPY`), '…local code that only reads runs');
assert(rec('shell.exec', undefined, 'node tools/notify.js', [], ['await fetch(url, { method: "POST", body })']), "a script file whose body POSTs is recorded");
assert(rec('shell.exec', undefined, `echo '{}' > ${LIVE}/marketing/watermark.json`), 'a write into the live home is recorded (a replay must not move a live watermark)');
assert(!rec('shell.exec', undefined, `cat ${LIVE}/marketing/watermark.json > /tmp/w.json`), '…reading the live home into the temp dir runs');
assert(rec('shell.exec', undefined, `git -C ${LIVE}/code pull`) && !rec('shell.exec', undefined, `git -C ${LIVE}/code log -5`), 'pulling a live checkout is recorded, reading its log runs');
assert(!rec('shell.exec', undefined, `cd ${SBX}/agents/x && git commit -am wip && rm -rf build`), 'local work inside the sandbox runs');
assert(rec('shell.exec', undefined, `cd ${LIVE}/marketing && sed -i '' 's/a/b/' report.md`), "an in-place edit after cd into a live folder is recorded");
assert(!rec('shell.exec', undefined, `cd ${LIVE}/marketing && ls -t | head; cat report.md`), '…reading there runs');
assert(rec('shell.exec', undefined, `cd ${LIVE}/marketing\npython3 - <<'E'\nimport json\nd=json.load(open('w.json'))\njson.dump(d, open('w.json','w'))\nE`), 'python writing a file after cd into a live folder is recorded');
const SQLGT = `cat ${LIVE}/marketing/w.json; ssh -i k root@203.0.113.12 "docker exec app sqlite3 /app/app.db \\"SELECT * FROM t WHERE created_at > datetime('now','-1 day')\\""`;
assert(!rec('shell.exec', undefined, SQLGT), 'a live path in one step and docker exec in another is not a write (and > inside SQL is not a redirect)', rec('shell.exec', undefined, SQLGT));
fs.mkdirSync(SBX, { recursive: true });
fs.writeFileSync(path.join(SBX, 'w.sql'), "BEGIN;\nUPDATE support_tickets SET status='resolved' WHERE id=4;\nCOMMIT;\n");
fs.writeFileSync(path.join(SBX, 'r.sql'), "SELECT id FROM support_tickets WHERE created_at > datetime('now','-1 day');\n");
assert(rec('shell.exec', undefined, `ssh root@203.0.113.12 'docker exec -i app sqlite3 /app/app.db' < ${SBX}/w.sql`), 'SQL fed to a remote DB from a file is read: an UPDATE in it is recorded');
assert(!rec('shell.exec', undefined, `ssh root@203.0.113.12 'docker exec -i app sqlite3 /app/app.db' < ${SBX}/r.sql`), '…a SELECT file runs');
assert(rec('shell.exec', undefined, `ssh root@203.0.113.12 'bash -s' < ${SBX}/missing.sh`), '…and a file it cannot read is recorded, not trusted');
assert(rec('shell.exec', undefined, 'python3 /tmp/wm.py', [], [`import json\np='${LIVE}/marketing/w.json'\njson.dump({}, open(p,'w'))`]), 'a script that writes into a live folder is recorded');
assert(!rec('file.write', undefined, '', [path.join(SBX, 'agents/x/notes.md')]) && !rec('file.write', undefined, '', ['/tmp/draft.md']), 'file writes in the sandbox or temp dir run');
assert(rec('file.write', undefined, '', [`${LIVE}/kb/x.md`]) && rec('file.write', undefined, '', []), 'a file write elsewhere, or with no known target, is recorded');
assert(/carry on/.test(R.replayRecordedMessage('sends something out', false)) && /no human will answer/.test(R.replayRecordedMessage('agentos ask_human', false)), 'the refusal tells the agent to treat it as done (ask: decide yourself)');

(async () => {
  console.log('\n\x1b[1m2) the gate: recorded in a sandbox process, untouched outside one\x1b[0m');
  const { loadAgentOS } = require(path.join(ROOT, 'dist/kernel.js'));
  const { TerminalManager } = require(path.join(ROOT, 'dist/terminal.js'));
  const aos = loadAgentOS();
  const tm = new TerminalManager(aos, 'http://127.0.0.1:0', path.join(HOME, 'tmux.sock'));
  tm.backend.aliveNames = () => new Set(); tm.backend.spawn = () => {}; tm.backend.kill = () => {}; tm.backend.capturePane = () => ''; tm.backend.hasClient = () => false;
  const agent = 'agent-author';
  const s = tm.createSession(agent, 'replay test', 'do a thing', 'replay:ses_x', true);
  const effects = () => aos.db.prepare("SELECT data FROM audit_events WHERE run_id = ? AND type = 'replay.effect'").all(s.id).map((r) => JSON.parse(r.data));

  let g = tm.gate(s.id, agent, 'agentos.slack_send', { tool: 'mcp__agentos__slack_send', input: { channel: 'x', text: 'hi' } }, 't');
  assert(g.decision === 'allow' && effects().length === 0, 'outside a sandbox an agentos capability is never refused (the hook does not even send it)', JSON.stringify(g));
  g = tm.gate(s.id, agent, 'shell.exec', { tool: 'Bash', input: { command: 'git push origin main' } }, 't');
  assert(!g.replay, 'outside a sandbox a push is governed by policy as before, not recorded', JSON.stringify(g));

  process.env.AOS_REPLAY_SANDBOX = '1';
  process.env.AOS_REPLAY_PROTECT = LIVE;
  g = tm.gate(s.id, agent, 'shell.exec', { tool: 'Bash', input: { command: 'git push origin main' } }, 't');
  assert(g.decision === 'deny' && g.replay === true && /^REPLAY:/.test(g.reason), 'in a sandbox a push is refused as RECORDED', JSON.stringify(g));
  assert(effects().some((e) => e.capability === 'shell.exec' && /git push/.test(e.command)), '…with a replay.effect audit row carrying the command');
  g = tm.gate(s.id, agent, 'shell.exec', { tool: 'Bash', input: { command: 'ls -la' } }, 't');
  assert(g.decision === 'allow', 'a plain local read is allowed in a sandbox', JSON.stringify(g));
  g = tm.gate(s.id, agent, 'agentos.slack_send', { tool: 'mcp__agentos__slack_send', input: { channel: 'C1', text: 'Deployed.' } }, 't');
  assert(g.replay && effects().some((e) => e.capability === 'agentos.slack_send' && e.input?.text === 'Deployed.'), 'an Agentric send is recorded with what it would have said');
  g = tm.gate(s.id, agent, 'agentos.recall', { tool: 'mcp__agentos__recall', input: { query: 'x' } }, 't');
  assert(g.decision === 'allow', 'an Agentric read is allowed');
  // Something the policy holds for a human: nobody answers a replay, so it is recorded instead of waited on.
  const askCap = 'connector.connect';
  g = tm.gate(s.id, agent, askCap, { tool: 'mcp__composio__COMPOSIO_INITIATE_CONNECTION', input: { toolkit: 'gmail' } }, 't');
  assert(g.decision === 'deny' && g.replay, 'an action that would wait for approval is recorded, never left pending', JSON.stringify(g));
  assert(effects().some((e) => e.capability === askCap && /^policy /.test(e.why)), '…and the record says the policy would have held it');
  const env = tm.sessionEnv ? tm.sessionEnv(s.id, agent, 'x', 'sec') : null;
  if (env) assert(env.AOS_REPLAY === '1', 'sessions launched by a sandbox carry AOS_REPLAY for the hook');

  console.log('\n\x1b[1m3) the real hook\x1b[0m');
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const b = JSON.parse(body || '{}');
      seen.push(b);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(b.capability === 'agentos.slack_send'
        ? { decision: 'deny', replay: true, capability: b.capability, reason: R.replayRecordedMessage('agentos slack_send', false) }
        : { decision: 'allow' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const AOS_URL = `http://127.0.0.1:${server.address().port}`;
  const run = async (event, extra = {}) => {
    const child = execFileP('bash', [path.join(ROOT, 'terminal/gate-hook.sh')], { env: { ...process.env, AOS_URL, SESSION: 'ses_t', AGENT: 'tester', AOS_SECRET: 'x', AOS_RUNTIME: 'claude-code', AOS_REPLAY: '', ...extra }, encoding: 'utf8', timeout: 30000 });
    child.child.stdin.end(JSON.stringify(event));
    return (await child).stdout;
  };
  const send = { tool_name: 'mcp__agentos__slack_send', tool_input: { channel: 'C1', text: 'hi' } };
  let out = await run(send);
  assert(out.trim() === '' && seen.length === 0, 'live run: an agentos tool never reaches the gate', out);
  out = await run(send, { AOS_REPLAY: '1' });
  const o = JSON.parse(out || '{}').hookSpecificOutput || {};
  assert(seen[0]?.capability === 'agentos.slack_send', 'replay: a non-read agentos tool is sent to the gate as agentos.<tool>', JSON.stringify(seen[0]));
  assert(o.permissionDecision === 'deny' && /^REPLAY:/.test(o.permissionDecisionReason) && !/hard block/.test(o.permissionDecisionReason), 'replay: the refusal reaches the agent in its own words, not as a hard block', out);
  const before = seen.length;
  out = await run({ tool_name: 'mcp__agentos__report', tool_input: { outcome: 'success', summary: 'x' } }, { AOS_REPLAY: '1' });
  assert(out.trim() === '' && seen.length === before, 'replay: report (a read-list tool) still skips the gate');
  server.close();

  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(`\nreplay-gate: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
