// The live half of the company view: one goal with a number, the driver goals under it, and the work under
// those. Read-only. Everything here comes from the Goals and Bets planes, so nothing is hard-coded; the
// only new arithmetic is the straight-line forecast.

import { useEffect, useState } from 'react'
import { ArrowDown, ArrowRight, ArrowUp } from 'lucide-react'
import { Card, CardContent } from '@/components/ui/card'
import { api, type Bet, type Goal, type GoalMetric, type GoalMetricStatus, type GoalReading } from '@/lib/api'

const DAY = 86_400_000
const WINDOW_DAYS = 90
const LIVE_BET = new Set<Bet['state']>(['waiting', 'running', 'judging'])

export interface Forecast { value: number; perDay: number; days: number; readings: number }

/** Least-squares slope over the last 90 days, projected from the latest reading. Null when the readings
 *  don't cover a month: a trend drawn from a few days would be noise presented as a prediction. */
export function forecast(readings: GoalReading[], due: number): Forecast | null {
  const all = readings.filter((r) => Number.isFinite(r.value)).sort((a, b) => a.at - b.at)
  const last = all[all.length - 1]
  if (!last || due <= last.at) return null
  const pts = all.filter((r) => r.at >= last.at - WINDOW_DAYS * DAY)
  const days = (last.at - pts[0].at) / DAY
  if (pts.length < 3 || days < 28) return null
  const mx = pts.reduce((s, p) => s + p.at, 0) / pts.length
  const my = pts.reduce((s, p) => s + p.value, 0) / pts.length
  const den = pts.reduce((s, p) => s + (p.at - mx) ** 2, 0)
  const perMs = pts.reduce((s, p) => s + (p.at - mx) * (p.value - my), 0) / den
  return { value: Math.max(0, last.value + perMs * (due - last.at)), perDay: perMs * DAY, days: Math.round(days), readings: pts.length }
}

const fmt = (v: number, m: GoalMetric, digits = v % 1 ? 2 : 0) => {
  const n = v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
  const unit = m.unit ?? ''
  return unit.startsWith('USD') ? `$${n}` : unit === '%' ? `${n}%` : n
}
const date = (ms: number, year = false) => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(year ? { year: 'numeric' } : {}) })

function Chart({ metric, readings, due, fc }: { metric: GoalMetric; readings: GoalReading[]; due: number; fc: Forecast | null }) {
  const pts = [...readings].sort((a, b) => a.at - b.at)
  const last = pts[pts.length - 1]
  const target = metric.target
  if (!last || target === undefined) return null
  const W = 700, H = 230, L = 50, R = 120, T = 20, B = 28
  const x0 = pts[0].at, top = Math.max(target, fc?.value ?? 0, ...pts.map((p) => p.value)) * 1.05
  const X = (t: number) => L + ((t - x0) / Math.max(1, due - x0)) * (W - L - R)
  const Y = (v: number) => T + (1 - v / top) * (H - T - B)
  const text = 'text-[12px] font-medium'
  // Keep the two end labels apart when the forecast lands close to the target.
  const fy = fc ? (Math.abs(Y(fc.value) - Y(target)) < 16 ? Y(target) + (fc.value > target ? -16 : 16) : Y(fc.value)) : 0
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="mt-3 w-full" role="img"
         aria-label={`${metric.name} is ${fmt(last.value, metric)}. ${fc ? `At the recent pace it reaches ${fmt(fc.value, metric, 0)} by ${date(due, true)}, ` : ''}against a goal of ${fmt(target, metric)}.`}>
      {[0, target / 2, target].map((v) => (
        <g key={v}><line x1={L} x2={W - R} y1={Y(v)} y2={Y(v)} className="stroke-border" /><text x={L - 6} y={Y(v) + 4} textAnchor="end" className="fill-muted-foreground text-[11px]">{fmt(v, metric, 0)}</text></g>
      ))}
      <g className="fill-muted-foreground text-[11px]"><text x={L} y={H - 8}>{date(x0)}</text><text x={X(last.at)} y={H - 8} textAnchor="middle">{date(last.at)}</text><text x={W - R} y={H - 8} textAnchor="middle">{date(due, true)}</text></g>
      <path d={`M${X(last.at)} ${Y(last.value)}L${X(due)} ${Y(target)}`} fill="none" className="stroke-amber-500" strokeWidth={1.5} strokeDasharray="5 4" />
      {fc && <path d={`M${X(last.at)} ${Y(last.value)}L${X(due)} ${Y(fc.value)}`} fill="none" className="stroke-emerald-500" strokeWidth={2} strokeDasharray="7 5" />}
      <path d={pts.map((p, i) => `${i ? 'L' : 'M'}${X(p.at)} ${Y(p.value)}`).join('')} fill="none" className="stroke-emerald-500" strokeWidth={2.5} strokeLinejoin="round" />
      {pts.map((p) => <circle key={p.id} cx={X(p.at)} cy={Y(p.value)} r={3} className="fill-emerald-500"><title>{`${date(p.at, true)}: ${fmt(p.value, metric)}`}</title></circle>)}
      <text x={W - R + 8} y={Y(target) + 4} className={`fill-foreground ${text}`}>Goal {fmt(target, metric)}</text>
      {fc && <text x={W - R + 8} y={fy + 4} className={`fill-emerald-700 dark:fill-emerald-400 ${text}`}>Forecast {fmt(fc.value, metric, 0)}</text>}
    </svg>
  )
}

function Change({ st }: { st: GoalMetricStatus }) {
  if (!st.latest || !st.first || st.readings < 2 || !st.moved) return <span className="text-xs text-muted-foreground">{st.latest ? 'No change recorded yet' : 'Not measured yet'}</span>
  const good = st.metric.direction === 'down' ? st.moved < 0 : st.moved > 0
  const Icon = st.moved > 0 ? ArrowUp : ArrowDown
  return <span className={`inline-flex items-center gap-1 text-xs font-medium ${good ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-700 dark:text-red-400'}`}><Icon className="h-3 w-3" aria-hidden />{fmt(Math.abs(st.moved), st.metric)} since {date(st.first.at)}</span>
}

interface Data { root?: Goal; readings: GoalReading[]; goals: Goal[]; metrics: Record<string, GoalMetricStatus>; bets: Bet[] }

export function CompanyLive() {
  const [data, setData] = useState<Data | null>(null)
  const [error, setError] = useState('')
  const [pick, setPick] = useState('')
  useEffect(() => {
    let on = true
    void (async () => {
      try {
        const [g, b] = await Promise.all([api.goals(), api.bets()])
        const goals = g.goals.filter((x) => x.status === 'active')
        const metrics = g.metrics ?? {}
        // The company goal: a top-level goal with a target, a date and measured goals under it. Most drivers wins.
        const drivers = (id: string) => goals.filter((x) => x.parentId === id && x.metric).length
        const root = goals.filter((x) => !x.parentId && x.metric?.target !== undefined && x.dueAt && drivers(x.id)).sort((x, y) => drivers(y.id) - drivers(x.id))[0]
        const detail = root ? await api.goal(root.id) : undefined
        if (detail?.error) throw new Error(detail.error)
        if (on) setData({ root, readings: detail?.readings ?? [], goals, metrics, bets: b.bets })
      } catch (e) { if (on) setError(e instanceof Error ? e.message : String(e)) }
    })()
    return () => { on = false }
  }, [])

  if (error) return <Card><CardContent className="text-sm">Could not load the company goal: {error}</CardContent></Card>
  if (!data) return <p className="py-10 text-center text-sm text-muted-foreground">Loading…</p>
  const { root, readings, goals, metrics, bets } = data
  if (!root?.metric || root.metric.target === undefined || !root.dueAt) {
    return <Card><CardContent className="text-sm"><div className="font-medium">No company goal yet</div><p className="mt-1 text-muted-foreground">Create a goal with a number, a target and a date, then put at least one measured goal under it.</p><a href="#/goals" className="mt-2 inline-block text-primary underline">Open Goals</a></CardContent></Card>
  }

  const m = root.metric, target = root.metric.target, due = root.dueAt
  const latest = metrics[root.id]?.latest
  const fc = forecast(readings, due)
  const sign = m.direction === 'down' ? -1 : 1
  const gap = fc ? (target - fc.value) * sign : 0
  const daysLeft = latest ? (due - latest.at) / DAY : 0
  const kids = (id: string) => goals.filter((g) => g.parentId === id)
  const drivers = kids(root.id).filter((g) => g.metric)
  const cur = drivers.find((d) => d.id === pick) ?? drivers[0]
  const work = kids(cur.id)
  const betsOf = (ids: string[]) => bets.filter((b) => ids.includes(b.goalId) && LIVE_BET.has(b.state))
  const outside = goals.filter((g) => !g.parentId && g.id !== root.id)

  return (
    <div className="space-y-4">
      <Card><CardContent>
        <a href={`#/goals/${root.id}`} className="text-xs text-muted-foreground hover:underline">{root.title}</a>
        <h2 className="mt-1 text-2xl font-semibold tracking-tight">
          {!latest ? 'Waiting for the first reading' : !fc ? `${fmt(latest.value, m)} now, goal ${fmt(target, m)}`
            : gap > 0 ? `Heading for about ${fmt(fc.value, m, 0)}, which misses the goal by ${fmt(gap, m, 0)}` : `Heading for about ${fmt(fc.value, m, 0)}, which meets the goal`}
        </h2>
        <p className="mt-1.5 max-w-prose text-sm text-muted-foreground">
          {fc && latest ? `${m.name} was ${fmt(latest.value, m)} on ${date(latest.at)}. It has moved ${fc.perDay < 0 ? '-' : ''}${fmt(Math.abs(fc.perDay * 30), m, 0)} a month over the last ${fc.days} days; the goal needs ${fmt(Math.abs((target - latest.value) / daysLeft * 30), m, 0)} a month.`
            : 'A forecast appears once there are three readings covering at least four weeks.'}
        </p>
        <Chart metric={m} readings={readings} due={due} fc={fc} />
        {fc && <p className="mt-2 text-xs text-muted-foreground">The forecast is a straight line through {fc.readings} readings, so treat it as a direction, not a prediction.</p>}
      </CardContent></Card>

      <div className="grid items-start gap-4 lg:grid-cols-2">
        <Card><CardContent>
          <h2 className="text-sm font-semibold">Numbers that drive it</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">Pick a number to see the work behind it.</p>
          <div className="mt-3 space-y-1">
            {drivers.map((d) => {
              const st = metrics[d.id], under = kids(d.id)
              const live = betsOf([d.id, ...under.map((g) => g.id)]).length
              return (
                <button key={d.id} type="button" aria-pressed={cur.id === d.id} onClick={() => setPick(d.id)} className={`flex w-full items-center gap-3 rounded-md px-3 py-2.5 text-left ${cur.id === d.id ? 'bg-muted' : 'hover:bg-muted/50'}`}>
                  <span className="min-w-0 flex-1"><span className="block text-sm font-medium">{d.metric!.name}</span><span className="block text-xs text-muted-foreground">{under.length} goal{under.length === 1 ? '' : 's'}, {live} live bet{live === 1 ? '' : 's'}</span></span>
                  <span className="text-right"><span className="block text-sm font-semibold tabular-nums">{st?.latest ? fmt(st.latest.value, d.metric!) : '–'}{d.metric!.target !== undefined && <span className="font-normal text-muted-foreground"> of {fmt(d.metric!.target, d.metric!)}</span>}</span>{st && <Change st={st} />}</span>
                </button>
              )
            })}
          </div>
        </CardContent></Card>

        <Card><CardContent>
          <h2 className="text-sm font-semibold">Work on {cur.metric!.name.toLowerCase().replace('mrr', 'MRR')}</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">Goals linked to this number, with their live bets.</p>
          {!work.length && !betsOf([cur.id]).length && <p className="mt-3 rounded-md border border-dashed p-3 text-sm text-muted-foreground">Nothing is working on this number yet.</p>}
          <div className="mt-3 space-y-2">
            {[...(betsOf([cur.id]).length ? [cur] : []), ...work].map((g) => {
              const st = metrics[g.id]
              return (
                <div key={g.id} className="rounded-md border p-3">
                  <a href={`#/goals/${g.id}`} className="flex items-start gap-2 text-sm font-medium hover:underline"><span className="min-w-0 flex-1">{g.title}</span><ArrowRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden /></a>
                  <p className="mt-0.5 text-xs text-muted-foreground">{!g.metric ? 'No number set, so nobody can say if it works' : st?.latest ? `${g.metric.name}: ${fmt(st.latest.value, g.metric)}${g.metric.target !== undefined ? ` of ${fmt(g.metric.target, g.metric)}` : ''}` : `${g.metric.name}: not measured yet`}</p>
                  {betsOf([g.id]).map((b) => <div key={b.id} className="mt-2 flex gap-3 border-t pt-2 text-xs"><span className="min-w-0 flex-1">{b.title}</span><span className="shrink-0 text-muted-foreground">{b.judgeAt ? `judged ${date(b.judgeAt)}` : b.state}</span></div>)}
                </div>
              )
            })}
          </div>
        </CardContent></Card>
      </div>

      {outside.length > 0 && <Card><CardContent>
        <h2 className="text-sm font-semibold">Not linked to the company goal</h2>
        <ul className="mt-2 space-y-1.5 text-sm">{outside.map((g) => <li key={g.id}><a href={`#/goals/${g.id}`} className="hover:underline">{g.title}</a></li>)}</ul>
      </CardContent></Card>}
    </div>
  )
}
