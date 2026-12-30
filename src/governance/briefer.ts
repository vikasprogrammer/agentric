/**
 * The BRIEFER — turns an enriched attempt + its policy decision into a {@link DecisionBrief}, the
 * human-legible account every governance consumer reads (approval card · audit narrative · later the
 * failure detector). Sibling of the enricher: `enrichArgs` computes the FACTS, `briefFor` renders the
 * STORY over them. Pure, deterministic, no I/O and no model call — templates keyed on (verb, target,
 * risk). See docs/decision-brief-layer-plan.md §4–§6.
 *
 * It reuses facts the enricher already produced (`destructive`, `risky`, `outsideWorkdir`, `amountUsd`,
 * `deleteCount`, the host facts) plus, for a shell call, Claude's OWN `tool_input.description` — which
 * is already a one-line human summary of the command, so we prefer it for the headline.
 */
import { ActionVerb, BriefTarget, Decision, DecisionBrief } from '../types';
import { commandText } from './enricher';

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
// Shell `command` arrives as a string (Claude `Bash`) OR an argv array (Codex `shell`) — the shared
// normaliser handles both, so an approval card never renders an empty command for a Codex run.
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const truncate = (s: string, n: number): string => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);

/** The tool_input object (a connector's input / a Bash `{command,description}`), best-effort. */
function inputOf(args: Record<string, unknown>): Record<string, unknown> {
  const input = args.input;
  return input && typeof input === 'object' ? (input as Record<string, unknown>) : args;
}

/** The leading program of a shell command — skips `cd …`, `sudo`, `VAR=…` prefixes and `&&`/`;` joins,
 *  so `cd /x && FOO=1 sudo curl …` fingerprints as `curl`. Used for the signature + a command label. */
function commandHead(command: string): string {
  const first = command.replace(/\s+/g, ' ').trim();
  // Walk tokens, skipping env-assignments and a few wrappers, until the first real program token.
  for (const tok of first.split(/\s*(?:&&|\|\||;|\|)\s*/)[0].split(' ')) {
    if (!tok) continue;
    if (tok === 'cd' || tok === 'sudo' || tok === 'command' || tok === 'exec' || tok === 'time') continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue; // FOO=bar
    const base = tok.split('/').pop() ?? tok;
    if (/^[A-Za-z0-9._-]+$/.test(base)) return base;
    break;
  }
  return '';
}

/** Coarse family for a file path — the extension (`.ts`) or, failing that, the parent dir — so many
 *  edits to the same kind/place collapse to one signature without being byte-identical. */
function pathFamily(p: string): string {
  const base = p.split('/').pop() ?? p;
  const dot = base.lastIndexOf('.');
  if (dot > 0) return base.slice(dot); // ".ts", ".md"
  const dir = p.slice(0, p.length - base.length).replace(/\/+$/, '');
  return dir.split('/').pop() || base;
}

function verbFor(capability: string, args: Record<string, unknown>): ActionVerb {
  if (args.destructive === true) return 'delete';
  switch (capability) {
    case 'file.write': return 'write';
    case 'net.connect': return 'network';
    case 'ssh.exec': return 'execute';
    case 'email.send': return 'send';
    case 'secret.put': return 'grant';
    case 'connector.connect': return 'grant';
    case 'shell.exec': {
      const cmd = `${commandText(args.command)} ${commandText(inputOf(args).command)}`;
      if (/\b(deploy|kubectl|systemctl|terraform|helm)\b/i.test(cmd)) return 'deploy';
      return 'execute';
    }
    case 'connector.call':
      if (num(args.amountUsd) !== undefined) return 'pay';
      return 'write';
    default:
      if (capability.startsWith('image') || capability.startsWith('video')) return 'other';
      return 'other';
  }
}

/** The parsed recipients of an email send (enricher), widened by a draft lookup when one ran. */
function emailRecipientsOf(args: Record<string, unknown>): string[] {
  return Array.isArray(args.emailRecipients) ? [...new Set((args.emailRecipients as unknown[]).map((x) => String(x).toLowerCase()))].sort() : [];
}

/** What the server read back from the mailbox for a draft send (connectors/gmail-drafts.ts). */
function emailDraftsOf(args: Record<string, unknown>): Array<{ missing?: boolean }> {
  return Array.isArray(args.emailDrafts) ? (args.emailDrafts as Array<{ missing?: boolean }>).filter((d) => d && typeof d === 'object') : [];
}

/** How many emails one approval sends — a Composio batch can carry several (composio-envelope.ts). */
function emailCount(args: Record<string, unknown>): number {
  const total = num(args.emailDraftsTotal) ?? (Array.isArray(args.composioDraftIds) ? args.composioDraftIds.length : undefined);
  const batch = num(args.composioBatch);
  return Math.max(1, total ?? 0, batch ?? 0);
}

function targetFor(capability: string, args: Record<string, unknown>, input: Record<string, unknown>): BriefTarget {
  const host = str(args.host);
  if (capability === 'net.connect' || capability === 'ssh.exec' || (host && args.netEgress === true)) {
    const proto = str(args.netProtocol) || (capability === 'ssh.exec' ? 'ssh' : 'net');
    return { kind: 'host', label: host ? `${host} (${proto})` : `remote host (${proto})`, host: host || undefined };
  }
  if (capability === 'file.write') {
    const p = str(input.file_path) || str(input.path) || str(input.notebook_path);
    const label = p ? (p.split('/').pop() || p) : 'a file';
    return { kind: 'file', label, outsideWorkdir: args.outsideWorkdir === true };
  }
  if (capability === 'email.send') {
    const to = emailRecipientsOf(args);
    const drafts = emailDraftsOf(args);
    const label = to.length
      ? truncate(to.join(', '), 60)
      : drafts.length && drafts.every((d) => d.missing) ? (drafts.length === 1 ? 'a draft that no longer exists' : 'drafts that no longer exist')
      : 'an unknown recipient';
    return { kind: 'recipient', label, count: to.length || undefined };
  }
  const amountUsd = num(args.amountUsd);
  if (amountUsd !== undefined) return { kind: 'money', label: `$${amountUsd.toFixed(2)}`, amountUsd };
  const deleteCount = num(args.deleteCount);
  if (deleteCount !== undefined && deleteCount > 0) {
    return { kind: capability === 'connector.call' ? 'resource' : 'db', label: `${deleteCount} item${deleteCount === 1 ? '' : 's'}`, count: deleteCount };
  }
  if (capability === 'connector.call' || capability === 'connector.connect') {
    const tool = str(args.tool);
    return { kind: 'resource', label: tool ? prettyTool(tool) : 'a connector' };
  }
  if (capability === 'secret.put') return { kind: 'resource', label: str(input.key) || 'a secret' };
  if (capability === 'shell.exec') {
    const head = commandHead(commandText(args.command) || commandText(input.command));
    return { kind: 'command', label: head || 'a shell command' };
  }
  return { kind: 'unknown', label: capability };
}

const VERB_WORD: Record<ActionVerb, string> = {
  read: 'Read', write: 'Write to', delete: 'Delete', execute: 'Run', network: 'Connect to',
  deploy: 'Deploy via', pay: 'Pay', send: 'Send to', grant: 'Grant', other: 'Use',
};

/** A shell command — including one reclassified to ssh.exec/net.connect by host governance. All three
 *  originate from a Bash call, so they carry the `{command, description}` shape. */
const isShellish = (cap: string): boolean => cap === 'shell.exec' || cap === 'ssh.exec' || cap === 'net.connect';

/** Turn a raw MCP tool id into a human label: `mcp__composio-company__STRIPE_REFUND` → "Stripe refund". */
function prettyTool(tool: string): string {
  const tail = tool.includes('__') ? tool.slice(tool.lastIndexOf('__') + 2) : tool;
  const words = tail.replace(/[_-]+/g, ' ').trim().toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : tool;
}

/** The paths a delete awaiting review would remove (delete-scope.ts). */
function deleteTargetsOf(args: Record<string, unknown>): string[] {
  return Array.isArray(args.deleteReview) ? (args.deleteReview as unknown[]).filter((t): t is string => typeof t === 'string') : [];
}

/** ` on <login>` when the command names exactly one ssh destination. */
function remoteOf(args: Record<string, unknown>, input: Record<string, unknown>): string {
  const cmd = commandText(args.command) || commandText(input.command);
  const hosts = new Set([...cmd.matchAll(/(?:^|\s)([\w.-]+@[\w.-]+)(?=[\s'":]|$)/g)].map((m) => m[1]!));
  return /\bssh\b/.test(cmd) && hosts.size === 1 ? ` on ${[...hosts][0]}` : '';
}

function headlineFor(capability: string, args: Record<string, unknown>, input: Record<string, unknown>, verb: ActionVerb, target: BriefTarget): string {
  // A Bash-origin call carries Claude's own one-line `description` — already a human summary; prefer it.
  const desc = str(input.description);
  // Approving a delete means approving THESE paths; the agent's own label ("clean up") doesn't name them.
  const deletes = deleteTargetsOf(args);
  if (deletes.length) return truncate(`Delete ${deletes.join(', ')}${remoteOf(args, input)}`, 200);
  if (isShellish(capability) && desc) return truncate(desc, 120);
  if (capability === 'connector.call' || capability === 'connector.connect') {
    const tool = str(args.tool);
    // A Composio batch carries several actions but is governed once, at the risk of its worst member
    // (composio-envelope.ts). Name the rest, so an approver is never shown one action and given many.
    const batch = num(args.composioBatch);
    const more = batch !== undefined && batch > 1 ? ` (+${batch - 1} more in the same call)` : '';
    return truncate((tool ? `${VERB_WORD[verb]} ${prettyTool(tool)}` : `${VERB_WORD[verb]} a connector`) + more, 120);
  }
  if (isShellish(capability)) {
    const cmd = commandText(args.command) || commandText(input.command);
    return truncate(cmd ? `Run: ${cmd}` : `${VERB_WORD[verb]} ${target.label}`, 120);
  }
  // One approval can send a whole batch of emails; the headline must say so, or an approver clears four
  // sends having read one.
  if (capability === 'email.send') {
    const n = emailCount(args);
    if (n > 1) return truncate(`Send ${n} emails to ${target.label}`, 120);
  }
  return truncate(`${VERB_WORD[verb]} ${target.label}`, 120);
}

/** Humanise the terse policy reason + add the target risk note a human wants ("outside its folder"). */
function rationaleFor(decision: Decision, args: Record<string, unknown>, target: BriefTarget): string {
  const raw = decision.reason || '';
  let base = raw;
  if (/host is not a granted connection|host could not be identified/i.test(raw)) {
    base = `The target host ${target.host ? `\`${target.host}\` ` : ''}isn't on the trusted list yet.`;
  } else if (/default policy \(no rule matched\)/i.test(raw)) {
    base = 'No policy rule flagged this action.';
  }
  const notes: string[] = [];
  // Remote code on Composio's sandbox, not this box — a materially different blast radius, and the
  // workbench's Python can call any Composio action from inside a string. Say so on the card.
  if (args.composioRemote === true) notes.push(`runs ${args.composioRuntime === 'python' ? 'Python' : 'bash'} on Composio's remote sandbox`);
  if (args.destructive === true) notes.push('irreversible');
  if (target.outsideWorkdir === true) notes.push("writes outside the agent's own folder");
  if (target.amountUsd !== undefined) notes.push(`moves ${target.label}`);
  if (target.count !== undefined && target.kind !== 'recipient') notes.push(`affects ${target.count}`);
  const drafts = emailDraftsOf(args);
  const gone = drafts.filter((d) => d.missing).length;
  if (gone) notes.push(gone === drafts.length && drafts.length === 1 ? 'the draft no longer exists in the mailbox — approving sends nothing' : `${gone} of ${drafts.length} drafts no longer exist in the mailbox`);
  return notes.length ? `${base} (${notes.join('; ')})` : base;
}

function signatureFor(capability: string, verb: ActionVerb, target: BriefTarget, args: Record<string, unknown>, input: Record<string, unknown>): string {
  let key = '';
  // "Always approve" on a delete covers those exact paths, never every command that starts with `ssh`.
  const deletes = deleteTargetsOf(args);
  if (deletes.length) return `${capability}|delete|paths|${[...deletes].sort().join(',')}${remoteOf(args, input)}`;
  if (target.host) key = target.host;
  else if (capability === 'file.write') key = pathFamily(str(input.file_path) || str(input.path) || '');
  else if (capability === 'shell.exec') key = `${args.composioRemote === true ? 'composio-remote:' : ''}${commandHead(commandText(args.command) || commandText(input.command))}`;
  else if (capability.startsWith('connector')) key = str(args.tool);
  // An email is keyed on WHO it goes to. Keyless, "Always approve" on one email silenced every future
  // email from every agent while the card read "Send to <one address>". Unknown recipients key as
  // `unknown`, which the always-approve route refuses — there is nothing to scope the rule to.
  else if (capability === 'email.send') key = emailRecipientsOf(args).join(',') || 'unknown';
  return `${capability}|${verb}|${target.kind}|${key}`.toLowerCase();
}

/**
 * Render the brief. `args` is the ENRICHED attempt args (enricher output: the raw `{tool,input}` plus
 * the computed facts). `decision` is the policy verdict. Pure.
 */
export function briefFor(capability: string, args: Record<string, unknown>, decision: Decision): DecisionBrief {
  const input = inputOf(args);
  const verb = verbFor(capability, args);
  const target = targetFor(capability, args, input);
  const headline = headlineFor(capability, args, input, verb, target);
  const rationale = rationaleFor(decision, args, target);
  // For a host approval we can offer a durable "trust this host" resolution (phase 2) instead of a
  // one-off approve — only when the target host is actually known (else there's nothing to trust).
  const suggestedAction: DecisionBrief['suggestedAction'] =
    decision.effect === 'deny' ? 'deny'
      : decision.effect === 'approve' ? (target.kind === 'host' && target.host && !deleteTargetsOf(args).length ? 'trust-host' : 'approve')
      : 'allow';
  const signature = signatureFor(capability, verb, target, args, input);
  return { headline, verb, target, rationale, riskClass: decision.riskClass, suggestedAction, signature };
}

/** A short, stable human phrase for a brief's ACTION SHAPE — the label shown for an auto-approval rule
 *  ("Run `git` commands", "Reach 198.51.100.42 (ssh)", "Grant stripe refund"). Unlike `headline` (which
 *  varies per call), this reflects only the parts the signature keys on, so it reads the same every time. */
export function describeBrief(brief: DecisionBrief): string {
  const t = brief.target;
  if (brief.signature.includes('|delete|paths|')) return brief.headline;
  if (t.kind === 'host') return `Reach ${t.label}`;
  if (t.kind === 'command') return `Run \`${t.label}\` commands`;
  if (t.kind === 'file') return `Write files like ${t.label}`;
  // Money is keyed on the payment TOOL, not the amount — the money-cap `never` rule still bounds the sum.
  if (t.kind === 'money') return `Approve payments with this tool (money cap still applies)`;
  if (t.kind === 'recipient') return `Send to ${t.label}`;
  return `${VERB_WORD[brief.verb]} ${t.label}`;
}
