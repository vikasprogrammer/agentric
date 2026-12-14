/**
 * Fill in an email approval whose recipients are not in the call: `GMAIL_SEND_DRAFT` carries ONLY a
 * `draft_id`. The To/Subject/body live in the mailbox, so the enricher parses no recipients and the card
 * read "Send to a recipient" — an approver was asked to wave through an email without being shown who it
 * goes to or what it says. Agents that stage drafts in one run and send them days later (the outreach
 * pattern) made this the COMMON shape on a live tenant, not a corner case, and a staged draft the founder
 * edited or deleted in Gmail in the meantime looked identical to a fresh one.
 *
 * So after the card is raised, the server reads each draft back through Composio's proxy (Gmail's own
 * `drafts.get`, metadata only, under the SAME connected account the send would use) and stamps what it
 * found onto the approval. This only adds information for the human: it never changes the decision (the
 * gate already treated unknown recipients as external — the safe default) and a lookup that fails leaves
 * the card exactly as it was. A draft that is GONE is reported as such, because approving it would send
 * nothing and the agent would report a send that never happened.
 */
import { apiBase, COMPOSIO_KEY_HEADER } from './composio';

/** One draft as the approver needs to see it. `missing` = Gmail says the draft no longer exists. */
export interface DraftSummary {
  id: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject?: string;
  from?: string;
  snippet?: string;
  /** The draft is not in the mailbox any more (sent, deleted, or replaced) — Gmail answered 404. */
  missing?: true;
}

/** Most drafts a single card will look up. A batch can carry 50; the card lists what it fetched and
 *  says how many it did not. */
export const MAX_DRAFT_LOOKUPS = 10;

/** The draft ids a gated call would send: the whole batch's (envelope) or a direct tool's own. */
export function draftIdsOf(args: Record<string, unknown>): string[] {
  if (Array.isArray(args.composioDraftIds)) return (args.composioDraftIds as unknown[]).filter((x): x is string => typeof x === 'string' && !!x.trim());
  const tool = typeof args.tool === 'string' ? args.tool : '';
  const input = (args.input && typeof args.input === 'object' ? args.input : {}) as Record<string, unknown>;
  if (/(^|__)GMAIL_SEND_DRAFT$/i.test(tool) && typeof input.draft_id === 'string' && input.draft_id.trim()) return [input.draft_id.trim()];
  return [];
}

/** Every address in a header value: `Name <a@b>, c@d` → `['a@b', 'c@d']`. */
export function addressesOf(header: string | undefined): string[] {
  if (!header) return [];
  const out: string[] = [];
  for (const m of header.matchAll(/[^\s<>,;"']+@[^\s<>,;"']+/g)) out.push(m[0].toLowerCase());
  return [...new Set(out)];
}

/** Decode the HTML entities Gmail leaves in a snippet (`&#39;`, `&amp;` …). */
function unescapeSnippet(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/**
 * Parse a Composio proxy response for `GET users/me/drafts/{id}?format=metadata`. Returns null when the
 * payload is not a draft we can read (so the caller tries the next mailbox or gives up), and
 * `{ missing: true }` only on Gmail's own 404 — the one answer that means "this draft does not exist".
 * Split from the transport so it can be tested without a live account.
 */
export function parseDraftResponse(id: string, body: unknown): DraftSummary | null {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, any>;
  const data = (b.data && typeof b.data === 'object' ? b.data : {}) as Record<string, any>;
  const status = typeof b.status === 'number' ? b.status : typeof data.error?.code === 'number' ? data.error.code : 200;
  if (status === 404) return { id, to: [], cc: [], bcc: [], missing: true };
  const msg = data.message;
  if (!msg || typeof msg !== 'object') return null;
  const headers: Array<{ name?: string; value?: string }> = Array.isArray(msg.payload?.headers) ? msg.payload.headers : [];
  const h = (name: string): string | undefined => headers.find((x) => String(x?.name ?? '').toLowerCase() === name)?.value;
  const snippet = typeof msg.snippet === 'string' && msg.snippet.trim() ? unescapeSnippet(msg.snippet.trim()) : undefined;
  return {
    id,
    to: addressesOf(h('to')),
    cc: addressesOf(h('cc')),
    bcc: addressesOf(h('bcc')),
    ...(h('subject') ? { subject: h('subject') } : {}),
    ...(h('from') ? { from: h('from') } : {}),
    ...(snippet ? { snippet } : {}),
  };
}

/** Read one draft's metadata via Composio's proxy under `connectedAccountId`. Never throws; null = we
 *  could not tell (network, auth, an unexpected shape). */
export async function fetchGmailDraft(apiKey: string, connectedAccountId: string, id: string, timeoutMs = 8_000): Promise<DraftSummary | null> {
  if (!apiKey || !connectedAccountId || !/^[\w-]+$/.test(id)) return null;
  const q = ['To', 'Cc', 'Bcc', 'Subject', 'From'].map((n) => `metadataHeaders=${n}`).join('&');
  try {
    const res = await fetch(`${apiBase()}/api/v3/tools/execute/proxy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [COMPOSIO_KEY_HEADER]: apiKey },
      body: JSON.stringify({
        endpoint: `https://gmail.googleapis.com/gmail/v1/users/me/drafts/${encodeURIComponent(id)}?format=metadata&${q}`,
        method: 'GET',
        connected_account_id: connectedAccountId,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return parseDraftResponse(id, await res.json());
  } catch {
    return null;
  }
}

/**
 * Look a draft up across the mailboxes the send could leave from. A draft id belongs to ONE mailbox, so
 * with two Gmail accounts on a shelf the wrong one answers 404 — only call a draft missing when EVERY
 * account said so, never on the first 404.
 */
export async function findGmailDraft(apiKey: string, accountIds: string[], id: string): Promise<DraftSummary | null> {
  let missing: DraftSummary | null = null;
  let unknown = false;
  for (const ca of accountIds) {
    const got = await fetchGmailDraft(apiKey, ca, id);
    if (!got) { unknown = true; continue; } // could not ask this one — it may still hold the draft
    if (!got.missing) return got;
    missing = got;
  }
  return unknown ? null : missing;
}
