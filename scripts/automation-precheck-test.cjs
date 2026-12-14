#!/usr/bin/env node
/* Pre-check for scheduled automations.
 *
 * The defect: a cron automation always spawned a full agent session, even when the first thing that
 * session did was a deterministic "is there anything new?" step. On one tenant 453 runs in 14 days
 * reported "nothing new" — a release watch that `curl`s a version and compares it, a domain check whose own
 * prompt said "exit 0 (clean) → do nothing at all". A pre-check moves that step in front of the spawn.
 *
 * What this pins:
 *   - grep's contract: exit 0 = run (with the probe's stdout), 1 = skip (no session), anything else, a
 *     timeout or a policy refusal = run anyway with a "the pre-check broke" note — a broken probe never
 *     silences a monitor;
 *   - one probe per occurrence: later ticks in the same minute neither re-probe nor re-fire;
 *   - the probe is held to the agent's `shell.exec` policy (must be an outright allow) at save time AND at
 *     run time, and sees a minimal env plus the agent's own secrets — never the server's env;
 *   - a timeout kills the whole pipeline;
 *   - cron only; the agent edit lane can propose / remove one; an automation with none keeps the same edit
 *     fingerprint as before (open proposals stay valid).
 *
 * Isolated home; the session backend is stubbed. */
const fs = require('fs');
const osMod = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.realpathSync(fs.mkdtempSync(path.join(osMod.tmpdir(), 'aos-precheck-test-')));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';
delete process.env.AGENT_OS_SECRET_KEY;

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d !== undefined ? ' — ' + JSON.stringify(d).slice(0, 300) : ''}`));
const throws = (fn) => { try { fn(); return ''; } catch (e) { return e && e.message ? e.message : 'threw'; } };
const until = async (fn, ms = 5000) => { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await new Promise((r) => setTimeout(r, 25)); } return false; };

const { loadAgentOS } = require(path.join(ROOT, 'dist/kernel.js'));
const { TerminalManager } = require(path.join(ROOT, 'dist/terminal.js'));
const { Automations } = require(path.join(ROOT, 'dist/edge/automations.js'));
const { runPrecheck, precheckVerdict, precheckBaseEnv } = require(path.join(ROOT, 'dist/edge/precheck.js'));
const { planAutomationEdit, automationEditBase } = require(path.join(ROOT, 'dist/edge/automation-edit.js'));

const aos = loadAgentOS();
const tm = new TerminalManager(aos, 'http://127.0.0.1:0', path.join(HOME, 'tmux.sock'));
tm.backend.aliveNames = () => new Set();
tm.backend.kill = () => {}; tm.backend.hasClient = () => false;
tm.backend.spawn = () => {}; tm.backend.capturePane = () => null;
const autos = new Automations(aos, tm);
const AGENT_DIR = path.join(HOME, 'agents', 'watcher');
fs.mkdirSync(AGENT_DIR, { recursive: true });
aos.agents.set('watcher', { id: 'watcher', name: 'Watcher', runtime: 'claude-code', dir: AGENT_DIR, shellSecrets: ['PROBE_KEY'] });

let seq = 0;
const fires = [];
const realFire = autos.fire.bind(autos);
autos.fire = (a, opts) => { const id = `s${++seq}`; fires.push({ automation: a.id, extra: opts.extra || '', guard: opts.guard }); aos.db.prepare('UPDATE automations SET last_fired_at = ?, last_session_id = ? WHERE id = ?').run(Date.now(), id, a.id); return { ok: true, sessionId: id, tmux: id }; };
const audits = (type) => aos.db.prepare('SELECT data FROM audit_events WHERE type = ? ORDER BY rowid').all(type).map((r) => JSON.parse(r.data));

(async () => {
  console.log('\n\x1b[1m1) the probe runner\x1b[0m');
  {
    const env = precheckBaseEnv(AGENT_DIR);
    let r = await runPrecheck('echo "2 new releases"; exit 0', AGENT_DIR, env);
    assert(precheckVerdict(r) === 'run' && /2 new releases/.test(r.stdout), 'exit 0 → run, stdout kept', r);
    r = await runPrecheck('exit 1', AGENT_DIR, env);
    assert(precheckVerdict(r) === 'skip', 'exit 1 → skip', r);
    r = await runPrecheck('echo oops >&2; exit 2', AGENT_DIR, env);
    assert(precheckVerdict(r) === 'failed' && /oops/.test(r.stderr), 'exit 2 → failed, stderr kept', r);
    r = await runPrecheck('pwd', AGENT_DIR, env);
    assert(r.stdout.trim() === AGENT_DIR, "it runs in the agent's folder", r.stdout);
    process.env.AGENT_OS_SECRET_KEY = 'server-master-key';
    r = await runPrecheck('echo "[$AGENT_OS_SECRET_KEY]"', AGENT_DIR, precheckBaseEnv(AGENT_DIR));
    delete process.env.AGENT_OS_SECRET_KEY;
    assert(r.stdout.trim() === '[]', "the server's env (vault master key) never reaches a probe", r.stdout);
    const t0 = Date.now();
    r = await runPrecheck('sleep 30 | cat; echo never', AGENT_DIR, env, 400);
    assert(precheckVerdict(r) === 'failed' && r.timedOut && Date.now() - t0 < 5000 && !/never/.test(r.stdout), 'a timeout kills the whole pipeline and reads as failed', { ms: Date.now() - t0, r });
  }

  console.log('\n\x1b[1m2) save-time rules\x1b[0m');
  const mk = (precheck, extra = {}) => autos.add({ agentId: 'watcher', name: 'release watch', type: 'cron', schedule: '* * * * *', task: 'check for a release', precheck, ...extra });
  {
    const a = mk('exit 1');
    assert(a.precheck === 'exit 1' && autos.get(a.id).precheck === 'exit 1', 'a cron automation stores its pre-check');
    autos.remove(a.id);
    assert(/only for scheduled \(cron\)/.test(throws(() => autos.add({ agentId: 'watcher', name: 'hook', type: 'webhook', task: 't', precheck: 'exit 0' }))), 'a pre-check on a non-cron trigger is refused');
    const refused = throws(() => mk('rm -rf /'));
    assert(/pre-check refused/.test(refused), 'a probe the shell policy would not allow outright is refused at save', refused);
    assert(/under 2000/.test(throws(() => mk('x'.repeat(2100)))), 'an overlong probe is refused');
    const b = mk('');
    assert(!b.precheck, 'a blank pre-check means none');
    const u = autos.update(b.id, { precheck: 'exit 1' });
    assert(u.precheck === 'exit 1', 'update sets one');
    assert(!autos.update(b.id, { precheck: null }).precheck, 'update with null removes it');
    assert(/pre-check refused/.test(throws(() => autos.update(b.id, { precheck: 'rm -rf /' }))), 'update re-checks the policy');
    autos.remove(b.id);
  }

  console.log('\n\x1b[1m3) on the scheduler\x1b[0m');
  const minute = new Date(Math.floor(Date.now() / 60000) * 60000 + 5000);
  {
    // exit 1 → no session; later ticks in the same minute neither re-probe nor fire.
    fs.writeFileSync(path.join(AGENT_DIR, 'probes.txt'), '');
    const a = mk('echo probe >> probes.txt; exit 1');
    autos.tick(minute);
    await until(() => audits('automation.precheck.skipped').length >= 1);
    autos.tick(new Date(minute.getTime() + 20000));
    autos.tick(new Date(minute.getTime() + 40000));
    await new Promise((r) => setTimeout(r, 300));
    const probes = fs.readFileSync(path.join(AGENT_DIR, 'probes.txt'), 'utf8').trim().split('\n').filter(Boolean).length;
    assert(fires.filter((f) => f.automation === a.id).length === 0, 'exit 1 → no session is started');
    assert(probes === 1, 'one probe per occurrence, however many ticks land in that minute', probes);
    const sk = audits('automation.precheck.skipped').find((d) => d.automation === a.id);
    assert(sk && sk.verdict === 'skip' && sk.exit === 1, 'the skip is audited', sk);
    autos.remove(a.id);
  }
  {
    const a = mk('echo "found: v7.2.0"; exit 0');
    autos.tick(minute);
    await until(() => fires.some((f) => f.automation === a.id));
    const f = fires.find((x) => x.automation === a.id);
    assert(f && /pre-check found work/.test(f.extra) && /found: v7\.2\.0/.test(f.extra) && f.guard === true, 'exit 0 → the run starts, told what the probe found', f);
    autos.tick(new Date(minute.getTime() + 30000));
    await new Promise((r) => setTimeout(r, 300));
    assert(fires.filter((x) => x.automation === a.id).length === 1, 'and it fires once for that occurrence');
    assert(audits('automation.precheck.passed').some((d) => d.automation === a.id), 'audited as passed');
    autos.remove(a.id);
  }
  {
    const a = mk('echo broken >&2; exit 7');
    autos.tick(minute);
    await until(() => fires.some((f) => f.automation === a.id));
    const f = fires.find((x) => x.automation === a.id);
    assert(f && /did not give an answer/.test(f.extra) && /exited 7/.test(f.extra) && /broken/.test(f.extra), 'a broken probe still starts the run, with the reason', f);
    assert(audits('automation.precheck.failed').some((d) => d.automation === a.id && d.exit === 7), 'audited as failed');
    autos.remove(a.id);
  }
  {
    // The agent's own secrets reach the probe.
    aos.secrets.set(aos.tenant, 'PROBE_KEY', 'agent-secret-value', { principal: 'watcher', updatedBy: 'test' });
    const a = mk('[ "$PROBE_KEY" = agent-secret-value ] && echo has-key');
    autos.tick(minute);
    await until(() => fires.some((f) => f.automation === a.id));
    const f = fires.find((x) => x.automation === a.id);
    assert(f && /has-key/.test(f.extra), "the agent's own shell secrets are in the probe's env", f && f.extra);
    autos.remove(a.id);
  }
  {
    // A probe the policy stops allowing after save is not run: the occurrence runs with a note.
    const a = mk('exit 1');
    // A read of the tenant DB: harmless if it ever ran, and denied by the protected-read guard.
    const denied = `cat ${path.join(HOME, 'agent-os.db')} > /dev/null`;
    assert(tm.precheckDecision('watcher', a.id, denied).effect !== 'allow', '(the probe below is one the policy refuses)');
    aos.db.prepare('UPDATE automations SET precheck = ? WHERE id = ?').run(denied, a.id);
    autos.tick(minute);
    await until(() => fires.some((f) => f.automation === a.id));
    const f = fires.find((x) => x.automation === a.id);
    assert(f && /no longer allows it/.test(f.extra), 'a probe the policy no longer allows is not run; the occurrence runs instead', f && f.extra);
    autos.remove(a.id);
  }
  {
    // The company GitHub bot token reaches the probe (a `gh pr list` watcher needs it); an agent's own
    // GH_TOKEN wins over it, exactly as at launch.
    let env = await tm.precheckEnv('watcher', 'au_x', precheckBaseEnv(AGENT_DIR));
    assert(!env.GH_TOKEN, 'no bot configured → no GH_TOKEN in the probe env');
    aos.settings.setGithubAppId('12345', 'test');
    aos.secrets.set(aos.tenant, 'github_private_key', 'not-a-real-key', { principal: '*', updatedBy: 'test' });
    aos.settings.setGithubInstallationId('777', 'test');
    aos.secrets.set(aos.tenant, 'github_bot_token:777', JSON.stringify({ token: 'ghs_bot', expiresAt: Date.now() + 3600e3 }), { principal: '*', updatedBy: 'test' });
    env = await tm.precheckEnv('watcher', 'au_x', precheckBaseEnv(AGENT_DIR));
    assert(env.GH_TOKEN === 'ghs_bot' && env.GITHUB_TOKEN === 'ghs_bot', 'the bot token reaches the probe env', Object.keys(env));
    aos.secrets.set(aos.tenant, 'GH_TOKEN', 'agent-pat', { principal: 'watcher', updatedBy: 'test' });
    aos.agents.set('watcher', { ...aos.agents.get('watcher'), shellSecrets: ['PROBE_KEY', 'GH_TOKEN'] });
    env = await tm.precheckEnv('watcher', 'au_x', precheckBaseEnv(AGENT_DIR));
    assert(env.GH_TOKEN === 'agent-pat', "the agent's own GH_TOKEN wins over the bot", env.GH_TOKEN);
    aos.agents.set('watcher', { ...aos.agents.get('watcher'), shellSecrets: ['PROBE_KEY'] });
  }
  {
    // No pre-check → unchanged behaviour.
    const a = mk(undefined);
    autos.tick(minute);
    const f = fires.find((x) => x.automation === a.id);
    assert(f && !/Pre-check/.test(f.extra), 'without a pre-check a cron fires synchronously, as before', f);
    autos.remove(a.id);
  }

  console.log('\n\x1b[1m4) the agent edit lane\x1b[0m');
  {
    const a = mk(undefined);
    const resolve = () => undefined, label = (x) => x;
    const baseBefore = automationEditBase(a);
    let plan = planAutomationEdit(a, { precheck: '[ -s new.txt ]' }, resolve, label);
    assert(!plan.error && plan.after.precheck === '[ -s new.txt ]' && plan.changes.includes('precheck') && /pre-check/.test(plan.preview), 'an agent can propose a pre-check for a cron automation', plan);
    const withPc = autos.update(a.id, { precheck: '[ -s new.txt ]' });
    plan = planAutomationEdit(withPc, { precheck: '' }, resolve, label);
    assert(!plan.error && !plan.after.precheck, 'and propose removing it with ""', plan);
    const hook = autos.add({ agentId: 'watcher', name: 'hook', type: 'webhook', task: 't' });
    plan = planAutomationEdit(hook, { precheck: 'exit 0' }, resolve, label);
    assert(plan.error && /cron/.test(plan.error), 'not on an event trigger', plan);
    const plain = autos.add({ agentId: 'watcher', name: 'plain', type: 'cron', schedule: '0 9 * * *', task: 'x' });
    const legacyCanon = require('crypto').createHash('sha256').update(JSON.stringify([plain.name, plain.mode, plain.schedule, '', plain.task, ''])).digest('hex').slice(0, 16);
    assert(automationEditBase(plain) === legacyCanon && typeof baseBefore === 'string', 'an automation with no pre-check keeps its old edit fingerprint (open proposals stay valid)');
  }

  console.log(`\n${fail ? '\x1b[31m' : '\x1b[32m'}${pass} passed, ${fail} failed\x1b[0m`);
  fs.rmSync(HOME, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); fs.rmSync(HOME, { recursive: true, force: true }); process.exit(1); });
