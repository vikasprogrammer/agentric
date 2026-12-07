#!/usr/bin/env node
/* Durable approvals — an approval raised by an UNATTENDED run outlives the run.
 *
 * The failure this pins (fleet review 2026-12-05, 30 days, 4 tenants): 57 of 88 approvals were cancelled
 * by the system ~17 minutes after they were asked, because the gate-hook gives an unattended run 3 minutes
 * and the run's end cancelled its approvals. The ones a human DID decide took ~4 hours. So by the time
 * anyone looked, every card was dead, and the next cron run raised the same card again (one tenant: the same
 * suspend/reboot re-raised run after run).
 *
 * Pinned: an unattended run that ends with an approval pending CARRIES it (still pending in the Inbox,
 * `approval.carried`); a person stopping the run, or an attended run ending, still cancels; a later run
 * asking the SAME action joins the open card instead of raising another; approving a carried card hands
 * it back to the agent ONCE (a pinned wake-up to the asking transcript) and grants exactly that action
 * once for that agent — not a different action, not twice; a rejection wakes nobody; a live run polling
 * the joined card needs no wake-up; an unanswered carried card expires after 72 h.
 *
 * Isolated home; no ttyd.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-durappr-test-'));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d !== undefined ? ' — ' + JSON.stringify(d).slice(0, 300) : ''}`));

(async () => {
  const { TenantRegistry } = require(path.join(ROOT, 'dist/tenant-registry.js'));
  const { APPROVAL_CARRY_MAX_MS } = require(path.join(ROOT, 'dist/terminal.js'));
  const registry = new TenantRegistry(ROOT, 0, path.join(ROOT, 'config/agent-os.config.json'));
  registry.bootAll();
  const { os: aos, tm } = registry.default();
  const owner = aos.team.listMembers().find((m) => m.role === 'owner');
  const AGENT = [...aos.agents.values()][0].id;

  let seq = 0;
  const mkSession = ({ headless = 1, agent = AGENT } = {}) => {
    const id = `ses_dur${String(++seq).padStart(4, '0')}`;
    aos.db.prepare('INSERT INTO term_sessions (id,agent,title,task,tmux,status,headless,claude_session_id,secret,spawned_by,run_as,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, agent, 'run', 'run', `aos-${id}`, 'running', headless, `cs-${id}`, `sec-${id}`, 'automation:au_x', owner.id, Date.now(), Date.now());
    return id;
  };
  const connect = (app) => ['connector.connect', { tool: 'mcp__agentos__connect', input: { app } }];
  const gate = (sid, [cap, args], agent = AGENT) => tm.gate(sid, agent, cap, args, 'need it');
  const end = (sid, by = 'system') => tm['cancelPendingApprovals'](sid, by);
  const arow = (id) => aos.db.prepare('SELECT status, carried_at, delivered_at, consumed_at, resolved_by FROM approvals WHERE id = ?').get(id);
  const wakes = (id) => aos.db.prepare('SELECT agent, kind, transcript, message FROM agent_wakeups WHERE source = ?').all(`approval:${id}`);
  const count = (type) => aos.db.prepare('SELECT COUNT(*) n FROM audit_events WHERE type = ?').get(type).n;

  console.log('\n\x1b[1m1) An unattended run\'s approval outlives the run\x1b[0m');
  const s1 = mkSession();
  const g1 = gate(s1, connect('gmail'));
  assert(g1.decision === 'pending', 'the action needs approval', g1);
  end(s1);
  assert(arow(g1.gateId).status === 'pending' && arow(g1.gateId).carried_at, 'the run ended, the approval is still pending (carried)', arow(g1.gateId));
  assert(aos.approvals.statusOf(g1.gateId) === 'pending', 'its status reads pending, not cancelled');
  assert(count('approval.carried') === 1, 'audited approval.carried');
  const feedCard = tm.listMessages(owner, 'all').find((m) => m.approvalId === g1.gateId);
  assert(feedCard && feedCard.status === 'pending' && feedCard.carried === true, 'the Inbox card stays in "Needs you", flagged as carried', feedCard && { status: feedCard.status, carried: feedCard.carried });

  console.log('\n\x1b[1m2) Who ends it matters\x1b[0m');
  const s2 = mkSession();
  const g2 = gate(s2, connect('slack'));
  end(s2, owner.email);
  assert(arow(g2.gateId).status === 'cancelled', 'a PERSON stopping the run still cancels its approvals', arow(g2.gateId));
  const s3 = mkSession({ headless: 0 });
  const g3 = gate(s3, connect('notion'));
  end(s3);
  assert(arow(g3.gateId).status === 'cancelled', 'an attended run ending still cancels (someone was there to decide)', arow(g3.gateId));

  console.log('\n\x1b[1m3) The next run asking the same thing joins the open card\x1b[0m');
  const s4 = mkSession();
  const g4 = gate(s4, connect('gmail'));
  assert(g4.decision === 'pending' && g4.gateId === g1.gateId, 'same action → the SAME approval, no second card', { g4, g1: g1.gateId });
  const g4b = gate(s4, connect('hubspot'));
  assert(g4b.decision === 'pending' && g4b.gateId !== g1.gateId, 'a different action raises its own card', g4b);
  const cards = aos.db.prepare("SELECT COUNT(*) n FROM messages WHERE type = 'approval' AND approval_id = ?").get(g1.gateId).n;
  assert(cards === 1, 'one Inbox card for the gmail connect', cards);
  end(s4);

  console.log('\n\x1b[1m4) Approving a carried card hands it back once, and grants that action once\x1b[0m');
  aos.approvals.resolve(g1.gateId, true, owner.email);
  let swept = tm.sweepCarriedApprovals();
  assert(swept.some((r) => r.id === g1.gateId && r.outcome === 'delivered'), 'the sweep delivers the decision', swept);
  const w = wakes(g1.gateId);
  assert(w.length === 1 && w[0].kind === 'answer' && w[0].transcript === `cs-${s1}` && /APPROVED/.test(w[0].message), 'a pinned wake-up resumes the conversation that asked', w);
  swept = tm.sweepCarriedApprovals();
  assert(!swept.some((r) => r.id === g1.gateId) && wakes(g1.gateId).length === 1, 'delivered once — the next sweep does nothing');
  const s5 = mkSession();
  const other = gate(s5, connect('stripe'));
  assert(other.decision === 'pending', 'the grant does not cover a different action', other);
  const used = gate(s5, connect('gmail'));
  assert(used.decision === 'allow' && arow(g1.gateId).consumed_at, 'the resumed run performs exactly the approved action without a new card', { used, row: arow(g1.gateId) });
  const again = gate(s5, connect('gmail'));
  assert(again.decision === 'pending' && again.gateId !== g1.gateId, 'the grant is one-shot — a second attempt asks again', again);
  const s6 = mkSession({ agent: 'other-agent' });
  aos.approvals.resolve(g4b.gateId, true, owner.email); tm.sweepCarriedApprovals();
  const foreign = gate(s6, connect('hubspot'), 'other-agent');
  assert(foreign.decision === 'pending', 'a grant is for the agent that asked, not another agent', foreign);
  end(s5); end(s6);

  console.log('\n\x1b[1m5) Rejections, live pollers, expiry\x1b[0m');
  const s7 = mkSession();
  const g7 = gate(s7, connect('jira'));
  end(s7);
  aos.approvals.resolve(g7.gateId, false, owner.email);
  tm.sweepCarriedApprovals();
  assert(wakes(g7.gateId).length === 0 && arow(g7.gateId).delivered_at, 'a rejection is recorded and wakes nobody', arow(g7.gateId));
  const s8 = mkSession();
  const g8 = gate(s8, connect('linear'));
  end(s8);
  const s9 = mkSession();
  const g9 = gate(s9, connect('linear'));
  assert(g9.gateId === g8.gateId, 'a later run joins it');
  tm.gateStatus(g9.gateId); // that run's gate-hook is polling right now
  aos.approvals.resolve(g8.gateId, true, owner.email);
  swept = tm.sweepCarriedApprovals();
  assert(swept.some((r) => r.id === g8.gateId && r.outcome === 'used_live') && wakes(g8.gateId).length === 0, 'a live run polling the card proceeds by itself — no wake-up', swept);
  assert(gate(s9, connect('linear')).decision === 'pending', '…and that use consumed the grant');
  end(s9);
  const s10 = mkSession();
  const g10 = gate(s10, connect('asana'));
  end(s10);
  aos.db.prepare('UPDATE approvals SET created_at = ? WHERE id = ?').run(Date.now() - APPROVAL_CARRY_MAX_MS - 1000, g10.gateId);
  swept = tm.sweepCarriedApprovals();
  assert(swept.some((r) => r.id === g10.gateId && r.outcome === 'expired') && arow(g10.gateId).status === 'cancelled', 'an unanswered carried card expires after 72 h', arow(g10.gateId));

  registry.stopAll?.();
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(`\n${fail ? '\x1b[31m' : '\x1b[32m'}${pass} passed, ${fail} failed\x1b[0m\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {} process.exit(1); });
