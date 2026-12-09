/**
 * Native Discord — a thin, zero-dependency client for the slice of Discord's API the OS needs to run
 * a company Discord bot over the **Gateway** (Discord's equivalent of Slack's Socket Mode): resolve
 * the outbound gateway URL, post replies, and normalise an inbound message event so we can map the
 * author to an Agentric member for run-as.
 *
 * Why the Gateway and not an HTTP Interactions webhook: it keeps the trust/governance model identical
 * to the rest of the OS while needing **no public URL** — the Node server dials OUT to Discord over a
 * WebSocket, so a Tailscale-private / on-prem box that can reach `discord.com` / `gateway.discord.gg`
 * outbound works with zero ingress. This mirrors `connectors/slack.ts` one-for-one; the only real
 * difference is Discord's gateway is heartbeat-driven (the lifecycle lives in `edge/discord-socket.ts`).
 *
 * One company bot, configured once, is shared across the whole workspace: it is a single shared
 * identity (egress), it receives the guilds' message events (ingress), and each inbound event names the
 * Discord user — the seam for per-member behaviour on top of one shared app (see discord-socket.ts).
 *
 * All calls use the global `fetch`/`WebSocket` (Node 22+) — no runtime dependency, matching the Slack
 * and Composio connectors' stance.
 */

const DISCORD_API = 'https://discord.com/api/v10';

/**
 * Gateway intents we subscribe to (a bitfield). GUILD_MESSAGES (1<<9) + DIRECT_MESSAGES (1<<12) so we
 * see channel messages + DMs, and MESSAGE_CONTENT (1<<15) so the message `content` is populated.
 * MESSAGE_CONTENT is a **privileged** intent — it must be enabled in the Discord Developer Portal
 * (Bot → Privileged Gateway Intents), or messages arrive with empty `content`.
 */
export const GATEWAY_INTENTS = (1 << 9) | (1 << 12) | (1 << 15); // 37376

/** Discord gateway opcodes (the subset we handle). */
export const OP = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
} as const;

/** Resolve the bot's gateway WSS URL (and validate the token en route). `Bot <token>` auth.
 *  Returns the URL to dial, or `{ error }` (never throws) so a flaky network degrades gracefully. */
export async function getGatewayUrl(botToken: string): Promise<{ url: string } | { error: string }> {
  if (!botToken) return { error: 'no Discord bot token' };
  try {
    const res = await fetch(`${DISCORD_API}/gateway/bot`, {
      headers: { authorization: `Bot ${botToken}` },
    });
    const j: any = await res.json().catch(() => ({}));
    if (res.ok && typeof j?.url === 'string') return { url: `${j.url}?v=10&encoding=json` };
    return { error: String(j?.message || `GET /gateway/bot failed (${res.status})`) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'GET /gateway/bot failed' };
  }
}

/** Post a message as the bot. `replyToMessageId` renders it as an in-channel reply to that message —
 *  the natural place to answer a mention (Discord's analogue of Slack's `thread_ts`). */
/**
 * Start a thread hanging off an existing message (guild channels only — DMs have no threads). Returns
 * the new thread's channel id, which you then post into like any channel. Used to keep a triggered
 * exchange contained in its own thread instead of scattering replies across the parent channel.
 */
export async function startThread(
  botToken: string,
  channelId: string,
  messageId: string,
  name: string,
): Promise<{ ok: true; id: string } | { error: string }> {
  if (!botToken) return { error: 'no Discord bot token' };
  try {
    const res = await fetch(`${DISCORD_API}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/threads`, {
      method: 'POST',
      headers: { authorization: `Bot ${botToken}`, 'content-type': 'application/json' },
      // 1440 min = 24h auto-archive; name is capped at Discord's 100-char limit.
      body: JSON.stringify({ name: (name || 'Agentric').slice(0, 100), auto_archive_duration: 1440 }),
    });
    const j: any = await res.json().catch(() => ({}));
    if (res.ok && j?.id) return { ok: true, id: String(j.id) };
    return { error: String(j?.message || `start thread failed (${res.status})`) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'start thread failed' };
  }
}

export async function postMessage(
  botToken: string,
  channelId: string,
  content: string,
  replyToMessageId?: string,
): Promise<{ ok: true; id: string } | { error: string }> {
  if (!botToken) return { error: 'no Discord bot token' };
  try {
    const body: Record<string, unknown> = { content };
    if (replyToMessageId) body.message_reference = { message_id: replyToMessageId, fail_if_not_exists: false };
    const res = await fetch(`${DISCORD_API}/channels/${encodeURIComponent(channelId)}/messages`, {
      method: 'POST',
      headers: { authorization: `Bot ${botToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j: any = await res.json().catch(() => ({}));
    if (res.ok && j?.id) return { ok: true, id: String(j.id) };
    return { error: String(j?.message || `POST messages failed (${res.status})`) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'POST messages failed' };
  }
}

/**
 * Add (or remove) the bot's own emoji reaction on a message. `emoji` is a unicode character or a custom
 * emoji's `name:id` (see `normalizeReaction`) — Discord does not resolve shortcodes. PUT and DELETE are
 * both idempotent on Discord's side (204 whether or not the reaction was already there). Needs the bot's
 * Add Reactions + Read Message History permissions in that channel.
 */
export async function setReaction(
  botToken: string,
  channelId: string,
  messageId: string,
  emoji: string,
  remove = false,
): Promise<{ ok: true } | { error: string }> {
  if (!botToken) return { error: 'no Discord bot token' };
  try {
    const url = `${DISCORD_API}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}` +
      `/reactions/${encodeURIComponent(emoji)}/@me`;
    const res = await fetch(url, { method: remove ? 'DELETE' : 'PUT', headers: { authorization: `Bot ${botToken}` } });
    if (res.ok) return { ok: true };
    const j: any = await res.json().catch(() => ({}));
    return { error: String(j?.message || `${remove ? 'DELETE' : 'PUT'} reaction failed (${res.status})`) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'reaction failed' };
  }
}

/** A channel's parent — for a thread, the channel it was started in (`parent_id`); '' otherwise. A
 *  thread started from a message shares that message's id, so `(parent, threadId)` addresses the
 *  thread's starter message, which lives in the PARENT channel, not inside the thread. */
export async function fetchChannelParent(botToken: string, channelId: string): Promise<{ parent: string } | { error: string }> {
  if (!botToken) return { error: 'no Discord bot token' };
  try {
    const res = await fetch(`${DISCORD_API}/channels/${encodeURIComponent(channelId)}`, { headers: { authorization: `Bot ${botToken}` } });
    const j: any = await res.json().catch(() => ({}));
    if (!res.ok) return { error: String(j?.message || `GET channel failed (${res.status})`) };
    return { parent: j?.parent_id ? String(j.parent_id) : '' };
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'GET channel failed' };
  }
}

/** Open (or fetch) the DM channel with a Discord user, returning its channel id to post into. Used to
 *  DM an approver a notification. Returns `{ error }` (never throws). */
export async function openDmChannel(botToken: string, userId: string): Promise<{ channel: string } | { error: string }> {
  if (!botToken || !userId) return { error: 'missing token or user' };
  try {
    const res = await fetch(`${DISCORD_API}/users/@me/channels`, {
      method: 'POST',
      headers: { authorization: `Bot ${botToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ recipient_id: userId }),
    });
    const j: any = await res.json().catch(() => ({}));
    if (res.ok && j?.id) return { channel: String(j.id) };
    return { error: String(j?.message || `create DM failed (${res.status})`) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'create DM failed' };
  }
}

/** A normalized inbound Discord message, parsed from a `MESSAGE_CREATE` dispatch payload. */
/** A file attached to an inbound Discord message, normalized for download + hand-off to an agent. */
export interface DiscordFileRef {
  id: string;
  name: string;
  mimetype: string;
  /** Bytes, as Discord reports them (0 when unknown) — the cheap pre-check before we spend a download. */
  size: number;
  /** The CDN URL. Public but SIGNED and expiring, so it is fetched now, not handed to the agent as a link. */
  url: string;
}

export interface DiscordMessageEvent {
  /** The event kind for filtering/labels: `direct_message` (DM to the bot) or `mention` (@bot in a guild). */
  eventType: string;
  /** Channel id the message arrived in (where a reply should be posted). */
  channel: string;
  /** Guild id, or '' for a DM. */
  guildId: string;
  /** The message id (used as the reply target — Discord's analogue of Slack's thread root `ts`). */
  messageId: string;
  /** The author's Discord user id (the join key for member run-as). '' for system/webhook messages. */
  user: string;
  /** The author's display handle (global_name → username), for the inbox/task label. */
  username: string;
  /** The message text (requires the MESSAGE_CONTENT privileged intent to be non-empty). */
  text: string;
  /** Whether the author is a bot/webhook (caller should skip these to avoid loops). */
  fromBot: boolean;
  /** True when this is an explicit trigger — a DM, or a guild message that @-mentioned the bot. A guild
   *  message that did NOT mention us is still surfaced (for thread-continuity), but with `mentioned:false`
   *  so the dispatcher only lets it CONTINUE a bound thread, never start a fresh run. */
  mentioned: boolean;
  /** The message this one REPLIES to (`message_reference.message_id`), or ''. Discord's analogue of a
   *  Slack thread root: a reply to something the bot posted is addressed to the bot, @mention or not. */
  replyToId: string;
  /** Files attached to the message (screenshots, logs, PDFs). Empty when there are none. */
  files: DiscordFileRef[];
  /** The full inner message object (capped when injected into a task template). */
  raw: any;
}

/**
 * Normalise a `MESSAGE_CREATE` payload into a routed message event (null only when it's unparseable).
 * `mentioned` marks the two cases that start a FRESH run — mirroring Slack's `app_mention` + DM `message`:
 *   • a **DM** to the bot (no `guild_id`), or
 *   • a **guild** message that **@-mentions the bot** (`mentions[]` contains the bot's user id).
 * A guild message that did NOT mention us is still returned (`mentioned:false`) so the dispatcher can use
 * it for thread-continuity (a plain follow-up in a bound thread); it never fires a fresh run on its own.
 * Defensive: Discord's shapes vary, so every field is best-effort.
 */
export function parseDiscordMessage(d: any, botUserId: string): DiscordMessageEvent | null {
  if (!d || typeof d !== 'object') return null;
  const fromBot = !!d.author?.bot || !!d.webhook_id || !d.author?.id;
  const guildId = String(d.guild_id || '');
  const isDM = !guildId;
  const mentionsBot = Array.isArray(d.mentions) && botUserId
    ? d.mentions.some((m: any) => String(m?.id) === botUserId)
    : false;
  // We used to DROP every non-mention guild message here. Now we surface them too (flagged
  // `mentioned:false`) so a plain follow-up inside a bound thread can CONTINUE that conversation —
  // Discord parity with Slack's `message.channels` thread continuity. The dispatcher drops any
  // non-mention message that isn't a live-thread continuation, so this never spams the /agent router.
  return {
    eventType: isDM ? 'direct_message' : 'mention',
    mentioned: isDM || mentionsBot,
    channel: String(d.channel_id || ''),
    guildId,
    messageId: String(d.id || ''),
    user: String(d.author?.id || ''),
    username: String(d.author?.global_name || d.author?.username || ''),
    text: String(d.content || ''),
    fromBot,
    replyToId: String(d.message_reference?.message_id || ''),
    files: parseDiscordFiles(d.attachments),
    raw: d,
  };
}

/** Normalize the `attachments` array Discord puts on a message. Entries with no URL are skipped. */
export function parseDiscordFiles(attachments: unknown): DiscordFileRef[] {
  if (!Array.isArray(attachments)) return [];
  const out: DiscordFileRef[] = [];
  for (const a of attachments) {
    if (!a || typeof a !== 'object') continue;
    const rec = a as Record<string, unknown>;
    const url = String(rec.url || rec.proxy_url || '');
    if (!url) continue;
    out.push({
      id: String(rec.id || ''),
      name: String(rec.filename || 'file'),
      mimetype: String(rec.content_type || ''),
      size: Number(rec.size) || 0,
      url,
    });
  }
  return out;
}

/**
 * Download a Discord attachment. Unlike Slack's, the CDN URL carries its own signature and needs NO
 * Authorization header — and must not be sent one, since the bot token has no business reaching the CDN
 * host. It is also EXPIRING, which is exactly why the bytes are fetched at dispatch rather than handed
 * to the agent as a link to open later. Host-checked (the URL arrives inside an untrusted event) and
 * bounded by `maxBytes`; returns `{ error }` (never throws).
 */
export async function downloadDiscordFile(
  url: string,
  maxBytes: number,
): Promise<{ data: Buffer; contentType: string } | { error: string }> {
  if (!/^https:\/\/(cdn\.discordapp\.com|media\.discordapp\.net)\//.test(url)) {
    return { error: 'refusing to download a non-Discord URL' };
  }
  try {
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) return { error: `download failed (${res.status})` };
    const declared = Number(res.headers.get('content-length')) || 0;
    if (declared > maxBytes) return { error: `file is ${declared} bytes, over the ${maxBytes}-byte limit` };
    const data = Buffer.from(await res.arrayBuffer());
    if (data.length > maxBytes) return { error: `file is ${data.length} bytes, over the ${maxBytes}-byte limit` };
    return { data, contentType: String(res.headers.get('content-type') || '') };
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'download failed' };
  }
}
