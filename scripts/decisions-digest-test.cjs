#!/usr/bin/env node
/* Decisions digest — once a day, each person gets ONE DM listing what is waiting on THEM.
 *
 * The failure this targets (fleet review 2026-12-05): most `partial` outcomes were an agent waiting on a
 * person; every item had been pinged once when raised and then sank. Questions took 7–35 h to answer.
 *
 * Pinned: the list is what the Inbox "Needs you" shows that person (mine-scoped) — an approval only if
 * they can clear it, an unanswered question, an open review card — oldest first; nothing is sent before
 * the configured hour, when the list is empty, or when every item is fresh (< 4 h, it already got its own
 * ping); at most one DM per person per day (audited, survives a restart); a person with no chat account is
 * recorded once and not retried; the text carries a per-platform Inbox link and the person's median time
 * to decide; owners/admins get one line per teammate with something waiting; the setting turns it off.
 *
 * Isolated home; no ttyd.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-decisions-test-'));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d !== undefined ? ' — ' + JSON.stringify(d).slice(0, 400) : ''}`));
const H = 3_600_000;

(async () => {
  const { TenantRegistry } = require(path.join(ROOT, 'dist/tenant-registry.js'));
  const D = require(path.join(ROOT, 'dist/edge/decisions.js'));
  const registry = new TenantRegistry(ROOT, 0, path.join(ROOT, 'config/agent-os.config.json'));
  registry.bootAll();
  const { os: aos, tm } = registry.default();
  const owner = aos.team.listMembers().find((m) => m.role === 'owner');
  const activate = (email, role) => { const { token } = aos.team.invite({ email, role }); return aos.team.acceptToken(token).member; };
  const admin = activate('admin@example.com', 'admin');
  const member = activate('member@example.com', 'member');
  const AGENT = [...aos.agents.values()][0].id;

  let seq = 0;
  const mkSession = (runAs) => {
    const id = `ses_dec${String(++seq).padStart(4, '0')}`;
    aos.db.prepare('INSERT INTO term_sessions (id,agent,title,task,tmux,status,headless,claude_session_id,secret,spawned_by,run_as,created_at,updated_at) VALUES (?,?,?,?,?,?,1,?,?,?,?,?,?)')
      .run(id, AGENT, 'run', 'run', `aos-${id}`, 'running', `cs-${id}`, `sec-${id}`, 'automation:au_x', runAs.id, Date.now(), Date.now());
    return id;
  };
  const age = (col, table, id, ms) => aos.db.prepare(`UPDATE ${table} SET created_at = ? WHERE ${col} = ?`).run(Date.now() - ms, id);
  const sent = [];
  const deliver = (reach) => async (m, text) => { sent.push({ to: m.email, slack: text('slack'), discord: text('discord') }); return reach(m); };
  // The real clock: rows are aged from Date.now(), so `now` must be too. The hour gate is moved instead.
  const hourNow = new Date().getHours();
  aos.settings.setDecisionsDigestHour(hourNow);
  const at = () => new Date();
  const ORIGIN = 'https://aos.example.com';

  console.log('\n\x1b[1m1) What is on whom\x1b[0m');
  const sOwner = mkSession(owner);
  const q1 = tm.askQuestion(sOwner, AGENT, 'Which pricing page copy should ship, A or B?');
  const ap = tm.gate(sOwner, AGENT, 'connector.connect', { tool: 'mcp__agentos__connect', input: { app: 'gmail' } }, 'need gmail');
  const sMember = mkSession(member);
  const q2 = tm.askQuestion(sMember, AGENT, 'Can I email the customer list?');
  const apM = tm.gate(sMember, AGENT, 'email.send', { tool: 'mcp__composio__GMAIL_SEND_EMAIL', input: { recipient_email: 'buyer@other.example', subject: 'hi', body: 'hi' } }, 'send it');
  const ownerItems = D.decisionsFor(tm, owner);
  assert(ownerItems.some((i) => i.kind === 'question' && /pricing page/.test(i.title)) && ownerItems.some((i) => i.kind === 'approval'), 'the owner has their run\'s question + approval', ownerItems);
  const memberItems = D.decisionsFor(tm, member);
  assert(memberItems.some((i) => i.kind === 'question') && !memberItems.some((i) => i.kind === 'approval'), 'a member gets their question but NOT an approval they cannot clear', memberItems);
  const adminItems = D.decisionsFor(tm, admin);
  assert(adminItems.some((i) => i.kind === 'approval') && !adminItems.some((i) => /pricing page/.test(i.title)), 'the admin gets the member-run approval they can clear, not the owner\'s question', adminItems);

  console.log('\n\x1b[1m2) Noise rules\x1b[0m');
  let r;
  if (hourNow < 23) {
    aos.settings.setDecisionsDigestHour(hourNow + 1);
    r = await D.maybeSendDecisions(aos, tm, deliver(() => 1), ORIGIN, at());
    assert(r.length === 0, 'nothing before the configured hour', r);
    aos.settings.setDecisionsDigestHour(hourNow);
  }
  r = await D.maybeSendDecisions(aos, tm, deliver(() => 1), ORIGIN, at());
  assert(r.every((x) => x.outcome !== 'sent') && r.some((x) => x.outcome === 'fresh') && sent.length === 0, 'everything is fresh (< 4 h) → no DM; the original ping covers it', r);
  for (const m of aos.db.prepare('SELECT id FROM messages').all()) age('id', 'messages', m.id, 5 * H);
  age('id', 'messages', aos.db.prepare("SELECT id FROM messages WHERE question_id = ?").get(q1.id).id, 30 * H); // the question is the oldest

  console.log('\n\x1b[1m3) The DM\x1b[0m');
  // owner decided two things before: 2h and 6h → median 4h
  for (const [i, ms] of [[1, 2 * H], [2, 6 * H]]) {
    aos.db.prepare("INSERT INTO approvals (id, run_id, tenant, level, capability, args, reason, status, resolved_by, created_at, resolved_at) VALUES (?, ?, ?, 'head', 'x', '{}', 'r', 'approved', ?, ?, ?)")
      .run(`apr_hist${i}`, sOwner, aos.tenant, owner.email, Date.now() - ms - H, Date.now() - H);
  }
  const noChat = new Set([member.email]);
  r = await D.maybeSendDecisions(aos, tm, deliver((m) => (noChat.has(m.email) ? 0 : 1)), ORIGIN, at());
  const byMember = Object.fromEntries(r.map((x) => [x.member, x.outcome]));
  assert(byMember[owner.id] === 'sent' && byMember[admin.id] === 'sent', 'owner and admin each get one DM', r);
  assert(byMember[member.id] === 'undeliverable', 'a person with no linked chat account is recorded, not DM\'d', r);
  const ownerDm = sent.find((s) => s.to === owner.email);
  assert(/3 decisions are waiting on you\* — the oldest for 30h/.test(ownerDm.slack), 'it leads with the count and the oldest wait', ownerDm.slack.split('\n')[0]);
  const lines = ownerDm.slack.split('\n');
  assert(lines.findIndex((l) => /pricing page/.test(l)) < lines.findIndex((l) => /^🟡/.test(l)), 'oldest first', lines);
  assert(ownerDm.slack.includes(`<${ORIGIN}/#/inbox|`) && ownerDm.discord.includes(`](${ORIGIN}/#/inbox)`), 'a one-tap Inbox link in each platform\'s markup');
  assert(/median time to decide over the last 30 days: 4h \(2 decisions\)/.test(ownerDm.slack), 'the person\'s own median time to decide', ownerDm.slack);
  assert(/Waiting on your team/.test(ownerDm.slack) && ownerDm.slack.includes(`• ${member.name || member.email}: 1 waiting`) && /1 waiting/.test(ownerDm.slack), 'an owner sees what is waiting on each teammate', ownerDm.slack);
  const audits = aos.db.prepare("SELECT type, data FROM audit_events WHERE type LIKE 'decisions.digest.%'").all();
  assert(audits.filter((a) => a.type === 'decisions.digest.sent').length === 2 && audits.some((a) => a.type === 'decisions.digest.undeliverable'), 'audited per person', audits.map((a) => a.type));

  console.log('\n\x1b[1m4) Once a day, and an off switch\x1b[0m');
  const before = sent.length;
  r = await D.maybeSendDecisions(aos, tm, deliver(() => 1), ORIGIN, at());
  assert(sent.length === before && r.every((x) => x.outcome === 'already' || x.outcome === 'nothing'), 'the next tick sends nothing — including to the undeliverable person (no hourly retry)', r);
  aos.settings.setDecisionsDigestEnabled(false);
  aos.db.prepare("DELETE FROM audit_events WHERE type LIKE 'decisions.digest.%'").run();
  r = await D.maybeSendDecisions(aos, tm, deliver(() => 1), ORIGIN, at());
  assert(r.length === 0 && sent.length === before, 'disabled → nothing', r);
  aos.settings.setDecisionsDigestEnabled(true);
  tm.answerQuestion(q1.id, 'A', owner.email);
  aos.approvals.resolve(ap.gateId, true, owner.email);
  aos.approvals.resolve(apM.gateId, true, admin.email);
  tm.answerQuestion(q2.id, 'no', member.email);
  r = await D.maybeSendDecisions(aos, tm, deliver(() => 1), ORIGIN, at());
  assert(r.every((x) => x.outcome === 'nothing') && sent.length === before, 'once everything is decided, nobody is messaged', r);

  console.log('\n\x1b[1m5) Months-old backlog is a footer, never a trigger\x1b[0m');
  const sOld = mkSession(owner);
  const qOld = tm.askQuestion(sOld, AGENT, 'Ancient question nobody will answer');
  age('question_id', 'messages', qOld.id, 40 * 24 * H);
  r = await D.maybeSendDecisions(aos, tm, deliver(() => 1), ORIGIN, at());
  assert(r.find((x) => x.member === owner.id)?.outcome === 'stale' && sent.length === before, 'only stale items → no DM (no daily nag about backlog)', r);
  const qNew = tm.askQuestion(sOld, AGENT, 'Real question from this week');
  age('question_id', 'messages', qNew.id, 6 * H);
  r = await D.maybeSendDecisions(aos, tm, deliver(() => 1), ORIGIN, at());
  const dm = sent[sent.length - 1];
  assert(r.find((x) => x.member === owner.id)?.outcome === 'sent' && /^\*1 decision is waiting on you\* — the oldest for 6h/.test(dm.slack), 'a current item triggers it, and the header counts only current items', dm && dm.slack.split('\n')[0]);
  assert(!/Ancient question/.test(dm.slack) && /Plus 1 older item \(up to 40d old\) — probably stale/.test(dm.slack), 'the backlog is one cleanup line, not itemised', dm.slack);

  registry.stopAll?.();
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(`\n${fail ? '\x1b[31m' : '\x1b[32m'}${pass} passed, ${fail} failed\x1b[0m\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {} process.exit(1); });
