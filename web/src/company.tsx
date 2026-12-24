// The "company" view. Overview is live and read-only (company-live.tsx). The other two tabs are a MOCKUP on
// sample data: they call no API and their buttons only move local state. Reachable at #/company (owner only,
// no sidebar entry). The "What's behind this" switch labels every block with the Agentric primitive that
// would power it and how much of that exists today, so the page doubles as the build map.

import { createContext, useContext, useState, type ReactNode } from 'react'
import { Activity, ArrowRight, Check, FlaskConical, Gauge, ListChecks, Pause, Play, Scale, Search, Shuffle, Target } from 'lucide-react'
import { CompanyLive } from '@/company-live'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'

type Stage = 'have' | 'extend' | 'new'
const STAGE: Record<Stage, { label: string; cls: string }> = {
  have: { label: 'Exists', cls: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400' },
  extend: { label: 'Extend', cls: 'bg-amber-500/10 text-amber-700 dark:text-amber-400' },
  new: { label: 'New', cls: 'bg-indigo-500/10 text-indigo-700 dark:text-indigo-400' },
}
const BehindCtx = createContext(false)

function StageChip({ stage }: { stage: Stage }) {
  return <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${STAGE[stage].cls}`}>{STAGE[stage].label}</span>
}
/** The build note under a block. Renders nothing until the switch is on. */
function Behind({ stage, children }: { stage: Stage; children: ReactNode }) {
  if (!useContext(BehindCtx)) return null
  return (
    <div className="mt-3 flex items-start gap-2 rounded-md border border-dashed bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground">
      <StageChip stage={stage} /><span className="min-w-0">{children}</span>
    </div>
  )
}
function Section({ title, sub, children }: { title: string; sub?: string; children: ReactNode }) {
  return (
    <Card><CardContent>
      <h2 className="text-sm font-semibold">{title}</h2>
      {sub && <p className="mt-0.5 text-xs text-muted-foreground">{sub}</p>}
      <div className="mt-3">{children}</div>
    </CardContent></Card>
  )
}

// ── sample data ─────────────────────────────────────────────────────────────────────────────────
type BetRow = { name: string; owner: string; expect: string; status: 'Working' | 'Too early' | 'Not working'; sofar: string; now: string; stop: string }
const DRIVERS: { id: string; name: string; now: string; need: string; effect: number; bets: BetRow[] }[] = [
  { id: 'paid', name: 'Trials that pay', now: '6.1%', need: '9%', effect: -3000, bets: [
    { name: 'Guided first invoice', owner: 'product-builder', expect: '+$1,900', status: 'Too early', sofar: '38% of new trials send an invoice in their first hour, up from 24%.', now: 'Rewriting step 2, where one in three people leave', stop: 'Under 7% of trials pay by 16 Jan' },
    { name: 'Day 3 rescue email', owner: 'marketing-manager', expect: '+$700', status: 'Working', sofar: '9 of 112 stalled trials came back and paid.', now: 'Testing a second subject line', stop: 'Fewer than 5 come back in a month' }] },
  { id: 'leave', name: 'Customers leaving', now: '4.2%', need: '3%', effect: -2400, bets: [
    { name: 'Retry failed cards', owner: 'billing-ops', expect: '+$1,500', status: 'Working', sofar: '31 of 52 failed payments recovered this month.', now: 'Sending 4 customers a link to update their card', stop: 'Fewer than 40% are recovered' }] },
  { id: 'trials', name: 'New trials a month', now: '410', need: '450', effect: -800, bets: [
    { name: 'Comparison pages', owner: 'growth-agent', expect: '+$900', status: 'Working', sofar: '6 pages are live and have brought 74 trials.', now: 'Writing page 7', stop: 'Under 10 trials a page after 60 days' },
    { name: 'Agency partner emails', owner: 'sales-outreach', expect: '+$600', status: 'Not working', sofar: '120 emails sent, 2 replies.', now: 'Sending the last 40 with a new opening', stop: 'Fewer than 5 replies by 28 Dec' }] },
  { id: 'up', name: 'Upgrades a month', now: '38', need: '36', effect: 400, bets: [
    { name: 'Yearly plan offer', owner: 'product-builder', expect: '+$800', status: 'Working', sofar: '22 customers have moved to yearly billing.', now: 'Showing the offer to team accounts', stop: 'More than 3% ask for a refund' }] },
]
const BET_TONE: Record<BetRow['status'], string> = {
  Working: 'text-emerald-700 dark:text-emerald-400', 'Too early': 'text-muted-foreground', 'Not working': 'text-red-700 dark:text-red-400',
}
const DECISIONS = [
  { id: 'ads', title: 'Spend $1,200 on a two-week ads test', why: 'marketing-manager wants 40 more trials from agencies. It can spend $500 alone.' },
  { id: 'price', title: 'Raise Pro from $29 to $35 for new customers', why: 'Expected to add $1,100 a month by June. Prices always come to you.' },
  { id: 'refund', title: 'Refund $840 to Harlow Studio', why: 'Billed twice for three months. billing-ops can refund up to $250.' },
]
const LOOP: { icon: typeof Gauge; name: string; when: string; last: string; stage: Stage; behind: string }[] = [
  { icon: Gauge, name: 'Measure', when: 'Every morning', last: 'Read all 5 numbers at 06:00', stage: 'extend', behind: 'Goal readings and the hourly goal review exist. Today an agent must remember to post the number; this needs readings pulled straight from Stripe or analytics.' },
  { icon: Search, name: 'Find the gap', when: 'After each reading', last: 'Trials that pay is the biggest gap', stage: 'new', behind: 'Forecast to the due date, and the maths that ranks which number costs the goal most.' },
  { icon: Target, name: 'Place bets', when: 'When a slot opens', last: 'Opened "Guided first invoice"', stage: 'extend', behind: 'The strategist agent already plans stalled goals on its own (opt-in), but it files tasks. It needs to open bets against the biggest gap.' },
  { icon: ListChecks, name: 'Do the work', when: 'Around the clock', last: '14 tasks finished today', stage: 'have', behind: 'Tasks auto-dispatch to agents as governed sessions, and link back to a bet and a goal.' },
  { icon: Scale, name: 'Judge', when: 'When a bet ends', last: '"Retry failed cards" is working', stage: 'have', behind: 'The bet review scores each bet on what it shipped, then wakes the agent to record the lesson. Agents cannot write the score.' },
  { icon: Shuffle, name: 'Move effort', when: 'Every Monday', last: 'Moved 2 agents to trials that pay', stage: 'new', behind: 'Today a bet verdict becomes a card and nothing moves. This would stop weak bets and give their slots to better ones, inside your limits.' },
]
const LIMITS: { name: string; now: string; limit: string; warn?: boolean }[] = [
  { name: 'Spend this month', now: '$3,870', limit: 'Limit $6,000' },
  { name: 'First reply to customers', now: '14 min', limit: 'Limit 1 hour' },
  { name: 'Uptime', now: '99.97%', limit: 'Never below 99.9%' },
  { name: 'Refunds', now: '2.7%', limit: 'Close to the 3% limit', warn: true },
]
const LEARNED = [
  { rule: 'Write for agencies first', why: 'Agencies pay twice as often as freelancers.' },
  { rule: 'No discounts above 10%', why: 'Discounted customers were leaving in month two.' },
]
const NEXT = [
  { at: 'Today 17:00', what: 'Check every number against the forecast' },
  { at: 'Mon 28 Dec', what: 'Stop weak bets and move their slots' },
  { at: 'Fri 1 Jan', what: 'Redo the forecast and report to you' },
]

// ── overview ────────────────────────────────────────────────────────────────────────────────────
function Forecast() {
  const label = 'fill-foreground text-[12px] font-medium'
  return (
    <svg viewBox="0 0 700 215" className="mt-3 w-full" role="img" aria-label="Monthly revenue rose from $22,000 in July to $31,400 today. The forecast reaches $44,200 in June against a goal of $50,000.">
      {[190, 136.7, 83.3].map((y) => <line key={y} x1={10} x2={560} y1={y} y2={y} className="stroke-border" />)}
      <g className="fill-muted-foreground text-[11px]">
        <text x={10} y={131}>$30k</text><text x={10} y={78}>$40k</text>
        <text x={10} y={208}>Jul</text><text x={147} y={208}>Oct</text><text x={285} y={208}>Jan</text><text x={422} y={208}>Apr</text><text x={538} y={208}>Jun</text>
      </g>
      <path d="M273 129.2L560 30L560 60.9Z" className="fill-amber-500/15" />
      <path d="M273 129.2L560 30" fill="none" className="stroke-amber-500" strokeWidth={1.5} strokeDasharray="5 4" />
      <path d="M273 129.2L560 60.9" fill="none" className="stroke-emerald-500" strokeWidth={2} strokeDasharray="7 5" />
      <path d="M10 179.3L55.8 171.9L101.7 163.9L147.5 153.7L193.3 144.1L239.2 133.5L273 129.2" fill="none" className="stroke-emerald-500" strokeWidth={2.5} strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={273} cy={129.2} r={4.5} className="fill-emerald-500" />
      <text x={273} y={154} className={label}>Today $31,400</text>
      <text x={572} y={30} className={label}>Goal $50,000</text>
      <text x={572} y={48} className="fill-amber-700 text-[12px] font-medium dark:fill-amber-400">$5,800 short</text>
      <text x={572} y={67} className="fill-emerald-700 text-[12px] font-medium dark:fill-emerald-400">Forecast $44,200</text>
    </svg>
  )
}

function Decisions() {
  const [ans, setAns] = useState<Record<string, 'Approved' | 'Declined' | undefined>>({})
  const left = DECISIONS.filter((d) => !ans[d.id]).length
  return (
    <Section title={left === 0 ? 'Nothing needs you' : `${left} decision${left === 1 ? '' : 's'} need${left === 1 ? 's' : ''} you`} sub="Everything else is inside the limits you set.">
      <div className="divide-y">
        {DECISIONS.map((d) => (
          <div key={d.id} className="py-3 first:pt-0 last:pb-0">
            <div className="text-sm font-medium">{d.title}</div>
            <p className="mt-0.5 text-xs text-muted-foreground">{d.why}</p>
            <div className="mt-2 flex items-center gap-2">
              {ans[d.id] ? (
                <><span className="flex-1 text-xs font-medium">{ans[d.id]}</span><Button size="sm" variant="ghost" onClick={() => setAns((a) => ({ ...a, [d.id]: undefined }))}>Undo</Button></>
              ) : (
                <><Button size="sm" onClick={() => setAns((a) => ({ ...a, [d.id]: 'Approved' }))}>Approve</Button><Button size="sm" variant="outline" onClick={() => setAns((a) => ({ ...a, [d.id]: 'Declined' }))}>Decline</Button></>
              )}
            </div>
          </div>
        ))}
      </div>
      <Behind stage="have">Approvals and the Inbox. These are ordinary approval cards, filtered to this goal.</Behind>
    </Section>
  )
}

function Loop({ paused }: { paused: boolean }) {
  const behind = useContext(BehindCtx)
  return (
    <Section title="How it runs itself" sub={paused ? 'Paused. Nothing starts until you resume.' : 'The same six steps, over and over. You only step in when it asks.'}>
      <ol className={`grid gap-3 sm:grid-cols-2 lg:grid-cols-3 ${paused ? 'opacity-50' : ''}`}>
        {LOOP.map((s, i) => (
          <li key={s.name} className="rounded-md border p-3">
            <div className="flex items-center gap-2">
              <s.icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
              <span className="flex-1 text-sm font-medium">{i + 1}. {s.name}</span>
              {behind && <StageChip stage={s.stage} />}
            </div>
            <div className="mt-1 text-xs text-muted-foreground">{s.when}</div>
            <div className="mt-1.5 text-xs">{s.last}</div>
            {behind && <p className="mt-2 border-t border-dashed pt-2 text-xs text-muted-foreground">{s.behind}</p>}
          </li>
        ))}
      </ol>
    </Section>
  )
}

function Drivers() {
  const [pick, setPick] = useState('paid')
  const cur = DRIVERS.find((d) => d.id === pick) ?? DRIVERS[0]
  return (
    <div className="grid items-start gap-4 lg:grid-cols-2">
      <Section title="Where the $5,800 gap comes from" sub="Pick a number to see what is being done about it.">
        <div className="space-y-1">
          {DRIVERS.map((d) => (
            <button key={d.id} type="button" aria-pressed={pick === d.id} onClick={() => setPick(d.id)}
                    className={`flex w-full flex-wrap items-center gap-x-3 gap-y-1 rounded-md px-3 py-2.5 text-left text-sm ${pick === d.id ? 'bg-muted' : 'hover:bg-muted/50'}`}>
              <span className="min-w-[9rem] flex-1 font-medium">{d.name}</span>
              <span className="text-xs tabular-nums text-muted-foreground">{d.now} now, needs {d.need}</span>
              <span className="flex w-32 items-center gap-2">
                <span aria-hidden className={`h-2 rounded-sm ${d.effect < 0 ? 'bg-amber-500' : 'bg-emerald-500'}`} style={{ width: `${Math.max(4, Math.abs(d.effect) / 3000 * 56)}px` }} />
                <span className="text-xs font-medium tabular-nums">{d.effect < 0 ? '−' : '+'}${Math.abs(d.effect).toLocaleString('en-US')}</span>
              </span>
            </button>
          ))}
        </div>
        <Behind stage="extend">Each number is a sub-goal with its own metric: goals already nest and already carry a target. New: the formula that turns each one into dollars.</Behind>
      </Section>
      <Section title={`Bets on "${cur.name.toLowerCase()}"`} sub="Each has an owner, an expected result and a point where it stops.">
        <div className="space-y-3">
          {cur.bets.map((b) => (
            <div key={b.name} className="rounded-md border p-3">
              <div className="flex items-baseline gap-2">
                <FlaskConical className="h-3.5 w-3.5 shrink-0 self-center text-muted-foreground" aria-hidden />
                <span className="flex-1 text-sm font-medium">{b.name}</span>
                <span className={`text-xs font-medium ${BET_TONE[b.status]}`}>{b.status}</span>
              </div>
              <div className="mt-0.5 text-xs text-muted-foreground">{b.owner} expects {b.expect} a month by June</div>
              <p className="mt-2 text-xs">{b.sofar}</p>
              <dl className="mt-2 grid grid-cols-[4.5rem_minmax(0,1fr)] gap-y-1 text-xs">
                <dt className="text-muted-foreground">Doing now</dt><dd>{b.now}</dd>
                <dt className="text-muted-foreground">Stops if</dt><dd>{b.stop}</dd>
              </dl>
            </div>
          ))}
        </div>
        <Behind stage="extend">Bets exist with an owner, expected lift, a time window and a computed verdict. New: stop conditions other than time, and bets that ship something other than pages.</Behind>
      </Section>
    </div>
  )
}

function Overview({ paused }: { paused: boolean }) {
  return (
    <div className="space-y-4">
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]">
        <Card><CardContent>
          <div className="text-xs text-muted-foreground">Goal: $50,000 a month by 30 June 2027</div>
          <h2 className="mt-1 text-2xl font-semibold tracking-tight">Heading for $44,200, which is $5,800 short</h2>
          <p className="mt-1.5 max-w-prose text-sm text-muted-foreground">Most of the gap is trials that never pay. Two agents moved onto it on Monday, and the forecast is up $900 since.</p>
          <Forecast />
          <Behind stage="extend">Goals already hold a metric, target, due date and readings, and flag one that is flat or falling. New: the forecast line.</Behind>
        </CardContent></Card>
        <Decisions />
      </div>
      <Loop paused={paused} />
      <Drivers />
      <Section title="Limits it must stay inside">
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          {LIMITS.map((l) => (
            <div key={l.name}>
              <div className="text-xs text-muted-foreground">{l.name}</div>
              <div className="text-xl font-semibold tabular-nums">{l.now}</div>
              <div className={`text-xs ${l.warn ? 'font-medium text-amber-700 dark:text-amber-400' : 'text-muted-foreground'}`}>{l.limit}</div>
            </div>
          ))}
        </div>
        <Behind stage="new">Budgets today cap a single run, and policy caps a single payment. A monthly company cap, and a business number that halts work when crossed, are new.</Behind>
      </Section>
      <div className="grid items-start gap-4 lg:grid-cols-2">
        <Section title="What it learned this week">
          <ul className="space-y-2.5">{LEARNED.map((l) => <li key={l.rule}><div className="text-sm font-medium">{l.rule}</div><div className="text-xs text-muted-foreground">{l.why}</div></li>)}</ul>
          <Behind stage="have">Bet lessons, shared memory and the Knowledge Base. Nightly retros propose changes to an agent's own instructions, and you approve them.</Behind>
        </Section>
        <Section title="What happens next">
          <ul className="space-y-2">{NEXT.map((n) => <li key={n.at} className="grid grid-cols-[6.5rem_minmax(0,1fr)] text-sm"><span className="font-medium">{n.at}</span><span className="text-muted-foreground">{n.what}</span></li>)}</ul>
          <Behind stage="extend">Automations and bet judge dates already hold these times. New: one combined schedule for the goal.</Behind>
        </Section>
      </div>
    </div>
  )
}

// ── goal and limits ─────────────────────────────────────────────────────────────────────────────
const RULES: [name: string, note: string, initial: number][] = [
  ['Publish pages and posts', 'On your own site and accounts', 0],
  ['Release product changes', 'Only after every test passes', 0],
  ['Email customers', 'At most one a week each', 0],
  ['Spend over $500', 'Smaller amounts go ahead', 1],
  ['Refund over $250', 'Smaller amounts go ahead', 1],
  ['Change prices', 'For new or existing customers', 1],
  ['Delete customer data', 'Or sign a contract', 2],
]
const PLAN: [number: string, now: string, need: string, owner: string, bet: string][] = [
  ['Trials that pay', '6.1%', '9%', 'product-builder', 'Guided first invoice'],
  ['Customers leaving', '4.2%', '3%', 'billing-ops', 'Retry failed cards'],
  ['New trials a month', '410', '450', 'growth-agent', 'Comparison pages'],
  ['Upgrades a month', '38', '36', 'product-builder', 'Yearly plan offer'],
]
function GoalAndLimits() {
  const [rules, setRules] = useState(RULES.map((r) => r[2]))
  const [approved, setApproved] = useState(false)
  return (
    <div className="grid items-start gap-4 lg:grid-cols-2">
      <div className="space-y-4">
        <Section title="What should the company achieve?">
          <label htmlFor="co-goal" className="text-xs font-medium">Goal</label>
          <Textarea id="co-goal" rows={2} className="mt-1" defaultValue="Reach $50,000 a month in revenue by 30 June 2027, without raising money." />
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <div><label htmlFor="co-spend" className="text-xs font-medium">Most it can spend a month</label><Input id="co-spend" className="mt-1" defaultValue="$6,000" /></div>
            <div><label htmlFor="co-stop" className="text-xs font-medium">Stop everything if</label><Input id="co-stop" className="mt-1" defaultValue="Refunds pass 3%" /></div>
          </div>
          <Behind stage="extend">A goal with a metric. The emergency stop exists as a manual switch; tripping it from a number is new.</Behind>
        </Section>
        <Section title="What it can do without you" sub="Move a row to Go ahead as you come to trust it.">
          <div className="divide-y">
            {RULES.map(([name, note], i) => (
              <div key={name} role="group" aria-label={name} className="flex flex-wrap items-center gap-2 py-2.5">
                <div className="min-w-[10rem] flex-1"><div className="text-sm font-medium">{name}</div><div className="text-xs text-muted-foreground">{note}</div></div>
                <div className="flex gap-0.5 rounded-md bg-muted p-0.5">
                  {['Go ahead', 'Ask me', 'Never'].map((l, v) => (
                    <button key={l} type="button" aria-pressed={rules[i] === v} onClick={() => setRules((r) => r.map((x, j) => (j === i ? v : x)))}
                            className={`rounded px-2.5 py-1 text-xs font-medium ${rules[i] === v ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}>{l}</button>
                  ))}
                </div>
              </div>
            ))}
          </div>
          <Behind stage="extend">These are the policy engine's allow, ask and never, enforced at the gateway. New: business-level names for actions such as "change prices", which today look like any other API call.</Behind>
        </Section>
      </div>
      <Section title="The plan it came back with" sub="Hard but possible. You add about $1,600 a month today, and the goal needs $3,000.">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[30rem] text-left text-xs">
            <thead className="text-muted-foreground"><tr>{['Number', 'Now', 'Needed', 'Owner', 'First bet'].map((h) => <th key={h} scope="col" className="border-b py-2 pr-3 font-medium">{h}</th>)}</tr></thead>
            <tbody>{PLAN.map((r) => <tr key={r[0]} className="border-b last:border-0"><th scope="row" className="py-2.5 pr-3 font-medium">{r[0]}</th>{r.slice(1).map((c, i) => <td key={i} className="py-2.5 pr-3 tabular-nums">{c}</td>)}</tr>)}</tbody>
          </table>
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Button onClick={() => setApproved((a) => !a)} variant={approved ? 'outline' : 'default'}>{approved ? 'Undo approval' : <>Approve the plan<ArrowRight className="ml-1 h-4 w-4" /></>}</Button>
          <span aria-live="polite" className="text-xs text-muted-foreground">{approved ? 'Approved. The owners start their first bets now.' : 'Nothing runs until you approve.'}</span>
        </div>
        <Behind stage="extend">The strategist agent drafts a plan of tasks for review today. New: it returns sub-goals and first bets, approved as one plan.</Behind>
      </Section>
    </div>
  )
}

// ── page ────────────────────────────────────────────────────────────────────────────────────────
export function CompanyPage({ tab, onTab }: { tab: string; onTab: (t: string) => void }) {
  const [behind, setBehind] = useState(false)
  const [paused, setPaused] = useState(false)
  const cur = tab === 'mockup' || tab === 'goal' ? tab : ''
  const goal = cur === 'goal'
  return (
    <BehindCtx.Provider value={behind}>
      <div className="mx-auto max-w-6xl space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex gap-0.5 rounded-md bg-muted p-0.5">
            {[['', 'Overview'], ['mockup', 'Mockup: overview'], ['goal', 'Mockup: goal and limits']].map(([id, label]) => (
              <button key={id} type="button" aria-pressed={cur === id} onClick={() => onTab(id)}
                      className={`rounded px-3 py-1 text-xs font-medium ${cur === id ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}>{label}</button>
            ))}
          </div>
          {cur && <><span className="rounded bg-amber-500/10 px-2 py-1 text-xs font-medium text-amber-700 dark:text-amber-400">Mockup with sample data. Nothing here is connected.</span>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Button size="sm" variant={behind ? 'default' : 'outline'} aria-pressed={behind} onClick={() => setBehind((b) => !b)}>{behind && <Check className="mr-1 h-3.5 w-3.5" />}What's behind this</Button>
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"><Activity className={`h-3.5 w-3.5 ${paused ? 'text-amber-500' : 'text-emerald-500'}`} aria-hidden />{paused ? 'Paused' : 'Running for 41 days'}</span>
            <Button size="sm" variant="outline" onClick={() => setPaused((p) => !p)}>{paused ? <Play className="mr-1 h-3.5 w-3.5" /> : <Pause className="mr-1 h-3.5 w-3.5" />}{paused ? 'Resume' : 'Pause company'}</Button>
          </div></>}
        </div>
        {!cur ? <CompanyLive /> : goal ? <GoalAndLimits /> : <Overview paused={paused} />}
      </div>
    </BehindCtx.Provider>
  )
}
