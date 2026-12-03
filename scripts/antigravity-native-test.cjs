#!/usr/bin/env node
/**
 * Antigravity gets the same skills + fleet sub-agents a Claude agent gets, in agy's own layout:
 *   - skills → `.agents/skills/<name>/SKILL.md` (where agy discovers them) AND `.aos/skills/<name>/`
 *     (the copy the agent's shell may run scripts from — the gate refuses commands naming `.agents/`);
 *   - teammates → `.agents/agents/<id>.md` with agy frontmatter (tools in agy's vocabulary, model inherit),
 *     never Claude's `Read, Bash, mcp__…` tool names, which would HANG the sub-agent;
 *   - nothing Claude-only (`.claude/skills`, `/handoff` command) is written for it, and a Claude agent is
 *     unchanged.
 *   npm run build && node scripts/antigravity-native-test.cjs
 */
const fs = require('fs'), os = require('os'), path = require('path');
const ROOT = path.resolve(__dirname, '..');
const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aos-agy-native-test-')));
process.env.AGENT_OS_HOME = HOME;
process.env.AOS_NO_TTYD = '1';
process.on('exit', () => fs.rmSync(HOME, { recursive: true, force: true }));
const { loadAgentOS } = require(path.join(ROOT, 'dist/kernel.js'));
const { TerminalManager } = require(path.join(ROOT, 'dist/terminal.js'));
const { renderSubagentMd, AGY_SUBAGENT_TOOLS } = require(path.join(ROOT, 'dist/edge/subagents.js'));

let fails = 0;
const ok = (c, m) => { if (c) console.log('  ✓ ' + m); else { fails++; console.log('  ✗ ' + m); } };

const aos = loadAgentOS();
const tm = new TerminalManager(aos, 'http://127.0.0.1:0', path.join(HOME, 'tmux.sock'));
// A skill with a script, in the workspace library.
const lib = aos.paths.skills || path.join(HOME, 'skills');
fs.mkdirSync(path.join(lib, 'pdf', 'scripts'), { recursive: true });
fs.writeFileSync(path.join(lib, 'pdf', 'SKILL.md'), '---\nname: pdf\ndescription: Work with PDFs.\n---\nRun scripts/check.py\n');
fs.writeFileSync(path.join(lib, 'pdf', 'scripts', 'check.py'), 'print("ok")\n');
// Agents: an Antigravity parent, a Claude parent, and a teammate.
const mk = (id, runtime, md) => {
  const dir = path.join(HOME, 'agents', id); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), md);
  aos.registerAgent({ id, description: `${id}: does ${id} things`, dir, runtime, model: runtime === 'claude-code' ? 'opus' : undefined });
  return dir;
};
const agyDir = mk('agy-parent', 'antigravity', '# agy parent');
const claudeDir = mk('claude-parent', 'claude-code', '# claude parent');
mk('reviewer', 'claude-code', '# Reviewer\nReview carefully.');

console.log('skills');
tm['materializeSkills']('s1', 'agy-parent', agyDir, 'antigravity');
ok(fs.existsSync(path.join(agyDir, '.agents/skills/pdf/SKILL.md')), 'Antigravity: skill in .agents/skills (agy discovery)');
ok(fs.existsSync(path.join(agyDir, '.aos/skills/pdf/scripts/check.py')), 'Antigravity: runnable copy in .aos/skills');
ok(!fs.existsSync(path.join(agyDir, '.claude/skills')), 'Antigravity: no .claude/skills');
tm['materializeSkills']('s2', 'claude-parent', claudeDir, 'claude-code');
ok(fs.existsSync(path.join(claudeDir, '.claude/skills/pdf/SKILL.md')), 'Claude: unchanged (.claude/skills)');
ok(!fs.existsSync(path.join(claudeDir, '.aos')) && !fs.existsSync(path.join(claudeDir, '.agents')), 'Claude: no .aos / .agents');

console.log('sub-agents');
tm['materializeSubagents']('s1', 'agy-parent', aos.agents.get('agy-parent'), 'antigravity');
const f = path.join(agyDir, '.agents/agents/reviewer.md');
ok(fs.existsSync(f), 'Antigravity: teammate written to .agents/agents');
const md = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
ok(md.includes(`tools: [${AGY_SUBAGENT_TOOLS.join(', ')}]`), 'agy tool vocabulary');
ok(!/\bRead\b|mcp__/.test(md.split('---')[1] || ''), 'no Claude tool names in the frontmatter (an unknown name hangs the sub-agent)');
ok(/model: inherit/.test(md) && !/model: opus/.test(md), 'model inherit, never a claude alias');
ok(/mainAgent: false/.test(md) && /subagent: true/.test(md), 'worker-only (subagent, not a primary agent)');
ok(md.includes('Review carefully.'), 'teammate persona embedded');
ok(!fs.existsSync(path.join(agyDir, '.agents/agents/agy-parent.md')), 'never itself');
tm['materializeSubagents']('s2', 'claude-parent', aos.agents.get('claude-parent'), 'claude-code');
const cmd = fs.readFileSync(path.join(claudeDir, '.claude/agents/reviewer.md'), 'utf8');
ok(/tools: Read, Glob/.test(cmd) && /model: opus/.test(cmd), 'Claude: unchanged frontmatter');
ok(renderSubagentMd(aos.agents.get('reviewer'), ['Read']).includes('tools: Read'), 'renderSubagentMd defaults to the Claude shape');


if (fails) { console.log(`antigravity-native-test: ${fails} FAILED`); process.exit(1); }
console.log('antigravity-native-test: ok');
process.exit(0);
