#!/usr/bin/env node
/* Chat continuity — when a PLAIN chat message continues the conversation it lands in, continues it with
 * a nudge, or starts a fresh run (src/edge/chat-continuity.ts).
 *
 * Before the rule, a Slack/Discord DM continued the newest run that had pinged the sender in the last
 * 24h — finished or not, and counted from the notification rather than the last exchange — and a
 * Telegram chat continued its last run forever. The rule: mid-turn or quiet < 30 min → continue silently;
 * reported done and quiet ≥ 4h, or quiet ≥ 24h → start fresh with the same agent (offering `continue`);
 * anything between → continue and offer `new`.
 *
 * Isolated home; fetch, deliver/revive/stop and the routers are stubbed so no tmux, claude or network. */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-chatcont-test-'));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';
delete process.env.AGENT_OS_SECRET_KEY;

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d ? ' — ' + d : ''}`));
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const MIN = 60_000, HOUR = 60 * MIN;

const { loadAgentOS } = require(path.join(ROOT, 'dist/kernel.js'));
const { TerminalManager } = require(path.join(ROOT, 'dist/terminal.js'));
const { Automations } = require(path.join(ROOT, 'dist/edge/automations.js'));
const { SlackSocket } = require(path.join(ROOT, 'dist/edge/slack-socket.js'));
const { DiscordSocket } = require(path.join(ROOT, 'dist/edge/discord-socket.js'));
const { TelegramSocket } = require(path.join(ROOT, 'dist/edge/telegram-socket.js'));
const { continuityVerdict, parseContinuityCommand, sanitizeChatContinuity } = require(path.join(ROOT, 'dist/edge/chat-continuity.js'));

const aos = loadAgentOS();
const tm = new TerminalManager(aos, 'http://127.0.0.1:0', path.join(HOME, 'tmux.sock'));
const autos = new Automations(aos, tm);
const sockets = { slack: new SlackSocket(aos, autos), discord: new DiscordSocket(aos, autos), telegram: new TelegramSocket(aos, autos) };
sockets.telegram.botId = '999';
aos.settings.setSlackBotToken('xoxb-test');
aos.settings.setDiscordBotToken('test-token');
aos.settings.setTelegramBotToken('tg-test');

// All three REST APIs, stubbed; every bot post is logged per platform.
let nextMsg = 1000;
const posted = [];
global.fetch = async (url, init) => {
  const u = String(url);
  const body = init && init.body ? JSON.parse(init.body) : {};
  if (u.includes('conversations.open')) return { ok: true, json: async () => ({ ok: true, channel: { id: 'DM_' + body.users } }) };
  if (u.includes('chat.postMessage')) { const ts = `17000${++nextMsg}.0001`; posted.push({ platform: 'slack', content: body.text }); return { ok: true, json: async () => ({ ok: true, ts }) }; }
  if (u.includes('/sendMessage')) { const id = ++nextMsg; posted.push({ platform: 'telegram', content: body.text }); return { ok: true, json: async () => ({ ok: true, result: { message_id: id } }) }; }
  if (u.endsWith('/users/@me/channels')) return { ok: true, json: async () => ({ id: 'DM_' + body.recipient_id }) };
  if (u.includes('discord')) { posted.push({ platform: 'discord', content: body.content }); return { ok: true, json: async () => ({ id: 'BOT' + (++nextMsg) }) }; }
  return { ok: true, json: async () => ({ ok: true, messages: [] }) };
};

const { member } = aos.team.invite({ email: 'owner@testco.dev', role: 'owner' });
aos.db.prepare("UPDATE members SET status='active' WHERE id=?").run(member.id);
for (const a of ['alpha', 'beta']) aos.agents.set(a, { id: a, name: a, dir: HOME, runtime: 'claude-code' });

let n = 0;
const mkSession = (agent, o = {}) => {
  const id = 'ts_' + (++n);
  const cols = {
    id, agent, title: o.title || 'Q3 report', task: 'x', tmux: 'aos-' + id, status: 'running', spawned_by: member.id, run_as: member.id,
    claude_session_id: 'cs_' + id, archived_at: null, created_at: Date.now(), updated_at: Date.now(), ...o,
  };
  aos.db.prepare('INSERT INTO term_sessions (id,agent,title,task,tmux,status,spawned_by,run_as,claude_session_id,archived_at,created_at,updated_at) VALUES (@id,@agent,@title,@task,@tmux,@status,@spawned_by,@run_as,@claude_session_id,@archived_at,@created_at,@updated_at)').run(cols);
  return id;
};
/** Make a conversation `ms` quiet: the run last spoke then, we last pinged then, the human last wrote then. */
const quiet = (sid, ms) => {
  const at = Date.now() - ms;
  aos.db.prepare('UPDATE term_sessions SET last_activity = ?, created_at = ? WHERE id = ?').run(at, at - 1000, sid);
  aos.db.prepare('UPDATE session_dms SET created_at = ? WHERE session_id = ?').run(at, sid);
  aos.db.prepare('UPDATE chat_convos SET last_at = ?').run(at);
};
const setStatus = (sid, status) => aos.db.prepare('UPDATE term_sessions SET status = ? WHERE id = ?').run(status, sid);

const delivered = [], stopped = [], interrupted = [], routed = [];
tm.deliverToResident = (id, text) => { delivered.push({ id, text }); return true; };
tm.reviveResident = () => false;
tm.stopSession = (id) => { stopped.push(id); return true; };
tm.interruptTurn = (id) => { interrupted.push(id); return true; };
const lastTo = () => delivered[delivered.length - 1];
// No tmux here: report "couldn't poll" so a row's own turn stamps decide whether it is mid-turn.
tm.backend.aliveNames = () => null;

// One driver per platform: how the human's message arrives, and what a fresh spawn binds.
let mid = 0;
const P = {
  slack: {
    user: 'S_OWNER', chat: 'DM_S_OWNER',
    dm: (text) => sockets.slack.dispatch({ payload: { event: { type: 'message', channel: 'DM_S_OWNER', channel_type: 'im', user: 'S_OWNER', text, ts: `18000${++mid}.0002` } } }),
  },
  discord: {
    user: 'D_OWNER', chat: 'DM_D_OWNER',
    dm: (text) => sockets.discord.dispatch({ id: 'U' + (++mid), channel_id: 'DM_D_OWNER', author: { id: 'D_OWNER', username: 'owner' }, content: text }),
  },
  telegram: {
    user: '4242', chat: '4242',
    dm: (text) => sockets.telegram.dispatch({ message: { message_id: 50000 + (++mid), chat: { id: 4242, type: 'private' }, from: { id: 4242, username: 'owner' }, text } }),
  },
};
for (const p of Object.keys(P)) {
  aos.team.setIdentity(member.id, p, P[p].user);
  // The router, stubbed: a fresh spawn is a new session row (bound to the chat on Telegram, as the real
  // spawn does), run by whoever the socket said the conversation belongs to.
  const fire = 'fire' + p[0].toUpperCase() + p.slice(1);
  autos[fire] = async (event, runAs, opts = {}) => {
    routed.push({ platform: p, text: event.text, fallbackAgent: opts.fallbackAgent, preface: opts.preface });
    if (!opts.fallbackAgent) return { fired: 0, sessions: [], agents: [] };
    const sid = mkSession(opts.fallbackAgent, { title: 'fresh run' });
    if (p === 'telegram') aos.db.prepare('INSERT INTO telegram_threads (session_id, chat_id, message_thread_id, message_id, created_at) VALUES (?, ?, ?, ?, ?)').run(sid, event.chat, '', '1', Date.now());
    return { fired: 1, sessions: [sid], agents: [opts.fallbackAgent] };
  };
}

async function run(p) {
  const X = P[p];
  const say = async (text) => { await X.dm(text); await tick(); };
  const note = () => posted.filter((m) => m.platform === p).pop()?.content || '';
  const notify = (sid) => tm.bindSessionDm(sid, p, X.user, member.id);   // "we DM'd you about this run"
  const routedLast = () => routed[routed.length - 1];
  // Each scenario is its own conversation: forget the previous one, as a day's gap would.
  const scene = () => { aos.db.prepare('DELETE FROM session_dms').run(); aos.db.prepare('DELETE FROM chat_convos').run(); aos.db.prepare('DELETE FROM telegram_threads').run(); };

  console.log(`\n\x1b[1m[${p}] 1) a live conversation just continues\x1b[0m`);
  const s1 = mkSession('alpha');
  notify(s1);
  await say('and the second half?');
  assert(lastTo().id === s1 && lastTo().text === 'and the second half?', 'a reply minutes later goes into the same run');
  assert(/Sent to/.test(note()) && !/Continuing with/.test(note()), '…with the ordinary ack — no nudge');

  console.log(`\n\x1b[1m[${p}] 2) quiet for hours: continue, and say so\x1b[0m`);
  quiet(s1, 3 * HOUR);
  await say('also add a chart');
  assert(lastTo().id === s1 && lastTo().text === 'also add a chart', 'the message still reaches the run');
  assert(/Continuing with/.test(note()) && /alpha/.test(note()) && /Q3 report/.test(note()) && /3h/.test(note()) && /new/.test(note()), 'the ack names the agent, the conversation and the quiet time, and offers `new`', note());

  console.log(`\n\x1b[1m[${p}] 3) "new" undoes that: same message, fresh run, same agent\x1b[0m`);
  const before = routed.length;
  await say('new');
  assert(interrupted.includes(s1), 'the continued run\'s turn is interrupted so the message isn\'t acted on twice');
  assert(routed.length === before + 1 && routedLast().text === 'also add a chart' && routedLast().fallbackAgent === 'alpha', 'the ORIGINAL message starts a fresh run with the same agent', JSON.stringify(routedLast()));
  assert(/NEW conversation/.test(routedLast().preface) && routedLast().preface.includes(s1), '…which is told what it replaces, and not to assume its context');
  assert(/Started fresh with/.test(note()) && !/continue/.test(note()), 'the ack says fresh — no `continue` offer, the human chose this');
  const s2 = n; // the fresh session the stub just made
  await say('make it a bar chart');
  assert(lastTo().id === 'ts_' + s2, 'the next plain message continues the FRESH run, not the old one');

  scene();
  console.log(`\n\x1b[1m[${p}] 4) a finished run that has gone quiet: start fresh, offer "continue"\x1b[0m`);
  const s3 = mkSession('beta', { title: 'Deploy audit' });
  notify(s3);
  setStatus(s3, 'done');
  aos.db.prepare('UPDATE term_sessions SET report_summary = ? WHERE id = ?').run('All 12 services pass.', s3);
  quiet(s3, 5 * HOUR);
  const dBefore = delivered.length, rBefore = routed.length;
  await say('can you check the billing export');
  assert(delivered.length === dBefore, 'nothing is delivered into the finished run');
  assert(routed.length === rBefore + 1 && routedLast().fallbackAgent === 'beta' && routedLast().text === 'can you check the billing export', 'a fresh run starts with the same agent');
  assert(routedLast().preface.includes('All 12 services pass.') && /finished 5h ago/.test(routedLast().preface), '…carrying a one-line recap of what it replaces');
  assert(/Started fresh with/.test(note()) && /Deploy audit/.test(note()) && /finished 5h ago/.test(note()) && /continue/.test(note()), 'the ack explains why and offers `continue`', note());
  const s4 = 'ts_' + n;
  await say('continue');
  assert(lastTo().id === s3 && lastTo().text === 'can you check the billing export', '`continue` sends the ORIGINAL message to the previous run');
  assert(stopped.includes(s4), '…and stops the fresh run it replaces');
  assert(/Back with/.test(note()) && /Deploy audit/.test(note()), '…and says so');
  await say('thanks');
  assert(lastTo().id === s3, 'the conversation stays with the reopened run');

  scene();
  console.log(`\n\x1b[1m[${p}] 5) what must NOT trigger it\x1b[0m`);
  const s5 = mkSession('alpha', { title: 'Long migration' });
  notify(s5);
  quiet(s5, 5 * HOUR);
  aos.db.prepare('UPDATE term_sessions SET busy_since = ? WHERE id = ?').run(Date.now() - 1000, s5);   // mid-turn
  let r0 = routed.length;
  await say('skip the archive tables');
  assert(lastTo().id === s5 && routed.length === r0 && !/Continuing with/.test(note()), 'a run that is mid-turn takes the message silently, however long since the last exchange');
  aos.db.prepare('UPDATE term_sessions SET busy_since = NULL WHERE id = ?').run(s5);
  setStatus(s5, 'done');
  quiet(s5, 5 * HOUR);
  aos.settings.setChatContinuity({ enabled: false });
  r0 = routed.length;
  await say('one more');
  assert(lastTo().id === s5 && routed.length === r0 && !/Continuing with|Started fresh/.test(note()), 'with the rule switched off, a finished quiet run is continued exactly as before');
  aos.settings.setChatContinuity({ enabled: true });
  quiet(s5, 5 * HOUR);
  const target = autos.continueSessionDm(p, X.user, { actorLabel: 'owner', text: 'about that migration', channel: X.chat }, member.id, s5);
  assert(target.status === 'delivered' && !target.notice, 'a reply that POINTS at the run (reply arrow / thread) is never judged');

  console.log(`\n\x1b[1m[${p}] 6) "new" with nothing pending ends the conversation\x1b[0m`);
  r0 = routed.length;
  await say('new');
  assert(/Fresh start/.test(note()) && routed.length === r0, 'it is acknowledged, and nothing is spawned for the word itself');
  await say('what is on the roadmap?');
  assert(routed.length === r0 + 1 && !routedLast().fallbackAgent && routedLast().text === 'what is on the roadmap?', 'the next message is routed like a first message — no agent presumed');

  // Leave nothing behind for the next platform.
  aos.db.prepare('DELETE FROM session_dms').run(); aos.db.prepare('DELETE FROM chat_convos').run(); aos.db.prepare('DELETE FROM telegram_threads').run();
}

(async () => {
  console.log('\n\x1b[1m0) the rule\x1b[0m');
  const v = (working, done, quietMs) => continuityVerdict({ working, done, quietMs });
  assert(v(false, false, 5 * MIN) === 'continue' && v(false, true, 29 * MIN) === 'continue', 'under 30 min quiet: continue (even a finished run — a quick follow-up)');
  assert(v(false, false, 31 * MIN) === 'nudge' && v(false, false, 23 * HOUR) === 'nudge' && v(false, true, 3 * HOUR) === 'nudge', 'the middle band: continue with a nudge');
  assert(v(false, true, 4 * HOUR) === 'fresh' && v(false, false, 24 * HOUR) === 'fresh', 'done + 4h quiet, or 24h quiet: fresh');
  assert(v(true, true, 72 * HOUR) === 'continue', 'a run mid-turn is always continued');
  assert(continuityVerdict({ working: false, done: true, quietMs: 72 * HOUR }, sanitizeChatContinuity({ enabled: false })) === 'continue', 'disabled: always continue');
  assert(parseContinuityCommand(' New ') === 'new' && parseContinuityCommand('/continue.') === 'continue' && parseContinuityCommand('new pricing page please') === null, 'the commands are whole messages only');
  const s = sanitizeChatContinuity({ silentMin: 120, freshHours: 1, doneFreshHours: -5 });
  assert(s.freshHours === 2 && s.doneFreshHours === 2, 'a threshold can never undercut the silent band');

  for (const p of Object.keys(P)) await run(p);

  console.log('\n\x1b[1mTelegram: the chat-keyed lane (a chat used to continue its last run forever)\x1b[0m');
  const bindChat = (sid, chat) => aos.db.prepare('INSERT INTO telegram_threads (session_id, chat_id, message_thread_id, message_id, created_at) VALUES (?, ?, ?, ?, ?)').run(sid, chat, '', '1', Date.now());
  const tgNote = () => posted.filter((m) => m.platform === 'telegram').pop()?.content || '';
  const t1 = mkSession('alpha', { title: 'Pod triage' });
  bindChat(t1, '4242');
  quiet(t1, 2 * HOUR);
  await P.telegram.dm('any update?'); await tick();
  assert(lastTo().id === t1 && /Continuing with alpha on Pod triage \(quiet for 2h\)/.test(tgNote()), 'a quiet chat is continued with a nudge', tgNote());
  quiet(t1, 30 * HOUR);
  let r0 = routed.length;
  await P.telegram.dm('new topic: invoices'); await tick();
  assert(routed.length === r0 + 1 && routed[routed.length - 1].fallbackAgent === 'alpha' && /went quiet 30h ago/.test(tgNote()), 'a day of silence starts fresh with the same agent', tgNote());
  const g1 = mkSession('beta', { title: 'Group run' });
  bindChat(g1, '-100777');
  quiet(g1, 30 * HOUR);
  r0 = routed.length;
  const nBefore = posted.length;
  await sockets.telegram.dispatch({ message: { message_id: 61000, chat: { id: -100777, type: 'supergroup' }, from: { id: 4242, username: 'owner' }, text: 'lunch anyone?' } }); await tick();
  assert(routed.length === r0 && posted.length === nBefore && lastTo().id === g1, 'unaddressed group chatter is never judged: no fresh run, no nudge in the group');

  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch { /* best effort */ }
  console.log(`\n${fail ? '\x1b[31m' : '\x1b[32m'}CHAT CONTINUITY: ${pass}/${pass + fail} passed\x1b[0m\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
