/**
 * Chat continuity — does a plain chat message CONTINUE the conversation it lands in, or start a new one?
 *
 * Before this module nothing decided that on a real signal. A Slack/Discord DM continued the newest run
 * that had pinged the sender in the last 24h, counted from the NOTIFICATION rather than from the last
 * exchange, and whether or not that run had finished; a Telegram chat continued its last run forever.
 * So "thanks — separately, can you look at X" typed the next morning landed in yesterday's finished run.
 *
 * The rule is three facts and three thresholds, and it is deliberately arithmetic — no model call:
 *
 *   - the run is mid-turn                         → continue, silently
 *   - quiet for under `silentMin`                 → continue, silently (this is just a conversation)
 *   - the run reported done AND quiet ≥ `doneFreshHours` → start fresh
 *   - quiet ≥ `freshHours`                        → start fresh
 *   - otherwise (the ambiguous middle)            → continue, and SAY SO
 *
 * In the middle band we act first and put the escape in the ack ("Reply `new` to start fresh instead")
 * rather than asking and waiting: asking costs a round trip on every ambiguous message, and the wrong
 * guess is cheap to undo. A fresh start likewise offers `continue`. Both offers expire ({@link OFFER_TTL_MS}).
 *
 * What never reaches this rule: a reply that POINTS AT a message (Discord's reply arrow, a Slack thread
 * under a notification, Telegram's Reply — see `TerminalManager.dmReplyTarget`) and a Slack/Discord
 * channel thread. Both are the human naming the conversation; there is nothing to guess.
 */

export interface ChatContinuityConfig {
  /** Off → every lane behaves exactly as it did before the rule existed. */
  enabled: boolean;
  /** Under this much quiet a message is simply the next line of the conversation. */
  silentMin: number;
  /** Past this much quiet the conversation is over, whatever state the run is in. */
  freshHours: number;
  /** Past this much quiet a run that REPORTED DONE is over — sooner than one left mid-flight. */
  doneFreshHours: number;
}

export const CHAT_CONTINUITY_DEFAULTS: ChatContinuityConfig = { enabled: true, silentMin: 30, freshHours: 24, doneFreshHours: 4 };

/** How long a "reply `new`" / "reply `continue`" offer stays live. Past it the word is just a word. */
export const OFFER_TTL_MS = 60 * 60_000;

export type ContinuityVerdict = 'continue' | 'nudge' | 'fresh';

/** Clamp a stored/posted config to sane bounds. `freshHours` can never undercut the silent band. */
export function sanitizeChatContinuity(raw: Partial<ChatContinuityConfig> | undefined): ChatContinuityConfig {
  const d = CHAT_CONTINUITY_DEFAULTS;
  const num = (v: unknown, def: number, lo: number, hi: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def;
  };
  const silentMin = num(raw?.silentMin, d.silentMin, 0, 24 * 60);
  const floor = silentMin / 60;
  return {
    enabled: raw?.enabled === undefined ? d.enabled : !!raw.enabled,
    silentMin,
    freshHours: Math.max(floor, num(raw?.freshHours, d.freshHours, 0, 24 * 30)),
    doneFreshHours: Math.max(floor, num(raw?.doneFreshHours, d.doneFreshHours, 0, 24 * 30)),
  };
}

export function continuityVerdict(
  facts: { working: boolean; done: boolean; quietMs: number },
  cfg: ChatContinuityConfig = CHAT_CONTINUITY_DEFAULTS,
): ContinuityVerdict {
  if (!cfg.enabled) return 'continue';
  if (facts.working) return 'continue';
  if (facts.quietMs < cfg.silentMin * 60_000) return 'continue';
  if (facts.done && facts.quietMs >= cfg.doneFreshHours * 3600_000) return 'fresh';
  if (facts.quietMs >= cfg.freshHours * 3600_000) return 'fresh';
  return 'nudge';
}

/** `new` / `continue` as a whole message (an optional leading slash, any case, trailing punctuation). */
export function parseContinuityCommand(text: string): 'new' | 'continue' | null {
  const t = (text || '').trim().toLowerCase().replace(/[.!]+$/, '');
  if (/^\/?(new|new chat|start fresh|fresh)$/.test(t)) return 'new';
  if (/^\/?(continue|resume)$/.test(t)) return 'continue';
  return null;
}

/** "45 min" / "3h" / "2 days" — for a sentence, not a timestamp. */
export function quietLabel(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${Math.max(1, min)} min`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)} days`;
}

type Platform = 'slack' | 'discord' | 'telegram';
const BOLD: Record<Platform, string> = { slack: '*', discord: '**', telegram: '' };
const ITALIC: Record<Platform, string> = { slack: '_', discord: '*', telegram: '' };
const word = (p: Platform, w: string) => (p === 'telegram' ? `"${w}"` : `\`${w}\``);
const about = (p: Platform, title: string) => {
  const t = (title || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return t ? `${ITALIC[p]}${t}${ITALIC[p]}` : '';
};

/** What a fresh start is told about the conversation it replaces — and what it must NOT assume. */
export function freshPreface(prev: { sessionId: string; title: string; summary?: string; quietMs: number; done: boolean }): string {
  return `This is a NEW conversation. The previous one in this chat (${prev.sessionId}: "${(prev.title || '').slice(0, 120)}") ` +
    `${prev.done ? 'finished' : 'went quiet'} ${quietLabel(prev.quietMs)} ago` +
    (prev.summary ? ` — it ended with: ${prev.summary.replace(/\s+/g, ' ').slice(0, 400)}` : '') +
    `. Do not assume its context carries over; open it with \`session_open\` only if this request clearly refers to it.\n\n`;
}

export function nudgeNotice(p: Platform, agent: string, title: string, quietMs: number): string {
  const a = about(p, title);
  return `↪️ Continuing with ${BOLD[p]}${agent}${BOLD[p]}${a ? ` on ${a}` : ''} (quiet for ${quietLabel(quietMs)}). Reply ${word(p, 'new')} to start fresh instead.`;
}

export function freshNotice(p: Platform, agent: string, prev?: { title: string; quietMs: number; done: boolean }): string {
  const head = `🆕 Started fresh with ${BOLD[p]}${agent}${BOLD[p]}`;
  if (!prev) return `${head}.`;
  const a = about(p, prev.title);
  return `${head} — the last conversation${a ? ` (${a})` : ''} ${prev.done ? 'finished' : 'went quiet'} ${quietLabel(prev.quietMs)} ago. Reply ${word(p, 'continue')} to pick that one back up.`;
}

export function backNotice(p: Platform, agent: string, title: string): string {
  const a = about(p, title);
  return `↪️ Back with ${BOLD[p]}${agent}${BOLD[p]}${a ? ` on ${a}` : ''} — your message was sent there.`;
}
