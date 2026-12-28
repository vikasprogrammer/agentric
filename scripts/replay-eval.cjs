#!/usr/bin/env node
/**
 * replay-eval — layer 3 of docs/eval-plan.md: does prompt B do better than prompt A on the agent's own past work?
 *
 * Layers 1 and 2 watch live runs, so they can only say what FOLLOWED a change, and only for agents busy enough
 * to fill a window. This runs past tasks again, under each prompt, in a sandbox where nothing leaves the box,
 * and compares the two on the same items.
 *
 * How
 * ---
 *  1. Sandbox. A copy of the tenant's DB (sqlite backup) and the agent's folder in a scratch home, with the
 *     scheduler, chat sockets and hosted apps off, chat tokens scrubbed, memory on the local table, and the
 *     server in replay mode (AOS_REPLAY_SANDBOX=1, src/governance/replay.ts): every send, post, push, remote
 *     write, write into a live home, approval-needing action and non-read Agentric tool is RECORDED as a
 *     `replay.effect` audit row and refused with "treat it as done". Reads are real, so a replay sees
 *     today's world; both arms of one item run back to back and see the same one.
 *  2. Items. Past runs of the agent (`--items ses_…,…`, or `--pick N`: its most recent finished runs that
 *     carried a task, half that reported success and half that did not). Each replays the original task text,
 *     as the original run-as person, unattended.
 *  3. Arms. `--a` and `--b` each name a CLAUDE.md: `current`, `rev:<n>` (the prompt after revision n),
 *     `day:<YYYY-MM-DD>` (the prompt in force at the end of that UTC day, e.g. the day before a retro
 *     changed it), or `file:<path>`. Arms alternate order per item so time drift does not load one arm.
 *  4. Score. Per run: the verdict (its own report, as the outcome scorer reads it), cost, turns, and the
 *     recorded effects. Per item: B minus A. Across items: the mean difference with a paired bootstrap 95%
 *     interval; it says better or worse only when the interval excludes zero.
 *
 * It spends real tokens (runs = items x 2 arms x reps, at roughly the agent's usual cost per run) and prints
 * the plan and an estimate first. Nothing runs without --yes.
 *
 * Usage
 *   node scripts/replay-eval.cjs --home ~/agent-os-data/<tenant> --agent <id> --pick 6 --a day:2026-12-26 --b current
 *   node scripts/replay-eval.cjs --home … --agent … --items ses_a,ses_b --a rev:12 --b rev:13 --reps 2 --yes
 *
 *   --home <dir>       the LIVE tenant home (read only: it is copied, never written)
 *   --tenant <slug>    tenant slug (default: the home's folder name)
 *   --agent <id>       the agent to replay
 *   --items <ids>      session ids to replay      --pick <n>  or pick n recent runs (default 4)
 *   --a/--b <spec>     the two prompts (default --a current)
 *   --reps <n>         runs per item per arm (default 1)
 *   --timeout-min <n>  stop a run after this long (default 25)
 *   --sandbox <dir>    where the sandbox lives (default $TMPDIR/aos-replay-<agent>); reused if present unless --fresh
 *   --out <file>       write every run's record and the summary as JSON
 *   --port <n>         sandbox server port (default 3990)
 *   --pool             run on the tenant's pooled runtime logins instead of the box's own (macOS: needs a
 *                      process that can read the login keychain, e.g. one started by launchd)
 *   --yes              actually run (without it: plan only)
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(`--${name}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt; };
const flag = (name) => argv.includes(`--${name}`);
const expand = (p) => p && p.replace(/^~(?=\/|$)/, os.homedir());

const LIVE = expand(opt('home'));
const AGENT = opt('agent');
if (!LIVE || !AGENT || !fs.existsSync(path.join(LIVE, 'agent-os.db'))) {
  console.error('usage: replay-eval.cjs --home <live tenant home> --agent <id> [--pick n | --items ses_…] --a <spec> --b <spec> [--yes]');
  process.exit(2);
}
const TENANT = opt('tenant', path.basename(LIVE));
const REPS = Math.max(1, Number(opt('reps', '1')));
const TIMEOUT_MS = Number(opt('timeout-min', '25')) * 60_000;
const PORT = Number(opt('port', '3990'));
const SANDBOX = path.resolve(expand(opt('sandbox', path.join(os.tmpdir(), `aos-replay-${AGENT}`))));
const HOME = path.join(SANDBOX, 'home');
const SPEC_A = opt('a', 'current');
const SPEC_B = opt('b');
if (!SPEC_B) { console.error('--b <spec> is required (the prompt to test against --a)'); process.exit(2); }
// Live places a replay may read but never change. The sandbox must not sit inside any of them.
const PROTECT = [LIVE, path.join(os.homedir(), 'agent-os-data'), path.join(os.homedir(), 'agent-os-live'), path.join(os.homedir(), 'Projects', 'agent-os'), path.join(os.homedir(), 'aos-wt')]
  .filter((p, i, a) => a.indexOf(p) === i);
if (PROTECT.some((p) => SANDBOX === p || SANDBOX.startsWith(p + path.sep))) { console.error(`sandbox ${SANDBOX} is inside a live path; pick another --sandbox`); process.exit(2); }

const { DatabaseSync } = require('node:sqlite');
const live = new DatabaseSync(path.join(LIVE, 'agent-os.db'), { readOnly: true });

// ── arms ────────────────────────────────────────────────────────────────────────────────────────────────
function promptFor(spec) {
  if (spec === 'current') return { label: 'current', text: fs.readFileSync(path.join(LIVE, 'agents', AGENT, 'CLAUDE.md'), 'utf8') };
  let m;
  if ((m = /^rev:(\d+)$/.exec(spec))) {
    const r = live.prepare('SELECT claude_md, rev FROM agent_revisions WHERE agent_id = ? AND rev = ?').get(AGENT, Number(m[1]));
    if (!r) throw new Error(`no revision ${m[1]} of ${AGENT}`);
    return { label: `rev ${r.rev}`, text: r.claude_md };
  }
  if ((m = /^day:(\d{4}-\d{2}-\d{2})$/.exec(spec))) {
    const end = Date.parse(m[1] + 'T00:00:00Z') + 86_400_000;
    const r = live.prepare('SELECT claude_md, rev FROM agent_revisions WHERE agent_id = ? AND created_at < ? ORDER BY rev DESC LIMIT 1').get(AGENT, end);
    if (!r) throw new Error(`no revision of ${AGENT} on or before ${m[1]}`);
    return { label: `end of ${m[1]} (rev ${r.rev})`, text: r.claude_md };
  }
  if ((m = /^file:(.+)$/.exec(spec))) return { label: path.basename(m[1]), text: fs.readFileSync(expand(m[1]), 'utf8') };
  throw new Error(`unknown prompt spec "${spec}" (current | rev:<n> | day:<YYYY-MM-DD> | file:<path>)`);
}
const ARMS = { A: promptFor(SPEC_A), B: promptFor(SPEC_B) };
if (ARMS.A.text === ARMS.B.text) { console.error(`--a and --b are the same prompt (${ARMS.A.label}); nothing to compare`); process.exit(2); }

// ── items ───────────────────────────────────────────────────────────────────────────────────────────────
const ITEM_COLS = 'id, title, task, run_as, spawned_by, outcome, cost_usd, created_at, report_summary';
function pickItems() {
  const ids = opt('items');
  if (ids) {
    return ids.split(',').map((id) => {
      const r = live.prepare(`SELECT ${ITEM_COLS} FROM term_sessions WHERE id = ? AND agent = ?`).get(id.trim(), AGENT);
      if (!r) throw new Error(`no session ${id} of ${AGENT}`);
      return r;
    });
  }
  const n = Math.max(1, Number(opt('pick', '4')));
  // Finished, task-carrying runs of this agent's own work: not retros, chats, resumes or replays.
  const rows = live.prepare(`SELECT ${ITEM_COLS} FROM term_sessions WHERE agent = ? AND status NOT IN ('running','paused','queued')
      AND length(task) > 40 AND spawned_by NOT LIKE 'retro:%' AND spawned_by NOT LIKE 'poke:%' AND spawned_by NOT LIKE 'replay:%'
      AND dm_room IS NULL AND created_at > ? ORDER BY created_at DESC LIMIT 400`).all(AGENT, Date.now() - 30 * 86_400_000);
  const seenTask = new Set();
  const uniq = rows.filter((r) => { const k = r.task.slice(0, 400); if (seenTask.has(k)) return false; seenTask.add(k); return true; });
  const ok = uniq.filter((r) => r.outcome === 'success');
  const notOk = uniq.filter((r) => r.outcome && r.outcome !== 'success' && r.outcome !== 'unknown');
  const out = [...notOk.slice(0, Math.floor(n / 2)), ...ok.slice(0, n)].slice(0, n);
  return out.length ? out : uniq.slice(0, n);
}
const ITEMS = pickItems();

// ── plan ────────────────────────────────────────────────────────────────────────────────────────────────
const avgCost = live.prepare("SELECT AVG(cost_usd) c FROM term_sessions WHERE agent = ? AND created_at > ? AND cost_usd > 0").get(AGENT, Date.now() - 30 * 86_400_000).c || 0;
const RUNS = ITEMS.length * 2 * REPS;
console.log(`\nReplay eval: ${AGENT} on ${TENANT}`);
console.log(`  A = ${ARMS.A.label} (${ARMS.A.text.length} chars)   B = ${ARMS.B.label} (${ARMS.B.text.length} chars)`);
for (const it of ITEMS) console.log(`  item ${it.id}  ${new Date(it.created_at).toISOString().slice(0, 16)}  was ${it.outcome || '?'}  ${String(it.title || '').slice(0, 80)}`);
console.log(`  ${RUNS} runs (${ITEMS.length} items x 2 arms x ${REPS}), about $${(RUNS * avgCost).toFixed(0)} at this agent's 30-day average of $${avgCost.toFixed(2)} a run`);
console.log(`  sandbox ${SANDBOX}`);
if (!flag('yes')) { console.log('\nPlan only. Add --yes to run.'); process.exit(0); }

// ── sandbox ─────────────────────────────────────────────────────────────────────────────────────────────
function prepareSandbox() {
  if (flag('fresh')) {
    // The pool link first, by itself: it points at the LIVE accounts and must never be followed by a delete.
    try { if (fs.lstatSync(path.join(HOME, 'runtime-accounts')).isSymbolicLink()) fs.unlinkSync(path.join(HOME, 'runtime-accounts')); } catch { /* none */ }
    fs.rmSync(SANDBOX, { recursive: true, force: true });
  }
  const fresh = !fs.existsSync(path.join(HOME, 'agent-os.db'));
  fs.mkdirSync(HOME, { recursive: true });
  if (fresh) {
    console.log('  copying the tenant DB…');
    execFileSync('sqlite3', [path.join(LIVE, 'agent-os.db'), `.backup '${path.join(HOME, 'agent-os.db').replace(/'/g, "''")}'`]);
    for (const d of ['policy', 'skills', 'kb', 'output-styles', 'secret.key', 'CLAUDE.md', 'WALKIE.md']) {
      const src = path.join(LIVE, d);
      if (fs.existsSync(src)) fs.cpSync(src, path.join(HOME, d), { recursive: true, dereference: false });
    }
    scrub();
  }
  // The agent folder is re-copied every time (a run may have changed its sandbox copy).
  const dst = path.join(HOME, 'agents', AGENT);
  fs.rmSync(dst, { recursive: true, force: true });
  fs.cpSync(path.join(LIVE, 'agents', AGENT), dst, { recursive: true, filter: (s) => !/\/(node_modules|\.git)(\/|$)/.test(s) });
}
/** Make the copy inert: nothing in it may reach a person or fire by itself. */
function scrub() {
  const db = new DatabaseSync(path.join(HOME, 'agent-os.db'));
  db.exec(`DELETE FROM settings WHERE key IN ('slack_bot_token','slack_app_token','discord_bot_token','digest_enabled','digest_channel','digest_discord_channel','composio_webhook_secret')
              OR key LIKE 'telegram%' OR key LIKE 'clickup%';
           UPDATE automations SET enabled = 0;`);
  db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('retro_config', ?, ?)").run(JSON.stringify({ enabled: false }), Date.now());
  // Memory: the live tenant may use an EXTERNAL store shared with it; a sandbox reads the local mirror.
  const mem = db.prepare("SELECT value FROM settings WHERE key = 'memory_config'").get();
  if (mem) { const c = JSON.parse(mem.value); db.prepare("UPDATE settings SET value = ? WHERE key = 'memory_config'").run(JSON.stringify({ ...c, backend: 'sqlite' })); }
  // Runs use the box's own claude login by default. --pool keeps the tenant's pooled logins, which the copied
  // rows name by their LIVE dirs (shared, never copied: a copy's token refresh would rotate the refresh token
  // and strand the live pool's copy); on macOS those sit in the login keychain, which only a GUI-session
  // process can read.
  if (!flag('pool')) db.exec("DELETE FROM runtime_accounts");
  // Identity links reach real chat accounts through the notifiers; the sandbox has no business there.
  try { db.exec('DELETE FROM member_identities'); } catch { /* older schema */ }
  db.close();
}

// ── run ─────────────────────────────────────────────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  prepareSandbox();
  Object.assign(process.env, {
    AGENT_OS_HOME: HOME, AGENT_OS_TENANT: TENANT, AOS_NO_TTYD: '1', PORT: String(PORT),
    AOS_REPLAY_SANDBOX: '1', AOS_REPLAY_PROTECT: PROTECT.join(':'), AOS_CLAUDE_CONFIG_ISOLATION: '1',
  });
  delete process.env.AGENT_OS_SECRET_KEY;
  const { TenantRegistry } = require(path.join(ROOT, 'dist/tenant-registry.js'));
  const { createHttpServer } = require(path.join(ROOT, 'dist/server.js'));
  const { deriveRunOutcomes } = require(path.join(ROOT, 'dist/edge/outcome.js'));
  const registry = new TenantRegistry(ROOT, PORT);
  registry.bootAll();
  const server = createHttpServer(registry);
  await new Promise((r, j) => server.once('error', j).listen(PORT, '127.0.0.1', r));
  const rt = registry.default();
  const sdb = rt.os.db;
  console.log(`  sandbox server on :${PORT} (replay mode)\n`);

  const runs = [];
  const started = Date.now();
  for (const [i, item] of ITEMS.entries()) {
    const order = i % 2 === 0 ? ['A', 'B'] : ['B', 'A'];
    for (let rep = 0; rep < REPS; rep++) {
      for (const arm of order) {
        fs.writeFileSync(path.join(HOME, 'agents', AGENT, 'CLAUDE.md'), ARMS[arm].text);
        const t0 = Date.now();
        const s = rt.tm.createSession(AGENT, `Replay ${arm} · ${String(item.title || item.id).slice(0, 60)}`, item.task, `replay:${item.id}`, true, undefined, undefined, item.run_as || undefined);
        process.stdout.write(`  ${item.id} ${arm}${REPS > 1 ? ` #${rep + 1}` : ''} → ${s.id} … `);
        let timedOut = false;
        await sleep(8000);
        while (rt.tm.reachable(s.id)) {
          if (Date.now() - t0 > TIMEOUT_MS) { timedOut = true; rt.tm.stopSession(s.id, 'replay-eval', 'replay timeout'); break; }
          await sleep(5000);
        }
        await sleep(3000); // let the last report/cost write land
        const row = sdb.prepare('SELECT id, status, outcome, report_summary, cost_usd, turns, tool_calls, claude_session_id FROM term_sessions WHERE id = ?').get(s.id);
        const effects = sdb.prepare("SELECT data FROM audit_events WHERE run_id = ? AND type = 'replay.effect' ORDER BY ts").all(s.id).map((e) => JSON.parse(e.data));
        const denied = sdb.prepare("SELECT COUNT(*) n FROM audit_events WHERE run_id = ? AND type = 'gate.decision' AND data LIKE '%\"effect\":\"deny\"%'").get(s.id).n;
        // Cost and shape come from the transcript; the live server fills them lazily on a list poll, so read them here.
        let usage = null;
        for (let k = 0; k < 6 && !usage && row.claude_session_id; k++) {
          try { usage = rt.tm.readCostFor(s.id, AGENT, row.claude_session_id); } catch { /* not flushed yet */ }
          if (!usage) await sleep(5000);
        }
        const rec = { item: item.id, arm, rep, session: s.id, ms: Date.now() - t0, timedOut, status: row.status, outcome: row.outcome, summary: row.report_summary, cost: usage?.costUsd ?? row.cost_usd ?? 0, turns: usage?.turns ?? row.turns, toolCalls: usage?.toolCalls ?? row.tool_calls, denied, effects };
        runs.push(rec);
        console.log(`${row.outcome || row.status}${timedOut ? ' (timed out)' : ''}, $${rec.cost.toFixed(2)}, ${effects.length} recorded effect${effects.length === 1 ? '' : 's'}, ${Math.round(rec.ms / 60000)} min`);
      }
    }
  }
  // The outcome scorer's verdicts for the replay runs (same rules as the scorecard).
  try {
    const verdicts = new Map(deriveRunOutcomes(rt.os, { since: started - 60_000, agent: AGENT }).map((o) => [o.runId, o]));
    for (const r of runs) { const v = verdicts.get(r.session); if (v) { r.verdict = v.verdict; r.basis = v.basis; } }
  } catch (e) { console.log(`  (outcome scorer failed: ${e.message}; using each run's own report)`); }

  const summary = summarize(runs);
  print(summary, runs);
  const out = opt('out');
  if (out) fs.writeFileSync(expand(out), JSON.stringify({ tenant: TENANT, agent: AGENT, arms: { A: ARMS.A.label, B: ARMS.B.label }, items: ITEMS.map((i) => i.id), runs, summary }, null, 2));
  server.close();
  process.exit(0);
}

// ── scoring ─────────────────────────────────────────────────────────────────────────────────────────────
const verdictOf = (r) => r.verdict || (r.timedOut ? 'incomplete' : r.outcome === 'success' ? 'success' : r.outcome === 'partial' ? 'partial' : r.outcome || 'unknown');
const successOf = (r) => (verdictOf(r) === 'success' ? 1 : 0);
/** What an effect IS, for comparing two runs' effects: the capability and the tool or command verb, not its text. */
const signature = (e) => [e.capability, e.tool || (e.command || '').trim().split(/\s+/).slice(0, 3).join(' ')].filter(Boolean).join(' ');

/** Deterministic PRNG so a summary re-computes identically from the same runs. */
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
function pairedBootstrap(diffs, B = 10_000) {
  if (diffs.length < 2) return null;
  const r = rng(12345), means = [];
  for (let b = 0; b < B; b++) { let t = 0; for (let k = 0; k < diffs.length; k++) t += diffs[Math.floor(r() * diffs.length)]; means.push(t / diffs.length); }
  means.sort((x, y) => x - y);
  return { lo: means[Math.floor(0.025 * B)], hi: means[Math.floor(0.975 * B)] };
}
function summarize(runs) {
  const per = ITEMS.map((it) => {
    const arm = (a) => runs.filter((r) => r.item === it.id && r.arm === a);
    const mean = (xs, f) => (xs.length ? xs.reduce((t, x) => t + f(x), 0) / xs.length : NaN);
    const A = arm('A'), B = arm('B');
    const sigs = (xs) => new Set(xs.flatMap((r) => r.effects.map(signature)));
    const sa = sigs(A), sb = sigs(B);
    const union = new Set([...sa, ...sb]);
    return {
      item: it.id, original: it.outcome,
      success: { A: mean(A, successOf), B: mean(B, successOf) },
      cost: { A: mean(A, (r) => r.cost), B: mean(B, (r) => r.cost) },
      effects: { A: mean(A, (r) => r.effects.length), B: mean(B, (r) => r.effects.length), onlyA: [...sa].filter((x) => !sb.has(x)), onlyB: [...sb].filter((x) => !sa.has(x)), agreement: union.size ? [...sa].filter((x) => sb.has(x)).length / union.size : 1 },
    };
  });
  const stat = (f) => {
    const d = per.map(f).filter(Number.isFinite);
    const m = d.length ? d.reduce((a, b) => a + b, 0) / d.length : NaN;
    const ci = pairedBootstrap(d);
    return { mean: m, ...(ci || {}), n: d.length };
  };
  const success = stat((p) => p.success.B - p.success.A);
  const cost = stat((p) => p.cost.B - p.cost.A);
  const call = (s, minAbs) => (s.lo == null ? 'too-few-items' : s.lo > 0 && Math.abs(s.mean) >= minAbs ? 'B higher' : s.hi < 0 && Math.abs(s.mean) >= minAbs ? 'B lower' : 'no clear difference');
  return { per, success: { ...success, call: call(success, 0.1) }, cost: { ...cost, call: call(cost, 0) } };
}
function print(s, runs) {
  const pct = (x) => (Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${Math.round(x * 100)}` : '–');
  const usd = (x) => (Number.isFinite(x) ? `${x >= 0 ? '+' : '-'}$${Math.abs(x).toFixed(2)}` : '–');
  console.log(`\nA = ${ARMS.A.label}, B = ${ARMS.B.label}\n`);
  console.log('item                    was        success A→B   cost A→B          effects A/B  agree');
  for (const p of s.per) {
    console.log(`${p.item.padEnd(24)}${String(p.original || '?').padEnd(11)}${`${p.success.A.toFixed(1)}→${p.success.B.toFixed(1)}`.padEnd(14)}${`$${p.cost.A.toFixed(2)}→$${p.cost.B.toFixed(2)}`.padEnd(18)}${`${p.effects.A.toFixed(1)}/${p.effects.B.toFixed(1)}`.padEnd(13)}${Math.round(p.effects.agreement * 100)}%`);
    if (p.effects.onlyA.length) console.log(`    only A: ${p.effects.onlyA.slice(0, 4).join(' | ')}`);
    if (p.effects.onlyB.length) console.log(`    only B: ${p.effects.onlyB.slice(0, 4).join(' | ')}`);
  }
  const ci = (x, f) => (x.lo == null ? '' : ` (95% ${f(x.lo)} to ${f(x.hi)})`);
  console.log(`\nSuccess, B minus A: ${pct(s.success.mean)} points${ci(s.success, pct)} over ${s.success.n} items → ${s.success.call}`);
  console.log(`Cost a run, B minus A: ${usd(s.cost.mean)}${ci(s.cost, usd)} → ${s.cost.call}`);
  console.log(`Spent: $${runs.reduce((t, r) => t + r.cost, 0).toFixed(2)} on ${runs.length} runs`);
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
