#!/usr/bin/env node
/* What may park a runtime account as rate-limited: the runtime's own refusal, never an agent's words.
 * Live, 2026-12-28: a successful run wrote "no rate limit on the API routes", the pane scan parked a healthy
 * account at 9% weekly use, and with the other account truly exhausted every new run stopped launching. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aos-limit-test-')));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(HOME, 'box');
delete process.env.AGENT_OS_SECRET_KEY;

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  ✓ ${name}`)) : (fail++, console.log(`  ✗ ${name}${d ? ' — ' + d : ''}`));
const { loadAgentOS } = require(path.join(ROOT, 'dist/kernel.js'));
const { TerminalManager } = require(path.join(ROOT, 'dist/terminal.js'));
const { registerTranscriptRoot } = require(path.join(ROOT, 'dist/edge/conversation.js'));

const aos = loadAgentOS();
const tm = new TerminalManager(aos, 'http://127.0.0.1:0', path.join(HOME, 'tmux.sock'));
const dir = path.join(HOME, 'acct');
fs.mkdirSync(path.join(dir, 'projects', 'p'), { recursive: true });
aos.runtimeAccounts.add({ runtime: 'claude-code', name: 'a', kind: 'oauth', configDir: dir });
registerTranscriptRoot(dir);

const say = (text) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
const err = (error, text) => ({ ...say(text), isApiErrorMessage: true, error });
let n = 0;
/** Run detection for a session with this transcript (null = none) and pane. */
const run = (lines, pane) => {
  aos.runtimeAccounts.clearLimit('claude-code', 'a');
  const id = 'ts_' + (++n), convo = `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  aos.db.prepare("INSERT INTO term_sessions (id,agent,title,task,tmux,status,headless,resident,spawned_by,created_at,updated_at,claude_session_id,runtime_account) VALUES (?,?,'t','x',?,'running',1,0,'m_alice',?,?,?,'a')")
    .run(id, 'support-ops', 'aos-' + id, Date.now() - 60_000, Date.now(), convo);
  if (lines) fs.writeFileSync(path.join(dir, 'projects', 'p', `${convo}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  tm.backend.capturePane = () => pane;
  tm.detectUsageLimit(id, 's', 'aos-' + id);
  return id;
};
const acct = () => aos.runtimeAccounts.get('claude-code', 'a');
const types = (id) => aos.db.prepare('SELECT type FROM audit_events WHERE run_id=?').all(id).map((r) => r.type);

(async () => {
  const prose = "There's no rate limit on the API routes and no nginx rate limit.";
  run([say(prose)], prose);
  assert(acct().status !== 'limited', 'an agent writing about rate limits does not park its account');
  run([say("The log says: You've hit your weekly limit")], "You've hit your weekly limit");
  assert(acct().status !== 'limited', 'nor does an agent quoting the banner itself');
  run([say('x'), { type: 'user', message: { role: 'user', content: 'invalid api key' } }, say('done')], 'invalid api key');
  assert(acct().enabled && acct().status !== 'limited', 'nor does auth-failure wording in the output');

  const real = "You've hit your 5-hour limit · resets 11am (UTC)";
  let id = run([say('working'), err('rate_limit', real)], '');
  assert(acct().status === 'limited' && types(id).includes('runtime.account.limited'), "the runtime's own refusal parks it, with no pane left");
  run([err('rate_limit', real), say('picked up again, all done')], real);
  assert(acct().status !== 'limited', 'a refusal the run recovered from does not');
  id = run([err('authentication_failed', 'Login expired · Please run /login')], '');
  assert(types(id).includes('runtime.account.auth_suspect'), 'an auth refusal still goes to account verification', types(id).join(','));
  await new Promise((r) => setTimeout(r, 50));
  aos.runtimeAccounts.setEnabled('claude-code', 'a', true);

  // Reset times, in the shapes real banners use. `at` = when the banner was written.
  const { parseLimitReset } = require(path.join(ROOT, 'dist/edge/limit-reset.js'));
  const reset = (text, at) => { const t = parseLimitReset(text, Date.parse(at)); return t === null ? null : new Date(t).toISOString().slice(0, 16); };
  for (const [text, at, want] of [
    ["You've hit your weekly limit · resets Dec 31, 4am (UTC)", '2026-12-28T05:18:00Z', '2026-12-31T04:00'],
    ["You've hit your weekly limit · resets Dec 23, 2pm (UTC)", '2026-12-18T11:30:00Z', '2026-12-23T14:00'],
    ["You've hit your weekly limit · resets Jan 2, 12am (UTC)", '2026-12-30T10:00:00Z', '2027-01-02T00:00'],
    ["You've hit your weekly limit · resets 6am (UTC)", '2026-12-13T12:41:00Z', '2026-12-14T06:00'],
    ["You've hit your 5-hour limit · resets 11:10am (UTC)", '2026-12-18T07:38:00Z', '2026-12-18T11:10'],
    ["You've hit your 5-hour limit · resets 12:30pm (UTC)", '2026-12-18T12:33:00Z', '2026-12-18T12:30'],
    ["You've hit your session limit · resets 1am (Asia/Calcutta)", '2026-12-28T17:00:00Z', '2026-12-28T19:30'],
    ["You've hit your weekly limit · resets Nov 3 at 9am (America/New_York)", '2026-10-30T12:00:00Z', '2026-11-03T14:00'],
    ["You've hit your weekly limit · resets Mar 3, 9am (UTC)", '2026-12-28T12:00:00Z', null],
    ["You've hit your Opus limit · resets Dec 31, 4am (UTC)", '2026-12-28T12:00:00Z', null],
    ["You've hit your weekly limit · resets 4am (Nowhere/Land)", '2026-12-28T12:00:00Z', null],
    ['usage limit reached', '2026-12-28T12:00:00Z', null],
  ]) assert(reset(text, at) === want, `${text.slice(18)} → ${want ?? 'unknown (1h park)'}`, String(reset(text, at)));

  const day = new Date(Date.now() + 3 * 86_400_000);
  const banner = `You've hit your weekly limit · resets ${day.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })} ${day.getUTCDate()}, 4am (UTC)`;
  run([{ ...err('rate_limit', banner), timestamp: new Date().toISOString() }], '');
  assert(acct().limitedUntil === Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 4), 'a weekly refusal parks the account until its stated reset', String(acct().limitedUntil));
  const hoursAgo = new Date(Date.now() - 6 * 3_600_000), over = new Date(Date.now() - 2 * 3_600_000);
  const clock = `${over.getUTCHours() % 12 || 12}${over.getUTCHours() < 12 ? 'am' : 'pm'}`;
  run([{ ...err('rate_limit', `You've hit your 5-hour limit · resets ${clock} (UTC)`), timestamp: hoursAgo.toISOString() }], '');
  assert(acct().status !== 'limited', 'a limit that already reset by the time the run is closed parks nothing');

  // No transcript: the pane is only a hint, so the account is asked. The API is stubbed.
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-x', refreshToken: 'r', expiresAt: Date.now() + 36e5 } }));
  const settle = () => new Promise((r) => setTimeout(r, 200));
  const realFetch = global.fetch;
  global.fetch = async () => new Response('{}', { status: 200 });
  run(null, prose); await settle();
  assert(acct().status !== 'limited', 'pane-only wording is dropped when the account answers that it is fine');
  global.fetch = async () => { throw new Error('offline'); };
  run(null, real); await settle();
  assert(acct().status === 'limited', 'and parks it when the account cannot be asked');
  global.fetch = realFetch;

  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
