/**
 * SlackSocket — the long-lived Socket-Mode connection to the company Slack app.
 *
 * The OS dials OUT to Slack over a WebSocket (no public URL), receives the workspace's events, and
 * for each user message @-mentioning the bot (or DMing it) fires the matching `slack` automations as
 * governed agent sessions — exactly like cron/webhook/composio triggers, so everything downstream
 * (Inbox card, gate hook, approvals, audit) just works.
 *
 * One company app, shared across the workspace. Per-member behaviour rides on top of that one app:
 * each inbound event names the Slack user, we resolve their email → an Agentric member, and run the
 * session AS that member (their personal connectors + their inbox). Unrecognised senders fall back to
 * the company identity. The bot posts an immediate ack in-thread; the agent itself replies using its
 * Slack egress tools (the company Slackbot connected via Composio).
 *
 * Zero-dependency: the global `WebSocket` (Node 22+, undici) handles the wire; no `ws` package.
 */
import { AgentOS } from '../kernel';
import { Automations, chatAck, FreshStart } from './automations';
import type { DmRef } from '../terminal';
import { downloadSlackFile, explainSlackError, fetchThreadMessages, historyScopeFor, threadReadWarning, joinChannel, lookupBotUserId, lookupChannelByName, lookupUserByEmail, lookupUserEmail, openDmChannel, openSocketConnection, parseSlackEvent, postMessage, setReaction, SlackFileRef } from '../connectors/slack';
import { normalizeReaction } from '../connectors/reactions';

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
/** Attachments per message we'll fetch. A pasted screenshot is one file; a dumped folder is not a chat. */
const MAX_FILES = 5;
/** Per-file ceiling. Big enough for a screenshot, a PDF or a log; small enough that a video doesn't
 *  stall the socket's dispatch or fill the agent folder. */
const MAX_FILE_BYTES = 8 * 1024 * 1024;
/** Earlier thread messages we hand the agent. Enough for the shape of a conversation, bounded so a
 *  200-reply incident thread doesn't become the whole prompt. */
const MAX_THREAD_MESSAGES = 30;
/** Per-message clip inside that block — a pasted stack trace is context, not the point. */
const MAX_THREAD_CHARS = 800;
/** How long a handled message's `channel:ts` is remembered for de-duplication. Slack re-delivers an
 *  envelope it thinks went un-ACKed within seconds, so minutes is ample; bounded so the map can't grow. */
const SEEN_TTL_MS = 10 * 60_000;
const SEEN_MAX = 2_000;

/** Ack + the (usually empty) thread-read warning, as one message so the person sees both at once. */
function withWarning(ack: string, warning: string): string {
  return warning ? `${ack}\n\n${warning}` : ack;
}

export class SlackSocket {
  private ws?: WebSocket;
  private botUserId = '';
  private reconnectMs = RECONNECT_MIN_MS;
  private reconnectTimer?: NodeJS.Timeout;
  private running = false;
  private generation = 0; // bumped on every (re)start so a stale socket's handlers no-op
  /** slack user id → resolved email, cached for the process to avoid hammering users.info. */
  private readonly emailCache = new Map<string, string>();
  /** email → slack user id (or null when the address isn't in the workspace), cached for the process.
   *  Backs the identity-map auto-link so a notification never re-queries users.lookupByEmail per send. */
  private readonly userByEmailCache = new Map<string, string | null>();
  private lastError = '';
  /** The most recent thread we were tagged into and could not read, kept for the console's Integrations
   *  page. The in-thread warning tells the person who tagged us; this tells the admin who can fix it —
   *  they are rarely the same person, and the admin never sees the thread. */
  private lastThreadScopeError?: { channel: string; scope: string; error: string; at: number };
  /** `channel:ts` of messages already dispatched → when. See {@link firstSighting}. */
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly os: AgentOS,
    private readonly autos: Automations,
  ) {}

  /** Live status for the console (never returns the tokens). */
  status(): {
    configured: boolean; connected: boolean; botUserId: string; lastError?: string;
    threadScopeError?: { channel: string; scope: string; error: string; at: number };
  } {
    return {
      configured: this.os.settings.slackConfigured(),
      connected: this.ws?.readyState === WebSocket.OPEN,
      botUserId: this.botUserId,
      lastError: this.lastError || undefined,
      threadScopeError: this.lastThreadScopeError,
    };
  }

  /** Open the connection if Slack is configured. Idempotent — a no-op when already running or unset. */
  async start(): Promise<void> {
    if (this.running) return;
    if (!this.os.settings.slackConfigured()) return; // nothing to connect yet
    this.running = true;
    this.generation++;
    this.emailCache.clear();
    this.botUserId = await lookupBotUserId(this.os.settings.slackBotToken());
    await this.connect(this.generation);
  }

  /** Tear the connection down (settings cleared, or shutdown). */
  stop(): void {
    this.running = false;
    this.generation++; // invalidate in-flight handlers
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    try { this.ws?.close(); } catch { /* best-effort */ }
    this.ws = undefined;
  }

  /** Apply changed Slack tokens: drop the old socket and reconnect (or stay down if now unconfigured). */
  async restart(): Promise<void> {
    this.stop();
    await this.start();
  }

  // ── connection lifecycle ─────────────────────────────────────────────────────────
  private async connect(gen: number): Promise<void> {
    if (!this.running || gen !== this.generation) return;
    const opened = await openSocketConnection(this.os.settings.slackAppToken());
    if (gen !== this.generation) return; // superseded while we awaited
    if ('error' in opened) {
      this.lastError = opened.error;
      this.os.audit.append({ ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: 'slack', type: 'slack.connect.failed', data: { error: opened.error } });
      return this.scheduleReconnect(gen);
    }
    try {
      const ws = new WebSocket(opened.url);
      this.ws = ws;
      ws.addEventListener('open', () => {
        if (gen !== this.generation) { try { ws.close(); } catch { /* */ } return; }
        this.reconnectMs = RECONNECT_MIN_MS; // healthy connection → reset backoff
        this.lastError = '';
        this.os.audit.append({ ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: 'slack', type: 'slack.connected', data: { botUserId: this.botUserId } });
      });
      ws.addEventListener('message', (e: MessageEvent) => { if (gen === this.generation) this.onMessage(String(e.data)); });
      ws.addEventListener('error', () => { this.lastError = 'websocket error'; });
      ws.addEventListener('close', () => { if (gen === this.generation) this.scheduleReconnect(gen); });
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : 'websocket open failed';
      this.scheduleReconnect(gen);
    }
  }

  private scheduleReconnect(gen: number): void {
    if (!this.running || gen !== this.generation) return;
    if (this.reconnectTimer) return; // already scheduled
    const delay = this.reconnectMs;
    this.reconnectMs = Math.min(this.reconnectMs * 2, RECONNECT_MAX_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect(gen);
    }, delay);
    this.reconnectTimer.unref?.();
  }

  // ── protocol ─────────────────────────────────────────────────────────────────────
  private onMessage(data: string): void {
    let msg: any;
    try { msg = JSON.parse(data); } catch { return; }
    const type = msg?.type;
    if (type === 'hello') return; // connection established
    if (type === 'disconnect') { // Slack asks us to reconnect (refresh / too many conns)
      try { this.ws?.close(); } catch { /* */ }
      return; // the 'close' handler schedules the reconnect
    }
    // Every events_api / slash / interactive envelope must be ACKed by echoing its envelope_id.
    if (msg?.envelope_id) {
      try { this.ws?.send(JSON.stringify({ envelope_id: msg.envelope_id })); } catch { /* */ }
    }
    if (type === 'events_api') void this.dispatch(msg).catch(() => { /* never let one event kill the socket */ });
    // Slack swallows a leading `/…` as a slash command, so `/support-ops help me` typed in a DM never
    // reaches the events stream at all — the sender just sees "that command doesn't exist". The single
    // declared `/agentric <agent> <request>` command gives that syntax a real home, and Socket Mode
    // delivers it here rather than to a public request URL.
    if (type === 'slash_commands') void this.dispatchSlashCommand(msg).catch(() => { /* same */ });
  }

  /**
   * True the first time a message (`channel` + its own `ts`) is seen, false on any repeat — Slack's
   * at-least-once redelivery of an envelope, or an `app_mention`/`message` pair the twin rule above
   * doesn't cover (a group DM). Marked synchronously, so two events racing through `dispatch` can't both
   * pass. A message without a `ts` is never treated as a repeat.
   */
  private firstSighting(channel: string, ts: unknown): boolean {
    if (typeof ts !== 'string' || !ts) return true;
    const key = `${channel}:${ts}`;
    const now = Date.now();
    const at = this.seen.get(key);
    if (at !== undefined && now - at < SEEN_TTL_MS) return false;
    this.seen.delete(key); // re-insert at the end so the map stays oldest-first for the sweep below
    this.seen.set(key, now);
    if (this.seen.size > SEEN_MAX) {
      for (const [k, t] of this.seen) {
        if (now - t >= SEEN_TTL_MS || this.seen.size > SEEN_MAX) this.seen.delete(k);
        else break; // insertion-ordered: everything after this is newer
      }
    }
    return true;
  }

  private async dispatch(envelope: any): Promise<void> {
    const ev = parseSlackEvent(envelope);
    if (!ev) return;
    if (ev.fromBot || (this.botUserId && ev.user === this.botUserId)) return; // ignore self / other bots
    if (!ev.channel) return;
    // ONE human message, TWO events. With `message.channels`/`message.groups` subscribed (for thread
    // continuity), an @mention in a channel arrives as an `app_mention` AND a plain `message` with the same
    // `ts`, and both used to run the whole pipeline: a live thread got the text typed in twice, and a
    // reaped one was revived by the first while the second — landing inside the revive's boot window,
    // where the pane can't take keystrokes yet — fell through to a FRESH spawn on the same thread (instawp
    // 2026-10-23: two infra-ops sessions answering one Slack reply). The `app_mention` is the canonical
    // copy, so its `message` twin is dropped here, before any await, which makes the outcome independent
    // of arrival order. DMs are exempt: Slack sends no `app_mention` there, the `message` is the only copy.
    if (ev.eventType === 'message' && (ev.channelType === 'channel' || ev.channelType === 'group')
      && this.botUserId && (ev.text || '').includes(`<@${this.botUserId}>`)) return;
    if (!this.firstSighting(ev.channel, (ev.raw as { ts?: unknown } | undefined)?.ts)) return;

    // Resolve the triggering Slack user → an Agentric member (per-member run-as). Prefer an explicit
    // identity-map link (provider `slack`, set on the Team page); fall back to matching the Slack
    // profile email to a member. The map wins so a workspace can override / cover users whose Slack
    // email differs from their login email (or when the bot lacks the email scope).
    const { runAsMember, actorLabel } = await this.resolveActor(ev.user);

    // An app_mention arrives as `<@BOTID> /agent …` — strip the leading bot mention so the message
    // (and the `/agent` router prefix) starts clean, matching the Discord path.
    const text = (ev.text || '').replace(new RegExp(`^\\s*<@${this.botUserId}>\\s*`), '').trim();

    // Attachments. Slack hands us metadata, not bytes: the file lives behind an authenticated URL, so we
    // fetch it here (bot token, bounded count + size) and hand the agent real files in its own folder.
    // Downloaded BEFORE routing so the same buffers serve whichever path claims the message.
    const files = await this.fetchFiles(ev.files);

    // Thread continuity: if this message lands inside a thread already bound to a session, continue THAT
    // conversation (resume the same agent + transcript) instead of treating it as a fresh trigger — so
    // a plain "ok, now do X" in the thread keeps talking to the agent rather than hitting the /agent
    // router's help list. Only the FIRST message in a thread (nothing bound yet) falls through below.
    const cont = this.autos.continueSlackThread(
      { channel: ev.channel, threadTs: ev.threadTs, actorLabel, text, raw: ev.raw, files },
      runAsMember,
    );
    if (cont.status !== 'none') {
      // Handled by the thread's warm session — delivered into the live claude, or revived it. No ack:
      // the agent's own `slack_reply` is the feedback (continueSlackThread already audited the turn).
      this.os.audit.append({
        ts: Date.now(),
        runId: cont.sessionId ?? '-',
        tenant: this.os.tenant,
        principal: runAsMember ? `member:${runAsMember}` : 'slack',
        type: 'trigger.slack',
        data: { eventType: ev.eventType, channel: ev.channel, thread: true, continued: cont.status, runAs: runAsMember ?? null },
      });
      // …except in a thread the run opened itself: that run has no `slack_reply`, and it may be deep in
      // a long turn with the message queued behind it. Silence there reads as the bot ignoring a reply
      // to its own post, so the OS says who has it.
      if (cont.botThread && cont.agent) {
        await postMessage(this.os.settings.slackBotToken(), ev.channel, `🤖 *${cont.agent}* has your reply — it will answer here.`, ev.threadTs);
      }
      return;
    }

    // The thread this landed in. Slack delivers only the mentioning message, so an agent tagged into an
    // existing conversation has no idea what was said before it — the single most common way the bot
    // reads as useless ("I can only see the message that mentioned me"). Fetched only when there IS an
    // earlier conversation (`thread_ts` present and not this message's own `ts`) and only past the
    // continuation branch above, whose resumed session already holds the transcript. A failure here is
    // never fatal: the run proceeds without history and the reason is audited (`missing_scope` on a
    // private channel is the one an operator must act on — add `groups:history` and reinstall).
    const { history, historyError } = await this.fetchThreadHistory(ev.channel, ev.channelType, ev.threadTs, ev.raw?.ts);
    // Deterministic, server-written, posted in the thread alongside the ack. The agent is told the same
    // thing in its prompt, but a prompt is a request — and the run least able to notice it is blind is
    // exactly this one. So the person who tagged us is told by the OS, not by the model.
    const threadWarning = threadReadWarning(ev.channelType, historyError);

    // Not a thread continuation. A plain channel `message` (no @mention) normally reached us only because
    // the app subscribes to `message.channels` FOR that continuity — chatter in a channel the bot happens
    // to sit in, never a fresh trigger, so it is dropped rather than spamming the `/agent` router's help
    // list into the channel.
    //
    // The one exception is a **channel watch**: an automation whose filter names THIS channel id is a
    // standing instruction to act on what lands there ("abuse reports arrive in #trust-safety"), and such
    // reports are pasted, forwarded or relayed — almost never addressed to the bot. Requiring an @mention
    // makes the automation depend on the reporter remembering to summon it. So a watched channel's
    // messages go to `fireSlack` with `channelWatch`, which fires ONLY channel-scoped automations whose
    // `when`/`unless` predicates hold, and never the router. Everything else still drops here.
    //
    // The OTHER exception is a thread we are already IN. A thread the bot opened itself (a cron report
    // posted with `slack_send`, a proactive nudge) never had a `slack_threads` row, and a bound thread
    // whose run has ended unresumably yields `none` above — in both cases a human replying under our own
    // message was dropped as chatter, which reads as the bot ignoring you in the conversation it started.
    // Having spoken in a thread IS the targeting signal, so a reply there routes normally (fresh spawn
    // bound to the thread) instead of demanding an @mention the sender has no reason to add.
    const isDm = ev.channelType === 'im' || ev.channelType === 'mpim';
    if (ev.eventType !== 'app_mention' && !isDm) {
      const ours = !!ev.threadTs && this.autos.knowsSlackThread(ev.channel, ev.threadTs);
      if (ours) {
        const r = await this.autos.fireSlack(
          { eventType: ev.eventType, channel: ev.channel, threadTs: ev.threadTs, user: ev.user, actorLabel, text, raw: ev.raw, files, history, historyError },
          runAsMember,
          { fallbackAgent: this.autos.agentForSlackThread(ev.channel, ev.threadTs) },
        );
        this.stageInto(r.sessions, files);
        this.os.audit.append({
          ts: Date.now(),
          runId: r.sessions[0] ?? '-',
          tenant: this.os.tenant,
          principal: runAsMember ? `member:${runAsMember}` : 'slack',
          type: 'trigger.slack',
          data: { eventType: ev.eventType, channel: ev.channel, thread: true, ourThread: true, runAs: runAsMember ?? null, fired: r.fired, files: files.length || null },
        });
        if (r.fired > 0) await postMessage(this.os.settings.slackBotToken(), ev.channel, withWarning(chatAck(r.agents), threadWarning), ev.threadTs);
        else if (r.reply) await postMessage(this.os.settings.slackBotToken(), ev.channel, r.reply, ev.threadTs);
        return;
      }
      if (!this.autos.watchesSlackChannel(ev.channel)) return;
      const watch = await this.autos.fireSlack(
        { eventType: ev.eventType, channel: ev.channel, threadTs: ev.threadTs, user: ev.user, actorLabel, text, raw: ev.raw, files, history, historyError },
        runAsMember,
        { channelWatch: true, router: false },
      );
      this.stageInto(watch.sessions, files);
      // Audited only when something happened. A watched channel sees every message pass through here, so
      // an unconditional audit row would make the busiest channel the loudest thing in the audit log.
      if (watch.fired > 0 || watch.dropped) {
        this.os.audit.append({
          ts: Date.now(),
          runId: watch.sessions[0] ?? '-',
          tenant: this.os.tenant,
          principal: runAsMember ? `member:${runAsMember}` : 'slack',
          type: 'trigger.slack',
          data: { eventType: ev.eventType, channel: ev.channel, watch: true, runAs: runAsMember ?? null, fired: watch.fired, dropped: watch.dropped ?? null },
        });
      }
      if (watch.fired > 0) {
        await postMessage(this.os.settings.slackBotToken(), ev.channel, withWarning(chatAck(watch.agents), threadWarning), ev.threadTs);
      }
      return;
    }

    // Inline approve/deny: a DM reply from someone with a pending approval we sent them resolves the gate
    // directly (no trip to the web Inbox) — the approval-side twin of the question path below. Only for
    // DMs (where the approval ping was sent). Checked first: while an approval is pending, a "yes"/"no"
    // in this DM is a decision, not chat. `null` → nothing bound, fall through to the question/chat router.
    //
    // WHICH notification is being answered. Each DM lane below matches on the SENDER alone ("the newest
    // pending thing we pinged you about"), in a fixed order — so with two agents pinging one person a
    // reply meant for the first went to the second. Slack's way of pointing at a message is to reply IN A
    // THREAD under it (`thread_ts` = that message), and every DM we send is recorded with what it was
    // about: a threaded reply runs ONLY that lane, pinned to that approval / question / task / run, and
    // our acks stay in the same thread. A top-level message, or a thread under a message we have no record
    // of, keeps the recipient-keyed behaviour. Mirrors discord-socket's reply-arrow handling.
    const target = isDm && ev.replyToTs ? this.autos.dmReplyTarget('slack', ev.user, ev.channel, ev.replyToTs) : undefined;
    const lane = (kind: 'approval' | 'question' | 'task') => !target || target.kind === kind;
    const only = target?.id;
    const inThread = target ? ev.replyToTs : undefined;
    if (isDm && lane('approval')) {
      const decided = this.autos.decideApprovalFromChat('slack', ev.user, text, only);
      if (decided) {
        if (decided.status === 'decided') {
          void this.dmUser(ev.user, decided.approved ? `✅ Approved — \`${decided.capability}\` will proceed.` : `🚫 Rejected — \`${decided.capability}\` was blocked.`, undefined, inThread);
        } else if (decided.status === 'unclear') {
          void this.dmUser(ev.user, `I couldn't tell if that's a yes or no — reply *approve* or *deny* to decide the pending request.`, undefined, inThread);
        } else {
          void this.dmUser(ev.user, `You're no longer able to approve that request.`, undefined, inThread);
        }
        return;
      }
    }

    // Inline answer: a DM reply from someone with a pending `ask_human` question answers it directly (no
    // trip to the web Inbox). Only for DMs — that's where the question was sent. If nothing pending is
    // bound to this sender, fall through to the normal chat router (an ordinary DM is just a chat).
    if (isDm && lane('question')) {
      const answered = this.autos.answerQuestionFromChat('slack', ev.user, text, only);
      if (answered) {
        void this.dmUser(ev.user, `✅ Got it — your answer was sent to ${answered.agent}.`, undefined, inThread);
        this.os.audit.append({
          ts: Date.now(), runId: '-', tenant: this.os.tenant,
          principal: runAsMember ? `member:${runAsMember}` : 'slack',
          type: 'question.answered.viaDm', data: { agent: answered.agent, channel: ev.channel },
        });
        return;
      }
    }

    // Inline unblock: a DM reply from someone whose task is blocked ON THEM files that reply as the task's
    // next comment and puts it back on the board (re-dispatching the agent that was waiting). After the
    // question path — a pending question is the more specific claim on the same reply — and before session
    // continuity, which would deliver the words into a run without ever clearing the block.
    if (isDm && lane('task')) {
      const unblocked = this.autos.unblockTaskFromChat('slack', ev.user, text, only);
      if (unblocked) {
        void this.dmUser(ev.user, `✅ Unblocked — *${unblocked.title}* is back on the board${unblocked.agent ? ` and ${unblocked.agent} is picking it up` : ''}.`, undefined, inThread);
        this.os.audit.append({
          ts: Date.now(), runId: '-', tenant: this.os.tenant,
          principal: runAsMember ? `member:${runAsMember}` : 'slack',
          type: 'task.unblocked.viaDm', data: { id: unblocked.taskId, channel: ev.channel },
        });
        return;
      }
    }

    // DM continuity: a reply to a DM we sent ABOUT a run (an agent's `notify`, "your run finished /
    // crashed") goes back INTO that run — the DM-keyed analogue of the thread continuity above, and the
    // last one-way notification channel to be closed. Checked after the two decision paths (a pending
    // approval/question is the more specific claim on the same reply) and before the router, which would
    // otherwise spawn a FRESH session with none of the context the human is replying to.
    //
    // A threaded reply continues the run BEHIND the message it sits under — also when that was an approval
    // or question since settled. One with no run behind it (a task notice, an insight alert) skips this
    // lane rather than guessing a recent run, and goes to the router below.
    //
    // Whether a PLAIN message still belongs to that run is the chat-continuity rule's call
    // (src/edge/chat-continuity.ts): continue, continue and say so (`cont.notice`), or start `fresh`
    // with the same agent. `new` / `continue` typed alone are the escapes those acks offer.
    const convKey = this.autos.chatConvKey('slack', ev.user);
    let fresh: FreshStart | undefined;
    if (isDm && !target) {
      const cmd = this.autos.continuityCommand('slack', convKey, text, { externalId: ev.user, channel: ev.channel, runAs: runAsMember });
      if (cmd?.kind === 'handled') {
        void this.dmUser(ev.user, cmd.text, cmd.sessionId ? { kind: 'session', sessionId: cmd.sessionId } : undefined);
        return;
      }
      if (cmd?.kind === 'fresh') fresh = cmd.fresh;
    }
    if (isDm && !fresh && (!target || target.sessionId)) {
      const cont = this.autos.continueSessionDm('slack', ev.user, { actorLabel, text, channel: ev.channel }, runAsMember, target?.sessionId);
      if (cont.status === 'fresh') fresh = cont.fresh;
      else if (cont.status !== 'none' && cont.sessionId) {
        void this.dmUser(ev.user, cont.notice ?? `✅ Sent to *${cont.agent}* — it'll reply here. (To start something else instead: \`/agent-name your request\`.)`, { kind: 'session', sessionId: cont.sessionId }, inThread);
        this.os.audit.append({
          ts: Date.now(), runId: cont.sessionId, tenant: this.os.tenant,
          principal: runAsMember ? `member:${runAsMember}` : 'slack',
          type: 'trigger.slack', data: { eventType: ev.eventType, channel: ev.channel, dm: true, continued: cont.status, runAs: runAsMember ?? null },
        });
        return;
      }
    }

    const result = await this.autos.fireSlack(
      {
        eventType: ev.eventType,
        channel: ev.channel,
        threadTs: ev.threadTs,
        user: ev.user,
        actorLabel,
        text: fresh?.text ?? text,
        raw: ev.raw,
        files,
        history,
        historyError,
      },
      runAsMember,
      // A threaded reply whose precise target is no longer actionable still belongs to that agent —
      // as does a conversation the continuity rule ended: same agent, told what it replaces.
      { fallbackAgent: target?.agent ?? fresh?.agent, preface: fresh?.preface },
    );
    this.stageInto(result.sessions, files);
    // Says "started fresh" instead of the generic ack, and makes the new run the DM's conversation.
    const freshNote = fresh && result.sessions[0]
      ? this.autos.startedFresh('slack', convKey, fresh, result.sessions[0], result.agents[0] ?? fresh.agent, { externalId: ev.user, memberId: runAsMember })
      : undefined;

    this.os.audit.append({
      ts: Date.now(),
      runId: '-',
      tenant: this.os.tenant,
      principal: runAsMember ? `member:${runAsMember}` : 'slack',
      type: 'trigger.slack',
      data: { eventType: ev.eventType, channel: ev.channel, runAs: runAsMember ?? null, fired: result.fired, files: files.length || null },
    });

    // Immediate in-thread feedback so the user sees the trigger landed. The agent posts the real
    // answer via its own Slack egress tools. If nothing fired but the generic router returned a help
    // list (unknown/unaddressed `/agent`), post that so the sender learns how to reach the fleet.
    if (result.fired > 0) {
      await postMessage(this.os.settings.slackBotToken(), ev.channel, withWarning(freshNote ?? chatAck(result.agents), threadWarning), ev.threadTs);
    } else if (result.reply) {
      await postMessage(this.os.settings.slackBotToken(), ev.channel, result.reply, ev.threadTs);
    }
  }

  /**
   * Read the thread a message arrived in and render it for the prompt, or '' when there is nothing to
   * add. Returns '' — never throws, never blocks the run — when the message opens its own thread, when
   * the app lacks the history scope for this conversation type, or when Slack errors.
   *
   * Senders are labelled with the same resolution the run-as path uses, so a name in the transcript is
   * the teammate the agent can look up, not a raw `U0123ABCD`.
   */
  private async fetchThreadHistory(
    channel: string,
    channelType: string,
    threadTs: string,
    ownTs?: unknown,
  ): Promise<{ history?: string; historyError?: string }> {
    const own = String(ownTs || '');
    if (!threadTs || !channel) return {};
    // `threadTs` falls back to the message's own `ts` for an un-threaded message: that IS the thread's
    // first message, so there is no history and no call worth making.
    if (own && threadTs === own) return {};
    const token = this.os.settings.slackBotToken();
    const got = await fetchThreadMessages(token, channel, threadTs, MAX_THREAD_MESSAGES);
    if ('error' in got) {
      const scope = historyScopeFor(channelType);
      this.os.audit.append({
        ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: 'slack',
        type: 'slack.thread.unreadable',
        data: { channel, thread: threadTs, error: got.error, scope },
      });
      this.lastThreadScopeError = { channel, scope, error: got.error, at: Date.now() };
      return { historyError: got.error };
    }
    const lines: string[] = [];
    for (const m of got.messages) {
      if (own && m.ts === own) continue; // the triggering message is already in the prompt
      const body = m.text.replace(/\s+$/, '');
      if (!body) continue;
      let who = m.name;
      if (!who && m.user) who = m.user === this.botUserId ? 'Agentric (you)' : (await this.resolveActor(m.user)).actorLabel;
      lines.push(`${who || 'someone'}: ${body.length > MAX_THREAD_CHARS ? `${body.slice(0, MAX_THREAD_CHARS)}…` : body}`);
    }
    return { history: lines.length ? lines.join('\n') : undefined };
  }

  /** Resolve a Slack user id → the member to run as (identity map first, then profile email) plus a
   *  human label for prompts and filters. Shared by the events and slash-command paths. */
  private async resolveActor(userId: string): Promise<{ runAsMember?: string; actorLabel: string }> {
    let actorLabel = userId || 'someone';
    if (!userId) return { actorLabel };
    const mapped = this.os.team.memberByExternalId('slack', userId);
    if (mapped) return { runAsMember: mapped.id, actorLabel: mapped.name || mapped.email };
    const email = await this.resolveEmail(userId);
    if (email) {
      const m = this.os.team.getMemberByEmail(email);
      if (m) return { runAsMember: m.id, actorLabel: m.name || m.email };
    }
    return { actorLabel };
  }

  /** Fetch a message's attachments as bytes. Slack only ever hands us metadata — the file itself sits
   *  behind an authenticated URL — so without this an agent sees "here's the screenshot" and no
   *  screenshot. Bounded by MAX_FILES / MAX_FILE_BYTES; a failed download is audited and skipped rather
   *  than failing the whole message, since the text is usually still actionable. */
  private async fetchFiles(refs: SlackFileRef[]): Promise<{ name: string; data: Buffer }[]> {
    if (!refs?.length) return [];
    const token = this.os.settings.slackBotToken();
    const out: { name: string; data: Buffer }[] = [];
    for (const f of refs.slice(0, MAX_FILES)) {
      if (f.size && f.size > MAX_FILE_BYTES) {
        this.os.audit.append({ ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: 'slack', type: 'slack.file.skipped', data: { name: f.name, size: f.size, reason: 'too large' } });
        continue;
      }
      const got = await downloadSlackFile(token, f.url, MAX_FILE_BYTES);
      if ('error' in got) {
        this.os.audit.append({ ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: 'slack', type: 'slack.file.failed', data: { name: f.name, error: got.error } });
        continue;
      }
      out.push({ name: f.name, data: got.data });
      this.os.audit.append({ ts: Date.now(), runId: '-', tenant: this.os.tenant, principal: 'slack', type: 'slack.file.received', data: { name: f.name, bytes: got.data.length, mime: f.mimetype } });
    }
    return out;
  }

  /** Write the downloaded attachments into each freshly spawned session's agent folder. */
  private stageInto(sessions: string[], files: { name: string; data: Buffer }[]): void {
    if (!files.length) return;
    for (const sid of sessions) this.autos.stageInboundFiles(sid, files);
  }

  /**
   * The `/agentric <agent> <request>` slash command. Slack's slash-command interception is the reason
   * this exists: a leading `/` never reaches the events stream, so the `/support-ops …` syntax the help
   * text advertises is dead on arrival in a DM. One declared command restores it for every agent
   * without a per-agent Slack manifest entry.
   *
   * The ack is posted FIRST so its `ts` can become the thread root, then the spawned run is re-bound to
   * that thread — so the agent answers in a thread and follow-ups continue the conversation through the
   * ordinary thread path instead of stranding.
   */
  private async dispatchSlashCommand(envelope: any): Promise<void> {
    const p = envelope?.payload || {};
    const channel = String(p.channel_id || '');
    if (!channel) return;
    const userId = String(p.user_id || '');
    const { runAsMember, actorLabel } = await this.resolveActor(userId);
    // Slack strips the command itself: `/agentric support-ops fix X` arrives as text `support-ops fix X`.
    // Put the namespace back so `fireSlack` sees exactly what a Discord/Telegram user types: a helper
    // command (`/agentric tasks`) is answered there, anything else is stripped to `/support-ops fix X`.
    const body = String(p.text || '').trim();
    const text = `/agentric ${body}`;
    const token = this.os.settings.slackBotToken();
    const result = await this.autos.fireSlack(
      { eventType: 'slash_command', channel, threadTs: '', user: userId, actorLabel, text, raw: p },
      runAsMember,
    );
    this.os.audit.append({
      ts: Date.now(), runId: result.sessions[0] ?? '-', tenant: this.os.tenant,
      principal: runAsMember ? `member:${runAsMember}` : 'slack',
      type: 'trigger.slack', data: { eventType: 'slash_command', command: String(p.command || ''), channel, runAs: runAsMember ?? null, fired: result.fired },
    });
    const ack = result.fired > 0
      ? `<@${userId}> asked: ${body || '(nothing)'}\n${chatAck(result.agents)}`
      : (result.reply || 'Nothing to do.');
    const posted = await postMessage(token, channel, ack);
    if ('error' in posted) return;
    for (const sid of result.sessions) this.autos.rebindSlackThread(sid, channel, posted.ts);
  }

  /**
   * Native egress: post an agent's reply back to the Slack thread bound to its session. Called by the
   * server's `slack_reply` agent endpoint (session-secret verified upstream). The channel/thread come
   * from the `slack_threads` binding written at spawn — the agent never supplies a channel, so it can
   * only ever reply where it was triggered. Audited as `slack.reply`. Returns ok / a reason.
   */
  async reply(sessionId: string, text: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const row = this.os.db
      .prepare('SELECT channel, thread_ts FROM slack_threads WHERE session_id = ?')
      .get<{ channel: string; thread_ts: string }>(sessionId);
    if (!row) return { ok: false, error: 'no Slack thread bound to this session' };
    const body = (text || '').trim();
    if (!body) return { ok: false, error: 'empty reply' };
    const token = this.os.settings.slackBotToken();
    let res = await postMessage(token, row.channel, body, row.thread_ts || undefined);
    // Parity with sendToChannel: a public channel the bot isn't in returns `not_in_channel`; join once
    // and retry (a private channel's join fails, then explainSlackError guides the agent to get invited).
    if ('error' in res && res.error.startsWith('not_in_channel')) {
      await joinChannel(token, row.channel);
      res = await postMessage(token, row.channel, body, row.thread_ts || undefined);
    }
    if ('error' in res) {
      this.os.audit.append({ ts: Date.now(), runId: sessionId, tenant: this.os.tenant, principal: 'slack', type: 'slack.reply.failed', data: { channel: row.channel, error: res.error } });
      return { ok: false, error: explainSlackError(res.error, row.channel) };
    }
    // Remember the thread we just spoke in. When the run had no thread of its own (`thread_ts` blank)
    // this post STARTS one, and the reply a human writes under it must find its way back to this run —
    // the case `slack_threads` (one row per session) structurally cannot record.
    this.autos.noteSlackThread(sessionId, row.channel, row.thread_ts || res.ts);
    this.os.audit.append({ ts: Date.now(), runId: sessionId, tenant: this.os.tenant, principal: 'slack', type: 'slack.reply', data: { channel: row.channel, ts: res.ts, chars: body.length } });
    return { ok: true };
  }

  /**
   * Native egress: put (or take off) an emoji reaction on the message that STARTED this session's
   * thread — the human's original message, so the channel can see at a glance that it was picked up
   * (👀), is in progress (⏳) or is done (✅) without opening the thread. Called by the server's
   * `slack_react` agent endpoint (session-secret verified upstream). Like `reply`, the target comes from
   * the `slack_threads` binding (`thread_ts` is the thread root: `thread_ts ?? ts` at ingress), so an
   * agent can only ever mark the conversation it was triggered from. Audited `slack.react`.
   */
  async react(sessionId: string, emoji: string, remove = false): Promise<{ ok: true; name: string } | { ok: false; error: string }> {
    const row = this.os.db
      .prepare('SELECT channel, thread_ts FROM slack_threads WHERE session_id = ?')
      .get<{ channel: string; thread_ts: string }>(sessionId);
    if (!row) return { ok: false, error: 'no Slack thread bound to this session' };
    if (!row.thread_ts) return { ok: false, error: 'this session has no Slack message to react to' };
    const e = normalizeReaction(emoji);
    if (!e) return { ok: false, error: 'emoji is required (e.g. "white_check_mark", "eyes")' };
    if (!e.slack) return { ok: false, error: `Slack reactions take an emoji NAME, not "${emoji}" — e.g. "white_check_mark", "eyes", "x".` };
    const token = this.os.settings.slackBotToken();
    let res = await setReaction(token, row.channel, row.thread_ts, e.slack, remove);
    if ('error' in res && res.error.startsWith('not_in_channel')) {
      await joinChannel(token, row.channel);
      res = await setReaction(token, row.channel, row.thread_ts, e.slack, remove);
    }
    if ('error' in res) {
      this.os.audit.append({ ts: Date.now(), runId: sessionId, tenant: this.os.tenant, principal: 'slack', type: 'slack.react.failed', data: { channel: row.channel, ts: row.thread_ts, emoji: e.slack, remove, error: res.error } });
      return { ok: false, error: explainSlackError(res.error, row.channel) };
    }
    this.os.audit.append({ ts: Date.now(), runId: sessionId, tenant: this.os.tenant, principal: 'slack', type: 'slack.react', data: { channel: row.channel, ts: row.thread_ts, emoji: e.slack, remove } });
    return { ok: true, name: e.slack };
  }

  /**
   * Native egress: post to ANY channel by id (`C…`/`G…`) or by name (`general` / `#general`). Unlike
   * `reply` this is not bound to the triggering thread — it lets an agent proactively message a channel
   * (e.g. a cron automation posting a daily summary). Public channels the bot isn't in are auto-joined
   * on `not_in_channel` and the post retried once. Audited as `slack.send`. Returns ok / a reason.
   */
  async sendToChannel(sessionId: string, channelRef: string, text: string, threadTs?: string): Promise<{ ok: true; ts: string } | { ok: false; error: string }> {
    const token = this.os.settings.slackBotToken();
    if (!token) return { ok: false, error: 'slack not configured' };
    const body = (text || '').trim();
    if (!body) return { ok: false, error: 'empty message' };
    const ref = (channelRef || '').trim().replace(/^#/, '');
    if (!ref) return { ok: false, error: 'channel is required' };
    // Slack channel/group ids look like C/G/D + base32; anything else is treated as a channel name.
    let channel = ref;
    if (!/^[CGD][A-Z0-9]{6,}$/.test(ref)) {
      const found = await lookupChannelByName(token, ref);
      if ('error' in found) return this.sendFailed(sessionId, ref, `channel "${ref}" not found: ${found.error}`);
      channel = found.channel;
    }
    // `thread_ts` posts INSIDE an existing thread — the only way a run that opened a thread with an
    // earlier `slack_send` (and so has no `slack_reply`) can answer the human who replied under it.
    const thread = /^\d+\.\d+$/.test((threadTs || '').trim()) ? (threadTs as string).trim() : undefined;
    if (threadTs && !thread) return { ok: false, error: `thread_ts "${threadTs}" is not a Slack message ts (expected e.g. 1795665112.303709)` };
    let res = await postMessage(token, channel, body, thread);
    if ('error' in res && res.error === 'not_in_channel') {
      await joinChannel(token, channel); // best-effort; retry once whether or not the join reported ok
      res = await postMessage(token, channel, body, thread);
    }
    if ('error' in res) return this.sendFailed(sessionId, channel, res.error);
    // A proactive post opens a NEW thread. Bind it so a human replying under the daily report is talking
    // to the agent that wrote it, instead of being dropped as unaddressed channel chatter.
    this.autos.noteSlackThread(sessionId, channel, thread ?? res.ts);
    this.os.audit.append({ ts: Date.now(), runId: sessionId, tenant: this.os.tenant, principal: 'slack', type: 'slack.send', data: { channel, ts: res.ts, chars: body.length, ...(thread ? { thread } : {}) } });
    return { ok: true, ts: thread ?? res.ts };
  }

  private sendFailed(sessionId: string, channel: string, error: string): { ok: false; error: string } {
    this.os.audit.append({ ts: Date.now(), runId: sessionId, tenant: this.os.tenant, principal: 'slack', type: 'slack.send.failed', data: { channel, error } });
    return { ok: false, error: explainSlackError(error, channel) };
  }

  /**
   * Native egress: DM a person by their Slack user id (`U…`) or by email (resolved via
   * `users.lookupByEmail`). Opens the DM channel then posts. Lets an agent reach anyone in the
   * workspace, not just the triggering thread. Audited as `slack.dm`. Returns ok / a reason.
   */
  async dmMember(sessionId: string, to: string, text: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const token = this.os.settings.slackBotToken();
    if (!token) return { ok: false, error: 'slack not configured' };
    const body = (text || '').trim();
    if (!body) return { ok: false, error: 'empty message' };
    const ref = (to || '').trim();
    if (!ref) return { ok: false, error: 'recipient is required' };
    let userId = ref;
    if (ref.includes('@')) {
      const found = await lookupUserByEmail(token, ref);
      if ('error' in found) return this.dmFailed(sessionId, ref, `no Slack user for ${ref}: ${found.error}`);
      userId = found.user;
    }
    const ch = await openDmChannel(token, userId);
    if ('error' in ch) return this.dmFailed(sessionId, userId, ch.error);
    const res = await postMessage(token, ch.channel, body);
    if ('error' in res) return this.dmFailed(sessionId, userId, res.error);
    // An agent's own DM is about its run: a reply threaded under it goes back to that run.
    this.autos.noteDm('slack', res.ts, userId, { kind: 'session', sessionId });
    this.os.audit.append({ ts: Date.now(), runId: sessionId, tenant: this.os.tenant, principal: 'slack', type: 'slack.dm', data: { to: userId, ts: res.ts, chars: body.length } });
    return { ok: true };
  }

  private dmFailed(sessionId: string, to: string, error: string): { ok: false; error: string } {
    this.os.audit.append({ ts: Date.now(), runId: sessionId, tenant: this.os.tenant, principal: 'slack', type: 'slack.dm.failed', data: { to, error } });
    return { ok: false, error };
  }

  /** DM a Slack user (by their Slack user id) — best-effort, used for approval notifications.
   *  Returns ok / a reason; never throws. No-op when Slack isn't configured. */
  async dmUser(slackUserId: string, text: string, ref?: DmRef, threadTs?: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const token = this.os.settings.slackBotToken();
    if (!token || !slackUserId) return { ok: false, error: 'slack not configured' };
    const ch = await openDmChannel(token, slackUserId);
    if ('error' in ch) return { ok: false, error: ch.error };
    const res = await postMessage(token, ch.channel, text, threadTs);
    if ('error' in res) return { ok: false, error: res.error };
    // Remember what this DM was ABOUT (`ref`; a bare notice when the caller names nothing), so a reply
    // threaded under it reaches that exact thing — see the reply-target note in `dispatch`. A message
    // posted INTO a thread is never a thread root, so nothing can point at it: not recorded.
    if (!threadTs) this.autos.noteDm('slack', res.ts, slackUserId, ref);
    return { ok: true };
  }

  private async resolveEmail(userId: string): Promise<string> {
    const cached = this.emailCache.get(userId);
    if (cached !== undefined) return cached;
    const email = await lookupUserEmail(this.os.settings.slackBotToken(), userId);
    this.emailCache.set(userId, email);
    return email;
  }

  /**
   * Resolve a team member's Slack user id from their email (`users.lookupByEmail`) — the discovery half
   * of the identity-map auto-link. Both hits and misses are cached in-process, so an unlinked-and-absent
   * member is queried at most once per process, not on every notification. Returns null when Slack isn't
   * configured or the address isn't in the workspace. Best-effort; never throws.
   */
  async userIdForEmail(email: string): Promise<string | null> {
    const key = (email || '').trim().toLowerCase();
    if (!key) return null;
    const token = this.os.settings.slackBotToken();
    if (!token) return null;
    const cached = this.userByEmailCache.get(key);
    if (cached !== undefined) return cached;
    const found = await lookupUserByEmail(token, key);
    const uid = 'error' in found ? null : found.user;
    this.userByEmailCache.set(key, uid);
    return uid;
  }
}
