/**
 * How a measured number is moving, in a form that is honest about uneven readings.
 *
 * Agents post some numbers daily and others monthly, often switching part-way. A line fitted through the raw
 * points lets a burst of daily readings outweigh the months before it, and jumps when an old point leaves the
 * window. So the history is read as a continuous line between readings, and the change is taken over the last
 * 30, 60 and 90 days. Those windows slide smoothly, and the spread between their paces IS the uncertainty.
 */
import type { GoalMetric, GoalReading } from '../types';

const DAY = 86_400_000;
const WINDOWS = [30, 60, 90];
/** Under four weeks of history, a pace is noise. */
const MIN_SPAN_DAYS = 28;
const MIN_READINGS = 3;
/** A move under 5% of the number is not a move. */
const BAND = 0.05;

export interface TrendChange { days: number; change: number }
export type Standing = 'early' | 'flat' | 'better' | 'worse' | 'slipping' | 'recovering';
export interface Trend { value: number; at: number; changes: TrendChange[]; standing: Standing }
export interface Forecast { low: number; high: number; paces: number[] }

/** The readings as one continuous line: its points, oldest first, and the value at any moment along it. */
function line(readings: GoalReading[]): { pts: GoalReading[]; valueAt: (t: number) => number } {
  // One value per moment; the last one written wins, because a correction is a second reading.
  const byAt = new Map<number, GoalReading>();
  for (const r of [...readings].sort((a, b) => a.createdAt - b.createdAt)) if (Number.isFinite(r.value)) byAt.set(r.at, r);
  const pts = [...byAt.values()].sort((a, b) => a.at - b.at);
  const valueAt = (t: number): number => {
    const i = pts.findIndex((p) => p.at >= t);
    if (i <= 0) return pts[0].value;
    const a = pts[i - 1], b = pts[i];
    return a.value + ((b.value - a.value) * (t - a.at)) / (b.at - a.at);
  };
  return { pts, valueAt };
}

/** The change over the last `days`, or over the whole history when it is shorter than that. */
export function recentChange(readings: GoalReading[], days = WINDOWS[0]): TrendChange | undefined {
  const { pts, valueAt } = line(readings);
  const last = pts[pts.length - 1];
  if (!last) return undefined;
  const over = Math.min(days, (last.at - pts[0].at) / DAY);
  return { days: Math.round(over), change: last.value - valueAt(last.at - over * DAY) };
}

export function trend(readings: GoalReading[], direction: GoalMetric['direction']): Trend | undefined {
  const { pts, valueAt } = line(readings);
  const last = pts[pts.length - 1];
  if (!last) return undefined;
  const span = (last.at - pts[0].at) / DAY;
  const base = { value: last.value, at: last.at };
  if (pts.length < MIN_READINGS || span < MIN_SPAN_DAYS) return { ...base, changes: [], standing: 'early' };

  const windows = WINDOWS.filter((d) => span >= d);
  // Include the whole history when it is meaningfully longer than the last full window but short of 90 days.
  if (span < 90 && (!windows.length || span - windows[windows.length - 1] >= 7)) windows.push(span);
  const changes = windows.map((d) => ({ days: Math.round(d), change: last.value - valueAt(last.at - d * DAY) }));

  const sense = (c: TrendChange): number => {
    const scale = Math.max(Math.abs(last.value), Math.abs(last.value - c.change)) || 1;
    if (Math.abs(c.change) < scale * BAND) return 0;
    return Math.sign(c.change) * (direction === 'down' ? -1 : 1);
  };
  const recent = sense(changes[0]), long = sense(changes[changes.length - 1]);
  const standing: Standing = long < 0 ? (recent > 0 ? 'recovering' : 'worse') : recent < 0 ? 'slipping' : long > 0 || recent > 0 ? 'better' : 'flat';
  return { ...base, changes, standing };
}

/** Where the number lands if it keeps its slowest or its fastest recent pace. A range, never a point. */
export function forecast(t: Trend | undefined, due: number): Forecast | null {
  if (!t?.changes.length || due <= t.at) return null;
  const paces = t.changes.map((c) => c.change / c.days); // per day
  const ends = paces.map((p) => Math.max(0, t.value + (p * (due - t.at)) / DAY));
  return { low: Math.min(...ends), high: Math.max(...ends), paces: [Math.min(...paces), Math.max(...paces)] };
}
