/**
 * Which recursive file deletes a human may approve, and which stay refused outright.
 *
 * Every `rm -rf` outside scratch used to be `destructive`, which the policy's never tier denies whoever
 * asks. That lumped `ssh box 'rm -rf /root/qa-probe'` with `rm -rf /`. Over 30 live days most denials were
 * the first kind: an agent clearing something it had made, one named folder, on a server. A refusal there
 * protects nothing. The agent leaves the junk behind or finds another way to delete it.
 *
 * So a delete whose every target is SPELLED OUT and BOUNDED goes to the owner instead, who sees the exact
 * paths. Refused as before: a target the command doesn't name (an unresolved `$VAR`), a whole top-level or
 * system folder, a user's home, a credential folder, a database's data folder. SQL drops, `mkfs`, `dd` to a
 * device, `terraform destroy` are not file deletes and never come through here.
 *
 * Applied by the ENGINE (`deleteReviewDecision`), so it reaches a tenant whose policy file is an old snapshot.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Decision, riskClassForLevel } from '../types';

/** Never deletable at any depth: kernel/boot trees, binaries, and a data folder a service lives in. */
const NEVER_UNDER = /^\/(?:boot|proc|sys|dev|bin|sbin|lib|lib32|lib64|usr\/(?:bin|sbin|lib|lib64|libexec)|System|Library|etc\/(?:ssh|pam\.d|sudoers\.d|letsencrypt)|private\/etc|var\/lib\/(?:mysql|mariadb|postgresql|mongodb|redis|docker|containerd|incus|lxd|dpkg))(?:\/|$)/;
/** Folders whose direct children are each somebody's everything (a user, a whole site root, a service). */
const NEVER_CHILD_OF = /^\/(?:home|Users|Volumes|mnt|media|var|usr|private|private\/var|usr\/local)$/;
/** Credential and control folders, wherever they sit. */
const NEVER_SEGMENT = /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.claude|\.codex|\.gemini|\.kube|\.password-store|connectors|secret\.key|agent-os\.db[^/]*)(?:\/|$)/;

/** Is this resolved delete target something a human could sensibly approve? `~`/`$HOME` arrive as `~`. */
export function isReviewableDelete(target: string): boolean {
  let t = target.trim().replace(/\/{2,}/g, '/');
  if (!t || /[\0`]|\$/.test(t)) return false;
  if (/(^|\/)\.\.(\/|$)/.test(t)) {
    if (!t.startsWith('/')) return false;
    t = path.posix.normalize(t);
  }
  // `dir/*` empties `dir`: judge the folder. A glob higher up reaches folders nobody named.
  t = t.replace(/(?:\/(?:\.?\*|\.\[[^\]]*\]\*))+\/?$/, '').replace(/\/$/, '');
  if (!t || t === '~') return false;
  const parts = t.split('/').filter(Boolean);
  if (parts.slice(0, -1).some((p) => /[*?[{]/.test(p))) return false;
  const last = parts[parts.length - 1]!;
  if (/[*?[]/.test(last) && !/^[\w.@+-]{3,}/.test(last)) return false; // `/root/*x`: names nothing
  if (NEVER_SEGMENT.test(t)) return false;
  if (t.startsWith('~')) return /^~\/[^/]/.test(t);
  if (!t.startsWith('/')) return false;
  if (parts.length < 2) return false; // `/etc`, `/opt`, `/root`
  if (NEVER_UNDER.test(t)) return false;
  return !NEVER_CHILD_OF.test(`/${parts.slice(0, -1).join('/')}`);
}

/** Is a target part of this tenant's own data home, other than something inside an agent's folder? */
function isTenantState(target: string, dataHome: string): boolean {
  const abs = path.normalize(target.replace(/^~(?=\/)/, os.homedir())).replace(/\/$/, '');
  if (dataHome === abs || dataHome.startsWith(`${abs}/`)) return true;
  return abs.startsWith(`${dataHome}/`) && !/^agents\/[^/]+\/./.test(abs.slice(dataHome.length + 1));
}

/** The engine's verdict for a `destructive` call whose only destructive part is a reviewable delete. */
export function deleteReviewDecision(targets: string[], dataHome?: string): Decision {
  const own = dataHome ? targets.find((t) => isTenantState(t, dataHome)) : undefined;
  if (own) return { effect: 'deny', riskClass: 'deny', reason: `deletes part of this workspace's own data (${own})` };
  const shown = targets.slice(0, 4).map((t) => t.replace(/mktemp\.X$/, '<temp folder>')).join(', ') + (targets.length > 4 ? ` and ${targets.length - 4} more` : '');
  return { effect: 'approve', level: 'owner', riskClass: riskClassForLevel('owner'), reason: `permanently deletes ${shown}` };
}

/** Added to a refusal so the agent can fix the command instead of hunting for another way to delete. */
export const UNCLEAR_DELETE_HINT =
  'The delete target is not a specific folder the gate can read. Write the full literal path (a variable set in an earlier command is empty here), one named folder at a time: a named folder can go to the owner for approval. Anything you keep under $TMPDIR or your own folder you can delete freely.';

const SYSTEM_ROOT = /^\/(?:etc|var|srv|opt|usr|root|boot|bin|sbin|lib|System|Library|Applications)(?:\/|$)/;

/**
 * Did THIS run make the local path it wants to delete? Clearing your own test folder needs nobody's say-so.
 * Yes when the path doesn't exist (a no-op, or this same command creates it) or was created after the run
 * started and holds nothing older (a `mv` keeps the old birth time, so moving old data in shows). Never for
 * a symlink, a system folder, or another agent's part of the data home.
 */
export function madeByThisRun(target: string, startedAt: number | undefined, command: string, dataHome?: string): boolean {
  target = target.replace(/^~(?=\/)/, os.homedir());
  if (!startedAt || !target.startsWith('/') || /[*?[{]/.test(target)) return false;
  const abs = path.normalize(target).replace(/\/$/, '');
  if (SYSTEM_ROOT.test(abs) && !/^\/var\/(?:folders|tmp)\//.test(abs)) return false;
  if (abs === os.homedir() || os.homedir().startsWith(`${abs}/`)) return false;
  if (dataHome && (abs === dataHome || abs.startsWith(`${dataHome}/`) || dataHome.startsWith(`${abs}/`))) return false;
  if (NEVER_SEGMENT.test(abs)) return false;
  // Data moved or linked in by this very command isn't on disk to look at yet.
  if (/(?<![\w-])(?:mv|ln|mount|rename)\b|--remove-source-files/.test(command)) return false;
  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink() || !(st.birthtimeMs >= startedAt)) return false;
    if (!st.isDirectory()) return true;
    const kids = fs.readdirSync(abs);
    return kids.length <= 200 && kids.every((k) => fs.lstatSync(path.join(abs, k)).birthtimeMs >= startedAt);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT';
  }
}
