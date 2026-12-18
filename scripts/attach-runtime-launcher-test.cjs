#!/usr/bin/env node
/**
 * attach.sh must revive a stopped session with the launcher of the runtime it STARTED on.
 *
 * It used to hardcode claude-launch.sh, so re-opening a stopped Codex session (northwind, 2026-12-18)
 * brought it back as Claude Code in the Codex agent's folder. The runtime comes from the persisted
 * `session-<id>.env` (`export AOS_RUNTIME='codex'`).
 *
 * Method: copy attach.sh beside stub launchers, put a stub `tmux` first on PATH that reports "no such
 * session" and echoes the command a `new-session` would run, then read which launcher it named.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-attach-rt-test-'));
try {
  const term = path.join(root, 'terminal'); const bin = path.join(root, 'bin'); const sess = path.join(root, 'sess');
  for (const d of [term, bin, sess]) fs.mkdirSync(d);
  fs.copyFileSync(path.join(__dirname, '..', 'terminal', 'attach.sh'), path.join(term, 'attach.sh'));
  for (const r of ['claude', 'codex', 'opencode', 'antigravity']) fs.writeFileSync(path.join(term, `${r}-launch.sh`), '');
  // Stub tmux: has-session/attach fail; new-session prints its last argument (the command to run).
  fs.writeFileSync(path.join(bin, 'tmux'), '#!/bin/bash\nfor a in "$@"; do last="$a"; done\ncase " $* " in *" new-session "*) echo "NEW: $last"; exit 0;; esac\nexit 1\n', { mode: 0o755 });

  const revive = (envBody) => {
    const id = 'ses_test' + Math.random().toString(36).slice(2, 8);
    if (envBody !== null) fs.writeFileSync(path.join(sess, `session-${id}.env`), envBody);
    const r = spawnSync('bash', [path.join(term, 'attach.sh'), '/nonexistent.sock', `aos-${id}`], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, AOS_SESSION_DIR: sess, AOS_ATTACH_TICK_S: '0', AOS_ATTACH_FLOOR_TICKS: '0', AOS_ATTACH_CEILING_TICKS: '1' },
      encoding: 'utf8', timeout: 10000,
    });
    const m = /NEW: .*\/([a-z-]+-launch\.sh)'/.exec(r.stdout);
    return m ? m[1] : null;
  };

  let n = 0;
  const check = (label, env, want) => { assert.strictEqual(revive(env), want, label); n++; };
  check('codex session revives with codex-launch.sh', "export SESSION='x'\nexport AOS_RUNTIME='codex'\n", 'codex-launch.sh');
  check('opencode session revives with opencode-launch.sh', "export AOS_RUNTIME='opencode'\n", 'opencode-launch.sh');
  check('antigravity session revives with antigravity-launch.sh', "export AOS_RUNTIME='antigravity'\n", 'antigravity-launch.sh');
  check('claude-code session revives with claude-launch.sh', "export AOS_RUNTIME='claude-code'\n", 'claude-launch.sh');
  check('an env file without AOS_RUNTIME (older claude session) → claude-launch.sh', "export SESSION='x'\n", 'claude-launch.sh');
  check('an unknown runtime never names an arbitrary script', "export AOS_RUNTIME='../../evil'\n", 'claude-launch.sh');
  check('no env file → no resurrection at all', null, null);
  console.log(`✓ attach-runtime-launcher: ${n} checks passed`);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
