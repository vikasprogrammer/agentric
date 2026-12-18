#!/usr/bin/env node
/**
 * PROCESS JANITOR — pins the reap predicates.
 *
 * The janitor kills processes, so every guard here is a safety guard: it must reap the orphan class that
 * took the Mac Mini to load 29 on 12 cores (2026-08-20 — 24 spinner subshells reparented to init when a
 * `go test` tool call died before its trailing `jobs -p | xargs kill`), and must NOT touch a live tenant's
 * ttyd/tmux, another user's processes, or a Bash tool call still in flight.
 *
 * Run: node scripts/process-janitor-test.cjs   (needs `npm run build` first)
 */
const assert = require('assert');
const { ProcessJanitor, parseProcessTable, parseEtime } = require('../dist/edge/process-janitor');

const UID = 501;
const SELF = 999;
const OLD = '01-14:12:34';   // ~38h — past the 10-min grace
const YOUNG = '00:30';       // 30s — inside the grace

/** The real argv the incident's spinners carried, trimmed to shape. */
const SNAP = '/Users/x/agent-os-data/instapods/claude-config/shell-snapshots/snapshot-zsh-1787194236778-0vmsej.sh';
const spinner = `/bin/zsh -c source ${SNAP} 2>/dev/null || true && eval 'cd /tmp/p && (for i in $(seq 1 24); do (while :; do :; done) & done; go test ./... -race)'`;

const row = (pid, ppid, args, etime = OLD, uid = UID) => `${pid} ${ppid} ${uid} ${etime} ${args}`;
const table = (...rows) => rows.join('\n') + '\n';

// ---------------------------------------------------------------- parseEtime
assert.strictEqual(parseEtime('00:30'), 30_000, 'MM:SS');
assert.strictEqual(parseEtime('01:02:03'), 3_723_000, 'HH:MM:SS');
assert.strictEqual(parseEtime('01-14:12:34'), 137_554_000, 'D-HH:MM:SS');
assert.strictEqual(parseEtime('garbage'), 0, 'unparseable etime is treated as too young, never as old');

// ---------------------------------------------------- parseProcessTable shape
{
  const got = parseProcessTable(table(
    row(100, 1, spinner),                                              // the orphan we must catch
    row(101, 555, spinner),                                            // SAME argv, live parent = tool call in flight
    row(102, 1, spinner, OLD, 502),                                    // another user's — never ours to signal
    row(SELF, 1, spinner),                                             // ourselves
    row(103, 1, '/usr/local/bin/node /srv/app/server.js'),             // a daemonised server: exec'd, no snapshot argv
    row(104, 1, '/bin/zsh -c source /x/shell-snapshots/snap.sh && :'), // snapshot-shaped but not `snapshot-` prefixed
    row(200, 1, '/usr/local/bin/ttyd -p 3011 /opt/aos/terminal/attach.sh /tmp/aos/tmux.sock'),
    row(201, 1, 'tmux -S /tmp/aos/tmux.sock attach -t aos-1'),
    row(202, 1, '/usr/bin/ttyd -W -i lo -p 7681 -O login'),            // Ubuntu's apt ttyd — not ours
  ), UID, SELF);

  const byPid = Object.fromEntries(got.map((c) => [c.pid, c.kind]));
  assert.deepStrictEqual(byPid, { 100: 'shell', 200: 'ttyd', 201: 'tmux' },
    `only the orphaned agent shell + our own ttyd/tmux are candidates, got ${JSON.stringify(byPid)}`);
  assert.strictEqual(got.find((c) => c.pid === 100).socket, '', 'a shell candidate holds no socket');
  assert.strictEqual(got.find((c) => c.pid === 200).socket, '/tmp/aos/tmux.sock', 'ttyd socket parsed');
}

// ------------------------------------------------------------- sweep policy
/** A janitor driven off a fixed process table, recording signals instead of sending them. */
function harness(rows, liveSockets = []) {
  const sent = [];
  const j = new ProcessJanitor(() => new Set(liveSockets));
  j.scan = () => parseProcessTable(table(...rows), UID, SELF);
  const realKill = process.kill;
  const run = () => {
    process.kill = (pid, sig) => { sent.push(`${pid}:${sig}`); };
    try { return j.sweep(); } finally { process.kill = realKill; }
  };
  return { run, sent };
}

// An orphaned shell needs TWO sweeps (strike memory), then escalates if it survives.
{
  const h = harness([row(100, 1, spinner)]);
  let r = h.run();
  assert.deepStrictEqual([r.shell, r.pending], [0, 1], 'first sighting is a strike, never a kill');
  assert.deepStrictEqual(h.sent, [], 'no signal on the first sweep');

  r = h.run();
  assert.strictEqual(r.shell, 1, 'second sighting reaps');
  assert.deepStrictEqual(h.sent, ['100:SIGTERM'], 'reaped politely first');

  r = h.run();
  assert.deepStrictEqual(h.sent, ['100:SIGTERM', '100:SIGKILL'], 'a survivor escalates to SIGKILL');
  assert.strictEqual(r.shell, 0, 'an escalation is the same leak — counted once, on the first signal');
}

// The age grace protects a just-orphaned shell (and any pid reused inside a sweep interval).
{
  const h = harness([row(100, 1, spinner, YOUNG)]);
  h.run();
  const r = h.run();
  assert.deepStrictEqual([r.shell, r.pending], [0, 1], 'inside the 10-min grace it is never killed');
  assert.deepStrictEqual(h.sent, [], 'no signal to a young orphan, however many sweeps');
}

// A tool call whose parent is alive is untouchable no matter how long it runs.
{
  const h = harness([row(101, 555, spinner)]);
  h.run();
  const r = h.run();
  assert.deepStrictEqual([r.shell, r.pending], [0, 0], 'a live-parent Bash tool call is not a candidate');
  assert.deepStrictEqual(h.sent, [], 'a 38h build is still just a slow tool call');
}

// Regression: a live tenant's ttyd/tmux survives even though its pid is orphaned and old.
{
  const rows = [
    row(200, 1, '/usr/local/bin/ttyd -p 3011 /opt/aos/terminal/attach.sh /tmp/live/tmux.sock'),
    row(201, 1, 'tmux -S /tmp/live/tmux.sock attach -t aos-1'),
  ];
  const h = harness(rows, ['/tmp/live/tmux.sock']);
  h.run();
  const r = h.run();
  assert.deepStrictEqual([r.ttyd, r.tmux], [0, 0], 'a socket a live runtime declares is never reaped');
  assert.deepStrictEqual(h.sent, [], 'no signal to a live tenant terminal');
}

// A failed `ps` reaps nothing — killing on a guess is the one unsafe move.
{
  const j = new ProcessJanitor(() => new Set());
  j.scan = () => { throw new Error('ps failed'); };
  const realKill = process.kill;
  process.kill = () => { throw new Error('must not signal anything'); };
  try {
    assert.deepStrictEqual(j.sweep(), { ttyd: 0, tmux: 0, shell: 0, claude: 0, pending: 0 }, 'a failed ps is a no-op sweep');
  } finally { process.kill = realKill; }
}

// ------------------------------------------------- pane-less claude (2026-11-19, globex: 70 days, 23 GB)
{
  const CONN = '/home/u/tools/agent-os/data/connectors';
  const agentArgv = (id, extra = '') => `claude --session-id 0faa17b3 --settings .claude/aos-settings.json --mcp-config ${CONN}/session-${id}.mcp.json --strict-mcp-config ${extra}`;
  const got = parseProcessTable(table(
    row(300, 77, agentArgv('ses_dead')),
    row(301, 77, agentArgv('ses_live')),
    row(302, 77, 'claude -p --tools "" --strict-mcp-config --no-session-persistence'),   // router one-shot: no session config
    row(303, 77, agentArgv('ses_dead'), OLD, 502),                                     // another uid
  ), UID, SELF);
  const c = got.find((x) => x.pid === 300);
  assert.deepStrictEqual([c.kind, c.session, c.connectors], ['claude', 'ses_dead', CONN], 'session + folder parsed off --mcp-config');
  assert.deepStrictEqual(got.map((x) => x.pid).sort(), [300, 301], 'a claude with no session MCP config, or another uid, is never a candidate');

  // Antigravity's `agy` outlives its pane the same way (verified 1.5.19); its launcher puts the session in
  // argv via a leading `--log-file <connectors>/session-<id>.agy.log`, and it joins the same `claude` kind.
  const agy = parseProcessTable(table(
    row(310, 77, `agy --log-file ${CONN}/session-ses_agy.agy.log --dangerously-skip-permissions --settings {"agentMode":""} -i do the thing`),
    row(311, 77, 'agy --dangerously-skip-permissions -i the box owner running agy by hand'),
    row(312, 77, `/home/u/.local/bin/agy --log-file ${CONN}/session-ses_agy2.agy.log -i x`),
  ), UID, SELF);
  assert.deepStrictEqual(agy.map((x) => [x.pid, x.kind, x.session]), [[310, 'claude', 'ses_agy'], [312, 'claude', 'ses_agy2']], 'agy with a session log is a pane-less-agent candidate; a hand-run agy is not');
  assert.strictEqual(agy[0].connectors, CONN);

  // Codex outlives its pane too (northwind, 2026-12-18). Its launcher leads with -c sqlite_home="<connectors>/session-<id>.codex".
  const cx = parseProcessTable(table(
    row(320, 77, `/opt/homebrew/lib/node_modules/@openai/codex/vendor/aarch64-apple-darwin/bin/codex -c sqlite_home="${CONN}/session-ses_cx.codex" resume 01a288d0 --dangerously-bypass-hook-trust -C /x`),
    row(321, 77, `node /opt/homebrew/bin/codex -c sqlite_home="${CONN}/session-ses_cx2.codex" --dangerously-bypass-hook-trust -C /x do it`),
    row(322, 77, 'codex resume 01a288d0 --dangerously-bypass-hook-trust -C /x'),            // pre-fix launcher / hand-run: no session
    row(323, 77, 'codex -c model="gpt-5" exec hi'),                                        // the owner's own codex
    row(324, 77, `/usr/local/bin/codex -c sqlite_home=${CONN}/session-ses_cx3.codex mcp list`), // unquoted value still parses
  ), UID, SELF);
  assert.deepStrictEqual(cx.map((x) => [x.pid, x.kind, x.session, x.connectors]),
    [[320, 'claude', 'ses_cx', CONN], [321, 'claude', 'ses_cx2', CONN], [324, 'claude', 'ses_cx3', CONN]],
    'a codex naming its session home is a pane-less-agent candidate; a codex that names none is never one');

  const answers = { ses_dead: false, ses_live: true, ses_unknown: null };
  const asked = [];
  const sent = [];
  const j = new ProcessJanitor(() => new Set(), (conn, id) => { asked.push(`${conn}|${id}`); return answers[id]; });
  j.scan = () => parseProcessTable(table(
    row(300, 77, agentArgv('ses_dead')),
    row(301, 77, agentArgv('ses_live')),
    row(304, 77, agentArgv('ses_unknown')),
    row(305, 77, agentArgv('ses_dead'), YOUNG),
  ), UID, SELF);
  const realKill = process.kill;
  process.kill = (pid, sig) => { sent.push(`${pid}:${sig}`); };
  try {
    let r = j.sweep();
    assert.deepStrictEqual([r.claude, sent.length], [0, 0], 'first sighting of a pane-less claude is a strike');
    r = j.sweep();
    assert.strictEqual(r.claude, 1, 'second sighting reaps the pane-less claude');
    assert.deepStrictEqual(sent, ['300:SIGTERM'], 'only the dead-pane, past-grace process is signalled — live pane, unknown liveness and a young one are not');
  } finally { process.kill = realKill; }
  assert.ok(asked.includes(`${CONN}|ses_dead`), 'the owning tenant is asked by connectors folder + session id');

  // No pane oracle (the old constructor) → the claude kind is never reaped.
  const j2 = new ProcessJanitor(() => new Set());
  j2.scan = () => parseProcessTable(table(row(300, 77, agentArgv('ses_dead'))), UID, SELF);
  process.kill = () => { throw new Error('must not signal without a pane oracle'); };
  try { j2.sweep(); const r = j2.sweep(); assert.strictEqual(r.claude, 0, 'unknown liveness is never a kill'); }
  finally { process.kill = realKill; }
}

console.log('✓ process janitor: orphaned agent shells + pane-less claude/agy/codex reaped; live tenants, other uids and in-flight tool calls untouched');
