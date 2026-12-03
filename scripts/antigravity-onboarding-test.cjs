#!/usr/bin/env node
// antigravity-launch.sh and agy's one-time first-run setup (colour scheme + a PRE-TICKED Google data-sharing
// consent). An unattended run must refuse with the fix instead of parking on that screen forever, and the
// launcher must NOT skip the screen by writing agy's onboarding file itself (the consent is an account
// setting a human should choose). Once the box has done setup, an unattended run starts.
const { spawnSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const ROOT = path.resolve(__dirname, '..');
const LAUNCH = path.join(ROOT, 'terminal/antigravity-launch.sh');
let fails = 0;
const ok = (c, m) => { if (c) console.log('  ✓ ' + m); else { fails++; console.log('  ✗ ' + m); } };

const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aos-agy-onb-')));
try {
  const bin = path.join(HOME, 'bin'); fs.mkdirSync(bin);
  // A fake agy: records that it was started, then exits.
  fs.writeFileSync(path.join(bin, 'agy'), `#!/bin/sh\necho started > "${HOME}/agy-ran"\nexit 0\n`, { mode: 0o755 });
  const agyDir = path.join(HOME, '.gemini/antigravity-cli');
  fs.mkdirSync(agyDir, { recursive: true });
  fs.writeFileSync(path.join(agyDir, 'antigravity-oauth-token'), '{"t":1}', { mode: 0o600 });
  const agentDir = path.join(HOME, 'data/agents/demo'); fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'CLAUDE.md'), '# demo\nBe brief.');
  // A Company context past agy's 24000-byte per-file cap, with a marker at the very END (the part that was lost).
  const companyFile = path.join(HOME, 'company.md');
  fs.writeFileSync(companyFile, '# Company\n' + Array.from({ length: 900 }, (_, i) => `- fact ${i}: ${'x'.repeat(40)}`).join('\n') + '\nTAIL-MARKER-42');
  const run = () => spawnSync('bash', [LAUNCH], {
    encoding: 'utf8', timeout: 30000,
    env: { PATH: `${bin}:${process.env.PATH}`, HOME, TERM: 'dumb', AGENT: 'demo', AGENT_DIR: agentDir, SESSION: 'ses_t', TASK: 'hi',
      UNATTENDED: '1', AOS_REAL_AGY_DIR: agyDir, COMPANY_FILE: companyFile, AOS_GATE_URL: 'http://127.0.0.1:9', AOS_URL: 'http://127.0.0.1:9', AOS_SECRET: 's', HOOK: '/bin/true', AOS_NO_TTYD: '1' },
  });

  console.log('setup not done on this box → unattended refuses');
  let r = run();
  ok(r.status === 1, `exits 1 (got ${r.status})`);
  ok(/one-time setup has not been done/.test(r.stdout), 'says the one-time setup is the cause');
  ok(/pre-ticked/i.test(r.stdout), 'names the pre-ticked data-sharing box');
  ok(!fs.existsSync(path.join(HOME, 'agy-ran')), 'never starts agy');
  ok(!fs.existsSync(path.join(agyDir, 'cache/onboarding.json')), 'does NOT write onboarding.json itself (no silent consent)');

  console.log('setup done → unattended starts');
  fs.mkdirSync(path.join(agyDir, 'cache'), { recursive: true });
  fs.writeFileSync(path.join(agyDir, 'cache/onboarding.json'), JSON.stringify({ consumerOnboardingComplete: true, onboardingComplete: true }, null, 2));
  r = run();
  ok(fs.existsSync(path.join(HOME, 'agy-ran')), 'agy starts');
  const agents = fs.readFileSync(path.join(agentDir, 'AGENTS.md'), 'utf8');
  ok(agents.includes('Be brief.'), 'AGENTS.md carries the persona');
  ok(/call_mcp_tool/.test(agents) && /agentos__report/.test(agents), 'AGENTS.md tells the agent its tools sit behind call_mcp_tool');
  ok(agents.indexOf('call_mcp_tool') < agents.indexOf('Be brief.'), 'the tools note comes BEFORE the persona (agy truncates AGENTS.md at 24000 bytes)');
  ok(agents.includes('.gemini/antigravity-cli/mcp/agentric/'), 'names where the tool schemas are');
  ok(Buffer.byteLength(agents) <= 24000, `AGENTS.md stays under agy's 24000-byte cap (${Buffer.byteLength(agents)})`);
  ok(!agents.includes('TAIL-MARKER-42'), 'Company context is not in AGENTS.md');
  const rulesDir = path.join(agentDir, '.agents/rules');
  const rules = fs.readdirSync(rulesDir).filter((f) => /^agentric-2-company-\d+\.md$/.test(f)).sort();
  ok(rules.length >= 2, `Company context split into ${rules.length} always_on rules`);
  const bodies = rules.map((f) => fs.readFileSync(path.join(rulesDir, f), 'utf8'));
  ok(bodies.every((b) => b.startsWith('---\ntrigger: always_on\n') && Buffer.byteLength(b) <= 24000), 'each rule has always_on frontmatter and fits the cap');
  ok(bodies.join('').includes('TAIL-MARKER-42') && bodies.join('').includes('fact 0:'), 'nothing is lost: the head and the tail both land in rules');
  fs.writeFileSync(path.join(rulesDir, 'agentric-2-company-99.md'), 'stale'); fs.writeFileSync(path.join(rulesDir, 'mine.md'), 'hand-written');
  run();
  ok(!fs.existsSync(path.join(rulesDir, 'agentric-2-company-99.md')), 'a stale generated rule is removed on the next launch');
  ok(fs.existsSync(path.join(rulesDir, 'mine.md')), 'a hand-written rule is left alone');
} finally { fs.rmSync(HOME, { recursive: true, force: true }); }
if (fails) { console.log(`antigravity-onboarding-test: ${fails} FAILED`); process.exit(1); }
console.log('antigravity-onboarding-test: ok');
