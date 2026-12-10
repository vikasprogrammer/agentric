#!/usr/bin/env node
/* Telegram chat watch + agent bots.
 *
 * The defect: native Telegram ingress dropped every group message that didn't @-mention the bot, and it
 * could only ever be the ONE company bot. So the only way for an agent to follow a group conversation — a
 * supplier group that already talks to its own brand bot — was an agent that polled `getUpdates` itself
 * on a cron, with the token in a dotfile. On one tenant that hourly router ran 343 times in 14
 * days and 96% of the runs found nothing; a reply could also wait up to an hour.
 *
 * What this pins:
 *   - a `telegram` automation scoped to an exact chat id is a WATCH: an unaddressed message there fires
 *     it, with no router and no ack; `*` / event-type scopes never wake on a watch (that would multiply a
 *     live tenant's spend with nobody editing anything); `when`/`unless` refine it, validated at save;
 *   - a message while the watch's run is still going joins that run; once it ended, the next message
 *     starts a fresh run (never a revive — a busy group must not become one ever-growing transcript);
 *   - an agent bot (token in the vault, key named in Settings) serves watches only, its runs are bound to
 *     it, and `telegram_reply` answers AS that bot; two bots in one group fire the watch once;
 *   - a restart processes a queued watched-chat message (< 24h) but still skips stale mentions;
 *   - `getMe`'s Group Privacy flag reaches `status()`.
 *
 * Isolated home; Telegram's wire is a stubbed `fetch`, the session backend is stubbed. */
const fs = require('fs');
const osMod = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(osMod.tmpdir(), 'aos-tgwatch-test-'));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';
delete process.env.AGENT_OS_SECRET_KEY;

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d ? ' — ' + d : ''}`));
const throws = (fn) => { try { fn(); return ''; } catch (e) { return e && e.message ? e.message : 'threw'; } };
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

const COMPANY = '111:COMPANYTOKEN';
const AGENT = '222:AGENTTOKEN';
const GROUP = '-1001234567890';
const OTHER = '-100999';

// ── Telegram wire stub ───────────────────────────────────────────────────────────
const calls = [];
const queued = { [COMPANY]: [], [AGENT]: [] }; // updates handed out by the next non-long-poll getUpdates
let canReadAll = { [COMPANY]: false, [AGENT]: true };
let msgSeq = 5000;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (!u.includes('api.telegram.org')) return realFetch(url, init);
  const m = u.match(/\/(file\/)?bot([^/]+)\/(.*)$/);
  const token = m ? m[2] : '';
  const method = m ? m[3].split('?')[0] : '';
  const body = init.body ? (() => { try { return JSON.parse(init.body); } catch { return {}; } })() : {};
  calls.push({ token, method, body, file: !!(m && m[1]) });
  const ok = (result) => ({ ok: true, status: 200, json: async () => ({ ok: true, result }), arrayBuffer: async () => new ArrayBuffer(0) });
  if (m && m[1]) { // a file download
    const buf = Buffer.alloc(12 * 1024 * 1024, 1);
    return { ok: true, status: 200, headers: { get: () => String(buf.length) }, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length), body: null };
  }
  if (method === 'getMe') return ok({ id: token === COMPANY ? 111 : 222, username: token === COMPANY ? 'CompanyBot' : 'BrandBot', can_read_all_group_messages: canReadAll[token] });
  if (method === 'getUpdates') {
    if (body.timeout > 0) { // the long poll: park until aborted
      return new Promise((_, rej) => { init.signal?.addEventListener('abort', () => rej(new Error('aborted'))); });
    }
    const out = queued[token] || [];
    queued[token] = [];
    return ok(out);
  }
  if (method === 'getFile') return ok({ file_path: 'photos/x.jpg', file_size: 12 * 1024 * 1024 });
  if (method === 'sendMessage' || method === 'setMyCommands') return ok({ message_id: ++msgSeq });
  return ok({});
};

const { loadAgentOS } = require(path.join(ROOT, 'dist/kernel.js'));
const { TerminalManager } = require(path.join(ROOT, 'dist/terminal.js'));
const { Automations } = require(path.join(ROOT, 'dist/edge/automations.js'));
const { TelegramSocket, telegramTokenFor } = require(path.join(ROOT, 'dist/edge/telegram-socket.js'));

const aos = loadAgentOS();
const tm = new TerminalManager(aos, 'http://127.0.0.1:0', path.join(HOME, 'tmux.sock'));
tm.backend.aliveNames = () => new Set();
tm.backend.kill = () => {}; tm.backend.hasClient = () => false;
tm.backend.spawn = () => {}; tm.backend.capturePane = () => null;
const autos = new Automations(aos, tm);
aos.agents.set('router', { id: 'router', name: 'Router', runtime: 'claude-code', dir: HOME });
aos.agents.set('helper', { id: 'helper', name: 'Helper', runtime: 'claude-code', dir: HOME });

let seq = 0;
const fires = [];
autos.fire = (a, opts) => { const id = `s${++seq}`; fires.push({ automation: a.id, agent: a.agentId, sessionId: id, extra: opts.extra, telegram: opts.telegram }); return { ok: true, sessionId: id, tmux: id }; };
const routed = [];
autos.routeUnmatched = async (o) => { routed.push(o); return { sessions: [], agents: [], reply: 'help list' }; };
const staged = [];
autos.stageInboundFiles = (sid, files) => { staged.push({ sid, files }); };

const update = (over = {}, msg = {}) => ({
  update_id: ++seq + 100,
  message: { message_id: ++msgSeq, date: Math.floor(Date.now() / 1000), chat: { id: Number(GROUP), type: 'group', title: 'Suppliers' }, from: { id: 9001, is_bot: false, first_name: 'Dana' }, text: 'Price for the black chair is 4500', ...msg },
  ...over,
});
const sends = (token) => calls.filter((c) => c.method === 'sendMessage' && c.token === token);

(async () => {
  aos.settings.setTelegramBotToken(COMPANY, 'test');
  const company = new TelegramSocket(aos, autos);
  // Fill in what connect() would have learned, without starting the loop for the lane tests.
  company.botId = '111'; company.botUsername = 'CompanyBot';

  // ── 1. nothing watched: the old behaviour exactly ─────────────────────────────
  console.log('\n1) no watch → unaddressed group chatter is dropped, as before');
  let n = fires.length;
  await company.dispatch(update());
  assert(fires.length === n && routed.length === 0, 'an unaddressed message in an unwatched group fires nothing and never reaches the router');

  // ── 2. save-time validation ────────────────────────────────────────────────────
  console.log('\n2) the filter grammar is validated when saved');
  assert(/could not parse/.test(throws(() => autos.add({ agentId: 'router', name: 'bad', type: 'telegram', filter: `${GROUP} when text`, task: 't' }))), 'a malformed `when` clause is refused at add()');
  const wild = autos.add({ agentId: 'helper', name: 'catch-all', type: 'telegram', filter: '*', task: 'anything' });
  const mention = autos.add({ agentId: 'helper', name: 'mentions', type: 'telegram', filter: 'mention', task: 'mentions' });
  const watch = autos.add({ agentId: 'router', name: 'watch', type: 'telegram', filter: `${GROUP} unless actor == "Spam Bot"`, task: 'Route each message.' });
  assert(watch.mode === 'headless', 'a telegram automation still defaults to unattended');
  assert(/could not parse/.test(throws(() => autos.update(watch.id, { filter: `${GROUP} unless foo` }))), 'and a malformed edit is refused at update()');
  assert(autos.watchesTelegramChat(GROUP) && !autos.watchesTelegramChat(OTHER), 'watchesTelegramChat names exactly the scoped chat');

  // ── 3. the watch fires ─────────────────────────────────────────────────────────
  console.log('\n3) an unaddressed message in a watched group');
  n = fires.length; const sentBefore = sends(COMPANY).length;
  await company.dispatch(update());
  const f = fires.slice(n);
  assert(f.length === 1 && f[0].automation === watch.id, 'fires ONLY the chat-scoped automation (not `*`, not `mention`)', JSON.stringify(f.map((x) => x.automation)));
  assert(/which you watch/.test(f[0]?.extra || '') && /Nobody addressed you/.test(f[0]?.extra || ''), 'the prompt says it is a watch, unaddressed');
  assert(/"Suppliers"/.test(f[0]?.extra || ''), 'and names the group');
  assert(f[0]?.telegram?.chat === GROUP && f[0]?.telegram?.bot === '', 'bound to the chat, on the company bot');
  assert(sends(COMPANY).length === sentBefore, 'no ack is posted — nobody spoke to the bot');
  assert(routed.length === 0, 'the router never runs on a watch');
  n = fires.length;
  await company.dispatch(update({}, { from: { id: 77, is_bot: false, first_name: 'Spam Bot' } }));
  assert(fires.length === n, '`unless actor == …` drops a named sender');
  const audit = aos.db.prepare("SELECT data FROM audit_events WHERE type='trigger.telegram' ORDER BY rowid DESC LIMIT 1").get();
  assert(audit && /"watch":true/.test(audit.data) && /"dropped":"unless actor == /.test(audit.data), 'the audit row says it was a watch and names the refusing predicate', audit && audit.data);
  n = fires.length;
  await company.dispatch(update({}, { chat: { id: Number(OTHER), type: 'group', title: 'Other' } }));
  assert(fires.length === n, 'an unwatched group is still ignored');

  // ── 4. addressed messages keep the mention path ─────────────────────────────────
  console.log('\n4) an @mention in a watched group keeps the mention path');
  n = fires.length;
  await company.dispatch(update({}, { text: '@CompanyBot what is the stock?' }));
  const fm = fires.slice(n).map((x) => x.automation).sort();
  assert(fm.length === 3 && fm.includes(watch.id) && fm.includes(wild.id) && fm.includes(mention.id), 'a mention fires the mention subscribers AND the chat-scoped automation', JSON.stringify(fm));
  assert(!/which you watch/.test(fires[fires.length - 1]?.extra || ''), 'with the addressed prompt, not the watch one');

  // ── 5. continuity: join the live run, never revive an ended one ───────────────────
  console.log('\n5) a message while the watch run is still going joins it');
  autos.remove(wild.id); autos.remove(mention.id);
  const live = tm.createSession('router', 'watch', 'route', `automation:${watch.id}`, true, undefined, undefined, undefined, undefined, false, undefined, undefined, { chat: GROUP, messageId: '1' });
  aos.db.prepare('UPDATE term_sessions SET claude_session_id = ? WHERE id = ?').run('claude-1', live.id);
  const delivered = []; let revived = 0;
  const realReach = tm.reachable.bind(tm);
  let alive = true;
  tm.reachable = (id) => (id === live.id ? alive : realReach(id));
  tm.deliverToResident = (id, text) => { if (id === live.id && alive) { delivered.push(text); return true; } return false; };
  tm.reviveResident = () => { revived++; return true; };
  n = fires.length;
  await company.dispatch(update({}, { text: 'and the white one is 5200' }));
  assert(fires.length === n && delivered.length === 1 && /5200/.test(delivered[0]), 'typed into the live run instead of starting another');
  alive = false;
  n = fires.length;
  await company.dispatch(update({}, { text: 'photos coming tomorrow' }));
  assert(fires.length === n + 1 && revived === 0, 'once the run ended, the next message fires a FRESH watch run (no revive)');

  // ── 6. media: a watch takes files up to the Bot API limit ─────────────────────────
  console.log('\n6) media in a watched group');
  staged.length = 0;
  await company.dispatch(update({}, { text: undefined, caption: undefined, photo: [{ file_id: 'small', file_size: 100 }, { file_id: 'big', file_unique_id: 'u1', file_size: 12 * 1024 * 1024 }] }));
  assert(staged.length === 1 && staged[0].files.length === 1 && staged[0].files[0].data.length === 12 * 1024 * 1024, 'an uncaptioned 12 MB photo reaches the watch run (the mention path stops at 8 MB)', JSON.stringify(staged.map((s) => s.files.length)));

  // ── 7. agent bots ──────────────────────────────────────────────────────────────
  console.log('\n7) an agent bot (token in the vault)');
  aos.secrets.set(aos.tenant, 'BRAND_TELEGRAM_TOKEN', AGENT, { principal: '*', updatedBy: 'test' });
  aos.settings.setTelegramAgentBots(['BRAND_TELEGRAM_TOKEN', 'BRAND_TELEGRAM_TOKEN', ' '], 'test');
  assert(JSON.stringify(aos.settings.telegramAgentBots()) === '["BRAND_TELEGRAM_TOKEN"]', 'agent bot keys are deduped and trimmed');
  assert(telegramTokenFor(aos, 'BRAND_TELEGRAM_TOKEN') === AGENT && telegramTokenFor(aos, '') === COMPANY, 'telegramTokenFor resolves the vault key / the company token');
  const brand = new TelegramSocket(aos, autos, { bot: 'BRAND_TELEGRAM_TOKEN' });
  brand.botId = '222'; brand.botUsername = 'BrandBot';
  n = fires.length;
  await brand.dispatch(update());
  const fb = fires.slice(n);
  assert(fb.length === 1 && fb[0].telegram?.bot === 'BRAND_TELEGRAM_TOKEN', 'its message fires the watch, bound to the agent bot');
  assert(/as @BrandBot/.test(fb[0]?.extra || ''), 'and the prompt says replies go out as that bot');
  n = fires.length; const routedN = routed.length;
  await brand.dispatch(update({}, { text: '@BrandBot hello', chat: { id: Number(OTHER), type: 'group', title: 'Other' } }));
  await brand.dispatch(update({}, { text: 'hi', chat: { id: 4242, type: 'private' } }));
  assert(fires.length === n && routed.length === routedN, 'an agent bot ignores unwatched chats — mentions and DMs included — and never routes');

  console.log('\n   two bots in one group fire the watch once');
  const twin = update({}, { text: 'one message, two bots' });
  n = fires.length;
  await company.dispatch(twin);
  await brand.dispatch(JSON.parse(JSON.stringify(twin)));
  assert(fires.length === n + 1, '(chat, message id) is claimed by the first bot to see it');

  console.log('\n   telegram_reply answers as the bot the run is bound to');
  const brandRun = tm.createSession('router', 'watch', 'route', `automation:${watch.id}`, true, undefined, undefined, undefined, undefined, false, undefined, undefined, { chat: GROUP, messageId: '77', bot: 'BRAND_TELEGRAM_TOKEN' });
  const row = aos.db.prepare('SELECT bot FROM telegram_threads WHERE session_id = ?').get(brandRun.id);
  assert(row && row.bot === 'BRAND_TELEGRAM_TOKEN', 'the binding records the agent bot');
  const r1 = await company.reply(brandRun.id, 'Noted, thanks!');
  const last = calls.filter((c) => c.method === 'sendMessage').pop();
  assert(r1.ok && last.token === AGENT && String(last.body.chat_id) === GROUP && String(last.body.reply_to_message_id) === '77', 'the reply is sent with the AGENT bot token, as a reply to the message', JSON.stringify(last && { t: last.token, b: last.body }));
  const r2 = await company.reply(live.id, 'company answer');
  assert(r2.ok && calls.filter((c) => c.method === 'sendMessage').pop().token === COMPANY, 'a company-bot run still replies as the company bot');
  aos.secrets.delete(aos.tenant, 'BRAND_TELEGRAM_TOKEN', '*');
  const r3 = await company.reply(brandRun.id, 'x');
  assert(!r3.ok && /BRAND_TELEGRAM_TOKEN/.test(r3.error), 'a missing vault secret is a clear error, never a silent fall-back to the company bot', JSON.stringify(r3));
  const auditStr = aos.db.prepare("SELECT group_concat(data) d FROM audit_events WHERE type LIKE 'telegram.%'").get().d || '';
  assert(!auditStr.includes('AGENTTOKEN') && !auditStr.includes('COMPANYTOKEN'), 'no bot token lands in the audit trail');
  aos.secrets.set(aos.tenant, 'BRAND_TELEGRAM_TOKEN', AGENT, { principal: '*', updatedBy: 'test' });

  // ── 8. lifecycle: child sockets, privacy flag, restart replay ─────────────────────
  console.log('\n8) start(): agent-bot children, Group Privacy, restart replay');
  const old = Math.floor((Date.now() - 30 * 3600 * 1000) / 1000);
  queued[AGENT] = [
    update({}, { text: 'sent while we were down', message_id: 9101 }),
    update({}, { text: 'two days old', message_id: 9102, date: old }),
    update({}, { text: '@BrandBot stale request', message_id: 9103, chat: { id: Number(OTHER), type: 'group', title: 'Other' } }),
  ];
  queued[COMPANY] = [update({}, { text: '@CompanyBot do the thing', message_id: 9104, chat: { id: Number(OTHER), type: 'group', title: 'Other' } })];
  n = fires.length; const routedBefore = routed.length;
  const live2 = new TelegramSocket(aos, autos);
  await live2.start();
  await tick(80);
  const st = live2.status();
  assert(st.connected && st.username === 'CompanyBot' && st.canReadAll === false, 'status() reports the company bot with Group Privacy ON', JSON.stringify(st));
  const ab = (st.agentBots || [])[0];
  assert(ab && ab.key === 'BRAND_TELEGRAM_TOKEN' && ab.connected && ab.username === 'BrandBot' && ab.canReadAll === true, 'and each agent bot, connected, with its own privacy flag', JSON.stringify(st.agentBots));
  const replayed = fires.slice(n).map((x) => x.extra || '');
  assert(replayed.length === 1 && /sent while we were down/.test(replayed[0]), 'a queued watched-chat message (<24h) is processed after a restart', JSON.stringify(replayed.map((x) => x.slice(0, 60))));
  assert(routed.length === routedBefore, 'stale queued mentions are still skipped');
  assert(calls.some((c) => c.method === 'setMyCommands' && c.token === COMPANY) && !calls.some((c) => c.method === 'setMyCommands' && c.token === AGENT), 'only the company bot registers the /command menu');
  live2.stop();
  assert(!live2.status().connected, 'stop() takes the children down with it');

  console.log('\n   one token, one poller');
  aos.secrets.set(aos.tenant, 'DUP_TOKEN', COMPANY, { principal: '*', updatedBy: 'test' });
  aos.settings.setTelegramAgentBots(['DUP_TOKEN'], 'test');
  const live3 = new TelegramSocket(aos, autos);
  await live3.start(); await tick(40);
  const skipped = aos.db.prepare("SELECT data FROM audit_events WHERE type='telegram.agent_bot.skipped' ORDER BY rowid DESC LIMIT 1").get();
  assert(skipped && /DUP_TOKEN/.test(skipped.data), 'an agent bot carrying the company token is refused (it would 409 the company poller)');
  live3.stop();

  console.log(`\n${fail ? '\x1b[31m' : '\x1b[32m'}${pass} passed, ${fail} failed\x1b[0m`);
  fs.rmSync(HOME, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); fs.rmSync(HOME, { recursive: true, force: true }); process.exit(1); });
