#!/usr/bin/env node
/* The agent scorecard (docs/eval-plan.md, src/edge/scorecard.ts).
 *
 * What it must get right, each pinned below:
 *   - a change is called only on evidence (sample, interval, effect size);
 *   - "like with like": a shift towards harder work is NOT a worse agent (the Simpson case);
 *   - one card when an agent turns degrading, none on the next sweep, closed when it recovers. */
const fs = require('fs');
const os_ = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os_.tmpdir(), 'aos-scorecard-test-'));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';
delete process.env.AGENT_OS_SECRET_KEY;

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d ? ' — ' + d : ''}`));

const { loadAgentOS } = require(path.join(ROOT, 'dist/kernel.js'));
const SC = require(path.join(ROOT, 'dist/edge/scorecard.js'));
const aos = loadAgentOS();
const DAY = 86_400_000;
const NOW = Date.now();
let n = 0;

/** One finished, reporting automation run `daysAgo` days back. */
function run(agent, daysAgo, outcome, trigger = 'automation:au_main') {
  const id = 'ts_' + (++n);
  const at = NOW - daysAgo * DAY;
  aos.db.prepare(
    'INSERT INTO term_sessions (id,agent,title,task,tmux,status,headless,spawned_by,created_at,updated_at,claude_session_id,outcome,tool_calls,active_ms,cost_usd,gov_approvals,gov_denied) ' +
      'VALUES (?,?,?,?,?,?,1,?,?,?,?,?,?,?,?,?,?)',
  ).run(id, agent, 't', 'x', 'aos-' + id, 'done', trigger, at, at + 300_000, 'cs_' + id, outcome, 12, 300_000, 0.5, 1, 0);
}
/** `k` runs spread over [from, to) days ago, `ok` of them successful. */
function batch(agent, from, to, k, ok, trigger) {
  for (let i = 0; i < k; i++) run(agent, from - ((from - to) * (i + 0.5)) / k, i < ok ? 'success' : 'failure', trigger);
}

console.log('\n\x1b[1mScorecard — is each agent getting better or worse?\x1b[0m');

// ── the arithmetic ────────────────────────────────────────────────────────────────────────────────
{
  const w = SC.wilson(8, 10);
  assert(w.lo > 0.44 && w.lo < 0.5 && w.hi > 0.94 && w.hi < 0.97, 'Wilson interval for 8/10 is about 49%–94%', JSON.stringify(w));
  assert(SC.wilson(0, 0) === null, 'no trials, no interval');

  // Simpson: both kinds of work hold steady inside themselves; the mix shifts to the hard kind.
  const sd = SC.stratifiedDiff([
    { s1: 9, d1: 10, s2: 36, d2: 40 },   // easy: 90% → 90%, now rarer
    { s1: 20, d1: 40, s2: 5, d2: 10 },   // hard: 50% → 50%, now common
  ]);
  assert(Math.abs(sd.diff) < 1e-9, 'a shift to harder work, steady within each kind, is no change', String(sd.diff));
  // The raw rates would have said it fell 82% → 58%.
  assert(sd.lo < 0 && sd.hi > 0, '…and its interval straddles zero');

  const v = (diff, lo, hi, r = 40, b = 40) => SC.verdictOf({ diff, lo, hi, comparableRecent: r, comparableBaseline: b, coverage: 1 }).verdict;
  assert(v(-0.3, -0.45, -0.15) === 'degrading', 'a clear 30-point drop is degrading');
  assert(v(0.3, 0.15, 0.45) === 'improving', 'a clear 30-point rise is improving');
  assert(v(-0.3, -0.6, 0.02) === 'steady', 'an interval touching zero is not called');
  assert(v(-0.06, -0.09, -0.03) === 'steady', 'a real but small (6-point) change is not worth calling');
  assert(v(-0.5, -0.7, -0.3, 10, 40) === 'too-few-runs', 'under 15 comparable conversations in a window, no verdict');
  assert(SC.verdictOf(null).verdict === 'too-few-runs', 'nothing to compare, no verdict');
}

// ── end to end over recorded runs ─────────────────────────────────────────────────────────────────
{
  batch('steady', 42, 14, 40, 36);      // 90% before
  batch('steady', 14, 0, 20, 18);       // 90% after
  batch('worse', 42, 14, 40, 38);       // 95% before
  batch('worse', 14, 0, 30, 12);        // 40% after
  batch('thin', 42, 14, 6, 6);
  batch('thin', 14, 0, 5, 0);           // looks terrible, but 5 runs
  // Mix shift: a new hard automation appears only recently; the old one is unchanged.
  batch('mixed', 42, 14, 40, 36, 'automation:au_easy');
  batch('mixed', 14, 0, 20, 18, 'automation:au_easy');
  batch('mixed', 14, 0, 40, 10, 'automation:au_hard');
  // Retro and chat runs are not the agent's work.
  for (let i = 0; i < 10; i++) run('steady', 3, 'failure', 'retro:rtr_' + i);

  const sc = SC.buildScorecard(aos, { now: NOW });
  const by = Object.fromEntries(sc.agents.map((a) => [a.agent, a]));
  assert(sc.scorer >= 2, 'the scorecard names the scorer version', String(sc.scorer));
  assert(by.steady.verdict === 'steady', 'a steady agent reads steady', by.steady.why);
  assert(by.steady.recent.n === 20, 'retro runs are not scored as the agent\'s work', String(by.steady.recent.n));
  assert(by.worse.verdict === 'degrading', 'a 95% → 40% drop reads degrading', by.worse.why);
  assert(by.thin.verdict === 'too-few-runs', '5 recent runs are too few, however bad', by.thin.why);
  assert(by.mixed.verdict === 'steady', 'new, harder work is not the agent getting worse', by.mixed.why);
  assert(by.mixed.change.coverage < 0.5, '…and the scorecard says most recent work had nothing to compare to', String(by.mixed.change.coverage));
  assert(sc.agents[0].agent === 'worse', 'the worst news is listed first');
  assert(by.worse.weeks.length === 6 && by.worse.weeks[5].rate < by.worse.weeks[0].rate, 'six weekly cells, oldest first');
  assert(Math.abs(by.worse.recent.costPerSuccess - 0.5 * 30 / 12) < 1e-9, 'cost per success = all spend ÷ successes (failures are paid for too)', String(by.worse.recent.costPerSuccess));
  assert(by.worse.recent.approvalsPerRun === 1, 'approvals per run');

  // ── the card: once on the turn, quiet after, closed on recovery ──
  const posted = [], closed = [];
  const tm = {
    postSystemCard: (c) => { posted.push(c); return 'msg_' + posted.length; },
    closeSystemCards: (topic, status, except) => { closed.push({ topic, except }); return 0; },
  };
  let r = SC.reviewScorecard(aos, tm, NOW, sc);
  assert(posted.length === 1 && posted[0].topic === 'scorecard-worse', 'one card, for the degrading agent only', JSON.stringify(posted.map((p) => p.topic)));
  assert(/worse is doing worse/.test(posted[0].title) && /95%/.test(posted[0].body) && /40%/.test(posted[0].body), 'the card names the before and after rates', posted[0].body);
  assert(posted[0].args.route === 'insights' && posted[0].args.detail === 'scorecard:worse', 'the card opens the agent on the scorecard');
  r = SC.reviewScorecard(aos, tm, NOW + 3600_000, sc);
  assert(posted.length === 1, 'the next sweep does not card it again');
  const recovered = { ...sc, agents: sc.agents.map((a) => (a.agent === 'worse' ? { ...a, verdict: 'steady' } : a)) };
  r = SC.reviewScorecard(aos, tm, NOW + 7200_000, recovered);
  assert(r.find((x) => x.agent === 'worse').closed && closed.some((c) => c.topic === 'scorecard-worse' && !c.except), 'recovery closes the card');
  SC.reviewScorecard(aos, tm, NOW + 10800_000, sc);
  assert(posted.length === 2, 'a second fall cards again');
  const audits = aos.db.prepare("SELECT COUNT(*) AS c FROM audit_events WHERE type = 'scorecard.reviewed'").get().c;
  assert(audits === 3, 'only transitions are audited (fall, recover, fall)', String(audits));
}

// ── layer 2: what followed each day of changes ────────────────────────────────────────────────────
{
  const { effectLines } = require(path.join(ROOT, 'dist/edge/retro.js'));
  const conv = (daysAgo, ok, trigger = 'automation:au_x') => ({ convoId: 'c' + Math.random(), agent: 'a', verdict: ok ? 'success' : 'failure', basis: 'reported', runs: 1, at: NOW - daysAgo * DAY, trigger });
  const list = [];
  for (let i = 0; i < 20; i++) list.push(conv(30 - i * 0.5, i % 10 !== 0));   // 90% before day 20
  for (let i = 0; i < 20; i++) list.push(conv(19 - i * 0.5, i % 5 < 2));      // 40% after
  const mark = (daysAgo, rev, kind = 'retro', summary = 'retro 2026-12-01: tighten step 3') => ({ at: NOW - daysAgo * DAY, rev, kind, author: 'owner@x', summary });
  const pts = SC.changeEffects(list, [mark(19.8, 1), mark(19.7, 2, 'person', 'shorter intro')], NOW);
  assert(pts.length === 1 && pts[0].revs.join() === '1,2', "one day's changes are one change point (retros apply several at once)");
  assert(pts[0].verdict === 'worse' && pts[0].before.success === 18 && pts[0].after.success === 8, 'a 90% → 40% fall after a change reads worse', JSON.stringify(pts[0]));
  const early = SC.changeEffects(list, [mark(1, 3)], NOW)[0];
  assert(early.verdict === 'too-early', 'a change from yesterday with little work since is too early', early.verdict);
  const two = SC.changeEffects(list, [mark(19.8, 1), mark(15, 4)], NOW);
  assert(two.find((p) => p.revs[0] === 1).overlaps === 1, 'a later change inside the after-window is counted as an overlap');
  assert(two[0].revs[0] === 4, 'newest change day first');
  const lines = effectLines(pts);
  assert(lines.length === 3 && /WORSE/.test(lines[1]) && /18\/20 → 8\/20/.test(lines[1]) && /tighten step 3/.test(lines[1]) && !/retro 2026/.test(lines[1]), 'the retro pack names the change, the numbers and WORSE', lines.join('\n'));
  assert(/Proposing the old text back/.test(lines[2]), '…and tells the retro what to do about it');
  assert(effectLines([]).length === 0, 'no changes, no section');
}

fs.rmSync(HOME, { recursive: true, force: true });
console.log(`\nscorecard: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
