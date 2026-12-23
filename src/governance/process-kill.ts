/**
 * MASS-KILL GUARD — a shell call may not take down the server that governs it.
 *
 * An agent runs as the same OS user as the Agentric server, its tmux server and every other session, so a
 * loose `pkill` reaches all of them. Twice in one hour on northwind (2026-12-23) an engineer agent tidying up
 * a dev server ran `pkill -f "next-server" -u $USER -n`. BSD/macOS `pkill` stops reading options at the
 * FIRST pattern, so `-u`, the user name and `-n` became three more patterns; with `-f` the user name matched
 * every command line containing `/Users/<name>/…` — three tenants' servers, every tmux server, the human's
 * own ssh terminals. Every live session on the box read as "crashed". On Linux the same line is harmless.
 *
 * The check asks what the command would HIT: it works out the patterns the way this platform's own `pkill`
 * does, then tests them against the command lines of the processes that must survive ({@link vitalProcesses}).
 * A specific pattern (`pkill -f "next dev -p 4555"`, by far the common case) never matches one and passes.
 *
 * An INTENT check like `protected-read.ts` beside it, not a wall: a pattern held in an unknown variable, or
 * a kill issued from Python, isn't seen. Folded in with `stricterDecision`, so it can only tighten.
 */
import * as os from 'os';
import * as path from 'path';
import { Decision } from '../types';
import type { ScriptBody } from './script-bodies';

const ALLOW: Decision = { effect: 'allow', riskClass: 'green', reason: 'no broad process kill' };

export interface VitalProcess { name: string; args: string; what: string }

/** The processes a kill must never reach, as `ps` shows them: this server, its tmux server, its ttyd. */
export function vitalProcesses(dataHome?: string, serverArgv: string[] = process.argv): VitalProcess[] {
  const home = dataHome ?? path.join(os.homedir(), 'agent-os-data');
  const sock = path.join(home, 'tmux.sock');
  const repo = path.resolve(__dirname, '..', '..');
  return [
    { name: 'node', args: ['node', ...serverArgv.slice(1)].join(' '), what: 'the Agentric server' },
    { name: 'node', args: `node ${repo}/dist/cli.js serve --port=3010`, what: 'the Agentric server' },
    { name: 'tmux', args: `tmux -u -S ${sock} new-session -A -s aos-ses_0 ENV_FILE='${home}/connectors/session-ses_0.env' exec bash '${repo}/terminal/claude-launch.sh'`, what: 'the tmux server that holds every session' },
    { name: 'ttyd', args: `ttyd -p 3011 -b /terminal ${repo}/terminal/attach.sh ${sock}`, what: 'the browser terminal' },
  ];
}

export interface KillOptions { vital: VitalProcess[]; platform?: NodeJS.Platform; user?: string; home?: string }

/** Stands in for a value we can't know (`$PAT`, `$(…)`): matches nothing, so it never convicts by itself. */
const UNKNOWN = '\u0001';
const WRAPPERS = /^(?:sudo|env|nohup|time|exec|command|nice|timeout|then|do|else|if|while|until|!|\{|\()$/;
const SHELLS = /^(?:bash|sh|zsh|dash|ksh)$/;

/** Why this command would take down something vital, or undefined. */
export function massKillHit(command: string, scripts: ScriptBody[], o: KillOptions): string | undefined {
  for (const text of [command, ...scripts.filter((s) => !/\.(?:py|js|mjs|cjs|ts|php|rb|pl)$/.test(s.path)).map((s) => s.body)]) {
    const hit = scan(text, o, 0);
    if (hit) return hit;
  }
  return undefined;
}

function scan(text: string, o: KillOptions, depth: number): string | undefined {
  if (depth > 3 || !/kill/.test(text)) return undefined;
  const vars: Record<string, string> = {
    USER: o.user ?? safeUser(), LOGNAME: o.user ?? safeUser(), HOME: o.home ?? os.homedir(),
  };
  // `pgrep … | xargs kill`, `kill $(pgrep …)`: pgrep selects exactly what pkill would, so judge it the same.
  const feedsKill = /\bxargs\b[^\n;]*\bkill\b|\bkill\b[^\n;]*(?:\$\(|`)\s*pgrep\b/.test(text);
  for (const seg of segments(stripHeredocs(text), vars)) {
    let i = 0;
    while (i < seg.length) {
      const assign = seg[i].match(/^([A-Za-z_]\w*)=([\s\S]*)$/);
      if (assign) { vars[assign[1]] = assign[2]; i++; continue; }
      if (WRAPPERS.test(seg[i])) { i++; while (i < seg.length && /^(?:-\S*|\d+[smhd]?)$/.test(seg[i])) i++; continue; }
      break;
    }
    if (i >= seg.length) continue;
    const cmd = path.basename(seg[i]);
    const args = seg.slice(i + 1);
    let hit: string | undefined;
    if (cmd === 'pkill' || (cmd === 'pgrep' && feedsKill)) hit = pkillHit(args, o);
    else if (cmd === 'killall') hit = killallHit(args, o);
    else if (cmd === 'kill') hit = killsEverything(args) ? 'it signals every process this user owns (pid -1)' : undefined;
    else if (cmd === 'tmux') hit = tmuxHit(args, o);
    else if (SHELLS.test(cmd)) {
      const c = args.findIndex((a) => /^-[a-z]*c$/.test(a));
      if (c >= 0 && args[c + 1]) hit = scan(args[c + 1], o, depth + 1);
    }
    if (hit) return hit;
  }
  return undefined;
}

/** pkill/pgrep options that take a value, per platform (procps-ng vs BSD). */
const VALUED = { bsd: 'FGPUdgtu', gnu: 'FGPUdgtusrO' };

function pkillHit(args: string[], o: KillOptions): string | undefined {
  const bsd = (o.platform ?? process.platform) !== 'linux';
  const valued = bsd ? VALUED.bsd : VALUED.gnu;
  const flags = new Set<string>();
  const patterns: string[] = [];
  let ended = false;
  let stray = false; // an option BSD will read as a PATTERN, because it follows one
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!ended && a === '--') { ended = true; continue; }
    const isOption = a.length > 1 && a.startsWith('-');
    if (ended || !isOption) {
      if (bsd && patterns.length && ended && isOption) stray = true;
      patterns.push(a);
      if (bsd) ended = true; // BSD getopt stops at the first operand; GNU permutes
      continue;
    }
    if (/^-(?:\d+|(?:SIG)?[A-Z]{3,})$/.test(a)) continue; // -9, -KILL, -SIGTERM
    if (a.startsWith('--')) {
      const [name, value] = a.slice(2).split('=');
      const short = ({ full: 'f', exact: 'x', newest: 'n', oldest: 'o', inverse: 'v', parent: 'P', pgroup: 'g', group: 'G', session: 's', terminal: 't', euid: 'u', uid: 'U', pidfile: 'F', 'ignore-case': 'i', signal: 'S' } as Record<string, string>)[name];
      if (short) flags.add(short);
      if (value === undefined && /^(?:parent|pgroup|group|session|terminal|euid|uid|pidfile|signal)$/.test(name)) i++;
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      flags.add(a[j]);
      if (valued.includes(a[j])) { if (j === a.length - 1) i++; break; }
    }
  }
  if (flags.has('v')) return '`-v` signals everything that does NOT match';
  // Scoped to a parent, process group, terminal or pidfile, or to the single newest match: not a sweep.
  if (['P', 'g', 't', 'F', 'n', 's'].some((f) => flags.has(f))) return undefined;
  if (!patterns.length) return flags.has('u') || flags.has('U') ? 'with only a user it signals every process of that user' : undefined;
  for (const p of patterns) {
    for (const v of o.vital) {
      if (!matches(p, flags.has('f') ? v.args : v.name, flags.has('x'), flags.has('i'))) continue;
      return stray
        ? `on this system pkill stops reading options at the first pattern, so "${p}" is treated as another pattern, and it matches ${v.what}`
        : `the pattern "${p}" also matches ${v.what}`;
    }
  }
  return undefined;
}

function killallHit(args: string[], o: KillOptions): string | undefined {
  const names: string[] = [];
  let regex = false;
  let user = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^-(?:u|-user)$/.test(a)) { user = true; i++; continue; }
    if (/^-(?:m|r|-regexp)$/.test(a)) { regex = true; continue; }
    if (/^-(?:s|t|c|-signal)$/.test(a)) { i++; continue; }
    if (a.startsWith('-')) continue;
    names.push(a);
  }
  if (user && !names.length) return 'with only a user it signals every process of that user';
  for (const n of names) for (const v of o.vital) if (matches(n, v.name, !regex, false)) return `"${n}" is also the process name of ${v.what}`;
  return undefined;
}

/** `kill -9 -1`, `kill -- -1`, `kill -s TERM -1`. A lone `kill -1 <pid>` is SIGHUP to that pid. */
function killsEverything(args: string[]): boolean {
  let signalSeen = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-s' || a === '-n') { signalSeen = true; i++; continue; }
    if (a === '--') { signalSeen = true; continue; }
    if (a === '-1' && signalSeen) return true;
    if (a.startsWith('-')) signalSeen = true;
  }
  return false;
}

/** `tmux kill-server` inside a session talks to the server that hosts EVERY session, unless it names its own. */
function tmuxHit(args: string[], o: KillOptions): string | undefined {
  if (!args.includes('kill-server')) return undefined;
  const at = args.findIndex((a) => a === '-L' || a === '-S' || /^-[LS]./.test(a));
  if (at >= 0) {
    const value = args[at].length > 2 ? args[at].slice(2) : args[at + 1] ?? '';
    if (args[at].startsWith('-L') || !o.vital.some((v) => v.name === 'tmux' && v.args.includes(` -S ${value} `))) return undefined;
  }
  return 'it stops the tmux server that holds every session';
}

function matches(pattern: string, subject: string, exact: boolean, ignoreCase: boolean): boolean {
  if (pattern.includes(UNKNOWN)) return false;
  if (!pattern) return true; // an empty pattern matches everything
  const posix = pattern.replace(/\[:(\w+):\]/g, (_, c: string) => ({ space: '\\s', digit: '\\d', alpha: 'A-Za-z', alnum: 'A-Za-z0-9' } as Record<string, string>)[c] ?? '');
  try { return new RegExp(exact ? `^(?:${posix})$` : posix, ignoreCase ? 'i' : '').test(subject); } catch { return subject.includes(pattern); }
}

/** Heredoc bodies are data (a README, a Python file), not commands this shell runs. */
function stripHeredocs(text: string): string {
  return text.replace(/<<-?\s*(['"]?)([A-Za-z_]\w*)\1([^\n]*)\n[\s\S]*?(?:\n[ \t]*\2(?=\n|$)|$)/g, '$3\n');
}

/**
 * Split shell text into simple commands, each a list of words with quotes removed and known variables
 * expanded. A quoted string stays ONE word, so `ssh box 'pkill node'` is an ssh, not a kill. `$(…)` is
 * walked as a command of its own. `vars` is read lazily: the caller adds assignments as it walks.
 */
function* segments(text: string, vars: Record<string, string>): Generator<string[]> {
  let words: string[] = [];
  let word = '';
  let open = false;
  const endWord = () => { if (open) words.push(word); word = ''; open = false; };
  const variable = (i: number): [string, number] => {
    const m = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/.exec(text.slice(i, i + 80));
    if (!m) {
      const sub = /^\$\((?:whoami|id -un)\)/.exec(text.slice(i, i + 12));
      if (sub) return [vars.USER, i + sub[0].length];
      return [UNKNOWN, i + (/^\$[\d?$#@*!-]/.test(text.slice(i, i + 2)) ? 2 : 1)];
    }
    return [vars[m[1] ?? m[2]] ?? UNKNOWN, i + m[0].length];
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      word += text.slice(i + 1, end < 0 ? text.length : end); open = true;
      i = end < 0 ? text.length : end + 1;
    } else if (c === '"') {
      open = true; i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\' && /["\\$`]/.test(text[i + 1] ?? '')) { word += text[i + 1]; i += 2; }
        else if (text[i] === '$') { const [v, n] = variable(i); word += v; i = n; }
        else word += text[i++];
      }
      i++;
    } else if (c === '\\') {
      if (text[i + 1] !== '\n') { word += text[i + 1] ?? ''; open = true; }
      i += 2;
    } else if (c === '$' && text[i + 1] === '(' && !/^\$\((?:whoami|id -un)\)/.test(text.slice(i, i + 12))) {
      // The substitution runs as its own command; the word it sits in just has an unknown value.
      let depth = 1; let j = i + 2;
      while (j < text.length && depth) { if (text[j] === '(') depth++; else if (text[j] === ')') depth--; j++; }
      yield* segments(text.slice(i + 2, depth ? j : j - 1), vars);
      word += UNKNOWN; open = true; i = j;
    } else if (c === '$') {
      const [v, n] = variable(i); word += v; open = true; i = n;
    } else if (/[;&|\n()`]/.test(c)) {
      // `2>&1` and `&>file` are redirections, not a new command.
      if (c === '&' && (/[<>]$/.test(word) || text[i + 1] === '>')) { word += c; i++; continue; }
      endWord(); if (words.length) yield words; words = []; i++;
    } else if (c === '#' && !open) {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (/\s/.test(c)) { endWord(); i++; }
    else if (/[<>]/.test(c)) {
      // Drop a redirection and its target: `2>/dev/null` is not a pattern.
      if (/^\d+$/.test(word)) { word = ''; open = false; } else endWord();
      while (i < text.length && /[<>&\s]/.test(text[i]) && text[i] !== '\n') i++;
      while (i < text.length && !/[\s;&|()]/.test(text[i])) i++;
    } else { word += c; open = true; i++; }
  }
  endWord();
  if (words.length) yield words;
}

function safeUser(): string {
  try { return os.userInfo().username; } catch { return UNKNOWN; }
}

/** The engine verdict for a shell call. Never fires for `ssh.exec`: those processes are on another box. */
export function massKillDecision(capability: string, command: string, scripts: ScriptBody[], dataHome?: string): Decision {
  if (!command || capability === 'ssh.exec') return ALLOW;
  const why = massKillHit(command, scripts, { vital: vitalProcesses(dataHome) });
  if (!why) return ALLOW;
  return {
    effect: 'deny',
    riskClass: 'deny',
    reason: `Agentric: this would stop Agentric itself and every running session: ${why}. Stop only what you started: `
      + 'save its pid when you launch it (`cmd & echo $! > x.pid`, then `kill $(cat x.pid)`), or use one specific pattern with all options before it (`pkill -f "next dev -p 4555"`).',
  };
}
