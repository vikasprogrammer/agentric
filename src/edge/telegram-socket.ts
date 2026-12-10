/**
 * TelegramSocket — the long-lived long-poll connection to the company Telegram bot.
 *
 * The OS dials OUT to `api.telegram.org` (no public URL), long-polls `getUpdates`, and for each user
 * message that @-mentions the bot (in a group) or is sent in a private chat fires the matching `telegram`
 * automations as governed agent sessions — exactly like cron/webhook/composio/slack/discord triggers, so
 * everything downstream (Inbox card, gate hook, approvals, audit) just works.
 *
 * Mirrors `DiscordSocket` one-for-one. Two real differences:
 *   • The wire is a long-poll HTTPS loop, not a WebSocket — so there is no heartbeat/opcode machinery,
 *     just `getUpdates(offset, timeout)` in a loop with an abortable in-flight request and backoff on error.
 *   • Telegram bots can't branch a thread off a message in a normal group (forum topics need admin
 *     rights), so — unlike Discord's per-mention thread — replies go back into the SAME chat as a reply to
 *     the triggering message, and thread-continuity is keyed on the chat id (+ forum topic id when present),
 *     the Discord per-channel model.
 *
 * Per-member run-as: each inbound update names the Telegram user. Telegram exposes no email, so we map the
 * user id → a member through the **identity map** (member_identities, provider `telegram`), populated from
 * the Team page. An unmapped sender runs as the company identity — the same fallback Discord uses.
 *
 * **Chat watch.** A `telegram` automation whose filter scope is an exact chat id (`-1001234567890 [when …]`)
 * makes that chat a WATCH: every message in it — not only @mentions — wakes that automation, unaddressed
 * and with no router (the Slack channel-watch rule, src/edge/automations.ts `fireTelegram`). A message
 * that arrives while the watch's run is still going is typed into that run instead of starting another.
 * Needs the bot's Group Privacy OFF (@BotFather), which `status().canReadAll` reports; with it on, the bot
 * is never sent the messages at all and the watch is silently deaf.
 *
 * **Agent bots.** Besides the company bot, Settings can name more bots by the vault key holding each one's
 * token (`telegramAgentBots`). The company socket runs one child socket per agent bot. An agent bot
 * serves watches ONLY — no router, no commands, no DM lanes — so a partner group that already talks to a
 * brand bot keeps talking to it, and its replies (`telegram_reply`, via the run's `telegram_threads.bot`)
 * go out as that same bot. Before this, the only way to listen to such a group was an agent that polled
 * `getUpdates` itself on a cron, with the token in a dotfile: one tenant's hourly router spent 343 runs in
 * 14 days that way, 96% of them finding nothing.
 *
 * **Restart replay.** On (re)connect, mentions and DMs queued while the server was down are still skipped
 * (an hours-old "@bot do X" replayed after a deploy is worse than nothing), but a message in a WATCHED chat
 * younger than {@link WATCH_REPLAY_MS} is processed — a watch is the agent's only copy of that chat, and
 * every deploy restarts the server.
 *
 * Zero-dependency: the global `fetch` (Node 22+) handles the wire.
 */
import { AgentOS } from '../kernel';
import { isCodingRuntime } from '../types';
import { Automations, chatAck, FreshStart } from './automations';
import type { DmRef } from '../terminal';
import { getMe, getUpdates, parseTelegramUpdate, sendMessage, setMyCommands, telegramCommandName, telegramDmKey, TelegramFileRef, downloadTelegramFile } from '../connectors/telegram';

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const LONG_POLL_SEC = 25; // how long Telegram holds an idle getUpdates open

/** Attachments per message we'll fetch. A pasted screenshot is one file; an album dump is not a chat. */
const MAX_FILES = 5;
/** Per-file ceiling — a screenshot, a PDF or a log, but not a video. */
const MAX_FILE_BYTES = 8 * 1024 * 1024;
/** A watched chat's media IS the content (a supplier's product photos, a voice note, a short clip), so a
 *  watch takes files up to the Bot API's own download limit. */
const WATCH_FILE_BYTES = 20 * 1024 * 1024;
/** How old a queued watched-chat message may be and still be processed after a restart. Telegram itself
 *  keeps undelivered updates for 24h. */
export const WATCH_REPLAY_MS = 24 * 60 * 60 * 1000;

/** The token for a bot: '' = the company bot (Settings → Integrations), else the tenant-wide vault value
 *  stored under that key. Resolved at every call, so a rotated secret takes effect without a restart. */
export function telegramTokenFor(os: AgentOS, bot: string | undefined): string {
  if (!bot) return os.settings.telegramBotToken();
  try { return (os.secrets.getSync(os.tenant, '*', bot) || '').trim(); } catch { return ''; }
}

export interface TelegramBotStatus { key: string; configured: boolean; connected: boolean; botUserId: string; username: string; canReadAll?: boolean; lastError?: string }

export class TelegramSocket {
  private botId = '';
  private botUsername = '';
  private canReadAll: boolean | undefined;
  /** '' = the company bot; else the vault key of an agent bot (watch-only — see the header). */
  readonly bot: string;
  /** Child sockets, one per agent bot. Owned by the company socket only. */
  private readonly agentBots = new Map<string, TelegramSocket>();
  private offset = 0; // next update id to fetch (confirms everything below it)
  private running = false;
  private connected = false;
  private reconnectMs = RECONNECT_MIN_MS;
  private generation = 0; // bumped on every (re)start so a stale poll loop no-ops
  private abort?: AbortController;
  private lastError = '';

  constructor(
    private readonly os: AgentOS,
    private readonly autos: Automations,
    opts: { bot?: string } = {},
  ) {
    this.bot = (opts.bot || '').trim();
  }

  private token(): string {
    return telegramTokenFor(this.os, this.bot);
  }

  private botStatus(): TelegramBotStatus {
    return {
      key: this.bot,
      configured: !!this.token(),
      connected: this.connected && !!this.botId,
      botUserId: this.botId,
      username: this.botUsername,
      canReadAll: this.canReadAll,
      lastError: this.lastError || undefined,
    };
  }

  /** Live status for the console (never returns a token): the company bot, plus each agent bot. */
  status(): TelegramBotStatus & { agentBots: TelegramBotStatus[] } {
    const agentBots = this.os.settings.telegramAgentBots().map((key) => this.agentBots.get(key)?.botStatus()
      ?? { key, configured: !!telegramTokenFor(this.os, key), connected: false, botUserId: '', username: '', lastError: telegramTokenFor(this.os, key) ? undefined : 'no tenant-wide secret stored under this key' });
    return { ...this.botStatus(), configured: this.bot ? !!this.token() : this.os.settings.telegramConfigured(), agentBots };
  }

  /** Open the connection if Telegram is configured. Idempotent — a no-op when already running or unset.
   *  The company socket also (re)starts one child socket per configured agent bot, even when the company
   *  bot itself is unset. */
  async start(): Promise<void> {
    if (!this.bot) this.startAgentBots();
    if (this.running) return;
    if (!this.token()) return; // nothing to connect yet
    this.running = true;
    this.generation++;
    await this.connect(this.generation);
  }

  private startAgentBots(): void {
    const company = this.os.settings.telegramBotToken();
    for (const key of this.os.settings.telegramAgentBots()) {
      if (this.agentBots.has(key)) continue;
      const tok = telegramTokenFor(this.os, key);
      // One token, one poller: Telegram answers a second concurrent getUpdates with 409 Conflict, and the
      // two loops would knock each other off forever. The company slot already polls this one.
      if (tok && tok === company) {
        this.os.audit.append({ ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: 'telegram', type: 'telegram.agent_bot.skipped', data: { key, reason: 'same token as the company bot' } });
        continue;
      }
      const child = new TelegramSocket(this.os, this.autos, { bot: key });
      this.agentBots.set(key, child);
      void child.start();
    }
  }

  /** Tear the connection down (settings cleared, or shutdown). */
  stop(): void {
    for (const child of this.agentBots.values()) child.stop();
    this.agentBots.clear();
    this.running = false;
    this.generation++; // invalidate the in-flight poll loop
    this.connected = false;
    try { this.abort?.abort(); } catch { /* best-effort */ }
    this.abort = undefined;
    this.botId = '';
    this.botUsername = '';
  }

  /** Apply a changed Telegram token: drop the loop and reconnect (or stay down if now unconfigured). */
  async restart(): Promise<void> {
    this.stop();
    await this.start();
  }

  // ── connection lifecycle ─────────────────────────────────────────────────────────
  private async connect(gen: number): Promise<void> {
    if (!this.running || gen !== this.generation) return;
    const me = await getMe(this.token());
    if (gen !== this.generation) return; // superseded while we awaited
    const who = this.bot ? { bot: this.bot } : {};
    if ('error' in me) {
      this.lastError = me.error;
      this.connected = false;
      this.os.audit.append({ ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: 'telegram', type: 'telegram.connect.failed', data: { ...who, error: me.error } });
      return this.scheduleReconnect(gen);
    }
    this.botId = me.id;
    this.botUsername = me.username;
    this.canReadAll = me.canReadAll;
    this.lastError = '';
    this.reconnectMs = RECONNECT_MIN_MS;
    this.connected = true;
    this.os.audit.append({ ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: 'telegram', type: 'telegram.connected', data: { ...who, botId: this.botId, username: this.botUsername, canReadAll: me.canReadAll } });
    // Register the chat-reachable fleet as the bot's `/command` menu (best-effort, off the hot path).
    // Not on an agent bot: it serves watches, and its menu belongs to whoever runs that brand.
    if (!this.bot) void this.syncCommands();
    // Drain the backlog (Telegram re-sends everything above the last confirmed offset, and a fresh process
    // starts at 0). Mentions and DMs are skipped so a restart never replays hours-old requests; a message
    // in a watched chat younger than WATCH_REPLAY_MS is processed — see the header.
    for (let page = 0; page < 20; page++) {
      const drain = await getUpdates(this.token(), this.offset, 0);
      if (gen !== this.generation) return;
      if (!('updates' in drain) || !drain.updates.length) break;
      for (const u of drain.updates) {
        this.offset = Math.max(this.offset, (Number(u.update_id) || 0) + 1);
        if (this.replayable(u)) void this.dispatch(u, { replay: true }).catch(() => { /* never let one update kill the drain */ });
      }
    }
    void this.poll(gen);
  }

  /** A queued update worth processing after a restart: a message in a watched chat, young enough. */
  private replayable(u: any): boolean {
    const m = u?.message;
    if (!m?.chat?.id || !m.date) return false;
    if (Date.now() - Number(m.date) * 1000 > WATCH_REPLAY_MS) return false;
    return this.autos.watchesTelegramChat(String(m.chat.id));
  }

  private scheduleReconnect(gen: number): void {
    if (!this.running || gen !== this.generation) return;
    const delay = this.reconnectMs;
    this.reconnectMs = Math.min(this.reconnectMs * 2, RECONNECT_MAX_MS);
    const t = setTimeout(() => { void this.connect(gen); }, delay);
    t.unref?.();
  }

  /** The long-poll loop: block on getUpdates, dispatch each update, advance the offset. Runs until the
   *  generation changes (stop/restart). A network error backs off (via reconnect) and re-enters connect. */
  private async poll(gen: number): Promise<void> {
    while (this.running && gen === this.generation) {
      this.abort = new AbortController();
      const res = await getUpdates(this.token(), this.offset, LONG_POLL_SEC, this.abort.signal);
      if (gen !== this.generation) return;
      if ('error' in res) {
        this.connected = false;
        this.lastError = res.error;
        this.os.audit.append({ ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: 'telegram', type: 'telegram.poll.failed', data: { ...(this.bot ? { bot: this.bot } : {}), error: res.error } });
        return this.scheduleReconnect(gen); // back off, then re-validate + resume
      }
      this.connected = true;
      this.reconnectMs = RECONNECT_MIN_MS;
      for (const u of res.updates) {
        this.offset = Math.max(this.offset, (Number(u.update_id) || 0) + 1);
        void this.dispatch(u).catch(() => { /* never let one update kill the loop */ });
      }
    }
  }

  private async dispatch(update: any, opts: { replay?: boolean } = {}): Promise<void> {
    const ev = parseTelegramUpdate(update, this.botId, this.botUsername);
    if (!ev) return;
    if (ev.fromBot || (this.botId && ev.user === this.botId)) return; // ignore self / other bots
    if (!ev.chatId) return;

    const runAsMember = this.resolveMember(ev.user);
    const actorLabel = ev.username || ev.user || 'someone';
    const isDM = ev.eventType === 'direct_message';

    // Watch lane. An agent bot has no other lane; a replayed backlog message only ever takes this one; the
    // company bot takes it for an UNADDRESSED message in a watched group (addressed ones keep the full
    // mention path below, which fires the same chat-scoped automation).
    if (this.bot || opts.replay || (!isDM && !ev.mentioned)) {
      if (this.autos.watchesTelegramChat(ev.chatId)) return this.watch(ev, runAsMember, actorLabel);
      if (this.bot || opts.replay) return; // an agent bot hears only the chats something watches
    }
    // Strip a leading @botusername (and the `@bot` appended to a `/cmd@bot` command) so the message — and
    // the `/agent` router prefix — starts clean, then map a registered Telegram command name back to its
    // real (possibly hyphenated) agent id so a tapped `/agent_author` reaches `agent-author`.
    let text = this.resolveCommand(this.stripMention(ev.text));

    // Attachments. Telegram hands out an opaque `file_id`, never a URL, so each one costs a `getFile`
    // before the bytes can be fetched — done here, before routing, so the same buffers serve whichever
    // path claims the message.
    const files = await this.fetchFiles(ev.files, MAX_FILE_BYTES);

    // `/new` (or `/reset`) — end the current conversation in this chat and start fresh. Detected before
    // continuity so the command itself never gets delivered into the live session. `/new` alone acks and
    // returns; `/new <request>` resets then falls through with the request as a fresh spawn. Skipped if an
    // agent is literally named `new`/`reset` (resolveCommand would already have rewritten a tapped one).
    const reset = text.match(/^\/(new|reset|newchat)(?:@\w+)?\b\s*/i);
    if (reset && !this.os.agents.has(reset[1].toLowerCase())) {
      const r = this.autos.resetTelegramChat(ev.chatId, ev.messageThreadId);
      this.os.audit.append({
        ts: Date.now(), runId: '-', tenant: this.os.tenant,
        principal: runAsMember ? `member:${runAsMember}` : 'telegram',
        type: 'telegram.chat.reset', data: { chat: ev.chatId, closed: r.closed, agent: r.agent ?? null },
      });
      text = text.slice(reset[0].length).trim();
      if (!text) {
        void this.dmUser(ev.chatId, r.closed
          ? `🆕 Ended the conversation with ${r.agent}. Send your next request, or tap /command to pick an agent.`
          : `🆕 Fresh start — send your next request, or tap /command to pick an agent.`);
        return;
      }
      // else: fall through with the remaining text as a brand-new request.
    }

    // Helper commands — read-only, reply-and-return. Detected before continuity/routing so they never get
    // delivered into a live session or mistaken for an agent. `/start` is Telegram's implicit first-open
    // command; we treat it as help. Guarded so an agent literally named help/agents/whoami still wins.
    const meta = text.match(/^\/(help|start|agents|whoami)(?:@\w+)?\b/i);
    if (meta && !this.os.agents.has(meta[1].toLowerCase())) {
      const cmd = meta[1].toLowerCase();
      const reply = cmd === 'agents' ? this.agentsText()
        : cmd === 'whoami' ? this.whoamiText(ev.user, actorLabel)
        : this.helpText();
      void this.dmUser(ev.chatId, reply);
      return;
    }

    // Inline approve/deny: a private-chat reply from someone with a pending approval we sent them resolves
    // the gate directly (no trip to the web Inbox). Only for private chats (where the ping was sent).
    // Checked first: while an approval is pending, a "yes"/"no" here is a decision, not chat.
    //
    // WHICH notification is being answered. Each DM lane below matches on the SENDER alone ("the newest
    // pending thing we pinged you about"), in a fixed order — so with two agents pinging one person a
    // reply meant for the first went to the second. Telegram's reply (swipe / long-press → Reply) names
    // the message, and every DM we send is recorded with what it was about: a reply pointing at one runs
    // ONLY that lane, pinned to that approval / question / task / run. A plain message, or a reply to a
    // message we have no record of, keeps the recipient-keyed behaviour. Mirrors discord-socket.
    const target = isDM && ev.replyToId
      ? this.autos.dmReplyTarget('telegram', ev.user, ev.chatId, telegramDmKey(ev.chatId, ev.replyToId))
      : undefined;
    const lane = (kind: 'approval' | 'question' | 'task') => !target || target.kind === kind;
    const only = target?.id;
    if (isDM && lane('approval')) {
      const decided = this.autos.decideApprovalFromChat('telegram', ev.user, text, only);
      if (decided) {
        if (decided.status === 'decided') {
          void this.dmUser(ev.chatId, decided.approved ? `✅ Approved — ${decided.capability} will proceed.` : `🚫 Rejected — ${decided.capability} was blocked.`);
        } else if (decided.status === 'unclear') {
          void this.dmUser(ev.chatId, `I couldn't tell if that's a yes or no — reply "approve" or "deny" to decide the pending request.`);
        } else {
          void this.dmUser(ev.chatId, `You're no longer able to approve that request.`);
        }
        return;
      }
    }

    // Inline answer: a private-chat reply from someone with a pending `ask_human` question answers it
    // directly. Only for private chats — that's where the question was sent.
    if (isDM && lane('question')) {
      const answered = this.autos.answerQuestionFromChat('telegram', ev.user, text, only);
      if (answered) {
        void this.dmUser(ev.chatId, `✅ Got it — your answer was sent to ${answered.agent}.`);
        this.os.audit.append({
          ts: Date.now(), runId: '-', tenant: this.os.tenant,
          principal: runAsMember ? `member:${runAsMember}` : 'telegram',
          type: 'question.answered.viaDm', data: { agent: answered.agent, chat: ev.chatId },
        });
        return;
      }
    }

    // Inline unblock: a DM reply from someone whose task is blocked ON THEM files that reply as the task's
    // next comment and puts it back on the board (re-dispatching the agent that was waiting). After the
    // question path — a pending question is the more specific claim on the same reply — and before session
    // continuity, which would deliver the words into a run without ever clearing the block.
    if (isDM && lane('task')) {
      const unblocked = this.autos.unblockTaskFromChat('telegram', ev.user, text, only);
      if (unblocked) {
        void this.dmUser(ev.chatId, `✅ Unblocked — *${unblocked.title}* is back on the board${unblocked.agent ? ` and ${unblocked.agent} is picking it up` : ''}.`);
        this.os.audit.append({
          ts: Date.now(), runId: '-', tenant: this.os.tenant,
          principal: runAsMember ? `member:${runAsMember}` : 'telegram',
          type: 'task.unblocked.viaDm', data: { id: unblocked.taskId, chat: ev.chatId },
        });
        return;
      }
    }

    // DM continuity: a reply to a private-chat message we sent ABOUT a run (an agent's `notify`, "your run
    // finished / crashed") goes back INTO that run — after the two decision paths, before the router.
    //
    // A targeted reply continues the run BEHIND the message it points at — also when that was an approval
    // or question since settled. One with no run behind it (a task notice, an insight alert) skips this
    // lane rather than guessing a recent run.
    //
    // Whether a PLAIN message still belongs to the run it would continue is the chat-continuity rule's
    // call (src/edge/chat-continuity.ts) — here and in the chat-keyed lane below: continue, continue and
    // say so (`cont.notice`), or start `fresh` with the same agent. `new` / `continue` typed alone are
    // the escapes those acks offer (a private chat only; `/new` above is the unconditional reset).
    const convKey = this.autos.chatConvKey('telegram', ev.user, ev.chatId, ev.messageThreadId);
    let fresh: FreshStart | undefined;
    if (isDM && !target) {
      const cmd = this.autos.continuityCommand('telegram', convKey, text, { externalId: ev.user, channel: ev.chatId, topic: ev.messageThreadId, runAs: runAsMember });
      if (cmd?.kind === 'handled') {
        void this.dmUser(ev.chatId, cmd.text, cmd.sessionId ? { kind: 'session', sessionId: cmd.sessionId } : undefined);
        return;
      }
      if (cmd?.kind === 'fresh') fresh = cmd.fresh;
    }
    if (isDM && !fresh && (!target || target.sessionId)) {
      const cont = this.autos.continueSessionDm('telegram', ev.user, { actorLabel, text, channel: ev.chatId }, runAsMember, target?.sessionId);
      if (cont.status === 'fresh') fresh = cont.fresh;
      else if (cont.status !== 'none' && cont.sessionId) {
        void this.dmUser(ev.chatId, cont.notice ?? `✅ Sent to ${cont.agent} — it'll reply here. (To start something else instead: /agent-name your request.)`, { kind: 'session', sessionId: cont.sessionId });
        this.os.audit.append({
          ts: Date.now(), runId: cont.sessionId, tenant: this.os.tenant,
          principal: runAsMember ? `member:${runAsMember}` : 'telegram',
          type: 'trigger.telegram', data: { eventType: ev.eventType, chat: ev.chatId, dm: true, continued: cont.status, runAs: runAsMember ?? null },
        });
        return;
      }
    }

    // Thread continuity: a message in a chat already bound to a session continues THAT conversation
    // (resume the same agent + transcript) instead of firing a fresh trigger. Keyed on chat id (+ forum
    // topic). Runs for BOTH a group AND a private chat — a Telegram DM is one persistent 1:1 conversation
    // (chat id == the user id), so a plain follow-up continues the last run rather than spawning a fresh
    // one. The `continueSessionDm` path above is the narrower case (a run the OS proactively DM'd about);
    // this is the general "keep talking in this chat". Only the first message (nothing bound yet) falls
    // through to a fresh spawn below.
    //
    // Skipped for a targeted reply: the chat's bound run is "whoever spoke here last", which is exactly
    // the guess the reply was made to avoid. Past this point such a reply starts fresh with its own agent.
    if (!target && !fresh) {
      const cont = this.autos.continueTelegramThread({ chat: ev.chatId, messageThreadId: ev.messageThreadId, actorLabel, text, raw: ev.raw, files, addressed: ev.mentioned }, runAsMember);
      if (cont.status === 'fresh') fresh = cont.fresh;
      else if (cont.status !== 'none') {
        // Silent when it is plainly the same conversation; a nudge only in the ambiguous middle band.
        if (cont.notice) void this.dmUser(ev.chatId, cont.notice, cont.sessionId ? { kind: 'session', sessionId: cont.sessionId } : undefined);
        this.os.audit.append({
          ts: Date.now(), runId: cont.sessionId ?? '-', tenant: this.os.tenant,
          principal: runAsMember ? `member:${runAsMember}` : 'telegram', type: 'trigger.telegram',
          data: { eventType: ev.eventType, chat: ev.chatId, thread: true, dm: isDM, continued: cont.status, runAs: runAsMember ?? null },
        });
        return;
      }
    }

    // Not a continuation. A group message that didn't @-mention us (or isn't a command/reply) was surfaced
    // only for the check above — drop it so ordinary group chatter never spawns a run or spams the router
    // (mirrors Discord's non-mention drop). Private chats always proceed.
    if (!ev.mentioned) return;

    const result = await this.autos.fireTelegram(
      {
        eventType: ev.eventType,
        chat: ev.chatId,
        messageThreadId: ev.messageThreadId,
        messageId: ev.messageId,
        user: ev.user,
        actorLabel,
        text: fresh?.text ?? text,
        raw: ev.raw,
        files,
      },
      runAsMember,
      { fallbackAgent: target?.agent ?? fresh?.agent, preface: fresh?.preface },
    );
    for (const sid of result.sessions) this.autos.stageInboundFiles(sid, files);
    // Says "started fresh" instead of the generic ack, and makes the new run the chat's conversation.
    const freshNote = fresh && result.sessions[0]
      ? this.autos.startedFresh('telegram', convKey, fresh, result.sessions[0], result.agents[0] ?? fresh.agent, isDM ? { externalId: ev.user, memberId: runAsMember } : undefined)
      : undefined;

    this.os.audit.append({
      ts: Date.now(),
      runId: '-',
      tenant: this.os.tenant,
      principal: runAsMember ? `member:${runAsMember}` : 'telegram',
      type: 'trigger.telegram',
      data: { eventType: ev.eventType, chat: ev.chatId, runAs: runAsMember ?? null, fired: result.fired },
    });

    // Immediate feedback so the user sees the trigger landed. The agent posts the real answer via its own
    // `telegram_reply` tool, bound to the same chat. If nothing fired but the generic router returned a
    // help list, post that so the sender learns how to reach the fleet.
    if (result.fired > 0) {
      await sendMessage(this.os.settings.telegramBotToken(), ev.chatId, freshNote ?? chatAck(result.agents), { replyToMessageId: ev.messageId, messageThreadId: ev.messageThreadId });
    } else if (result.reply) {
      await sendMessage(this.os.settings.telegramBotToken(), ev.chatId, result.reply, { replyToMessageId: ev.messageId, messageThreadId: ev.messageThreadId });
    }
  }

  /**
   * One message in a watched chat. Joins the run still going in that chat when there is one (typed in, or
   * queued into a run that is still launching); otherwise fires the chat-scoped automations, unaddressed
   * and with no router. No ack — nobody spoke to the bot.
   */
  private async watch(ev: ReturnType<typeof parseTelegramUpdate> & object, runAsMember: string | undefined, actorLabel: string): Promise<void> {
    if (!this.autos.claimTelegramWatch(ev.chatId, ev.messageId)) return; // another bot in this chat has it
    const text = this.stripMention(ev.text);
    const files = await this.fetchFiles(ev.files, WATCH_FILE_BYTES);
    const base = { ts: Date.now(), tenant: this.os.tenant, principal: runAsMember ? `member:${runAsMember}` : 'telegram' };
    const cont = this.autos.continueTelegramThread(
      { chat: ev.chatId, messageThreadId: ev.messageThreadId, actorLabel, text, raw: ev.raw, files, addressed: false },
      runAsMember, { liveOnly: true },
    );
    if (cont.status === 'delivered' && cont.sessionId) {
      this.os.audit.append({ ...base, runId: cont.sessionId, type: 'trigger.telegram', data: { eventType: 'message', chat: ev.chatId, watch: true, continued: 'delivered', ...(this.bot ? { bot: this.bot } : {}) } });
      return;
    }
    const result = await this.autos.fireTelegram(
      { eventType: 'message', chat: ev.chatId, messageThreadId: ev.messageThreadId, messageId: ev.messageId, user: ev.user, actorLabel, text, raw: ev.raw, files, chatTitle: ev.chatTitle },
      runAsMember,
      { channelWatch: true, router: false, bot: this.bot, botLabel: this.botUsername },
    );
    for (const sid of result.sessions) this.autos.stageInboundFiles(sid, files);
    this.os.audit.append({ ...base, runId: result.sessions[0] ?? '-', type: 'trigger.telegram', data: { eventType: 'message', chat: ev.chatId, watch: true, fired: result.fired, ...(result.dropped ? { dropped: result.dropped } : {}), ...(this.bot ? { bot: this.bot } : {}), runAs: runAsMember ?? null } });
  }

  /**
   * Native egress: post an agent's reply back to the Telegram chat/message bound to its session. Called
   * by the server's `telegram_reply` agent endpoint (session-secret verified upstream). The
   * chat/thread/message come from the `telegram_threads` binding written at spawn — the agent never
   * supplies a chat, so it can only ever reply where it was triggered. Audited as `telegram.reply`.
   */
  async reply(sessionId: string, text: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const row = this.os.db
      .prepare('SELECT chat_id, message_thread_id, message_id, bot FROM telegram_threads WHERE session_id = ?')
      .get<{ chat_id: string; message_thread_id: string; message_id: string; bot: string | null }>(sessionId);
    if (!row) return { ok: false, error: 'no Telegram chat bound to this session' };
    const body = (text || '').trim();
    if (!body) return { ok: false, error: 'empty reply' };
    // Answer as the bot the message came in on: an agent bot's run replies as that bot, never as the
    // company one (which may not even be in that group).
    const token = telegramTokenFor(this.os, row.bot || '');
    if (!token) return { ok: false, error: row.bot ? `agent bot ${row.bot} has no tenant-wide secret in the vault` : 'telegram not configured' };
    const res = await sendMessage(token, row.chat_id, body, {
      replyToMessageId: row.message_id || undefined,
      messageThreadId: row.message_thread_id || undefined,
    });
    if ('error' in res) {
      this.os.audit.append({ ts: Date.now(), runId: sessionId, tenant: this.os.tenant, principal: 'telegram', type: 'telegram.reply.failed', data: { chat: row.chat_id, ...(row.bot ? { bot: row.bot } : {}), error: res.error } });
      return { ok: false, error: res.error };
    }
    // The agent's own message is about its run: a reply pointing at it goes back to that run. Recorded
    // against the chat id, which in a private chat IS the user id (a group reply never matches a sender,
    // so the row is inert there).
    this.autos.noteDm('telegram', telegramDmKey(row.chat_id, res.id), row.chat_id, { kind: 'session', sessionId });
    this.os.audit.append({ ts: Date.now(), runId: sessionId, tenant: this.os.tenant, principal: 'telegram', type: 'telegram.reply', data: { chat: row.chat_id, ...(row.bot ? { bot: row.bot } : {}), id: res.id, chars: body.length } });
    return { ok: true };
  }

  /** Post to a Telegram chat by id — best-effort, used for the inline acks above. Returns ok / a reason;
   *  never throws. No-op when Telegram isn't configured. */
  async dmUser(chatId: string, text: string, ref?: DmRef): Promise<{ ok: true } | { ok: false; error: string }> {
    const token = this.os.settings.telegramBotToken();
    if (!token || !chatId) return { ok: false, error: 'telegram not configured' };
    const res = await sendMessage(token, chatId, text);
    if ('error' in res) return { ok: false, error: res.error };
    // Remember what this message was ABOUT, so a reply pointing at it reaches that exact thing.
    this.autos.noteDm('telegram', telegramDmKey(chatId, res.id), chatId, ref);
    return { ok: true };
  }

  /** Strip a leading @botusername mention and any `@botusername` appended to a `/cmd@bot` command, so a
   *  re-mention doesn't land in the message the router / a live claude sees. */
  private stripMention(text: string): string {
    if (!this.botUsername) return (text || '').trim();
    const re = new RegExp(`@${this.botUsername.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}\\b`, 'ig');
    return (text || '').replace(re, '').trim();
  }

  /** Fetch a message's attachments as bytes. A failed download is audited and skipped rather than failing
   *  the whole message — the caption is usually still actionable. The download URL embeds the bot token,
   *  so only the bytes ever leave `downloadTelegramFile`; nothing here logs a URL. */
  private async fetchFiles(refs: TelegramFileRef[], maxBytes: number): Promise<{ name: string; data: Buffer }[]> {
    if (!refs?.length) return [];
    const token = this.token();
    const out: { name: string; data: Buffer }[] = [];
    for (const f of refs.slice(0, MAX_FILES)) {
      if (f.size && f.size > maxBytes) {
        this.os.audit.append({ ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: 'telegram', type: 'telegram.file.skipped', data: { name: f.name, size: f.size, reason: 'too large' } });
        continue;
      }
      const got = await downloadTelegramFile(token, f.fileId, maxBytes);
      if ('error' in got) {
        this.os.audit.append({ ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: 'telegram', type: 'telegram.file.failed', data: { name: f.name, error: got.error } });
        continue;
      }
      out.push({ name: f.name, data: got.data });
      this.os.audit.append({ ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: 'telegram', type: 'telegram.file.received', data: { name: f.name, bytes: got.data.length, mime: f.mimetype } });
    }
    return out;
  }

  /** Map a Telegram user id → Agentric member id via the identity map (provider `telegram`). Undefined
   *  when the sender isn't linked to a member → the run falls back to the company identity. */
  private resolveMember(userId: string): string | undefined {
    if (!userId) return undefined;
    return this.os.team.memberByExternalId('telegram', userId)?.id;
  }

  /** The chat-reachable claude-code fleet — the same set the `/agent` router addresses. */
  private chatAgents(): { id: string; description?: string }[] {
    return [...this.os.agents.values()]
      .filter((a: any) => isCodingRuntime(a.runtime) && a.category !== 'System' && a.chatReachable !== false)
      .map((a: any) => ({ id: a.id, description: a.description }));
  }

  /** The `/help` (and `/start`) reply — how to drive the bot. Plain text (messages are sent without a
   *  parse_mode), so no markdown. */
  private helpText(): string {
    return [
      '🤖 Agentric — how to use this bot:',
      '',
      '• Address an agent by name:  /agent_name your request',
      "• …or just describe what you need and I'll route it to the best-fit agent.",
      '• Follow-up messages continue the same conversation.',
      '',
      'Commands:',
      '• /agents — list the agents you can reach',
      '• /new — end this conversation and start a fresh one',
      '• /whoami — how I identify you',
      '• /help — this message',
    ].join('\n');
  }

  /** The `/agents` reply — the reachable fleet as tappable command names + one-line descriptions. */
  private agentsText(): string {
    const agents = this.chatAgents();
    if (!agents.length) return 'No agents are reachable from chat right now.';
    const lines = agents.map((a) => {
      const desc = (a.description || '').replace(/\s+/g, ' ').trim().slice(0, 100);
      return `• /${telegramCommandName(a.id)}${desc ? ` — ${desc}` : ''}`;
    });
    return ['Agents you can reach:', ...lines, '', 'Address one with /name <request>, or just describe your task.'].join('\n');
  }

  /** The `/whoami` reply — which member the sender resolves to (run-as), or the unmapped fallback. */
  private whoamiText(userId: string, actorLabel: string): string {
    const member = this.os.team.memberByExternalId('telegram', userId);
    if (member) {
      return `You're linked as ${member.name || member.email} (${member.email} · ${member.role}). Runs act as you — your connectors and inbox.`;
    }
    return [
      `You're not linked to a member yet, so runs use the shared company identity (not your personal connectors).`,
      `Your Telegram id is ${userId}${actorLabel ? ` (${actorLabel})` : ''} — an owner/admin can map it on the Team page (Chat identities → Telegram) so runs act as you.`,
    ].join('\n');
  }

  /**
   * Register the fleet as the bot's `/command` menu (`setMyCommands`) so a user sees the agents when they
   * type `/`. Each agent id is normalised to a Telegram-safe command name (`telegramCommandName`), deduped
   * on collision (first wins), and capped at Telegram's 100-command limit. `resolveCommand` reverses the
   * mapping on an inbound tap. Best-effort — a failure is audited and the bot still works via typed names.
   * Re-run on every (re)connect, so a token re-save (or restart) refreshes the menu after the roster changes.
   */
  private async syncCommands(): Promise<void> {
    const token = this.os.settings.telegramBotToken();
    if (!token) return;
    // Built-in helper commands first (see the meta/`/new` branches in dispatch). Seed `seen` with their
    // names so an agent that normalises to one of them can't override the helper.
    const commands: { command: string; description: string }[] = [
      { command: 'agents', description: 'List the agents you can reach' },
      { command: 'new', description: 'End this conversation and start a fresh one' },
      { command: 'whoami', description: 'Show how I identify you' },
      { command: 'help', description: 'How to use this bot' },
    ];
    const seen = new Set<string>(commands.map((c) => c.command));
    for (const a of this.chatAgents()) {
      const command = telegramCommandName(a.id);
      if (!command || seen.has(command)) continue;
      seen.add(command);
      const desc = (a.description || `Chat with ${a.id}`).replace(/\s+/g, ' ').trim().slice(0, 256) || `Chat with ${a.id}`;
      commands.push({ command, description: desc });
      if (commands.length >= 100) break;
    }
    const res = await setMyCommands(token, commands);
    this.os.audit.append({
      ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: 'telegram',
      type: 'error' in res ? 'telegram.commands.failed' : 'telegram.commands.synced',
      data: 'error' in res ? { error: res.error } : { count: commands.length },
    });
  }

  /** Reverse `telegramCommandName`: a leading `/token` (a tapped menu command) whose normalised form
   *  matches a real agent id is rewritten to `/<real-id> …` so the downstream `/agent` router resolves it.
   *  A `/token` that IS already a known agent id, or matches none, is left untouched. */
  private resolveCommand(text: string): string {
    const m = text.match(/^\/([A-Za-z0-9_]+)(?:@\w+)?/);
    if (!m) return text;
    const tok = m[1];
    if (this.os.agents.has(tok)) return text; // already the real id
    const hit = [...this.os.agents.values()].find((a: any) => telegramCommandName(a.id) === tok.toLowerCase());
    return hit ? `/${hit.id}${text.slice(m[0].length)}` : text;
  }
}
