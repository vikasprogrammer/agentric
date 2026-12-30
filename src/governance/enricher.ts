/**
 * The ENRICHER — turns a raw tool call into the *facts* the policy rules read.
 *
 * Governance principle 3 (docs/governance-model.md): split the classifier from the policy. Policy is
 * declarative data ("amountUsd > $cap → never"); deciding *what an action really is* — parsing
 * destructive SQL, telling a bulk delete from a single one, finding the dollar amount — is code, and
 * it must be case-insensitive and look INSIDE arguments. That code lives here, server-side and
 * unit-tested (scripts/governance-conformance.cjs), NOT smeared across the bash gate-hook.
 *
 * The gate-hook is now dumb transport: it sends `{ tool, input }` (the raw Claude tool name + full
 * tool_input) and `enrichArgs` computes the booleans/numbers the JSON ruleset matches on:
 *   - destructive  → irreversible op (the never tier denies it): drop/truncate db, DELETE without
 *                    WHERE, rm -rf, mkfs, dd, terraform destroy, kubectl delete, force-push; and by
 *                    name a connector delete_site / drop_*.
 *   - risky        → a mutation that needs approval (create/send/update/delete/pay/… verbs, or a
 *                    shell command touching stripe/deploy/prod/…).
 *   - amountUsd    → a USD figure pulled from the call (for the money cap).
 *   - deleteCount  → how many items a delete affects (for the bulk-delete cap).
 *   - outsideWorkdir → for a file.write, whether the target path is OUTSIDE the agent's own folder
 *                    (in-folder edits are the agent's own work; writing elsewhere is a real side effect).
 *
 * Detection is deliberately CONSERVATIVE on the numeric facts: we'd rather miss a fact (and fall back
 * to the risky→approval path) than fabricate one and deny legitimate work. Caller-supplied facts win
 * if already truthy, so a structured caller (a test, the policy_check tool) can assert them directly.
 *
 * Known limit (documented): we still can't see what we're not given. If a tool hides destructive
 * intent behind opaque/encoded arguments, only the executing layer truly knows — defense in depth
 * (least privilege, recoverability) remains the backstop, not this one function.
 */
import * as path from 'node:path';
import { ApprovalLevel, EnrichPattern, Role, canApprove } from '../types';
import { computeHostFacts, type HostGrant } from './host-match';
import { screenInjection } from './semantic-guard';
import { shellEffectText } from './effect-text';
import type { ScriptBody } from './script-bodies';
import { isReviewableDelete } from './delete-scope';

// A force push that can clobber someone else's commits. `--force-with-lease` / `--force-if-includes`
// are the SAFE forms (they refuse when the remote moved) and are what an agent rebasing its own PR
// branch types — 9 of 183 fleet denies in 2026-11 were exactly that. The flag may sit anywhere after
// `push` (`git push origin br --force` slipped past the old `push\s+(--force|-f)`).
const FORCE_PUSH = /\bgit\s+push\b[^\n;&|]*?\s(?:--force(?![-=\w])|-f(?![-\w]))/i;
// SQL TRUNCATE as a STATEMENT — `TRUNCATE TABLE x`, or `truncate x` opening a statement (after a quote,
// `;`, `(` or a line start). The bare word was the single noisiest pattern on the fleet: a Tailwind
// `class="truncate"`, Python `f.truncate()`, `truncate -s 2G file`, a `# truncate notes` comment.
const SQL_TRUNCATE = /\btruncate\s+table\b|(?:^|[;"'`(])[ \t]*truncate\s+(?!-)[\w`."$]+[ \t]*(?:[;"'`)]|$)/im;
// `dd` is destructive when it WRITES A DEVICE (`of=/dev/sda`). `dd if=/dev/zero of=./big bs=1M` is a
// file write (disk benchmarks, test fixtures) and `dd if=/dev/sda of=img` only reads one.
const DD_DEVICE = /\bdd\b[^\n;&|]*\bof=\/dev\/(?!null\b|zero\b|stdout\b|stderr\b|fd\/)/i;
const DESTRUCTIVE: RegExp[] = [
  /\bdrop\s+(database|table|schema)\b/i,
  SQL_TRUNCATE,
  /\bdelete\s+from\b(?![\s\S]*\bwhere\b)/i, // DELETE FROM ... with no WHERE → whole-table wipe
  /\bmkfs\b/i,
  DD_DEVICE,
  /\bterraform\s+destroy\b/i,
  /\bkubectl\s+delete\b/i,
  FORCE_PUSH,
];
// The SQL patterns above, applied to a CONNECTOR call's input. Prose fields are skipped for these:
// a ClickUp task whose description says "delete from bank" or a Google Doc mentioning DROP TABLE is
// text, not a query (2 fleet denies). A SQL tool's `query`/`sql`/`statement` field is still scanned.
const SQL_DESTRUCTIVE = new Set<RegExp>([DESTRUCTIVE[0], SQL_TRUNCATE, DESTRUCTIVE[2]]);
const PROSE_KEY = /^(description|markdown|markdown_text|text|content|body|html|plain_text|notes?|comment|comment_text|name|title|summary|message|subject|caption)$/i;
// What a script BODY an agent runs may contribute (script-bodies.ts). Deliberately narrower than a typed
// command: the unambiguous destructive ops only. Two built-in heuristics are left out because they over-
// fired on a week of real globex traffic (1,700+ flips, 2026-09-29): the `rm -rf` path check can't
// resolve the `rm -rf "$tmp"` cleanup every script ends with, and the RISKY_SHELL keywords
// (`delete`/`prod`/`deploy`) are everywhere in a multi-purpose tool script. A bare `truncate` is also
// out — in code it's `Str::truncate()`, `truncate -s 0 log` — only `TRUNCATE TABLE` counts.
const SCRIPT_DESTRUCTIVE: RegExp[] = [
  /\bdrop\s+(database|table|schema)\b/i,
  /\btruncate\s+table\b/i,
  /\bmkfs\b/i,
  DD_DEVICE,
  /\bterraform\s+destroy\b/i,
  /\bkubectl\s+delete\b/i,
  FORCE_PUSH,
];
// `rm -rf` is handled separately (path-aware, below): deleting a scratch/tmp/relative dir is routine
// agent work, so it's destructive ONLY when a target is a real system/absolute path or unresolvable.
// `(?<![\w-])` keeps `docker run --rm -v …` from reading as an `rm` call; `rmCalls` also drops `docker
// rm`/`git rm`/`docker network rm` (a container, an index entry — not a recursive file delete).
const RM_RF = /(?<![\w-])rm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-r\b|-R\b|--recursive\b)/i;
const DESTRUCTIVE_TOOL = /delete_site|drop_database|drop_table|drop_schema/i;
const MUTATION_TOOL = /create|send|update|delete|remove|write|post|put|patch|merge|publish|upload|deploy|pay|refund|archive|invite|execute/i;
// Risky-shell keywords, but NOT when they're part of a hyphenated flag or compound token: the lookarounds
// exclude a leading/trailing `-` so `gh pr merge --delete-branch`, `deploy-preview`, `--prod` don't trip
// (a flag name isn't a destructive verb — #139), while `drop table`, `sudo systemctl restart`, `kubectl
// delete` still match. `\w` in the lookarounds just mirrors the word-boundary these keywords already had.
const RISKY_SHELL = /(?<![-\w])(stripe|refund|deploy|prod|drop|delete|kubectl|systemctl|shutdown)(?![-\w])/i;
const AMOUNT_KEY = /amount.*usd|usd.*amount|amountusd|amount_usd/i;
const PAYMENT_TOOL = /refund|payment|charge|payout|\bpay\b/i;
const PAYMENT_AMOUNT_KEY = /^(amount|total|amount_cents|amountcents)$/i;
const DELETE_VERB = /delete|remove|purge|destroy|truncate|drop/i;
// An outbound email send — Composio Gmail (`GMAIL_SEND_EMAIL`), a gmail connector's `send_email`, etc.
// Matched on the TOOL NAME only (recipient parsing is separate), so `Bash` echoing "send_email" can't trip it.
const EMAIL_SEND_TOOL = /gmail[a-z_]*send|send[a-z_]*e?mail|sendmail/i;
// Recipient-bearing fields on an email tool's input. `from`/`sender` are deliberately excluded.
// `extra_recipients` is Composio's Gmail schema for the additional to/cc list — it sat outside this
// list, so until the envelope was unwrapped nothing noticed, and once it was, a send to one insider
// plus four outsiders would have counted as one internal recipient. Keep provider spellings here.
const EMAIL_TO_KEY = /^(to|cc|bcc|recipient|recipients|recipient_email|to_email|to_recipients|extra_recipients|cc_recipients|bcc_recipients|to_addresses)$/i;

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** The domain of an email address (lowercased), or '' if it doesn't look like one. */
const emailDomain = (addr: string): string => {
  const at = addr.lastIndexOf('@');
  return at >= 0 ? addr.slice(at + 1).trim().toLowerCase() : '';
};

/** Pull every recipient address out of an email tool's input (string, comma/space list, or array). */
function extractRecipients(entries: [string, unknown][]): string[] {
  const out: string[] = [];
  const take = (s: string) => {
    for (const tok of s.split(/[,;\s]+/)) {
      const m = tok.match(/[^\s<>,;"']+@[^\s<>,;"']+/); // bare or `Name <a@b>` → the address
      if (m) out.push(m[0].toLowerCase());
    }
  };
  for (const [k, v] of entries) {
    if (!EMAIL_TO_KEY.test(k)) continue;
    if (typeof v === 'string') take(v);
    else if (Array.isArray(v)) for (const x of v) if (typeof x === 'string') take(x);
  }
  return [...new Set(out)];
}

/** Flatten a tool_input one level (plus array element scalars) into a text blob + the raw entries. */
function scan(input: unknown): { text: string; entries: [string, unknown][] } {
  if (!input || typeof input !== 'object') return { text: typeof input === 'string' ? input : '', entries: [] };
  const entries = Object.entries(input as Record<string, unknown>);
  const parts: string[] = [];
  for (const [, v] of entries) {
    if (typeof v === 'string') parts.push(v);
    else if (Array.isArray(v)) parts.push(v.filter((x) => typeof x === 'string').join(' '));
    else if (v != null && typeof v !== 'object') parts.push(String(v));
  }
  return { text: parts.join(' \n '), entries };
}

/** Interpreter command names whose heredoc body is EXECUTED, so it must keep classifying. */
const INTERPRETERS = /^(bash|sh|zsh|ksh|dash|python[0-9.]*|node|ruby|perl|php|Rscript|psql|mysql)$/;

/**
 * Does this heredoc opener run an INTERPRETER (so the body is executed code, not data)?
 *
 * Compares each whitespace token's BASENAME to {@link INTERPRETERS} rather than substring-matching the
 * whole opener. That distinction is the whole point: `/bin/sh <<EOF` is an interpreter, `cat >
 * probe/drive.sh <<EOF` is a file write whose TARGET merely ends in `.sh`. A token that is the operand
 * of a `>`/`>>` redirect is never the command, so it is skipped outright (`cat > sh <<EOF`).
 *
 * Deliberately does NOT require a command position: `ssh host bash <<EOF` and `incus exec c -- bash
 * <<EOF` really do execute the body, and over-accepting here only ever fails CLOSED (the body keeps
 * classifying, at worst costing an approval), while under-accepting would hide an executed command.
 */
export function isInterpreter(opener: string): boolean {
  const tokens = opener.split(/\s+/).filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === '>' || tok === '>>') { i++; continue; }        // `> file` — the operand is not a command
    if (/^>>?./.test(tok)) continue;                           // `>file` — glued redirect, same thing
    const word = tok.split(/[(`=]/).pop() ?? tok; // `x=$(python3`, `(bash` → the command word
    const base = word.slice(word.lastIndexOf('/') + 1);
    if (INTERPRETERS.test(base)) return true;
  }
  return false;
}

/** The command a heredoc actually FEEDS: the last `;`/`&&`/`||`-separated command of its opener line,
 *  plus any pipeline after the tag. `docker exec db mysql …; cat > x.py <<EOF` feeds `cat` (a file
 *  write — the `mysql` before it never sees the body), while `cat <<EOF | python3` feeds python. */
export function heredocCommand(opener: string, rest: string): string {
  const head = opener.split(/;|&&|\|\||\n/).pop() ?? opener;
  const tail = rest.split(/;|&&|\|\|/)[0] ?? '';
  return `${head} <<HEREDOC ${tail}`;
}

/** Python / Node heredoc bodies with no way to run a query or a command can't EXECUTE the SQL or shell
 *  text in their string literals — they are file edits (`s.replace('DROP TABLE a', …)`, a regex that
 *  parses a dump, a test fixture written to disk). 15 fleet denies in 2026-11 were exactly that. Any
 *  executor (subprocess, os.system, a DB driver, `.execute(`, eval/exec, child_process, a DB client
 *  module) keeps the body intact, so a real query issued from Python still classifies. */
const PY_EXECUTOR = /\b(?:subprocess|os\.(?:system|popen|exec\w*|spawn\w*)|pty\.|sqlite3|pymysql|MySQLdb|psycopg2?|mysql\.connector|sqlalchemy|pexpect|paramiko|fabric|asyncpg|aiomysql|__import__|importlib)\b|\.execute(?:many|script)?\s*\(|(?<!\.)\b(?:exec|eval|compile)\s*\(/;
const NODE_EXECUTOR = /\b(?:child_process|execSync|execFileSync|spawnSync|spawn|exec|execFile|mysql2?|pg|sqlite3?|better-sqlite3|knex|sequelize|prisma|DatabaseSync|Function|eval|vm)\b/;
function stripInertInterpreterStrings(command: string): string {
  return command.replace(
    /(^|\n)([^\n]*?)(<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\4)([^\n]*)\n([\s\S]*?)\n([ \t]*\5[ \t]*)(?=\n|$)/g,
    (full, nl: string, pre: string, op: string, _q: string, _tag: string, rest: string, body: string, close: string) => {
      const opener = `${pre}${op}${rest}`;
      const toks = heredocCommand(pre, rest).split(/\s+/).map((t) => (t.split(/[(`=]/).pop() ?? t)).map((t) => t.slice(t.lastIndexOf('/') + 1));
      const py = toks.some((t) => /^python[0-9.]*$/.test(t));
      const node = !py && toks.some((t) => t === 'node');
      if (!py && !node) return full;
      const lit = py
        ? /[rRbBuUfF]{0,2}(?:"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|#[^\n]*/g
        : /`(?:[^`\\]|\\.)*`|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
      const stripped = body.replace(lit, '""');
      // Python: look for an executor in the CODE, not in its strings. A file edit whose text mentions
      // `sqlite3` (an apt-get line in a Dockerfile) or `importlib` (a Python one-liner inside a Go
      // string) imports nothing, yet read as a DB driver and kept every `rm -rf`/`DELETE FROM` in its
      // literals live (4 instapods denies, 2026-12). Python names a module in code (`import x`,
      // `__import__`, `importlib`), so stripping literals hides none. Node keeps the raw test: its
      // `require('child_process')` names the module INSIDE a string.
      if (py ? PY_EXECUTOR.test(stripped) : NODE_EXECUTOR.test(body)) return full;
      return `${nl}${opener}\n${stripped}\n${close}`;
    },
  );
}

/**
 * Strip DATA payloads from a shell command before intent-matching, so text that is merely WRITTEN or
 * SENT (a PR body, a commit message, a heredoc'd file) can't be mistaken for an EXECUTED action. The
 * false positives this kills, seen in the wild: docs-bot's `gh pr create --body "…verified npm run build
 * against app.globex.io…"` tripping a prodBuild guard, and `grep -rn "delete from"` reading as a
 * destructive DELETE. We remove (a) the VALUES of message/body CLI flags (`-m`/`--body`/`--title`/…) and
 * (b) heredoc bodies fed to a FILE sink (`cat`/`tee`/`>` redirect) or consumed as a MESSAGE by
 * git/gh (`git commit -F -`, `gh pr create --body-file -`). We deliberately KEEP interpreter
 * heredocs (`bash <<`, `python <<`) — those ARE executed, so a real destructive op inside one must still
 * be caught. Stripping only ever REMOVES text, so it can make the scan miss a DATA match but can NEVER
 * hide an executed command. Pure.
 *
 * ⚠ Two live false positives shaped (a)/(b), both on instapods, both waking the OWNER for nothing:
 *   - `mkdir -p … && cat > probe/drive.sh <<'EOF'` — the old interpreter test was `/\b(bash|sh|…)\b/`
 *     over the whole opener, and `\bsh\b` matches the FILENAME `drive.sh` (`.` is a word boundary).
 *     Every heredoc that writes a shell SCRIPT — the single most common reason to write one — was
 *     therefore classified as executed code, and an `incus delete` inside it read as a real delete.
 *     `isInterpreter` now compares a token's BASENAME to the interpreter list (`/bin/sh` yes,
 *     `drive.sh` no) and never accepts a `>`/`>>` redirect operand.
 *   - `git commit -q -F - <<'MSG'` — no `cat`/`tee`, no redirect, so not a sink: the whole COMMIT
 *     MESSAGE was scanned as code and the word "prod" in a prose paragraph tripped the gate.
 */
export function sanitizeForIntent(command: string, opts: { keepDataLines?: boolean; dataScope?: 'line' | 'segment' } = {}): string {
  let s = stripInertInterpreterStrings(command);
  // (a) Heredoc bodies whose opener is a file sink (cat/tee or a `>`/`>>` redirect) and NOT an
  //     interpreter — drop the body, keep the opener + tag so surrounding code still scans.
  s = s.replace(
    /(^|\n)([ \t]*[^\n]*?)<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\3([^\n]*)\n[\s\S]*?\n[ \t]*\4[ \t]*(?=\n|$)/g,
    (full, nl: string, opener: string, _q: string, tag: string, rest: string) => {
      const cmd = heredocCommand(opener, rest);
      const head = cmd.slice(0, cmd.indexOf(' <<HEREDOC'));
      const sink = /(^|[|&;])\s*(cat|tee)\b/.test(head) || /[^<>]>>?[^>]/.test(` ${head} `);
      // The heredoc is a MESSAGE, not code: `git commit -F -`, `git tag -F -`, `gh pr create
      // --body-file -`. The `-` operand is required (a real FILE argument means the heredoc isn't the
      // message), and the leading command must be git/gh/hub so `curl -F` can't widen this.
      const msg =
        /(^|[|&;])\s*(git|gh|hub)\b/.test(head) &&
        /(?:^|\s)(?:-F|--file|--body-file|--message-file|--notes-file)(?:=|\s+)-(?=\s|$)/.test(head);
      return (sink || msg) && !isInterpreter(cmd) ? `${nl}${opener}<<${tag}${rest}\n${tag}` : full;
    },
  );
  // (b) Message/body CLI arg VALUES — replace the quoted value after the flag with an empty string.
  s = s.replace(
    /(\s(?:-m|--message|--body|--title|--subject|--notes?|--description|--summary|--reason))(=|\s+)('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|\$'(?:[^'\\]|\\.)*')/g,
    '$1$2""',
  );
  // (c) `gh api -f/-F/--field/--raw-field key=value` VALUES — the `-f body="…"` form (how docs agents
  //     open PRs) is data, exactly like --body. The `key=` is REQUIRED so this can't match a bare force
  //     flag (`rm -f "x"`, `git push -f`). Strips `-f body="…"`, `--field title='…'`.
  s = s.replace(
    /(\s-{1,2}(?:f|F|field|raw-field)(?:=|\s+))([\w.-]+=)('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|\$'(?:[^'\\]|\\.)*')/g,
    '$1$2""',
  );
  // (d) DATA-command lines — `echo`/`printf`/`grep`/`rg`/… take a string / search-pattern as DATA, not an
  //     executed command, so a trigger word inside their quoted arg (grepping FOR "reboot", echoing a
  //     "rm -rf" note) must not classify. On any line that runs one of these — and does NOT itself execute
  //     a string (`sh -c`, `eval`, `xargs`, which we must leave intact) — blank the quoted strings.
  //     Stripping only REMOVES data: a real `rm -rf /etc` on such a line is either unquoted, or (if quoted)
  //     loses its target and stays destructive — so this can only make classification MORE conservative.
  // `keepDataLines` skips (d): the rm-target check reads a delete's OPERANDS, and blanking `"$x"` on an
  // `echo …; rm -rf "$x"` line to `""` turned a resolvable target into an unknown one (8 fleet denies).
  if (opts.keepDataLines) return s;
  // `git grep` counts too, with any `-C <dir>` / `-c <k=v>` before the subcommand: its pattern is DATA
  // exactly like grep's (live: `git grep -n "…\\|DELETE FROM mcp_requests\\|…"` was denied as a table wipe).
  const DATA_CMD = /(?:^|[\n;&|]|\bthen\b|\bdo\b)\s*(?:sudo\s+|env\s+|[A-Za-z_]\w*=\S*\s+)*(?:echo|printf|e?grep|fgrep|rg|ag|git(?:\s+-[Cc]\s+\S+)*\s+grep)\b/;
  const EXEC_STR = /\b(?:sh|bash|zsh|dash|ksh|python[0-9.]*|node|ruby|perl|php)\s+-\w*c\b|\b(?:eval|xargs)\b/;
  // `echo "…" | sh` executes the string it echoes, with no `-c` for EXEC_STR to see: a data segment piped
  // into one of these keeps its strings (segment scope only; tested on the segment AFTER the `|`).
  const INTERPRETER = /^\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|ksh|python[0-9.]*|node|ruby|perl|php|psql|mysql|sqlite3)\b/;
  // `dataScope: 'segment'` blanks only the data command's OWN segment of the line (split at unquoted `;` `&`
  // `|`). The destructive check uses it: blanking the whole line let `grep foo; psql -c "delete from t"` hide a
  // real DELETE behind a grep that merely shared its line. The risky check keeps 'line' (the default): on a
  // live replay, segment scope made 121 of 15.5k instapods commands newly risky, nearly all a quoted
  // `--workflow "Deploy to Production"` beside a grep, and risky only asks, it never refuses.
  const QUOTED = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g;
  //
  // "Runs a data command" is judged with quoted text masked. A quoted string is one argument of the command it
  // belongs to, so an `echo` INSIDE one says nothing about the rest of the line: `ssh h "rm -rf /data; echo
  // done"` used to be blanked whole and read as harmless. The remote command line inside those quotes is
  // blanked by the same rule on its own terms, so `ssh h "grep 'rm -rf' x"` still reads as a search.
  const TOKENS = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|[;&|]+|[^'";&|]+|['"]/g;
  const intoQuotes = (text: string, depth: number): string =>
    text.replace(QUOTED, (q) => {
      const inner = q[0] === '"' ? q.slice(1, -1).replace(/\\(["\\$`])/g, '$1') : q.slice(1, -1);
      return depth < 3 && DATA_CMD.test(inner) ? `${q[0]}${blankData(inner, depth + 1)}${q[0]}` : q;
    });
  // A program's source fed to python/php/… is not shell, so an `echo` in one of ITS strings still blanks it:
  // `end='rm -rf "$W/tt"; echo END'` there is text being written, not a delete. A `sed` script gets no such
  // pass: agents use one to write a delete into a file they run on the same line.
  const sourceLines = new Set<number>();
  s.split('\n').forEach((line, i, all) => {
    const open = line.match(/<<-?\s*(['"]?)([A-Za-z_]\w*)\1/);
    if (!open || sourceLines.has(i) || !/\b(?:python[0-9.]*|perl|php|node|ruby)\b/.test(line.slice(0, open.index))) return;
    for (let j = i + 1; j < all.length && all[j]!.trim() !== open[2]; j++) sourceLines.add(j);
  });
  const blankData = (line: string, depth = 0, source = false): string => {
    if (!DATA_CMD.test(line) || EXEC_STR.test(line)) return line;
    if (opts.dataScope !== 'segment' && (source || DATA_CMD.test(line.replace(QUOTED, '""')))) return line.replace(QUOTED, '""');
    // Alternating [segment, separator, segment, …], split at unquoted `;` `&` `|`.
    const segs: string[] = [''];
    for (const t of line.match(TOKENS) ?? [line]) {
      if (/^[;&|]+$/.test(t)) segs.push(t, '');
      else segs[segs.length - 1] += t;
    }
    for (let i = 0; i < segs.length; i += 2) {
      const pipedToInterpreter = segs[i + 1] === '|' && INTERPRETER.test(segs[i + 2] ?? '');
      if (pipedToInterpreter) continue;
      const judged = source ? segs[i]! : segs[i]!.replace(QUOTED, '""');
      segs[i] = DATA_CMD.test(judged) ? segs[i]!.replace(QUOTED, '""') : intoQuotes(segs[i]!, depth);
    }
    return segs.join('');
  };
  s = s.split('\n').map((line, i) => blankData(line, 0, sourceLines.has(i))).join('\n');
  return s;
}

/** Is a single `rm` target safe to delete without human sign-off? Safe = scratch/tmp or a path inside
 *  the agent's own tree: literal `/tmp`|`/private/tmp`|`/var/folders`, or a RELATIVE path with no `..`
 *  escape. UNSAFE (keeps it destructive) = any other absolute path, `~`/`$HOME`, a `..` escape, or an
 *  unresolved variable / command-substitution (`\0` marker) — we never green-light a delete we can't
 *  see the target of. */
function isSafeDeletePath(target: string, workdir?: string): boolean {
  const t = target.trim();
  if (!t || t.includes('\0') || t.includes('$(') || t.includes('`')) return false; // unknown target
  if (t === '/' || t === '~' || t === '.' || t === '..' || t === '*') return false;
  if (/(^|\/)\.\.(\/|$)/.test(t)) return false; // escapes upward
  if (/^(\/tmp|\/private\/tmp|\/var\/folders|\/var\/tmp|\/dev\/shm)\/+[^/]/.test(t)) return true; // scratch roots
  // A strict SUBPATH of the agent's own workdir is its sandbox — deleting there is its own work (like an
  // in-folder file write; mirrors `outsideWorkdir`). Covers an absolute path into the agent's home, e.g.
  // `rm -rf /home/<u>/.../agents/<a>/work/x`. The workdir ROOT itself stays gated (wiping the whole home).
  if (workdir && t.startsWith('/')) {
    const rel = path.relative(workdir, t);
    if (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) return true;
  }
  if (t.startsWith('/') || t.startsWith('~')) return false; // any other absolute / home path
  return true; // relative, no escape → inside the agent's cwd sandbox
}

/** Parent commands whose `rm` subcommand is not a filesystem delete (`docker rm`, `git rm`, `docker
 *  network rm`, `incus rm`) — their operands are containers/index entries, never paths to judge. */
const RM_SUBCOMMAND_PARENT = /^(docker|podman|nerdctl|network|volume|container|image|compose|incus|lxc|git|worktree|stash|branch|remote|npm|pnpm|yarn|brew|pip3?|cargo|snap|wp|tmux)$/;
/** Is there a recursive `rm` that is a real file delete (not `git rm -r`, `docker rm -f`, …)? The rm-target
 *  check only judges those, and found nothing to vouch for when the sole match was `git rm -rqf .` (an
 *  orphan branch being emptied), so it refused a command that deletes no file outside git. */
function hasFileRmRf(text: string): boolean {
  for (const m of text.matchAll(new RegExp(RM_RF.source, 'gi'))) {
    const pos = m.index ?? 0;
    const prev = text.slice(Math.max(0, pos - 40), pos).match(/(\S+)\s+$/)?.[1];
    if (!(prev && RM_SUBCOMMAND_PARENT.test(prev))) return true;
  }
  return false;
}
/** Shell variables that hold the session's own scratch dir. The launcher points TMPDIR/TMP/TEMP at a
 *  per-session folder under `/tmp/aos-runs` (or leaves the system temp), so `rm -rf "$TMPDIR/x"` is a
 *  scratch delete — unless the command reassigns it, which the assignment lookup sees first. */
const SCRATCH_ENV = /^(TMPDIR|TMP|TEMP)$/;

interface ShellFacts {
  assigns: { name: string; raw: string; pos: number }[];
  loops: { name: string; words: string[]; pos: number }[];
  cds: { raw: string; pos: number }[];
}

/** One pass over a command for the facts the rm-target check needs: `NAME=value` assignments (incl.
 *  `export`/`local`, and `$( … )` values), `for NAME in words` loops, and `cd DIR` steps — each with its
 *  position, so a target is resolved against the assignment/cd that PRECEDES it, not one that follows. */
function shellFacts(text: string): ShellFacts {
  const assigns: ShellFacts['assigns'] = [];
  const re = /(?:^|[\s;&|(])([A-Za-z_][A-Za-z0-9_]*)=("[^"\n]*"|'[^'\n]*'|\$\((?:[^()]|\([^()]*\))*\)|[^\s;&|)]+)/g;
  for (const m of text.matchAll(re)) assigns.push({ name: m[1], raw: m[2], pos: m.index ?? 0 });
  const loops: ShellFacts['loops'] = [];
  for (const m of text.matchAll(/\bfor\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([^;\n]*?)\s*(?:;|\n)\s*do\b/g)) {
    loops.push({ name: m[1], words: m[2].split(/\s+/).filter(Boolean), pos: m.index ?? 0 });
  }
  const cds: ShellFacts['cds'] = [];
  for (const m of text.matchAll(/(?:^|[\n;&|('"]|\b(?:then|do)\s)\s*cd\s+("[^"\n]*"|'[^'\n]*'|[^\s;&|)]+)/g)) {
    cds.push({ raw: m[1], pos: (m.index ?? 0) + m[0].length });
  }
  return { assigns, loops, cds };
}

const UNKNOWN = '\0';
const unquote = (t: string): string => t.replace(/^(['"])([\s\S]*)\1$/, '$2');

/** Resolve a shell word to the path it names, as far as the command itself says. Anything we cannot
 *  see (a `$( … )` other than mktemp, an unassigned variable, a loop over globs) becomes the UNKNOWN
 *  marker, which `isSafeDeletePath` refuses — so resolution can only ever turn a delete SAFE when the
 *  command spells out where it points. */
function resolveWord(word: string, pos: number, f: ShellFacts, depth = 0): string {
  if (depth > 6) return UNKNOWN;
  const w = unquote(word.trim());
  const mk = w.match(/^\$\(\s*(?:([A-Za-z_]\w*)=(\S+)\s+)?mktemp\b([^)]*)\)$/);
  if (mk) return mktempPath(mk[1] === 'TMPDIR' ? mk[2] : undefined, mk[3], pos, f, depth);
  if (w.includes('$(') || w.includes('`')) return UNKNOWN;
  return w.replace(/\$\{([A-Za-z_]\w*)(%%?\/|:?-[^}]*)?\}|\$([A-Za-z_]\w*)/g, (_m, n1: string, op: string | undefined, n2: string) => {
    const name = n1 ?? n2;
    const a = [...f.assigns].reverse().find((x) => x.name === name && x.pos < pos);
    if (a) return resolveWord(a.raw, a.pos, f, depth + 1);
    if (op && /^:?-/.test(op)) return resolveWord(op.replace(/^:?-/, ''), pos, f, depth + 1);
    if (SCRATCH_ENV.test(name)) return '/tmp/aos-session-tmp';
    if (name === 'HOME') return '~'; // never safe on its own, but nameable: see delete-scope.ts
    if (name === 'PWD') return '.'; // `$PWD/x` is `./x` — the same cwd trust a bare relative path gets
    // A loop variable over plain names (`for m in a b c; do rm -rf "$S/$m"`) stands for one path
    // SEGMENT: every value is a bare name, so it can't climb (`..`), go absolute, or glob.
    const loop = [...f.loops].reverse().find((l) => l.name === name && l.pos < pos);
    if (loop && loop.words.length && loop.words.every((x) => /^[\w.@+-]+$/.test(x) && x !== '.' && x !== '..')) return 'loopitem';
    return UNKNOWN;
  });
}

/** Where `mktemp` creates its file/dir: `-p DIR`/`--tmpdir=DIR`, a template with a directory, an
 *  inline `TMPDIR=DIR`, else the system temp. Returned as a strict SUBPATH of that dir. */
function mktempPath(tmpdirEnv: string | undefined, argStr: string, pos: number, f: ShellFacts, depth: number): string {
  const args = argStr.trim().split(/\s+/).filter(Boolean);
  let dir: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-p' || a === '--tmpdir') dir = args[++i];
    else if (a.startsWith('--tmpdir=')) dir = a.slice(9);
    else if (/^\d?>/.test(a)) break; // `2>/dev/null` — a redirect, not an operand
    else if (!a.startsWith('-') && a.includes('/')) dir = path.posix.dirname(unquote(a));
  }
  dir = dir ?? tmpdirEnv;
  const base = dir ? resolveWord(dir, pos, f, depth + 1) : '/tmp';
  return base.includes(UNKNOWN) ? UNKNOWN : `${base.replace(/\/+$/, '')}/mktemp.X`;
}

/** Every `rm` CALL in a command — not `--rm`, not `docker rm` — with its operand string and position. */
function rmCalls(text: string): { pos: number; args: string }[] {
  const out: { pos: number; args: string }[] = [];
  for (const m of text.matchAll(/(?<![\w-])rm\s+([^\n;&|`)]*)/g)) {
    const pos = m.index ?? 0;
    const prev = text.slice(Math.max(0, pos - 40), pos).match(/(\S+)\s+$/)?.[1];
    if (prev && RM_SUBCOMMAND_PARENT.test(prev)) continue;
    out.push({ pos, args: m[1] });
  }
  return out;
}

/** Does every target of every `rm` in this command look safe (scratch/tmp/the agent's tree)? Resolves
 *  the command's own `VAR=…` assignments (nested, nearest-preceding), `$(mktemp …)`, `$TMPDIR`, loop
 *  variables over plain names, `$PWD`, and a preceding `cd` to a KNOWN absolute directory (so
 *  `../sibling` is judged by where it really lands). Returns false (→ stays destructive) on any unknown or unsafe target.
 *  Best-effort + conservative: it only DOWNGRADES an `rm -rf` whose every target is provably safe. */
export function rmTargetsAllSafe(fullCommand: string, workdir?: string, shellCwd?: string): boolean {
  return judgeRmTargets(fullCommand, workdir, shellCwd).verdict === 'safe';
}

/** A command whose `rm` may land on another machine or container, so nothing on OUR disk says who made the
 *  target. Includes a program held in a variable (`$SSH 'rm …'`), which could be any of these. */
const ELSEWHERE = /\b(?:ssh|sshpass|docker|podman|nerdctl|incus|lxc|kubectl|nsenter|chroot|sudo|su)\b|(?:^|[;&|\n(])\s*["']?\$\{?\w+/;

/** `safe` (scratch, the agent's own tree, or something this run made), `review` (every other target is named
 *  and bounded: a human can judge it, delete-scope.ts), or `never`. `targets` = what a reviewer must look at. */
export function judgeRmTargets(
  fullCommand: string, workdir?: string, shellCwd?: string, madeHere?: (abs: string) => boolean,
): { verdict: 'safe' | 'review' | 'never'; targets: string[] } {
  const never = { verdict: 'never' as const, targets: [] };
  const review: string[] = [];
  // A Python/Node/PHP/SQL heredoc body is not shell: its `new = ''` is not an assignment and its
  // strings are not `rm` calls. Drop those bodies first. An `rm` that only exists inside one (a
  // `os.system("rm -rf …")`) then leaves no shell call to vouch for, so the command stays destructive.
  const command = fullCommand.replace(
    /(^|\n)([^\n]*?)(<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\4)([^\n]*)\n[\s\S]*?\n([ \t]*\5[ \t]*)(?=\n|$)/g,
    (full, nl: string, pre: string, op: string, _q: string, _t: string, rest: string, close: string) =>
      heredocCommand(pre, rest)
        .split(/\s+/)
        .map((t) => t.split(/[(`=]/).pop() ?? t)
        .some((t) => /^(python[0-9.]*|node|php|ruby|perl|psql|mysql|mariadb|sqlite3)$/.test(t.slice(t.lastIndexOf('/') + 1)))
        ? `${nl}${pre}${op}${rest}\n${close}`
        : full,
  );
  const f = shellFacts(command);
  const calls = rmCalls(command);
  if (!calls.length) return never;
  const local = !ELSEWHERE.test(command);
  let n = 0;
  for (const c of calls) {
    // Only RECURSIVE deletes are judged. A lone `rm -f file` was never destructive, so one sitting
    // next to a safe `rm -rf "$S/x"` must not make the whole command so (`rm -f $DST.new`, unresolved).
    if (!RM_RF.test(`rm ${c.args}`)) continue;
    const cd = [...f.cds].reverse().find((x) => x.pos < c.pos);
    // The cwd a `../x` is relative to: a `cd` earlier in this command, else the runtime-reported shell
    // cwd (the hook's `cwd`, from the agent's previous `cd`s).
    const cwd = cd ? resolveWord(cd.raw, cd.pos, f) : shellCwd;
    const knownCwd = cwd && /^(\/|~\/|~$)/.test(cwd) && !cwd.includes(UNKNOWN) ? cwd : undefined;
    // A `cd` in this command to somewhere that isn't scratch or the agent's tree takes a relative target
    // with it: `ssh h 'cd /var/www && rm -rf html'` deletes /var/www/html, not something in the sandbox.
    const cdElsewhere = !local && cd && knownCwd && !isSafeDeletePath(`${knownCwd}/x`, workdir);
    const toks = c.args.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
    for (let i = 0; i < toks.length; i++) {
      let tok = toks[i];
      if (tok === '>' || tok === '>>' || /^\d>>?$/.test(tok)) { i++; continue; } // `> file`: redirect operand
      if (/^(\d|&)?>/.test(tok)) continue;                                       // `2>/dev/null`, `>log`
      if (tok === '--' || tok.startsWith('-')) continue;
      tok = tok.replace(/^(['"])(.*)\1$/, '$2').replace(/['"]+$/, ''); // `sh -c 'rm -f x'` → x
      if (!tok) return never;
      let t = resolveWord(tok, c.pos, f);
      // An unknown TRAILING part under a known-safe folder (`d="$S/mut/$name"` from a `read` loop,
      // `"$OUT/$1"` in a function) names something inside that folder; the folder itself must be a
      // safe delete (a strict subpath of scratch/the workdir, or relative), so `/tmp/$x` and `$HOME/$x`
      // still refuse. A value that smuggles `../..` in can escape — the same residual the pre-v0.500
      // matcher had; obfuscation beats any intent check, `AOS_UID_ISOLATION` is the wall.
      if (t.includes(UNKNOWN)) {
        const head = t.slice(0, t.indexOf(UNKNOWN));
        const dir = head.endsWith('/') ? head.slice(0, -1) : '';
        if (!dir || !isSafeDeletePath(dir, workdir)) return never;
        t = `${dir}/item`;
      }
      // `../sibling` is judged by where it lands, when a preceding `cd` names a known directory
      // (`cd "$WT" && rm -rf ../wt-old`). A plain relative target keeps the cwd trust it always had.
      if (knownCwd && !/^[/~]/.test(t) && (cdElsewhere || /(^|\/)\.\.(\/|$)/.test(t))) t = path.posix.join(knownCwd, t);
      n++;
      if (isSafeDeletePath(t, workdir)) continue;
      if (local && madeHere?.(t)) continue;
      if (!isReviewableDelete(t)) return never;
      review.push(t);
    }
  }
  if (!n) return never;
  return review.length ? { verdict: 'review', targets: [...new Set(review)] } : { verdict: 'safe', targets: [] };
}

const SECRET_RE = /\b(gh[posru]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,})\b/g;
/** Mask credential-looking tokens (GitHub PAT/OAuth, OpenAI/Anthropic keys, Slack tokens, AWS keys, JWTs)
 *  in free text before it is PERSISTED (audit rows, approval cards). Classification runs on the real args
 *  in memory first; this only scrubs the stored copy so a hardcoded token doesn't sit in the trail. */
export function redactSecrets(text: string): string {
  return text.replace(SECRET_RE, (m) => `${m.slice(0, 6)}…redacted`);
}

/**
 * Normalise a tool's `command` field to matchable text, accepting BOTH shapes a coding runtime sends:
 *   - Claude Code's `Bash` tool → a string:  `"rm -rf /tmp/x"`
 *   - Codex's `shell` tool      → an argv array: `["bash", "-lc", "rm -rf /tmp/x"]`
 *
 * This is load-bearing, not cosmetic. The previous `typeof === 'string'` test silently yielded `''`
 * for an array, so EVERY Codex shell call was classified against an empty command — no destructive
 * pattern could ever match and the gate blanket-allowed `rm -rf /`. Caught by the codex gate smoke
 * test. Joining with spaces is right for intent-matching: it loses shell quoting, but the dangerous
 * text is what we scan for, and `sanitizeForIntent` strips DATA payloads downstream either way.
 * Non-string array members are dropped rather than stringified into `[object Object]` noise.
 */
export function commandText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.filter((p): p is string => typeof p === 'string').join(' ');
  return '';
}

/**
 * Paths targeted by a Codex `apply_patch` call. Codex does not pass a `file_path`; it hands the whole
 * patch envelope in `command`:
 *
 *     *** Begin Patch
 *     *** Add File: demo.txt
 *     +apple
 *     *** End Patch
 *
 * Without parsing it the enricher sees NO path and (correctly, but uselessly) fails safe to
 * `outsideWorkdir = true` for every edit — which would pause a human approval on literally every file
 * an agent writes, including ones inside its own folder. Extract the real targets instead, so an
 * in-folder edit is allowed and an escape attempt is still caught.
 *
 * Handles the four envelope verbs. `Move to:` is the rename DESTINATION and is treated as a target in
 * its own right — moving a file OUT of the workdir is exactly the escape we care about.
 */
export function applyPatchTargets(command: string): string[] {
  const out: string[] = [];
  for (const m of command.matchAll(/^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*(.+?)\s*$/gm)) out.push(m[1]);
  for (const m of command.matchAll(/^\*\*\*\s+Move\s+to:\s*(.+?)\s*$/gm)) out.push(m[1]);
  return out;
}

/**
 * Compute governance facts and return a NEW args object (original + facts). Pure; no I/O.
 * `args` is what the gate received: `{ tool?, input?, command?, ...callerFacts }`.
 * `scripts` are the bodies of script files a shell command EXECUTES (`bash x.sh`, `./x.sh`), read by the
 * caller via `readExecutedScripts` — classified like typed commands, so writing an action into a file and
 * running it can't launder it past the gate (script-bodies.ts). Shell only; ignored otherwise.
 * `orgDomains` are the workspace's internal email domains (lowercased, no `@`) — passed in by the
 * caller (no I/O here) so an email send can be judged internal (own domain) vs external.
 */
export function enrichArgs(
  capability: string,
  args: Record<string, unknown>,
  orgDomains: string[] = [],
  workdir?: string,
  patterns: EnrichPattern[] = [],
  hostGrants?: HostGrant[] | null,
  scripts: ScriptBody[] = [],
  /** Did this run create this local path (delete-scope.ts)? Injected so this function does no I/O. */
  madeHere?: (abs: string) => boolean,
): Record<string, unknown> {
  const tool = typeof args.tool === 'string' ? args.tool : '';
  const input = (args.input && typeof args.input === 'object' ? args.input : args) as Record<string, unknown>;
  // Text to pattern-match: an explicit shell command (Bash) and/or the connector input's string values.
  const command = commandText(args.command) || commandText(input.command);
  const { text: inputText, entries } = scan(input);
  const haystack = `${command}\n${inputText}`;

  // file.write is judged by WHERE it writes (see outsideWorkdir below), never by content: a file whose
  // TEXT happens to contain "DROP TABLE" or "rm -rf" is not a destructive DB/shell op. So skip the
  // content scan for it — otherwise the `*` destructive→never rule would wrongly deny a benign edit.
  const isFileWrite = capability === 'file.write';
  // For a Bash call the effect is the COMMAND itself; the sibling `description` field is a human-written
  // label ("Check deploy status") that must NOT drive classification. Scanning it flagged benign
  // read-only commands (a `gh run list` described as a deploy check) as risky and funneled needless
  // approvals to the owner. So shell.exec classifies on `command` only; connector calls still scan their
  // input VALUES (those ARE the effect) via `haystack`.
  const isShell = capability === 'shell.exec';
  // Intent-match on the command with DATA payloads stripped (PR bodies, commit messages, file heredocs):
  // a `--body "…npm run build…"` or `grep "delete from"` must not read as an executed build/DELETE.
  // A script the command runs is classified as if its body had been typed on the command line.
  const scriptText = isShell && scripts.length ? scripts.map((sc) => sanitizeForIntent(sc.body)).join('\n') : '';
  const commandIntent = isShell ? sanitizeForIntent(command) : command;
  const classifyText = isShell ? commandIntent : haystack;
  // The destructive (`never`) check blanks only each data command's own segment (see sanitizeForIntent).
  const destructiveText = isShell ? sanitizeForIntent(command, { dataScope: 'segment' }) : haystack;

  // The shell's working directory as the RUNTIME reports it (gate-hook forwards the hook event's
  // `cwd`). Absolute only; anything else is ignored.
  const shellCwd = typeof args.cwd === 'string' && args.cwd.startsWith('/') ? path.posix.normalize(args.cwd) : undefined;
  let destructive = args.destructive === true;
  let deleteReview: string[] | undefined;
  let deleteUnclear = false;
  if (!destructive && !isFileWrite) {
    // A connector's prose fields (a task description, a doc body) are text, not a query: the SQL
    // patterns read only its other values. Shell commands and non-SQL patterns see everything.
    const connectorQueryText = isShell ? destructiveText : `${command}\n${scan(Object.fromEntries(entries.filter(([k]) => !PROSE_KEY.test(k)))).text}`;
    const otherDestructive =
      DESTRUCTIVE.some((re) => re.test(SQL_DESTRUCTIVE.has(re) ? connectorQueryText : destructiveText)) ||
      (!!tool && DESTRUCTIVE_TOOL.test(tool));
    // `rm -rf` is destructive only when a target is a real system/absolute path (or unresolvable) — a
    // scratch/tmp/relative delete is routine agent work, not an irreversible world effect. Targets are
    // read from the command WITHOUT the data-line blanking, which would turn `"$x"` into `""`.
    const rm = hasFileRmRf(destructiveText)
      ? judgeRmTargets(isShell ? sanitizeForIntent(command, { keepDataLines: true }) : classifyText, workdir, shellCwd, isShell ? madeHere : undefined)
      : undefined;
    const scriptDestructive = !!scriptText && SCRIPT_DESTRUCTIVE.some((re) => re.test(scriptText));
    destructive = otherDestructive || (!!rm && rm.verdict !== 'safe') || scriptDestructive;
    // Still `destructive` (so any reader that only knows that word refuses it); the gate looks here to turn
    // the refusal into an owner approval when a bounded delete is the ONLY destructive thing in the call.
    if (isShell && rm?.verdict === 'review' && !otherDestructive && !scriptDestructive) deleteReview = rm.targets;
    else if (isShell && rm?.verdict === 'never' && !otherDestructive && !scriptDestructive) deleteUnclear = true;
  }

  let risky = args.risky === true || destructive;
  if (!risky && !isFileWrite) {
    if (isShell) risky = RISKY_SHELL.test(commandIntent);
    else if (capability.startsWith('connector')) risky = !!tool && MUTATION_TOOL.test(tool);
  }

  // outsideWorkdir: for a file write, is the target OUTSIDE the agent's own working folder? Edits inside
  // the folder are the agent doing its job (allow); writing to ~/.claude, another agent's dir, or system
  // paths is a real side effect (the policy gates it). A caller-supplied boolean wins (tests/policy_check);
  // otherwise we derive it from the path in tool_input vs `workdir`. No path we can see → treat as outside
  // (opaque write needs a human). Left undefined when it's not a file write or no workdir was provided.
  let outsideWorkdir = typeof args.outsideWorkdir === 'boolean' ? (args.outsideWorkdir as boolean) : undefined;
  let writeTargets: string[] | undefined;
  if (outsideWorkdir === undefined && isFileWrite && workdir) {
    const escapes = (t: string): boolean => {
      const rel = path.relative(workdir, path.resolve(workdir, t));
      return rel !== '' && (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
    };
    const target = typeof input.file_path === 'string' ? input.file_path
      : typeof input.notebook_path === 'string' ? input.notebook_path : '';
    // Codex's apply_patch carries its targets inside the patch envelope rather than a path field.
    const patched = !target && typeof input.command === 'string' ? applyPatchTargets(input.command) : [];
    if (target) {
      outsideWorkdir = escapes(target);
    } else if (patched.length) {
      outsideWorkdir = patched.some(escapes);   // one escaping target taints the whole patch
    } else {
      outsideWorkdir = true;                    // no path we can see → opaque write needs a human
    }
    // The RESOLVED absolute paths this write touches. `outsideWorkdir` collapses them to one boolean,
    // which is enough for policy but not for the file-write guard: denying a write to `~/.ssh` needs to
    // know WHICH path, not just that it's elsewhere. Emitted as its own fact so the guard stays a pure
    // function of the facts (and so the audit row shows what was actually targeted).
    const resolved = (target ? [target] : patched).map((t) => path.resolve(workdir, t));
    if (resolved.length) writeTargets = resolved;
  }

  // amountUsd: explicit fact → a *_usd key → for a payment tool, a bare amount/total (treated as USD).
  let amountUsd = num(args.amountUsd);
  if (amountUsd === undefined) {
    for (const [k, v] of entries) {
      if (AMOUNT_KEY.test(k) && num(v) !== undefined) { amountUsd = num(v); break; }
    }
  }
  if (amountUsd === undefined && tool && PAYMENT_TOOL.test(tool)) {
    for (const [k, v] of entries) {
      if (PAYMENT_AMOUNT_KEY.test(k) && num(v) !== undefined) { amountUsd = num(v); break; }
    }
  }

  // deleteCount: explicit fact → for a delete-ish call, the longest array's length (e.g. ids: [...]),
  // else a numeric count/limit field.
  let deleteCount = num(args.deleteCount);
  if (deleteCount === undefined && (destructive || (!!tool && DELETE_VERB.test(tool)))) {
    let maxArr = -1;
    for (const [, v] of entries) if (Array.isArray(v)) maxArr = Math.max(maxArr, v.length);
    if (maxArr >= 0) deleteCount = maxArr;
    else for (const [k, v] of entries) if (/^(count|limit)$/i.test(k) && num(v) !== undefined) { deleteCount = num(v); break; }
  }

  // email.send: an outbound email is its own governed capability (gated by recipient, not just the
  // send verb). Detect it by tool name for connector calls (and when already remapped to email.send),
  // then judge internal vs external against the workspace's own domains. No recipients parsed (opaque
  // args) → treated as EXTERNAL, the safe default (an unknown audience needs the human, not a free pass).
  const emailCapable = capability.startsWith('connector') || capability === 'email.send';
  let emailSend = args.emailSend === true;
  if (!emailSend && emailCapable && !!tool && EMAIL_SEND_TOOL.test(tool)) emailSend = true;
  let emailExternal: boolean | undefined;
  let emailExternalCount: number | undefined;
  let emailRecipients: string[] | undefined;
  if (emailSend) {
    emailRecipients = extractRecipients(entries);
    const org = new Set(orgDomains.map((d) => d.trim().toLowerCase().replace(/^@/, '')).filter(Boolean));
    // emailExternalCount = how many recipients are OUTSIDE the org — the fact the red bulk-external rule
    // reads (blasting many outsiders is the risk; internal fan-out isn't). emailExternal stays a boolean
    // for the yellow tier; unknown recipients (opaque args) count as external there but not as "bulk".
    const externalCount = emailRecipients.filter((a) => !org.has(emailDomain(a))).length;
    emailExternalCount = externalCount;
    emailExternal = args.emailExternal === true || emailRecipients.length === 0 || externalCount > 0;
  }

  // Host egress (Phase 2b): when host governance is ON, the caller passes the agent's granted host
  // matchers (an array, possibly empty; `null`/undefined = feature off). For a shell command we parse
  // the egress target and surface netEgress/host/hostAllowed/hostUnknown/hostPosture so the gate can
  // reclassify shell.exec → net.connect/ssh.exec and the policy can gate on the host. Parsing is
  // best-effort + fail-loud (host-match.ts) — never a firewall.
  let hostFacts: Record<string, unknown> | undefined;
  if (hostGrants && isShell && command) {
    const hf = computeHostFacts(command, hostGrants);
    if (hf.netEgress) hostFacts = hf as unknown as Record<string, unknown>;
  }

  // Semantic-guard Tier 1 (semantic-guard.ts): a CLEAR-CUT injection/exfiltration shape sets
  // `injectionSuspect`, a softer one sets `injectionUncertain` (the Tier-2 escalation hook). Screen the
  // RAW haystack (payloads intact — the opposite of sanitizeForIntent, which strips them). Skip
  // file.write: its haystack is file CONTENT, and a file that merely CONTAINS "curl … | bash" is not an
  // exfil the AGENT is performing. A caller-supplied fact wins (tests/policy_check). Fact only — the gate
  // decides whether to act (engine-level, toggle-gated), so this is inert until the guard is enabled.
  let injectionSuspect = args.injectionSuspect === true;
  let injectionUncertain = args.injectionUncertain === true;
  if (!isFileWrite && !injectionSuspect) {
    const screen = screenInjection(haystack);
    if (screen === 'suspect') injectionSuspect = true;
    else if (screen === 'uncertain') injectionUncertain = true;
  }

  const facts: Record<string, unknown> = { ...args, destructive, risky };
  if (injectionSuspect) facts.injectionSuspect = true;
  else if (injectionUncertain) facts.injectionUncertain = true;
  if (hostFacts) Object.assign(facts, hostFacts);
  if (outsideWorkdir !== undefined) facts.outsideWorkdir = outsideWorkdir;
  if (isShell && scripts.length) facts.scriptsInspected = scripts.map((sc) => sc.path);
  if (writeTargets) facts.writeTargets = writeTargets;
  if (deleteUnclear) facts.deleteUnclear = true;
  if (deleteReview) facts.deleteReview = deleteReview;
  else delete facts.deleteReview; // ours to compute, never a caller's to assert
  if (amountUsd !== undefined) facts.amountUsd = amountUsd;
  if (deleteCount !== undefined) facts.deleteCount = deleteCount;
  if (emailSend) {
    facts.emailSend = true;
    facts.emailExternal = emailExternal;
    facts.emailExternalCount = emailExternalCount;
    if (emailRecipients) facts.emailRecipients = emailRecipients;
  }

  // Workspace-defined custom patterns (Settings → Governance): each sets a boolean fact the policy
  // gates on — the extension point for operator-specific dangerous ops without editing this file.
  // Applied to shell + connector calls only (never file.write, whose haystack is file *content*).
  // For a shell command, match what it DOES (`shellEffectText`): the sanitized text minus the pieces that
  // can only read. A PR body, a `grep -i suspend` or a `sed -n` of the script MENTIONS the action; only
  // running it counts. Scripts the command executes get the same treatment.
  //
  // Script bodies are matched LINE BY LINE, not as one blob. Operator patterns are free-form, and the
  // multi-condition idiom `(?=[\s\S]*A)(?=[\s\S]*B)` is unanchored, so the engine retries it from every
  // start position — quadratic in the text length. On a 30 KB script that is ~0.3 s per pattern, spent
  // synchronously inside the gate (measured on globex, 2026-09-29). Per line it's negligible; the cost is
  // that a pattern needing two conditions on DIFFERENT lines of a script won't fire (the command line
  // itself is still matched whole, as before).
  const effectOf = (text: string): string => shellEffectText(sanitizeForIntent(text, { keepDataLines: true }), (t) => sanitizeForIntent(t, { dataScope: 'segment' }));
  const patternHaystack = !patterns.length ? '' : isShell ? `${tool}\n${effectOf(command)}` : `${tool}\n${haystack}`;
  const scriptLines = isShell && patterns.length ? scripts.flatMap((sc) => effectOf(sc.body).split('\n')).filter((l) => l.trim()) : [];
  for (const p of patterns) {
    if (!p || typeof p.pattern !== 'string' || typeof p.fact !== 'string' || !p.fact) continue;
    const scope = p.scope ?? 'any';
    const applies =
      scope === 'shell' ? capability === 'shell.exec'
      : scope === 'connector' ? capability.startsWith('connector')
      : capability === 'shell.exec' || capability.startsWith('connector');
    if (!applies || facts[p.fact] === true) continue;
    let re: RegExp;
    try {
      re = new RegExp(p.pattern, 'i');
    } catch {
      continue; // bad regex → ignore, never throw inside the gate
    }
    // Match the TOOL NAME too (a connector's `STRIPE_REFUND` / `delete_site` is the action itself), not
    // just the command + input values. Harmless for shell, where `tool` is 'Bash'.
    if (re.test(patternHaystack) || scriptLines.some((l) => re.test(l))) facts[p.fact] = true;
  }

  return facts;
}

/**
 * The CONTEXT rule for the `ask` tier (governance principle 5). An approval auto-clears — flows without
 * a self-addressed inbox card — only when the run is ATTENDED (a human started it, not an automation)
 * AND that human already holds approval authority for this level. Never applies to the `never` tier
 * (deny is decided before approval) — so this can't auto-clear an irreversible action.
 */
export function autoClearsApproval(level: ApprovalLevel, ctx: { initiatorRole?: Role | null; attended: boolean }): boolean {
  if (!ctx.attended || !ctx.initiatorRole) return false;
  return canApprove(ctx.initiatorRole, level);
}
