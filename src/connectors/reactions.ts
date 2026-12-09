/**
 * Emoji naming for the chat reaction tools (`slack_react` / `discord_react`).
 *
 * The two platforms disagree on how to NAME an emoji: Slack's `reactions.add` takes a shortcode with
 * no colons (`white_check_mark`), Discord's reaction endpoint takes the unicode character itself (or
 * `name:id` for a server's custom emoji) and 400s on a shortcode. An agent will write whichever it
 * thinks of — `:white_check_mark:`, `✅`, `check` — so one small table maps the handful of status
 * emoji an agent actually uses between the two spellings. Anything outside it passes through
 * unchanged: on Slack that is a custom workspace emoji's name, on Discord a unicode emoji or `name:id`.
 */

/** Shortcode → unicode, for the status vocabulary an agent marks progress with. */
const TABLE: Record<string, string> = {
  white_check_mark: '✅',
  heavy_check_mark: '✔️',
  ballot_box_with_check: '☑️',
  eyes: '👀',
  x: '❌',
  hourglass_flowing_sand: '⏳',
  hourglass: '⌛',
  warning: '⚠️',
  mag: '🔍',
  rotating_light: '🚨',
  no_entry: '⛔',
  '+1': '👍',
  '-1': '👎',
  raised_hands: '🙌',
  tada: '🎉',
  question: '❓',
  construction: '🚧',
  repeat: '🔁',
  white_circle: '⚪',
  large_green_circle: '🟢',
  red_circle: '🔴',
};

/** Friendly words an agent reaches for that aren't real shortcodes. */
const ALIASES: Record<string, string> = {
  check: 'white_check_mark',
  done: 'white_check_mark',
  checkmark: 'white_check_mark',
  thumbsup: '+1',
  thumbsdown: '-1',
  looking: 'eyes',
  working: 'hourglass_flowing_sand',
  in_progress: 'hourglass_flowing_sand',
  failed: 'x',
  cross: 'x',
};

/** Variation selector U+FE0F — present on some emoji (✔️ ⚠️) and not others; ignored when comparing. */
const bare = (s: string) => s.replace(/️/g, '');

export interface ReactionEmoji {
  /** Slack `reactions.add` `name` — a shortcode with no colons. */
  slack: string;
  /** Discord reaction path segment (before URL-encoding) — a unicode emoji or `name:id`; '' when the
   *  input is a shortcode this table doesn't know (Discord can't resolve a shortcode by itself). */
  discord: string;
}

/** Normalize an agent-supplied emoji into both platforms' spellings. Returns null for empty input. */
export function normalizeReaction(input: unknown): ReactionEmoji | null {
  let s = String(input ?? '').trim();
  if (!s) return null;
  // `:white_check_mark:` → `white_check_mark`; a skin-tone suffix (`::skin-tone-2`) is left in place.
  if (s.startsWith(':') && s.endsWith(':') && s.length > 2) s = s.slice(1, -1);
  const lower = s.toLowerCase();
  const code = ALIASES[lower] ?? lower;
  if (TABLE[code]) return { slack: code, discord: TABLE[code] };
  // A unicode emoji we know → its shortcode for Slack.
  const hit = Object.entries(TABLE).find(([, u]) => bare(u) === bare(s));
  if (hit) return { slack: hit[0], discord: hit[1] };
  // Discord custom emoji `name:id` (or `<:name:id>` as pasted from a message) → pass through.
  const custom = /^<?a?:?([\w~-]+):(\d{5,})>?$/.exec(s);
  if (custom) return { slack: custom[1], discord: `${custom[1]}:${custom[2]}` };
  // A plain word is a Slack shortcode (possibly a custom workspace emoji); Discord can't use it.
  if (/^[\w+'-]+$/.test(s)) return { slack: lower, discord: '' };
  // Anything else is a literal emoji character — fine for Discord, unknown to Slack by name.
  return { slack: '', discord: s };
}
