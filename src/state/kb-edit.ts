/**
 * Small edits to big KB pages — the write planner behind `kb_write` and `kb_edit`.
 *
 * `kb_write` replaces a whole page, so before this module the only way for an agent to add two lines to
 * a 149k-char page was to retype all 149k chars in one tool call. Live on globex (operations/kpi-definitions,
 * 2026-12-01) that failed over and over: revs 23/25/27/30/36 were a placeholder or a literal `$(cat …)`
 * (tool args are not shell-expanded) saved over the page, and revs 53/54 stacked `kb_read` headers on top
 * of the body because the read output was pasted back as content. A human finally made the edit by hand.
 *
 * So a write is now planned against the CURRENT page:
 *  - **patch** — anchored `edits` (the harness `Edit` contract: each `oldString` occurs exactly once) and/or
 *    `append` (optionally at the end of the section under `underHeading`). The agent sends only the change.
 *  - **replace** — the old full-body path, now guarded: a write that deletes most of an existing page needs
 *    `confirmRewrite`, and `kb_read`'s own header lines are stripped from the top of a body.
 *  - `baseRev` turns a stale read into a conflict instead of a silent clobber, for either shape.
 *
 * Pure (no DB, no I/O) so it is testable in isolation; the route owns loading the page and the write.
 */
import * as fs from 'fs';
import * as path from 'path';

export interface KbEdit { oldString: string; newString: string }

export interface KbWriteRequest {
  body?: unknown;            // full replacement
  edits?: unknown;           // [{ oldString, newString }]
  append?: unknown;          // text added at the end (or at the end of `underHeading`'s section)
  underHeading?: unknown;    // heading text (with or without leading #s) the append goes under
  baseRev?: unknown;         // the rev the caller read; a mismatch is a conflict
  confirmRewrite?: unknown;  // true = "yes, I mean to delete most of this page"
}

export type KbWritePlan =
  | { ok: true; body: string; mode: 'create' | 'replace' | 'patch'; notes: string[] }
  | { ok: false; error: string; conflict?: boolean };

/** A full-body rewrite that removes more than this share of an existing page needs `confirmRewrite`. */
export const KB_SHRINK_LIMIT = 0.4;
/** …but only once the page is big enough for the share to mean something. */
export const KB_SHRINK_MIN_CHARS = 2_000;

/**
 * The header line(s) `kb_read` prints above a page — both the current format and the pre-v0.495 one
 * (`# Title  (section/slug, rev N)` + console link + optional `tags:` line). Matched only at the very top
 * of a submitted body, repeatedly, so stacked headers from several paste-backs all come off.
 */
const READ_HEADER_LINE = [
  /^\[kb page [^\]]*\]\s*$/,                                  // current: [kb page section/slug · rev N · …]
  /^─{3,}.*─{3,}\s*$/,                                        // current: the ──── page body ──── fence
  /^# .*\(\s*[a-z0-9][a-z0-9/-]*\/[a-z0-9-]+,\s*rev \d+\)\s*$/, // legacy: # Title  (section/slug, rev N)
  /^https?:\/\/\S+#\/kb\/\S*\s*$/,                             // legacy: the console link line
  /^tags: .*$/,                                               // legacy: tags line (only directly under a header)
];

export function stripReadHeaders(body: string): { body: string; stripped: number } {
  let lines = body.split('\n');
  let stripped = 0;
  for (;;) {
    // Skip leading blank lines, then require a header-ish first line (not a bare tags:/link line).
    let i = 0;
    while (i < lines.length && !lines[i].trim()) i++;
    const first = lines[i] ?? '';
    if (!(READ_HEADER_LINE[0].test(first) || READ_HEADER_LINE[2].test(first))) break;
    let j = i + 1;
    while (j < lines.length && (READ_HEADER_LINE.some((re) => re.test(lines[j])) || (!lines[j].trim() && j === i + 1))) {
      if (READ_HEADER_LINE[0].test(lines[j]) || READ_HEADER_LINE[2].test(lines[j])) break; // next stacked header
      j++;
    }
    lines = lines.slice(j);
    stripped++;
  }
  return { body: stripped ? lines.join('\n').replace(/^\s*\n/, '') : body, stripped };
}

function headingText(line: string): { level: number; text: string } | null {
  const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
  return m ? { level: m[1].length, text: m[2].trim() } : null;
}

/** Insert `text` at the end of the section headed `heading` (before the next heading of the same or higher level). */
function appendUnder(current: string, heading: string, text: string): { ok: true; body: string } | { ok: false; error: string } {
  const want = heading.replace(/^#+\s*/, '').trim().toLowerCase();
  const lines = current.split('\n');
  let inFence = false;
  const hits: { idx: number; level: number }[] = [];
  const heads: { idx: number; level: number }[] = [];
  lines.forEach((l, idx) => {
    if (/^\s*(```|~~~)/.test(l)) inFence = !inFence;
    if (inFence) return;
    const h = headingText(l);
    if (!h) return;
    heads.push({ idx, level: h.level });
    if (h.text.toLowerCase() === want) hits.push({ idx, level: h.level });
  });
  if (!hits.length) return { ok: false, error: `underHeading "${heading}" was not found on the page. Use kb_read({ outline: true }) to list its headings.` };
  if (hits.length > 1) return { ok: false, error: `underHeading "${heading}" matches ${hits.length} headings — use edits with a unique anchor instead.` };
  const h = hits[0];
  const next = heads.find((x) => x.idx > h.idx && x.level <= h.level);
  let end = next ? next.idx : lines.length; // insert before this line
  while (end > h.idx + 1 && !lines[end - 1].trim()) end--; // tuck in after the section's last non-blank line
  const add = text.replace(/^\s*\n/, '').replace(/\s*$/, '').split('\n');
  // The lines after `end` are the section's original trailing blank(s) + the next heading, so the
  // spacing before the next section is preserved exactly as it was.
  return { ok: true, body: [...lines.slice(0, end), ...add, ...lines.slice(end)].join('\n') };
}

export function planKbWrite(current: { body: string; rev: number } | null, req: KbWriteRequest): KbWritePlan {
  const hasBody = req.body !== undefined && req.body !== null;
  const hasEdits = req.edits !== undefined && req.edits !== null;
  const hasAppend = req.append !== undefined && req.append !== null && String(req.append).trim() !== '';
  if (hasBody && (hasEdits || hasAppend)) return { ok: false, error: 'pass either body (full replacement) or edits/append (a patch) — not both' };
  if (!hasBody && !hasEdits && !hasAppend) return { ok: false, error: 'nothing to write — pass body, edits or append' };
  if (req.underHeading !== undefined && !hasAppend) return { ok: false, error: 'underHeading only applies to append' };

  if (req.baseRev !== undefined && req.baseRev !== null) {
    const base = Number(req.baseRev);
    if (!Number.isInteger(base) || base < 0) return { ok: false, error: 'baseRev must be a revision number' };
    const cur = current?.rev ?? 0;
    if (base !== cur) {
      return { ok: false, conflict: true, error: `conflict: the page is at rev ${cur}, you read rev ${base}. Re-read it (kb_read) and apply your change to the current text.` };
    }
  }

  const notes: string[] = [];
  if (hasBody) {
    let body = String(req.body);
    const s = stripReadHeaders(body);
    if (s.stripped) { body = s.body; notes.push(`removed ${s.stripped} kb_read header block${s.stripped === 1 ? '' : 's'} from the top of the body (that is tool output, not page content)`); }
    if (!current) return { ok: true, body, mode: 'create', notes };
    const before = current.body.length;
    const removed = before ? Math.max(0, before - body.length) / before : 0;
    if (before >= KB_SHRINK_MIN_CHARS && removed > KB_SHRINK_LIMIT && req.confirmRewrite !== true) {
      const shellHint = /\$\(|`cat |<\.\.\.>|\.\.\.\s*(rest|unchanged|same)/i.test(body)
        ? ' Tool arguments are NOT shell-expanded — a `$(cat …)` or a placeholder is saved literally. To write from a file, pass `file` instead of body.'
        : '';
      return {
        ok: false,
        error: `refused: this replaces the page with ${body.length} chars, deleting ${Math.round(removed * 100)}% of it (${before} → ${body.length}). ` +
          `To change part of a page use kb_edit (edits / append) so you send only the change.${shellHint} ` +
          `If you really mean to cut the page down, retry with confirmRewrite: true.`,
      };
    }
    return { ok: true, body, mode: 'replace', notes };
  }

  // ── patch ──
  if (!current) {
    if (hasEdits) return { ok: false, error: 'the page does not exist yet — create it with kb_write (body), or use append alone' };
    if (req.underHeading !== undefined) return { ok: false, error: 'the page does not exist yet, so it has no heading to append under' };
    return { ok: true, body: String(req.append).replace(/^\s*\n/, '').replace(/\s*$/, '') + '\n', mode: 'create', notes };
  }
  let text = current.body;
  if (hasEdits) {
    if (!Array.isArray(req.edits)) return { ok: false, error: 'edits must be an array of { oldString, newString }' };
    if (!req.edits.length) return { ok: false, error: 'edits is empty — pass at least one { oldString, newString }' };
    for (const [i, raw] of req.edits.entries()) {
      const e = (raw ?? {}) as Partial<KbEdit>;
      const oldString = String(e.oldString ?? '');
      const newString = String(e.newString ?? '');
      if (!oldString) return { ok: false, error: `edits[${i}]: oldString is required (use append to add text)` };
      if (oldString === newString) return { ok: false, error: `edits[${i}]: oldString and newString are identical — nothing to change` };
      const first = text.indexOf(oldString);
      if (first === -1) return { ok: false, error: `edits[${i}]: oldString was not found on the page (rev ${current.rev}). Copy it exactly from kb_read — whitespace counts.` };
      if (text.indexOf(oldString, first + 1) !== -1) return { ok: false, error: `edits[${i}]: oldString matches more than once — include enough surrounding text to make it unique.` };
      text = text.slice(0, first) + newString + text.slice(first + oldString.length);
    }
  }
  if (hasAppend) {
    const add = String(req.append);
    if (req.underHeading !== undefined && String(req.underHeading).trim()) {
      const r = appendUnder(text, String(req.underHeading), add);
      if (!r.ok) return r;
      text = r.body;
    } else {
      text = text.replace(/\s*$/, '') + '\n\n' + add.replace(/^\s*\n/, '').replace(/\s*$/, '') + '\n';
    }
  }
  if (text === current.body) return { ok: false, error: 'the edit leaves the page unchanged' };
  return { ok: true, body: text, mode: 'patch', notes };
}

/** A page's headings with 1-based line numbers — the map an agent pages a big page by. */
export function kbOutline(body: string): { line: number; level: number; text: string }[] {
  const out: { line: number; level: number; text: string }[] = [];
  let inFence = false;
  body.split('\n').forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) inFence = !inFence;
    if (inFence) return;
    const h = headingText(l);
    if (h) out.push({ line: i + 1, level: h.level, text: h.text });
  });
  return out;
}

/** The lines of one section (its heading through the line before the next same-or-higher heading). */
export function kbSection(body: string, heading: string): { startLine: number; text: string } | { error: string } {
  const want = heading.replace(/^#+\s*/, '').trim().toLowerCase();
  const outline = kbOutline(body);
  const hits = outline.filter((h) => h.text.toLowerCase() === want);
  if (!hits.length) return { error: `no heading "${heading}" on this page` };
  if (hits.length > 1) return { error: `"${heading}" matches ${hits.length} headings — page by offset/limit instead` };
  const h = hits[0];
  const next = outline.find((x) => x.line > h.line && x.level <= h.level);
  const lines = body.split('\n');
  return { startLine: h.line, text: lines.slice(h.line - 1, next ? next.line - 1 : lines.length).join('\n').replace(/\s*$/, '') };
}

/** Largest file `kb_write({ file })` will read — far above any sane page, well below a mistake. */
export const KB_FILE_MAX_BYTES = 2 * 1024 * 1024;
const KB_FILE_EXTS = new Set(['.md', '.markdown', '.txt']);

/**
 * Read the body for `kb_write({ file })` from the agent's OWN working folder — the escape from retyping a
 * huge page inline (the agent writes the new page with its file tools, then points kb_write at it).
 *
 * Deliberately narrow, because a KB page is shared tenant-wide and this reads with the SERVER's
 * filesystem rights: the path must resolve (after symlinks) inside `agentDir`, no segment may be a
 * dot-folder (`.claude/`, `.inbox/` — config + other people's uploads), and only markdown/text files are
 * read. Anything else is the shell protected-read guard's territory and is not worth a second door.
 */
export function readKbSourceFile(agentDir: string, p: string): { ok: true; body: string; rel: string } | { ok: false; error: string } {
  const raw = String(p || '').trim();
  if (!raw) return { ok: false, error: 'file is empty' };
  let root: string;
  try { root = fs.realpathSync(agentDir); } catch { return { ok: false, error: 'agent has no working folder' }; }
  const within = (x: string) => x === root || x.startsWith(root + path.sep);
  const target = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
  let real: string;
  try { real = fs.realpathSync(target); } catch {
    // macOS: an absolute path given via a symlinked prefix (/var → /private/var) still counts if it lands inside.
    return { ok: false, error: `file not found: ${raw} (it must be inside your working folder)` };
  }
  if (!within(real)) return { ok: false, error: 'file must be inside your working folder' };
  const rel = path.relative(root, real);
  if (rel.split(path.sep).some((seg) => seg.startsWith('.'))) return { ok: false, error: 'file may not be in a hidden (dot) folder' };
  if (!KB_FILE_EXTS.has(path.extname(real).toLowerCase())) return { ok: false, error: 'file must be .md, .markdown or .txt' };
  let st: fs.Stats;
  try { st = fs.statSync(real); } catch { return { ok: false, error: 'file not found' }; }
  if (!st.isFile()) return { ok: false, error: 'not a file' };
  if (st.size > KB_FILE_MAX_BYTES) return { ok: false, error: `file is ${st.size} bytes — the limit is ${KB_FILE_MAX_BYTES}` };
  const buf = fs.readFileSync(real);
  if (buf.includes(0)) return { ok: false, error: 'file is not text' };
  return { ok: true, body: buf.toString('utf8'), rel };
}
