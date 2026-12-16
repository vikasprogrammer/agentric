/**
 * Live-session connection notices — telling a RUNNING agent that an app it can use was just connected.
 *
 * Why this exists (personal tenant, 2026-12-16): a member asked an agent to put drafts in their work
 * Gmail, connected that account from the console at COMPANY level, and said "added". The agent kept
 * querying its personal `composio` namespace, saw only the personal Gmail, and told the human — twice —
 * that "this session's Composio setup was fixed when it started", then scheduled a fresh run to pick it
 * up. Both halves of that were wrong: a Tool Router session resolves connections at call time, so the
 * new account was reachable all along, through the OTHER namespace (`composio-company`). The agent had no
 * way to know: its prompt lists each namespace's accounts as of LAUNCH, and `connection_request` answered
 * "already connected (personal) — available next session", which pointed it away from the right place.
 *
 * So when a console connect completes, every live session that can reach the new account is told,
 * once, which MCP server reaches it and which account it is. Delivery rides the two channels that
 * reach a model mid-run without starting a turn of their own: the next governed tool call (PreToolUse
 * `additionalContext`, the gate's `note`) or the next prompt (UserPromptSubmit `context`), whichever
 * comes first. Nothing is typed into the pane — a notice must never spend a turn on a session that has
 * nothing to do with the app.
 *
 * Detection: Composio has no completion callback we receive, so `/api/connections/connect` registers a
 * WATCH (entity + toolkit + the account ids that already existed) and the scheduler tick polls it until
 * a new ACTIVE account appears or the watch expires. Everything in this file is pure; the I/O lives in
 * `TerminalManager`.
 */

/** How long a watch waits for the human to finish the OAuth. Past this the link has gone cold. */
export const CONNECT_WATCH_TTL_MS = 30 * 60_000;
/** Minimum gap between two polls of one watch. The tick runs every ~20s; one list call per watch is cheap. */
export const CONNECT_WATCH_POLL_MS = 15_000;
/** A parked notice older than this is stale news — the agent will have relaunched or moved on. */
export const NOTICE_TTL_MS = 6 * 60 * 60_000;
/** Cap per session so a burst of connects can't grow one context injection without bound. */
export const MAX_NOTICES_PER_SESSION = 5;

export interface ConnectWatch {
  userId: string;
  toolkit: string;
  /** Account ids for this toolkit that existed when the connect was started — anything else is new. */
  known: Set<string>;
  startedAt: number;
  lastPolledAt: number;
}

export class ConnectWatches {
  private readonly watches = new Map<string, ConnectWatch>();

  private static key(userId: string, toolkit: string): string { return `${userId}\u0000${toolkit}`; }

  /** Register (or refresh) a watch. A second connect for the same entity+toolkit keeps the ORIGINAL known
   *  set — an account that landed between the two clicks is still new to every running session. */
  add(userId: string, toolkit: string, knownIds: Iterable<string>, now: number): void {
    const k = ConnectWatches.key(userId, toolkit);
    const prev = this.watches.get(k);
    this.watches.set(k, {
      userId,
      toolkit,
      known: prev?.known ?? new Set(knownIds),
      startedAt: now,
      lastPolledAt: 0,
    });
  }

  /** Watches due for a poll; expired ones are dropped. Marks the returned ones polled. */
  due(now: number): ConnectWatch[] {
    const out: ConnectWatch[] = [];
    for (const [k, w] of this.watches) {
      if (now - w.startedAt > CONNECT_WATCH_TTL_MS) { this.watches.delete(k); continue; }
      if (now - w.lastPolledAt < CONNECT_WATCH_POLL_MS) continue;
      w.lastPolledAt = now;
      out.push(w);
    }
    return out;
  }

  /** The ACTIVE accounts of the watched toolkit that were not there at the start. */
  static fresh(w: ConnectWatch, accounts: Array<{ id: string; toolkit: string; status: string }>): string[] {
    return accounts
      .filter((a) => a.toolkit.toLowerCase() === w.toolkit && a.status.toUpperCase() === 'ACTIVE' && !w.known.has(a.id))
      .map((a) => a.id);
  }

  done(w: ConnectWatch): void { this.watches.delete(ConnectWatches.key(w.userId, w.toolkit)); }

  size(): number { return this.watches.size; }
}

/** Per-session notices waiting for the next tool call or prompt. In memory: a restart relaunches nothing,
 *  and a session launched after the connect already has the account in its prompt. */
export class SessionNotices {
  private readonly box = new Map<string, Array<{ text: string; at: number }>>();

  park(sessionId: string, text: string, now: number): void {
    const list = (this.box.get(sessionId) ?? []).filter((n) => n.text !== text && now - n.at < NOTICE_TTL_MS);
    list.push({ text, at: now });
    this.box.set(sessionId, list.slice(-MAX_NOTICES_PER_SESSION));
  }

  /** Take (and clear) everything parked for a session, joined; undefined when there is nothing fresh. */
  take(sessionId: string, now: number): string | undefined {
    const list = this.box.get(sessionId);
    if (!list) return undefined;
    this.box.delete(sessionId);
    const fresh = list.filter((n) => now - n.at < NOTICE_TTL_MS).map((n) => n.text);
    return fresh.length ? fresh.join('\n\n') : undefined;
  }

  has(sessionId: string): boolean { return this.box.has(sessionId); }
}

/** One namespace a session holds, as the notice describes it. */
export interface NamespaceAccounts {
  /** The MCP server name: `composio`, `composio-company`, `composio-shared-<member>`. */
  namespace: string;
  /** Plain-words owner of the shelf: "your own (Vikas)", "the company's". */
  shelf: string;
  /** Labels of this toolkit's ACTIVE accounts on that shelf (email when resolved, else the id). */
  accounts: string[];
}

/**
 * The notice text. Names the namespace and the account, says it is reachable WITHOUT a new session
 * (or says plainly that it is not), and lists the toolkit's accounts on every namespace the session
 * holds — the question the agent actually has is "which server do I call for THAT account".
 */
export function composeConnectionNotice(o: {
  toolkit: string;
  target: NamespaceAccounts;
  newAccounts: string[];
  reachableNow: boolean;
  others: NamespaceAccounts[];
}): string {
  const acct = o.newAccounts.length ? o.newAccounts.join(', ') : 'account not resolved yet';
  const head = `[Agentric] A ${o.toolkit} connection was just added on ${o.target.shelf} shelf (${acct}).`;
  const how = o.reachableNow
    ? ` You can use it in THIS session, no restart needed: call the \`${o.target.namespace}\` MCP server (tools named mcp__${o.target.namespace}__…). Its Tool Router resolves connections at call time.`
    : ` This session's \`${o.target.namespace}\` server was started pinned to other ${o.toolkit} accounts, so it cannot reach this one; a NEW session will.`;
  const all = [o.target, ...o.others].filter((n) => n.accounts.length);
  const map = all.length
    ? `\n${o.toolkit} accounts available to you now:\n${all.map((n) => `- \`${n.namespace}\` (${n.shelf}): ${n.accounts.join(', ')}`).join('\n')}`
    : '';
  const pick = all.length > 1
    ? `\nWhen the person names an account, call the server that holds it.`
    : '';
  return head + how + map + pick;
}
