/**
 * Per-session $TMPDIR — each run gets `/tmp/aos-runs/<tenant>/<session>`, and the retention sweep deletes
 * it once the session's PANE is gone. Found on the Mac Mini (2026-12-03): Go tests agents ran left ~7,000
 * SQLite DBs (12 GB) + 57k scratch dirs in the shared user temp folder, nothing swept them, and the disk
 * sat at 96%. Pins: the env carries the dir, it is short enough for unix sockets, a live pane keeps it
 * (even when the row reads `done`), a dead pane / missing row loses it, the grace window protects a launch,
 * and unknown liveness deletes nothing.
 *
 * Isolated home + a unique tenant slug (so a parallel test's dirs are never in this tenant's subtree).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-sesstmp-test-'));
const SLUG = 'tmpt' + Math.random().toString(36).slice(2, 8);
process.env.AGENT_OS_HOME = HOME;
process.env.AGENT_OS_TENANT = SLUG;
process.env.AOS_NO_TTYD = '1';

let pass = 0, fail = 0;
const assert = (c, name, d) => c ? (pass++, console.log(`  \x1b[32m✓\x1b[0m ${name}`)) : (fail++, console.log(`  \x1b[31m✗ ${name}\x1b[0m${d !== undefined ? ' — ' + JSON.stringify(d).slice(0, 300) : ''}`));

(async () => {
  const { TenantRegistry } = require(path.join(ROOT, 'dist/tenant-registry.js'));
  const registry = new TenantRegistry(ROOT, 0, path.join(ROOT, 'config/agent-os.config.json'));
  registry.bootAll();
  const { os: aos, tm } = registry.default();
  const agent = [...aos.agents.values()][0].id;
  const root = path.join(fs.existsSync('/tmp') ? '/tmp' : os.tmpdir(), 'aos-runs', SLUG);
  // This harness's own home sits in the OS temp folder, which is the "scratch home" rule (section 6).
  // Sections 1–5 exercise the production layout, so present a home that is NOT under a temp folder.
  const realHome = aos.paths.home;
  aos.paths.home = '/srv/aos-sesstmp-test-not-a-temp-home';

  let seq = 0;
  const mkRow = (status = 'running') => {
    const id = `ses_tmp${String(++seq).padStart(9, '0')}`;
    aos.db.prepare('INSERT INTO term_sessions (id, agent, title, task, tmux, status, spawned_by, created_at, secret, updated_at, headless) VALUES (?,?,?,?,?,?,?,?,?,?,0)')
      .run(id, agent, 'run', 'run', `aos-${id}`, status, 'm_x', Date.now(), `sec-${id}`, Date.now());
    return id;
  };
  const alive = new Set();
  tm.backend.aliveNames = () => alive;
  const age = (dir, ms) => { const t = (Date.now() - ms) / 1000; fs.utimesSync(dir, t, t); };
  const LATER = Date.now() + 61 * 60_000; // past the 1h grace

  console.log('\n\x1b[1m1) A session gets its own temp dir in its env\x1b[0m');
  const a = mkRow();
  const env = tm.sessionEnv(a, agent, 'task', `sec-${a}`);
  assert(env.TMPDIR === path.join(root, a) && env.TMP === env.TMPDIR && env.TEMP === env.TMPDIR, 'TMPDIR/TMP/TEMP point at /tmp/aos-runs/<tenant>/<id>', env.TMPDIR);
  assert(fs.statSync(env.TMPDIR).isDirectory() && (fs.statSync(env.TMPDIR).mode & 0o777) === 0o700, 'it exists, owner-only', (fs.statSync(env.TMPDIR).mode & 0o777).toString(8));
  // Chrome's ProcessSingleton socket: $TMPDIR/.com.google.Chrome.XXXXXX/SingletonSocket, capped at 104.
  assert((env.TMPDIR + '/.com.google.Chrome.XXXXXX/SingletonSocket').length < 104, 'short enough for a unix socket under it', env.TMPDIR.length);
  fs.writeFileSync(path.join(env.TMPDIR, 'leftover.db'), 'x'.repeat(1000));

  console.log('\n\x1b[1m2) A live pane keeps it — status is not liveness\x1b[0m');
  aos.db.prepare("UPDATE term_sessions SET status = 'done' WHERE id = ?").run(a);
  alive.add(`aos-${a}`);
  age(env.TMPDIR, 60 * 60_000);
  assert(tm.pruneSessionTmp(LATER) === 0 && fs.existsSync(env.TMPDIR), 'an idle `done` run with its pane up keeps its temp files');

  console.log('\n\x1b[1m3) The pane goes → the dir goes, contents and all\x1b[0m');
  alive.delete(`aos-${a}`);
  tm.backend.aliveNames = () => null;
  assert(tm.pruneSessionTmp(LATER) === 0 && fs.existsSync(env.TMPDIR), 'liveness unknown → nothing deleted');
  tm.backend.aliveNames = () => alive;
  assert(tm.pruneSessionTmp(LATER) === 1 && !fs.existsSync(env.TMPDIR), 'pane gone → removed');

  console.log('\n\x1b[1m4) Grace window, orphans, relaunch\x1b[0m');
  const b = mkRow();
  const bDir = tm.sessionEnv(b, agent, 't', `sec-${b}`).TMPDIR;
  assert(tm.pruneSessionTmp(Date.now()) === 0 && fs.existsSync(bDir), 'a just-created dir survives (its pane may not be up yet)');
  age(bDir, 2 * 60 * 60_000);
  assert(tm.pruneSessionTmp(Date.now()) === 0 && fs.existsSync(bDir), 'an old dir of a RECENTLY active session survives (a follow-up may resume into it)');
  const orphan = path.join(root, 'ses_deletedrow0001');
  fs.mkdirSync(orphan); age(orphan, 60 * 60_000);
  const n = tm.pruneSessionTmp(LATER);
  assert(n === 2 && !fs.existsSync(orphan) && !fs.existsSync(bDir), 'a dir with no row goes too, as does the paneless one past grace', n);
  const again = tm.sessionEnv(b, agent, 't', `sec-${b}`).TMPDIR;
  assert(again === bDir && fs.existsSync(again), 'a relaunch of the same row recreates it');

  console.log('\n\x1b[1m5) A hostile root is refused, not written into\x1b[0m');
  fs.rmSync(root, { recursive: true, force: true });
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-sesstmp-elsewhere-'));
  fs.symlinkSync(elsewhere, root);
  const c = mkRow();
  assert(tm.sessionEnv(c, agent, 't', `sec-${c}`).TMPDIR === undefined, 'a symlinked root → TMPDIR left inherited');
  assert(fs.readdirSync(elsewhere).length === 0, 'and nothing was created through the link');
  fs.rmSync(root, { force: true }); fs.rmSync(elsewhere, { recursive: true, force: true });

  console.log('\n\x1b[1m6) A scratch home (in the OS temp folder) keeps its runs\' dirs inside itself\x1b[0m');
  aos.paths.home = realHome;
  const d = mkRow();
  const dDir = tm.sessionEnv(d, agent, 't', `sec-${d}`).TMPDIR;
  assert(dDir === path.join(realHome, '.run-tmp', d) && fs.existsSync(dDir), "under the harness's home, so its rm -rf takes them", dDir);
  assert(!fs.existsSync(root), 'and nothing lands in /tmp/aos-runs for a test tenant nobody sweeps');

  console.log(`\n${fail ? '\x1b[31m' : '\x1b[32m'}${pass} passed, ${fail} failed\x1b[0m\n`);
  try { registry.stopAll?.(); } catch { /* */ }
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(HOME, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); fs.rmSync(HOME, { recursive: true, force: true }); process.exit(1); });
