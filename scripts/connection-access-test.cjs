#!/usr/bin/env node
/* The Connections page must file each connection under who can really use it, exactly once.
 * It used to group by where a connection was stored, so shared apps sat under "only load in sessions
 * you start" and claimed ones under "shared by every agent". Transpiled here, so no web install is needed. */
const assert = require('assert'); const fs = require('fs'); const path = require('path');
const ts = require('typescript');
const src = fs.readFileSync(path.resolve(__dirname, '../web/src/lib/connection-access.ts'), 'utf8');
const mod = { exports: {} };
new Function('module', 'exports', ts.transpileModule(src, { compilerOptions: { module: 'commonjs', target: 'es2022' } }).outputText)(mod, mod.exports);
const { appName, buildConnections, groupByAudience, audienceLabel, ownerLabel, matchesSearch, accountPhrase, audienceWarning } = mod.exports;

const test = (name, fn) => { fn(); console.log(`  ✓ ${name}`); };
const alex = { id: 'm1', email: 'alex@example.com', name: 'Alex', role: 'owner' };
const sam = { id: 'm2', email: 'sam@example.com', name: 'Sam', role: 'member' };
const app = (id, over = {}) => ({ id, toolkit: 'gmail', status: 'ACTIVE', name: 'gmail_blue-fox', userId: '', createdAt: '', ...over });
const server = (id, over = {}) => ({ id, type: 'custom', label: id, transport: 'stdio', command: 'npx', args: ['-y', 'x'], url: '', enabled: true, scope: 'personal', shared: false, envKeys: [], headerKeys: [], ...over });
const host = (id, over = {}) => ({ id, name: id, match: 'db.internal', protocol: 'ssh', credential: '', posture: 'ask', enabled: true, scope: 'org', shared: false, proposed: false, ...over });
const build = (over = {}) => buildConnections({ me: alex, connectors: [], hosts: [], conns: null, members: [alex, sam], ...over });
const conns = (over) => ({ keySet: true, company: [], mine: [], teamShared: [], me: alex.email, ...over });
const one = (items, id) => { const m = items.filter((i) => i.id === id); assert.strictEqual(m.length, 1, `${id} listed ${m.length} times`); return m[0]; };

test('my shared app is available to everyone, on my account', () => {
  const i = one(build({ conns: conns({ mine: [app('a', { shared: true })] }) }), 'a');
  assert.strictEqual(audienceLabel(i.audience), 'Everyone');
  assert.strictEqual(ownerLabel(i.owner), 'Your account');
});
test('my shared MCP server is listed once', () => {
  assert.strictEqual(one(build({ connectors: [server('s', { ownerMemberId: 'm1', shared: true })] }), 's').audience.kind, 'everyone');
});
test('a claimed company app belongs to its claimant only', () => {
  const c = conns({ company: [app('mine', { claimedBy: 'Alex', claimedByMember: 'm1' }), app('hers', { claimedBy: 'Sam', claimedByMember: 'm2' })] });
  const items = build({ conns: c });
  assert.strictEqual(audienceLabel(one(items, 'mine').audience), 'Only you');
  assert.strictEqual(audienceLabel(one(items, 'hers').audience), 'Only Sam');
  assert.deepStrictEqual(groupByAudience(items).map((g) => [audienceLabel(g.audience), g.items.length]), [['Everyone', 0], ['Only you', 1], ['Only Sam', 1]]);
});
test('only an admin can narrow a company app; nobody can narrow an org server', () => {
  const c = conns({ company: [app('a', { account: 'SAM@example.com' })] });
  const asAdmin = one(build({ conns: c }), 'a');
  assert.strictEqual(asAdmin.canChangeAudience, true);
  assert.strictEqual(audienceLabel(asAdmin.narrowsTo), 'Only Sam');
  assert.strictEqual(one(build({ me: sam, conns: c }), 'a').canChangeAudience, false);
  assert.strictEqual(one(build({ connectors: [server('o', { scope: 'org' })] }), 'o').canChangeAudience, false);
});
test('a teammate’s share names them, and only an admin can revoke it', () => {
  const c = conns({ teamShared: [{ id: 't', toolkit: 'gmail', status: 'REVOKED', name: '', ownerEmail: sam.email, ownerMemberId: 'm2' }] });
  const i = one(build({ conns: c }), 't');
  assert.strictEqual(ownerLabel(i.owner), 'Sam’s account');
  assert.strictEqual(i.canChangeAudience, true);
  assert.strictEqual(i.canManage, false);
  assert.strictEqual(one(build({ me: { ...alex, role: 'member' }, conns: c }), 't').canChangeAudience, false);
});
test('an expired app can be taken back but not newly shared', () => {
  const items = build({ conns: conns({ mine: [app('shared', { status: 'EXPIRED', shared: true }), app('own', { status: 'EXPIRED' })] }) });
  assert.strictEqual(one(items, 'shared').canChangeAudience, true);
  assert.strictEqual(one(items, 'own').canChangeAudience, false);
});
test('a teammate’s private server and proposed hosts are not listed', () => {
  assert.strictEqual(build({ connectors: [server('p', { ownerMemberId: 'm2' })], hosts: [host('h', { proposed: true })] }).length, 0);
});
test('two accounts of one app stay distinguishable', () => {
  const items = build({ conns: conns({ mine: [app('a'), app('b', { name: 'gmail_red-owl' })] }) });
  assert.deepStrictEqual(items.map((i) => i.kind), ['App via Composio · blue-fox', 'App via Composio · red-owl']);
});
test('opening someone’s claimed account to everyone is confirmed, and names the account', () => {
  const i = one(build({ conns: conns({ company: [app('c', { claimedBy: 'Sam', claimedByMember: 'm2', account: sam.email })] }) }), 'c');
  assert.match(audienceWarning(i, true), /act as Sam \(sam@example\.com\)/);
  assert.strictEqual(audienceWarning(one(build({ connectors: [server('s', { ownerMemberId: 'm1' })] }), 's'), true), '');
});
test('taking back a teammate’s share warns that it leaves the page; your own does not', () => {
  const items = build({
    conns: conns({ mine: [app('m', { shared: true })], teamShared: [{ id: 't', toolkit: 'gmail', status: 'ACTIVE', name: '', ownerEmail: sam.email, ownerMemberId: 'm2' }] }),
    connectors: [server('s', { ownerMemberId: 'm2', shared: true })], hosts: [host('h', { scope: 'personal', ownerMemberId: 'm2', shared: true })],
  });
  for (const id of ['t', 's', 'h']) assert.match(audienceWarning(one(items, id), false), /Only Sam can share it again/);
  assert.strictEqual(audienceWarning(one(items, 'm'), false), '');
});
test('an unclaimed company app says which account agents act as; a host says nothing', () => {
  assert.strictEqual(accountPhrase(one(build({ conns: conns({ company: [app('c', { account: sam.email })] }) }), 'c')), sam.email);
  assert.strictEqual(accountPhrase(one(build({ hosts: [host('h')] }), 'h')), '');
});
test('app names read as names, and search ignores case', () => {
  assert.strictEqual(appName('google_search_console'), 'Google Search Console');
  assert.strictEqual(appName('clickup_mcp'), 'ClickUp MCP');
  assert.ok(matchesSearch(' GMAIL ', 'Gmail'));
  assert.ok(!matchesSearch('jira', 'Gmail'));
});
console.log('connection-access: all passed');
