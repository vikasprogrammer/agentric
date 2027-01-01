// Overview: the company on one page. What needs me, are we going to hit the main goal, and what moves it: the goals
// directly under it, worst first, each with its running bets. Every number comes from the Goals and Bets planes, and
// the server decides how each one is moving (src/state/trend.ts); this file only puts it in words. The page itself
// stores only which goal is the main one.

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { ArrowRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { api, type Bet, type BetGap, type Goal, type GoalMetric, type GoalMetricStatus, type GoalForecast, type GoalReading, type GoalTrend, type OverviewData } from '@/lib/api'

const DAY = 86_400_000
export const LIVE_BET = new Set<Bet['state']>(['waiting', 'running', 'judging'])
const NEEDS_SHOWN = 3

export const fmt = (v: number, m: GoalMetric, digits = v % 1 ? 2 : 0) => {
  const unit = m.unit ?? ''
  const n = v.toLocaleString('en-US', { minimumFractionDigits: unit.startsWith('USD') ? digits : 0, maximumFractionDigits: digits })
  return unit.startsWith('USD') ? `$${n}` : unit.startsWith('%') ? `${n}%` : n
}
/** Whole numbers for big values, decimals for small ones: a 4.5-star rating must not read as 5. */
const round = (v: number, m: GoalMetric) => { const a = Math.abs(v), money = m.unit?.startsWith('USD'); return fmt(v, m, a === 0 || a >= (money ? 10 : 100) ? 0 : money ? 2 : a >= 10 ? 1 : 2) }
/** A difference. Between two percentages that is points, not percent. */
const diff = (v: number, m: GoalMetric) => (m.unit?.startsWith('%') ? `${round(Math.abs(v), { ...m, unit: '' })} points` : round(Math.abs(v), m))
/** The unit in words, for a number that stands alone in a sentence. */
const said = (v: number, m: GoalMetric) => { const u = m.unit ?? ''; return u && !u.startsWith('%') && !u.startsWith('USD') ? `${round(v, m)} ${u}` : round(v, m) }
const range = (a: number, b: number, m: GoalMetric) => (round(a, m) === round(b, m) ? `about ${round(a, m)}` : `between ${round(a, m)} and ${round(b, m)}`)
export const date = (ms: number, year = false) => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(year ? { year: 'numeric' } : {}) })

function Chart({ metric, readings, due, fc }: { metric: GoalMetric; readings: GoalReading[]; due: number; fc: GoalForecast | null }) {
  const pts = [...readings].sort((a, b) => a.at - b.at)
  const last = pts[pts.length - 1]
  const target = metric.target
  if (!last || target === undefined) return null
  const W = 700, H = 230, L = 50, R = 120, T = 20, B = 28
  const x0 = pts[0].at, top = Math.max(target, fc?.high ?? 0, ...pts.map((p) => p.value)) * 1.05
  const X = (t: number) => L + ((t - x0) / Math.max(1, due - x0)) * (W - L - R)
  const Y = (v: number) => T + (1 - v / top) * (H - T - B)
  const text = 'text-[12px] font-medium'
  const lx = X(last.at), ly = Y(last.value)
  // Keep the two end labels apart when the range lands close to the target.
  const mid = fc ? (Y(fc.low) + Y(fc.high)) / 2 : 0
  const fy = Math.abs(mid - Y(target)) < 18 ? Y(target) + (mid < Y(target) ? -18 : 18) : mid
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="hidden w-full sm:block" role="img"
         aria-label={`${metric.name} is ${fmt(last.value, metric)}. ${fc ? `At recent paces it reaches ${range(fc.low, fc.high, metric)} by ${date(due, true)}, ` : ''}against a goal of ${fmt(target, metric)}.`}>
      {[0, target / 2, target].map((v) => (
        <g key={v}><line x1={L} x2={W - R} y1={Y(v)} y2={Y(v)} className="stroke-border" /><text x={L - 6} y={Y(v) + 4} textAnchor="end" className="fill-muted-foreground text-[11px]">{round(v, metric)}</text></g>
      ))}
      <g className="fill-muted-foreground text-[11px]"><text x={L} y={H - 8}>{date(x0)}</text><text x={lx} y={H - 8} textAnchor="middle">{date(last.at)}</text><text x={W - R} y={H - 8} textAnchor="middle">{date(due, true)}</text></g>
      <path d={`M${lx} ${ly}L${X(due)} ${Y(target)}`} fill="none" className="stroke-amber-500" strokeWidth={1.5} strokeDasharray="5 4" />
      {fc && <path d={`M${lx} ${ly}L${X(due)} ${Y(fc.high)}L${X(due)} ${Y(fc.low)}Z`} className="fill-emerald-500/20 stroke-emerald-500" strokeWidth={1} strokeLinejoin="round" />}
      <path d={pts.map((p, i) => `${i ? 'L' : 'M'}${X(p.at)} ${Y(p.value)}`).join('')} fill="none" className="stroke-emerald-500" strokeWidth={2.5} strokeLinejoin="round" />
      {pts.map((p) => <circle key={p.id} cx={X(p.at)} cy={Y(p.value)} r={3} className="fill-emerald-500"><title>{`${date(p.at, true)}: ${fmt(p.value, metric)}`}</title></circle>)}
      <text x={W - R + 8} y={Y(target) + 4} className={`fill-foreground ${text}`}>Goal {fmt(target, metric)}</text>
      {fc && <text x={W - R + 8} y={fy + 4} className={`fill-emerald-700 dark:fill-emerald-400 ${text}`}>{round(fc.low, metric) === round(fc.high, metric) ? round(fc.low, metric) : `${round(fc.low, metric)} to ${round(fc.high, metric)}`}</text>}
    </svg>
  )
}

export const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`
const canLead = (g: Goal) => g.status === 'active' && g.metric?.target !== undefined && !!g.dueAt
export const GOOD = 'text-emerald-700 dark:text-emerald-400', BAD = 'text-red-700 dark:text-red-400', WARN = 'text-amber-700 dark:text-amber-400', QUIET = 'text-muted-foreground'

/** Where a number stands, in plain words. The server decides; this only names it. */
export function standing(st: GoalMetricStatus | undefined, t: GoalTrend | undefined): { text: string; tone: string } {
  if (!st?.latest) return { text: 'Not measured yet', tone: WARN }
  if (st.verdict === 'achieved') return { text: 'Target reached', tone: GOOD }
  if (st.verdict === 'unmeasured') return { text: `Last measured ${plural(st.staleDays ?? 0, 'day')} ago`, tone: WARN }
  switch (t?.standing) {
    case 'better': return { text: 'Getting better', tone: GOOD }
    case 'worse': return { text: 'Getting worse', tone: BAD }
    case 'slipping': return { text: 'Slipping lately', tone: BAD }
    case 'recovering': return { text: 'Worse overall, recovering lately', tone: WARN }
    case 'flat': return { text: 'Not moving', tone: WARN }
    default: return { text: 'Too early to tell', tone: QUIET }
  }
}

/** "Down 20.8 in 86 days, up 7.2 in the last 30". Both, because either alone can mislead. */
export function moves(t: GoalTrend | undefined, m: GoalMetric): string {
  if (!t?.changes.length) return ''
  const recent = t.changes[0], long = t.changes[t.changes.length - 1]
  const one = (c: { days: number; change: number }) => `${c.change < 0 ? 'down' : 'up'} ${diff(c.change, m)}`
  const s = long === recent ? `${one(recent)} in ${recent.days} days` : `${one(long)} in ${long.days} days, ${one(recent)} in the last ${recent.days}`
  return s[0].toUpperCase() + s.slice(1)
}

export function Section({ title, note, action, children }: { title: string; note?: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section>
      <div className="mb-2 flex items-end justify-between gap-3">
        <div><h2 className="text-sm font-semibold">{title}</h2>{note && <p className="text-xs text-muted-foreground">{note}</p>}</div>
        {action}
      </div>
      {children}
    </section>
  )
}
export const Empty = ({ children }: { children: ReactNode }) => <p className="rounded-xl border border-dashed p-4 text-sm text-muted-foreground">{children}</p>
export const Rows = ({ children }: { children: ReactNode }) => <Card className="py-0"><CardContent className="divide-y px-0">{children}</CardContent></Card>

function MainGoal({ goal, st, readings, fc }: { goal: Goal; st?: GoalMetricStatus; readings: GoalReading[]; fc: GoalForecast | null }) {
  const m = goal.metric!, target = m.target!, due = goal.dueAt!
  const latest = st?.latest
  const down = m.direction === 'down'
  const reached = st?.verdict === 'achieved'
  const pace = (v: number) => `${v < 0 ? 'down' : 'up'} ${diff(v, m)}`
  const recent = (a: number, b: number) => (diff(a, m) === diff(b, m) && a * b >= 0 ? pace(b)
    : a * b < 0 ? `between ${pace(a)} and ${pace(b)}` : `${a < 0 ? 'down' : 'up'} between ${diff(a < 0 ? b : a, m)} and ${diff(a < 0 ? a : b, m)}`)
  const need = latest ? ((target - latest.value) / ((due - latest.at) / DAY)) * 30 : 0
  // Judged on both ends of the range, so a wide range says "could go either way" instead of picking a side.
  const hits = fc ? [fc.low, fc.high].filter((v) => (down ? v <= target : v >= target)).length : 0
  return (
    <Card><CardContent className="grid items-center gap-x-8 gap-y-4 lg:grid-cols-[2fr_3fr]">
      <div>
        <a href={`#/goals/${goal.id}`} className="text-xs text-muted-foreground hover:underline">Main goal: {goal.title}</a>
        <h2 className="mt-1 text-xl font-semibold tracking-tight sm:text-2xl">{latest ? `${said(latest.value, m)} now, goal ${round(target, m)}` : 'Waiting for the first reading'}</h2>
        {reached ? <p className={`mt-1.5 text-sm font-medium ${GOOD}`}>Target reached.</p>
          : due < Date.now() ? <p className={`mt-1.5 text-sm font-medium ${WARN}`}>The goal date, {date(due, true)}, has passed.</p>
          : latest && st?.verdict === 'unmeasured' ? <p className={`mt-1.5 text-sm font-medium ${WARN}`}>Last measured {plural(st.staleDays ?? 0, 'day')} ago, so there is no forecast.</p>
          : latest && <>
            {fc && <p className={`mt-1.5 text-sm font-medium ${hits === 2 ? GOOD : hits ? WARN : BAD}`}>{hits === 2 ? 'On pace to reach the goal' : hits ? 'Could go either way' : 'Not on pace to reach the goal'}</p>}
            <p className="mt-1 max-w-prose text-sm text-muted-foreground">
              It needs to go {pace(need)} a month until {date(due, true)}. {fc
                ? `Recently it went ${recent(fc.paces[0] * 30, fc.paces[1] * 30)} a month, which would end ${range(fc.low, fc.high, m)}.`
                : 'A forecast appears once there are three readings covering at least four weeks.'}
            </p>
            {fc && <p className="mt-2 text-xs text-muted-foreground">The range uses the slowest and fastest pace over the last 30, 60 and 90 days.</p>}
          </>}
      </div>
      {latest && due > latest.at && <Chart metric={m} readings={readings} due={due} fc={fc} />}
    </CardContent></Card>
  )
}

type BoardBet = Bet & { tasks?: { total: number; done: number } }

function BetRows({ bets, metric: m }: { bets: BoardBet[]; metric?: GoalMetric }) {
  return (
    <ul className="divide-y border-t">
      {bets.map((b) => (
        <li key={b.id} className="flex flex-col gap-0.5 px-4 py-2 text-sm sm:flex-row sm:items-baseline sm:gap-4">
          <span className="min-w-0 flex-1">{b.title}</span>
          <span className="shrink-0 text-xs text-muted-foreground">{[
            m && b.expectedLift !== undefined && `about ${diff(b.expectedLift, { ...m, unit: b.unit ?? m.unit })}`,
            b.tasks?.total ? `${b.tasks.done} of ${plural(b.tasks.total, 'task')} done` : 'no tasks',
            b.state === 'judging' ? 'result in, being decided' : b.state === 'waiting' ? 'not started' : b.judgeAt ? `judged ${date(b.judgeAt)}` : 'running',
          ].filter(Boolean).join(' · ')}</span>
        </li>
      ))}
    </ul>
  )
}

type Look = (id: string) => { goal?: Goal; st?: GoalMetricStatus; trend?: GoalTrend; gap?: BetGap; bets: BoardBet[] }

/** One goal: its number, how it is moving and its running bets, then the goals below it that have bets of their own. */
function GoalBlock({ id, look, below = [] }: { id: string; look: Look; below?: string[] }) {
  const head = (gid: string, sub: boolean) => {
    const { goal, st, trend, gap, bets } = look(gid)
    const m = goal?.metric
    const s = !goal ? null : !m ? { text: sub ? '' : 'No number set, so nobody can say if it works', tone: WARN } : standing(st, trend)
    return (
      <a href={`#/goals/${gid}`} className={`block px-4 hover:bg-muted/50 ${sub ? 'border-t bg-muted/30 py-2' : 'py-3'}`}>
        <span className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
          <span className={sub ? 'text-xs font-semibold' : 'text-sm font-semibold'}>{m?.name ?? goal?.title ?? 'A goal that no longer exists'}</span>
          {m && st?.latest && <span className="text-sm tabular-nums">{fmt(st.latest.value, m)}{m.target !== undefined && <span className="text-muted-foreground"> of {fmt(m.target, m)}</span>}</span>}
          {s?.text && <span className={`text-xs font-medium ${s.tone}`}>{s.text}</span>}
        </span>
        {m && moves(trend, m) && <span className="mt-0.5 block text-xs text-muted-foreground">{moves(trend, m)}</span>}
        {m && gap?.reason === 'short' && bets.length > 0 && <span className={`mt-0.5 block text-xs font-medium ${WARN}`}>{bets.length === 1 ? 'Even if this bet works, it adds' : `Even if ${bets.length === 2 ? 'both' : `all ${bets.length}`} bets work, they add`} about {diff(gap.promised, m)} of the {diff(gap.missing, m)} still missing. {gap.proposed ? `${plural(gap.proposed, 'new bet')} ${gap.proposed === 1 ? 'waits' : 'wait'} for you.` : `This goal needs more or bigger bets.${gap.askedAt ? ` An agent was asked for some on ${date(gap.askedAt)}.` : ''}`}</span>}
        {!sub && !bets.length && !below.length && <span className="mt-0.5 block text-xs text-muted-foreground">No bets running.</span>}
      </a>
    )
  }
  const own = look(id)
  return (
    <Card className="py-0"><CardContent className="px-0">
      {head(id, false)}
      {own.bets.length > 0 && <BetRows bets={own.bets} metric={own.goal?.metric} />}
      {below.map((x) => <div key={x}>{head(x, true)}<BetRows bets={look(x).bets} metric={look(x).goal?.metric} /></div>)}
    </CardContent></Card>
  )
}

const selectCls = 'h-9 w-full min-w-0 rounded-md border bg-background px-2 text-sm'

function MainGoalDialog({ current, goals, onClose, onSaved }: { current: string | null; goals: Goal[]; onClose: () => void; onSaved: () => void }) {
  const [main, setMain] = useState(goals.some((g) => g.id === current) ? current! : '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const save = async () => {
    setBusy(true); setError('')
    try {
      const r = await api.saveOverview({ mainGoalId: main || null })
      if (r.error) return setError(r.error)
      onSaved()
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) } finally { setBusy(false) }
  }
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Main goal</DialogTitle>
          <DialogDescription>Overview shows this goal, the goals directly under it, and their bets.</DialogDescription>
        </DialogHeader>
        <label className="block text-sm font-medium">Main goal
          <select className={`${selectCls} mt-1 font-normal`} value={main} onChange={(e) => setMain(e.target.value)}>
            <option value="">No main goal</option>
            {goals.filter((g) => canLead(g) || g.id === main).map((g) => <option key={g.id} value={g.id}>{g.title}</option>)}
          </select>
          <span className="mt-1 block text-xs font-normal text-muted-foreground">Only active goals with a number, a target and a date can be the main goal.</span>
        </label>
        {error && <p role="alert" className="text-sm text-destructive">Could not save: {error}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button onClick={() => void save()} disabled={busy}>{busy ? 'Saving…' : 'Save'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export interface OverviewDecision { id: string; title: string; kind: string; agent: string }
interface Data { cfg: OverviewData; goals: Goal[]; metrics: Record<string, GoalMetricStatus>; bets: BoardBet[] }

export function CompanyOverview({ decisions, working, doneToday }: { decisions: OverviewDecision[]; working: number; doneToday: number }) {
  const [data, setData] = useState<Data | null>(null)
  const [error, setError] = useState('')
  const [editing, setEditing] = useState(false)
  const [allNeeds, setAllNeeds] = useState(false)
  const load = useCallback(async () => {
    try {
      const [cfg, g, b] = await Promise.all([api.overview(), api.goals(), api.bets()])
      if (cfg.error) throw new Error(cfg.error)
      setData({ cfg, goals: g.goals, metrics: g.metrics ?? {}, bets: b.bets })
      setError('')
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
  }, [])
  useEffect(() => { void load(); const t = setInterval(() => void load(), 60_000); return () => clearInterval(t) }, [load])

  if (!data) return error ? <Card><CardContent className="text-sm">Could not load the overview: {error}</CardContent></Card> : <p className="py-10 text-center text-sm text-muted-foreground">Loading…</p>
  const { cfg, metrics, bets } = data
  const { trends } = cfg
  const goals = data.goals.filter((g) => g.status !== 'draft')
  const byId = new Map(goals.map((g) => [g.id, g]))
  const chosen = cfg.mainGoalId ? byId.get(cfg.mainGoalId) : undefined
  const main = chosen && canLead(chosen) ? chosen : undefined

  /** The goal and everything under it. The set also stops a loop in the tree. */
  const branch = (id: string) => { const ids = new Set([id]); for (const x of ids) for (const g of goals) if (g.parentId === x) ids.add(g.id); return ids }
  const running = bets.filter((b) => LIVE_BET.has(b.state)).sort((a, b) => (a.judgeAt ?? Infinity) - (b.judgeAt ?? Infinity))
  const liveFor = (id: string) => { const ids = branch(id); return running.filter((b) => ids.has(b.goalId)).length }

  const look: Look = (id) => ({ goal: byId.get(id), st: metrics[id], trend: trends[id], gap: cfg.gaps[id], bets: running.filter((b) => b.goalId === id) })

  const WORSE = ['worse', 'slipping', 'recovering']
  const worse = goals.filter((g) => g.metric && WORSE.includes(trends[g.id]?.standing) && !['achieved', 'unmeasured'].includes(metrics[g.id]?.verdict))
    .sort((a, b) => WORSE.indexOf(trends[a.id].standing) - WORSE.indexOf(trends[b.id].standing))
  /** Worst first, then the goals that are holding. */
  const rank = (id: string) => { const i = worse.findIndex((g) => g.id === id); return i < 0 ? worse.length : i }
  const withBets = [...new Set(running.map((b) => b.goalId))].sort((a, b) => rank(a) - rank(b))
  const drivers = main ? goals.filter((g) => g.parentId === main.id && g.status === 'active').sort((a, b) => rank(a.id) - rank(b.id)) : []
  const inDrivers = new Set(drivers.flatMap((g) => [...branch(g.id)]))
  // Everything the main goal does not cover, so nothing going wrong is hidden by the choice of main goal.
  const alsoWorse = worse.filter((g) => g.id !== main?.id && !drivers.includes(g) && !(inDrivers.has(g.id) && withBets.includes(g.id)))
  const otherBets = withBets.filter((id) => !inDrivers.has(id))

  // A bet proposed under a proposed goal is decided with that goal, so it is counted once, on the goal's row.
  const proposed = bets.filter((b) => b.state === 'proposed')
  const by = (who: string) => (who.startsWith('agent:') ? who.slice(6) : '')
  const needs = [
    ...decisions.map((d) => ({ key: d.id, href: `#/inbox/${d.id}`, kind: d.kind, title: d.title, by: d.agent })),
    ...proposed.filter((b) => byId.get(b.goalId)?.status === 'active').map((b) => ({ key: b.id, href: `#/goals/${b.goalId}`, kind: 'Proposed bet', title: b.title, by: by(b.createdBy) })),
    ...data.goals.filter((g) => g.status === 'draft').map((g) => { const n = proposed.filter((b) => b.goalId === g.id).length; return { key: g.id, href: `#/goals/${g.id}`, kind: n ? `Proposed goal with ${plural(n, 'bet')}` : 'Proposed goal', title: g.title, by: by(g.createdBy) } }),
  ]
  const linkCls = 'shrink-0 text-xs font-medium text-primary hover:underline'

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      {error && <p role="alert" className="text-sm text-destructive">Could not refresh, so these numbers may be old: {error}</p>}

      <Section title={needs.length ? `What needs me? ${plural(needs.length, 'thing')}` : 'What needs me?'}
               action={needs.length > NEEDS_SHOWN && <button type="button" onClick={() => setAllNeeds((v) => !v)} className={linkCls}>{allNeeds ? 'Show fewer' : `Show all ${needs.length}`}</button>}>
        {!needs.length ? <Empty>Nothing is waiting for you.</Empty> : (
          <Rows>{(allNeeds ? needs : needs.slice(0, NEEDS_SHOWN)).map((x) => (
            <a key={x.key} href={x.href} className="flex items-center gap-3 px-4 py-2.5 hover:bg-muted/50">
              <span className="min-w-0 flex-1"><span className="line-clamp-2 text-sm font-medium">{x.title}</span><span className="block text-xs text-muted-foreground">{x.kind}{x.by ? `, from ${x.by}` : ''}</span></span>
              <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
            </a>
          ))}</Rows>
        )}
      </Section>

      <Section title="Are we going to hit the main goal?" action={chosen && <button type="button" onClick={() => setEditing(true)} className={linkCls}>Change goal</button>}>
        {main ? <MainGoal goal={main} st={metrics[main.id]} readings={cfg.readings} fc={cfg.forecast} /> : (
          <Card><CardContent>
            <h3 className="text-base font-semibold">{chosen ? (chosen.status === 'active' ? 'The main goal needs a number, a target and a date' : `The main goal is ${chosen.status}`) : 'What is the company trying to reach?'}</h3>
            <p className="mt-1 max-w-prose text-sm text-muted-foreground">{chosen ? <a href={`#/goals/${chosen.id}`} className="underline">{chosen.title}</a> : 'The main goal needs a number, a target and a date. This page then shows whether you are on pace to reach it.'}</p>
            {goals.some(canLead) ? <Button className="mt-3" onClick={() => setEditing(true)}>Choose the main goal</Button> : <Button className="mt-3" render={<a href="#/goals" />}>Open Goals</Button>}
          </CardContent></Card>
        )}
      </Section>

      {main && (
        <Section title="What moves it?" note={drivers.length ? 'The goals under the main goal, worst first, with the bets running on each.' : undefined}>
          {!drivers.length ? <Empty>No goals sit under the main goal yet. Open a goal from <a href="#/goals" className="underline">Goals</a> and set "Part of" to the main goal.</Empty>
            : <div className="space-y-3">{drivers.map((g) => { const ids = branch(g.id); return <GoalBlock key={g.id} id={g.id} look={look} below={withBets.filter((x) => x !== g.id && ids.has(x))} /> })}</div>}
        </Section>
      )}

      {alsoWorse.length > 0 && (
        <Section title={drivers.length ? 'What else is getting worse?' : 'What is getting worse?'}>
          <Rows>{alsoWorse.map((g) => { const s = standing(metrics[g.id], trends[g.id]), n = liveFor(g.id); return (
            <a key={g.id} href={`#/goals/${g.id}`} className="flex flex-col gap-0.5 px-4 py-2.5 hover:bg-muted/50 sm:flex-row sm:items-center sm:gap-4">
              <span className="min-w-0 flex-1"><span className="block text-sm font-medium">{g.metric!.name} <span className="tabular-nums">{fmt(trends[g.id].value, g.metric!)}</span></span>
                <span className="block text-xs text-muted-foreground">{moves(trends[g.id], g.metric!)}. {n ? plural(n, 'bet') : 'No bets'} running.</span></span>
              <span className={`shrink-0 text-xs font-medium ${s.tone}`}>{s.text}</span>
            </a>) })}</Rows>
        </Section>
      )}

      {(otherBets.length > 0 || !running.length) && (
        <Section title={drivers.length && running.length ? 'What else are we trying?' : 'What are we trying?'}>
          {!running.length ? <Empty>No bets are running, so nothing is being tested right now.</Empty>
            : <div className="space-y-3">{otherBets.map((id) => <GoalBlock key={id} id={id} look={look} />)}</div>}
        </Section>
      )}

      <a href="#/sessions" className="block border-t pt-3 text-xs text-muted-foreground hover:underline">{plural(working, 'session')} open, {doneToday} finished today</a>
      {editing && <MainGoalDialog current={cfg.mainGoalId} goals={goals} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); void load() }} />}
    </div>
  )
}
