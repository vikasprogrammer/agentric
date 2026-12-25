// Overview: the company on one page. What needs me, are we going to hit the main goal, what is getting worse, is
// the company healthy, and what are we trying. Every number comes from the Goals and Bets planes, and the server
// decides how each one is moving (src/state/trend.ts); this file only puts it in words. The page itself stores
// only which goal is the main one and which goal stands for each area. An area with no goal stays visible,
// because that gap is the point.

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { ArrowRight, Plus, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { api, type Bet, type BetGap, type Goal, type GoalMetric, type GoalMetricStatus, type GoalForecast, type GoalReading, type GoalTrend, type OverviewArea, type OverviewConfig, type OverviewData, type OverviewSuggestion } from '@/lib/api'

const DAY = 86_400_000
const LIVE_BET = new Set<Bet['state']>(['waiting', 'running', 'judging'])
const MAX_AREAS = 8
const NEEDS_SHOWN = 3

const fmt = (v: number, m: GoalMetric, digits = v % 1 ? 2 : 0) => {
  const unit = m.unit ?? ''
  const n = v.toLocaleString('en-US', { minimumFractionDigits: unit.startsWith('USD') ? digits : 0, maximumFractionDigits: digits })
  return unit.startsWith('USD') ? `$${n}` : unit === '%' ? `${n}%` : n
}
/** Whole numbers for big values, decimals for small ones: a 4.5-star rating must not read as 5. */
const round = (v: number, m: GoalMetric) => { const a = Math.abs(v), money = m.unit?.startsWith('USD'); return fmt(v, m, a === 0 || a >= (money ? 10 : 100) ? 0 : money ? 2 : a >= 10 ? 1 : 2) }
/** A difference. Between two percentages that is points, not percent. */
const diff = (v: number, m: GoalMetric) => (m.unit === '%' ? `${round(Math.abs(v), { ...m, unit: '' })} points` : round(Math.abs(v), m))
/** The unit in words, for a number that stands alone in a sentence. */
const said = (v: number, m: GoalMetric) => { const u = m.unit ?? ''; return u && u !== '%' && !u.startsWith('USD') ? `${round(v, m)} ${u}` : round(v, m) }
const range = (a: number, b: number, m: GoalMetric) => (round(a, m) === round(b, m) ? `about ${round(a, m)}` : `between ${round(a, m)} and ${round(b, m)}`)
const date = (ms: number, year = false) => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(year ? { year: 'numeric' } : {}) })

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

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`
const canLead = (g: Goal) => g.status === 'active' && g.metric?.target !== undefined && !!g.dueAt
const GOOD = 'text-emerald-700 dark:text-emerald-400', BAD = 'text-red-700 dark:text-red-400', WARN = 'text-amber-700 dark:text-amber-400', QUIET = 'text-muted-foreground'

/** Where a number stands, in plain words. The server decides; this only names it. */
function standing(st: GoalMetricStatus | undefined, t: GoalTrend | undefined): { text: string; tone: string } {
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
function moves(t: GoalTrend | undefined, m: GoalMetric): string {
  if (!t?.changes.length) return ''
  const recent = t.changes[0], long = t.changes[t.changes.length - 1]
  const one = (c: { days: number; change: number }) => `${c.change < 0 ? 'down' : 'up'} ${diff(c.change, m)}`
  const s = long === recent ? `${one(recent)} in ${recent.days} days` : `${one(long)} in ${long.days} days, ${one(recent)} in the last ${recent.days}`
  return s[0].toUpperCase() + s.slice(1)
}

function Section({ title, note, action, children }: { title: string; note?: string; action?: ReactNode; children: ReactNode }) {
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
const Empty = ({ children }: { children: ReactNode }) => <p className="rounded-xl border border-dashed p-4 text-sm text-muted-foreground">{children}</p>
const Rows = ({ children }: { children: ReactNode }) => <Card className="py-0"><CardContent className="divide-y px-0">{children}</CardContent></Card>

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

function AreaCard({ area, goal, st, trend, live, onPick, suggestion, onAnswer }: { area: OverviewArea; goal?: Goal; st?: GoalMetricStatus; trend?: GoalTrend; live: number; onPick: () => void; suggestion?: { s: OverviewSuggestion; goal: Goal }; onAnswer: (use: boolean) => Promise<string | undefined> }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (!goal && suggestion) {
    const g = suggestion.goal, draft = g.status === 'draft'
    const answer = async (use: boolean) => { setBusy(true); setError(''); setError((await onAnswer(use)) ?? ''); setBusy(false) }
    return (
      <div className="flex flex-col rounded-xl border border-dashed p-4">
        <h3 className="text-sm font-semibold">{area.name}</h3>
        <p className="mt-0.5 text-xs text-muted-foreground">{suggestion.s.by} suggests</p>
        <a href={`#/goals/${g.id}`} className="mt-2 text-sm font-medium hover:underline">{g.title}</a>
        {suggestion.s.why && <p className="mt-1 line-clamp-3 text-xs text-muted-foreground" title={suggestion.s.why}>{suggestion.s.why}</p>}
        {error && <p role="alert" className="mt-1 text-xs text-destructive">{error}</p>}
        <div className="mt-auto flex flex-wrap gap-2 pt-3">
          <Button size="sm" disabled={busy} onClick={() => void answer(true)}>{draft ? 'Make active and use' : 'Use this goal'}</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void answer(false)}>No thanks</Button>
        </div>
      </div>
    )
  }
  if (!goal) {
    return (
      <div className="flex flex-col rounded-xl border border-dashed p-4">
        <h3 className="text-sm font-semibold">{area.name}</h3>
        <p className="mt-2 text-sm text-muted-foreground">No goal chosen.</p>
        <button type="button" onClick={onPick} aria-label={`Choose a goal for ${area.name}`} className="mt-auto self-start pt-3 text-sm font-medium text-primary hover:underline">Choose a goal</button>
      </div>
    )
  }
  const m = goal.metric
  const s = goal.status !== 'active' ? { text: `Goal is ${goal.status}`, tone: WARN } : !m ? { text: 'No number set, so nobody can say if it works', tone: WARN } : standing(st, trend)
  return (
    <a href={`#/goals/${goal.id}`} className="flex flex-col rounded-xl border bg-card p-4 text-left hover:border-foreground/30">
      <h3 className="text-sm font-semibold">{area.name}</h3>
      <p className="mt-0.5 text-xs text-muted-foreground">{m?.name ?? goal.title}</p>
      {m && st?.latest && (
        <p className="mt-3 text-2xl font-semibold tabular-nums tracking-tight">{fmt(st.latest.value, m)}
          {m.target !== undefined && <span className="text-sm font-normal text-muted-foreground"> of {fmt(m.target, m)}</span>}
        </p>
      )}
      <p className={`mt-1 text-xs font-medium ${s.tone}`}>{s.text}</p>
      {m && <p className="mt-1 text-xs text-muted-foreground">{moves(trend, m)}</p>}
      <p className="mt-auto pt-3 text-xs text-muted-foreground">{live ? plural(live, 'running bet') : 'No bets running'}{m && m.target === undefined ? ', no target set' : ''}</p>
    </a>
  )
}

/** Running bets under the number they are meant to move, with their combined promise against what is missing. */
function BetGroup({ goal, st, trend, bets, gap }: { goal?: Goal; st?: GoalMetricStatus; trend?: GoalTrend; bets: Bet[]; gap?: BetGap }) {
  const m = goal?.metric
  const s = m ? standing(st, trend) : null
  return (
    <Card className="py-0"><CardContent className="px-0">
      <a href={`#/goals/${bets[0].goalId}/bets`} className="block px-4 py-3 hover:bg-muted/50">
        <span className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5"><span className="text-sm font-semibold">{m?.name ?? goal?.title ?? 'A goal that no longer exists'}</span>
          {m && st?.latest && <span className="text-sm tabular-nums">{fmt(st.latest.value, m)}{m.target !== undefined && <span className="text-muted-foreground"> of {fmt(m.target, m)}</span>}</span>}
          {s && <span className={`text-xs font-medium ${s.tone}`}>{s.text}</span>}</span>
        {m && gap?.reason === 'short' && <span className={`mt-0.5 block text-xs font-medium ${WARN}`}>{bets.length === 1 ? 'Even if this bet works, it adds' : `Even if ${bets.length === 2 ? 'both' : `all ${bets.length}`} bets work, they add`} about {diff(gap.promised, m)} of the {diff(gap.missing, m)} still missing. {gap.proposed ? `${plural(gap.proposed, 'new bet')} ${gap.proposed === 1 ? 'waits' : 'wait'} for you.` : `This goal needs more or bigger bets.${gap.askedAt ? ` An agent was asked for some on ${date(gap.askedAt)}.` : ''}`}</span>}
      </a>
      <ul className="divide-y border-t">
        {bets.map((b) => (
          <li key={b.id} className="flex flex-col gap-0.5 px-4 py-2 text-sm sm:flex-row sm:items-baseline sm:gap-4">
            <span className="min-w-0 flex-1">{b.title}</span>
            <span className="shrink-0 text-xs text-muted-foreground">{m && b.expectedLift !== undefined ? `about ${diff(b.expectedLift, m)}, ` : ''}{b.state === 'judging' ? 'result in, being decided' : b.state === 'waiting' ? 'not started' : b.judgeAt ? `judged ${date(b.judgeAt)}` : 'running'}</span>
          </li>
        ))}
      </ul>
    </CardContent></Card>
  )
}

const selectCls = 'h-9 w-full min-w-0 rounded-md border bg-background px-2 text-sm'

function EditDialog({ cfg, goals, focus, onClose, onSaved }: { cfg: OverviewConfig; goals: Goal[]; focus: string; onClose: () => void; onSaved: (c: OverviewConfig) => void }) {
  const [main, setMain] = useState(cfg.mainGoalId ?? '')
  const [areas, setAreas] = useState<OverviewArea[]>(cfg.areas)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const leads = goals.filter((g) => canLead(g) || g.id === main)
  const known = new Set(goals.map((g) => g.id))
  const patch = (id: string, p: Partial<OverviewArea>) => setAreas((all) => all.map((a) => (a.id === id ? { ...a, ...p } : a)))
  const save = async () => {
    setBusy(true); setError('')
    try {
      // A goal deleted since it was chosen is dropped here, so one dead pointer cannot block every save.
      const live = (id: string | null) => (id && known.has(id) ? id : null)
      const r = await api.saveOverview({ mainGoalId: live(main), areas: areas.map((a) => ({ ...a, goalId: live(a.goalId) })) })
      if (r.error) return setError(r.error)
      onSaved({ mainGoalId: r.mainGoalId, areas: r.areas })
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) } finally { setBusy(false) }
  }
  const options = (keep: string | null) => {
    const list = goals.filter((g) => g.status === 'active' || g.id === keep)
    const measured = list.filter((g) => g.metric), rest = list.filter((g) => !g.metric)
    return <>
      <option value="">No goal chosen</option>
      {measured.length > 0 && <optgroup label="Goals with a number">{measured.map((g) => <option key={g.id} value={g.id}>{g.metric!.name} ({g.title})</option>)}</optgroup>}
      {rest.length > 0 && <optgroup label="Goals without a number">{rest.map((g) => <option key={g.id} value={g.id}>{g.title}</option>)}</optgroup>}
    </>
  }
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Edit Overview</DialogTitle>
          <DialogDescription>Choose the main goal, and one goal to watch each part of the company.</DialogDescription>
        </DialogHeader>
        <label className="block text-sm font-medium">Main goal
          <select className={`${selectCls} mt-1 font-normal`} value={main} onChange={(e) => setMain(e.target.value)}>
            <option value="">No main goal</option>
            {leads.map((g) => <option key={g.id} value={g.id}>{g.title}</option>)}
          </select>
          <span className="mt-1 block text-xs font-normal text-muted-foreground">Only active goals with a number, a target and a date can be the main goal.</span>
        </label>
        <fieldset>
          <legend className="text-sm font-medium">Areas</legend>
          <div className="mt-1 space-y-2">
            {areas.map((a) => (
              <div key={a.id} className="grid grid-cols-[1fr_auto] gap-2 sm:grid-cols-[12rem_1fr_auto]">
                <Input value={a.name} maxLength={40} aria-label="Area name" onChange={(e) => patch(a.id, { name: e.target.value })} />
                <select className={`${selectCls} order-last col-span-2 sm:order-none sm:col-span-1`} aria-label={`Goal watching ${a.name || 'this area'}`} autoFocus={a.id === focus} value={a.goalId ?? ''} onChange={(e) => patch(a.id, { goalId: e.target.value || null })}>{options(a.goalId)}</select>
                <Button size="icon" variant="ghost" aria-label={`Remove ${a.name || 'area'}`} onClick={() => setAreas((all) => all.filter((x) => x.id !== a.id))}><Trash2 className="h-4 w-4" /></Button>
              </div>
            ))}
          </div>
          {areas.length < MAX_AREAS && <Button size="sm" variant="outline" className="mt-2" onClick={() => setAreas((all) => [...all, { id: `area-${Date.now().toString(36)}`, name: '', goalId: null }])}><Plus className="mr-1 h-4 w-4" />Add an area</Button>}
        </fieldset>
        {error && <p role="alert" className="text-sm text-destructive">Could not save: {error}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button onClick={() => void save()} disabled={busy || areas.some((a) => !a.name.trim())}>{busy ? 'Saving…' : 'Save'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export interface OverviewDecision { id: string; title: string; kind: string; agent: string }
interface Data { cfg: OverviewData; goals: Goal[]; metrics: Record<string, GoalMetricStatus>; bets: Bet[] }

export function CompanyOverview({ decisions, working, doneToday }: { decisions: OverviewDecision[]; working: number; doneToday: number }) {
  const [data, setData] = useState<Data | null>(null)
  const [error, setError] = useState('')
  const [editing, setEditing] = useState<string | null>(null) // area id to land on, '' = the whole form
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

  const WORSE = ['worse', 'slipping', 'recovering']
  const worse = goals.filter((g) => g.metric && WORSE.includes(trends[g.id]?.standing) && !['achieved', 'unmeasured'].includes(metrics[g.id]?.verdict))
    .sort((a, b) => WORSE.indexOf(trends[a.id].standing) - WORSE.indexOf(trends[b.id].standing))
  const isWorse = new Set(worse.map((g) => g.id))
  const groups = [...new Set(running.map((b) => b.goalId))].map((id) => ({ id, bets: running.filter((b) => b.goalId === id) }))
    .sort((a, b) => Number(isWorse.has(b.id)) - Number(isWorse.has(a.id)))

  // A bet proposed under a proposed goal is decided with that goal, so it is counted once, on the goal's row.
  const proposed = bets.filter((b) => b.state === 'proposed')
  const by = (who: string) => (who.startsWith('agent:') ? who.slice(6) : '')
  const needs = [
    ...decisions.map((d) => ({ key: d.id, href: `#/inbox/${d.id}`, kind: d.kind, title: d.title, by: d.agent })),
    ...proposed.filter((b) => byId.get(b.goalId)?.status === 'active').map((b) => ({ key: b.id, href: `#/goals/${b.goalId}/bets`, kind: 'Proposed bet', title: b.title, by: by(b.createdBy) })),
    ...data.goals.filter((g) => g.status === 'draft').map((g) => { const n = proposed.filter((b) => b.goalId === g.id).length; return { key: g.id, href: `#/goals/${g.id}`, kind: n ? `Proposed goal with ${plural(n, 'bet')}` : 'Proposed goal', title: g.title, by: by(g.createdBy) } }),
  ]
  const empty = cfg.areas.filter((a) => !a.goalId || !byId.has(a.goalId)).length
  const suggested = (areaId: string) => {
    const s = cfg.suggestions.find((x) => x.areaId === areaId), goal = s && data.goals.find((g) => g.id === s.goalId)
    return s && goal ? { s, goal } : undefined
  }
  /** Use or decline an agent's suggestion for an area. Returns what went wrong, if anything. */
  const answer = async (areaId: string, use: boolean): Promise<string | undefined> => {
    const x = suggested(areaId)
    if (!x) return 'That suggestion no longer exists.'
    try {
      if (!use) { const r = await api.declineOverviewSuggestion(areaId, x.goal.id); if (r.error) return r.error }
      else {
        if (x.goal.status === 'draft') { const r = await api.patchGoal(x.goal.id, { status: 'active' }); if (r.error) return r.error }
        const known = new Set(data.goals.map((g) => g.id)), keep = (id: string | null) => (id && known.has(id) ? id : null)
        const r = await api.saveOverview({ mainGoalId: keep(cfg.mainGoalId), areas: cfg.areas.map((a) => ({ ...a, goalId: a.id === areaId ? x.goal.id : keep(a.goalId) })) })
        if (r.error) return r.error
      }
      await load()
    } catch (e) { return e instanceof Error ? e.message : String(e) }
  }
  const linkCls = 'shrink-0 text-xs font-medium text-primary hover:underline'

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      {error && <p role="alert" className="text-sm text-destructive">Could not refresh, so these numbers may be old: {error}</p>}

      <Section title={needs.length ? `What needs me? ${plural(needs.length, 'thing')}` : 'What needs me?'}
               action={<span className="flex items-center gap-3">{needs.length > NEEDS_SHOWN && <button type="button" onClick={() => setAllNeeds((v) => !v)} className={linkCls}>{allNeeds ? 'Show fewer' : `Show all ${needs.length}`}</button>}<Button size="sm" variant="outline" onClick={() => setEditing('')}>Edit page</Button></span>}>
        {!needs.length ? <Empty>Nothing is waiting for you.</Empty> : (
          <Rows>{(allNeeds ? needs : needs.slice(0, NEEDS_SHOWN)).map((x) => (
            <a key={x.key} href={x.href} className="flex items-center gap-3 px-4 py-2.5 hover:bg-muted/50">
              <span className="min-w-0 flex-1"><span className="line-clamp-2 text-sm font-medium">{x.title}</span><span className="block text-xs text-muted-foreground">{x.kind}{x.by ? `, from ${x.by}` : ''}</span></span>
              <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
            </a>
          ))}</Rows>
        )}
      </Section>

      <Section title="Are we going to hit the main goal?">
        {main ? <MainGoal goal={main} st={metrics[main.id]} readings={cfg.readings} fc={cfg.forecast} /> : (
          <Card><CardContent>
            <h3 className="text-base font-semibold">{chosen ? (chosen.status === 'active' ? 'The main goal needs a number, a target and a date' : `The main goal is ${chosen.status}`) : 'What is the company trying to reach?'}</h3>
            <p className="mt-1 max-w-prose text-sm text-muted-foreground">{chosen ? <a href={`#/goals/${chosen.id}`} className="underline">{chosen.title}</a> : 'The main goal needs a number, a target and a date. This page then shows whether you are on pace to reach it.'}</p>
            {goals.some(canLead) ? <Button className="mt-3" onClick={() => setEditing('')}>Choose the main goal</Button> : <Button className="mt-3" render={<a href="#/goals" />}>Open Goals</Button>}
          </CardContent></Card>
        )}
      </Section>

      {worse.length > 0 && (
        <Section title="What is getting worse?">
          <Rows>{worse.map((g) => { const s = standing(metrics[g.id], trends[g.id]), n = liveFor(g.id); return (
            <a key={g.id} href={`#/goals/${g.id}`} className="flex flex-col gap-0.5 px-4 py-2.5 hover:bg-muted/50 sm:flex-row sm:items-center sm:gap-4">
              <span className="min-w-0 flex-1"><span className="block text-sm font-medium">{g.metric!.name} <span className="tabular-nums">{fmt(trends[g.id].value, g.metric!)}</span></span>
                <span className="block text-xs text-muted-foreground">{moves(trends[g.id], g.metric!)}. {n ? plural(n, 'bet') : 'No bets'} running.</span></span>
              <span className={`shrink-0 text-xs font-medium ${s.tone}`}>{s.text}</span>
            </a>) })}</Rows>
        </Section>
      )}

      {cfg.areas.length > 0 && (
        <Section title="Is the company healthy?" note={empty ? `${empty} of ${plural(cfg.areas.length, 'area')} ${empty === 1 ? 'has' : 'have'} no goal chosen.` : undefined}>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[repeat(auto-fit,minmax(11rem,1fr))]">
            {cfg.areas.map((a) => { const found = a.goalId ? byId.get(a.goalId) : undefined; const goal = found && ['achieved', 'abandoned'].includes(found.status) && suggested(a.id) ? undefined : found; return <AreaCard key={a.id} area={a} goal={goal} st={goal && metrics[goal.id]} trend={goal && trends[goal.id]} live={goal ? liveFor(goal.id) : 0} onPick={() => setEditing(a.id)} suggestion={suggested(a.id)} onAnswer={(use) => answer(a.id, use)} /> })}
          </div>
        </Section>
      )}

      <Section title="What are we trying?" note={running.length ? `${plural(running.length, 'bet')} on ${plural(groups.length, 'number')}.` : undefined}>
        {!running.length ? <Empty>No bets are running, so nothing is being tested right now.</Empty>
          : <div className="space-y-3">{groups.map((x) => <BetGroup key={x.id} goal={byId.get(x.id)} st={metrics[x.id]} trend={trends[x.id]} bets={x.bets} gap={cfg.gaps[x.id]} />)}</div>}
      </Section>

      <a href="#/sessions" className="block border-t pt-3 text-xs text-muted-foreground hover:underline">{plural(working, 'session')} open, {doneToday} finished today</a>
      {editing !== null && <EditDialog cfg={cfg} goals={goals} focus={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void load() }} />}
    </div>
  )
}
