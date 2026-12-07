#!/usr/bin/env node
/* Question supersede — `ask({ supersedes })` withdraws the questions a newer one replaces.
 *
 * The failure this pins (fleet review 2026-12-05): ~15% of questions were still open when the same agent
 * asked again, and in more than half of those a human then answered the STALE card. The live shape: a
 * video agent posted "Short v1 is ready for review", then v2 "it replaces v1: please ignore", v3, v5 —
 * five pending cards for one decision, each saying in prose to ignore the others.
 *
 * Pinned: "previous" withdraws this run's pending questions (and only this agent's, only pending ones);
 * explicit ids work across runs of the same agent; another agent's question or a typo is refused before
 * anything is posted; the withdrawn card reads as replaced (not dismissed) and leaves "Needs you"; a
 * poller on the old id learns what replaced it; a DM reply lands on the new question; and an ask with no
 * `supersedes` withdraws nothing but reports the agent's other open questions so it can.
 *
 * Isolated home; no ttyd.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-asksup-test-'));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d !== undefined ? ' — ' + JSON.stringify(d).slice(0, 300) : ''}`));

(async () => {
  const { TenantRegistry } = require(path.join(ROOT, 'dist/tenant-registry.js'));
  const { createHttpServer } = require(path.join(ROOT, 'dist/server.js'));
  const registry = new TenantRegistry(ROOT, 0, path.join(ROOT, 'config/agent-os.config.json'));
  registry.bootAll();
  const { os: aos, tm } = registry.default();
  const server = createHttpServer(registry);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const owner = aos.team.listMembers().find((m) => m.role === 'owner');
  const agentA = [...aos.agents.values()][0].id;
  const agentB = 'other-agent'; // a second agent's question, written straight to the table (one agent ships bundled)

  let seq = 0;
  const mkSession = () => {
    const agent = agentA;
    const id = `ses_sup${String(++seq).padStart(4, '0')}`;
    aos.db.prepare('INSERT INTO term_sessions (id, agent, title, task, tmux, status, spawned_by, created_at, secret, updated_at, run_as, claude_session_id, headless) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1)')
      .run(id, agent, 'run', 'run', `aos-${id}`, 'running', 'automation:au_x', Date.now(), `sec-${id}`, Date.now(), owner.id, `claude-${id}`);
    return id;
  };
  const ask = async (session, body) => (await fetch(base + '/api/ask', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-aos-secret': `sec-${session}` },
    body: JSON.stringify({ session, ...body }),
  })).json();
  const qrow = (id) => aos.db.prepare('SELECT status, answered_by FROM questions WHERE id = ?').get(id);
  const card = (id) => aos.db.prepare("SELECT status FROM messages WHERE question_id = ? AND type = 'question'").get(id);
  const pendingCount = () => aos.db.prepare("SELECT COUNT(*) n FROM questions WHERE status = 'pending'").get().n;

  console.log('\n\x1b[1m1) "previous" withdraws this run\'s open questions\x1b[0m');
  const s1 = mkSession();
  const v1 = await ask(s1, { question: 'Short v1 is ready for review. Ship it?' });
  const v2 = await ask(s1, { question: 'Short v2 is ready. Ship it?' });
  assert(qrow(v1.id).status === 'pending' && qrow(v2.id).status === 'pending', 'without supersedes both stay open (an unrelated 2nd question is legitimate)');
  assert(v2.otherPending?.some((q) => q.id === v1.id), 'but the response names the earlier open question so the agent can replace it', v2.otherPending);
  const v3 = await ask(s1, { question: 'Short v3 is ready. Ship it?', supersedes: 'previous' });
  assert(!v3.error && v3.superseded?.length === 2 && v3.superseded.includes(v1.id) && v3.superseded.includes(v2.id), 'v3 withdraws v1 and v2', v3);
  assert(qrow(v1.id).status === 'cancelled' && qrow(v1.id).answered_by === `system:superseded:${v3.id}`, 'the old question records what replaced it', qrow(v1.id));
  assert(card(v1.id).status === 'cancelled' && card(v2.id).status === 'cancelled', 'the old cards leave "Needs you"');
  assert(qrow(v3.id).status === 'pending' && !v3.otherPending, 'v3 is the only open question, and nothing else is reported open', v3);
  const st = tm.questionStatus(v1.id);
  assert(st.status === 'cancelled' && st.supersededBy === v3.id, 'a poller on the old id learns what replaced it', st);
  const audits = aos.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE type = 'question.superseded'").get().n;
  assert(audits === 2, 'each withdrawal is audited (question.superseded)', audits);
  const feed = tm.listMessages ? tm.listMessages(owner) : null;
  const feedCard = Array.isArray(feed) ? feed.find((m) => m.questionId === v1.id) : null;
  assert(!feed || (feedCard && feedCard.answeredBy === `system:superseded:${v3.id}`), 'the Inbox feed carries the marker the console renders as "replaced"', feedCard);

  console.log('\n\x1b[1m2) Scope: only this agent, only pending, only what it names\x1b[0m');
  const foreign = { id: 'qst_foreign0001' };
  aos.db.prepare("INSERT INTO questions (id, run_id, tenant, agent, prompt, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)")
    .run(foreign.id, 'ses_other', aos.tenant, agentB, 'B asks something', Date.now());
  const sA2 = mkSession();
  const a1 = await ask(sA2, { question: 'A asks in another run' });
  const a2 = await ask(sA2, { question: 'A, replacing', supersedes: 'previous' });
  assert(qrow(foreign.id).status === 'pending', '"previous" never touches another agent\'s question');
  assert(qrow(v3.id).status === 'pending', '"previous" never touches this agent\'s questions from OTHER runs');
  assert(a2.superseded?.length === 1 && a2.superseded[0] === a1.id, 'it withdraws only this run\'s', a2);
  const before = pendingCount();
  const stolen = await ask(sA2, { question: 'try to withdraw B', supersedes: foreign.id });
  assert(/not a question you asked/.test(stolen.error || '') && qrow(foreign.id).status === 'pending', 'naming another agent\'s question is refused', stolen);
  const typo = await ask(sA2, { question: 'typo', supersedes: 'question_nope' });
  assert(/not a question you asked/.test(typo.error || ''), 'an unknown id is refused', typo);
  assert(pendingCount() === before, 'a refused ask posts no card');

  console.log('\n\x1b[1m3) Explicit ids work across runs; answered questions are left alone\x1b[0m');
  const sA3 = mkSession();
  const cross = await ask(sA3, { question: 'v5, replaces v3 from the earlier run', supersedes: `${v3.id}, ${a2.id}` });
  assert(cross.superseded?.length === 2 && qrow(v3.id).status === 'cancelled' && qrow(a2.id).status === 'cancelled', 'comma-separated ids from earlier runs are withdrawn', cross);
  const sA4 = mkSession();
  const done = await ask(sA4, { question: 'answered one' });
  tm.answerQuestion(done.id, 'yes', owner.email);
  const after = await ask(sA4, { question: 'follow-up', supersedes: done.id });
  assert(!after.error && !after.superseded && qrow(done.id).status === 'answered', 'an already-answered question is not rewritten', { after, row: qrow(done.id) });

  console.log('\n\x1b[1m4) A DM reply lands on the replacement, not the withdrawn card\x1b[0m');
  const sA5 = mkSession();
  const old = await ask(sA5, { question: 'old' });
  tm.bindQuestionDm(old.id, 'slack', 'U_OWNER', owner.id);
  aos.team.setIdentity?.(owner.id, 'slack', 'U_OWNER');
  const repl = await ask(sA5, { question: 'new', supersedes: 'previous' });
  tm.bindQuestionDm(repl.id, 'slack', 'U_OWNER', owner.id);
  const viaDm = tm.answerQuestionFromChat('slack', 'U_OWNER', 'go');
  assert(qrow(old.id).status === 'cancelled', 'the withdrawn question stays withdrawn');
  assert(!!viaDm && qrow(repl.id).status === 'answered', 'a DM reply answers the replacement', { viaDm, repl: qrow(repl.id) });

  server.close();
  registry.stopAll?.();
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(`\n${fail ? '\x1b[31m' : '\x1b[32m'}${pass} passed, ${fail} failed\x1b[0m\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {} process.exit(1); });
