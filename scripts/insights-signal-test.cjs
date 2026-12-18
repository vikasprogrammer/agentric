#!/usr/bin/env node
/* Insights signal test (docs/insights-revisit.md, Step 0) — a number that DMs a human must not be derived
 * from `success / sessions`.
 *
 * That ratio divides SELF-REPORTED successes by ALL sessions, so its complement is dominated by runs that
 * never called `report` at all. On live data (2026-08-08): northwind logged 334 `session.ended` with no
 * outcome against 302 `session.reported` in 30 days, and ONE reported failure in 329 reports lifetime
 * (globex: 6 in 1830). Both tenants computed ~55% "success" and broadcast it four ways. Three of those
 * channels (the injected guidance line, the config recommendation, the shared memory Insight) were
 * deleted with the old Insights page in v0.514.0; the proactive alerts remain, and this pins the
 * `success-drop` alert shut against a reporting swing. */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-insights-signal-'));
process.env.AGENT_OS_HOME = HOME;          // ⚠ never let loadAgentOS() resolve to the live ./data home
process.env.AGENT_OS_TENANT = 'testco';
delete process.env.AGENT_OS_SECRET_KEY;

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d ? ' — ' + d : ''}`));

const { loadAgentOS } = require(path.join(ROOT, 'dist/kernel.js'));
const { detectAlerts } = require(path.join(ROOT, 'dist/edge/alerts.js'));

const NOW = Date.now();
const DAY = 24 * 3600_000;

console.log('\n\x1b[1mInsights signal — no DM\'d number off `success / sessions`\x1b[0m');

// ── The success-drop alert ──────────────────────────────────────────────────────────────────────
{
  const aos = loadAgentOS();
  let n = 0;
  /** One terminated run. `reported` false ⇒ it ended WITHOUT an outcome — the live majority case. */
  const mkRun = (ageDays, reported) => {
    const id = 'ts_' + (++n), at = NOW - ageDays * DAY;
    aos.db.prepare("INSERT INTO term_sessions (id,agent,title,task,tmux,status,headless,spawned_by,created_at,updated_at) VALUES (?,?,'t','x',?,'done',1,'m_alice',?,?)")
      .run(id, 'worker', 'aos-' + id, at, at + 60_000);
    aos.db.prepare("INSERT INTO audit_events (ts,tenant,run_id,principal,type,data) VALUES (?,?,?,'agent:worker','session.ended',?)")
      .run(at + 60_000, aos.tenant, id, JSON.stringify(reported ? { outcome: 'success' } : {}));
  };
  // Prior week: 20 runs, 18 reported success (90%). This week: 20 runs, 4 reported (20%) — a 70-point
  // "collapse" in which NOTHING failed; 16 runs merely exited without calling `report`.
  for (let i = 0; i < 20; i++) mkRun(9, i < 18);
  for (let i = 0; i < 20; i++) mkRun(2, i < 4);

  const alerts = detectAlerts(aos, NOW);
  assert(!alerts.some((a) => a.key === 'success-drop'), 'no success-drop alert on a 70-point reporting swing with zero failures', JSON.stringify(alerts.map((a) => a.key)));
  assert(!alerts.some((a) => a.key === 'agent-low:worker'), 'no agent-low either — that gate needs real reported failures');
}

fs.rmSync(HOME, { recursive: true, force: true });
console.log(`\n${fail ? '\x1b[31m' : '\x1b[32m'}${pass} passed, ${fail} failed\x1b[0m\n`);
process.exit(fail ? 1 : 0);
