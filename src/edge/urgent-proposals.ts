/**
 * **Urgent proposals nobody has decided.** An agent's proposed task waits on ONE quiet Inbox card, with no DM,
 * because most of them can wait. The urgent ones cannot, and got the same silence: on globex, in 30 days,
 * proposals that were accepted were mostly accepted within hours, and 51 P0/P1 ones were never decided at all,
 * an exposed-sites security fix among them. Board cleanup archived them at 14 days.
 *
 * So a P0/P1 proposal gets two pushes, each once per task:
 *  1. **the accountable person** (the task's owner) after {@link PERSON_AFTER};
 *  2. **the workspace owners** after {@link OWNERS_AFTER}, as one standing card listing every such proposal.
 *     With no accountable person this is the only step, and it starts at the earlier time.
 *
 * Both are batched: P1s go out at most every {@link BATCH_MS} per audience, a P0 at the next hourly pass. Board
 * cleanup archives an urgent proposal only {@link PROPOSAL_DAYS} days after the owners were told
 * ({@link ownersToldAt}), never on silence alone. Spawn-free; state is the `task.proposal.escalated` audit.
 */
import type { AgentOS } from '../kernel';
import type { TerminalManager } from '../terminal';
import type { Audience } from '../governance/recipients';
import { PROPOSAL_DAYS } from './task-hygiene';

const HOUR = 3_600_000;
export const PERSON_AFTER: Record<number, number> = { 0: 2 * HOUR, 1: 24 * HOUR };
export const OWNERS_AFTER: Record<number, number> = { 0: 24 * HOUR, 1: 72 * HOUR };
export const BATCH_MS = 12 * HOUR;
/** Priorities 0 (urgent) and 1 (high). */
export const URGENT_MAX_PRIORITY = 1;
const MAX_LISTED = 10;
const TOPIC = 'urgent-proposals';
const OWNERS: Audience = { kind: 'approvers', level: 'owner' };

interface Proposal { id: string; title: string; priority: number; owner: string | null; created_by: string; created_at: number }

type Hooks = Pick<TerminalManager, 'postSystemCard' | 'closeSystemCards' | 'openSystemCard' | 'updateSystemCard' | 'pushUrgentProposals' | 'resurfaceTaskProposal'>;

/** When each of these steps already happened, per task. */
function told(os: AgentOS): { person: Map<string, number>; owners: Map<string, number>; lastTo: Map<string, number> } {
  const person = new Map<string, number>(), owners = new Map<string, number>(), lastTo = new Map<string, number>();
  for (const r of os.db.prepare("SELECT ts, data FROM audit_events WHERE type = 'task.proposal.escalated' ORDER BY ts").all<{ ts: number; data: string }>()) {
    let d: { step?: string; to?: string; ids?: string[] };
    try { d = JSON.parse(r.data); } catch { continue; }
    const m = d.step === 'owners' ? owners : person;
    for (const id of d.ids ?? []) if (!m.has(id)) m.set(id, r.ts);
    lastTo.set(d.to ?? '', r.ts);
  }
  return { person, owners, lastTo };
}

/** Task id → when the owners were told about it. Board cleanup's gate for archiving an urgent proposal. */
export const ownersToldAt = (os: AgentOS): Map<string, number> => told(os).owners;

const waited = (ms: number) => (ms < 48 * HOUR ? `${Math.max(1, Math.round(ms / HOUR))} hours` : `${Math.round(ms / (24 * HOUR))} days`);

function listing(items: Proposal[], now: number): string {
  const lines = items.slice(0, MAX_LISTED).map((t) =>
    `• ${t.priority === 0 ? 'Urgent' : 'High'}: ${t.title.length > 160 ? `${t.title.slice(0, 159)}…` : t.title} (${t.created_by.replace(/^agent:/, '')}, ${waited(now - t.created_at)})`);
  if (items.length > MAX_LISTED) lines.push(`…and ${items.length - MAX_LISTED} more.`);
  return lines.join('\n');
}

export interface UrgentSweep { person: number; owners: number; open: number }

export function sweepUrgentProposals(os: AgentOS, tm: Hooks, now = Date.now()): UrgentSweep {
  const rows = os.db
    .prepare(`SELECT id, title, priority, owner, created_by, created_at FROM tasks
               WHERE tenant = ? AND status = 'proposed' AND priority <= ? ORDER BY priority, created_at`)
    .all<Proposal>(os.tenant, URGENT_MAX_PRIORITY);
  const done = told(os);
  const person = new Map<string, Proposal[]>();
  const owners: Proposal[] = [];
  for (const t of rows) {
    const age = now - t.created_at;
    const holder = t.owner ? os.team.getMember(t.owner) : undefined;
    const accountable = holder?.status === 'active' ? holder.id : undefined;
    const p = Math.max(0, t.priority);
    if (age >= (accountable ? OWNERS_AFTER : PERSON_AFTER)[p]!) owners.push(t);
    // Already with the owners: one push about it is enough, even for the person it was waiting on.
    else if (accountable && age >= PERSON_AFTER[p]! && !done.person.has(t.id)) person.set(accountable, [...(person.get(accountable) ?? []), t]);
  }
  const out: UrgentSweep = { person: 0, owners: 0, open: rows.length };
  const due = (to: string, items: Proposal[]) => items.some((t) => t.priority <= 0) || now - (done.lastTo.get(to) ?? 0) >= BATCH_MS;
  const record = (step: 'person' | 'owners', to: string, items: Proposal[]) =>
    os.audit.append({ ts: now, runId: '-', tenant: os.tenant, principal: 'system', type: 'task.proposal.escalated', data: { step, to, ids: items.map((t) => t.id) } });

  for (const [id, items] of person) {
    if (!due(id, items)) continue;
    const n = items.length;
    for (const t of items) tm.resurfaceTaskProposal(t.id);
    tm.pushUrgentProposals({
      title: n === 1 ? 'An urgent proposed task needs your decision' : `${n} urgent proposed tasks need your decision`,
      summary: `${listing(items, now)}\n\nNobody works on ${n === 1 ? 'it' : 'them'} until you accept or dismiss ${n === 1 ? 'it' : 'them'}.`,
      audience: { kind: 'member', id },
      link: n === 1 ? { page: 'tasks', detail: items[0]!.id, label: 'Tasks' } : { page: 'inbox', label: 'Inbox' },
    });
    record('person', id, items);
    out.person += n;
  }

  // One standing card for the owners: re-posted (with a DM) when something joins it, edited quietly when
  // something is decided, closed when nothing is left.
  const fresh = owners.filter((t) => !done.owners.has(t.id));
  const announce = fresh.length > 0 && due('owners', fresh);
  const shown = announce ? owners : owners.filter((t) => done.owners.has(t.id));
  const open = tm.openSystemCard(TOPIC);
  if (!shown.length) {
    if (open) tm.closeSystemCards(TOPIC, 'approved');
    return out;
  }
  const n = shown.length;
  const card = {
    title: n === 1 ? 'An urgent proposed task is still undecided' : `${n} urgent proposed tasks are still undecided`,
    body: `${listing(shown, now)}\n\nNobody works on ${n === 1 ? 'it' : 'them'} until someone accepts ${n === 1 ? 'it' : 'them'}. The people responsible have not decided, so any owner can: open Tasks, then accept or dismiss. Undecided ones are archived ${PROPOSAL_DAYS} days after this notice.`,
    args: { route: 'tasks', ...(n === 1 ? { detail: shown[0]!.id } : {}), tasks: shown.map((t) => t.id) },
  };
  if (announce) {
    const id = tm.postSystemCard({ topic: TOPIC, type: 'notification', audience: OWNERS, notify: false, ...card });
    tm.pushUrgentProposals({ title: card.title, summary: card.body, audience: OWNERS, link: { page: 'tasks', ...(n === 1 ? { detail: shown[0]!.id } : {}), label: 'Tasks' } });
    tm.closeSystemCards(TOPIC, 'cancelled', id);
    record('owners', 'owners', fresh);
    out.owners = fresh.length;
  } else if (open && JSON.stringify((open.args as { tasks?: string[] } | undefined)?.tasks) !== JSON.stringify(card.args.tasks)) {
    tm.updateSystemCard(open.id, card);
  }
  return out;
}
