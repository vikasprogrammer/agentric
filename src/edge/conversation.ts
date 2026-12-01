// A NON-TECHNICAL view of a claude-code session.
//
// Claude Code writes a structured JSONL transcript per session (one file, named by the pinned
// `--session-id`, under `$CLAUDE_CONFIG_DIR/projects/<escaped-cwd>/<id>.jsonl`). agent-os already
// pins that id (`term_sessions.claude_session_id`), so we can locate the file by NAME alone —
// regardless of which agent workspace (cwd) the run used.
//
// This module turns that raw transcript (thinking blocks, tool_use JSON, tool_result payloads) into
// a clean chat timeline a support/sales/marketing user can read: plain message bubbles + friendly
// "activity" cards ("Sent a Slack message", "Read a file") instead of tool JSON. It is READ-ONLY and
// has no dependency on how the session is driven — the native chat UI and the ttyd terminal are two
// windows onto the same underlying run.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** A viewer-safe reference to a Library artifact an activity produced — enough for the chat UI to render
 *  an inline preview card (thumbnail for images, a titled tile + open-in-Library link for everything else).
 *  Resolved by the /conversation route from an activity's {@link ChatTurn} `artifactIds`; carries no
 *  share token. `raw` is the bytes URL (`/api/artifacts/<id>/raw`) for an `<img>`/`<video>`. */
export interface ChatArtifactRef {
  id: string;
  title: string;
  kind: string;
  mime: string;
  filename: string;
  isImage: boolean;
  isVideo: boolean;
  raw: string;
}

/** A viewer-safe reference to a Knowledge Base page an activity wrote (`kb_write`). The chat UI renders a
 *  titled tile deep-linking to `#/kb/<section>/<slug>`. Resolved by the /conversation route from the
 *  activity's `kbRefs`; a page the KB no longer has is dropped. */
export interface ChatKbRef {
  section: string;
  slug: string;
  title: string;
}

/** A viewer-safe reference to a hosted App an activity built or changed (`app_create` / `app_update`). The
 *  chat UI renders a tile deep-linking to `#/apps/<id>` (and, when published, an "open" link to the live
 *  app). Resolved by the /conversation route from the activity's `appIds`; an unknown id is dropped. */
export interface ChatAppRef {
  id: string;
  name: string;
  icon?: string;
  published: boolean;
}

/** One entry in the human-readable timeline. */
export type ChatTurn =
  | { kind: 'user'; text: string; ts: number; /** who sent it, when attributed (TerminalManager.attributeTurn) */ speaker?: string }
  | { kind: 'assistant'; text: string; ts: number }
  | {
      kind: 'activity';
      tool: string;
      /** friendly one-liner, e.g. "Sent a Slack message" */
      label: string;
      /** short human hint (a filename, a URL host, a query) — the UI may hide this behind a toggle */
      detail?: string;
      status: 'running' | 'ok' | 'error';
      /** Library artifact id(s) this activity produced (publish / image_generate / video_generate / …),
       *  parsed from the tool result. The /conversation route resolves these to rich {@link
       *  ChatArtifactRef} cards the chat UI renders inline; unresolvable ids are dropped there. */
      artifactIds?: string[];
      /** Tasks / goals / bets this activity created or changed (`task_create`, `bet_propose`, …) — ids
       *  from its INPUT and its result. Messages draws them as cards under the reply. */
      entityIds?: string[];
      /** KB page(s) this activity wrote (`kb_write`), captured from the tool INPUT (section/slug). */
      kbRefs?: { section: string; slug: string }[];
      /** Hosted app id(s) this activity built or changed (`app_create` / `app_update`), from the INPUT. */
      appIds?: string[];
      /** Resolved, viewer-filtered previews (populated by the /conversation route from {@link
       *  ChatArtifactRef}/{@link ChatKbRef}/{@link ChatAppRef}); absent in the raw transcript parse. */
      artifacts?: ChatArtifactRef[];
      kbPages?: ChatKbRef[];
      apps?: ChatAppRef[];
      ts: number;
    };

export interface Conversation {
  turns: ChatTurn[];
  /** true once we found and parsed a transcript file (false = the run hasn't written one yet) */
  found: boolean;
}

/** The config dir the SERVER's own claude would use — the box default a run with no pooled account writes under. */
export const claudeConfigDir = (): string => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');

/** Extra config dirs to search beyond the server's own. A session launched under a ROTATION-POOL account
 *  runs with `CLAUDE_CONFIG_DIR=<account dir>`, so claude writes its transcript under THAT dir's
 *  `projects/` — a place the server, which resolves paths from its own environment, would never look.
 *  The terminal manager registers each pooled dir (at boot and whenever one is selected for a launch).
 *  A Set because registration is idempotent and called on every launch; filenames are claude session
 *  UUIDs, so widening the search can't collide across accounts or tenants. */
const extraRoots = new Set<string>();

/** Declare a credential dir whose `projects/` may hold session transcripts. Idempotent; ignores empties. */
export function registerTranscriptRoot(dir: string | undefined | null): void {
  if (dir) extraRoots.add(dir);
}

/**
 * Whether a transcript file holds any conversation at all — one `user` or `assistant` entry. A copy can
 * exist with none (only metadata lines, or empty), and that copy is a trap: `claude --resume <id>` answers
 * "No conversation found", while `claude --session-id <id>` refuses the id as "already in use" because
 * the file exists. The launcher tries one then the other, so the session can never be reopened.
 * `undefined` = could not read it: callers must treat that as "may hold turns", never as empty, because
 * "empty" licenses setting the file aside. Reads a small first chunk, then 64 KB ones, stopping at the
 * first hit, so a long transcript costs one small read.
 */
export function transcriptHasTurns(file: string): boolean | undefined {
  const re = /"type"\s*:\s*"(?:user|assistant)"/;
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    let buf = Buffer.allocUnsafe(8 * 1024);
    let tail = '';
    let n: number;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      const text = tail + buf.subarray(0, n).toString('utf8');
      if (re.test(text)) return true;
      tail = text.slice(-64); // a match split across two chunks
      if (buf.length < 64 * 1024) buf = Buffer.allocUnsafe(64 * 1024);
    }
    return false;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* already closed */ }
  }
}

/** The copy of `<claudeSessionId>.jsonl` under ONE root's `projects/`, if it has one. */
export function transcriptInRoot(root: string, claudeSessionId: string): string | undefined {
  const projects = path.join(root, 'projects');
  let dirs: string[];
  try { dirs = fs.readdirSync(projects); } catch { return undefined; }
  for (const d of dirs) {
    const candidate = path.join(projects, d, `${claudeSessionId}.jsonl`);
    try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* not in this project dir */ }
  }
  return undefined;
}

/**
 * Locate `<claudeSessionId>.jsonl`. The filename is unique per root, so cwd escaping is irrelevant — but
 * the SAME id can exist in SEVERAL roots, and that is the whole subtlety here.
 *
 * A conversation is resumed across runs (`--resume` keeps one claude session id over many agent-os
 * sessions), and rotation can put two of those runs under different credential dirs. Claude writes its
 * transcript under whichever `CLAUDE_CONFIG_DIR` the run had, so a resumed run leaves a SECOND file with
 * the same name under the new account's root while the old copy — frozen at the moment that earlier run
 * ended — stays behind in the old one.
 *
 * This used to return the first root that had a copy, always starting with the server's own `~/.claude`.
 * Live consequence (instawp, 2026-09-09): a run that did $14.93 of real work under the pooled `tools`
 * account was judged by a stale 19-line copy in the box-default root whose last line was
 * `authentication_failed · Login expired`. Teardown read that as "this account's token is bad" and
 * DISABLED `tools` — the last usable account in the pool — after which every session fell back to the
 * box default, whose login really was dead, and 14 hours of runs died at $0 with no alert.
 *
 * So: gather every copy and answer with the one that actually describes the run being asked about —
 * `preferRoot` (the credential dir the run used) when it has a copy, else the most recently modified.
 * Among copies OUTSIDE the preferred root, one with no conversation in it ({@link transcriptHasTurns})
 * describes nothing, so a copy that may hold turns beats it. The preferred root still wins outright:
 * `preferRoot` is how account-blame callers judge a run by its OWN copy, never another account's.
 */
export function findTranscript(claudeSessionId: string, opts: { preferRoot?: string } = {}): string | undefined {
  const wanted = `${claudeSessionId}.jsonl`;
  const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const prefer = opts.preferRoot ? real(opts.preferRoot) : undefined;
  const hits: { file: string; mtimeMs: number; preferred: boolean }[] = [];
  for (const root of [claudeConfigDir(), ...extraRoots]) {
    const projects = path.join(root, 'projects');
    let dirs: string[];
    try {
      dirs = fs.readdirSync(projects);
    } catch {
      continue;
    }
    const preferred = prefer !== undefined && real(root) === prefer;
    for (const d of dirs) {
      const candidate = path.join(projects, d, wanted);
      // `throwIfNoEntry: false` matters: nearly every probe here misses, and a miss that THROWS builds an
      // Error with a stack — ~60 of them per root per lookup. That made each lookup ~10 ms on a tenant
      // with several account roots, and the Messages sidebar does one per conversation, per socket tick.
      let st: fs.Stats | undefined;
      try { st = fs.statSync(candidate, { throwIfNoEntry: false }); } catch { continue; }
      if (!st) continue;
      hits.push({ file: candidate, mtimeMs: st.mtimeMs, preferred });
      break; // one copy per root — the id is unique within it
    }
  }
  if (!hits.length) return undefined;
  let pool = hits.some((h) => h.preferred) ? hits.filter((h) => h.preferred) : hits;
  if (pool.length > 1) {
    const withTurns = pool.filter((h) => transcriptHasTurns(h.file) !== false);
    if (withTurns.length) pool = withTurns;
  }
  return pool.reduce((a, b) => (b.mtimeMs > a.mtimeMs ? b : a)).file;
}

/** "slack_send" / "getFileContent" → "Slack send" / "Get file content" — last-resort humanizer. */
function humanize(raw: string): string {
  const words = raw
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const basename = (p: unknown): string | undefined =>
  typeof p === 'string' && p ? p.split('/').pop() || p : undefined;

const host = (u: unknown): string | undefined => {
  if (typeof u !== 'string') return undefined;
  try {
    return new URL(u).host;
  } catch {
    return u.slice(0, 60);
  }
};

const clip = (s: unknown, n = 80): string | undefined =>
  typeof s === 'string' && s ? (s.length > n ? s.slice(0, n) + '…' : s) : undefined;

/** Strip the `mcp__<server>__` wrapper off an agent-os MCP tool name (`mcp__aos__publish` → `publish`);
 *  a plain built-in name (`Bash`) passes through unchanged. */
function bareName(name: string): string {
  const mcp = name.match(/^mcp__[^_]*(?:_[^_]+)*__(.+)$/) || name.match(/^mcp__.+?__(.+)$/);
  return mcp ? mcp[1] : name;
}

/** Map a tool_use block to a friendly label + short detail, tuned for a non-technical reader. */
function friendlyTool(name: string, input: Record<string, unknown>): { label: string; detail?: string } {
  switch (name) {
    case 'Bash':
      return { label: 'Ran a command', detail: clip(input.command) };
    case 'Read':
      return { label: 'Read a file', detail: basename(input.file_path) };
    case 'Edit':
    case 'Write':
    case 'NotebookEdit':
      return { label: 'Updated a file', detail: basename(input.file_path) };
    case 'Grep':
    case 'Glob':
      return { label: 'Searched the files', detail: clip(input.pattern) };
    case 'WebFetch':
      return { label: 'Read a web page', detail: host(input.url) };
    case 'WebSearch':
      return { label: 'Searched the web', detail: clip(input.query) };
    case 'Task':
    case 'Agent':
      return { label: 'Asked a helper to dig in', detail: clip(input.description) };
    case 'ToolSearch':
      return { label: 'Looked up the tools it needs' };
    case 'TodoWrite':
      return { label: 'Updated its plan' };
  }
  // agent-os MCP tools arrive as mcp__<server>__<tool>.
  const bare = bareName(name);
  if (/^slack_/.test(bare)) return { label: 'Sent a Slack message', detail: clip(input.text ?? input.message ?? input.channel) };
  if (/^discord_/.test(bare)) return { label: 'Sent a Discord message', detail: clip(input.content ?? input.message) };
  if (/^(remember|recall|revise|forget)$/.test(bare)) return { label: 'Used its memory' };
  if (bare === 'kb_write' || bare === 'kb_edit') return { label: 'Updated the knowledge base', detail: clip(input.title ?? input.slug) };
  if (/^kb_/.test(bare)) return { label: 'Used the knowledge base', detail: clip(input.query ?? input.slug ?? input.title) };
  if (/^task_/.test(bare)) return { label: 'Updated the task board', detail: clip(input.title) };
  if (bare === 'app_create') return { label: 'Built an app', detail: clip(input.name ?? input.id) };
  if (bare === 'app_update') return { label: 'Updated an app', detail: clip(input.id) };
  // Artifact-producing tools: keep a distinct label so the inline artifact card reads naturally under it.
  if (bare === 'publish') return { label: 'Published to the Library', detail: clip(input.title ?? basename(input.path)) };
  if (bare === 'image_generate') return { label: 'Created an image', detail: clip(input.prompt) };
  if (bare === 'image_edit') return { label: 'Edited an image', detail: clip(input.prompt ?? input.operation) };
  if (bare === 'video_generate') return { label: 'Created a video', detail: clip(input.prompt) };
  if (/^(report|update|notify)$/.test(bare)) return { label: 'Posted an update' };
  if (bare === 'ask') return { label: 'Asked a question', detail: clip(input.question) };
  if (/^secret_/.test(bare)) return { label: 'Used a stored credential', detail: clip(input.key) };
  if (bare === 'directory_lookup') return { label: 'Looked someone up' };
  return { label: humanize(bare), detail: clip((input as any).query ?? (input as any).title) };
}

/** Bare (mcp-stripped) names of tools whose result yields Library artifact id(s) we render inline. */
const ARTIFACT_TOOLS = new Set(['publish', 'image_generate', 'image_edit', 'video_generate']);
/** Tools that CREATE or CHANGE a task, goal or bet — the ones whose subject deserves a card in the chat.
 *  Deliberately not the list/get tools: reading twenty tasks is not twenty cards. */
const ENTITY_TOOLS = new Set(['task_create', 'task_update', 'task_claim', 'task_dispatch', 'task_attach', 'bet_propose', 'bet_update', 'goal_measure']);
/** A task, goal, bet, automation or KB-page id as the id registry mints them (`src/id.ts`). */
export const ENTITY_ID_RE = /\b(?:tsk|goal|bet|au|kbp)_[0-9a-f]{8,}\b/g;
export function extractEntityIds(text: string): string[] { return [...new Set(text.match(ENTITY_ID_RE) ?? [])]; }

/** From a tool_use's bare name + INPUT, derive the KB / app reference(s) that call SUCCEEDS produces — the
 *  keys (section/slug, app id) live in the input, so unlike artifact ids we needn't parse the result text.
 *  Attached to the activity card at tool_use time and cleared if the tool_result comes back an error. */
function refsFromInput(bare: string, input: Record<string, unknown>): { kbRefs?: { section: string; slug: string }[]; appIds?: string[] } {
  if (bare === 'kb_write' || bare === 'kb_edit') {
    const section = typeof input.section === 'string' ? input.section.trim() : '';
    const slug = typeof input.slug === 'string' ? input.slug.trim() : '';
    if (section && slug) return { kbRefs: [{ section, slug }] };
  }
  if (bare === 'app_create' || bare === 'app_update') {
    const id = typeof input.id === 'string' ? input.id.trim().toLowerCase() : '';
    if (id) return { appIds: [id] };
  }
  return {};
}

/** Flatten a tool_result's `content` (string, or an array of `{type:'text',text}` blocks) to plain text. */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === 'object' && (b as any).type === 'text' ? String((b as any).text ?? '') : ''))
      .join('\n');
  }
  return '';
}

/** Pull Library artifact ids out of a tool result. New ids are prefixed (`art_<hex>`); this deliberately
 *  matches only the prefixed form (all publish/generate outputs mint prefixed ids), so we never mistake a
 *  stray hex token for an id. De-duped, order preserved. */
function extractArtifactIds(text: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(/\bart_[0-9a-f]+\b/g)) {
    if (!seen.has(m[0])) { seen.add(m[0]); ids.push(m[0]); }
  }
  return ids;
}

/** Parse a claude transcript line's `message.content` into ordered turns; merge tool results by id. */
export function readConversation(claudeSessionId: string): Conversation {
  const file = findTranscript(claudeSessionId);
  if (!file) return { turns: [], found: false };

  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return { turns: [], found: false };
  }
  return parseConversationText(raw);
}

/**
 * A transcript FILE read with a byte ceiling: under `maxBytes` the whole thing, over it the first
 * `headBytes` and the last `maxBytes - headBytes`, cut at line boundaries (a sliced first/last line is
 * dropped, never half-parsed). For BACKGROUND readers only — the session search indexer — which must not
 * block the event loop: a days-long transcript is tens of MB (89 MB on a live tenant; 4.1 s to parse on
 * a 2 GB box), and the console's own on-demand read keeps using {@link readConversation}.
 */
export function readConversationBounded(file: string, maxBytes: number, headBytes: number): Conversation {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    if (size <= maxBytes) return parseConversationText(fs.readFileSync(fd, 'utf8'));
    const slice = (start: number, len: number): string => {
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd!, buf, 0, len, start);
      return buf.subarray(0, n).toString('utf8');
    };
    const head = slice(0, headBytes);
    const tail = slice(size - (maxBytes - headBytes), maxBytes - headBytes);
    const headLines = head.slice(0, head.lastIndexOf('\n') + 1);
    const tailLines = tail.slice(tail.indexOf('\n') + 1);
    return parseConversationText(headLines + tailLines);
  } catch {
    return { turns: [], found: false };
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* already closed */ }
  }
}

/** The line parser behind {@link readConversation}: JSONL transcript text → ordered turns. */
export function parseConversationText(raw: string): Conversation {
  const turns: ChatTurn[] = [];
  // tool_use_id → index in `turns`, so the tool_result on the NEXT user message resolves the card.
  const activityById = new Map<string, number>();

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o.type !== 'assistant' && o.type !== 'user') continue;
    const ts = Date.parse(o.timestamp) || 0;
    const content = o.message?.content;

    if (typeof content === 'string') {
      const text = content.trim();
      if (text) turns.push({ kind: o.type === 'user' ? 'user' : 'assistant', text, ts });
      continue;
    }
    if (!Array.isArray(content)) continue;

    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text') {
        const text = String(b.text || '').trim();
        if (text) turns.push({ kind: o.type === 'user' ? 'user' : 'assistant', text, ts });
      } else if (b.type === 'tool_use') {
        const rawName = String(b.name || '');
        const input = (b.input || {}) as Record<string, unknown>;
        const { label, detail } = friendlyTool(rawName, input);
        activityById.set(String(b.id), turns.length);
        // KB / app refs come from the INPUT (the section/slug or app id) — attach them optimistically now;
        // a failed tool_result clears them below so a broken write never shows a card.
        const { kbRefs, appIds } = refsFromInput(bareName(rawName), input);
        const entityIds = ENTITY_TOOLS.has(bareName(rawName)) ? extractEntityIds(JSON.stringify(input ?? {})) : [];
        turns.push({ kind: 'activity', tool: rawName, label, detail, status: 'running', kbRefs, appIds, ts, ...(entityIds.length ? { entityIds } : {}) });
      } else if (b.type === 'tool_result') {
        const idx = activityById.get(String(b.tool_use_id));
        if (idx != null) {
          const card = turns[idx];
          if (card && card.kind === 'activity') {
            card.status = b.is_error ? 'error' : 'ok';
            if (b.is_error) {
              // The write failed — drop the optimistic KB/app refs so no card is shown.
              delete card.kbRefs;
              delete card.appIds;
              delete card.entityIds;
            } else if (ENTITY_TOOLS.has(bareName(card.tool))) {
              // A new task's id only exists in the RESULT; an updated one's is already in from the input.
              const ids = [...new Set([...(card.entityIds ?? []), ...extractEntityIds(resultText(b.content))])];
              if (ids.length) card.entityIds = ids;
            } else if (ARTIFACT_TOOLS.has(bareName(card.tool))) {
              // Artifact-producing tool that succeeded → capture the Library id(s) it returned, so the
              // route can resolve them into inline preview cards.
              const ids = extractArtifactIds(resultText(b.content));
              if (ids.length) card.artifactIds = ids;
            }
          }
        }
      }
      // thinking blocks are deliberately dropped — noise for a non-technical reader.
    }
  }

  return { turns, found: true };
}
