/**
 * Pre-check for scheduled automations: a cheap shell probe that decides whether a cron occurrence is
 * worth an agent session at all.
 *
 * Why it exists. A fleet review (2026-12) found 453 runs in 14 days on one tenant that spun up a full
 * LLM session only to report "nothing new": a release watch whose first step is `curl` the latest version
 * and compare it with the one already handled, a domain check whose own prompt said "exit 0 (clean) → do
 * nothing at all", sweeps that re-read a dashboard that had not moved. The detection was already
 * deterministic; the session was only there to run it. A pre-check moves that one step in front of the
 * spawn.
 *
 * The contract is grep's, because grep is the probe people already write:
 *   exit 0  → there is work: spawn the run, with the probe's stdout handed to it as "what the pre-check found";
 *   exit 1  → nothing to do: skip this occurrence (audited `automation.precheck.skipped`), no session;
 *   other   → the probe itself broke (exit ≥2, a signal, the timeout, a refusal): spawn the run anyway and
 *             tell it the pre-check failed. A broken probe must never be how a monitor goes quiet.
 * A script with the opposite convention (exit 0 = clean) is inverted with a leading `!`.
 *
 * Governance. The probe runs OUTSIDE a session, so nothing in the PreToolUse gate sees it — it is held to
 * the gate instead: the command is classified as `shell.exec` for the automation's agent with the same
 * brain the gate uses (`TerminalManager.policyCheck`), and only an outright `allow` lets it run. `ask`
 * has no human to ask at 3 a.m., so it counts as a refusal (fail open: the run spawns and does the check
 * itself). It is also checked at save time so a refused probe is an error in the editor, not a silent
 * no-op. The environment is a MINIMAL one — PATH/HOME/locale plus the agent's OWN shell secrets
 * (manifest `shellSecrets` + Settings → Secrets assignments) — never the server's env, which can carry the
 * vault master key. Bounded: 60 s, 64 KB of each stream, one probe per automation in flight.
 */
import { spawn } from 'node:child_process';

/** Hard ceiling on one probe. A pre-check is meant to be a `curl`/`grep`/`git ls-remote`, not a job. */
export const PRECHECK_TIMEOUT_MS = 60_000;
/** Longest command text accepted. */
export const PRECHECK_MAX_CHARS = 2000;
/** Bytes of stdout kept and handed to the run (the rest is cut with a marker). */
export const PRECHECK_MAX_OUTPUT = 64 * 1024;
/** Characters of the probe's stdout quoted into the run's prompt. */
export const PRECHECK_PROMPT_CHARS = 4000;

export interface PrecheckResult {
  /** Process exit code; null when it died on a signal or the timeout. */
  exit: number | null;
  stdout: string;
  stderr: string;
  ms: number;
  timedOut: boolean;
  /** Set when the probe never ran (spawn failure). */
  error?: string;
}

export type PrecheckVerdict = 'run' | 'skip' | 'failed';

/** grep's contract: 0 = work, 1 = nothing, anything else = the probe broke. */
export function precheckVerdict(r: PrecheckResult): PrecheckVerdict {
  if (r.error || r.timedOut) return 'failed';
  if (r.exit === 0) return 'run';
  if (r.exit === 1) return 'skip';
  return 'failed';
}

/** Save-time shape check (policy is checked separately, by the caller that has a TerminalManager). */
export function validatePrecheck(cmd: string | undefined): string | undefined {
  if (cmd === undefined) return undefined;
  if (cmd.length > PRECHECK_MAX_CHARS) return `pre-check is ${cmd.length} characters; keep it under ${PRECHECK_MAX_CHARS} (put a longer probe in a script in the agent's folder)`;
  if (/[\0]/.test(cmd)) return 'pre-check contains a NUL byte';
  return undefined;
}

/** The env a probe runs with: enough to find tools and a home, plus the agent's own secrets. */
export function precheckBaseEnv(agentDir: string): Record<string, string> {
  const pick = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'TZ'];
  const env: Record<string, string> = {};
  for (const k of pick) if (process.env[k]) env[k] = process.env[k] as string;
  env.AOS_PRECHECK = '1';
  env.AGENT_DIR = agentDir;
  return env;
}

/** Run one probe with bash in `cwd`. Never rejects; a spawn failure comes back as `error`. Async on
 *  purpose: a synchronous child on the scheduler tick froze a live box once (a hung spawnSync). */
export function runPrecheck(command: string, cwd: string, env: Record<string, string>, timeoutMs = PRECHECK_TIMEOUT_MS): Promise<PrecheckResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const done = (r: Omit<PrecheckResult, 'ms' | 'stdout' | 'stderr' | 'timedOut'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...r, stdout: cap(stdout), stderr: cap(stderr), ms: Date.now() - started, timedOut });
    };
    let child: ReturnType<typeof spawn>;
    try {
      // detached → its own process group, so the timeout can kill a pipeline, not just bash.
      child = spawn('/bin/bash', ['-c', command], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ exit: null, stdout: '', stderr: '', ms: Date.now() - started, timedOut: false, error: e instanceof Error ? e.message : String(e) });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
    }, timeoutMs);
    child.stdout?.on('data', (d: Buffer) => { if (stdout.length <= PRECHECK_MAX_OUTPUT) stdout += d.toString('utf8'); });
    child.stderr?.on('data', (d: Buffer) => { if (stderr.length <= PRECHECK_MAX_OUTPUT) stderr += d.toString('utf8'); });
    child.on('error', (e) => done({ exit: null, error: e.message }));
    child.on('close', (code) => done({ exit: typeof code === 'number' ? code : null }));
  });
}

function cap(s: string): string {
  return s.length > PRECHECK_MAX_OUTPUT ? s.slice(0, PRECHECK_MAX_OUTPUT) + '\n…[cut]' : s;
}

/** The note appended to the run's task, so the agent starts from what the probe saw. */
export function precheckNote(verdict: 'run' | 'failed', r: PrecheckResult | undefined, reason?: string): string {
  if (verdict === 'run' && r) {
    const out = r.stdout.trim();
    return `[Pre-check] This automation's pre-check found work (exit 0)` +
      (out ? `. Its output:\n${out.slice(0, PRECHECK_PROMPT_CHARS)}${out.length > PRECHECK_PROMPT_CHARS ? '\n…[cut]' : ''}` : ', with no output.');
  }
  const why = reason ?? (r?.timedOut ? `it timed out after ${Math.round((r.ms || 0) / 1000)}s`
    : r?.error ? `it could not start (${r.error})`
    : `it exited ${r?.exit ?? 'on a signal'}${r?.stderr.trim() ? `: ${r.stderr.trim().slice(-500)}` : ''}`);
  return `[Pre-check] This automation's pre-check did not give an answer (${why}), so this run was started anyway. Do the full check yourself, and if the pre-check command is wrong, say so in your report.`;
}
