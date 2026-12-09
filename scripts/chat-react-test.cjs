#!/usr/bin/env node
/* Chat reactions: `slack_react` / `discord_react` mark the message that STARTED a session's thread
 * (👀 working → ✅ done) so a channel shows status at a glance without opening the thread.
 *
 * Pinned here:
 *   - emoji naming: Slack takes a shortcode, Discord the character — one input must map to both;
 *   - the TARGET comes from the server-side binding (slack_threads / discord_threads), never the agent;
 *   - Discord's guild-thread binding (blank message_id) resolves to (parent channel, thread id), because
 *     a thread shares its starter message's id while that message lives in the PARENT channel;
 *   - add/remove are idempotent (already_reacted / no_reaction are success), and a missing scope comes
 *     back with the add-and-reinstall instruction rather than a bare code;
 *   - every outcome is audited.
 *
 * Isolated home; fetch stubbed, so no network, tmux or claude is needed. */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-chatreact-test-'));
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = 'testco';
process.env.AOS_NO_TTYD = '1';
delete process.env.AGENT_OS_SECRET_KEY;

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d ? ' — ' + d : ''}`));

const { normalizeReaction } = require(path.join(ROOT, 'dist/connectors/reactions.js'));
const { loadAgentOS } = require(path.join(ROOT, 'dist/kernel.js'));
const { TerminalManager } = require(path.join(ROOT, 'dist/terminal.js'));
const { Automations } = require(path.join(ROOT, 'dist/edge/automations.js'));
const { SlackSocket } = require(path.join(ROOT, 'dist/edge/slack-socket.js'));
const { DiscordSocket } = require(path.join(ROOT, 'dist/edge/discord-socket.js'));

console.log('\nemoji naming');
const n = (x) => normalizeReaction(x);
assert(n('white_check_mark').slack === 'white_check_mark' && n('white_check_mark').discord === '✅', 'a shortcode maps to both spellings');
assert(n(':eyes:').slack === 'eyes' && n(':eyes:').discord === '👀', 'surrounding colons are stripped');
assert(n('✅').slack === 'white_check_mark', 'the character maps back to its Slack shortcode');
assert(n('✔').slack === 'heavy_check_mark', 'a missing variation selector still matches (✔ vs ✔️)');
assert(n('done').slack === 'white_check_mark' && n('check').discord === '✅', 'friendly aliases resolve');
assert(n('Party_Parrot').slack === 'party_parrot' && n('Party_Parrot').discord === '', 'an unknown word is a Slack custom emoji, unusable on Discord');
assert(n('<:shipit:123456789012345678>').discord === 'shipit:123456789012345678', 'a pasted Discord custom emoji becomes name:id');
assert(n('🦄').discord === '🦄' && n('🦄').slack === '', 'an unknown character passes through for Discord only');
assert(n('  ') === null, 'empty input is refused');

(async () => {
  const aos = loadAgentOS();
  const tm = new TerminalManager(aos, 'http://127.0.0.1:0', path.join(HOME, 'tmux.sock'));
  const autos = new Automations(aos, tm);
  aos.settings.slackBotToken = () => 'xoxb-test';
  aos.settings.discordBotToken = () => 'Bot-test';
  const now = Date.now();
  const mk = (id) => tm.db.prepare('INSERT INTO term_sessions (id, agent, title, task, tmux, status, secret, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, 'security-ops', '', '', id, 'running', 'x', now, now);
  ['s1', 's2', 'd1', 'd2', 'none'].forEach(mk);
  tm.db.prepare('INSERT INTO slack_threads (session_id, channel, thread_ts, created_at) VALUES (?, ?, ?, ?)').run('s1', 'C0ABUSE', '1796791565.535149', now);
  tm.db.prepare('INSERT INTO slack_threads (session_id, channel, thread_ts, created_at) VALUES (?, ?, ?, ?)').run('s2', 'C0ABUSE', '', now);
  tm.db.prepare('INSERT INTO discord_threads (session_id, channel, message_id, created_at) VALUES (?, ?, ?, ?)').run('d1', 'DM42', 'M777', now);
  tm.db.prepare('INSERT INTO discord_threads (session_id, channel, message_id, created_at) VALUES (?, ?, ?, ?)').run('d2', 'TH900', '', now);
  const audits = () => tm.db.prepare("SELECT type, data FROM audit_events WHERE type LIKE '%.react%' ORDER BY id").all().map((r) => ({ type: r.type, data: JSON.parse(r.data) }));

  const realFetch = global.fetch;
  let calls = [];
  let slackReply = { ok: true };
  global.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null, auth: (init.headers || {}).authorization });
    const u = String(url);
    if (u.includes('slack.com')) return new Response(JSON.stringify(slackReply), { status: 200 });
    if (u.endsWith('/channels/TH900')) return new Response(JSON.stringify({ id: 'TH900', parent_id: 'G100' }), { status: 200 });
    if (u.includes('discord.com')) return new Response(null, { status: 204 });
    return new Response('{}', { status: 404 });
  };

  console.log('\nslack');
  const slack = new SlackSocket(aos, autos);
  let r = await slack.react('s1', ':white_check_mark:');
  assert(r.ok && r.name === 'white_check_mark', 'reacts and reports the resolved name', JSON.stringify(r));
  assert(calls[0].url.endsWith('/reactions.add') && calls[0].body.channel === 'C0ABUSE' && calls[0].body.timestamp === '1796791565.535149' && calls[0].body.name === 'white_check_mark',
    'targets the thread ROOT from the binding, with a colon-free name', JSON.stringify(calls[0]));
  assert(calls[0].auth === 'Bearer xoxb-test', 'with the bot token');
  calls = [];
  r = await slack.react('s1', 'eyes', true);
  assert(r.ok && calls[0].url.endsWith('/reactions.remove'), 'remove:true calls reactions.remove');
  slackReply = { ok: false, error: 'already_reacted' };
  assert((await slack.react('s1', 'eyes')).ok, 'reacting twice is success (already_reacted)');
  slackReply = { ok: false, error: 'no_reaction' };
  assert((await slack.react('s1', 'eyes', true)).ok, 'removing a missing reaction is success (no_reaction)');
  slackReply = { ok: false, error: 'missing_scope', needed: 'reactions:write' };
  r = await slack.react('s1', 'eyes');
  assert(!r.ok && /reactions:write/.test(r.error) && /reinstall/i.test(r.error), 'a missing scope names it and says to reinstall', r.error);
  slackReply = { ok: true };
  calls = [];
  r = await slack.react('s1', '🦄');
  assert(!r.ok && calls.length === 0, 'an emoji Slack cannot name is refused before any call');
  assert(!(await slack.react('none', 'eyes')).ok, 'a session with no Slack binding cannot react anywhere');
  assert(!(await slack.react('s2', 'eyes')).ok, 'a binding with no message ts is refused, not sent');

  console.log('\ndiscord');
  const discord = new DiscordSocket(aos, autos);
  calls = [];
  r = await discord.react('d1', 'check');
  assert(r.ok && calls[0].method === 'PUT' && calls[0].url.endsWith(`/channels/DM42/messages/M777/reactions/${encodeURIComponent('✅')}/@me`),
    'a DM binding reacts on the bound message, URL-encoded', JSON.stringify(calls[0]));
  assert(calls[0].auth === 'Bot Bot-test', 'with the bot token');
  calls = [];
  r = await discord.react('d2', 'eyes', true);
  assert(r.ok && calls[0].url.endsWith('/channels/TH900') && calls[1].method === 'DELETE' && calls[1].url.includes('/channels/G100/messages/TH900/reactions/'),
    'a guild-thread binding resolves to (parent channel, thread id = starter message)', JSON.stringify(calls));
  calls = [];
  r = await discord.react('d1', 'party_parrot');
  assert(!r.ok && calls.length === 0, 'a shortcode Discord cannot resolve is refused before any call');

  console.log('\naudit');
  const a = audits();
  assert(a.some((x) => x.type === 'slack.react' && x.data.emoji === 'white_check_mark' && x.data.remove === false), 'slack.react is audited');
  assert(a.some((x) => x.type === 'slack.react.failed' && /missing_scope/.test(x.data.error)), 'a failed react is audited with its error');
  assert(a.some((x) => x.type === 'discord.react' && x.data.channel === 'G100' && x.data.message === 'TH900' && x.data.remove === true), 'discord.react records the resolved target');

  global.fetch = realFetch;
  console.log(`\n${pass} passed, ${fail} failed`);
  fs.rmSync(HOME, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); fs.rmSync(HOME, { recursive: true, force: true }); process.exit(1); });
