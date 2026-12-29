/**
 * When a usage limit ends, read from the CLI's own banner. The shapes seen on live boxes:
 *   "You've hit your weekly limit · resets Dec 31, 4am (UTC)"   (more than a day away: dated)
 *   "You've hit your 5-hour limit · resets 11:10am (UTC)"       (the next time that clock time comes round)
 * `Date.parse` reads neither ("4am" is not a time to it), so every park used to fall back to one hour, and a
 * weekly-limited account was handed back to a run every hour for days just to be refused again.
 */
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAY = 86_400_000;
/** No plan window is longer than a week, so a reset further out than this was misread. */
const MAX_AHEAD_MS = 8 * DAY;
/** The banner rounds the time; a reset this far behind it is still that reset, not tomorrow's. */
const ROUNDING_MS = 10 * 60_000;

/** Calendar date and wall clock of `ms` in `zone` (undefined = this machine's), as if it were UTC. */
function wallAsUtc(ms: number, zone?: string): number {
  const p: Record<string, number> = {};
  for (const { type, value } of new Intl.DateTimeFormat('en-US', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(ms)) p[type] = Number(value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}

/** Epoch ms of a wall-clock time in `zone`. Second pass settles a time next to a DST change. */
function fromWall(wall: number, zone?: string): number {
  let t = wall;
  for (let i = 0; i < 2; i++) t = wall - (wallAsUtc(t, zone) - t);
  return t;
}

/** Epoch ms the limit in `text` resets at, or null when the text doesn't say. `at` is when the banner was
 *  written: "resets 10am" means the first 10am after THAT, which may already be past by the time we read it. */
export function parseLimitReset(text: string, at: number): number | null {
  // A per-model cap leaves the account usable for every other model, so don't take it out for days.
  if (/\bhit your (?:\w+ )?(?:opus|sonnet|haiku|fable)\b/i.test(text)) return null;
  const m = /\bresets?\s+(?:at\s+|on\s+)?(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,|\s+at)?\s+)?(\d{1,2})(?::(\d{2}))?\s*([ap])m\b(?:\s*\(([^)]+)\))?/i.exec(text);
  if (!m) return null;
  const hour = Number(m[3]), minute = Number(m[4] ?? 0);
  if (hour < 1 || hour > 12 || minute > 59) return null;
  const clock = ((hour % 12) + (m[5].toLowerCase() === 'p' ? 12 : 0)) * 3_600_000 + minute * 60_000;
  const zone = m[6]?.trim();
  let today: number;
  try { today = Math.floor(wallAsUtc(at, zone) / DAY) * DAY; } catch { return null; } // a zone we don't know
  let days: number[];
  if (m[1]) {
    const month = MONTHS.indexOf(m[1].toLowerCase());
    if (month < 0) return null;
    const year = new Date(today).getUTCFullYear();
    days = [year, year + 1].map((y) => Date.UTC(y, month, Number(m[2]))); // no year is printed: Dec 30 → "Jan 2"
  } else {
    days = [today - DAY, today, today + DAY];
  }
  const t = days.map((d) => fromWall(d + clock, zone)).find((x) => x >= at - ROUNDING_MS);
  return t !== undefined && t - at <= MAX_AHEAD_MS ? t : null;
}
