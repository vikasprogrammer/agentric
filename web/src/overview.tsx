// Overview: the company on one page, answering four questions in order. Are we going to hit the main goal, is
// the company healthy, what are we trying, and what needs me. Every number comes from the Goals and Bets
// planes; the page itself stores only which goal is the main one and which goal watches each area. An area
// nobody watches stays visible, because that gap is the point.

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { ArrowDown, ArrowRight, ArrowUp, Plus, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { api, type Bet, type Goal, type GoalMetric, type GoalMetricStatus, type GoalReading, type OverviewArea, type OverviewConfig } from '@/lib/api'

const DAY = 86_400_000
const WINDOW_DAYS = 90
const LIVE_BET = new Set<Bet['state']>(['waiting', 'running', 'judging'])
const MAX_AREAS = 8
const BETS_SHOWN = 5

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
  const unit = m.unit ?? ''
  const n = v.toLocaleString('en-US', { minimumFractionDigits: unit.startsWith('USD') ? digits : 0, maximumFractionDigits: digits })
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
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img"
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

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`
const canLead = (g: Goal) => g.status === 'active' && g.metric?.target !== undefined && !!g.dueAt

/** The verdict in plain words. No target means "better or worse", never "on track". */
function standing(st: GoalMetricStatus): { text: string; tone: string } {
  const good = 'text-emerald-700 dark:text-emerald-400', bad = 'text-red-700 dark:text-red-400', warn = 'text-amber-700 dark:text-amber-400', quiet = 'text-muted-foreground'
  if (!st.latest) return { text: 'Not measured yet', tone: warn }
  switch (st.verdict) {
    case 'achieved': return { text: 'Target reached', tone: good }
    case 'measuring': return { text: 'Getting better', tone: good }
    case 'regressing': return { text: 'Getting worse', tone: bad }
    case 'flat': return { text: 'Not moving', tone: warn }
    case 'unmeasured': return { text: `Last measured ${plural(st.staleDays ?? 0, 'day')} ago`, tone: warn }
    default: return { text: 'Too early to tell', tone: quiet }
  }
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

function MainGoal({ goal, st, readings, others }: { goal: Goal; st?: GoalMetricStatus; readings: GoalReading[]; others: { goal: Goal; st?: GoalMetricStatus }[] }) {
  const m = goal.metric!, target = m.target!, due = goal.dueAt!
  const latest = st?.latest
  const fc = forecast(readings, due)
  const gap = fc ? (target - fc.value) * (m.direction === 'down' ? -1 : 1) : 0
  const daysLeft = latest ? (due - latest.at) / DAY : 0
  return (
    <Card><CardContent className="grid items-center gap-x-8 gap-y-4 lg:grid-cols-[2fr_3fr]">
      <div>
      <a href={`#/goals/${goal.id}`} className="text-xs text-muted-foreground hover:underline">Main goal: {goal.title}</a>
      <h2 className="mt-1 text-xl font-semibold tracking-tight sm:text-2xl">
        {!latest ? 'Waiting for the first reading' : !fc ? `${fmt(latest.value, m)} now, goal ${fmt(target, m)}`
          : gap > 0 ? `Heading for about ${fmt(fc.value, m, 0)}, which misses the goal by ${fmt(gap, m, 0)}` : `Heading for about ${fmt(fc.value, m, 0)}, which meets the goal`}
      </h2>
      <p className="mt-1.5 max-w-prose text-sm text-muted-foreground">
        {fc && latest ? `${m.name} was ${fmt(latest.value, m)} on ${date(latest.at)}. It has moved ${fc.perDay < 0 ? '-' : ''}${fmt(Math.abs(fc.perDay * 30), m, 0)} a month over the last ${fc.days} days; the goal needs ${fmt(Math.abs((target - latest.value) / daysLeft * 30), m, 0)} a month.`
          : due < Date.now() ? 'The goal date has passed.' : 'A forecast appears once there are three readings covering at least four weeks.'}
      </p>
      {fc && <p className="mt-2 text-xs text-muted-foreground">The forecast is a straight line through {fc.readings} readings, so treat it as a direction, not a prediction.</p>}
      {others.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 border-t pt-3 text-xs">
          <span className="text-muted-foreground">Also behind this goal</span>
          {others.map((o) => <a key={o.goal.id} href={`#/goals/${o.goal.id}`} className="hover:underline">{o.goal.metric!.name} <span className="font-semibold tabular-nums">{o.st?.latest ? fmt(o.st.latest.value, o.goal.metric!) : 'not measured'}</span></a>)}
        </div>
      )}
      </div>
      {due > (latest?.at ?? 0) && <Chart metric={m} readings={readings} due={due} fc={fc} />}
    </CardContent></Card>
  )
}

function AreaCard({ area, goal, st, live, onPick }: { area: OverviewArea; goal?: Goal; st?: GoalMetricStatus; live: number; onPick: () => void }) {
  if (!goal) {
    return (
      <div className="flex flex-col rounded-xl border border-dashed p-4">
        <h3 className="text-sm font-semibold">{area.name}</h3>
        <p className="mt-2 text-sm text-muted-foreground">Nobody is watching this.</p>
        <button type="button" onClick={onPick} aria-label={`Choose a goal for ${area.name}`} className="mt-auto self-start pt-3 text-sm font-medium text-primary hover:underline">Choose a goal</button>
      </div>
    )
  }
  const m = goal.metric
  const s = goal.status !== 'active' ? { text: `Goal is ${goal.status}`, tone: 'text-amber-700 dark:text-amber-400' } : !m || !st ? { text: 'No number set, so nobody can say if it works', tone: 'text-amber-700 dark:text-amber-400' } : standing(st)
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
      {st?.latest && st.verdict !== 'new' && <p className="mt-1"><Change st={st} /></p>}
      <p className="mt-auto pt-3 text-xs text-muted-foreground">{live ? plural(live, 'running bet') : 'No bets running'}{m && m.target === undefined ? ', no target set' : ''}</p>
    </a>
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
      <option value="">Nobody is watching this</option>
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
interface Data { cfg: OverviewConfig; main?: Goal; readings: GoalReading[]; goals: Goal[]; metrics: Record<string, GoalMetricStatus>; bets: Bet[] }

export function CompanyOverview({ decisions, working, doneToday, fallback }: { decisions: OverviewDecision[]; working: number; doneToday: number; fallback: ReactNode }) {
  const [data, setData] = useState<Data | null>(null)
  const [error, setError] = useState('')
  const [editing, setEditing] = useState<string | null>(null) // area id to land on, '' = the whole form
  const [allBets, setAllBets] = useState(false)
  const load = useCallback(async () => {
    try {
      const [cfg, g, b] = await Promise.all([api.overview(), api.goals(), api.bets()])
      if (cfg.error) throw new Error(cfg.error)
      const goals = g.goals.filter((x) => x.status !== 'draft')
      const main = goals.find((x) => x.id === cfg.mainGoalId && x.metric?.target !== undefined && x.dueAt)
      const detail = main ? await api.goal(main.id) : undefined
      if (detail?.error) throw new Error(detail.error)
      setData({ cfg: { mainGoalId: cfg.mainGoalId, areas: cfg.areas }, main, readings: detail?.readings ?? [], goals, metrics: g.metrics ?? {}, bets: b.bets })
      setError('')
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
  }, [])
  useEffect(() => { void load(); const t = setInterval(() => void load(), 60_000); return () => clearInterval(t) }, [load])

  if (!data) return error ? <Card><CardContent className="text-sm">Could not load the overview: {error}</CardContent></Card> : <p className="py-10 text-center text-sm text-muted-foreground">Loading…</p>
  const { cfg, main, readings, goals, metrics, bets } = data
  const byId = new Map(goals.map((g) => [g.id, g]))
  const dialog = editing !== null && <EditDialog cfg={cfg} goals={goals} focus={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void load() }} />

  if (!main) {
    const ready = goals.some(canLead)
    return (
      <div className="mx-auto max-w-6xl space-y-4">
        <Card><CardContent>
          <h2 className="text-base font-semibold">What is the company trying to reach?</h2>
          <p className="mt-1 max-w-prose text-sm text-muted-foreground">{ready ? 'Choose a main goal and this page will show whether you are on track, what is being tried and what needs you.' : 'Create a goal with a number, a target and a date. This page will then show whether you are on track, what is being tried and what needs you.'}</p>
          {ready ? <Button className="mt-3" onClick={() => setEditing('')}>Choose the main goal</Button> : <Button className="mt-3" render={<a href="#/goals" />}>Create a goal</Button>}
        </CardContent></Card>
        {fallback}
        {dialog}
      </div>
    )
  }

  const kids = (id: string) => goals.filter((g) => g.parentId === id)
  const running = bets.filter((b) => LIVE_BET.has(b.state)).sort((a, b) => (a.judgeAt ?? Infinity) - (b.judgeAt ?? Infinity))
  const liveFor = (id: string) => { const ids = new Set([id, ...kids(id).map((g) => g.id)]); return running.filter((b) => ids.has(b.goalId)).length }
  const pinned = new Set(cfg.areas.map((a) => a.goalId))
  const others = kids(main.id).filter((g) => g.status === 'active' && g.metric && !pinned.has(g.id)).map((goal) => ({ goal, st: metrics[goal.id] }))
  const proposed = bets.filter((b) => b.state === 'proposed' && byId.get(b.goalId)?.status === 'active')
  const waiting = decisions.length + proposed.length
  const unwatched = cfg.areas.filter((a) => !a.goalId || !byId.has(a.goalId)).length

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm">{waiting ? <a href="#overview-needs" onClick={(e) => { e.preventDefault(); document.getElementById('overview-needs')?.scrollIntoView({ behavior: 'smooth' }) }} className="font-medium text-amber-700 hover:underline dark:text-amber-400">{plural(waiting, 'thing')} waiting for you</a> : <span className="text-muted-foreground">Nothing is waiting for you.</span>}</p>
        <Button size="sm" variant="outline" onClick={() => setEditing('')}>Edit</Button>
      </div>
      {error && <p role="alert" className="text-sm text-destructive">Could not refresh, so these numbers may be old: {error}</p>}

      <MainGoal goal={main} st={metrics[main.id]} readings={readings} others={others} />

      {cfg.areas.length > 0 && (
        <Section title="Is the company healthy?" note={unwatched ? `${unwatched} of ${plural(cfg.areas.length, 'area')} ${unwatched === 1 ? 'has' : 'have'} nobody watching.` : 'Every area has a goal watching it.'}>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[repeat(auto-fit,minmax(11rem,1fr))]">
            {cfg.areas.map((a) => { const goal = a.goalId ? byId.get(a.goalId) : undefined; return <AreaCard key={a.id} area={a} goal={goal} st={goal && metrics[goal.id]} live={goal ? liveFor(goal.id) : 0} onPick={() => setEditing(a.id)} /> })}
          </div>
        </Section>
      )}

      <Section title="What are we trying?" note={running.length ? `${plural(running.length, 'bet')} running, the next to be judged first.` : undefined}
               action={running.length > BETS_SHOWN ? <button type="button" onClick={() => setAllBets((v) => !v)} className="shrink-0 text-xs font-medium text-primary hover:underline">{allBets ? 'Show fewer' : `Show all ${running.length}`}</button> : undefined}>
        {!running.length ? <p className="rounded-xl border border-dashed p-4 text-sm text-muted-foreground">No bets are running, so nothing is being tested right now.</p> : (
          <Card className="py-0"><CardContent className="divide-y px-0">
            {(allBets ? running : running.slice(0, BETS_SHOWN)).map((b) => {
              const m = byId.get(b.goalId)?.metric
              return (
                <a key={b.id} href={`#/goals/${b.goalId}`} className="flex flex-col gap-1 px-4 py-3 hover:bg-muted/50 sm:flex-row sm:items-center sm:gap-4">
                  <span className="min-w-0 flex-1"><span className="block text-sm font-medium">{b.title}</span>
                    <span className="block text-xs text-muted-foreground">{m ? `To move: ${m.name}` : 'Its goal has no number'}{m && b.expectedLift !== undefined ? `, by about ${fmt(b.expectedLift, m)}` : ''}</span></span>
                  <span className="shrink-0 text-xs text-muted-foreground">{b.state === 'judging' ? 'Result in, being decided' : b.state === 'waiting' ? 'Not started' : b.judgeAt ? `Judged ${date(b.judgeAt)}` : 'Running'}</span>
                </a>
              )
            })}
          </CardContent></Card>
        )}
      </Section>

      <div id="overview-needs" className="scroll-mt-4">
        <Section title="What needs me?" action={decisions.length ? <a href="#/inbox" className="shrink-0 text-xs font-medium text-primary hover:underline">Open Inbox</a> : undefined}>
          {!waiting ? <p className="rounded-xl border border-dashed p-4 text-sm text-muted-foreground">Nothing is waiting for you.</p> : (
            <Card className="py-0"><CardContent className="divide-y px-0">
              {[...proposed.map((b) => ({ key: b.id, href: `#/goals/${b.goalId}`, kind: 'Proposed bet', title: b.title, by: b.createdBy.replace(/^agent:/, '') })),
                ...decisions.slice(0, 6).map((d) => ({ key: d.id, href: `#/inbox/${d.id}`, kind: d.kind, title: d.title, by: d.agent }))].map((x) => (
                <a key={x.key} href={x.href} className="flex items-center gap-3 px-4 py-3 hover:bg-muted/50">
                  <span className="min-w-0 flex-1"><span className="line-clamp-2 text-sm font-medium">{x.title}</span><span className="block text-xs text-muted-foreground">{x.kind}{x.by ? `, from ${x.by}` : ''}</span></span>
                  <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
                </a>
              ))}
              {decisions.length > 6 && <a href="#/inbox" className="block px-4 py-3 text-sm font-medium text-primary hover:underline">{decisions.length - 6} more in the Inbox</a>}
            </CardContent></Card>
          )}
        </Section>
      </div>

      <a href="#/sessions" className="block border-t pt-3 text-xs text-muted-foreground hover:underline">{plural(working, 'session')} running now, {doneToday} finished today</a>
      {dialog}
    </div>
  )
}
