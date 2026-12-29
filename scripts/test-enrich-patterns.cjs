#!/usr/bin/env node
/**
 * Unit test for custom-pattern enrichment (config-driven governance patterns).
 * Verifies `enrichArgs` sets an operator-defined boolean fact when its regex matches, respects scope,
 * excludes file.write, dedupes, and never throws on a bad regex. Run: node scripts/test-enrich-patterns.cjs
 */
const path = require('path');
const { enrichArgs } = require(path.join(__dirname, '..', 'dist/governance/enricher'));

const bash = (command) => ({ tool: 'Bash', input: { command } });
const conn = (tool, input = {}) => ({ tool, input });

// An Globex-shaped pattern set (exactly what would live in Settings, not in code).
const patterns = [
  { pattern: '\\breboot\\b|systemctl\\s+reboot|shutdown\\s+-r', fact: 'serverReboot', scope: 'shell' },
  { pattern: 'v-globex-suspend-user|hestia.*suspend', fact: 'userSuspend', scope: 'shell' },
  { pattern: '(app-atomic|198\\.51\\.100\\.23)[\\s\\S]*(vite build|npm run build)', fact: 'prodBuild', scope: 'shell' },
  { pattern: 'stripe-refund|STRIPE_REFUND', fact: 'stripeRefund', scope: 'any' },
  { pattern: 'freescout-manager\\.php reply|freescout[\\s\\S]*\\breply\\b', fact: 'freescoutSend', scope: 'shell' },
];

const cases = [
  // [name, capability, args, fact, expected, patternsOverride?]
  ['reboot → serverReboot', 'shell.exec', bash('ssh root@198.51.100.23 "reboot"'), 'serverReboot', true],
  ['systemctl reload is NOT a reboot', 'shell.exec', bash('systemctl reload apache2'), 'serverReboot', undefined],
  ['suspend-user → userSuspend', 'shell.exec', bash('v-globex-suspend-user user123 phishing'), 'userSuspend', true],
  ['prod build → prodBuild', 'shell.exec', bash('cd /home/runcloud/webapps/app-atomic/live && npm run build'), 'prodBuild', true],
  ['dev build (no prod path) is not prodBuild', 'shell.exec', bash('npm run build'), 'prodBuild', undefined],
  ['stripe refund (any scope, shell)', 'shell.exec', bash('./iwp stripe-refund ch_123 --amount=50'), 'stripeRefund', true],
  ['stripe refund (any scope, connector)', 'connector.call', conn('mcp__x__STRIPE_REFUND', { amount: 5 }), 'stripeRefund', true],
  ['freescout reply → freescoutSend', 'shell.exec', bash('php freescout-manager.php reply 42 --text=hi'), 'freescoutSend', true],
  ['freescout note is NOT a send', 'shell.exec', bash('php freescout-manager.php note 42 --text=hi'), 'freescoutSend', undefined],
  ['shell-scoped pattern ignores connector calls', 'connector.call', conn('mcp__x__reboot_thing'), 'serverReboot', undefined],
  ['file.write is never matched by custom patterns', 'file.write', { tool: 'Write', input: { file_path: '/tmp/x', content: 'reboot the server' } }, 'serverReboot', undefined],
  ['bad regex is ignored, never throws', 'shell.exec', bash('anything'), 'oops', undefined, [{ pattern: '(', fact: 'oops', scope: 'shell' }]],
  // Reading, searching for or listing the action is not doing it (74 owner approvals in 30 days on live globex).
  ...[
    'sed -n 1,120p bin/v-globex-suspend-user', 'ls bin | grep -i v-globex-suspend-user | head',
    'f=$(ls */v-globex-suspend-user | head -1); echo "f=$f"; [ -n "$f" ] && grep -v "^#" "$f"',
    'for s in v-globex-suspend-user v-other; do wc -l bin/$s; done', 'git log --oneline -- bin/v-globex-suspend-user',
    "ssh root@h 'grep -c x /opt/bin/v-globex-suspend-user' 2>/dev/null", 'make test # covers v-globex-suspend-user',
    'S="ssh -n root@h"; $S "cat /opt/bin/v-globex-suspend-user"', 'find . -name v-globex-suspend-user | xargs grep -l x',
  ].map((c) => [`read only: ${c.slice(0, 60)}`, 'shell.exec', bash(c), 'userSuspend', undefined]),
  ['shell heredoc that only reads', 'shell.exec', bash('ssh root@h bash -s <<EOF\nuptime\nlast -x reboot | head -3\nEOF'), 'serverReboot', undefined],
  ['shell heredoc that reboots', 'shell.exec', bash('ssh root@h bash -s <<EOF\nuptime\nreboot\nEOF'), 'serverReboot', true],
  ['last -x reboot reads the boot log', 'shell.exec', bash('last -x reboot | head -3'), 'serverReboot', undefined],
  // Every way of actually running it still counts, whatever reads sit beside it.
  ...[
    'ssh root@h "/opt/bin/v-globex-suspend-user bob; echo rc=$?" 2>&1 | grep -v known', 'echo hi; v-globex-suspend-user bob',
    'ssh root@h "echo hi; v-globex-suspend-user bob"', 'B=/opt/bin; $B/v-globex-suspend-user bob | tail -1',
    'c=v-globex-suspend-user; $c bob', 'f=$(ls /opt/bin/v-globex-suspend-user); $f bob', 'f=$(ls /opt/bin/v-globex-suspend-user); sudo "$f" bob',
    'echo v-globex-suspend-user bob | sh', 'echo v-globex-suspend-user bob | ssh root@h', 'ls bin/v-globex-suspend-user | xargs -I{} {} bob',
    'eval "$(echo v-globex-suspend-user bob)"', 'ls bin/v-globex-suspend-user | while read f; do $f bob; done',
    'for u in a b; do ssh root@h "v-globex-suspend-user $u"; done', 'bash <<EOF\nv-globex-suspend-user bob\nEOF',
    'cat x || v-globex-suspend-user bob', 'x=$(v-globex-suspend-user bob)', 'echo "$(v-globex-suspend-user bob)"',
    'if true; then v-globex-suspend-user bob; fi', 'find . -name x -exec v-globex-suspend-user bob \\;', '(v-globex-suspend-user bob)',
    'grep x f && timeout 5 ssh h \'v-globex-suspend-user bob\'', 'cat <(v-globex-suspend-user bob)', 'echo `v-globex-suspend-user bob`',
  ].map((c) => [`runs it: ${c.slice(0, 60).replace(/\n/g, '⏎')}`, 'shell.exec', bash(c), 'userSuspend', true]),
  // The built-in check had the same blind spot: an `echo` inside a remote command hid the rest of it.
  ['remote rm beside an echo', 'shell.exec', bash('ssh root@h "rm -rf /data; echo done"'), 'destructive', true],
  ['remote drop beside an echo', 'shell.exec', bash('ssh h \'mysql -e "drop database x"; echo done\''), 'destructive', true],
  ['remote rm from a variable, beside an echo', 'shell.exec', bash('C="rm -rf /data; echo done"; ssh h "$C"'), 'destructive', true],
  ['an rm inside python source', 'shell.exec', bash('python3 - <<\'EOF\'\nend=\'rm -rf "$W/tt"; echo END\'\nopen("x","w").write(end)\nEOF'), 'destructive', false],
  ['a delete sed writes into a script that then runs', 'shell.exec', bash('sed -i "s/a/sql(\\"delete from domains\\");a/" x.cjs && node x.cjs; grep -c x a'), 'destructive', true],
  ['remote grep for a delete', 'shell.exec', bash('ssh h "echo hi; grep -rn \'rm -rf /\' /opt"'), 'destructive', false],
  ['local grep for a delete', 'shell.exec', bash('grep -rn "delete from" src; echo done'), 'destructive', false],
  ['no patterns → no custom facts', 'shell.exec', bash('reboot'), 'serverReboot', undefined, []],
];

let pass = 0;
const fails = [];
for (const [name, cap, args, fact, expect, override] of cases) {
  const f = enrichArgs(cap, args, [], undefined, override ?? patterns);
  const got = f[fact];
  if (got === expect) pass++;
  else fails.push(`  ✗ ${name}: ${fact}=${JSON.stringify(got)} (expected ${JSON.stringify(expect)})`);
}
// built-in facts still work alongside custom patterns
const both = enrichArgs('shell.exec', bash('rm -rf /data'), [], undefined, patterns);
if (both.destructive !== true) fails.push('  ✗ built-in destructive fact regressed with patterns present');
else pass++;

console.log(`${pass}/${cases.length + 1} enrich-pattern checks passed`);
if (fails.length) { console.log(fails.join('\n')); process.exit(1); }
process.exit(0);
