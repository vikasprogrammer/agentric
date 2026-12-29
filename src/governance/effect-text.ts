/**
 * What a shell command actually DOES, for matching an operator's custom patterns.
 *
 * An operator pattern (Settings → Governance) names a dangerous action: `v-suspend-user`, `\breboot\b`. The
 * match used to run over the whole command, so a command that only MENTIONED the action tripped it. On live
 * globex over 30 days two such patterns raised 74 owner approvals; none found on review ran the action. They
 * were `sed -n 1,120p …/v-suspend-user`, `ls bin | grep -i suspend`, `last -x reboot`. 48 were cancelled.
 *
 * So the pieces of a command that can only READ are removed before the match: a pipeline whose every stage is
 * a known read-only tool, a comment, and a variable or loop list that nothing left standing uses.
 *
 * ⚠ This LOOSENS an operator's guardrail, so every rule errs toward keeping text:
 *   - only a short list of tools counts as read-only, and only without a file redirect or a write/exec flag;
 *   - a command that can run text it built (`eval`, `xargs cmd`, `| sh`, `| ssh`, `source`, `$cmd args`,
 *     `<( … )`) is not cut at all, because there a "read" is really the source of the action;
 *   - anything this parser is not sure about (an unbalanced quote, a backtick) is not cut either.
 * "Not cut" means the caller's `uncut` text: the ordinary sanitized command every built-in rule reads.
 */

const READERS = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'stat', 'file', 'diff', 'cmp', 'cut', 'uniq', 'tr', 'nl', 'less', 'more', 'column',
  'md5sum', 'sha1sum', 'sha256sum', 'shasum', 'basename', 'dirname', 'realpath', 'readlink', 'which', 'type',
  'grep', 'egrep', 'fgrep', 'zgrep', 'rg', 'ag', 'last', 'lastlog', 'who', 'w', 'uptime', 'echo', 'printf', 'jq',
  'test', '[', '[[', 'true', 'false', ':', 'pwd', 'date', 'sleep', 'shellcheck',
]);
const GIT_READS = new Set(['log', 'show', 'diff', 'grep', 'status', 'blame', 'ls-files', 'ls-tree', 'rev-parse', 'cat-file', 'add']);
const KEYWORDS = /^(?:(?:if|then|elif|else|do|while|until|time|!|\{|\()(?=\s|$)\s*|\(+\s*)+/;
const CLOSERS = /^(?:fi|done|esac|\}|\)|then|do|else)*$/;

/** Text that can become a command: the read that produced it is part of the action. */
const RUNS_BUILT_TEXT =
  /(?:^|[\s;&|('"])(?:eval|parallel|source)\b|\bxargs\b(?!\s+(?:-(?:[0r]+|[nLP]\s*\d+|I\s*\S+)\s+)*(?:grep|ls|cat|wc|head|tail|stat|basename|dirname|md5sum|sha256sum)\s)|(?:^|[;&|\n]\s*)(?:exec|\.)\s+\S|<\(|\|&?\s*(?:sudo\s+(?:-\S+\s+)*)?(?:env\s+)?(?:\S*\/)?(?:ba|z|da|k)?sh\b|\|&?\s*(?:sudo\s+)?ssh\b|\|&?\s*(?:sudo\s+)?(?:\S*\/)?(?:python[0-9.]*|node|perl|php|ruby)(?!\s+-(?:c|e|r|ne|pe|m)\b)/;

interface Piece { text: string; sep: string }

/** Split at unquoted `;` `&` `|` and newlines, dropping comments. Null when quotes or parens don't balance. */
function split(cmd: string): Piece[] | null {
  const out: Piece[] = [];
  let cur = '';
  let i = 0;
  let depth = 0; // inside `$( … )`
  let quote = '';
  while (i < cmd.length) {
    const c = cmd[i]!;
    if (quote === "'") { cur += c; if (c === "'") quote = ''; i++; continue; }
    if (c === '\\') { cur += cmd.slice(i, i + 2); i += 2; continue; }
    if (quote === '"' && depth === 0) {
      if (c === '$' && cmd[i + 1] === '(') {
        const end = closeParen(cmd, i + 1);
        if (end < 0) return null;
        cur += cmd.slice(i, end + 1); i = end + 1; continue;
      }
      cur += c; if (c === '"') quote = ''; i++; continue;
    }
    if (c === "'" || c === '"') { quote = c; cur += c; i++; continue; }
    if (c === '$' && cmd[i + 1] === '(') {
      const end = closeParen(cmd, i + 1);
      if (end < 0) return null;
      cur += cmd.slice(i, end + 1); i = end + 1; continue;
    }
    if (c === '#' && (cur === '' || /\s$/.test(cur))) { while (i < cmd.length && cmd[i] !== '\n') i++; continue; }
    if (c === '&' && (/[<>]$/.test(cur) || cmd[i + 1] === '>')) { cur += c; i++; continue; } // `2>&1`, `&>`
    if (c === ';' || c === '&' || c === '|' || c === '\n') {
      let sep = c;
      while (i + 1 < cmd.length && /[;&|]/.test(cmd[i + 1]!) && c !== '\n') sep += cmd[++i];
      out.push({ text: cur, sep }); cur = ''; i++; continue;
    }
    cur += c; i++;
  }
  if (quote || depth) return null;
  out.push({ text: cur, sep: '' });
  return out;
}

/** Index of the `)` closing the `(` at `open`, quote-aware; -1 when it never closes. */
function closeParen(s: string, open: number): number {
  let depth = 0;
  let q = '';
  for (let i = open; i < s.length; i++) {
    const c = s[i]!;
    if (q === "'") { if (c === "'") q = ''; continue; }
    if (c === '\\') { i++; continue; }
    if (q === '"') { if (c === '"') q = ''; else if (c === '(' && s[i - 1] === '$') { const e = closeParen(s, i); if (e < 0) return -1; i = e; } continue; }
    if (c === "'" || c === '"') { q = c; continue; }
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return -1;
}

/** Every `$( … )` in a piece holds only reads. */
function substitutionsRead(text: string): boolean {
  for (let i = text.indexOf('$('); i >= 0; i = text.indexOf('$(', i + 1)) {
    if (text[i + 2] === '(') continue; // `$(( arithmetic ))`
    const end = closeParen(text, i + 1);
    if (end < 0 || shellEffectText(text.slice(i + 2, end)).trim()) return false;
    i = end;
  }
  return true;
}

/** Is this one simple command read-only? */
function isRead(raw: string): boolean {
  const text = raw.trim().replace(KEYWORDS, '').trim();
  if (CLOSERS.test(text)) return true;
  if (text.includes('`') || !substitutionsRead(text)) return false;
  // A redirect to anywhere but /dev/null (or another descriptor) is a write.
  const bare = text.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, 'Q');
  if (/>/.test(bare.replace(/(?:\d|&)?>>?\s*(?:\/dev\/null|&\d)/g, ''))) return false;
  const words = bare.split(/\s+/);
  const cmd = words[0]!;
  if (cmd === 'xargs') return true; // only ever a read here: any other xargs stopped the cut (RUNS_BUILT_TEXT)
  if (READERS.has(cmd)) return !(cmd === 'rg' && /\s--pre\b/.test(bare));
  if (cmd === 'sort') return !/\s(?:-o|--output|--compress-program)/.test(bare);
  // GNU sed can run a command (`e`) or write a file (`w`) from its script: only plain line printing counts.
  if (cmd === 'sed') return /^sed\s+-n\s+(?:'[\d,$;p ]+'|"[\d,$;p ]+"|[\d,$p]+)(?:\s|$)/.test(text) && !/\s-\w*i|--in-place/.test(bare);
  if (cmd === 'find') return !/\s-(?:exec|execdir|ok|okdir|delete|fprint\w*|fls)\b/.test(bare);
  if (cmd === 'bash' || cmd === 'sh') return /^(?:ba)?sh\s+-n\s/.test(bare); // syntax check, runs nothing
  if (cmd === 'git') {
    const m = bare.match(/^git(?:\s+-C\s+\S+)*\s+([\w-]+)/);
    return !!m && GIT_READS.has(m[1]!) && !/\s--(?:ext-diff|open-files-in-pager|output)\b|\s-O/.test(bare);
  }
  return false;
}

/** `ssh host '<cmd>'` runs its argument remotely: judge that argument, not the word `ssh`. */
function remoteCommand(raw: string): string | null {
  const m = raw.trim().replace(KEYWORDS, '')
    .match(/^(?:(?:timeout|nice)\s+(?:-\S+\s+)*(?:\d\S*\s+)?|\w+=[^\s'"`$]*\s+)*(?:\S*\/)?[\w.-]*ssh[\w.-]*\s[^'"`<>()]*('([^']*)'|"((?:[^"\\]|\\.)*)")\s*(?:2>&1|2>\s*\/dev\/null|<\s*\/dev\/null|\s)*$/);
  if (!m) return null;
  return m[2] !== undefined ? m[2] : m[3]!.replace(/\\(["\\$`])/g, '$1');
}

/** Put a command word held in a plain variable back in place (`S="ssh -n h"; $S 'cmd'`), so what runs is
 *  readable. Only a variable set once, to a literal; anything else stays a variable. */
function inlineCommandWords(cmd: string): string {
  const lit = new Map<string, string | null>();
  for (const m of cmd.matchAll(/(?:^|[\n;&|]|\s)([A-Za-z_]\w*)=('[^'\n]*'|"[^"\n]*"|[^\s;&|'"]*)/g)) {
    const v = m[2]!.replace(/^(['"])([\s\S]*)\1$/, '$2');
    lit.set(m[1]!, lit.has(m[1]!) || /[$`'"\\]/.test(v) ? null : v);
  }
  for (const m of cmd.matchAll(/\b(?:for|read(?:\s+-\w+)*)\s+([A-Za-z_][\w ]*)/g)) for (const n of m[1]!.split(/\s+/)) lit.set(n, null);
  return cmd.replace(/(^|[\n;&|(]\s*|\b(?:do|then|else|!)\s+|\btimeout\s+\S+\s+)(["']?)\$\{?([A-Za-z_]\w*)\}?\2(?=[\s/])/g,
    (full, pre: string, q: string, name: string) => (q !== "'" && lit.get(name) ? `${pre}${lit.get(name)}` : full));
}

const HEREDOC = /<<-?\s*(['"]?)([A-Za-z_]\w*)\1([^\n]*)\n([\s\S]*?)\n[ \t]*\2[ \t]*(?=\n|$)/g;

/** The command with its read-only pieces removed; `uncut(command)` whenever in doubt. */
export function shellEffectText(command: string, uncut: (text: string) => string = (t) => t): string {
  let cmd = command.replace(/\\\n/g, ' ');
  if (RUNS_BUILT_TEXT.test(cmd)) return uncut(command);
  // Heredoc bodies are set aside and always kept: a body reaching this point is executed code (the caller
  // has already dropped the ones that only write a file or a message).
  const bodies: string[] = [];
  cmd = cmd.replace(HEREDOC, (_f, _q, _t, rest: string, body: string, at: number, whole: string) => {
    if (!body.trim()) return ` ${rest}`;
    // Fed to a shell (`ssh h <<EOF`, `bash -s <<EOF`), the body is a command like any other: judge its lines.
    const by = whole.slice(whole.lastIndexOf('\n', at - 1) + 1, at);
    bodies.push(/^\s*(?:sudo\s+)?(?:timeout\s+\S+\s+)?(?:ssh|bash|sh)\b[^;&|]*$/.test(by) && !/python|perl|php|node|ruby|mysql|psql/.test(by) ? shellEffectText(body, uncut) : body);
    return ` HEREDOC_BODY ${rest}`;
  });
  if (cmd.includes('<<') && !cmd.includes('<<<')) return uncut(command);
  const pieces = split(inlineCommandWords(cmd));
  if (!pieces) return uncut(command);

  // Pieces keep the separator that followed them, so an operator's `cd app && npm run build` still matches.
  let kept = '';
  const assigns: { name: string; text: string }[] = [];
  let pipe: string[] = [];
  const flush = (sep: string) => {
    if (!pipe.length) return;
    if (pipe.length === 1) {
      const one = pipe[0]!.trim().replace(KEYWORDS, '').trim();
      const a = one.match(/^(?:local\s+)?([A-Za-z_]\w*)=(?:'[^']*'|"(?:[^"\\]|\\.)*"|\$\([\s\S]*\)|[^\s'"`(])*$/);
      const loop = one.match(/^for\s+([A-Za-z_]\w*)\s+in\s/);
      if ((a || loop) && !one.includes('`') && substitutionsRead(one)) {
        assigns.push({ name: (a ?? loop)![1]!, text: one }); pipe = []; return;
      }
    }
    // A read feeding something else is still only a read; nothing here can run its output (RUNS_BUILT_TEXT).
    const stages = pipe.map((stage) => {
      if (stage.includes('HEREDOC_BODY')) return stage;
      if (isRead(stage)) return '';
      const remote = remoteCommand(stage);
      if (remote === null) return stage;
      const inner = shellEffectText(remote, uncut).trim();
      return inner ? `ssh ${inner}` : '';
    }).filter((x) => x.trim());
    if (stages.length) kept += `${stages.join(' | ')}${sep === '\n' || !sep ? '\n' : ` ${sep} `}`;
    pipe = [];
  };
  for (const p of pieces) {
    pipe.push(p.text);
    if (p.sep !== '|' && p.sep !== '|&') flush(p.sep);
  }
  flush('');

  const all = [kept, ...bodies].join('\n');
  // The program itself is a variable (`$cmd args`, not `$DIR/tool args`): it was named somewhere we may have cut.
  if (/(?:^|[\n;&|(]|\bssh\s|\bsudo\s|\benv\s|\btimeout\s+\S+\s|\b(?:do|then|nohup|bash|sh)\s)\s*["']?(?:\$\(|[^\s'"=]*\$\{?\w+\}?["']?(?=[\s;&|]|$))/.test(all)) return uncut(command);
  // A value is part of the action only if something that stayed uses it (chains included).
  let live = all;
  for (let i = assigns.length - 1; i >= 0; i--) {
    const { name, text } = assigns[i]!;
    if (new RegExp(`\\$\\{?[#!]?${name}\\b`).test(live)) live = `${text}\n${live}`;
  }
  return live;
}
