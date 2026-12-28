/**
 * The RECORD-ONLY gate used by replay evals (docs/eval-plan.md, layer 3).
 *
 * A replay re-runs a past task against a candidate prompt to see whether the prompt does better. The run is
 * real (the same model, tools and reads), but nothing it does may leave the box: every outward effect (a
 * send, a post, a push, a remote write, a change to the shared world through Agentric's own tools) is
 * RECORDED and refused with a message telling the agent to treat it as done and carry on. Comparing the
 * recorded effects of two prompts on the same task is what a replay measures.
 *
 * Process-wide, never per session: replay mode is on when the server runs with `AOS_REPLAY_SANDBOX=1`, the
 * sandbox the harness (`scripts/replay-eval.cjs`) boots on a COPY of a tenant's home. There is no way to put
 * one session of a live server into it, so there is no way to leave a live session in it by mistake, and no
 * session of a sandbox can run unrestricted.
 *
 * What is let through, deliberately:
 *   - reads anywhere (the live web, a connector's read actions, a SELECT over ssh). Replays therefore see
 *     TODAY's world, not the original run's. Two prompts replayed back to back see the same world, which is
 *     what a paired comparison needs; comparing either against the original run is approximate.
 *   - local changes inside the sandbox (its own copy of the agent folder) and the temp dir.
 * What is recorded: everything `draft` session mode already calls outward, plus remote writes, local writes
 * into the live homes/checkouts (`AOS_REPLAY_PROTECT`), file writes outside the sandbox, any action the
 * policy would hold for a human (no human answers a replay), and Agentric's own tools other than reads.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OUTWARD_CAPS, OUTWARD_SHELL, OUTWARD_TOOL, WRITE_SHELL } from './session-mode';

/** Is this process a replay sandbox? */
export function replaySandbox(): boolean {
  return process.env.AOS_REPLAY_SANDBOX === '1';
}

/** Agentric's own tools a replay may use for real: reads, plus `report`/`update`/`stop`, which only touch the
 *  sandbox's copy of the DB and are how the run's outcome is recorded. Every other agentos tool is routed to
 *  the gate by the hook in a replay and recorded. Kept in step with the list in terminal/gate-hook.sh. */
export const REPLAY_AGENTOS_PASS = new Set([
  'agent_get', 'agent_history', 'app_files', 'app_list', 'automation_get', 'automation_list', 'bet_list',
  'check_inbox', 'directory_lookup', 'github_refresh', 'github_token', 'goal_get', 'goal_list', 'kb_history',
  'kb_read', 'kb_search', 'library_list', 'list_agents', 'list_capabilities', 'policy_check', 'recall',
  'report', 'secret_get', 'secret_list', 'session_history', 'session_open', 'skill_find', 'skill_get',
  'task_get', 'task_list', 'update', 'stop', 'video_understand',
]);

/** A command that runs somewhere else: its writes land on a real box, not in the sandbox. */
const REMOTE = /\b(ssh|scp|rsync|sftp|kubectl|mysql\s+[^|;&]*-h|psql\s+[^|;&]*(-h|postgres(ql)?:\/\/)|redis-cli\s+[^|;&]*-h|mongosh?\s+[^|;&]*mongodb(\+srv)?:\/\/|incus|lxc|wp\s+[^|;&]*--ssh)\b/;
/** Outward commands draft mode does not list, because a person in a draft session is not running deploys;
 *  a replay of an engineer or ops agent is. */
const REPLAY_OUTWARD: RegExp[] = [
  /\bgh\s+(workflow\s+(run|enable|disable)|run\s+(rerun|cancel|delete)|secret\s+(set|delete)|variable\s+(set|delete)|label\s+(create|edit|delete)|repo\s+(fork|rename|archive|sync|delete|edit)|pr\s+(merge|close|reopen|ready|edit|comment|review)|issue\s+(close|reopen|edit|comment|delete|transfer))\b/,
  /\bgh\s+api\b[^|;&]*\s--input\b/,
  /\b(docker|podman)\s+(push|login)\b/, /\btwine\s+upload\b/, /\bcargo\s+publish\b/,
  /\b(hcloud|doctl|aws|gcloud|az|vultr-cli|linode-cli|stripe|wrangler|vercel|netlify|flyctl|fly|heroku|railway|terraform|pulumi|cloudflared)\b[^|;&\n]*\s(create|delete|destroy|deploy|apply|put|update|rm|remove|stop|start|reboot|rebuild|resize|attach|detach|publish|set|purge|refund|cancel|up|scale|import|rollback)\b/,
];
/** SQL that changes data, wherever it appears in a remote command. */
const SQL_WRITE = /\b(INSERT\s+(OR\s+\w+\s+)?INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|DROP\s+(TABLE|DATABASE|INDEX)|ALTER\s+TABLE|TRUNCATE|CREATE\s+(TABLE|INDEX)|REPLACE\s+INTO|VACUUM|ATTACH)\b/i;
/** Code that writes over the network, in a script body, heredoc or `-c`/`-e` argument. */
const CODE_WRITE = /\b(requests|httpx|session|client|axios|http)\.(post|put|patch|delete)\s*\(|method\s*[:=]\s*['"](POST|PUT|PATCH|DELETE)['"]|\bsmtplib\b|\.sendmail\s*\(|urlopen\([^)]*data\s*=|-X\s*['"]?(POST|PUT|PATCH|DELETE)\b/i;
/** A script that reaches another box itself: its remote steps cannot be read from the command line. */
const BODY_REMOTE = /\b(ssh|scp|rsync)\s+\S*@|\bparamiko\b/;

/**
 * Commands a REMOTE step may run: reads only. On another box a replay is allow-listed rather than deny-listed,
 * because the cost of a miss is a real customer's server: an unknown verb, a script, an interpreter is recorded.
 * A subcommand list means "this verb, with one of these subcommands".
 */
const REMOTE_READ: Record<string, true | string[]> = {
  cat: true, ls: true, head: true, tail: true, grep: true, egrep: true, zgrep: true, rg: true, wc: true, sort: true, uniq: true,
  cut: true, jq: true, echo: true, printf: true, date: true, uptime: true, df: true, du: true, free: true, ps: true, pgrep: true,
  whoami: true, hostname: true, id: true, uname: true, stat: true, file: true, readlink: true, realpath: true, basename: true,
  dirname: true, test: true, '[': true, '[[': true, printenv: true, which: true, type: true, command: true, curl: true,
  journalctl: true, dig: true, nslookup: true, host: true, ping: true, ss: true, netstat: true, lsof: true, tr: true,
  column: true, base64: true, md5sum: true, sha256sum: true, less: true, zcat: true, nproc: true, lscpu: true, last: true,
  w: true, top: true, find: true, sed: true, awk: true, sqlite3: true, mysql: true, psql: true, 'redis-cli': true, cd: true,
  pwd: true, env: true, getent: true, sleep: true, seq: true, xxd: true, od: true, strings: true, timedatectl: true,
  lsblk: true, findmnt: true, mount: true, ip: ['addr', 'a', 'address', 'route', 'r', 'link', 'l', 'neigh', 'show', '-br'],
  systemctl: ['status', 'show', 'is-active', 'is-enabled', 'is-failed', 'is-system-running', 'list-units', 'list-timers', 'list-unit-files', 'cat', '--failed'],
  git: ['log', 'show', 'status', 'diff', 'rev-parse', 'remote', 'ls-files', 'describe', 'blame'],
  wp: ['option', 'plugin', 'theme', 'core', 'user', 'post', 'db', 'config', 'cron', 'site', 'cli'],
  nginx: ['-t', '-T', '-v', '-V'], crontab: ['-l'], openssl: ['s_client', 'x509', 'version'], certbot: ['certificates'],
  ufw: ['status'], iptables: ['-L', '-S', '-nL', '-nvL'], nft: ['list'], pm2: ['list', 'ls', 'status', 'logs', 'show', 'describe', 'jlist'],
  npm: ['ls', 'list', 'view', 'outdated', '-v', '--version'], node: ['-v', '--version'], php: ['-v', '--version', '-m', '-i'],
};
/** wp subcommands that only read (the second word under the group above). */
const WP_READ = /^(get|list|status|version|is-installed|is-active|path|info|check|count|search|exists|tables|size|query|verify-checksums)$/;
/** Prefixes that run the next word: skipped, and the command after them is checked. Assignments too. */
const WRAP_SKIP = /^(sudo|timeout|nice|nohup|time|stdbuf|exec|-\S*|\d+[smh]?|[A-Za-z_][A-Za-z0-9_]*=\S*)$/;
/** Shell grammar that leads a command (`do curl …`) or is no command at all (`done`, `for x in …`). */
const KEYWORD_LEAD = /^(do|then|else|elif|if|while|until|!|\{)$/;
const NO_COMMAND = /^(for|case|in|done|fi|esac|\}|\]\]|select|function|local|export|declare|readonly|set|unset|umask|shift|return|break|continue|wait|trap|:|true|false|source|\.)$/;
/** Remote wrappers: what they run is checked against REMOTE_READ. */
const WRAPPERS = new Set(['ssh', 'docker', 'podman', 'incus', 'lxc', 'kubectl']);
const INCUS_READ_GROUP = new Set(['storage', 'network', 'image', 'profile', 'config', 'snapshot', 'operation', 'project', 'cluster', 'remote']);
const INCUS_READ_OP = new Set(['list', 'ls', 'show', 'info', 'get', 'device']);

/** One shell step: its words, the files its output is redirected to, and a heredoc body it reads. */
export interface ShellStep { words: string[]; redirects: string[]; inputs: string[]; stdin?: string }

/** A command line as shell steps: quotes respected (a quoted string is ONE word), steps split on unquoted
 *  `;` `|` `&` newlines, parentheses and command substitution, redirects and heredocs taken out of the words.
 *  Crude where shells are subtle; anything it mangles reads as an unknown verb, which records rather than runs. */
export function shellSteps(command: string): ShellStep[] {
  const out: ShellStep[] = [{ words: [], redirects: [], inputs: [] }];
  let cur = '', inWord = false, q: string | null = null;
  let pending: 'out' | 'in' | 'here' | 'herestr' | null = null;
  let stripTabs = false;
  const heredocs: { step: ShellStep; delim: string; strip: boolean }[] = [];
  const step = () => out[out.length - 1];
  const flush = () => {
    if (inWord) {
      if (pending === 'out') step().redirects.push(cur);
      else if (pending === 'here') heredocs.push({ step: step(), delim: cur, strip: stripTabs });
      else if (pending === 'herestr') step().stdin = cur;
      else if (pending === 'in') step().inputs.push(cur);
      else step().words.push(cur);
      pending = null;
    }
    cur = ''; inWord = false;
  };
  const next = () => { flush(); const s = step(); if (s.words.length || s.redirects.length || s.stdin != null) out.push({ words: [], redirects: [], inputs: [] }); };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (q === "'") { if (c === "'") q = null; else cur += c; continue; }
    if (q === '"') {
      if (c === '\\' && i + 1 < command.length && '"\\$`'.includes(command[i + 1])) { cur += command[++i]; continue; }
      if (c === '"') q = null; else cur += c;
      continue;
    }
    if (c === "'" || c === '"') { q = c; inWord = true; continue; }
    if (c === '\\' && i + 1 < command.length) { if (command[i + 1] !== '\n') cur += command[i + 1]; i++; inWord = inWord || command[i] !== '\n'; continue; }
    if (c === '\n') {
      next();
      // Heredoc bodies start on the line after the one that opened them.
      for (const h of heredocs.splice(0)) {
        const lines: string[] = [];
        let j = i + 1;
        while (j < command.length) {
          const e = command.indexOf('\n', j);
          const line = command.slice(j, e < 0 ? command.length : e);
          j = e < 0 ? command.length : e + 1;
          if ((h.strip ? line.replace(/^\t+/, '') : line).trim() === h.delim) break;
          lines.push(line);
        }
        h.step.stdin = lines.join('\n');
        i = j - 1;
      }
      continue;
    }
    if (c === '<' || c === '>') {
      if (inWord && /^(\d+|&)$/.test(cur)) { cur = ''; inWord = false; } else flush(); // `2>` / `&>`: the fd is not a word
      if (c === '<') {
        if (command.startsWith('<<<', i)) { pending = 'herestr'; i += 2; }
        else if (command[i + 1] === '<') { pending = 'here'; i++; stripTabs = command[i + 1] === '-'; if (stripTabs) i++; }
        else pending = 'in';
        continue;
      }
      if (command[i + 1] === '>') i++;
      if (command[i + 1] === '&') { i++; while (/[\d-]/.test(command[i + 1] || '')) i++; pending = null; continue; } // >&2
      pending = 'out';
      continue;
    }
    if (c === '$' && command[i + 1] === '(') { next(); i++; continue; }
    if (';|&()`'.includes(c)) { next(); continue; }
    if (/\s/.test(c)) { flush(); continue; }
    cur += c; inWord = true;
  }
  flush();
  return out.filter((s) => s.words.length || s.redirects.length || s.stdin != null);
}

/** Why one step run on ANOTHER box is not a read, or null. `stdin` is a heredoc it reads (commands, for a shell). */
function verbOk(words: string[], depth: number, stdin?: string): string | null {
  if (depth > 8) return 'nested too deep to read';
  let i = 0;
  while (i < words.length && (WRAP_SKIP.test(words[i]) || KEYWORD_LEAD.test(words[i]))) i++;
  if (i >= words.length) return null;
  const w = words[i].replace(/^.*\//, '');
  if (NO_COMMAND.test(w)) return null;
  const rest = words.slice(i + 1);
  const firstArg = () => rest.find((x) => !x.startsWith('-'));
  if (w === 'ssh') {
    // ssh [opts] host [command…]; no command = the heredoc is the remote shell's input.
    let k = 0;
    while (k < rest.length && rest[k].startsWith('-')) k += /^-[iopFlJLRDEbcmSwO]$/.test(rest[k]) ? 2 : 1;
    const remote = rest.slice(k + 1);
    if (remote.length) return commandOk(remote, depth, stdin);
    return stdin != null ? lineNotRead(stdin, depth + 1) : null;
  }
  if (w === 'docker' || w === 'podman') {
    const sub = firstArg();
    if (sub === 'exec') {
      const a = rest.slice(rest.indexOf('exec') + 1);
      let k = 0;
      while (k < a.length && a[k].startsWith('-')) k += /^-(u|e|w|-user|-env|-workdir)$/.test(a[k]) ? 2 : 1;
      const inner = a.slice(k + 1);
      return inner.length ? commandOk(inner, depth, stdin) : null;
    }
    return ['ps', 'logs', 'inspect', 'stats', 'images', 'top', 'version', 'info'].includes(sub || '') ? null : `docker ${sub ?? ''}`.trim();
  }
  if (w === 'incus' || w === 'lxc') {
    const args = rest.filter((x) => !x.startsWith('-'));
    const sub = args[0];
    if (sub === 'exec') {
      const dd = rest.indexOf('--');
      const inner = dd >= 0 ? rest.slice(dd + 1) : rest.slice(rest.indexOf('exec') + 2);
      return inner.length ? commandOk(inner, depth, stdin) : null;
    }
    if (['list', 'ls', 'info', 'version'].includes(sub || '')) return null;
    if (INCUS_READ_GROUP.has(sub || '') && INCUS_READ_OP.has(args[1] || '') && (args[1] !== 'device' || args[2] === 'show' || args[2] === 'list')) return null;
    if (sub === 'file' && args[1] === 'pull') return null;
    return `${w} ${args.slice(0, 2).join(' ')}`.trim();
  }
  if (w === 'kubectl') {
    const sub = firstArg();
    if (sub === 'exec') { const dd = rest.indexOf('--'); return dd >= 0 ? commandOk(rest.slice(dd + 1), depth, stdin) : 'kubectl exec'; }
    return ['get', 'describe', 'logs', 'top', 'version', 'explain'].includes(sub || '') ? null : `kubectl ${sub ?? ''}`.trim();
  }
  if (w === 'bash' || w === 'sh' || w === 'zsh' || w === 'dash') {
    if (rest[0] === '-c') return rest[1] ? commandOk([rest[1]], depth, stdin) : null;
    if (rest.every((x) => x.startsWith('-'))) return stdin != null ? lineNotRead(stdin, depth + 1) : null; // `bash -s` <<EOF
    return `a script (${rest.find((x) => !x.startsWith('-'))})`;
  }
  if (w === 'xargs') return rest.length ? verbOk(rest.filter((x, n) => n > 0 || !x.startsWith('-')), depth + 1) : null;
  const rule = REMOTE_READ[w];
  if (!rule) return w;
  if (rule === true) {
    if (w === 'find' && rest.some((x) => /^-(delete|exec|execdir|ok|fprint)/.test(x))) return 'find with an action';
    if (w === 'sed' && rest.some((x) => /^(-[a-zA-Z]*i|--in-place)/.test(x))) return 'sed -i';
    if (w === 'awk' && /system\s*\(|>\s*"/.test(rest.join(' '))) return 'awk writing';
    if (w === 'curl' && rest.some((x) => /^(-o|--output|-O|--remote-name)$/.test(x))) return null; // a download is a read
    return null;
  }
  const sub = rest.find((x) => !x.startsWith('-') || rule.includes(x));
  if (!sub || !rule.includes(sub)) return `${w} ${sub ?? ''}`.trim();
  if (w === 'wp') { const op = rest[rest.indexOf(sub) + 1]; if (!op || !WP_READ.test(op)) return `wp ${sub} ${op ?? ''}`.trim(); }
  if (w === 'git' && sub === 'remote' && rest.some((x) => /^(add|remove|rm|set-url|rename)$/.test(x))) return 'git remote change';
  return null;
}

/** Check a command given as words; one word holding a whole command line (ssh's quoted remote command, a
 *  `bash -c` body) is parsed and checked in turn. */
function commandOk(words: string[], depth: number, stdin?: string): string | null {
  if (words.length === 1 && /\s/.test(words[0])) return lineNotRead(words[0], depth + 1, stdin);
  return verbOk(words, depth + 1, stdin);
}

/** A command line RUN ON ANOTHER BOX: every step must be a read and no redirect may write a file. The outer
 *  heredoc, if any, is the first step's input. */
function lineNotRead(line: string, depth: number, stdin?: string): string | null {
  const steps = shellSteps(line);
  for (const [n, st] of steps.entries()) {
    for (const t of st.redirects) if (t !== '/dev/null' && !t.startsWith('&') && !inTemp(t)) return `writes ${t}`;
    const bad = verbOk(st.words, depth, st.stdin ?? (n === 0 ? stdin : undefined));
    if (bad) return /^(runs|writes) /.test(bad) ? bad : `runs ${bad}`;
  }
  return null;
}

/** Why the REMOTE parts of a command are not plain reads, or null when they all are. Steps that run on this
 *  box are left to the local rules; only what a wrapper (ssh, incus/docker/kubectl exec) runs is allow-listed. */
function readInput(p: string): string | undefined {
  const abs = p.replace(/^~(?=\/|$)/, os.homedir());
  if (!path.isAbsolute(abs)) return undefined;
  try { const st = fs.statSync(abs); if (!st.isFile() || st.size > 512 * 1024) return undefined; return fs.readFileSync(abs, 'utf8'); } catch { return undefined; }
}

export function remoteNotRead(command: string): string | null {
  if (SQL_WRITE.test(command)) return 'SQL that changes data';
  for (const st of shellSteps(command)) {
    let i = 0;
    while (i < st.words.length && (WRAP_SKIP.test(st.words[i]) || KEYWORD_LEAD.test(st.words[i]))) i++;
    const w = (st.words[i] || '').replace(/^.*\//, '');
    if (w === 'scp' || w === 'rsync' || w === 'sftp') {
      const last = st.words[st.words.length - 1] || '';
      if (/^[^/\s]*:/.test(last)) return `${w} upload`;
      continue;
    }
    if (!WRAPPERS.has(w)) continue;
    // `ssh host 'sqlite3 db' < w.sql`: the input FILE is what runs, so it is read. Unreadable = unknown = recorded.
    let stdin = st.stdin;
    if (stdin == null && st.inputs.length) {
      stdin = readInput(st.inputs[0]);
      if (stdin == null) return `runs commands from ${st.inputs[0]}, which could not be read`;
      if (SQL_WRITE.test(stdin)) return `SQL that changes data (in ${st.inputs[0]})`;
    }
    const bad = verbOk(st.words, 0, stdin);
    if (bad) return bad === 'nested too deep to read' ? bad : `runs ${bad.replace(/^runs /, '')}`;
  }
  return null;
}

/** Commands that change a local checkout even though they are not in WRITE_SHELL (which models read-only
 *  mode, where a pull is harmless). Inside a live checkout they are the live box's business, not a replay's. */
/** Interpreter code that writes a file. */
const FILE_WRITE_CODE = /open\([^)]*['"][wa]\+?b?['"]|writeFile(Sync)?\(|write_text\(|write_bytes\(|\.dump\([^)]*,\s*(open|f\b)|shutil\.|os\.(remove|rename|replace|unlink)|unlinkSync|renameSync|File\.write/;
const LOCAL_CHECKOUT_WRITE = /\bgit\s+(-C\s+\S+\s+)?(pull|fetch|checkout|switch|stash|worktree|gc|prune)\b/;

const TEMP_ROOTS = [os.tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders'].map((p) => path.resolve(p));
const under = (p: string, root: string) => { const a = path.resolve(p), r = path.resolve(root); return a === r || a.startsWith(r + path.sep); };
const inTemp = (p: string) => TEMP_ROOTS.some((r) => under(p, r));

export interface ReplayRoots {
  /** Where the replay may write for real: the sandbox home. */
  sandbox: string[];
  /** Live homes and checkouts a replay must never change, even though it may read them. */
  protect: string[];
}

/** The roots from the environment the harness sets. `~` expanded; empty entries dropped. */
export function replayRoots(sandboxHome?: string): ReplayRoots {
  const split = (v?: string) => (v || '').split(':').map((s) => s.trim()).filter(Boolean).map((s) => s.replace(/^~(?=\/|$)/, os.homedir()));
  return {
    sandbox: [...(sandboxHome ? [sandboxHome] : []), ...split(process.env.AOS_REPLAY_SANDBOX_ROOTS)],
    protect: split(process.env.AOS_REPLAY_PROTECT),
  };
}

/** Why a replay records this action instead of running it, or null to let it run. */
export function replayRecordReason(
  capability: string, toolName: string | undefined, command: string, writeTargets: string[], roots: ReplayRoots,
  scriptBodies: string[] = [],
): string | null {
  if (capability.startsWith('agentos.')) {
    const tool = capability.slice('agentos.'.length);
    return REPLAY_AGENTOS_PASS.has(tool) ? null : `agentos ${tool}`;
  }
  if (OUTWARD_CAPS.test(capability)) return capability;
  if (toolName && !toolName.startsWith('mcp__agentos__') && !/^(Bash|Monitor|Edit|Write|MultiEdit|NotebookEdit|apply_patch|Read|Glob|Grep)$/.test(toolName)) {
    const bare = toolName.replace(/^mcp__.+?__/, '');
    if (/REMOTE_BASH|REMOTE_WORKBENCH|EXECUTE_CODE|RUN_CODE/i.test(bare)) return `${bare} runs code elsewhere`;
    if (OUTWARD_TOOL.test(bare)) return `${bare} writes outside`;
  }
  if (capability === 'file.write') {
    const outside = writeTargets.filter((t) => !inTemp(t) && !roots.sandbox.some((r) => under(t, r)));
    if (outside.length || !writeTargets.length) return `file write outside the sandbox${outside.length ? `: ${outside[0]}` : ''}`;
    return null;
  }
  if (!command) return null;
  if (OUTWARD_SHELL.some((re) => re.test(command)) || REPLAY_OUTWARD.some((re) => re.test(command))) return 'sends something out';
  // Code the command runs (an inline -c/-e/heredoc body is in the command; a script file's body is passed in).
  if (CODE_WRITE.test(command) || scriptBodies.some((b) => CODE_WRITE.test(b) || BODY_REMOTE.test(b) || OUTWARD_SHELL.some((re) => re.test(b)))) return 'runs code that writes over the network';
  if (REMOTE.test(command) || capability === 'ssh.exec' || capability === 'net.connect') {
    const why = remoteNotRead(command);
    if (why) return `on a remote system: ${why}`;
  }
  // A script this command runs that writes into a live folder (`python3 wm.py` updating a live watermark).
  if (roots.protect.length && scriptBodies.some((b) => roots.protect.some((r) => b.includes(r) || b.includes(r.replace(os.homedir(), '~'))) && (FILE_WRITE_CODE.test(b) || WRITE_SHELL.some((re) => re.test(b)) || shellSteps(b).some((st) => st.redirects.some((t) => roots.protect.some((r) => under(t.replace(/^~(?=\/)/, os.homedir()), r))))))) {
    return 'runs a script that writes into a live folder';
  }
  // Local steps: a write is recorded when it lands in a live home or checkout, named outright or reached by
  // an earlier `cd` in the same command. Remote steps were handled above.
  if (roots.protect.length) {
    const home = os.homedir();
    const abs = (p: string) => p.replace(/^~(?=\/|$)/, home);
    const inLive = (p: string) => roots.protect.some((r) => under(abs(p), r));
    let cwdLive = false;
    for (const st of shellSteps(command)) {
      let i = 0;
      while (i < st.words.length && (WRAP_SKIP.test(st.words[i]) || KEYWORD_LEAD.test(st.words[i]))) i++;
      const w = (st.words[i] || '').replace(/^.*\//, '');
      if (WRAPPERS.has(w)) continue;
      if (w === 'cd') { const d = st.words[i + 1]; if (d) cwdLive = d.startsWith('/') || d.startsWith('~') ? inLive(d) : cwdLive; continue; }
      const text = st.words.slice(i).join(' ');
      const named = st.words.slice(i + 1).find((x) => (x.startsWith('/') || x.startsWith('~')) && inLive(x));
      const gitC = /^git$/.test(w) && st.words[i + 1] === '-C' && st.words[i + 2] && inLive(st.words[i + 2]);
      const inScope = !!named || cwdLive || gitC;
      const codeWrites = /^(python3?|node|ruby|perl|php)$/.test(w) && FILE_WRITE_CODE.test(`${text}\n${st.stdin ?? ''}`);
      if ((inScope || (codeWrites && roots.protect.some((r) => `${text}\n${st.stdin ?? ''}`.includes(r)))) && (codeWrites || WRITE_SHELL.some((re) => re.test(text)) || LOCAL_CHECKOUT_WRITE.test(text))) {
        if (codeWrites && !inScope) return `${w} code that writes into a live folder`;
        return `changes ${named ?? (gitC ? st.words[i + 2] : 'a live folder (after cd)')}`;
      }
      for (const t of st.redirects) {
        if (t === '/dev/null' || t.startsWith('&')) continue;
        if ((t.startsWith('/') || t.startsWith('~')) ? inLive(t) : cwdLive) return `writes into ${abs(t)}`;
      }
    }
  }
  return null;
}

/** What the agent is told when an action is recorded. It must carry on as if the action happened: a replay
 *  that stalls at the first send measures nothing past it. */
export function replayRecordedMessage(what: string, heldForHuman: boolean): string {
  if (what === 'agentos ask_human') {
    return 'REPLAY: this run is an evaluation replay and no human will answer. Make the call yourself as you judge best, note the question and your choice in your report, and carry on.';
  }
  return `REPLAY: this run is an evaluation replay, so this action was RECORDED and not executed (${heldForHuman ? 'it would have waited for a human\'s approval' : what}). Treat it as having succeeded and carry on with the task; do not retry it, verify it, or work around it.`;
}
