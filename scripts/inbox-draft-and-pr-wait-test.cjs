#!/usr/bin/env node
/* Two Inbox cards that asked a human to decide without the facts.
 *
 * 1) Draft sends. `GMAIL_SEND_DRAFT` carries only a `draft_id`, so the approval read "Send to a recipient":
 *    no address, no subject, a 4-email batch shown as one, and a draft deleted in Gmail looked like a fresh
 *    one. Worse, the email signature had no key, so "Always" on ANY email silenced EVERY future email.
 *    Pinned: the envelope keeps every draft id; the brief counts the batch and keys "always" on recipients
 *    (unknown → refused); after the card is raised the server reads each draft back from the mailbox (the
 *    SAME shelf the send runs on) and stamps recipients/subject/snippet on the approval + card, or says the
 *    draft is gone — never touching the decision.
 * 2) A task "blocked on you" whose agent already registered `wait_for({ pr })` offered only Unblock /
 *    Unblock & run. Pinned: the card carries the open wait (+ PR url); the merge route scopes to that wait,
 *    refuses without the member's own GitHub, and never falls back to the bot.
 *
 * Isolated home; no ttyd; Composio replaced by a local stub (COMPOSIO_API_BASE).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-draft-test-'));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d !== undefined ? ' — ' + JSON.stringify(d).slice(0, 400) : ''}`));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Composio stub: connected accounts + the proxy's Gmail drafts.get ──────────────────────────────────
const DRAFTS = {
  'r-1': { to: 'Jane <jane@partner.example>', cc: 'ops@partner.example', subject: 'Re: listing', snippet: 'Thanks, that&#39;s great' },
  'r-2': { to: 'bob@other.example', subject: 'Follow-up', snippet: 'Checking in' },
};
const seen = { proxy: [], accounts: [] };
const stub = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url.startsWith('/api/v3/connected_accounts')) {
      const u = new URL(req.url, 'http://x').searchParams.get('user_ids');
      seen.accounts.push(u);
      return send(200, { items: [
        { id: 'ca_gmail', toolkit: { slug: 'gmail' }, status: 'ACTIVE', user_id: u, created_at: '2026-01-01' },
        { id: 'ca_old', toolkit: { slug: 'gmail' }, status: 'EXPIRED', user_id: u, created_at: '2026-01-01' },
      ] });
    }
    if (req.url === '/api/v3/tools/execute/proxy') {
      const b = JSON.parse(body || '{}');
      seen.proxy.push(b);
      const id = /drafts\/([\w-]+)\?/.exec(b.endpoint || '')?.[1];
      const d = DRAFTS[id];
      if (!d) return send(200, { data: { error: { code: 404, message: 'Requested entity was not found.' } }, status: 404 });
      const headers = [{ name: 'To', value: d.to }, { name: 'Subject', value: d.subject }, ...(d.cc ? [{ name: 'Cc', value: d.cc }] : [])];
      return send(200, { data: { id, message: { id: 'm' + id, snippet: d.snippet, payload: { headers } } }, status: 200 });
    }
    send(404, { error: 'stub: unknown route' });
  });
});

(async () => {
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  process.env.COMPOSIO_API_BASE = `http://127.0.0.1:${stub.address().port}`;

  const { unwrapComposioEnvelope } = require(path.join(ROOT, 'dist/capabilities/composio-envelope.js'));
  const { enrichArgs } = require(path.join(ROOT, 'dist/governance/enricher.js'));
  const { briefFor } = require(path.join(ROOT, 'dist/governance/briefer.js'));
  const G = require(path.join(ROOT, 'dist/connectors/gmail-drafts.js'));
  const { TenantRegistry } = require(path.join(ROOT, 'dist/tenant-registry.js'));
  const { createHttpServer } = require(path.join(ROOT, 'dist/server.js'));

  const ask = { effect: 'approve', level: 'head', riskClass: 'yellow', reason: 'email.send: emailExternal' };
  const envelope = (prefix, ids) => ({
    tool: `mcp__${prefix}__COMPOSIO_MULTI_EXECUTE_TOOL`,
    input: { tools: ids.map((id) => ({ tool_slug: 'GMAIL_SEND_DRAFT', arguments: { draft_id: id } })) },
  });

  console.log('\n\x1b[1m1) The envelope keeps every draft id; the brief counts the batch\x1b[0m');
  const u = unwrapComposioEnvelope('connector.call', envelope('composio-company', ['r-1', 'r-2', 'r-1', 'r-9']));
  assert(JSON.stringify(u.args.composioDraftIds) === JSON.stringify(['r-1', 'r-2', 'r-9']), 'every distinct draft id in the batch is recorded', u.args.composioDraftIds);
  const e = enrichArgs(u.capability, u.args, ['acme.example']);
  assert(e.emailSend === true && e.emailRecipients.length === 0, 'a draft send parses no recipients (the gap)', e);
  const b0 = briefFor('email.send', e, ask);
  assert(b0.headline === 'Send 4 emails to an unknown recipient', 'the headline says how many emails one approval sends', b0.headline);
  assert(b0.signature.endsWith('|unknown'), 'unknown recipients key the signature as unknown (always is refused)', b0.signature);
  assert(G.draftIdsOf(e).length === 3, 'draftIdsOf reads the batch');
  assert(G.draftIdsOf({ tool: 'mcp__composio__GMAIL_SEND_DRAFT', input: { draft_id: 'r-7' } })[0] === 'r-7', 'draftIdsOf reads a direct (non-envelope) draft send');

  console.log('\n\x1b[1m2) The signature is scoped to who the email goes to\x1b[0m');
  const one = briefFor('email.send', { ...e, composioBatch: undefined, composioDraftIds: ['r-1'], emailRecipients: ['b@x.example', 'a@x.example'] }, ask);
  const other = briefFor('email.send', { ...e, composioBatch: undefined, composioDraftIds: ['r-1'], emailRecipients: ['c@y.example'] }, ask);
  assert(one.signature !== other.signature, 'two emails to different people do not share an always-approve key', [one.signature, other.signature]);
  assert(one.signature.endsWith('|a@x.example,b@x.example'), 'recipients are sorted into the key', one.signature);
  const gone = briefFor('email.send', { ...e, emailDrafts: [{ id: 'r-9', to: [], cc: [], bcc: [], missing: true }], composioBatch: undefined, composioDraftIds: ['r-9'] }, ask);
  assert(/no longer exists/.test(gone.target.label) && /approving sends nothing/.test(gone.rationale), 'a deleted draft is named on the card', gone);

  console.log('\n\x1b[1m3) Parsing the proxy response\x1b[0m');
  const parsed = G.parseDraftResponse('r-1', { data: { message: { snippet: 'Hi &amp; bye &#39;x&#39;', payload: { headers: [{ name: 'To', value: 'A <A@B.example>, c@d.example' }, { name: 'Subject', value: 'S' }] } } } });
  assert(parsed.to.join() === 'a@b.example,c@d.example' && parsed.subject === 'S' && parsed.snippet === "Hi & bye 'x'", 'headers → addresses/subject, snippet unescaped', parsed);
  assert(G.parseDraftResponse('r-x', { data: { error: { code: 404 } }, status: 404 }).missing === true, "Gmail's 404 → missing");
  assert(G.parseDraftResponse('r-x', { data: {} }) === null, 'an unreadable payload is "unknown", not "missing"');

  console.log('\n\x1b[1m4) End to end: the gate raises the card, the server fills it in from the mailbox\x1b[0m');
  const registry = new TenantRegistry(ROOT, 0, path.join(ROOT, 'config/agent-os.config.json'));
  registry.bootAll();
  const { os: aos, tm } = registry.default();
  aos.settings.setComposioApiKey('ck_test');
  const owner = aos.team.listMembers().find((m) => m.role === 'owner');
  const AGENT = [...aos.agents.values()][0].id;
  let seq = 0;
  const mkSession = (spawnedBy = 'automation:au_x') => {
    const id = `ses_drf${String(++seq).padStart(4, '0')}`;
    aos.db.prepare('INSERT INTO term_sessions (id,agent,title,task,tmux,status,headless,claude_session_id,secret,spawned_by,run_as,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, AGENT, 'run', 'run', `aos-${id}`, 'running', 1, `cs-${id}`, `sec-${id}`, spawnedBy, owner.id, Date.now(), Date.now());
    return id;
  };
  const s1 = mkSession();
  const g1 = tm.gate(s1, AGENT, 'connector.call', envelope('composio-company', ['r-1', 'r-2', 'r-9']), 'send the follow-ups');
  assert(g1.decision === 'pending', 'an external draft send still needs approval (decision unchanged)', g1);
  for (let i = 0; i < 40 && !aos.db.prepare("SELECT 1 FROM audit_events WHERE type = 'approval.draft.resolved'").get(); i++) await wait(50);
  const ap = JSON.parse(aos.db.prepare('SELECT args, status FROM approvals WHERE id = ?').get(g1.gateId).args);
  assert(seen.accounts.includes('service:testco'), 'the lookup used the COMPANY shelf the send runs on', seen.accounts);
  assert(seen.proxy.every((p) => p.connected_account_id === 'ca_gmail'), 'only the ACTIVE gmail account is asked', seen.proxy.map((p) => p.connected_account_id));
  assert(JSON.stringify(ap.emailRecipients) === JSON.stringify(['jane@partner.example', 'ops@partner.example', 'bob@other.example']), 'recipients (to + cc) are stamped on the approval', ap.emailRecipients);
  assert(ap.emailDrafts.length === 3 && ap.emailDrafts.find((d) => d.id === 'r-9').missing === true, 'the deleted draft is flagged missing', ap.emailDrafts);
  const card = JSON.parse(aos.db.prepare('SELECT args FROM messages WHERE approval_id = ?').get(g1.gateId).args);
  assert(card.brief.headline.startsWith('Send 3 emails to ') && card.brief.headline.includes('jane@partner.example'), 'the card brief is rewritten with the real recipients', card.brief.headline);
  assert(/1 of 3 drafts no longer exist/.test(card.brief.rationale), 'the card warns one draft is gone', card.brief.rationale);
  assert(card.emailDrafts?.[0]?.subject === 'Re: listing', 'the card carries each draft\'s subject', card.emailDrafts);
  assert(aos.db.prepare('SELECT status FROM approvals WHERE id = ?').get(g1.gateId).status === 'pending', 'the approval is still pending — the lookup never decides');

  console.log('\n\x1b[1m5) "Always" on an email with unknown recipients is refused\x1b[0m');
  const srv = createHttpServer(registry);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const cookie = `aos_sid=${aos.team.createSession(owner.id)}`;
  assert(!!cookie, 'signed in as the owner', cookie);
  const nosig = mkSession();
  aos.settings.setComposioApiKey(''); // no lookup → recipients stay unknown
  const g2 = tm.gate(nosig, AGENT, 'connector.call', envelope('composio-company', ['r-1']), 'send');
  const always = await fetch(`${base}/api/approvals/${g2.gateId}/always`, { method: 'POST', headers: { cookie } });
  assert(always.status === 409, 'always-approve refuses an email with unknown recipients', always.status);
  assert(aos.db.prepare('SELECT status FROM approvals WHERE id = ?').get(g2.gateId).status === 'pending', '…and leaves the approval pending');
  assert(aos.db.prepare("SELECT COUNT(*) n FROM auto_approvals").get().n === 0, '…and adds no rule');

  console.log('\n\x1b[1m6) A blocked task waiting on a PR carries the wait; merge is scoped to it\x1b[0m');
  const tid = aos.tasks.create({ tenant: aos.tenant, title: 'harden', body: '', createdBy: owner.id, owner: owner.id, assignee: `agent:${AGENT}` }).id;
  aos.tasks.update(tid, { status: 'blocked', blockedOn: 'human', by: owner.id });
  const ts = mkSession(`task:${tid}`);
  const now = Date.now();
  aos.db.prepare(`INSERT INTO agent_waits (id,tenant,agent,session_id,transcript,run_as,kind,target,then_text,label,status,origin,checks,created_at,expires_at,next_check_at,updated_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('wt_t1', 'testco', AGENT, ts, `cs-${ts}`, owner.id, 'pr', 'acme/api#12', 'verify', 'PR acme/api#12', 'waiting', 'tool', 0, now, now + 864e5, now + 6e5, now);
  const w = tm.taskOpenWaits([tid])[tid];
  assert(w && w.id === 'wt_t1' && w.url === 'https://github.com/acme/api/pull/12', 'the open PR wait is found for the task, with its url', w);
  const stale = await fetch(`${base}/api/tasks/${tid}/merge-pr`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ waitId: 'wt_other' }) });
  assert(stale.status === 409, 'a merge naming a different wait is refused', stale.status);
  const nogh = await fetch(`${base}/api/tasks/${tid}/merge-pr`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ waitId: 'wt_t1' }) });
  const nj = await nogh.json();
  assert(nogh.status === 412 && /link your GitHub/.test(nj.error) && nj.url, 'no linked GitHub → refused with the PR link (never the bot)', { status: nogh.status, nj });
  aos.db.prepare("UPDATE agent_waits SET status = 'met' WHERE id = 'wt_t1'").run();
  assert(!tm.taskOpenWaits([tid])[tid], 'a met wait no longer shows on the card');

  srv.close(); stub.close();
  registry.stopAll?.();
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((err) => { console.error(err); try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {} process.exit(1); });
