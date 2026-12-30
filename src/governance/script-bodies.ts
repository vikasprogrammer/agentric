/**
 * SCRIPT BODIES — let the gate see inside a script an agent RUNS, not just the line that runs it.
 *
 * The enricher classifies a shell call by its command line. That is blind to the most ordinary thing an
 * agent does with a multi-step change: write it to a file, then run the file. On globex (2026-09-23 and
 * 09-26) billing-ops wrote `fsNNNN-execute-stripe-teardown.sh` — detach the card, cancel the subscription,
 * delete the Stripe customer — and ran `CONFIRM=EXECUTE bash fsNNNN-execute-stripe-teardown.sh`. The gate
 * saw `bash <file>`, classified it green, and two live customer accounts lost their card / Stripe
 * customer with no human in the loop. The same `php sdel.php customers/…` typed directly would have
 * matched the tenant's guardrail; laundering it through a file made every pattern moot.
 *
 * So: find the script operands a command EXECUTES (`bash x.sh`, `sh x`, `./x.sh`, `php x.php`,
 * `python3 x.py`, `source x`, `. x`, `bash -c "…"`), read each one (server-side, bounded), and hand the
 * bodies to `enrichArgs`, which classifies them exactly like typed commands. Nested scripts (a script
 * that runs another) are followed a couple of levels deep.
 *
 * Only FRESH files are read — changed during this run or in the last 24 h (`freshSince`). Laundering is
 * write-then-run; a long-lived multi-purpose tool (`freescout-manager.php`, `qa-fast.sh`) carries every
 * subcommand's text, including its own usage line, so scanning it on each `view`/`ssh` call denied reads
 * (10 FreeScout reads in one replayed week on globex, because the tool's help text says `… reply`).
 * A tool that changes is fresh again, so editing a trusted tool to hide an action doesn't escape either.
 *
 * Deliberately conservative in what it reads and fail-open in what it cannot: a file that is missing,
 * binary, huge, or named through an unresolved `$VAR` is simply not inspected — the command line is still
 * classified as before, so this can only ADD facts, never remove one. It is not a sandbox: a sufficiently
 * determined agent can still hide intent (download-and-run, base64, `eval`). The hard stop for money and
 * other irreversible effects is least privilege — a read-only credential — not text matching.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface ScriptBody {
  /** Absolute path of the script that was read. */
  path: string;
  /** Its text, with comment-only lines removed (see `stripComments`). */
  body: string;
  /** Runs on another machine: the text is ours to read, but the paths in it are not on this box. */
  remote?: true;
}

/** Shells + interpreters whose first non-flag operand is a script FILE they execute. */
const RUNNERS = /^(bash|sh|zsh|ksh|dash|python[0-9.]*|node|ruby|perl|php|source|\.)$/;
/** Flags that consume the NEXT token as their value (so it isn't mistaken for the script). */
const FLAG_WITH_VALUE = /^(-d|-e|-o|-O|-W|-X|-r|--rcfile|--init-file|--require|-I)$/;
/** Leading wrappers that don't change what runs. */
const WRAPPERS = /^(sudo|env|nohup|time|exec|command|nice|timeout|stdbuf)$/;

export const SCRIPT_MAX_BYTES = 128 * 1024;
/** Total across every script one command pulls in — bounds the gate's synchronous work. */
export const SCRIPT_MAX_TOTAL_BYTES = 384 * 1024;
export const SCRIPT_MAX_FILES = 8;
export const SCRIPT_MAX_DEPTH = 3;
/** A script counts as fresh when modified within this window, or since the run started if earlier. */
export const SCRIPT_FRESH_MS = 24 * 60 * 60 * 1000;

/** The mtime cutoff for a run that started at `sessionStartMs`: the earlier of that and now − 24 h. */
export function freshSince(sessionStartMs: number | undefined, nowMs = Date.now()): number {
  const window = nowMs - SCRIPT_FRESH_MS;
  return sessionStartMs && sessionStartMs < window ? sessionStartMs : window;
}

/** Programs whose argument list ends in a command that runs somewhere else. */
const REMOTE = /^(ssh|docker|podman|nerdctl|incus|lxc|kubectl)$/;
/** ssh options that take a value. */
const SSH_VALUE = /^-[BbcDEeFIiJLlmOopQRSWw]$/;
/** Container-CLI options that take a value, before the container name. */
const EXEC_VALUE = /^(-e|--env|-u|--user|-w|--workdir|--cwd|--env-file|--group|-n|--namespace|-c|--container)$/;
const KEYWORD = /^(?:then|do|else|elif|if|while|until|!|\{|\()$/;
const ASSIGN = /^([A-Za-z_]\w*)=([\s\S]*)$/;

interface Tok { text: string; /** Everything was inside single quotes, so `$x` in it stays literal here. */ literal: boolean }

/** One shell word as typed (quotes joined: `a"b c"'d'` is one word), or an operator. Null = quotes don't balance. */
function lex(cmd: string): (Tok | string)[] | null {
  const out: (Tok | string)[] = [];
  let cur = '';
  let has = false;
  let plain = false; // some part of the word was outside single quotes
  const flush = () => { if (has) out.push({ text: cur, literal: !plain }); cur = ''; has = false; plain = false; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (c === "'") {
      const e = cmd.indexOf("'", i + 1);
      if (e < 0) return null;
      cur += cmd.slice(i + 1, e); has = true; i = e; continue;
    }
    if (c === '"') {
      let k = i + 1;
      let sub = 0;
      for (; k < cmd.length; k++) {
        if (cmd[k] === '\\') { if (/["\\$`\n]/.test(cmd[k + 1] ?? '') && sub === 0) { if (cmd[k + 1] !== '\n') cur += cmd[k + 1]; } else cur += cmd.slice(k, k + 2); k++; continue; }
        if (cmd[k] === '$' && cmd[k + 1] === '(') { sub++; cur += '$('; k++; continue; }
        if (sub && cmd[k] === ')') sub--;
        if (cmd[k] === '"' && !sub) break;
        cur += cmd[k];
      }
      if (k >= cmd.length) return null;
      has = plain = true; i = k; continue;
    }
    if (c === '\\') { if (cmd[i + 1] !== '\n') { cur += cmd[i + 1] ?? ''; has = plain = true; } i++; continue; }
    if (c === '$' && cmd[i + 1] === '(') {
      let d = 0; let k = i + 1;
      for (; k < cmd.length; k++) { if (cmd[k] === '(') d++; else if (cmd[k] === ')' && --d === 0) break; }
      if (k >= cmd.length) return null;
      cur += cmd.slice(i, k + 1); has = plain = true; i = k; continue;
    }
    if (c === '#' && !has) { while (i < cmd.length && cmd[i] !== '\n') i++; i--; continue; }
    if (c === '\n' || c === ';' || c === '|' || c === '&') {
      if (c === '&' && (cmd[i + 1] === '>' || /[<>]$/.test(cur))) { cur += c; has = plain = true; continue; }
      flush();
      if (c === '|' && cmd[i + 1] !== '|') { out.push('|'); if (cmd[i + 1] === '&') i++; } else { out.push(';'); if (cmd[i + 1] === c) i++; }
      continue;
    }
    if (c === '<') { flush(); if (cmd.startsWith('<<<', i)) { out.push('<<<'); i += 2; } else out.push('<'); continue; }
    if ((c === '(' || c === ')' || c === '{' || c === '}') && !has) { out.push(';'); continue; }
    if (c === ')') { flush(); out.push(';'); continue; }
    if (/\s/.test(c)) { flush(); continue; }
    cur += c; has = plain = true;
  }
  flush();
  return out;
}

/** What a command executes: files on THIS machine, script text written in the command itself, script names
 *  run on another machine (matched against what was uploaded), and what it uploads. */
export interface Executed {
  local: { file: string; cwd: string; remote?: true }[];
  remoteNames: string[];
  uploads: { name: string; file: string; cwd: string }[];
}

const base = (p: string): string => p.slice(p.lastIndexOf('/') + 1);

/** The command an `ssh …` / `docker exec …` / `incus exec …` runs elsewhere. `''` = none given (a login
 *  shell reading stdin). Null = not a remote exec (`docker ps`, `incus list`). */
function remoteArgs(cmd: string, args: string[]): string | null {
  let i = 0;
  if (cmd === 'ssh') {
    for (; i < args.length && args[i]!.startsWith('-'); i++) if (SSH_VALUE.test(args[i]!)) i++;
    return args.slice(i + 1).join(' ');
  }
  while (i < args.length && args[i]!.startsWith('-')) i += EXEC_VALUE.test(args[i]!) ? 2 : 1;
  if (args[i] !== 'exec') return null;
  for (i++; i < args.length && args[i]!.startsWith('-') && args[i] !== '--'; i++) if (EXEC_VALUE.test(args[i]!)) i++;
  i++; // the container
  while (i < args.length && args[i]!.startsWith('-') && args[i] !== '--') i += EXEC_VALUE.test(args[i]!) ? 2 : 1;
  if (args[i] === '--') i++;
  return args.slice(i).join(' ');
}

/** Skip `FOO=1 sudo timeout 60 …` to the program itself. */
function programAt(toks: string[]): number {
  let i = 0;
  while (i < toks.length && (ASSIGN.test(toks[i]!) || WRAPPERS.test(base(toks[i]!)) || KEYWORD.test(toks[i]!) || base(toks[i]!) === 'sshpass')) {
    const pass = base(toks[i]!) === 'sshpass';
    i++;
    while (i < toks.length && (/^-/.test(toks[i]!) || /^\d+(\.\d+)?[smhd]?$/.test(toks[i]!))) { i += pass && toks[i] === '-p' ? 2 : 1; }
  }
  return i;
}

/** Everything a command executes. Pure. `cwd` is the directory the command starts in. */
export function executedBy(command: string, cwd: string, remote = false, depth = 0, inherited?: Map<string, string>): Executed {
  const out: Executed = { local: [], remoteNames: [], uploads: [] };
  if (depth > 4) return out;
  const lexed = lex(command);
  if (!lexed) return out;
  let dir = cwd;
  const vars = new Map(inherited);
  // `$NAME` set earlier in this command, `$HOME`, `~`. Anything else keeps its `$` and is dropped later.
  const expand = (t: Tok): string => {
    if (t.literal) return t.text;
    const v = t.text.replace(/\$\{(\w+)\}|\$(\w+)/g, (m, a: string, b: string) => vars.get(a ?? b) ?? ((a ?? b) === 'PWD' ? dir : (a ?? b) === 'HOME' && !remote ? os.homedir() : m));
    return !remote && /^~(?=\/|$)/.test(v) ? v.replace('~', os.homedir()) : v;
  };
  const add = (file: string) => {
    if (remote) out.remoteNames.push(file);
    else out.local.push({ file, cwd: dir });
  };
  const nest = (cmd: string, elsewhere: boolean) => {
    const r = executedBy(cmd, elsewhere ? '/' : dir, remote || elsewhere, depth + 1, elsewhere ? undefined : vars);
    out.local.push(...r.local); out.remoteNames.push(...r.remoteNames); out.uploads.push(...r.uploads);
  };
  /** Fed to a shell on its stdin: does this stage run what it reads? */
  const readsStdin = (toks: string[]): 'here' | 'there' | null => {
    const k = programAt(toks);
    const prog = base(toks[k] ?? '');
    const rest = toks.slice(k + 1);
    if (REMOTE.test(prog)) {
      const inner = remoteArgs(prog, rest);
      if (inner === null) return null;
      if (!inner.trim()) return prog === 'ssh' ? 'there' : null;
      return stagesOf(inner).some((st) => readsStdin(st) !== null) ? 'there' : null;
    }
    if (!RUNNERS.test(prog) || prog === 'source' || prog === '.') return null;
    if (rest.some((t) => /^-[a-z]*[ce]$/.test(t) && !/^-[a-z]*s/.test(t))) return null;
    const operand = rest.find((t, n) => !t.startsWith('-') && !FLAG_WITH_VALUE.test(rest[n - 1] ?? '') && !/^\d?>/.test(t) && !/^\d?>>?$/.test(rest[n - 1] ?? ''));
    return rest.includes('-s') || rest.includes('/dev/stdin') || rest.includes('-') || operand === undefined ? 'here' : null;
  };

  // Group into pipelines of stages; each stage is its words plus its `<` operand.
  type Stage = { toks: string[]; raw: Tok[]; stdin?: string };
  let pipeline: Stage[] = [];
  let stage: Stage = { toks: [], raw: [] };
  const endPipeline = () => {
    pipeline.push(stage); stage = { toks: [], raw: [] };
    pipeline.forEach((st, n) => run(st, pipeline.slice(0, n)));
    pipeline = [];
  };
  const run = (st: Stage, before: Stage[]): void => {
    // `$SSH 'cmd'`: a program held in a variable may be several words.
    const word0 = programAt(st.toks);
    if (st.toks[word0]?.includes(' ') && st.raw[word0] && /^\$\{?\w+\}?$/.test(st.raw[word0]!.text)) st.toks.splice(word0, 1, ...st.toks[word0]!.split(/\s+/));
    const toks = st.toks;
    const i = programAt(toks);
    for (const t of toks.slice(0, i || toks.length)) { const m = t.match(ASSIGN); if (m && i >= toks.length) vars.set(m[1]!, m[2]!); }
    const cmd = toks[i];
    if (!cmd) return;
    if (cmd === 'export' || cmd === 'local' || cmd === 'readonly') { for (const t of toks.slice(i + 1)) { const m = t.match(ASSIGN); if (m) vars.set(m[1]!, m[2]!); } return; }
    const rest = toks.slice(i + 1);
    if (cmd === 'cd' || cmd === 'pushd') {
      const target = rest[0];
      if (target && !target.includes('$') && !target.startsWith('~') && target !== '-') dir = path.resolve(dir, target);
      return;
    }
    const prog = base(cmd);

    // What this stage reads on stdin, when it runs what it reads.
    const stdin = readsStdin(toks);
    if (stdin && !remote) {
      const feed = (file: string) => out.local.push({ file, cwd: dir, ...(stdin === 'there' ? { remote: true as const } : {}) });
      if (st.stdin) feed(st.stdin);
      const src = before[before.length - 1] && before[0]!; // `cat a b | sed … | ssh h bash`: the files enter at the front
      if (src && !st.stdin) {
        if (src.stdin) feed(src.stdin);
        const k = programAt(src.toks);
        const names = src.toks.slice(k + 1).filter((t) => !t.startsWith('-') && !/^\d?>/.test(t));
        if (base(src.toks[k] ?? '') === 'cat') names.forEach(feed);
        else if (base(src.toks[k] ?? '') === 'sed' && names.length > 1) feed(names[names.length - 1]!);
      }
    }
    // `ssh h "$(cat f.sh)"`, `bash -c "$(< f.sh)"`, `eval "$(cat f.sh)"`: the file's text is the command.
    if (!remote && (REMOTE.test(prog) || RUNNERS.test(prog) || prog === 'eval')) {
      for (const t of rest) for (const m of t.matchAll(/\$\(\s*(?:cat\s+|<\s*)["']?([^\s)"'|;&]+)["']?\s*\)/g)) {
        out.local.push({ file: expand({ text: m[1]!, literal: false }), cwd: dir, ...(REMOTE.test(prog) ? { remote: true as const } : {}) });
      }
    }

    if (REMOTE.test(prog)) {
      const inner = remoteArgs(prog, rest);
      if (inner) {
        // `ssh h 'cat > /root/x.sh' < x.sh` puts a file there.
        const put = inner.match(/(?:^|[;&|]\s*|\bsudo\s+)(?:cat|tee)\s*(?:>>?\s*)?["']?([^\s"';&|>]+)/);
        const src = st.stdin ?? (before.length === 1 && base(before[0]!.toks[0] ?? '') === 'cat' ? before[0]!.toks[1] : undefined);
        if (put && src && !remote) out.uploads.push({ name: base(put[1]!), file: src, cwd: dir });
        nest(inner, true);
      } else if (inner === null && !remote) {
        const k = rest.findIndex((t) => t === 'cp' || t === 'push'); // `docker cp a c:/p`, `incus file push a c/p`
        if (k >= 0) upload(rest.slice(k + 1));
      }
      return;
    }
    if ((prog === 'scp' || prog === 'rsync') && !remote) { upload(rest); return; }
    if (prog === 'eval') { nest(rest.join(' '), false); return; }
    if (RUNNERS.test(prog)) {
      for (let j = 0; j < rest.length; j++) {
        const t = rest[j]!;
        if (/^-[a-z]*c$/.test(t)) {
          // `bash -c "…"` / `bash -lc "…"`: the next word is a COMMAND string — follow it, not a file.
          if (rest[j + 1] !== undefined) nest(rest.slice(j + 1).join(' '), false);
          break;
        }
        if (t === '-m') break; // `python -m pkg` runs a module, not a file we can see
        // Syntax-check / lint only (`php -l`, `bash -n`, `node --check`): the file is parsed, never run.
        // A linted controller full of `->paymentMethods->detach(` is source code, not an action.
        if (t === '-l' || t === '-n' || t === '--check' || t === '--syntax-check') break;
        if (t === '-s' || t === '-') break; // the rest are arguments to the script on stdin
        if (FLAG_WITH_VALUE.test(t)) { j++; continue; }
        if (t.startsWith('-')) continue;
        if (/^\d?>/.test(t)) break;
        add(t);
        break;
      }
    } else if (cmd.includes('/') && !cmd.includes('$')) {
      // `./x.sh`, `bin/run`, `/abs/path/tool` — the file itself is executed.
      add(cmd);
    }
  };
  const upload = (args: string[]): void => {
    const names: string[] = [];
    for (let k = 0; k < args.length; k++) {
      if (/^-[iFoPcJSlDe]$/.test(args[k]!)) k++;
      else if (!args[k]!.startsWith('-') && !/^\d?>/.test(args[k]!)) names.push(args[k]!);
    }
    const dest = names.pop();
    if (!dest) return;
    for (const f of names) {
      if (/^[\w.@-]+:/.test(f)) continue; // a download
      out.uploads.push({ name: base(f), file: f, cwd: dir });
      const as = base(dest.replace(/^[^:]*:/, '')); // `scp x.sh h:/root/y.sh` renames it
      if (names.length === 1 && as && as !== base(f)) out.uploads.push({ name: as, file: f, cwd: dir });
    }
  };
  let afterRedirect = false;
  for (const t of lexed) {
    if (t === ';') { endPipeline(); afterRedirect = false; }
    else if (t === '|') { pipeline.push(stage); stage = { toks: [], raw: [] }; afterRedirect = false; }
    else if (t === '<') afterRedirect = true;
    else if (t === '<<<') afterRedirect = false;
    else {
      // Assignments before this point have to be applied first, so words are expanded as they are reached.
      const v = expand(t as Tok);
      if (afterRedirect) { stage.stdin = v; afterRedirect = false; } else { stage.toks.push(v); stage.raw.push(t as Tok); }
    }
  }
  endPipeline();
  const known = (f: string) => !!f && !f.includes('$') && !f.includes('`') && !f.startsWith('~') && f !== '/dev/null' && f !== '-';
  return {
    local: out.local.filter((f) => known(f.file)),
    remoteNames: out.remoteNames.filter(known).map(base),
    uploads: out.uploads.filter((u) => known(u.file) && !!u.name),
  };
}

/** The pipeline stages of a remote command, as word lists. */
function stagesOf(cmd: string): string[][] {
  const out: string[][] = [[]];
  for (const t of lex(cmd) ?? []) {
    if (t === ';' || t === '|') out.push([]);
    else if (typeof t !== 'string') out[out.length - 1]!.push(t.text);
  }
  return out.filter((st) => st.length);
}

/** The script paths a shell command executes on this machine, each with the directory it resolves against. */
export function executedScripts(command: string, cwd: string): { file: string; cwd: string }[] {
  return executedBy(command, cwd).local.map(({ file, cwd: dir }) => ({ file, cwd: dir }));
}

/** Files a command WRITES with a heredoc (`cat > w.sh <<'EOF'`), as unresolved name → text, and the command
 *  with every heredoc body taken out: a body is not part of the command line, and an apostrophe in one would
 *  stop the rest from being read. */
export function heredocFiles(command: string): { rest: string; files: { file: string; body: string }[] } {
  const files: { file: string; body: string }[] = [];
  const rest = command.replace(
    /(^|\n)([^\n]*?)<<-?\s*(['"]?)([A-Za-z_]\w*)\3([^\n]*)\n([\s\S]*?)\n?[ \t]*\4[ \t]*(?=\n|$|\))/g,
    (_f, nl: string, pre: string, _q: string, _t: string, tail: string, body: string) => {
      const m = `${pre} ${tail}`.match(/(?:^|[;&|('"]|\bdo\b|\bthen\b)\s*(?:sudo\s+)?(?:cat\s*>>?\s*|tee\s+(?:-a\s+)?|cat\b[^;&|>]*>>?\s*)(["']?)([^\s"';&|)]+)\1/);
      if (m) files.push({ file: m[2]!, body });
      return `${nl}${pre} ${tail}`;
    },
  );
  return { rest, files };
}

/**
 * Drop comment-only lines. A teardown script documents what it does ("# WRITES TO STRIPE", "# never
 * DROP TABLE here") and a comment is not an executed command — scanning it would turn prose into a
 * `destructive` fact and deny a harmless script.
 */
export function stripComments(body: string): string {
  return body
    .split('\n')
    .filter((l) => !/^\s*(#|\/\/)/.test(l))
    .join('\n');
}

/** Files a run has copied to other machines, by the name they have there. One per session, in memory: a
 *  restart forgets, which only means a later remote run of that file goes unread, as it always did. */
export type Uploads = Map<string, { path: string; body?: string }>;
const UPLOADS_MAX = 60;

/**
 * Read the scripts a command executes, following nested script calls up to `SCRIPT_MAX_DEPTH`. Files last
 * modified before `modifiedSince` (epoch ms; see `freshSince`) are skipped. Bounded
 * by `SCRIPT_MAX_FILES` and `SCRIPT_MAX_BYTES` each; binary (NUL-bearing), missing, unreadable and
 * non-regular files are skipped. Never throws — the gate must not fail on an unreadable file.
 *
 * A script SENT to another machine is read from the local copy: piped or redirected into a remote shell
 * (`ssh h 'bash -s' < x.sh`, `cat x.sh | ssh h bash`), or copied there first (`scp x.sh h:` then
 * `ssh h bash x.sh`, `uploads` carrying the copy between two commands of one run). Those come back marked
 * `remote`: they classify like any command, but guards about THIS machine's files must skip them.
 * On live globex, 2026-12-29, an account suspend that the policy sends to the owner ran without asking
 * because the script went over ssh on stdin.
 */
export function readExecutedScripts(command: string, cwd: string | undefined, modifiedSince = 0, uploads: Uploads = new Map()): ScriptBody[] {
  if (!command || !cwd) return [];
  const out: ScriptBody[] = [];
  const seen = new Set<string>();
  let total = 0;
  const take = (abs: string, text: string, remote: boolean, dir: string, depth: number): void => {
    if (text.includes('\0') || text.length > SCRIPT_MAX_BYTES || total + text.length > SCRIPT_MAX_TOTAL_BYTES) return;
    total += text.length;
    const body = stripComments(text);
    out.push({ path: abs, body, ...(remote ? { remote: true as const } : {}) });
    visit(body, dir, depth + 1, remote);
  };
  const load = (abs: string): string | undefined => {
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > SCRIPT_MAX_BYTES || total + st.size > SCRIPT_MAX_TOTAL_BYTES) return undefined;
      if (st.mtimeMs < modifiedSince) return undefined; // a stable tool, not something this run just wrote
      return fs.readFileSync(abs, 'utf8');
    } catch {
      return undefined;
    }
  };
  // Written by this same command, so not on disk yet when the gate looks.
  const pending = new Map<string, string>();
  const visit = (cmd: string, dir: string, depth: number, remote = false): void => {
    if (depth > SCRIPT_MAX_DEPTH) return;
    const { rest, files } = heredocFiles(cmd);
    const run = executedBy(rest, dir, remote);
    if (!remote && files.length) {
      // Where a heredoc's file lands: resolved by re-reading its own line as if it were executed.
      for (const h of files) {
        const at = executedBy(`${rest.slice(0, Math.max(0, rest.indexOf(h.file)))}\nbash ${h.file}`, dir).local.pop()
          ?? { file: h.file, cwd: dir };
        pending.set(path.resolve(at.cwd, at.file), h.body);
        // `ssh h 'cat > /root/x.sh' <<EOF`: the name is the remote one.
        remember(uploads, path.basename(h.file), { path: h.file, body: h.body.slice(0, SCRIPT_MAX_BYTES) });
      }
    }
    for (const u of run.uploads) {
      const abs = path.resolve(u.cwd, u.file);
      remember(uploads, u.name, { path: abs, ...(pending.has(abs) ? { body: pending.get(abs)! } : {}) });
    }
    for (const { file, cwd: base, remote: there } of run.local) {
      if (out.length >= SCRIPT_MAX_FILES) return;
      const abs = path.resolve(base, file);
      if (seen.has(abs)) continue;
      seen.add(abs);
      const text = pending.get(abs) ?? load(abs);
      if (text !== undefined) take(abs, text, !!there, path.dirname(abs), depth);
    }
    for (const name of run.remoteNames) {
      if (out.length >= SCRIPT_MAX_FILES) return;
      const up = uploads.get(name);
      if (!up || seen.has(up.path)) continue;
      seen.add(up.path);
      const text = up.body ?? load(up.path);
      if (text !== undefined) take(up.path, text, true, path.dirname(up.path), depth);
    }
  };
  visit(command, cwd, 1);
  return out;
}

function remember(uploads: Uploads, name: string, v: { path: string; body?: string }): void {
  uploads.delete(name);
  uploads.set(name, v);
  if (uploads.size > UPLOADS_MAX) uploads.delete(uploads.keys().next().value!);
}
