/**
 * Reading a goal METRIC (and the date of a reading) off untrusted input: the one validator behind the
 * console form, `goal_propose({ metric })` and `goal_update({ metric })`.
 *
 * Every refusal names the FIELD. An agent that gets "invalid metric" retries blind; one that gets
 * "metric.target must be a number" fixes it in one go. Unknown keys are refused for the same reason: a
 * silently dropped `interval` would leave the agent believing it had set the cadence.
 */
import { GoalMetric } from '../types';

/** How far back a reading may be dated. Generous — a yearly metric legitimately has old windows — but
 *  bounded, because one absurd date becomes the `first` reading and poisons every movement figure after it. */
export const READING_BACKFILL_YEARS = 2;

/** Parse a reading's `at`: a `YYYY-MM-DD` date or epoch ms. Returns undefined when absent (= now), or a
 *  reason string the caller turns into a 400. A date-only string is anchored at 12:00 UTC rather than
 *  midnight so the reading renders on the day the agent named in every timezone either side of UTC.
 *  TODAY's date before noon is clamped to now: it names a day that has begun, not the future. */
export function readReadingAt(raw: unknown, now = Date.now()): number | undefined | 'bad' | 'future' | 'ancient' {
  if (raw === undefined || raw === null || raw === '') return undefined;
  let ms: number;
  if (typeof raw === 'number') {
    ms = raw;
  } else if (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.trim())) {
    const midnight = Date.parse(raw.trim() + 'T00:00:00Z');
    ms = midnight + 12 * 3_600_000;
    if (midnight <= now && ms > now) ms = now;
  } else if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    ms = Number(raw.trim());
  } else {
    return 'bad';
  }
  if (!Number.isFinite(ms)) return 'bad';
  if (ms > now) return 'future';
  if (ms < now - READING_BACKFILL_YEARS * 365 * 86_400_000) return 'ancient';
  return ms;
}

/** The metric fields a caller may set. `baselineBy` is absent on purpose: who reported the baseline is
 *  the server's to say. */
const FIELDS = ['name', 'unit', 'target', 'baseline', 'baselineAt', 'direction', 'everyDays', 'source'] as const;
type MetricField = (typeof FIELDS)[number];
export type MetricPatch = Partial<Pick<GoalMetric, MetricField>>;

export type MetricParse = { ok: true; metric: GoalMetric; patch: MetricPatch } | { ok: false; error: string };

/**
 * Validate `raw` laid over `current` (a correction may name only what changes) and return both the whole
 * resulting metric and the normalised PATCH: just the fields the caller spoke to. A stored proposal keeps
 * the patch, so approving it later cannot undo an edit a human made to some other field in between.
 *
 * Undated baselines: `dateBaseline` stamps today on a new baseline that came without a date (the agent
 * lanes, where the baseline becomes a reading). The console leaves it undated, which records no reading.
 */
export function parseGoalMetric(raw: unknown, current?: GoalMetric, opts: { dateBaseline?: boolean; now?: number } = {}): MetricParse {
  const fail = (error: string): MetricParse => ({ ok: false, error });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('metric must be an object, e.g. { "name": "organic clicks per day", "target": 100 }');
  const m = raw as Record<string, unknown>;
  const now = opts.now ?? Date.now();
  const unknown = Object.keys(m).find((k) => !(FIELDS as readonly string[]).includes(k));
  if (unknown) return fail(`metric.${unknown} is not a metric field (use ${FIELDS.join(', ')}${unknown === 'due' ? "; a deadline belongs on the goal itself, not on its metric" : ''})`);

  const patch: MetricPatch = {};
  const has = (k: MetricField) => m[k] !== undefined;
  for (const k of ['name', 'unit', 'source'] as const) {
    if (!has(k)) continue;
    if (m[k] !== null && typeof m[k] !== 'string') return fail(`metric.${k} must be text`);
    patch[k] = ((m[k] as string | null) ?? '').trim();
  }
  for (const k of ['target', 'baseline', 'everyDays'] as const) {
    if (!has(k)) continue;
    if (m[k] === null || m[k] === '') { patch[k] = undefined; continue; } // cleared
    // Numeric strings are accepted (models quote numbers); booleans and arrays, which Number() would
    // happily coerce, are not.
    const v = typeof m[k] === 'number' || typeof m[k] === 'string' ? Number(m[k]) : NaN;
    if (!Number.isFinite(v)) return fail(`metric.${k} must be a number (no units or % sign)`);
    if (k === 'everyDays' && v < 1) return fail('metric.everyDays must be 1 or more');
    patch[k] = k === 'everyDays' ? Math.round(v) : v;
  }
  if (has('direction')) {
    if (m.direction !== 'up' && m.direction !== 'down') return fail('metric.direction must be "up" or "down"');
    patch.direction = m.direction;
  }
  if (has('baselineAt')) {
    const at = readReadingAt(m.baselineAt, now);
    if (at === 'bad') return fail('metric.baselineAt must be a date (YYYY-MM-DD)');
    if (at === 'future') return fail('metric.baselineAt cannot be in the future');
    if (at === 'ancient') return fail(`metric.baselineAt is further back than ${READING_BACKFILL_YEARS} years`);
    patch.baselineAt = at;
  } else if ('baseline' in patch && patch.baseline !== current?.baseline) {
    // A new value cannot inherit the old one's date.
    patch.baselineAt = patch.baseline !== undefined && opts.dateBaseline ? now : undefined;
  }

  const merged = { ...current, ...patch };
  if (!merged.name) return fail('metric.name is required: say what is measured');
  if (merged.baselineAt !== undefined && merged.baseline === undefined) return fail('metric.baselineAt needs metric.baseline, the value on that date');
  const { target, baseline } = merged;
  // An unstated direction is read off the numbers rather than defaulted: a goal taking incidents from 40
  // to 10 judged as "up" would report itself achieved on day one.
  if (!merged.direction) merged.direction = target !== undefined && baseline !== undefined && target < baseline ? 'down' : 'up';
  if (target !== undefined && baseline !== undefined && target !== baseline && (target > baseline ? 'up' : 'down') !== merged.direction) {
    return fail(`metric.direction is "${merged.direction}" but the target (${target}) is ${target > baseline ? 'above' : 'below'} the baseline (${baseline})`);
  }
  return { ok: true, patch, metric: metricOf(merged as Partial<GoalMetric> & { name: string }) };
}

/** Fill the defaults of a loose metric. */
export function metricOf(m: Partial<GoalMetric> & { name: string }): GoalMetric {
  return {
    name: m.name.trim(),
    unit: m.unit?.trim() || undefined,
    target: Number.isFinite(m.target as number) ? m.target : undefined,
    baseline: Number.isFinite(m.baseline as number) ? m.baseline : undefined,
    baselineAt: Number.isFinite(m.baseline as number) && Number.isFinite(m.baselineAt as number) ? m.baselineAt : undefined,
    baselineBy: Number.isFinite(m.baseline as number) ? m.baselineBy : undefined,
    direction: m.direction === 'down' ? 'down' : 'up',
    everyDays: Number.isFinite(m.everyDays as number) && (m.everyDays as number) > 0 ? Math.round(m.everyDays as number) : DEFAULT_EVERY_DAYS,
    source: m.source?.trim() || undefined,
  };
}

/** Can numbers in these two units be compared? A missing unit is never a mismatch, and neither is spelling:
 *  "click / day" and "Clicks/day" are the same thing. Short units keep their "s", so ms is not m. */
export function sameUnit(a?: string | null, b?: string | null): boolean {
  const norm = (u: string) => u.toLowerCase().replace(/([a-z]{3,})s\b/g, '$1').replace(/\s+/g, '');
  return !a?.trim() || !b?.trim() || norm(a) === norm(b);
}

/** How often a reading is expected when the metric doesn't say. */
export const DEFAULT_EVERY_DAYS = 14;

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const LABEL: Record<MetricField, string> = {
  name: 'name', unit: 'unit', target: 'target', baseline: 'baseline', baselineAt: 'baseline date',
  direction: 'direction', everyDays: 'measured every (days)', source: 'source',
};

/** One line a human can approve on: what is measured, from where to where, how often, off what. */
export function describeMetric(m: GoalMetric): string {
  const unit = m.unit ? ` ${m.unit}` : '';
  return [
    m.name,
    m.baseline !== undefined ? `baseline ${m.baseline}${m.baselineAt ? ` on ${day(m.baselineAt)}` : ''}` : 'no baseline',
    m.target !== undefined ? `target ${m.target}${unit}` : `no target${m.unit ? ` (in ${m.unit})` : ''}`,
    m.direction === 'down' ? 'lower is better' : 'higher is better',
    `measured every ${m.everyDays} days`,
    ...(m.source ? [`source: ${m.source}`] : []),
  ].join(' · ');
}

/** What differs between two metric definitions, "field old → new". Empty when nothing does. */
export function metricChanges(from: GoalMetric | undefined, to: GoalMetric): string[] {
  const show = (k: MetricField, m?: GoalMetric) => {
    const v = m?.[k];
    return v === undefined ? 'not set' : k === 'baselineAt' ? day(v as number) : String(v);
  };
  return FIELDS.filter((k) => from?.[k] !== to[k]).map((k) => `${LABEL[k]} ${show(k, from)} → ${show(k, to)}`);
}
