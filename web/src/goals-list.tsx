// The Goals list: every goal where it sits. The main goal and what hangs under it, the goals that hang under nothing,
// then the ones waiting for a person. Uses Overview's words for how a number is moving, so the two pages never disagree.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { api, type Bet, type Goal, type GoalMetricStatus, type GoalProgress, type GoalTrend } from '@/lib/api'
import { Empty, LIVE_BET, QUIET, Rows, Section, WARN, GOOD, date, fmt, moves, plural, standing } from '@/overview'

export interface GoalsListData {
  goals: Goal[]
  metrics: Record<string, GoalMetricStatus>
  progress: Record<string, GoalProgress>
  trends: Record<string, GoalTrend>
  mainGoalId: string | null
}

const openTasks = (p?: GoalProgress) => (p ? p.byStatus.todo + p.byStatus.doing + p.byStatus.blocked : 0)
const WORST = ['worse', 'slipping', 'recovering', 'flat', 'early', 'better']

/** What happened to a goal's tasks. Archived is not done: the board clean-up closed them because nobody touched them. */
function taskRecord(p: GoalProgress): string {
  const archived = p.archived ?? 0, cancelled = p.byStatus.cancelled - archived
  if (!archived && !cancelled) return p.done === 1 ? 'Its one task is done' : `All ${p.done} tasks done`
  return [`${plural(p.done, 'task')} done`, archived && `${archived} archived unfinished`, cancelled && `${cancelled} cancelled`].filter(Boolean).join(', ')
}

export function GoalsList({ data, flat }: { data: GoalsListData; /** A search or a closed status: just the matches, no tree. */ flat: boolean }) {
  const { goals, metrics, progress, trends, mainGoalId } = data
  const [bets, setBets] = useState<Bet[] | null>(null)
  const waiting = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const load = () => api.bets().then((r) => setBets(r.bets ?? [])).catch(() => {})
    void load()
    const t = setInterval(load, 60_000)
    return () => clearInterval(t)
  }, [])

  const liveBets = (id: string) => (bets ?? []).filter((b) => b.goalId === id && LIVE_BET.has(b.state)).length

  /** One goal. Its number leads on the right; without one, that is said instead of drawing a bar of finished tasks. */
  const row = (g: Goal, depth = 0, stopped = false) => {
    const m = g.metric, st = metrics[g.id], t = trends[g.id], p = progress[g.id]
    const s = g.status !== 'active' ? { text: g.status === 'draft' ? 'Proposed' : g.status === 'achieved' ? 'Achieved' : 'Abandoned', tone: g.status === 'achieved' ? GOOD : QUIET }
      : m ? standing(st, t) : { text: 'No number', tone: WARN }
    const n = liveBets(g.id), open = openTasks(p), late = g.status === 'active' && g.dueAt && g.dueAt < Date.now()
    const facts = [
      m && m.name,
      m && moves(t, m),
      stopped && p ? taskRecord(p) : g.status === 'active' && [n && `${plural(n, 'bet')} running`, open && `${plural(open, 'task')} open`].filter(Boolean).join(', ') || (g.status === 'active' && bets && !stopped ? 'nothing in progress' : ''),
    ].filter(Boolean).join(' · ')
    return (
      <a key={g.id} href={`#/goals/${g.id}`} className="flex flex-col gap-x-4 gap-y-1 py-2.5 pr-4 hover:bg-muted/50 sm:flex-row sm:items-center"
         style={{ paddingLeft: 16 + Math.min(depth, 4) * 22 }}>
        <span className="min-w-0 flex-1">
          <span className={`line-clamp-2 text-sm ${depth === 0 && !stopped ? 'font-semibold' : 'font-medium'}`}>{g.title}</span>
          <span className="block text-xs text-muted-foreground">{facts}</span>
          {stopped && g.target && <span className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">Target: {g.target}</span>}
          {g.status === 'draft' && g.createdBy.startsWith('agent:') && <span className="block text-xs text-muted-foreground">from {g.createdBy.slice(6)}</span>}
        </span>
        <span className="shrink-0 sm:w-48 sm:text-right">
          {m && st?.latest && <span className="mr-2 text-sm font-medium tabular-nums sm:mr-0 sm:block">{fmt(st.latest.value, m)}{m.target !== undefined && <span className="font-normal text-muted-foreground"> of {fmt(m.target, m)}</span>}</span>}
          {!stopped && (flat || g.status !== 'draft') && <span className={`text-xs font-medium ${s.tone}`}>{s.text}</span>}
        </span>
        <span className={`shrink-0 text-xs sm:w-24 sm:text-right ${late ? WARN : QUIET}`}>{g.dueAt ? `${late ? 'was due' : 'by'} ${date(g.dueAt)}` : ''}</span>
      </a>
    )
  }

  if (flat) return goals.length ? <Rows>{goals.map((g) => row(g))}</Rows> : <Empty>No goals match.</Empty>

  const active = goals.filter((g) => g.status === 'active'), drafts = goals.filter((g) => g.status === 'draft')
  const ids = new Set(active.map((g) => g.id))
  const kids = (id: string) => active.filter((g) => g.parentId === id)
  // Nothing left to do and no number that says it worked: a person decides, so it leaves the tree for its own list.
  const idle = new Set(active.filter((g) => {
    const p = progress[g.id]
    return g.id !== mainGoalId && !!p && p.total > 0 && !openTasks(p) && !p.byStatus.proposed && !liveBets(g.id) && (!g.metric || metrics[g.id]?.verdict === 'achieved')
  }).map((g) => g.id))
  // Keep one that still holds a goal in use, or that goal would lose its place.
  for (let again = true; again;) { again = false; for (const id of idle) if (kids(id).some((k) => !idle.has(k.id))) { idle.delete(id); again = true } }
  const stopped = active.filter((g) => idle.has(g.id)).sort((a, b) => (progress[b.id].archived ?? 0) - (progress[a.id].archived ?? 0))

  const rank = (g: Goal) => { const i = g.metric ? WORST.indexOf(trends[g.id]?.standing ?? 'early') : WORST.length; return i < 0 ? 4 : i }
  const seen = new Set<string>()
  const tree = (g: Goal, depth = 0): ReactNode[] => {
    if (seen.has(g.id)) return []
    seen.add(g.id)
    const all = kids(g.id), shown = all.filter((k) => !idle.has(k.id)).sort((a, b) => rank(a) - rank(b)), hidden = all.length - shown.length
    return [row(g, depth), ...shown.flatMap((k) => tree(k, depth + 1)),
      hidden > 0 && <button key={`${g.id}-idle`} type="button" onClick={() => waiting.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
        className="block w-full py-2 pr-4 text-left text-xs text-muted-foreground hover:bg-muted/50 hover:text-foreground" style={{ paddingLeft: 16 + Math.min(depth + 1, 4) * 22 }}>
        {plural(hidden, 'more goal')} here with no work left, listed below</button>]
  }
  const main = active.find((g) => g.id === mainGoalId)
  const mainRows = main ? tree(main) : []
  const roots = active.filter((g) => !seen.has(g.id) && !idle.has(g.id) && !(g.parentId && ids.has(g.parentId)))
  const loose = roots.flatMap((g) => tree(g))
  // Two goals set under each other reach no root; list them rather than lose them.
  const lost = active.filter((g) => !seen.has(g.id) && !idle.has(g.id)).flatMap((g) => tree(g))

  return (
    <div className="space-y-6">
      {main && <Section title="The main goal and what moves it" note="Worst first at each level."><Rows>{mainRows}</Rows></Section>}
      {loose.length + lost.length > 0 && (
        <Section title={main ? 'Not connected to the main goal' : 'Active goals'} note={main ? 'Open one and set "Part of" to connect it. Leaving it separate is fine too.' : undefined}><Rows>{[...loose, ...lost]}</Rows></Section>
      )}
      {drafts.length > 0 && <Section title={`Proposed: ${plural(drafts.length, 'goal')} to approve or decline`}><Rows>{drafts.map((g) => row(g))}</Rows></Section>}
      <div ref={waiting} className="scroll-mt-4">
        {stopped.length > 0 && (
          <Section title={`No work left: close ${stopped.length === 1 ? 'this goal' : `these ${stopped.length} goals`} or plan more`}
                   note={stopped.some((g) => progress[g.id].archived) ? 'Archived tasks were not done. The board clean-up closed them because nobody had worked on them for weeks.' : undefined}>
            <Rows>{stopped.map((g) => row(g, 0, true))}</Rows>
          </Section>
        )}
      </div>
      {!active.length && !drafts.length && <Empty>No goals yet. Add the first one with "New goal".</Empty>}
    </div>
  )
}
