#!/usr/bin/env node
/**
 * Destructive classifier — pins what the `destructive` fact (→ the `never` tier, a hard DENY) fires on.
 *
 * Why this file exists: a 14-day fleet replay (2026-11-21 → 12-05) found 206 shell/connector calls
 * denied as destructive across four tenants. Replaying them, 172 still classified destructive on main,
 * and most of those were routine work an agent then had to route around (one verifier session hit 15+
 * denies). Each block below is a SHAPE from that corpus, rewritten with placeholder paths:
 *
 *   - `rm -rf` targets the old matcher could not resolve: `$(mktemp -d)`, nested `V=$S/x`, `$TMPDIR`,
 *     `for m in a b; do rm -rf "$S/$m"`, `$PWD/x`, a quoted target blanked to `""` by the echo-line
 *     sanitizer, `docker run --rm …` parsed as an `rm` call, `../wt-x` after a `cd`.
 *   - `git push --force-with-lease` (the SAFE force) matched by `push\s+(--force|-f)`.
 *   - the bare word `truncate` — Tailwind classes, `f.truncate()`, `truncate -s 2G`, comments.
 *   - SQL text inside a Python heredoc that only edits files; a ClickUp description saying "delete from".
 *   - `dd if=/dev/zero of=./big` (a file write) read as a disk wipe.
 *
 * The other half is load-bearing and must never be relaxed: real deletes outside the sandbox, SQL
 * actually executed, a plain force push, `dd` onto a device, an `rm` hidden in Python's os.system.
 *
 *   npm run build && node scripts/destructive-classifier-test.cjs
 */
const path = require('path');
const { enrichArgs } = require(path.resolve(__dirname, '..', 'dist/governance/enricher'));

const WD = '/home/agent-os/data/agents/engineer';
const SCRATCH = '/tmp/claude-1000/-home-agent-os-data-agents-engineer/abc/scratchpad';
let pass = 0;
const failures = [];
const sh = (command, extra = {}) =>
  enrichArgs('shell.exec', { tool: 'Bash', input: { command }, ...extra }, [], WD).destructive;
const allow = (name, command, extra) => { if (sh(command, extra) === false) pass++; else failures.push(`should ALLOW: ${name}`); };
const deny = (name, command, extra) => { if (sh(command, extra) === true) pass++; else failures.push(`should DENY:  ${name}`); };

// ── rm -rf: provably-safe targets the command itself spells out ─────────────────────────────────────
allow('mktemp dir', 'P=$(mktemp -d 2>/dev/null); cp x "$P/"; rm -rf "$P"');
allow('mktemp -p a scratch var', `S=${SCRATCH}; T=$(mktemp -d -p $S); rm -rf "$T"`);
allow('mktemp with inline TMPDIR', `D=${SCRATCH}; P=$(TMPDIR="$D/expA" mktemp -d); rm -rf "$P"`);
allow('nested assignment V=$S/x', `S=${SCRATCH}; V=$S/verify5; rm -rf $V`);
allow('$TMPDIR with a parameter op', 'rm -rf ${TMPDIR%/}/uR* ${TMPDIR%/}/upf*');
allow('loop over plain names', `S=${SCRATCH}; for m in a b c; do rm -rf "$S/m-$m"; done`);
allow('$PWD is the cwd', 'GH=$PWD/build/gitcli-home && rm -rf $GH && mkdir -p $GH/work');
allow('quoted target on an echo line', `W=${SCRATCH}/w; echo "cleaning"; rm -rf "$W"`);
allow('docker --rm is not an rm call', `S=${SCRATCH}; rm -rf $S/pr; docker run --rm --network none -v $S/pr:/repo:ro img:latest true`);
allow('docker rm -f containers', 'docker rm -f qa-ctl qa-wp qa-db >/dev/null; rm -rf build');
allow('unknown trailing part under a safe dir', `EXP=${SCRATCH}/exp; while read -r name; do d="$EXP/mut/$name"; rm -rf "$d"; done < list`);
allow('../sibling after a cd into the workdir', `cd ${WD}/work/repo && git worktree remove x; rm -rf ../wt-old`);
allow('../sibling via the hook-reported cwd', 'rm -rf ../wt-rel332 && git worktree add ../wt-rel332 main', { cwd: `${WD}/work/repo` });
allow('a lone rm -f with an unknown target beside a safe rm -rf', `S=${SCRATCH}; rm -rf $S/t3; rm -f $DST.new`);
allow('rm -rf inside a python heredoc string (file edit)', "python3 - <<'EOF'\np='run.sh'\ns=open(p).read().replace('x','rm -rf /var/lib/x')\nopen(p,'w').write(s)\nEOF");

deny('absolute system path', 'rm -rf /etc/systemd/system/app.service.d');
deny('remote root path', "ssh root@203.0.113.12 'rm -rf /root/probe /root/wrap.sh'");
deny('home path', 'rm -rf ~/qa-beds/x');
deny('$HOME', 'rm -rf "$HOME/.cache"');
deny('variable set in an earlier call', 'rm -rf "$W"');
deny('command substitution that is not mktemp', 'rm -rf $(dirname $C)');
deny('mktemp under a system dir', 'D=$(mktemp -d /root/fgtest.XXXX); rm -rf "$D"');
deny('/tmp itself', 'rm -rf /tmp');
deny('unknown var at the head', 'rm -rf "$X/build"');
deny('a bare scratch root + unknown', 'rm -rf /tmp/$NAME');
deny('../ with no known cwd', 'rm -rf ../engineer');
deny('../ escaping the workdir from its root', 'rm -rf ../other-agent', { cwd: WD });
deny('cd to a system dir then ../', 'cd /var/www/html && rm -rf ../backup');
deny('loop over a glob', 'for f in skills/*/; do rm -rf "/srv/$f"; done');
deny('rm hidden in python os.system', "python3 - <<'EOF'\nimport os\nos.system('rm -rf /srv/data')\nEOF");
deny('a relative cd does not make ../ safe', 'cd work && rm -rf ../../x');

// ── force push ──────────────────────────────────────────────────────────────────────────────────────
allow('--force-with-lease', 'git rebase origin/main && git push --force-with-lease origin fix/x');
allow('--force-with-lease=ref:sha', 'git push --force-with-lease=br:743b84465240 origin br');
allow('--force-if-includes', 'git push --force-with-lease --force-if-includes');
deny('--force', 'git push --force origin main');
deny('-f', 'git push -f origin br');
deny('-f after another flag', 'git push -q -f origin br');
deny('--force after the refspec', 'git push origin main --force');

// ── truncate ────────────────────────────────────────────────────────────────────────────────────────
allow('Tailwind class in a python edit', "python3 - <<'EOF'\ns=open('a.vue').read().replace('<span class=\"block truncate\">','x')\nEOF");
allow('truncate -s on a file', 'truncate -s 2G $D/big.tar.gz');
allow('a comment mentioning truncate', 'cat x | head # truncate notes to 900 chars');
allow('f.truncate()', "python3 -c 'f=open(\"p\",\"r+\"); f.truncate()'");
deny('TRUNCATE TABLE', 'mysql -e "TRUNCATE TABLE users"');
deny('truncate statement in -e', 'docker exec db mysql -uroot app -e "truncate site_backups"');
deny('TRUNCATE after a quote', 'mariadb -e "TRUNCATE app.connect_syncs; SELECT 1"');

// ── DROP / DELETE ───────────────────────────────────────────────────────────────────────────────────
allow('DROP TABLE in a python regex (file parse)', "C=/tmp/x; docker exec db mysql -N -e \"select 1\"; cat > $C/sect.py <<'EOF'\nimport re\nm=re.match(rb'DROP TABLE IF EXISTS `x`',l)\nEOF");
allow('DROP TABLE in a python heredoc that writes a PHP test', "python3 - <<'EOF'\nrep('a', '$wpdb->query(\"DROP TABLE wp_options\");')\nEOF");
allow('re.compile is not an executor', "python3 - <<'EOF'\nimport re\nR=re.compile('DROP TABLE')\nEOF");
deny('DROP DATABASE via mysql -e', 'docker exec db mysql -uroot -e "DROP DATABASE IF EXISTS app"');
deny('DROP TABLE in python that executes SQL', "python3 - <<'EOF'\nimport sqlite3\nsqlite3.connect('a.db').execute('DROP TABLE t')\nEOF");
deny('DELETE FROM with no WHERE', 'psql -d app -c "delete from deployment_key"');
// `git grep`'s pattern is data, like grep's (live instapods deny, 2026-12-24).
allow('DELETE FROM in a git grep pattern', 'cd /tmp/x && git grep -n "PruneMCP\\|DELETE FROM mcp_requests\\|DeleteOldMCP" -- internal cmd | head -20');
allow('DROP TABLE in a git -C <dir> grep pattern', "git -C /tmp/repo grep -n 'DROP TABLE users'");
deny('a real DELETE after a git grep on the same line', 'git grep -n foo; psql -d app -c "delete from deployment_key"');
deny('a real DELETE after a plain grep on the same line', 'grep -c x log && psql -d app -c "delete from deployment_key"');
deny('an echoed DROP piped into a SQL client', 'echo "DROP TABLE users" | psql -d app');
allow('a grep pattern piped onward, not executed', 'grep -rn "delete from" src | head -5');
// A Python file edit whose STRINGS name sqlite3/importlib is not an executor (4 live instapods denies, 2026-12).
allow('rm -rf in a Dockerfile string, sqlite3 only in the text', "python3 - <<'EOF'\np='Dockerfile'\ns=open(p).read()\ns=s.replace('''RUN apt-get install -y sqlite3 && \\\\\n    rm -rf /var/lib/apt/lists/*\n''','')\nopen(p,'w').write(s)\nEOF");
allow('DELETE FROM in a Go string, importlib only in the text', "python3 - <<'E'\ns=open('a.go').read()\ns=s.replace('x','''db.Exec(\"DELETE FROM invoices\") // python -c 'import importlib' ''')\nopen('a.go','w').write(s)\nE");
deny('python that imports sqlite3 in code and runs DROP', "python3 - <<'EOF'\nimport sqlite3 as q\nq.connect('a.db').cursor().executescript('DROP TABLE t')\nEOF");
deny('python os.system rm -rf on an absolute path', "python3 - <<'EOF'\nimport os\nos.system('rm -rf /var/lib/app')\nEOF");
deny('python __import__ of subprocess', "python3 - <<'EOF'\n__import__('subprocess').run('psql -c \"DROP TABLE t\"', shell=True)\nEOF");
deny('a mysql heredoc', "mysql app <<'SQL'\nDROP TABLE users;\nSQL");
deny('cat heredoc piped into python', "cat <<'EOF' | python3\nimport os\nos.system('mysql -e \"DROP TABLE t\"')\nEOF");

// ── git rm is an index operation, not a file delete outside git ─────────────────────────────────────
allow('git rm -rqf . on an orphan branch', 'cd /tmp/wt && git checkout -q --orphan assets && git rm -rqf . && mkdir -p shots');
allow('git rm -r --cached', 'git rm -r --cached node_modules');
deny('git rm beside a real rm -rf of an absolute path', 'git rm -rqf . && rm -rf /var/lib/app');
deny('docker rm beside a real rm -rf of home', 'docker rm -f c1; rm -rf ~/data');

// ── dd ──────────────────────────────────────────────────────────────────────────────────────────────
allow('dd to a file', 'dd if=/dev/zero of=/var/lib/x/.ddtest bs=1M count=600 conv=fdatasync');
allow('dd reading a device', 'dd if=/dev/sda of=disk.img bs=4M');
deny('dd onto a device', 'dd if=image.iso of=/dev/sdb bs=4M');

// ── connector calls: prose is text, a query is a query ─────────────────────────────────────────────
const conn = (tool, input) => enrichArgs('connector.call', { tool, input }, [], WD).destructive;
if (conn('mcp__composio__CLICKUP_UPDATE_TASK', { task_id: 'x', description: 'select all, delete from bank (as in O-01)' }) === false) pass++;
else failures.push('should ALLOW: "delete from" in a ClickUp description');
if (conn('mcp__composio__GOOGLEDOCS_CREATE_DOCUMENT_MARKDOWN', { title: 'x', markdown_text: 'We never DROP TABLE in prod.' }) === false) pass++;
else failures.push('should ALLOW: DROP TABLE in a doc body');
if (conn('mcp__db__run_sql', { query: 'DROP TABLE users' }) === true) pass++;
else failures.push('should DENY:  a SQL tool query DROP TABLE');

console.log(`destructive-classifier: ${pass} passed, ${failures.length} failed`);
if (failures.length) { for (const f of failures) console.log(`  ✗ ${f}`); process.exit(1); }
