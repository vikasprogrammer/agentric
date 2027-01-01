#!/usr/bin/env node
/* The weekly automation review, numbers pass (docs/insights-plan.md § Automation review,
 * src/edge/automation-review.ts).
 *
 * What it must get right, each pinned below:
 *   - spend is per conversation (max of its runs), attributed to the week the conversation started;
 *   - firings are judged against the schedule in force: a schedule edited mid-week does not misfire;
 *   - each flag fires on its evidence and not below its sample;
 *   - a console edit is audited (`automation.updated`) with the fields that changed;
 *   - one card a week, only when something is flagged. */
const fs = require('fs');
const os_ = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os_.tmpdir(), 'aos-automation-review-test-'));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';
delete process.env.AGENT_OS_SECRET_KEY;

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d ? ' — ' + d : ''}`));

const { loadAgentOS } = require(path.join(ROOT, 'dist/kernel.js'));
const AR = require(path.join(ROOT, 'dist/edge/automation-review.js'));
const { parseCron } = require(path.join(ROOT, 'dist/edge/automations.js'));
const aos = loadAgentOS();
const DAY = 86_400_000;
const NOW = Date.now();
let n = 0;

function auto(id, agent, type, schedule, opts = {}) {
  aos.db.prepare('INSERT INTO automations (id, agent_id, name, type, schedule, secret, task, enabled, created_by, created_at, last_fired_at, mode, precheck) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, agent, opts.name ?? id, type, schedule, 'k', 'do it', opts.enabled === false ? 0 : 1, 'owner', opts.createdAt ?? NOW - 60 * DAY, opts.lastFiredAt ?? null, 'headless', opts.precheck ?? null);
}
/** One finished run of automation `a`, `daysAgo` days back. */
function run(a, agent, daysAgo, o = {}) {
  const id = 'ts_' + (++n);
  const at = NOW - daysAgo * DAY;
  aos.db.prepare(
    'INSERT INTO term_sessions (id,agent,title,task,tmux,status,headless,spawned_by,created_at,updated_at,claude_session_id,outcome,tool_calls,active_ms,cost_usd,gov_approvals,gov_denied) ' +
      'VALUES (?,?,?,?,?,?,1,?,?,?,?,?,?,?,?,?,?)',
  ).run(id, agent, 't', 'x', 'aos-' + id, 'done', o.spawnedBy ?? `automation:${a}`, at, at + 300_000, o.convo ?? 'cs_' + id, o.outcome ?? 'success', o.toolCalls ?? 12, 300_000, o.cost ?? 1, o.approvals ?? 0, o.denied ?? 0);
  return id;
}
function event(type, daysAgo, data) {
  aos.audit.append({ ts: NOW - daysAgo * DAY, runId: '-', tenant: aos.tenant, principal: 'scheduler', type, data });
}

console.log('\n\x1b[1mAutomation review — the weekly numbers pass\x1b[0m');

// ── cron arithmetic ───────────────────────────────────────────────────────────────────────────────
{
  const hourly = parseCron('0 * * * *');
  assert(AR.cronOccurrences(hourly, NOW - DAY, NOW) === 24, 'an hourly schedule fires 24 times a day');
  assert(AR.cronOccurrences(parseCron('0 9 * * 1'), NOW - 7 * DAY, NOW) === 1, 'a weekly schedule fires once a week');
  assert(AR.cronOccurrences(hourly, NOW, NOW - DAY) === 0, 'an empty window has no occurrences');
}

// ── end to end ────────────────────────────────────────────────────────────────────────────────────
{
  // A healthy daily sweep: 7 runs this week, 7 last week, $1 each, all fired on time.
  auto('au_ok', 'ops', 'cron', '0 */24 * * *');
  for (let d = 0; d < 14; d++) { run('au_ok', 'ops', d + 0.5); event('automation.fired', d + 0.5, { automation: 'au_ok' }); }

  // A resumed conversation: three runs of one transcript cost $4 in all (cumulative), not $9.
  auto('au_resume', 'ops', 'webhook', null, { lastFiredAt: NOW - DAY });
  run('au_resume', 'ops', 2, { convo: 'cs_r', cost: 2 });
  run('au_resume', 'ops', 1.9, { convo: 'cs_r', cost: 3, spawnedBy: 'poke:x' });
  run('au_resume', 'ops', 1.8, { convo: 'cs_r', cost: 4, spawnedBy: 'poke:x' });

  // Costly and rising ($6 → $24), asks a person every run.
  auto('au_cost', 'ads', 'cron', '0 */2 * * *', { lastFiredAt: NOW });
  for (let i = 0; i < 3; i++) run('au_cost', 'ads', 8 + i, { cost: 2 });
  for (let i = 0; i < 12; i++) run('au_cost', 'ads', 0.2 + i * 0.5, { cost: 2, approvals: 1 });
  // Its schedule was changed 2 days ago: firings before that must not count as off-schedule.
  event('automation.updated', 2, { automation: 'au_cost', fields: ['schedule'] });
  for (let i = 0; i < 24; i++) event('automation.fired', (i + 0.5) / 12, { automation: 'au_cost' });

  // Does nothing: most runs make no tool calls; no pre-check.
  auto('au_idle', 'scout', 'cron', '0 */24 * * *');
  for (let d = 0; d < 6; d++) { run('au_idle', 'scout', d + 0.5, { toolCalls: d < 4 ? 0 : 5, outcome: d < 4 ? null : 'success' }); event('automation.fired', d + 0.5, { automation: 'au_idle' }); }

  // A pre-check re-run for the same occurrence after a restart counts once.
  auto('au_pc', 'ops', 'cron', '0 */24 * * *', { precheck: 'exit 1' });
  for (let d = 0; d < 7; d++) event('automation.precheck.skipped', d + 0.5, { automation: 'au_pc', due: 1000 + d });
  event('automation.precheck.skipped', 0.4, { automation: 'au_pc', due: 1000 });

  // Misses most of its schedule (6-hourly = 28 a week; fired 5, 2 skipped because busy).
  auto('au_missed', 'ops', 'cron', '0 */6 * * *');
  for (let i = 0; i < 5; i++) { run('au_missed', 'ops', i + 0.3); event('automation.fired', i + 0.3, { automation: 'au_missed' }); }
  event('automation.skipped', 1, { automation: 'au_missed', reason: 'previous session still running (ts_1)' });
  event('automation.skipped', 2, { automation: 'au_missed', reason: 'previous session still running (ts_2)' });

  // Failing and refused.
  auto('au_fail', 'ops', 'webhook', null, { lastFiredAt: NOW });
  for (let i = 0; i < 4; i++) run('au_fail', 'ops', i + 0.5, { outcome: i < 3 ? 'failure' : 'success', denied: 2 });

  // A webhook that has not fired in 20 days; and one created yesterday (too new to be quiet).
  auto('au_quiet', 'ops', 'webhook', null, { lastFiredAt: NOW - 20 * DAY });
  auto('au_new', 'ops', 'webhook', null, { createdAt: NOW - DAY });
  // Off and idle for two weeks: not listed.
  auto('au_gone', 'ops', 'cron', '0 9 * * *', { enabled: false });
  // A one-shot is never listed.
  auto('au_once', 'ops', 'once', null);

  const r = AR.buildAutomationReview(aos, { now: NOW });
  const get = (id) => r.automations.find((a) => a.id === id);
  const kinds = (id) => (get(id)?.flags ?? []).map((f) => f.kind).sort().join(',');

  assert(!get('au_gone') && !get('au_once'), 'a switched-off idle automation and a one-shot are not listed');
  assert(get('au_ok') && get('au_ok').week.conversations === 7 && get('au_ok').prior.conversations === 7, 'runs split into this week and the week before', JSON.stringify(get('au_ok')?.week));
  assert(get('au_ok').flags.length === 0, 'a healthy sweep has no flags', kinds('au_ok'));
  assert(get('au_ok').week.expected === 7, 'a daily cron is expected 7 times this week', String(get('au_ok').week.expected));
  const res = get('au_resume');
  assert(res.week.spendUsd === 4 && res.week.runs === 3 && res.week.conversations === 1, 'a resumed conversation costs its max, once', JSON.stringify({ s: res.week.spendUsd, r: res.week.runs, c: res.week.conversations }));

  assert(kinds('au_cost') === 'cost-up,needs-people', 'rising spend and an approval every run are flagged', kinds('au_cost'));
  assert(get('au_cost').week.expected <= 25, 'expected firings count only since the schedule edit', String(get('au_cost').week.expected));
  assert(!kinds('au_cost').includes('off-schedule') && get('au_cost').week.startedInForce === 24, 'firings before the edit are not held against the new schedule', JSON.stringify({ e: get('au_cost').week.expected, s: get('au_cost').week.startedInForce }));
  assert(/schedule or switch changed/.test(get('au_cost').flags.find((f) => f.kind === 'cost-up').why), 'the cost flag mentions the edit');

  assert(kinds('au_idle') === 'did-nothing', 'mostly no-tool-call runs are flagged did-nothing', kinds('au_idle'));
  assert(/pre-check could skip/.test(get('au_idle').flags[0].why), '…and suggests a pre-check when it has none');

  const missed = get('au_missed').flags.find((f) => f.kind === 'off-schedule');
  assert(missed && /never started/.test(missed.why) && /2 skipped because the previous run was still going/.test(missed.why), 'missed firings are flagged with the busy skips named', missed?.why);

  assert(get('au_pc').week.precheckSkipped === 7 && !get('au_pc').flags.length, 'a re-checked occurrence counts once', String(get('au_pc').week.precheckSkipped));
  assert(kinds('au_fail') === 'failing,refused', 'failing runs and gate refusals are flagged', kinds('au_fail'));
  assert(kinds('au_quiet') === 'quiet', 'an event trigger silent for 14 days is quiet', kinds('au_quiet'));
  assert(!get('au_new').flags.length, 'a trigger created yesterday is not quiet yet');

  assert(r.automations[0].flags.length > 0, 'flagged automations are listed first');
  assert(Math.abs(r.spendUsd - r.automations.reduce((s, a) => s + a.week.spendUsd, 0)) < 1e-9, 'the total is the sum of the rows');

  // Below the sample, no rate flags: 2 no-op runs are not "did nothing".
  const week = (o) => ({ from: NOW - 7 * DAY, to: NOW, runs: 2, conversations: 2, spendUsd: 0, outcomes: { success: 0, waiting: 0, partial: 0, incomplete: 0, noop: 2, failure: 0, abandoned: 0, unknown: 0, ...o }, approvals: 2, refused: 2, fired: 2, precheckSkipped: 0, busySkipped: 0, expected: null, startedInForce: null });
  const few = AR.flagsFor({ type: 'webhook', enabled: true, precheck: false, lastFiredAt: NOW, scheduleSince: 0, createdAt: 0 }, week({}), week({}), NOW);
  assert(few.length === 0, 'two runs are too few for any rate flag', few.map((f) => f.kind).join(','));

  // ── the weekly card ──
  const posted = [], closed = [];
  const tm = { postSystemCard: (c) => { posted.push(c); return 'msg_' + posted.length; }, closeSystemCards: (t) => { closed.push(t); return 0; } };
  const first = AR.postAutomationReview(aos, tm, NOW, r);
  assert(first && first.posted && posted.length === 1, 'the first sweep posts one card');
  assert(/to look at/.test(posted[0].title) && posted[0].audience.kind === 'admins' && posted[0].args.detail === 'automations', 'the card is for admins and links Insights → Automations', posted[0].title);
  assert(AR.postAutomationReview(aos, tm, NOW + 3600_000, r) === null, 'an hour later nothing is posted again');
  assert(AR.postAutomationReview(aos, tm, NOW + 8 * DAY, { ...r, flagged: 0, automations: [] }).posted === false && posted.length === 1, 'a week later with nothing flagged: no card, last one closed');
}

// ── console edits are audited ─────────────────────────────────────────────────────────────────────
{
  const { Automations } = require(path.join(ROOT, 'dist/edge/automations.js'));
  const autos = new Automations(aos, { isAlive: () => false });
  auto('au_edit', 'ops', 'cron', '0 9 * * *', { name: 'edit me' });
  const a = { id: 'au_edit' };
  autos.update(a.id, { schedule: '0 10 * * *', enabled: false });
  const ev = aos.db.prepare("SELECT data FROM audit_events WHERE type = 'automation.updated' ORDER BY ts DESC LIMIT 1").get();
  const d = ev ? JSON.parse(ev.data) : {};
  assert(d.automation === a.id && d.fields.includes('schedule') && d.fields.includes('enabled') && d.from === '0 9 * * *' && d.to === '0 10 * * *', 'an edit records which fields changed', ev?.data);
  const before = aos.db.prepare("SELECT COUNT(*) c FROM audit_events WHERE type = 'automation.updated'").get().c;
  autos.update(a.id, { schedule: '0 10 * * *' });
  assert(aos.db.prepare("SELECT COUNT(*) c FROM audit_events WHERE type = 'automation.updated'").get().c === before, 'a save that changes nothing records nothing');
}

fs.rmSync(HOME, { recursive: true, force: true });
console.log(`\n${fail ? '\x1b[31m' : '\x1b[32m'}automation-review: ${pass} passed, ${fail} failed\x1b[0m`);
process.exit(fail ? 1 : 0);
