#!/usr/bin/env node
/* Which news reaches a person's chat, and when.
 *
 * globex, 14 days to 2026-12-23: ~3,600 DMs, 631 of them "Task done" and ~1,800 session beats, none asking
 * for anything. Pinned: "Task done" waits for the daily digest by default and is listed there exactly once;
 * each routine kind follows the person's choice (now / daily / off); asks are never held; the old single
 * `dm` switch carries over; a tab saving without `dms` doesn't reset them; with the digest off a held review
 * still goes out.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-dm-choices-test-'));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d !== undefined ? ' — ' + JSON.stringify(d).slice(0, 600) : ''}`));

(async () => {
  const R = require(path.join(ROOT, 'dist/tenant-registry.js'));
  const D = require(path.join(ROOT, 'dist/edge/decisions.js'));
  const { sanitizeNotificationPrefs, DM_CHOICES } = require(path.join(ROOT, 'dist/types.js'));
  const registry = new R.TenantRegistry(ROOT, 0, path.join(ROOT, 'config/agent-os.config.json'));
  registry.bootAll();
  const { os: aos, tm } = registry.default();
  const owner = aos.team.listMembers().find((m) => m.role === 'owner');
  aos.team.setIdentity(owner.id, 'slack', 'U_OWNER', 'test');
  const AGENT = [...aos.agents.values()][0].id;
  const dms = [];
  aos.tasks.setNotifier(() => {}); // the notifiers are driven by hand below
  const slack = { dmUser: async (id, text) => { dms.push(text); return { ok: true }; }, userIdForEmail: async () => undefined };
  const discord = { dmUser: async () => ({ ok: false, error: 'off' }) };
  const ORIGIN = 'https://aos.example.com';
  const set = (d) => aos.team.setNotificationPrefs(owner.id, { dms: d });
  const count = async (fn) => { const n = dms.length; await fn(); return dms.length - n; };

  console.log('\n\x1b[1m1) Choices\x1b[0m');
  const def = sanitizeNotificationPrefs({});
  assert(def.dms.taskDone === 'daily' && def.dms.finished === 'off' && def.dms.waiting === 'off' && def.dms.reviews === 'now', 'defaults', def.dms);
  const legacy = sanitizeNotificationPrefs({ dm: true }).dms;
  assert(legacy.finished === 'now' && legacy.waiting === 'now' && legacy.started === 'now' && legacy.taskDone === 'daily', 'the old switch carries over to the session kinds only', legacy);
  assert(sanitizeNotificationPrefs({ dms: { waiting: 'daily', taskDone: 'x' } }).dms.waiting === 'off', 'a choice that kind does not offer is ignored');
  set({ taskDone: 'now' });
  assert(aos.team.setNotificationPrefs(owner.id, { toasts: false }).dms.taskDone === 'now', 'a save without `dms` (an old tab) keeps the choices');
  const web = fs.readFileSync(path.join(ROOT, 'web/src/App.tsx'), 'utf8');
  for (const [k, v] of Object.entries(DM_CHOICES)) {
    const row = web.match(new RegExp(`kind: '${k}'.*choices: \\[([^\\]]*)\\]`));
    assert(!!row && row[1].replace(/['\s]/g, '') === v.join(','), `the console offers the same choices for ${k}`, row && row[1]);
  }

  console.log('\n\x1b[1m2) Task done\x1b[0m');
  let n = 0;
  const task = (title) => aos.tasks.create({ title, tenant: aos.tenant, createdBy: owner.id, owner: owner.id, assignee: `agent:${AGENT}`, status: 'doing' });
  const notify = (id, kind = 'status') => R.notifyTaskEvent(aos, tm, slack, discord, ORIGIN, { kind, task: aos.tasks.get(id), by: `agent:${AGENT}` });
  const finish = async (title) => { const t = task(title); aos.tasks.update(t.id, { status: 'done', by: `agent:${AGENT}` }); n = dms.length; await notify(t.id); return { t, sent: dms.length - n }; };
  set({ taskDone: 'daily' });
  const a = await finish('Ship the pricing page');
  assert(a.sent === 0, 'held by default', a.sent);
  assert(tm.listMessages(owner, 'mine').some((m) => m.title === 'Task done'), 'its Inbox card is still written');
  set({ taskDone: 'now' });
  const b = await finish('Send now please');
  assert(b.sent === 1, '`now` sends straight away', b.sent);
  set({ taskDone: 'off' });
  assert((await finish('Say nothing')).sent === 0, '`off` sends nothing');
  set({ taskDone: 'daily' });
  const blocked = task('Needs a person');
  aos.tasks.update(blocked.id, { status: 'blocked', blockedOn: 'human', by: `agent:${AGENT}` });
  assert(await count(() => notify(blocked.id)) === 1, 'a task blocked on the person is never held');

  console.log('\n\x1b[1m3) The digest\x1b[0m');
  let items = D.finishedFor(aos, owner);
  assert(items.length === 1 && items[0].title === 'Ship the pricing page', 'lists exactly what was held', items);
  await notify(a.t.id);
  assert(D.finishedFor(aos, owner).length === 1, 'a task announced twice counts once');
  aos.db.prepare("DELETE FROM messages WHERE type = 'task'").run();
  aos.settings.setDecisionsDigestHour(new Date().getHours());
  const sent = [];
  const deliver = async (m, text) => { sent.push(text('slack')); return 1; };
  let r = await D.maybeSendDecisions(aos, tm, deliver, ORIGIN);
  assert(r.find((x) => x.member === owner.id)?.outcome === 'sent' && sent.length === 1, 'finished work alone is enough to send', r);
  assert(/^\*Finished since your last digest: 1 task\*/.test(sent[0]) && !/0 decisions/.test(sent[0]) && /#\/tasks\|Open Tasks/.test(sent[0]), 'and it reads as news, not as zero decisions', sent[0]);
  assert(D.finishedFor(aos, owner, Date.now() + 1000).length === 0, 'the next digest starts from there');

  console.log('\n\x1b[1m4) Sessions, reviews, alerts\x1b[0m');
  const ses = (id, by) => aos.db.prepare("INSERT INTO term_sessions (id,agent,title,task,tmux,status,headless,spawned_by,run_as,created_at,updated_at) VALUES (?,?,?,'t',?,'done',1,?,?,?,?)").run(id, AGENT, `Run ${id}`, `aos-${id}`, by, owner.id, Date.now(), Date.now());
  ses('ses_dm1', owner.id);
  const beat = (kind, id = 'ses_dm1') => count(() => R.notifySessionEvent(aos, tm, slack, discord, ORIGIN, { sessionId: id, agent: AGENT, kind, title: kind, message: 'm' }));
  set({ finished: 'off', waiting: 'off', started: 'off' });
  assert(await beat('completed') === 0 && await beat('waiting') === 0 && await beat('started') === 0, 'off: no session beats');
  assert(await beat('crashed') === 1, 'a crash always goes out');
  set({ waiting: 'now' });
  assert(await beat('waiting') === 1 && await beat('completed') === 0, 'each kind follows its own choice');
  set({ finished: 'daily' });
  await new Promise((ok) => setTimeout(ok, 5));
  assert(await beat('completed') === 0 && D.finishedFor(aos, owner).some((i) => i.kind === 'run'), 'a finished run can wait for the digest');
  const c = await finish('Work with a run');
  ses('ses_dm2', `task:${c.t.id}`);
  await beat('completed', 'ses_dm2');
  items = D.finishedFor(aos, owner);
  assert(items.filter((i) => /Work with a run|ses_dm2/.test(i.title)).length === 1, 'a task and the run that did it are one line', items);
  const review = () => count(() => R.notifyReview(aos, slack, discord, ORIGIN, { kind: 'secret.request', sessionId: 'ses_dm1', agent: AGENT, title: 'Needs a key' }));
  assert(await review() === 1, 'reviews go out now by default');
  set({ reviews: 'daily' });
  assert(await review() === 0, '`daily` leaves them to the digest');
  aos.settings.setDecisionsDigestEnabled(false);
  assert(await review() === 1, 'with the digest off they still go out');
  const alert = () => count(() => R.notifyInsightAlert(aos, slack, discord, ORIGIN, { key: 'k', severity: 'high', title: 't', body: 'b' }));
  assert(await alert() === 1, 'alerts go out by default');
  set({ alerts: 'off' });
  assert(await alert() === 0, 'and can be turned off');

  registry.stopAll?.();
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(`\n${fail ? '\x1b[31m' : '\x1b[32m'}${pass} passed, ${fail} failed\x1b[0m\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {} process.exit(1); });
