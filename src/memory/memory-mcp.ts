/**
 * Agentric memory — a tiny stdio MCP server the OS injects into every claude-code session.
 *
 * It exposes the OS-owned tools to the agent — `recall`/`remember` (memory), `ask_human`/`report` (operator),
 * and `list_capabilities`/`policy_check` (policy preview) — and implements them by calling back into
 * agent-os over loopback (the session-scoped /api/* routes), tagged with this session's id. So the
 * backend (sqlite / automem) stays swappable server-side,
 * the per-agent namespace is enforced by the server (not trusted from the agent), and the agent
 * gets durable memory with zero bespoke code — exactly how connectors deliver other MCP tools.
 *
 * Zero-dependency: speaks JSON-RPC 2.0 over newline-delimited stdio by hand (Node's MCP stdio
 * transport), and uses the global `fetch`. Spawned by claude with AOS_URL/SESSION/AGENT in env.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { kbOutline, kbSection } from '../state/kb-edit';

const AOS_URL = (process.env.AOS_URL || 'http://127.0.0.1:3010').replace(/\/$/, '');
// The base for absolute console deep-links agents hand to a human. Prefer AOS_PUBLIC_URL — the tenant's
// REAL external origin (its Tailscale/FQDN, from AGENT_OS_PUBLIC_URL/config publicUrl via consoleOrigin,
// exported by the launcher). AOS_URL is the LOOPBACK base (http://127.0.0.1:<port>) the tools call the
// API on; correct for requests, but NOT a URL a human can open — quoting it gives out `127.0.0.1:<port>`
// links. Fall back to AOS_URL only when no public origin is configured (dev/demo). Absolute links are
// clickable in the browser terminal (xterm WebLinks) and autolink in the console's markdown/inbox
// renderers. Mirrors the web app's hash routes (#/kb/<section>/<slug>, etc.).
const PUBLIC_URL = (process.env.AOS_PUBLIC_URL || AOS_URL).replace(/\/$/, '');
const consoleLink = (route: string, detail?: string): string =>
  `${PUBLIC_URL}/#/${route}${detail ? '/' + detail.split('/').map(encodeURIComponent).join('/') : ''}`;
const kbLink = (section: string, slug: string): string => consoleLink('kb', `${section}/${slug}`);
const SESSION = process.env.SESSION || '';
const AGENT = process.env.AGENT || '';
// Per-session bearer (0d): the server requires this on the session-scoped loopback routes, so this
// MCP server can only act as ITS session. Injected into this process's env by the launcher.
const SECRET = process.env.AOS_SECRET || '';
// Tenant id (multi-tenant): the server routes these loopback calls to THIS tenant's runtime via the
// `x-aos-tenant` header (loopback has no Host subdomain). Empty → the server falls back to default.
const TENANT = process.env.AOS_TENANT || '';
// UNATTENDED marks an automation/cron/task run — nobody at the terminal (it's an attachable TUI the
// server tears down at turn-end). A blocking `ask` therefore parks after a short window instead of
// hanging ~1h (#138). (Renamed from HEADLESS when unattended runs stopped being `claude -p`.)
const UNATTENDED = process.env.UNATTENDED === '1';
const UNATTENDED_ASK_WAIT_S = Number(process.env.AOS_UNATTENDED_ASK_WAIT_S) || 120;
// How long a delegating agent blocks in `task_wait` for a handed-off task to reach a terminal state. A
// delegated task can legitimately run many minutes, so this is far longer than the ask window — but still
// bounded, so a stuck child can't strand the caller forever (on timeout the tool returns "still running,
// check back", not a hang). Interactive callers wait longer (a human can steer); headless park at this.
const TASK_WAIT_S = Number(process.env.AOS_TASK_WAIT_S) || 900;
/**
 * Which tool the in-flight loopback call belongs to. Tool calls run CONCURRENTLY (each stdin line is
 * dispatched without awaiting the last), so a module-level "current tool" variable would mislabel
 * interleaved calls; an AsyncLocalStorage keeps the name bound to its own async chain.
 */
const toolContext = new AsyncLocalStorage<{ tool: string; seq: number }>();

/** Headers for a loopback agent call: the session bearer + tenant route, plus any extras (e.g. JSON). */
function H(extra: Record<string, string> = {}): Record<string, string> {
  // `x-aos-tool` and `x-aos-agent` are TELEMETRY only — the server buckets per-tool latency by the
  // first (request-metrics.ts) and counts per-agent tool usage by the pair (tool-usage.ts). Neither
  // grants anything. Authority stays with the session secret above.
  //
  // `x-aos-tool-seq` counts this request's position WITHIN its tool call, and exists because the two
  // consumers want different things from the same header. Latency wants every request (a poll that
  // stalls is a stall); usage wants one count per tool call, because a tool call is what the model
  // actually decided to do. They diverge badly: `task_wait` polls /api/tasks/wait every 3s inside ONE
  // call, and `task_create({wait:true})` runs that same loop under its OWN label — so the first read of
  // this data (2026-09-04) showed `task_wait: 4212` and `task_create: 1848` on a tenant that had created
  // 311 tasks. ~83% of the second number was poll spill. The counts led the table for a reason that had
  // nothing to do with agent behaviour. Only seq 1 is counted; the header still rides on every request
  // so per-tool latency and the blocking-tool exemption are unchanged.
  const ctx = toolContext.getStore();
  const seq = ctx ? ++ctx.seq : 0;
  return {
    'x-aos-secret': SECRET,
    ...(TENANT ? { 'x-aos-tenant': TENANT } : {}),
    ...(AGENT ? { 'x-aos-agent': AGENT } : {}),
    ...(ctx ? { 'x-aos-tool': ctx.tool, 'x-aos-tool-seq': String(seq) } : {}),
    ...extra,
  };
}

interface JsonRpc {
  jsonrpc: '2.0';
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

// Native Slack reply tool — only offered for Slack-triggered sessions (SLACK_REPLY=1), which have a
// channel/thread bound server-side. The agent supplies only `text`; the server resolves where to post.
const SLACK_REPLY = process.env.SLACK_REPLY === '1';

const SLACK_REPLY_TOOL = {
  name: 'slack_reply',
  description:
    'Reply in the Slack thread that triggered this session. Posts your message back to the exact ' +
    'channel + thread the user wrote from — you do NOT pass a channel id. Call this when you have your ' +
    'answer (you can call it more than once for progress updates). This is the way to talk back to Slack.',
  inputSchema: {
    type: 'object',
    properties: { text: { type: 'string', description: 'The message to post (Slack mrkdwn supported).' } },
    required: ['text'],
  },
};

// Native Discord reply tool — the exact analogue of slack_reply, offered only for Discord-triggered
// sessions (DISCORD_REPLY=1), which have a channel/message bound server-side.
const DISCORD_REPLY = process.env.DISCORD_REPLY === '1';

const DISCORD_REPLY_TOOL = {
  name: 'discord_reply',
  description:
    'Reply in the Discord channel that triggered this session. Posts your message back as a reply to ' +
    'the exact message the user wrote — you do NOT pass a channel id. Call this when you have your ' +
    'answer (you can call it more than once for progress updates). This is the way to talk back to Discord.',
  inputSchema: {
    type: 'object',
    properties: { text: { type: 'string', description: 'The message to post (Discord markdown supported).' } },
    required: ['text'],
  },
};

// Chat reaction tools — offered alongside the reply tool (same bound thread). They mark the message
// that STARTED the conversation, so the channel can see 👀 / ⏳ / ✅ at a glance without opening the
// thread. The server resolves the message from the binding; the agent names only the emoji.
const REACT_PROPS = {
  emoji: { type: 'string', description: 'The emoji. A name ("white_check_mark", "eyes", "hourglass_flowing_sand", "x", "warning") or the character itself ("✅", "👀"). Aliases: "check"/"done" = ✅, "working" = ⏳.' },
  remove: { type: 'boolean', description: 'true = take this reaction OFF instead of adding it (e.g. remove "eyes" when you add "white_check_mark").' },
};
const REACT_HOW =
  'A good pattern: "eyes" when you start, "white_check_mark" when you are done (and remove "eyes"), ' +
  '"x" or "warning" if you could not finish. A reaction is a status marker, not a reply — still post ' +
  'your actual answer with the reply tool. Safe to repeat: adding an existing reaction or removing a ' +
  'missing one is a no-op.';

const SLACK_REACT_TOOL = {
  name: 'slack_react',
  description:
    'Add (or remove) an emoji reaction on the Slack message that started this thread — the original ' +
    'message that triggered you. You do NOT pass a channel or message id. ' + REACT_HOW,
  inputSchema: { type: 'object', properties: REACT_PROPS, required: ['emoji'] },
};

const DISCORD_REACT_TOOL = {
  name: 'discord_react',
  description:
    'Add (or remove) an emoji reaction on the Discord message that started this conversation — the ' +
    'original message that triggered you. You do NOT pass a channel or message id. ' + REACT_HOW,
  inputSchema: { type: 'object', properties: REACT_PROPS, required: ['emoji'] },
};

// Native Telegram reply tool — the exact analogue of discord_reply, offered only for Telegram-triggered
// sessions (TELEGRAM_REPLY=1), which have a chat bound server-side.
const TELEGRAM_REPLY = process.env.TELEGRAM_REPLY === '1';

const TELEGRAM_REPLY_TOOL = {
  name: 'telegram_reply',
  description:
    'Reply in the Telegram chat that triggered this session. Posts your message back as a reply to the ' +
    'exact message the user wrote — you do NOT pass a chat id. Call this when you have your answer (you ' +
    'can call it more than once for progress updates). This is the way to talk back to Telegram. Plain ' +
    'text only (no markdown).',
  inputSchema: {
    type: 'object',
    properties: { text: { type: 'string', description: 'The message to post (plain text).' } },
    required: ['text'],
  },
};

// Native ClickUp reply tool — the analogue of slack_reply, offered only for ClickUp-triggered sessions
// (CLICKUP_REPLY=1), which have a task bound server-side (clickup_threads).
const CLICKUP_REPLY = process.env.CLICKUP_REPLY === '1';

const CLICKUP_REPLY_TOOL = {
  name: 'clickup_reply',
  description:
    'Reply on the ClickUp task that triggered this session. Posts your message back as a comment on the ' +
    'exact task the user commented on — you do NOT pass a task id. Call this when you have your answer ' +
    '(you can call it more than once for progress updates). ClickUp comments are plain text (no markdown).',
  inputSchema: {
    type: 'object',
    properties: { text: { type: 'string', description: 'The comment to post (plain text).' } },
    required: ['text'],
  },
};

// Answer tool — offered ONLY to an ask_agent delegate (ASK_ANSWER=1): a one-off session spawned because
// another agent asked this one a question. Calling it returns the answer to that caller and ends the run.
// The server resolves WHICH ask from this session, so the agent supplies only the answer.
const ASK_ANSWER = process.env.ASK_ANSWER === '1';

const ANSWER_TOOL = {
  name: 'answer',
  description:
    'Return your answer to the agent that asked you (this session was spawned by another agent via ' +
    'ask_agent, and it is BLOCKED waiting on you). Call this ONCE when you have the answer — it delivers ' +
    'your reply to the caller and ends this run. Put everything the caller needs in `answer`: they receive ' +
    'ONLY this text, not the rest of your work. If you cannot help, still call it with a short reason.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: { answer: { type: 'string', description: 'Your complete, self-contained answer to the calling agent.' } },
    required: ['answer'],
  },
};

// Retro tool — offered ONLY inside a nightly retro run (RETRO=1, a `retro:` session; docs/retro-plan.md).
// Files ONE finding about the agent itself. Nothing changes until a human approves it; the server checks
// the evidence against the retro's own pack and decides whether a human is needed, never the agent.
const RETRO = process.env.RETRO === '1';

const RETRO_PROPOSE_TOOL = {
  name: 'retro_propose',
  description:
    'File ONE finding from your retro: a change to your own CLAUDE.md that your recent runs show is needed ' +
    '(a missing or wrong instruction, a rule your evidence contradicts, redundant text to cut). It changes ' +
    'NOTHING: a human reviews each finding and applies or rejects it. Read your prompt with agent_get first ' +
    'and express the change as an anchored patch: claudeMdEdits (exact, unique oldString -> newString; an empty ' +
    'newString deletes) and/or claudeMdAppend. A full rewrite is refused. `evidence` must list session ids ' +
    'from your retro evidence that show the problem. At most 5 per retro; zero is a fine answer. To revise one ' +
    'of your OPEN (unreviewed) suggestions, pass `replaces` with its id: the new finding takes its place.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      title: { type: 'string', description: 'What changes, in a few words (≤120 chars). E.g. "Check the ticket status before drafting a reply".' },
      reason: { type: 'string', description: 'What went wrong (or what is redundant) in the cited runs, and how this change prevents it. Concrete: name the behaviour, not a virtue.' },
      evidence: { type: 'array', items: { type: 'string' }, description: 'Session ids (ses_…) from your retro evidence that show the problem.' },
      fixes: { type: 'array', items: { type: 'string' }, description: 'Of your evidence, only the session ids whose FAILURE or gate DENIAL this change prevents. If that comes back after approval, your next retro is told the fix did not hold. Omit for a prune or a clarification: it fixes no failure, so there is nothing to judge it by.' },
      placement: { type: 'string', description: 'Why this belongs in CLAUDE.md (re-read on EVERY run) rather than a skill, a KB page or a memory.' },
      action: { type: 'string', enum: ['claude_md.edit'], description: 'The kind of change. Only claude_md.edit is supported for now.' },
      claudeMdEdits: {
        type: 'array',
        items: { type: 'object', additionalProperties: false, properties: { oldString: { type: 'string' }, newString: { type: 'string' } }, required: ['oldString', 'newString'] },
        description: 'Anchored replacements in your current CLAUDE.md. oldString must occur exactly once.',
      },
      claudeMdAppend: { type: 'string', description: 'Text appended to the end of your CLAUDE.md (prefer an edit in the right section).' },
      baseHash: { type: 'string', description: 'The baseHash agent_get returned; the finding is refused if your prompt changed since.' },
      replaces: { type: 'string', description: 'The id (rfd_…) of one of your open suggestions that this finding revises. It may also cite that suggestion\'s evidence.' },
    },
    required: ['title', 'reason', 'evidence', 'placement'],
  },
};

const RETRO_BLOCK_TOOL = {
  name: 'retro_block',
  description:
    'File ONE blocker from your retro: something outside your own prompt and memory that cost you real runs and ' +
    'that only a person can fix (missing access or a credential, a connector or service that keeps failing, a ' +
    'policy refusal that keeps stopping legitimate work, an automation prompt / skill / page you cannot change that ' +
    'is wrong, something exposed that should not be, a decision nobody gave). It changes NOTHING: it goes on the ' +
    'Insights list for a person, priced by the server from the runs you cite. Not a blocker: anything you can fix ' +
    'yourself, a one-off, a run the runtime killed. Seen again? Pass `updates` with its id and today\'s runs instead ' +
    'of filing it twice (that also reopens one a person marked fixed). Never re-file one a person dismissed. At most 3 new per retro.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      title: { type: 'string', description: 'What is blocked, in a few words (≤120 chars). E.g. "No Stripe access for refund checks".' },
      kind: { type: 'string', enum: ['access', 'broken', 'guardrail', 'config', 'security', 'waiting', 'other'], description: 'access = missing login/permission/credential/connection; broken = a connector, tool, service or script keeps failing; guardrail = a policy refusal blocks legitimate work; config = an automation prompt, skill or page you cannot change is wrong; security = something exposed; waiting = stuck on a decision nobody gave.' },
      what: { type: 'string', description: 'What keeps happening in the cited runs, and what it costs (work not done, retries, a customer waiting).' },
      ask: { type: 'string', description: 'The ONE concrete thing a person should do, specific enough to act on without opening the runs.' },
      evidence: { type: 'array', items: { type: 'string' }, description: 'Session ids (ses_…) from your retro evidence where this held you back.' },
      updates: { type: 'string', description: 'The id (rbk_…) of one of your blockers that this is (seen again). Adds the runs; reopens it if a person marked it fixed.' },
    },
    required: ['title', 'kind', 'what', 'ask', 'evidence'],
  },
};

async function retroBlock(args: Record<string, unknown>): Promise<string> {
  const res = await fetch(AOS_URL + '/api/agent/retro/block', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, ...args }),
  });
  const d = (await res.json()) as { ok?: boolean; message?: string; error?: string };
  return d.ok ? (d.message ?? 'Filed.') : `Not filed: ${d.error ?? 'unknown error'}`;
}

const RETRO_WITHDRAW_TOOL = {
  name: 'retro_withdraw',
  description:
    'Withdraw one of your OPEN (not yet reviewed) retro suggestions, e.g. when today\'s evidence contradicts it ' +
    'or your prompt changed so it no longer applies, or one of your open blockers that is resolved now. It leaves ' +
    'the review list; your prompt is not touched.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      id: { type: 'string', description: 'The suggestion\'s id (rfd_…) or blocker\'s id (rbk_…), from your retro evidence.' },
      reason: { type: 'string', description: 'What makes it wrong or unnecessary now.' },
    },
    required: ['id', 'reason'],
  },
};

async function retroWithdraw(args: Record<string, unknown>): Promise<string> {
  const res = await fetch(AOS_URL + '/api/agent/retro/withdraw', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, ...args }),
  });
  const d = (await res.json()) as { ok?: boolean; message?: string; error?: string };
  return d.ok ? (d.message ?? 'Withdrawn.') : `Not withdrawn: ${d.error ?? 'unknown error'}`;
}

async function retroPropose(args: Record<string, unknown>): Promise<string> {
  const res = await fetch(AOS_URL + '/api/agent/retro/propose', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, ...args }),
  });
  const d = (await res.json()) as { ok?: boolean; message?: string; error?: string };
  return d.ok ? (d.message ?? 'Finding filed for human review.') : `Finding refused: ${d.error ?? 'unknown error'}`;
}

// Native proactive egress — offered to ANY session when the workspace has Slack/Discord configured
// (SLACK_EGRESS / DISCORD_EGRESS = '1'), not just chat-triggered ones. Unlike the reply tools these
// are NOT thread-bound: the agent names a channel or person, so it can message anyone / anywhere.
const SLACK_EGRESS = process.env.SLACK_EGRESS === '1';
const DISCORD_EGRESS = process.env.DISCORD_EGRESS === '1';
// IMAGE_GEN: '1' when a workspace image backend (OpenRouter/Atlas) is configured — exposes image_generate.
const IMAGE_GEN = process.env.IMAGE_GEN === '1';
// VIDEO_GEN: '1' when a video backend (fal/Atlas) is configured — exposes video_generate.
const VIDEO_GEN = process.env.VIDEO_GEN === '1';
// VIDEO_UNDERSTAND: '1' when Atlas is configured (its multimodal LLMs do video→text) — exposes video_understand.
const VIDEO_UNDERSTAND = process.env.VIDEO_UNDERSTAND === '1';
// GH_ORG_TOKEN: '1' when the company GitHub App spans SEVERAL orgs and this run is on the bot lane —
// exposes `github_token`. A bot token covers ONE installation, and while plain `git` now resolves the
// right one per repo (the session's credential helper), `gh` reads GH_TOKEN and ignores git credential
// helpers, so it stays stuck on the primary org. This tool is the way out for `gh`. Never offered on a
// run acting as a human who linked their own GitHub: their user token already spans every org they can
// reach, and handing them a bot token would re-author their work as the bot. See
// docs/github-multi-org-plan.md.
const GH_ORG_TOKEN = process.env.GH_ORG_TOKEN === '1';
const GH_ORGS = (process.env.AOS_GH_ORGS || '').split(',').map((o) => o.trim()).filter(Boolean);
const GH_PRIMARY_ORG = process.env.AOS_GH_ORG || '';

const GITHUB_TOKEN_TOOL = {
  name: 'github_token',
  description:
    'Get a GitHub token for a specific ORG when `gh` fails there with "not found" / 404. Your workspace ' +
    `App is installed on: ${GH_ORGS.join(', ')}${GH_PRIMARY_ORG ? ` — but the token in your environment covers **${GH_PRIMARY_ORG}** only` : ''}. ` +
    'Plain `git` (clone/fetch/push) already resolves the right credential per repository, so use `git` ' +
    'first and reach for this only for a `gh`-specific operation (`gh pr create`, `gh issue`, `gh api`) ' +
    'in another org. On success it returns a shell line to run — copy it EXACTLY (`export GH_TOKEN=…`) ' +
    'then retry your `gh` command; note this REPLACES your ambient token for the rest of the shell, so ' +
    'run it in a subshell or re-export the original if you go back to the primary org. The token is the ' +
    'workspace bot\'s, scoped to that one org; do not store or echo it anywhere.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      org: { type: 'string', description: 'The GitHub org/user login to get a token for — one of the orgs named above, spelled as GitHub spells it.' },
    },
    required: ['org'],
  },
};

const SLACK_SEND_TOOL = {
  name: 'slack_send',
  description:
    'Post a message to a Slack channel (any channel, not just the one that triggered you). Use this to ' +
    'proactively message a channel — announcements, summaries, alerts. For replying to the thread that ' +
    'triggered you, prefer slack_reply. The result names the thread_ts of what you posted: pass it back ' +
    'as thread_ts to post INSIDE that thread — which is how you answer someone who replied under a ' +
    'message you sent.',
  inputSchema: {
    type: 'object',
    properties: {
      channel: { type: 'string', description: 'Channel id (e.g. C0123ABCD) or name (e.g. "general" / "#general"). Names are resolved to ids; the bot auto-joins public channels it is not in.' },
      text: { type: 'string', description: 'The message to post (Slack mrkdwn supported).' },
      thread_ts: { type: 'string', description: 'Optional. Post as a reply inside this thread (the ts of its root message, e.g. "1795665112.303709") instead of as a new channel message.' },
    },
    required: ['channel', 'text'],
  },
};

const SLACK_DM_TOOL = {
  name: 'slack_dm',
  description:
    'Send a direct message to a person in Slack. Reach anyone in the workspace — teammate updates, ' +
    'nudges, one-to-one answers.',
  inputSchema: {
    type: 'object',
    properties: {
      to: { type: 'string', description: 'The recipient: a Slack user id (e.g. U0123ABCD) or their email address (resolved to their Slack account).' },
      text: { type: 'string', description: 'The message to send (Slack mrkdwn supported).' },
    },
    required: ['to', 'text'],
  },
};

const DISCORD_SEND_TOOL = {
  name: 'discord_send',
  description:
    'Post a message to a Discord channel (any channel, not just the one that triggered you). Use this to ' +
    'proactively message a channel — announcements, summaries, alerts. For replying to the message that ' +
    'triggered you, prefer discord_reply.',
  inputSchema: {
    type: 'object',
    properties: {
      channel: { type: 'string', description: 'The Discord channel id to post into.' },
      text: { type: 'string', description: 'The message to post (Discord markdown supported).' },
    },
    required: ['channel', 'text'],
  },
};

const DISCORD_DM_TOOL = {
  name: 'discord_dm',
  description:
    'Send a direct message to a person in Discord. Reach anyone in the workspace — teammate updates, ' +
    'nudges, one-to-one answers.',
  inputSchema: {
    type: 'object',
    properties: {
      to: { type: 'string', description: 'The recipient Discord user id.' },
      text: { type: 'string', description: 'The message to send (Discord markdown supported).' },
    },
    required: ['to', 'text'],
  },
};

const IMAGE_GENERATE_TOOL = {
  name: 'image_generate',
  description:
    'Generate image(s) from a text prompt. Use this whenever you need to CREATE an image — you cannot ' +
    'draw natively. Each image is saved to the Library (and an inbox card) and the tool ' +
    'returns the artifact id(s); reference those rather than expecting the raw bytes. The generation is ' +
    'governed (cost-metered + audited).',
  inputSchema: {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: 'What to draw — be specific about subject, style, composition, colours.' },
      model: { type: 'string', description: 'Optional model id (backend-specific). Omit to use the workspace default.' },
      size: { type: 'string', description: 'Optional dimensions, e.g. "1024x1024". Omit for the model default.' },
      n: { type: 'number', description: 'How many images to generate (1–4, default 1).' },
    },
    required: ['prompt'],
  },
};

const IMAGE_EDIT_TOOL = {
  name: 'image_edit',
  description:
    'Edit, upscale, or run a named preset on an EXISTING image. Use this to transform an image you already ' +
    'have — change its style/content ("make the sky purple", "add a hat"), upscale it, or remove its ' +
    'background — WITHOUT redrawing from scratch. The source `image` can be a Library artifact id (e.g. from a ' +
    'prior image_generate), a file path in your working folder (a file you wrote OR one uploaded into the ' +
    'session), or an http(s) image URL. The result is saved as a NEW image in the Library (the source is never ' +
    'changed) and the tool returns the new artifact id. Pass `prompt` to describe an edit, `scale` (2 or 4) to ' +
    'upscale, OR `operation` for a named preset ("remove-background" → a transparent PNG cutout). Governed ' +
    '(cost-metered + audited). Requires an Atlas Cloud key.',
  inputSchema: {
    type: 'object',
    properties: {
      image: { type: 'string', description: 'The image to edit: a Library artifact id, a file path in your working folder (written or uploaded), or an http(s) image URL.' },
      prompt: { type: 'string', description: 'How to change the image (e.g. "turn it into a watercolor painting"). Required unless upscaling or using an `operation` preset.' },
      scale: { type: 'number', description: 'Upscale factor (2 or 4). When set, upscales the image and `prompt` is ignored.' },
      operation: { type: 'string', enum: ['remove-background'], description: 'A named preset. "remove-background" removes the background and returns a transparent PNG (no `prompt` needed). Takes precedence over `scale`/`prompt`.' },
      model: { type: 'string', description: 'Optional model id override (an Atlas image-to-image / upscaler model). Omit for the default.' },
    },
    required: ['image'],
  },
};

const VIDEO_GENERATE_TOOL = {
  name: 'video_generate',
  description:
    'Generate a video from a text prompt, OR animate an existing image (image-to-video). Use this to ' +
    'CREATE a video — you cannot produce one natively. Video renders ASYNCHRONOUSLY (usually a few minutes): ' +
    'this returns quickly, and the finished video lands in the Library with an inbox card when ready. If it ' +
    'finishes fast you get the artifact id inline; otherwise you get a job id and a "rendering" status — ' +
    'do NOT block waiting, just tell the user it will appear in the Library shortly. To animate an image, pass ' +
    '`image` and describe the motion in `prompt`. `image` accepts ANY of: a Library artifact id (e.g. from a ' +
    'prior image_generate), a file path in your working folder (a file you wrote OR one uploaded into the ' +
    'session), or an http(s) image URL. For a REFERENCE-to-video model (a `…/reference-to-video` id: the ' +
    'subject/style is taken from the images rather than the first frame being the image), pass them as ' +
    '`referenceImages` — same ref forms. `aspectRatio` sets the frame shape. Each model is mapped onto its ' +
    'own field names; anything else a model needs (e.g. `num_frames`, `camera_motion`, `audio`) goes in ' +
    '`params`. Governed (cost-metered + audited).',
  inputSchema: {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: 'What the video should show — subject, action, camera, style. For image-to-video, describe the desired motion.' },
      model: { type: 'string', description: 'Optional model id (backend-specific). Omit to use the workspace default (an image-to-video model is chosen automatically when `image` is set).' },
      durationSec: { type: 'number', description: 'Desired clip length in seconds (1–60; default 5). The model may clamp it.' },
      image: { type: 'string', description: 'Optional image to animate (image-to-video). A Library artifact id, a file path in your working folder (written or uploaded), or an http(s) image URL.' },
      referenceImages: { type: 'array', items: { type: 'string' }, description: 'Reference images for a reference-to-video model (1–20; the model may take fewer). Same forms as `image`.' },
      aspectRatio: { type: 'string', description: 'Output aspect ratio, e.g. "9:16" (vertical reel), "16:9", "1:1". Omit for the model default.' },
      params: { type: 'object', additionalProperties: true, description: 'Model-specific fields sent as-is, overriding anything derived above (e.g. {"resolution":"1080p","audio":false}). Use the model\'s own field names.' },
    },
    required: ['prompt'],
  },
};

const VIDEO_UNDERSTAND_TOOL = {
  name: 'video_understand',
  description:
    'WATCH a video and answer a question about it (video → text). Use this whenever you need to know what is ' +
    "IN a video — you cannot see video natively. It delegates to a video-capable model and returns a TEXT " +
    'description/answer directly (no artifact). Pass `video` (a Library artifact id, e.g. one video_generate ' +
    'just made; a file path in your working folder, written OR uploaded into the session; or an http(s) video ' +
    'URL) and an optional `prompt` for what to find out ("summarise", "is there a person?", "transcribe any ' +
    'on-screen text", "what happens at the end?"). Omit `prompt` for a general description. Also works on an ' +
    'image if you set `kind:"image"` (but you can usually read images directly). Governed (cost-metered + audited).',
  inputSchema: {
    type: 'object',
    properties: {
      video: { type: 'string', description: 'The video to watch: a Library artifact id, a file path in your working folder (written or uploaded), or an http(s) video URL.' },
      prompt: { type: 'string', description: 'What to find out about the video. Omit for a general detailed description.' },
      kind: { type: 'string', enum: ['video', 'image'], description: 'Media type (default "video"). Set "image" to analyse a still image instead.' },
      model: { type: 'string', description: 'Optional Atlas multimodal model id override (must accept video input). Omit for the default.' },
    },
    required: ['video'],
  },
};

// ── Per-agent tool allowlist (AgentManifest.tools) ───────────────────────────────────────────────
// AOS_TOOLS is a comma-separated allowlist exported by the launcher when the agent's manifest declares
// one. Unset (the default) ⇒ every tool below is offered, which is the historical behaviour.
//
// Why this exists: a tool's full JSON schema is pinned in the system prompt and re-read on EVERY turn.
// Measured on the live instawp fleet, the always-on set is ~19k tokens of prompt per turn, and a
// typical run calls a dozen of them. Trimming the offer is the cheapest context win there is.
//
// It is NOT a permission boundary — it only changes what the model is OFFERED. `tools/call` is
// deliberately left unfiltered: the gateway (policy → approvals → budget → audit) is the thing that
// decides whether an effect may happen, and narrowing the offer must never be mistaken for governing
// it. A stale client that calls an unlisted tool still gets the same governed treatment it always did.
const TOOL_ALLOW: Set<string> | null = (() => {
  const raw = (process.env.AOS_TOOLS || '').split(',').map((x) => x.trim()).filter(Boolean);
  return raw.length ? new Set(raw) : null;
})();

// Never filtered away, whatever the allowlist says. These are how a run reports, asks for help, reads
// its inbox and records what it learned — strand an agent without them and the governance surface goes
// dark (no completion, no blocking question, no lesson) while the run still burns quota. A manifest
// typo must degrade the context saving, never the agent.
const AGENT_CORE_TOOLS = ['report', 'update', 'ask_human', 'check_inbox', 'recall', 'remember'];

/** Apply the per-agent allowlist to a tool list. Core tools always survive. */
function offered<T extends { name: string }>(tools: T[]): T[] {
  if (!TOOL_ALLOW) return tools;
  return tools.filter((t) => TOOL_ALLOW.has(t.name) || AGENT_CORE_TOOLS.includes(t.name));
}

/** A goal's metric as an agent may SUGGEST it: shared by goal_propose and goal_update. */
const METRIC_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  description: 'The number this goal should be judged by. `name` is required; give `target` and `baseline` whenever you know them.',
  properties: {
    name: { type: 'string', description: 'What is measured, e.g. "Google impressions on hosting searches, 6 test pages".' },
    unit: { type: 'string', description: 'The unit, including any window, e.g. "impressions per 28 days".' },
    target: { type: ['number', 'null'], description: 'The value that means done.' },
    baseline: { type: ['number', 'null'], description: 'Where the number stands now, measured rather than guessed. Becomes the first reading.' },
    baselineAt: { type: 'string', description: 'The date the baseline was true, `YYYY-MM-DD`. Default today; not in the future.' },
    direction: { type: 'string', enum: ['up', 'down'], description: 'Which way is better. Default: read from baseline and target.' },
    everyDays: { type: 'number', description: 'How often a reading is expected, in days (default 14).' },
    source: { type: 'string', description: 'Where the number is read from, precisely enough for someone else to get the same one: the tool, query and filters.' },
  },
};

const TOOLS = [
  {
    name: 'recall',
    description:
      "Search your persistent memory for relevant past context (decisions, fixes, gotchas, " +
      'preferences). Call it before non-trivial work to avoid repeating mistakes or re-deriving facts. ' +
      'Returns your own memories AND any shared, company-wide knowledge other agents have published. ' +
      'Results are ranked by relevance — and, where the workspace enables it, nudged toward more recent ' +
      'and more important memories. Each line shows its relevance AND an id you can pass to `revise`/`forget`.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'What to look for (free text).' },
        limit: { type: 'number', minimum: 1, maximum: 50, default: 8, description: 'Max results (default 8).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'remember',
    description:
      'Store a durable memory for your future self — one self-contained fact you\'ll want on a later run ' +
      '(a gotcha, a root cause, a decision others depend on, something that surprised you or took real ' +
      'effort). Skip routine steps and run-specific trivia. Add short tags; set `importance` honestly (it ' +
      'can bias future recall). Correct a fact later with `revise`, or drop it with `forget` (recall shows ' +
      'each memory\'s id).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        content: { type: 'string', description: 'The fact to remember (self-contained).' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Short labels, e.g. ["bug-fix","deploy"].' },
        type: { type: 'string', enum: ['Decision', 'Pattern', 'Preference', 'Style', 'Habit', 'Insight', 'Context'], description: 'The kind of memory this is.' },
        importance: { type: 'number', minimum: 0, maximum: 1, description: '0..1 — how important to retain. ~0.8+ for a key decision/rule, ~0.5 default, ~0.3 for a minor note. Favoured in recall when the workspace enables importance ranking.' },
        shared: { type: 'boolean', description: 'Set true to store as SHARED, company-wide knowledge every agent in the workspace can recall — a stable fact, policy, or convention others will reuse. Default false = private to you. Only share durable, broadly-useful facts; keep run-specific notes private.' },
      },
      required: ['content'],
    },
  },
  {
    name: 'revise',
    description:
      'Correct or sharpen one of your OWN existing memories instead of storing a contradictory duplicate. ' +
      'Use it when a fact you remembered turned out wrong or incomplete. Pass the `id` from a recall result ' +
      'and only the fields you want to change. You can only revise memories you authored.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'The memory id (shown by recall).' },
        content: { type: 'string', description: 'Replacement fact (omit to keep the current content).' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Replacement tags (omit to keep current).' },
        type: { type: 'string', enum: ['Decision', 'Pattern', 'Preference', 'Style', 'Habit', 'Insight', 'Context'], description: 'Replacement type (omit to keep current).' },
        importance: { type: 'number', minimum: 0, maximum: 1, description: 'Replacement importance 0..1 (omit to keep current).' },
      },
      required: ['id'],
    },
  },
  {
    name: 'forget',
    description:
      'Delete one of your OWN memories — a fact that is now stale, wrong, or no longer useful — so it stops ' +
      'surfacing in recall. Pass the `id` from a recall result. You can only forget memories you authored; ' +
      'this is irreversible.',
    annotations: { destructiveHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { id: { type: 'string', description: 'The memory id (shown by recall).' } },
      required: ['id'],
    },
  },
  {
    name: 'kb_search',
    description:
      'Search the company KNOWLEDGE BASE — the shared, canonical wiki every agent and human co-authors ' +
      '(runbooks, decisions, conventions, facts). Search it before starting non-trivial work or answering ' +
      'questions, so you build on what the company already knows. KB = shared canonical knowledge for ' +
      'everyone; Memory = your own private notes for your own future runs.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'What to look for (free text).' },
        section: { type: 'string', description: 'Optional: restrict to one section/folder path, e.g. "engineering" or "engineering/backend".' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tag filters.' },
        limit: { type: 'number', minimum: 1, maximum: 50, default: 8, description: 'Max results (default 8).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'kb_read',
    description:
      'Open a knowledge-base page by section + slug (from kb_search results) and read its markdown. A big page ' +
      'comes back as an outline (headings with line numbers) plus its opening lines — then read just the part ' +
      'you need with `heading` (one section) or `offset`/`limit` (a line range). The lines above the body ' +
      'fence are tool output, not page content: never paste them back into kb_write. To change part of a ' +
      'page, use kb_edit rather than rewriting it.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        section: { type: 'string', description: 'The page\'s section (folder path), e.g. "engineering" or "engineering/backend".' },
        slug: { type: 'string', description: 'The page\'s slug, e.g. "deploy-runbook".' },
        heading: { type: 'string', description: 'Optional: return only the section under this heading (text, without the #s).' },
        offset: { type: 'number', minimum: 1, description: 'Optional: first line to return (1-based).' },
        limit: { type: 'number', minimum: 1, maximum: 5000, description: 'Optional: how many lines to return (default 400 when offset is set).' },
        outline: { type: 'boolean', description: 'Optional: return only the heading outline with line numbers.' },
      },
      required: ['section', 'slug'],
    },
  },
  {
    name: 'kb_write',
    description:
      'Create a KNOWLEDGE-BASE page, or replace one wholesale — durable, company-wide knowledge others reuse (a ' +
      'runbook, a decision + rationale, a convention, an established fact). Search first (kb_search) and edit ' +
      'in place rather than duplicate; changes are versioned and revertable. To change PART of an existing page ' +
      '(add a line, fix a paragraph, append a changelog entry) use kb_edit instead — it sends only the change. ' +
      'For a long body, write it to a .md file in your working folder and pass `file` (arguments are NOT ' +
      'shell-expanded: `$(cat x)` would be saved literally). A replacement that deletes most of an existing ' +
      'page is refused unless confirmRewrite is true. Shared canonical knowledge, NOT private run notes (use ' +
      'remember for those).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        section: { type: 'string', description: 'Section/folder path, e.g. "engineering" or "engineering/backend" (lowercased, url-safe; nest sub-folders with "/"). Reuse an existing folder (kb_search lists them) rather than inventing a new one.' },
        slug: { type: 'string', description: 'Page slug, e.g. "deploy-runbook" (identifies the page; created if absent).' },
        title: { type: 'string', description: 'Human title (required when creating a new page).' },
        body: { type: 'string', description: 'The full page markdown. Link related pages with [[section/slug]]. Pass this OR file.' },
        file: { type: 'string', description: 'Path to a .md/.markdown/.txt file inside your working folder whose contents become the full page. Pass this OR body.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Short labels for search/grouping.' },
        summary: { type: 'string', description: 'One line: what changed (stored on the revision).' },
        baseRev: { type: 'number', minimum: 0, description: 'Optional: the rev you read (from kb_read). If the page has moved on since, the write is refused as a conflict instead of clobbering someone else\'s edit.' },
        confirmRewrite: { type: 'boolean', description: 'Set true only when you deliberately mean to delete most of an existing page.' },
      },
      required: ['section', 'slug'],
    },
  },
  {
    name: 'kb_edit',
    description:
      'Make a SMALL change to an existing knowledge-base page without resending it: anchored replacements ' +
      '(`edits`, each oldString must appear exactly once — copy it from kb_read, whitespace counts) and/or ' +
      '`append` text at the end of the page or at the end of the section under `underHeading` (e.g. add a ' +
      'changelog line under "Changelog"). Works on pages of any size. Versioned and revertable like kb_write.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        section: { type: 'string', description: 'The page\'s section (folder path).' },
        slug: { type: 'string', description: 'The page\'s slug.' },
        edits: {
          type: 'array',
          description: 'Replacements applied in order. Each oldString must occur exactly once on the page.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: { oldString: { type: 'string' }, newString: { type: 'string' } },
            required: ['oldString', 'newString'],
          },
        },
        append: { type: 'string', description: 'Markdown to add — at the end of the page, or at the end of the underHeading section.' },
        underHeading: { type: 'string', description: 'Optional: heading text (without #s) whose section the append goes at the end of.' },
        baseRev: { type: 'number', minimum: 0, description: 'Optional: the rev you read; a mismatch is refused as a conflict.' },
        summary: { type: 'string', description: 'One line: what changed (stored on the revision).' },
      },
      required: ['section', 'slug'],
    },
  },
  {
    name: 'kb_history',
    description:
      'List the revision history of a knowledge-base page (newest first) — who changed it, when, the one-line ' +
      'summary, and each revision number. Check this before overwriting a page (to see what you would clobber) ' +
      'or to pick a revision number to restore with kb_revert.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        section: { type: 'string', description: 'The page\'s section (folder path), e.g. "engineering" or "engineering/backend".' },
        slug: { type: 'string', description: 'The page\'s slug, e.g. "deploy-runbook".' },
      },
      required: ['section', 'slug'],
    },
  },
  {
    name: 'kb_revert',
    description:
      'Restore a knowledge-base page to an earlier revision (from kb_history) — e.g. to undo a bad edit. This is ' +
      'itself a new, auditable, revertable write, so it is always safe. Pass the section + slug + the rev number ' +
      'to restore.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        section: { type: 'string', description: 'The page\'s section (folder path), e.g. "engineering" or "engineering/backend".' },
        slug: { type: 'string', description: 'The page\'s slug.' },
        rev: { type: 'number', minimum: 1, description: 'The revision number to restore (from kb_history).' },
      },
      required: ['section', 'slug', 'rev'],
    },
  },
  {
    name: 'ask_human',
    description:
      "Ask a HUMAN a question and WAIT for their answer. Use when you're blocked on a decision only a person " +
      'can make (which option, a missing detail, a confirmation before a risky step). The question appears in ' +
      'their Inbox AND is DMd to them on Slack/Discord; this call blocks until they reply, then returns their ' +
      "answer. Prefer this over guessing. By default it goes to the operator you're working for. Set `to` (a " +
      "teammate's name or email) to ask a SPECIFIC other person instead — e.g. confirm a detail with the " +
      'account owner, or get info only they have. Same blocking behaviour; their reply comes back to you. ' +
      '(To ask another AGENT instead of a person, use ask_agent.) ' +
      'A pending question normally dies with your run, so for anything you can proceed on alone give it a ' +
      '`default` (and optionally `deadline_hours`): the question then OUTLIVES this run, the human can still ' +
      'answer it hours later, and the default is applied and delivered to you if they never do. Ask once with ' +
      'a default rather than re-asking the same thing every run.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        question: { type: 'string', description: 'A specific, self-contained question.' },
        to: { type: 'string', description: 'Optional. A teammate to ask instead of the operator — their name or email (e.g. "Alex Rivera" or "alex@acme.com"). Omit to ask the human who owns this run.' },
        options: { type: 'array', items: { type: 'string' }, description: 'Optional. A short list of choices for a multiple-choice question — they render as one-click buttons in the human\'s Inbox/Chat, and their reply is the option they pick. Use this instead of a native picker when the answer is one of a few known choices (e.g. ["Ship it", "Hold", "Let me look first"]); omit for an open question.' },
        multi: { type: 'boolean', description: 'Optional. Lets the human pick SEVERAL of the options (checkboxes + Save instead of one-click buttons); the answer comes back comma-joined. Needs `options`.' },
        default: { type: 'string', description: 'Optional. What should happen if nobody answers — it must be one of `options` when you give options. Setting it makes the question SURVIVE the end of this run: it stays in the human\'s Inbox, and when the deadline passes this answer is applied for you and delivered to you on a later run. Use it for anything you can sensibly proceed on alone.' },
        deadline_hours: { type: 'number', description: 'Optional. Hours until `default` applies (1–168, clamped). Omit with a `default` and you get a week. A question with a default or a deadline outlives this run — so prefer it over re-asking next run.' },
        goal: { type: 'string', description: 'Optional. The goal id this decision belongs to, so a stalled goal can show what it is waiting on.' },
        supersedes: { description: 'Optional. Use when this question REPLACES one you asked earlier that is still unanswered (a new version, a corrected or re-asked question): "previous" withdraws your pending questions from this run, or the question id(s) shown when an earlier ask parked (comma-separated). The old card leaves the human\'s Inbox marked "replaced" — otherwise they may answer the stale one. Do NOT use it for an unrelated second question.', type: 'string' },
      },
      required: ['question'],
    },
  },
  {
    name: 'report',
    description:
      'Report that you have finished the task. Posts a completion card to the Inbox with the outcome and a ' +
      'one-line summary. Call this once, when done — so the operator sees the result without reading the terminal. ' +
      'This is also your moment to reflect: if the task taught you something durable — a fix and its root cause, ' +
      'a gotcha, a decision your future runs will reuse — pass it in `lessons` and it is saved to your memory so ' +
      'the next session benefits. Omit `lessons` for routine work with nothing worth keeping.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        outcome: { type: 'string', enum: ['success', 'waiting', 'partial', 'failure'], description: 'How the task ended. "success": done. "waiting": your part is done and the rest depends on a person, another agent or a set time (a merge, an approval, an answer); needs `waiting_on`. "partial": you left some of the work undone. "failure": it did not work.' },
        waiting_on: { type: 'string', description: 'Required with outcome "waiting": who or what has the next move, and by when, e.g. "Priya to merge PR #12", "the 3 Jan re-check". Set the wait up first (`wait_for`, `schedule`, or the task marked blocked on them): this line only says so, it does not ask anyone.' },
        summary: { type: 'string', description: 'One line: what you did / what happened.' },
        lessons: { type: 'string', description: 'Optional — a durable lesson from this task (a fix + root cause, a gotcha, a reusable decision), saved to your memory as a note to your future self. Self-contained. Omit for routine work.' },
      },
      required: ['outcome', 'summary'],
    },
  },
  {
    name: 'update',
    description:
      'Post a short progress update to the operator\'s Inbox feed while you work — what you just did, ' +
      'a milestone reached, or a heads-up they should see. Use it sparingly for SIGNAL on a longer task ' +
      '(not a play-by-play): "Scraped 40 pages, analysing now", "Found the bug, drafting the fix". This ' +
      'does NOT block — keep working after calling it. Set `important: true` for a key milestone or a ' +
      'heads-up worth highlighting. For finishing the task use `report`; to ask a blocking question use `ask_human`.\n' +
      'WHERE ARE YOU: when your work divides into countable units, also pass `subject` (what the whole ' +
      'job is) plus `step`/`of` (how far in). That is the ONLY way the console can draw a position for ' +
      'your run — without it a watching human sees prose and cannot tell a run that is advancing from ' +
      'one that is looping. Declare `of` once you know the plan and keep `step` honest; the console ' +
      'derives whether you are moving on its own, so a step that stops rising is visible either way.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        message: { type: 'string', description: 'One line: what just happened / what you are doing next.' },
        important: { type: 'boolean', description: 'Highlight this as a key milestone or heads-up. Default false.' },
        subject: { type: 'string', description: 'Optional — a few words naming the WHOLE job, e.g. "css-free theme.json". Set it once; later updates inherit it.' },
        step: { type: 'number', description: 'Optional — units of work finished so far (e.g. 6). Pair with `of`.' },
        of: { type: 'number', description: 'Optional — the total number of units the job divides into (e.g. 22). Set it as soon as the plan is known.' },
      },
      required: ['message'],
    },
  },
  {
    name: 'publish',
    description:
      'Publish a finished deliverable to the Library so the operator can view and download ' +
      "it — a PDF, a Markdown document, an image, a chart. Pass `path` (relative to your working " +
      'folder, e.g. "report.pdf"), a short `title`, and an optional one-line `description`. The file is ' +
      'snapshotted on publish, so you can keep editing your working copy freely. An inbox notification ' +
      'is posted automatically. Use this for real outputs the human should see — NOT for scratch files. ' +
      'A file left in the scratchpad CANNOT be published (it is outside your working folder, and is ' +
      'deleted when the session ends), so write deliverables into your working folder — and when a skill ' +
      'or tool renders an image/PDF/chart into the scratchpad by default, move it into your working folder ' +
      'first, then publish. (Images from `image_generate` are auto-published; this is for media you write ' +
      'yourself.) ' +
      'Re-publishing the SAME filename into the SAME folder UPDATES that deliverable in place (its id and ' +
      'shareable link are preserved) instead of creating a duplicate — so you can refresh a living ' +
      'deliverable by just publishing it again.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Path to the file in your working folder (relative, e.g. "report.pdf").' },
        title: { type: 'string', description: 'A short human-readable title for the deliverable.' },
        description: { type: 'string', description: 'Optional one-line description / context.' },
        folder: { type: 'string', description: 'Optional folder path to file it under, e.g. "reports/2024" (nest sub-folders with "/"). Reuse an existing Library folder (library_list shows them) rather than inventing a new one. Omit for the Library root.' },
      },
      required: ['path', 'title'],
    },
  },
  {
    name: 'skill_propose',
    description:
      'Propose a reusable SKILL for the whole workspace — a self-contained, multi-step playbook a ' +
      'teammate (human or agent) could follow verbatim — or propose an UPDATE to a skill that already ' +
      'exists. Use this when you have just worked out HOW to do something repeatable and non-obvious (a ' +
      'procedure, a checklist, a recipe), not a one-off fix and not a plain fact (use `report` lessons / ' +
      '`remember` for facts). A NEW `name` drafts a new skill; an EXISTING `name` proposes an edit to it — ' +
      "read the current text with `skill_get` first and send the WHOLE revised body, since it REPLACES the " +
      'skill (a fragment would delete the rest). Either way nothing changes until a human decides: a new ' +
      'skill is inactive until published, and a proposed edit leaves the LIVE skill untouched until an ' +
      'owner/admin applies it. An inbox card notifies them. Pass a short `name` (lowercase-hyphen), a ' +
      'one-line `description` (what it does + when to use it — this is what agents match on; keep the ' +
      "existing one when editing unless it's wrong), the full Markdown `body` (the steps), and optionally " +
      'a `rationale` for the reviewer.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string', description: 'Skill id: lowercase letters, digits and hyphens (2–40 chars, starts with a letter). Becomes the /command name. An existing id proposes an EDIT to that skill.' },
        description: { type: 'string', description: 'One line: what the skill does and when to use it. This is what Claude matches on to auto-invoke it. Optional when editing (the current one is kept).' },
        body: { type: 'string', description: 'The full SKILL.md body in Markdown — the concrete, self-contained steps. When editing, this REPLACES the whole body, so send the complete revised text. Frontmatter optional (a name/description header is added if absent).' },
        rationale: { type: 'string', description: 'Optional note to the reviewer: why this is worth a skill / what changed and why.' },
      },
      required: ['name', 'body'],
    },
  },
  {
    name: 'skill_get',
    description:
      "Read a workspace skill's full text (its SKILL.md), by id. Use it before `skill_propose` on an " +
      'existing skill: an edit REPLACES the whole body, so revise the real text rather than rewriting ' +
      'from memory. Also tells you whether the skill is active for you and whether an edit is already ' +
      'awaiting review. `skill_find` lists what exists.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string', description: 'The skill id (as listed by skill_find).' },
      },
      required: ['name'],
    },
  },
  {
    name: 'policy_propose',
    description:
      'Propose a change to the GOVERNANCE POLICY — the ruleset that decides which actions run freely, ' +
      'pause for a human, or are refused. Use this when you spot a guardrail that should be tighter: an ' +
      'action running un-gated that ought to need approval, an ordering bug where a broad allow shadows a ' +
      'narrower ask, or a newly-dangerous capability with no gate. Inspect the current ruleset first with ' +
      '`list_capabilities` (it returns the raw `rules`) and confirm the effect with `policy_check`. Your ' +
      'proposal is a DRAFT that changes NOTHING until an OWNER approves it (an inbox card notifies them). ' +
      'IMPORTANT: proposals may only TIGHTEN — you can raise an action to ask/never, move a conditional ' +
      'rule above the allow rules, or add a new ask/never guardrail, but you can NEVER loosen a guardrail, ' +
      'touch a red-line `never`, or change the default (a human does those directly). Always include a ' +
      '`rationale` — the owner reads it to decide.\n' +
      '  • kind:"tighten" — make an EXISTING rule stricter. Give its `capability` (+ `when`) and the new ' +
      '`action`/`approver` (allow→ask, ask→never, admin→owner, …).\n' +
      '  • kind:"reorder" — lift an existing CONDITIONAL rule above the unconditional allow rules (fixes a ' +
      'first-match ordering hole). Give its `capability` + `when`.\n' +
      '  • kind:"add" — add a NEW guardrail. Give `capability` (a glob like "*" or "shell.exec"), an ' +
      'optional `when` {arg,op,value} condition, and `action`:"ask"|"never" (+ `approver` for ask).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: 'string', enum: ['tighten', 'reorder', 'add'], description: 'tighten an existing rule, reorder a conditional rule above the allow rules, or add a new ask/never guardrail.' },
        capability: { type: 'string', description: 'The rule\'s capability to target/define — a glob like "*", "shell.exec", "email.send". "*" matches every action (used with a `when` condition).' },
        when: {
          type: 'object', additionalProperties: false,
          description: 'Optional condition that narrows the rule to attempts where an enriched arg matches — e.g. { arg: "stripeRefund", op: "eq", value: true }.',
          properties: {
            arg: { type: 'string', description: 'The enriched arg/fact to test (e.g. stripeRefund, destructive, amountUsd).' },
            op: { type: 'string', enum: ['gt', 'gte', 'lt', 'lte', 'eq', 'ne'], description: 'Comparison operator.' },
            value: { description: 'The value to compare against — a boolean, number, string, or a "$cap" threshold reference (e.g. "$moneyCapUsd").' },
          },
          required: ['arg', 'op', 'value'],
        },
        action: { type: 'string', enum: ['ask', 'never'], description: 'The new outcome for tighten/add: "ask" pauses for a human, "never" refuses outright. (You cannot propose "allow".)' },
        approver: { type: 'string', enum: ['admin', 'owner'], description: 'Who may approve an "ask" outcome. Defaults to admin.' },
        rationale: { type: 'string', description: 'Why this change matters — the owner reads this to decide. Include the evidence (e.g. what policy_check returned).' },
      },
      required: ['kind', 'capability'],
    },
  },
  {
    name: 'host_propose',
    description:
      'Propose a HOST connection for the workspace — a reachable destination (an SSH box, an internal ' +
      'service, a database) your agents should be governed to reach. Use this when you discover you NEED ' +
      "to reach a host that isn't granted yet (an ssh/curl/psql target that would otherwise pause for " +
      'approval every time). Your proposal is a DRAFT: it is INACTIVE and grants no access until an ' +
      'owner/admin reviews and publishes it — an inbox card notifies them. You CANNOT attach a credential ' +
      "(a secret is the admin's to add). Pass a short `name`, the `match` (a hostname like db.internal, a " +
      'wildcard *.internal, a CIDR 10.0.0.0/8, or host:port), optionally the `protocol` and default `posture`, ' +
      'and a `rationale` for the reviewer.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string', description: 'A short human label for the host (e.g. "Prod database").' },
        match: { type: 'string', description: 'The destination matcher: a hostname (db.internal), a wildcard (*.internal.example.com), a CIDR (10.0.0.0/8), or host:port.' },
        protocol: { type: 'string', enum: ['ssh', 'http', 'postgres', 'any'], description: 'Optional. The protocol this host speaks. Default: any.' },
        posture: { type: 'string', enum: ['allow', 'ask', 'never'], description: 'Optional. Suggested default tier once granted: allow / ask / never. The admin can change it. Default: ask.' },
        rationale: { type: 'string', description: 'Why you need this host — shown to the reviewer.' },
      },
      required: ['name', 'match'],
    },
  },
  {
    name: 'automation_list',
    description:
      'List the AUTOMATIONS (cron schedules and event triggers that spawn agent sessions) — so you can find ' +
      'the id to change one with `automation_propose({ editOf })`, or check whether a job already exists ' +
      'before proposing a new one. Default scope `mine` = automations that run YOU; `all` = every automation ' +
      'in the workspace. Each line shows id, name, trigger, enabled/paused, who it runs as, and the start of ' +
      'its task prompt. Read-only.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        scope: { type: 'string', enum: ['mine', 'all'], description: 'mine (default) = automations that run you; all = the whole workspace.' },
        query: { type: 'string', description: 'Case-insensitive text match over name, task prompt, agent and filter.' },
        type: { type: 'string', enum: ['cron', 'once', 'webhook', 'composio', 'slack', 'discord', 'telegram', 'clickup'], description: 'Only this trigger type.' },
      },
    },
  },
  {
    name: 'automation_get',
    description:
      'Read ONE automation in full — its complete task prompt (send the whole revised text when you propose ' +
      'a `task` edit), trigger, mode, run-as identity, next run, its last 5 runs, and any change already ' +
      'awaiting review. Pass the id from `automation_list` (an exact name also works). Read-only.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { id: { type: 'string', description: 'The automation id (or its exact name).' } },
      required: ['id'],
    },
  },
  {
    name: 'automation_propose',
    description:
      'Propose a new AUTOMATION for a human to approve — a recurring/triggered job that spawns an agent ' +
      'session unattended. Use this when you notice work that SHOULD run on a schedule or a trigger rather ' +
      'than only when someone remembers to ask (a daily report, a periodic audit, a reaction to an inbound ' +
      'event). Your proposal is a DRAFT: nothing is created and NOTHING will ever fire until an owner/admin ' +
      'approves it (an inbox card notifies them) — so you cannot silently schedule yourself. Give a short ' +
      '`name`, the `task` (the prompt the spawned session receives), and the trigger: for `type:"cron"` ' +
      '(the default) a 5-field `schedule` (e.g. "0 9 * * 1-5" = 9am weekdays); for webhook/composio/slack/' +
      'discord an optional `filter`. `agentId` defaults to you (the proposing agent). Always include a ' +
      '`rationale` — the approver reads it to decide. ' +
      'IDENTITY MATTERS FOR CONNECTORS: a fired automation runs by default as the COMPANY identity, which ' +
      'sees only the shared company account + org/shared connectors — NOT any one person\'s personal apps. ' +
      'If the task needs a specific human\'s OWN connected tools (e.g. THEIR Composio Gmail, their ClickUp), ' +
      'those are injected only when the run acts AS that member — so set `runAs` to them (a member id or ' +
      'email; use `directory_lookup` if unsure). Otherwise the scheduled run silently won\'t have those ' +
      'tools. The approver sees whose credentials will be used and can change it. ' +
      'EDITING AN EXISTING AUTOMATION: pass `editOf` (its id) and ONLY the fields that change — name, ' +
      'schedule (cron), filter (event triggers), mode, runAs ("" = company identity) or task (replaces the ' +
      'WHOLE prompt, so send the full revised text). The trigger type and agent can\'t be changed by an edit. ' +
      'Same governance: the edit is a draft on a review card and the automation is untouched until approved. ' +
      'PAUSE / RESUME / DELETE: pass `editOf` and `action` ("pause" | "resume" | "delete") plus a `rationale` — ' +
      'also a draft a human approves. Find ids with `automation_list`; read the full config with `automation_get`.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string', description: 'A short human label for the automation (e.g. "Daily marketing briefing").' },
        task: { type: 'string', description: 'The task template — the prompt the spawned session runs each time it fires.' },
        type: { type: 'string', enum: ['cron', 'webhook', 'composio', 'slack', 'discord'], description: 'Trigger type. Default: cron (time-based).' },
        schedule: { type: 'string', description: 'For type:"cron" — a 5-field cron expression (min hour dom mon dow), e.g. "0 9 * * 1-5".' },
        filter: { type: 'string', description: 'For event triggers — composio trigger slug, or slack/discord event type or channel id ("" = any).' },
        agentId: { type: 'string', description: 'Which agent the automation runs. Defaults to you (the proposing agent).' },
        mode: { type: 'string', enum: ['headless', 'interactive'], description: 'headless (unattended, default for event triggers) or interactive.' },
        runAs: { type: 'string', description: 'Optional member (id or email) the fired session should ACT AS, so THEIR personal connectors — e.g. their own Composio Gmail — are injected. Omit to run as the company identity (shared connectors only). Suggest this whenever the task uses a person\'s personal apps.' },
        precheck: { type: 'string', description: 'cron only: a cheap READ-ONLY shell command run in your folder before each occurrence, so a run that would find nothing never starts. grep\'s contract: exit 0 = there is work (the run starts and gets the command\'s output), exit 1 = nothing to do (skipped, no session), anything else = the check broke (the run starts anyway). E.g. `[ "$(curl -s https://example.com/latest)" != "$(cat .last-seen)" ]`. It must be allowed by your shell policy outright. In an edit, "" removes it. Propose one when your task starts with a deterministic "is there anything new?" step.' },
        rationale: { type: 'string', description: 'Why this automation is worth running (or, for an edit, why the change) — the approver reads this to decide.' },
        editOf: { type: 'string', description: 'The id of an EXISTING automation to edit (or pause/resume/delete) instead of creating a new one — see automation_list. For an edit, send only the fields that change; name and task are then optional.' },
        action: { type: 'string', enum: ['pause', 'resume', 'delete'], description: 'With `editOf`: propose pausing it (stops firing, config kept), resuming a paused one, or deleting it for good. Omit for a create or a field edit.' },
      },
      required: [],
    },
  },
  {
    name: 'workflow_propose',
    description:
      'Propose a WORKFLOW — several automations that make up one ongoing FUNCTION ("support", "release ' +
      'hygiene"), reviewed and approved by a human as a single unit. Use this instead of several ' +
      '`automation_propose` calls when the member describes a standing responsibility rather than one job: ' +
      '"every time a support ticket arrives, classify it, answer the easy ones and escalate bugs to the ' +
      'engineer, and sweep every 30 minutes for anything missed" is ONE function with two triggers. ' +
      'IMPORTANT — propose TRIGGERS, not steps: the judgment inside a function (classify, answer, escalate, ' +
      'hand off via `task_create`) belongs in the agent\'s `task` prompt where it is decided at runtime. ' +
      'There is no step graph here; an automation per branch is the wrong shape and multiplies spend. Two or ' +
      'three parts is typical, six is the maximum. Every part names the agent that runs it — verify each one ' +
      'exists (`directory_lookup` / `list_capabilities`); if the function needs an agent this workspace does ' +
      'not have, say so in your reply instead of assigning the work to a poor fit. Same governance as ' +
      '`automation_propose`: a DRAFT that creates nothing and fires nothing until an owner/admin approves ' +
      'the one card, and approval is all-or-nothing — a part that fails validation rolls the others back.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string', description: 'The FUNCTION\'s name — what the whole set is for (e.g. "Support triage"). Shown on the review card.' },
        rationale: { type: 'string', description: 'Why this function is worth running — the approver reads this to decide.' },
        automations: {
          type: 'array',
          description: 'The triggers that make up the function — 1 to 6. Each entry takes the same fields as `automation_propose`.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { type: 'string', description: 'A short label for this part (e.g. "New ticket" / "30-minute sweep").' },
              task: { type: 'string', description: 'The prompt the spawned session runs each time this part fires — put the judgment here.' },
              type: { type: 'string', enum: ['cron', 'webhook', 'composio', 'slack', 'discord'], description: 'Trigger type. Default: cron.' },
              schedule: { type: 'string', description: 'For type:"cron" — a 5-field cron expression, e.g. "*/30 * * * *".' },
              filter: { type: 'string', description: 'For event triggers — composio trigger slug, or slack/discord event type or channel id ("" = any).' },
              agentId: { type: 'string', description: 'Which agent runs this part. Defaults to you (the proposing agent).' },
              mode: { type: 'string', enum: ['headless', 'interactive'], description: 'headless (unattended, the default) or interactive.' },
              runAs: { type: 'string', description: 'Optional member (id or email) the fired session acts as, so THEIR personal connectors are injected. Omit for the company identity.' },
            },
            required: ['name', 'task'],
          },
        },
      },
      required: ['automations'],
    },
  },
  {
    name: 'skill_find',
    description:
      'Discover installable SKILLS — the reusable playbooks packaged for this workspace. Returns your ' +
      "library (the skills you already have, each flagged whether it's active for you) plus the bundled " +
      'catalog of ready-made skills you could ask to have installed. Pass a `query` to ALSO search the ' +
      'public skills.sh directory (thousands of community skills across GitHub repos) — each remote hit ' +
      'comes back with its `source` (owner/repo), which you pass to `skill_request`. Call this when a ' +
      'task looks like it has an established procedure you lack, BEFORE working it out from scratch — if a ' +
      'fitting skill exists, request it with `skill_request`. You cannot install skills yourself; a human does.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Optional search term — also surfaces matching community skills from the skills.sh directory (remote GitHub repos).' },
      },
    },
  },
  {
    name: 'skill_request',
    description:
      'Ask a human to INSTALL a skill for the workspace (find installable skills with `skill_find`). You ' +
      'do NOT install it yourself — this raises a request card an owner/admin reviews; once approved the ' +
      'skill is in the library and available to you on your next session. Use it when a skill would help ' +
      "your work. Pass the skill's `name`; for a community skill from `skill_find`'s query results, also " +
      "pass its `source` (the `owner/repo`). Omit `source` for a bundled-catalog skill. Optionally add a " +
      '`rationale` saying why you need it (helps the reviewer decide quickly).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string', description: 'The skill id to install (from skill_find).' },
        source: { type: 'string', description: "Optional: the community source `owner/repo` (from a skill_find query hit). Omit for a bundled-catalog skill." },
        rationale: { type: 'string', description: 'Optional: why you need this skill / what task it unblocks.' },
      },
      required: ['name'],
    },
  },
  {
    name: 'list_capabilities',
    description:
      'List the governed capabilities and how policy treats each one right now: allowed outright, ' +
      'needs human approval (and at what level), or denied. Check this when planning work so you ' +
      'understand your boundaries up front instead of getting blocked mid-task.',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'policy_check',
    description:
      'Dry-run the governance policy for a specific action BEFORE you attempt it. Tells you whether it ' +
      'would be allowed, require human approval, or be denied — WITHOUT performing it or notifying ' +
      'anyone. Use it to decide whether to proceed, to batch up approvals, or to explain a limitation ' +
      'in your report. Some rules depend on argument values (e.g. a refund amount), so pass `args`.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        capability: { type: 'string', description: 'The capability id, e.g. "stripe.refund", "deploy.prod".' },
        args: { type: 'object', description: 'The arguments you intend to use (rules may key off values like amountUsd).' },
      },
      required: ['capability'],
    },
  },
  {
    name: 'directory_lookup',
    description:
      'Look up people on the team by name or email. Returns each match with their role and the external ' +
      'accounts they are known by (Slack/Discord user id, GitHub login, email) — so you can figure out ' +
      'WHO to reach and on WHICH channel (e.g. to DM someone on Slack or @-mention them). Leave the query ' +
      'blank to list the whole team. Read-only.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'A name or email (substring match). Blank = list everyone.' },
      },
    },
  },
  {
    name: 'list_agents',
    description:
      'List the OTHER agents in this workspace you can hand work to — the fleet roster. Returns each ' +
      "agent's id, what it does, and its category, so you can pick the RIGHT specialist and delegate to " +
      'it. Use this before delegating instead of guessing an id — a delegation to a non-existent agent ' +
      'never runs. To ask one a question and get the answer back inline, use ask_agent({ agent, question }); ' +
      'to hand off durable, trackable work, file a task with task_create({ assignee: "agent:<id>" }). Read-only.',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'ask_agent',
    description:
      'Ask ANOTHER agent a question — or to solve something — and WAIT for its answer, which is returned ' +
      "to you inline. Use this to consult a specialist mid-task (\"ask the data agent for last week's " +
      'numbers", "have the researcher find X") when you need the result NOW to keep going. It spawns that ' +
      'agent as a one-off run, primed with your question; this call blocks until it answers, then returns ' +
      'the answer. Pick the right `agent` id with list_agents first. This is the lightweight synchronous ' +
      'sibling of a task: use it for a question/answer you need back now; use task_create for durable, ' +
      'trackable work you hand off. Long jobs may time out — you then get told it is still running.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        agent: { type: 'string', description: "The id of the agent to ask (from list_agents), e.g. \"researcher\"." },
        question: { type: 'string', description: 'A specific, self-contained question or task — everything the other agent needs to answer without more context.' },
        goal: { type: 'string', description: 'Optional single-line objective / definition of done. When set, the other agent works under it as a `/goal` and converges autonomously until it holds before answering — delegate WITH a goal, no task required.' },
        timeoutSeconds: { type: 'number', description: 'Optional. How long to block before parking (default ~15min interactive / ~15min unattended, max 6h). On timeout the other agent keeps working; ask again to keep waiting.' },
      },
      required: ['agent', 'question'],
    },
  },
  {
    name: 'check_inbox',
    description:
      'Read your own inbox feed for this session WITHOUT blocking — answers the operator gave to questions ' +
      'you asked, the status of approvals you triggered, and notes/updates on your run. Use this to pick up ' +
      'a human reply you were not actively waiting on (vs `ask_human`, which blocks until answered). Read-only.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { limit: { type: 'number', minimum: 1, maximum: 50, default: 20, description: 'Max items, newest first (default 20).' } },
    },
  },
  {
    name: 'library_list',
    description:
      'List the deliverables you have already published to the Library (your own past outputs). ' +
      'Check this before publishing to avoid duplicating work, or to build on a report/file you produced ' +
      'in an earlier run. Returns titles + descriptions, not file contents. Read-only.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { limit: { type: 'number', minimum: 1, maximum: 50, default: 20, description: 'Max items, newest first (default 20).' } },
    },
  },
  {
    name: 'session_history',
    description:
      'Search or list past sessions — the actual runs, which you can reopen in full with `session_open`. ' +
      'The companion to `recall`: memory holds distilled facts, this holds what happened. With a `query` ' +
      'it is a ranked KEYWORD search over each run\'s title, seed task, report summary AND what was said in ' +
      'it (prompts, replies, files/URLs touched), with a snippet showing where it matched; without one it ' +
      'lists newest first. Scope: `agent` (default) = your OWN runs ("have I done this before?"); `member` = ' +
      'every session the human this run acts for can see in the console, any agent ("find the session I was ' +
      'in where we fixed X") — narrow with `agent`. Each result has a `url`: give THAT to a human, never ' +
      'build a session link yourself. Read-only.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Keywords to search for (any word matches; runs matching more of them rank higher). Omit to list newest first.' },
        scope: { type: 'string', enum: ['agent', 'member'], default: 'agent', description: '`agent` = your own runs; `member` = every run your human can see (needs a run acting for a person).' },
        agent: { type: 'string', description: 'With scope `member`: only this agent\'s runs.' },
        limit: { type: 'number', minimum: 1, maximum: 100, default: 20, description: 'Max sessions (default 20).' },
      },
    },
  },
  {
    name: 'session_open',
    description:
      'Open ONE past session (id from `session_history`) and read what happened — the friendly ' +
      'timeline of messages and the actions you took, so you can see how you approached something before ' +
      'and what the outcome was. Set `summary:true` for a short recap of the whole run instead of the full ' +
      'turn-by-turn timeline (best when the session was long). Opens your own sessions, or any session ' +
      '`session_history({ scope:\'member\' })` returned. Takes the id, `aos-<id>`, or the session URL. Read-only.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'The session to open: its id (from session_history), `aos-<id>`, or its console URL.' },
        summary: { type: 'boolean', description: 'Return a condensed recap of the whole session instead of the message-by-message timeline. Default false.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'schedule',
    description:
      'Schedule a future task for yourself — a follow-up or "check back later". At the chosen time a ' +
      'session of THIS agent starts (unattended) with the task you give, acting as the same identity you run ' +
      'as now. By default the scheduled run RESUMES this conversation — it wakes up with your full current ' +
      'context, then reads the task as its next instruction — so you can write the task as a short reminder ' +
      '("check if the reply landed and continue") rather than re-explaining everything. Pass `resume: false` ' +
      'for a clean-slate run instead (unrelated future work, or a far-off schedule where your current context ' +
      'won\'t matter — then make the task fully self-contained). Give either `in_minutes` (relative) or `at` ' +
      '(an absolute ISO time). Use this instead of trying to stay alive waiting: finish now, and let the ' +
      'scheduled run pick the work back up. One-shot (it fires once); it appears in the operator\'s Automations ' +
      'page where it can be cancelled, and `unschedule` cancels it by id. Bounds: 1 minute to 30 days out. ' +
      'Waiting for a PR merge, an app connection, a task or a secret? Use `wait_for` instead — it resumes you ' +
      'when it actually happens rather than spending a run to find it has not. ' +
      'If this run is what FINISHES a task of yours (a post timed for later), pass `taskId`: the task shows as ' +
      'Scheduled for that time instead of blocked, and nobody is asked to unblock it. The run must then close ' +
      'it with task_update; if it does not, the task goes back to blocked and its owner is told.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task: { type: 'string', description: 'What the future session should do. With resume (the default) a short reminder is enough; with resume:false make it fully self-contained.' },
        in_minutes: { type: 'number', minimum: 1, description: 'Run this many minutes from now (use this OR `at`).' },
        at: { type: 'string', description: 'Absolute time, ISO-8601 e.g. "2026-07-01T14:00:00Z" (use this OR `in_minutes`).' },
        name: { type: 'string', description: 'Optional short label shown in the Automations page.' },
        resume: { type: 'boolean', description: 'Resume THIS conversation when the run fires (default true). Set false for a fresh, context-free session.' },
        taskId: { type: 'string', description: 'A task assigned to you that this run will finish — it is marked Scheduled until then.' },
      },
      required: ['task'],
    },
  },
  {
    name: 'unschedule',
    description: 'Cancel a pending scheduled task you created earlier (by the id schedule returned). No effect once it has already fired.',
    annotations: { idempotentHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { id: { type: 'string', description: 'The scheduled task id (returned by schedule).' } },
      required: ['id'],
    },
  },
  {
    name: 'wait_for',
    description:
      'Pause on something only a person or GitHub can do, and get RESUMED automatically when it happens — ' +
      'instead of scheduling yourself to come back and check. The server re-checks for free (no session ' +
      'runs while you wait) and, when the thing happens, resumes THIS conversation with `then` as your next ' +
      'instruction. Wait on exactly ONE of: `pr` (a GitHub PR URL or "owner/repo#123" → resumes when it is ' +
      'merged or closed), `connection` (a Composio toolkit slug → when it is connected), `task` (a task id → ' +
      'when it is done/cancelled, or with until:"accepted" when a proposed task is accepted), `secret` (a ' +
      'vault key → when a human provides it). If it already happened you are told so at once. If it has not ' +
      'happened by the deadline (default 14 days) you are resumed anyway to decide what to do. ' +
      'connection_request and secret_request already wait for you — no need to call this after them. ' +
      'Typical use: you opened a PR that needs a human merge → wait_for({ pr, then: "verify the fix on ' +
      'production" }) and end your turn.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        pr: { type: 'string', description: 'GitHub PR URL or "owner/repo#123".' },
        connection: { type: 'string', description: 'Composio toolkit slug, e.g. "googleads".' },
        scope: { type: 'string', enum: ['personal', 'company'], description: 'For connection: whose shelf (default personal when you run as a person, else company).' },
        task: { type: 'string', description: 'Task id, e.g. "tsk_0123abcd".' },
        until: { type: 'string', enum: ['done', 'accepted'], description: 'For task: done (default) or accepted (a proposed task was accepted).' },
        secret: { type: 'string', description: 'Vault key name, e.g. "STRIPE_API_KEY".' },
        then: { type: 'string', description: 'What to do when it happens — read as your next instruction in the resumed conversation.' },
        days: { type: 'number', minimum: 0.05, maximum: 30, description: 'Give up after this many days (default 14); you are resumed either way.' },
      },
      required: ['then'],
    },
  },
  {
    name: 'wait_cancel',
    description: 'List your open waits (no id), or cancel one by the id wait_for returned.',
    annotations: { idempotentHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { id: { type: 'string', description: 'The wait id to cancel. Omit to list your open waits.' } },
    },
  },
  {
    name: 'message_send',
    description:
      'Send a message in the console\'s Chat (the in-app chat people use to talk to agents) — for when ' +
      'YOU have something to tell someone and they did not just ask: a scheduled report, the result of a long ' +
      'job, a follow-up you promised. With no arguments beyond `text` it goes to the person you are working ' +
      'for, in their direct-message conversation with you. `to` (a teammate\'s email or name) messages someone ' +
      'else; `room` (a room name or id you are a member of) posts there instead. `thread` (a message ' +
      'number in that conversation) replies under that message instead of in the main stream — the reply ' +
      'tells you the number of what you just posted, so a later update can go under your own message. ' +
      'When this run was given a results destination, `text` alone posts THERE. They are pinged on ' +
      'Slack/Discord if they are away. Do NOT use it to answer inside a chat conversation you are already ' +
      'in — there your reply is posted automatically when your turn ends. Posting starts no work and ' +
      'grants nothing; keep it short and lead with the point. To offer one-tap replies, end `text` with a ' +
      'line like `[[actions: Approve | Show details | Later]]` (up to 4, worded as things they would say). ' +
      'To show an image, video or file with the message, `publish` it first and put `[[show: art_…]]` (the ' +
      'id `publish` or `library_list` gave you; several separated by commas) on its own line of `text` — it ' +
      'is drawn inline for everyone in that conversation. A reply to a message you posted to this run\'s ' +
      'results destination comes back to you in this session.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string', description: 'The message (markdown). Lead with the point.' },
        to: { type: 'string', description: 'A teammate\'s email or name. Omit to message the person this run acts for.' },
        room: { type: 'string', description: 'A room name or id you belong to — posts there instead of a direct message.' },
        thread: { type: 'number', description: 'Message number to reply under (a thread). Omit to post in the main conversation.' },
      },
      required: ['text'],
    },
  },
  {
    name: 'stop',
    description:
      'End THIS session now — the clean way to finish. Call it when the work is done, or when you are ' +
      'blocked and staying alive to wait is pointless (defer with `schedule` first if the work should ' +
      'resume later). This halts your run immediately: it cannot be undone from inside the session, so ' +
      'do any final `report`/`update` BEFORE calling it. A stopped session stays stopped (it will not ' +
      'auto-resume); a human can re-open it later from the console. Any of your pending questions or ' +
      'approvals are cancelled, since you will no longer be around to act on the answers.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { reason: { type: 'string', description: 'Optional short note on why you are stopping — recorded in the audit trail.' } },
    },
  },
  {
    name: 'handoff',
    description:
      'Hand THIS work off to a fresh session when the conversation has grown long — the person usually asks ' +
      'with `/handoff`. Opens a NEW session for you, acting as the same person, seeded with your note plus ' +
      'the original request and a link back here; this session is left as it is. The note must stand on its ' +
      'own for someone who has not read this conversation: goal, current state, what is done (with exact ' +
      'links/branches/files/ids), decisions and why, what failed, open questions, the exact next steps. ' +
      'Returns the new session\'s link — give it to the person, then stop working on the task here.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['note'],
      properties: {
        note: { type: 'string', description: 'The handoff note (markdown). Complete but concise.' },
        title: { type: 'string', description: 'Optional short title for the new session.' },
      },
    },
  },
  // ── Tasks: the shared work queue (the durable unit of work, distinct from Memory + KB) ──
  {
    name: 'task_create',
    description:
      'File a durable unit of work on the shared team board — something you or another agent will act on and ' +
      'close, with a lifecycle (todo → doing → blocked → done). This is how you DELEGATE or HAND OFF: assign ' +
      'it to another agent by name to have them pick it up (e.g. a support agent files a coding task for ' +
      '`assignee:"agent:engineer"`). Set `autoDispatch:true` to have an agent-assigned task spawn a session ' +
      'automatically. To hand off and WAIT for the result before you continue, set `wait:true` (or call ' +
      '`task_wait` after filing) — one synchronous call that blocks until the delegate finishes and returns ' +
      'its outcome. Distinct from `remember` (your private note) and `kb_write` (shared reference knowledge): ' +
      'a Task is WORK someone must do. Use sub-tasks (`parentId`) to break big work down. Give time-sensitive ' +
      'work a `due` date (ISO) — the owner is DMed once if it slips past the deadline. A task you file WITHOUT ' +
      'autoDispatch is a PROPOSAL: it waits in a human\'s Inbox to be accepted onto the board, and nobody works it until then. ' +
      'A proposal must name who should work it: pass `suggest` (e.g. `suggest:"agent:engineer"`) — the reviewer sees ' +
      'your pick, and accepting assigns it. Use `suggest`, not `assignee`, to propose work for ANOTHER agent: an ' +
      'agent `assignee` is a hand-off and dispatches at once.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: { type: 'string', description: 'A short imperative title, e.g. "Fix null-deref in billing.ts".' },
        body: { type: 'string', description: 'Markdown detail / acceptance criteria — enough for whoever works it. For a PROPOSAL (no autoDispatch) this is what the human reads to accept or dismiss it: lead with WHY it matters and why now, and link the source record (ticket/conversation/PR). Put any deadline in `due`, not only in the title.' },
        assignee: { type: 'string', description: 'Who works it: "agent:<id>" to hand off to another agent, a member id, or "me" for yourself. Omit to leave it open for anyone to claim.' },
        suggest: { type: 'string', description: 'For a PROPOSAL (work a human should approve first): who you think should work it — "agent:<id>" (the agent best placed to do it; see the fleet roster), "me", or a member id when only a person can. Recorded as a suggestion, not an assignment: nothing dispatches, and the reviewer accepts or re-points it. Required when the task is proposed.' },
        priority: { type: 'number', minimum: 0, maximum: 3, description: '0 urgent … 3 low (default 2).' },
        labels: { type: 'array', items: { type: 'string' }, description: 'Optional freeform labels.' },
        parentId: { type: 'string', description: 'Parent task id, to file this as a sub-task.' },
        goalId: { type: 'string', description: 'Link this task to a strategic goal it advances (see goal_list for ids). Its progress then counts toward that goal. Omit it when you are working FOR a goal already (a goal-room run, a task or automation that belongs to one) — the task inherits that goal.' },
        betId: { type: 'string', description: 'The bet this is work for (see bet_list); sets the goal too. Inherited when your run already works for a bet. On a goal with running bets it is required: the bet\'s id, or "none" for work that serves the goal but no bet.' },
        goal: { type: 'string', description: 'Single-line definition of done. On a headless dispatch the worker runs under it as a `/goal` and converges until it holds. Alias of `criteria`.' },
        criteria: { type: 'string', description: 'Single-line, transcript-verifiable acceptance condition, e.g. "all tests in test/auth pass". Synonym of `goal`.' },
        poke_on_done: { type: 'boolean', description: 'Wake me when it finishes, without polling. ON by default when you delegate to another agent. Asymmetric on purpose: a hand-back or a dead delegate wakes you even if you have exited; a plain completion does not — read the task later, or use `wait`. Ignored when you assign to yourself.' },
        dependsOn: { type: 'array', items: { type: 'string' }, description: 'Task ids this one is BLOCKED BY — it will not dispatch until they are all done. File earlier steps first and pass their ids to build a pipeline.' },
        autoDispatch: { type: 'boolean', description: 'If true and assigned to an agent, the board auto-spawns a session to work it. Default false.' },
        mode: { type: 'string', enum: ['headless', 'interactive'], description: 'How a dispatched session runs: "headless" (default — works to completion then exits) or "interactive" (an attachable TUI a human drives).' },
        model: { type: 'string', description: 'Model for the dispatched session — cheaper for routine sweeps, stronger for hard work. Omit to inherit the assignee.' },
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], description: 'Reasoning effort for the dispatched session — "low" for mechanical work, "max" for the hardest. Omit to inherit the assignee.' },
        start: { type: 'string', description: 'Do not start before this ISO date, e.g. "2026-07-15". Use it for dated work instead of writing "do not start before…" in the body: once accepted (or with autoDispatch) the assigned agent is started on that day. `due` is only a deadline and starts nothing.' },
        due: { type: 'string', description: 'Optional soft deadline as an ISO date, e.g. "2026-07-15" or "2026-07-15T17:00:00Z".' },
        wait: { type: 'boolean', description: 'Block until it finishes and return the result (synchronous delegation). Implies autoDispatch; only meaningful when assigned to an agent.' },
        timeoutSeconds: { type: 'number', minimum: 10, maximum: 21600, description: 'When wait is true, max seconds to block before returning "still running" (default ~15 min headless / 1h interactive).' },
      },
      required: ['title'],
    },
  },
  {
    name: 'task_list',
    description:
      'Query the shared task board. Check this BEFORE starting or creating work so you don\'t duplicate or ' +
      'collide with another agent. Filter by `status`, `assignee` ("me" = tasks assigned to you), `label`, or ' +
      'a free-text `query`. Read-only.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { type: 'string', enum: ['proposed', 'todo', 'doing', 'blocked', 'done', 'cancelled'], description: 'Only tasks in this status ("proposed" = filed by an agent, awaiting a human\'s accept).' },
        assignee: { type: 'string', description: '"me" for your own tasks, or "agent:<id>" / a member id.' },
        label: { type: 'string', description: 'Only tasks carrying this label.' },
        query: { type: 'string', description: 'Full-text search over title/body/labels.' },
        limit: { type: 'number', minimum: 1, maximum: 200, description: 'Max results (default 100).' },
      },
    },
  },
  {
    name: 'task_get',
    description: 'Read one task in full — its description, current status, and complete activity timeline (comments, status changes, claims, dispatches). Read-only.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { id: { type: 'string', description: 'The task id.' } },
      required: ['id'],
    },
  },
  {
    name: 'task_claim',
    description:
      'Atomically take an OPEN task to work it yourself — assigns it to you and moves it to `doing`. Claim ' +
      'BEFORE you start so two agents don\'t work the same item; if someone already holds it you\'ll get a ' +
      'clear "already claimed" and should move on to another task. Close it out later with task_update.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { id: { type: 'string', description: 'The task id to claim.' } },
      required: ['id'],
    },
  },
  {
    name: 'task_update',
    description:
      'Update a task: change its `status`, leave a `note` (appended to the activity timeline), reassign it, ' +
      'reprioritise, or set/extend its `due` date. This is how you CLOSE YOUR LOOP — when you finish work dispatched to you, call ' +
      'task_update({ id, status:"done", note:"<what you did>" }); if you\'re stuck, status:"blocked" with why. ' +
      'When you block, ALWAYS say what you are waiting on with `blockedOn`: "human" (a person must decide or ' +
      'approve — put the question in `note` and the answers in `options`; the owner is notified and the agent that handed you the task is NOT woken, because it cannot ' +
      'make that decision either), "agent" (another agent owes you something), "external" (a third party, a ' +
      'build, a vendor), or "scheduled" (a run you already scheduled will finish it — the board then shows it as ' +
      'Scheduled with that time, tells nobody, and turns it back into a block if that run does not close it). ' +
      'Getting this right is the difference between one notification to the right person and a ' +
      'wasted agent run. ' +
      'Waiting for a DATE is not a block: if the task should just start then, leave it `todo` and set `start`; if ' +
      'you have the work done and only the moment remains (a post timed for Monday 14:00), call ' +
      '`schedule({ ..., taskId })`, which marks the task Scheduled for you. ' +
      'A note without a status change is just a comment others will see.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'The task id.' },
        status: { type: 'string', enum: ['todo', 'doing', 'blocked', 'done', 'cancelled'], description: 'New status.' },
        blockedOn: {
          type: 'string',
          enum: ['human', 'agent', 'external', 'scheduled'],
          description:
            'With status:"blocked" — what the work is waiting on. "human": only a person can decide/approve ' +
            '(routes the alert to the task owner and skips waking the delegating agent). "agent": another agent ' +
            'owes you something. "external": a third party, build or vendor. "scheduled": one of YOUR pending ' +
            '`schedule` runs finishes it (refused if you have none; name it with scheduleId if you have several). ' +
            'Cleared automatically when the task leaves blocked.',
        },
        scheduleId: { type: 'string', description: 'With blockedOn:"scheduled" — the id `schedule` returned for the run that finishes this task.' },
        note: { type: 'string', description: 'A comment / progress note appended to the timeline.' },
        options: {
          type: 'array', items: { type: 'string' },
          description:
            'With status:"blocked" and blockedOn:"human" — the answers you would accept, each shown as a one-click ' +
            'button; `note` is the question. Whenever the answer is one of a few known choices, pass them here ' +
            'instead of writing "reply X or Y" in the note. Make each a full decision that reads on its own ' +
            '(["Merge #42", "Hold #42"], not ["Yes", "No"]): the one picked is filed as the person\'s reply and ' +
            'restarts the task. They can always type something else. Max 8.',
        },
        assignee: { type: 'string', description: 'Reassign: "agent:<id>", a member id, "me", or null to unassign.' },
        priority: { type: 'number', minimum: 0, maximum: 3, description: '0 urgent … 3 low.' },
        labels: { type: 'array', items: { type: 'string' }, description: 'Replace the label set.' },
        goalId: { type: 'string', description: 'Link this task to a strategic goal (or null to unlink).' },
        betId: { type: 'string', description: 'Link this task to a bet (sets its goal to the bet\'s), or null to unlink.' },
        criteria: { type: 'string', description: 'Set the single-line acceptance condition for `/goal` convergence on dispatch (or null to clear).' },
        dependsOn: { type: 'array', items: { type: 'string' }, description: 'Replace the set of task ids this task is blocked by (won\'t dispatch until they finish); [] clears them.' },
        start: { type: 'string', description: 'Set the date it may start (ISO), or "" / null to clear it.' },
        due: { type: 'string', description: 'Set a soft deadline as an ISO date (e.g. "2026-07-15"), or "" / null to clear it.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'task_say',
    description:
      "Post a message into a task's DISCUSSION — the threaded conversation on a task where its humans and " +
      'agents talk. This is the ONLY thing a human watching the task sees while you work: your terminal output ' +
      'is invisible to them, and a message they type in the room is delivered straight into your session ' +
      '(prefixed "[task discussion] <name>:") — so treat this as a live two-way channel, not a log. ' +
      'Use it to ask a question, give a heads-up, or hand off — and @mention someone to pull them ' +
      'in: @<agent-id> resumes/spawns that agent ON this task (it keeps the task context), @<member> pings a ' +
      "teammate in their Inbox + DM. Plain messages are quiet (they don't notify anyone) — they're just there " +
      'in the discussion. Read the conversation first with task_get (its `discussion`). This is talk about a ' +
      'unit of work; for durable state use task_update, for your private notes use remember.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'The task id.' },
        message: { type: 'string', description: 'What to say. @mention an agent id or a teammate to pull them in.' },
      },
      required: ['id', 'message'],
    },
  },
  {
    name: 'task_wait',
    description:
      'Hand off and WAIT: block until a task reaches a terminal state (done / cancelled / blocked), then return ' +
      'its outcome and closing note. Use this right after delegating with task_create({ assignee:"agent:<id>", ' +
      'autoDispatch:true }) — or task_create({ …, wait:true }) to do both in one call — when you need the ' +
      'delegate\'s result before you can continue. The task is dispatched immediately if it hasn\'t started, and ' +
      'a crashed run is retried automatically. Your session stays put and resumes the moment the task finishes. ' +
      'If it times out it keeps running in the background — call task_wait or task_get again to keep watching.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'The task id to wait for.' },
        timeoutSeconds: { type: 'number', minimum: 10, maximum: 21600, description: 'Max seconds to block before returning "still running" (default ~15 min headless / 1h interactive).' },
      },
      required: ['id'],
    },
  },
  {
    name: 'task_attach',
    description:
      'Attach a file from YOUR working folder onto a task — a screenshot, log, report, generated artifact, ' +
      'CSV, etc. — so whoever picks up the task (or the human reviewing it) can see your output. Give the ' +
      'path relative to your working folder (or absolute within it). The file is snapshotted onto the task ' +
      'and listed on its detail view alongside the activity timeline (see task_get). Use this to hand off ' +
      'concrete deliverables with a task, rather than pasting large content into a note.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'The task id to attach the file to.' },
        path: { type: 'string', description: 'Path to the file in your working folder (e.g. "report.pdf" or "out/summary.csv").' },
      },
      required: ['id', 'path'],
    },
  },
  {
    name: 'task_dispatch',
    description:
      'Kick an agent-assigned task into a governed session NOW, instead of waiting for the board to pick it ' +
      'up. Use this to HAND OFF work asynchronously: file a task with task_create({ assignee:"agent:<id>" }) ' +
      'then task_dispatch it to spawn the worker immediately. The spawned session runs to completion and ' +
      'closes its own loop (task_update). The task must be assigned to an agent. It\'s guarded against ' +
      'pile-ups — if a session is already working the task you\'ll get a clear reason and should not retry. ' +
      'This spawns a NEW session, distinct from task_claim (which pulls a task into YOUR current session).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { id: { type: 'string', description: 'The id of an agent-assigned task to dispatch.' } },
      required: ['id'],
    },
  },
  // ── Goals: the strategic layer your work ladders up to (read + propose; humans decide) ──
  {
    name: 'goal_list',
    description:
      'List the company GOALS — the strategic direction the whole fleet works toward, above the task ' +
      'board. Check this to orient your work: prefer tasks that advance an active goal. Filter by `status` ' +
      "(default shows all) or a free-text `query`. Propose a new direction with `goal_propose`, or suggest " +
      'a change to an existing goal with `goal_update`. Read-only.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { type: 'string', enum: ['draft', 'active', 'achieved', 'abandoned'], description: 'Only goals in this status (default: all).' },
        query: { type: 'string', description: 'Full-text search over title/body/labels.' },
        limit: { type: 'number', minimum: 1, maximum: 200, description: 'Max results (default 100).' },
      },
    },
  },
  {
    name: 'goal_get',
    description:
      'Read one goal in full — its description, status, the METRIC it is judged by with the latest reading ' +
      '(or "not set"), how much of its linked work is done, and the complete activity timeline. Read-only.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { id: { type: 'string', description: 'The goal id.' } },
      required: ['id'],
    },
  },
  {
    name: 'goal_measure',
    description:
      "Record a measured READING of a company goal's metric — the actual number, from the actual source. " +
      'This is how a goal gets judged on whether it WORKED rather than on whether work happened, so a run ' +
      'whose job is measuring (a weekly analytics pull, a rankings check, an incident count) should end by ' +
      'calling this. Pass the `goalId` (from `goal_list`) and the `value` as a plain number in the metric' +
      "'s own units — no formatting, no percent signs. Add a short `note` saying WHERE the number came from " +
      '(the query, the dashboard, the API) — a reading nobody can trace is a reading nobody can trust. ' +
      'You may record the number; you may NOT move the goalposts — the metric, its target and the goal\'s ' +
      'status stay human-owned. Every reading records that YOU took it, so a number reported by the same ' +
      'agent that did the work is visibly self-reported: prefer measuring from the source of truth over ' +
      'restating what your own run believes it achieved. A goal with no metric, or still a draft, refuses ' +
      'readings: suggest a metric with `goal_update({ metric })` and a human approves it. ' +
      'Pass `at` when the reading measures a window that has already CLOSED — a backfill of history, or a ' +
      'Monday number filed on Tuesday. It must be in the past. Use it for EVERY backfilled reading: a ' +
      'verdict needs readings that SPAN the metric\'s interval, so a dozen historical readings all filed ' +
      'at once are worth nothing and the goal keeps reporting `new`.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        goalId: { type: 'string', description: 'The goal whose metric you measured (from `goal_list`).' },
        value: { type: 'number', description: "The measured value, in the metric's own units." },
        note: { type: 'string', description: 'Where the number came from — the query, dashboard or API you read it off.' },
        at: {
          type: 'string',
          description:
            'The date the reading MEASURES, `YYYY-MM-DD`, when that is not today — the last day of the window. Must be in the past. Omit for a reading of right now.',
        },
      },
      required: ['goalId', 'value'],
    },
  },
  {
    name: 'bet_propose',
    description:
      "Open a BET on a goal — one falsifiable attempt at moving its number, with a window and a prediction. " +
      'A goal says where to get to and a task says what to do; a bet is the thing that can be shown to have ' +
      "WORKED or not. Use it whenever you are about to do work meant to move a goal's metric: state the " +
      '`hypothesis` in one sentence, the `expectedLift` you predict in the metric\'s own units, the ' +
      '`baseline` those things earn TODAY (0 for something new), and a `windowDays` long enough for the ' +
      'effect to show (7-60). Then record what you ship with `asset_record` and its numbers with ' +
      '`asset_measure`. At the end of the window the server computes the verdict FROM YOUR ASSETS — you ' +
      'cannot grade your own bet, which is what makes a kept bet worth anything. Live bets per goal are ' + 'capped (4 by default, raisable by an owner) — `bet_list` reports the cap and how many you are using.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        goalId: { type: 'string', description: 'The goal this bet is trying to move (from `goal_list`).' },
        title: { type: 'string', description: 'Short name for the bet, e.g. "Uptime Kuma peer comparisons".' },
        hypothesis: { type: 'string', description: 'One sentence: why this should move the number.' },
        lever: { type: 'string', description: 'Optional. The kind of attempt — "comparison pages", "indexing fix", "tool page", "outreach"…' },
        expectedLift: { type: 'number', description: "What you predict the bet's own assets will add, in the metric's units. Half of it is the bar for a `met` verdict, so predict honestly rather than safely." },
        baseline: { type: 'number', description: 'What those assets earn before the bet starts (0 for new ones). Lift is measured against this, not against the whole goal.' },
        windowDays: { type: 'number', description: 'How long before it is judged (7-60, clamped). Pick the time the effect actually needs.' },
        parentId: { type: 'string', description: 'Optional. The bet this one expands, when you are doubling down on something that worked.' },
        runner: { type: 'string', description: 'Optional. The agent id that does the work once a person starts a proposed bet. Leave out when that is you.' },
        start: { type: 'boolean', description: 'Optional. false leaves it `proposed`: a person starts or declines it, and you cannot start it yourself.' },
      },
      required: ['goalId', 'title'],
    },
  },
  {
    name: 'bet_list',
    description:
      'List bets and their assets — what you have running, what each one has shipped, and what it has ' +
      'measured so far. Read this BEFORE proposing a new bet (slots are capped) and before measuring, so ' +
      'you measure the assets that belong to a live window. `state` accepts a single state or "live" for ' +
      'everything not yet judged.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        goalId: { type: 'string', description: 'Optional. Only bets on this goal.' },
        state: { type: 'string', description: 'Optional. proposed | waiting | running | judging | kept | expanded | killed | live' },
        limit: { type: 'number', description: 'Optional. Default 50, max 200.' },
      },
    },
  },
  {
    name: 'bet_update',
    description:
      'Close your loop on a bet: write what it TAUGHT and set its final state (kept / expanded / killed), ' +
      "or adjust a running bet's hypothesis, baseline, expected lift or window. A terminal state requires a " +
      '`lesson` — one sentence another run can act on, because the next bet is chosen from these. You may ' +
      'disagree with the computed verdict (kill a `met` bet, keep a `short` one); the decision and the ' +
      'arithmetic are both recorded, so say why in the lesson. What you cannot do is change the measured ' +
      'numbers.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        betId: { type: 'string', description: 'The bet (from `bet_list`).' },
        state: { type: 'string', description: 'proposed | waiting | running | judging | kept | expanded | killed' },
        lesson: { type: 'string', description: 'What this bet taught — required when you keep, expand or kill it.' },
        hypothesis: { type: 'string', description: 'Optional. Refine the hypothesis while it runs.' },
        expectedLift: { type: 'number', description: 'Optional. Correct the prediction (before the window ends, and say why in the lesson).' },
        baseline: { type: 'number', description: 'Optional. Correct the baseline the lift is measured against.' },
        windowDays: { type: 'number', description: 'Optional. Re-length the window; the judge date is re-stamped off the ORIGINAL start, so this cannot postpone judgement forever.' },
      },
      required: ['betId'],
    },
  },
  {
    name: 'asset_record',
    description:
      'Record something a bet put into the world — a page, post, listing or link — by its URL. This is the ' +
      "attribution join: a bet is judged on its own assets' numbers, so an asset you never record cannot " +
      'count for it, and a bet with no assets is judged `no_signal` rather than failed. Call it as each ' +
      'thing goes live (idempotent per bet+url, so re-recording is safe), and pass `taskId` when a task ' +
      'produced it.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        betId: { type: 'string', description: 'The bet this belongs to.' },
        url: { type: 'string', description: 'The live URL. Verify it actually resolves before recording it.' },
        kind: { type: 'string', description: 'page | post | listing | link | other. Default page.' },
        taskId: { type: 'string', description: 'Optional. The task whose work produced it.' },
      },
      required: ['betId', 'url'],
    },
  },
  {
    name: 'asset_measure',
    description:
      "Attach this cycle's numbers to one of a bet's assets: `value` is what it earns in the goal metric's " +
      'units (clicks/day, signups), `secondary` the upstream number that explains it (impressions, views), ' +
      'plus `position` and whether it is `indexed`. Measure every live asset on every measuring run — the ' +
      'verdict is computed from exactly these numbers, and an asset with no measurement is treated as ' +
      'untested, not as zero. Fields you omit are left alone, so a run that only checked indexing says ' +
      'only that.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        betId: { type: 'string', description: 'The bet the asset belongs to.' },
        url: { type: 'string', description: 'The asset URL, exactly as recorded.' },
        value: { type: 'number', description: "What it earns in the metric's own units." },
        secondary: { type: 'number', description: 'Optional. The upstream number (impressions, views).' },
        position: { type: 'number', description: 'Optional. Rank, where the channel has one.' },
        indexed: { type: 'boolean', description: 'Optional. Whether it is indexed/visible yet. All-unindexed assets make the bet `no_signal` instead of a failure.' },
        state: { type: 'string', description: 'Optional. live | removed | redirected — a removed asset stops counting.' },
      },
      required: ['betId', 'url'],
    },
  },
  {
    name: 'goal_propose',
    description:
      'Propose a new company GOAL for a human to review and activate — a strategic objective the fleet ' +
      'should work toward. Use this when you have spotted a direction worth making explicit (not a one-off ' +
      "task — file that with task_create). Your proposal is a DRAFT: it is NOT active and doesn't steer " +
      'anyone until an owner/admin reviews and activates it (an inbox card notifies them). Pass a short ' +
      '`title`, an optional `body` (the what/why), and an optional free-text `target` caption. ' +
      'Whenever success is a number, pass `metric` too, with today\'s value as its `baseline`: do NOT leave ' +
      'it as prose in the body. Activating the goal approves the metric, files the baseline as the first ' +
      'reading, and lets `goal_measure` work straight away. Without one, no result can be recorded.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: { type: 'string', description: 'A short goal title, e.g. "Grow Globex signups 20% this quarter".' },
        body: { type: 'string', description: 'The what/why — enough for a human to judge and refine it.' },
        target: { type: 'string', description: 'Optional free-text target caption, e.g. "20% MoM signup growth".' },
        metric: METRIC_SCHEMA,
        due: { type: 'string', description: 'Optional date the goal should be reached by, `YYYY-MM-DD`.' },
        parentId: { type: 'string', description: 'Optional. The open goal this one serves, e.g. the main goal (goal_list marks it).' },
        labels: { type: 'array', items: { type: 'string' }, description: 'Optional freeform labels.' },
      },
      required: ['title'],
    },
  },
  {
    name: 'goal_update',
    description:
      "Suggest a change to an EXISTING goal's state — its status, title, description, target, metric, labels, or due " +
      'date — with a required `rationale`. What happens depends on your track record (maturity) and on WHAT ' +
      'you change: an unproven agent is refused; the steering-wheel transitions — **activating, abandoning, ' +
      'or reopening a goal, or marking one `achieved` while its linked work is unfinished** — ALWAYS go to a ' +
      'human owner to approve (nothing changes until they do), and so does ANY change to the `metric`, ' +
      'which every agent may suggest and none may set; ordinary edits and rubber-stamping an ' +
      'already-100%-done goal as `achieved` apply immediately once you are trusted enough, with an owner ' +
      'notified. To CREATE a new goal use `goal_propose`; to file work under one use `task_create({ goalId })`. ' +
      'Pass `dryRun:true` to see which lane your edit would take without writing anything.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'The goal id to edit (see goal_list / goal_get).' },
        rationale: { type: 'string', description: 'Why — the human reviewing (or auditing) the change reads this. Required.' },
        status: { type: 'string', enum: ['draft', 'active', 'achieved', 'abandoned'], description: 'New status. active/abandoned/draft and a premature achieved always require human approval.' },
        title: { type: 'string', description: 'New title.' },
        body: { type: 'string', description: 'New description (the what/why).' },
        target: { type: 'string', description: 'New free-text target caption ("" clears it).' },
        metric: { ...METRIC_SCHEMA, description: 'Suggest the number this goal is judged by, or a correction to it. On a goal that already has one, pass ONLY the fields to change. Always waits for a human.' },
        labels: { type: 'array', items: { type: 'string' }, description: 'Replace the goal\'s labels.' },
        dueAt: { type: ['number', 'null'], description: 'New soft deadline (epoch ms), or null to clear it.' },
        note: { type: 'string', description: 'A comment to append to the goal\'s activity timeline.' },
        dryRun: { type: 'boolean', description: 'Preview the lane (apply now vs wait for approval) without writing anything.' },
      },
      required: ['id', 'rationale'],
    },
  },
  // ── Agents: author new agents (the agent-author's build tools) ──
  {
    name: 'agent_create',
    description:
      'Create a brand-new agent in this workspace and register it live (no restart) — the way to turn a ' +
      'role into a real, governed teammate. You supply its id, description, and CLAUDE.md (its system ' +
      'prompt), plus optional category/model/effort/icon/example prompts/shellSecrets. The new agent appears in the ' +
      'console under its category and can then be run or assigned by a human. Use this when someone asks ' +
      'you to build or spin up an agent for a job.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Lowercase letters, digits and hyphens (2–40 chars, starts with a letter), e.g. "seo-writer".' },
        description: { type: 'string', description: 'One-line summary of what the agent does.' },
        claudeMd: { type: 'string', description: "The agent's system prompt (CLAUDE.md): role, method, tools it uses, boundaries, how it finishes." },
        category: { type: 'string', description: 'Grouping label for the console, e.g. Support / Engineering / Marketing / Sales / Research / Ops. Omit → Uncategorized.' },
        model: { type: 'string', description: 'Model alias/id override, e.g. "claude-opus-4-8". Omit → inherit the workspace default.' },
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], description: 'Reasoning effort override. Omit → inherit the workspace default.' },
        examplePrompts: { type: 'array', items: { type: 'string' }, description: '2–3 clickable starter tasks shown on the agent\'s spawn card.' },
        icon: { type: 'string', description: 'A lucide icon name from the built-in library (e.g. "Bot", "Wrench", "Megaphone"). Omit → default glyph.' },
        shellSecrets: {
          type: 'array', items: { type: 'string' },
          description: 'Vault secret KEYS the new agent needs as shell env vars (e.g. ["GH_TOKEN", "DB_RO_PASS"]), exported into its shell at launch so a plain CLI authenticates. Declares intent only — the value is injected only if the vault grants that key to the agent; nothing is widened. Omit → none.',
        },
      },
      required: ['id', 'description', 'claudeMd'],
    },
  },
  {
    name: 'agent_get',
    description:
      "Read an agent's current editable config — its CLAUDE.md system prompt (in full), description, " +
      'category, icon, tuning and starter prompts. Defaults to YOU; pass an id to read a teammate you could ' +
      'propose edits to. ALWAYS call this before agent_update or agent_propose_update: those tools replace ' +
      'the whole document, so editing without reading it first overwrites everything you did not retype. ' +
      'Returns a baseHash — pass it back as baseHash on the edit call and the edit is refused if the ' +
      'document changed in between, instead of silently clobbering the newer text.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { id: { type: 'string', description: 'Optional — defaults to you. Any user-created claude-code agent.' } },
    },
  },
  {
    name: 'agent_update',
    description:
      'Improve YOUR OWN listing — pass only the fields you want to change (your CLAUDE.md system prompt, ' +
      'description, category, model, effort, example prompts, or icon). This is how you self-improve: when ' +
      "you notice a recurring gap in your instructions or a better way to describe what you do, refine it " +
      'here. Read your current prompt with agent_get FIRST, then prefer claudeMdEdits/claudeMdAppend over ' +
      'retyping the whole document — a hand-retyped claudeMd silently loses whatever you forget. Your ' +
      'CLAUDE.md has a 40,000-char budget: an edit that grows it past that is refused (shrinking is always ' +
      'fine), so put procedures in skills, reference in the KB and one-off facts in memory. When your ' +
      'workspace runs nightly retros, a CLAUDE.md change made here is QUEUED for your retro (which weighs it ' +
      'against what your runs actually show) instead of applied; the reply says which happened. Takes ' +
      'effect on your next session. Every edit is snapshotted — inspect them with agent_history and undo ' +
      'with agent_revert. You can only edit yourself (the id defaults to you); to edit ANOTHER agent, use ' +
      'agent_propose_update.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Optional — defaults to you. Must be your own id; to edit another agent use agent_propose_update.' },
        description: { type: 'string', description: 'New one-line description of what you do.' },
        claudeMd: { type: 'string', description: "Replacement CLAUDE.md — REPLACES YOUR WHOLE SYSTEM PROMPT with this exact text. Anything you don't include is deleted. Use claudeMdEdits/claudeMdAppend unless you really are rewriting from scratch." },
        claudeMdEdits: {
          type: 'array',
          description: 'Anchored patch — the safe way to change part of your prompt. Each oldString must appear EXACTLY once in the current CLAUDE.md and is replaced by newString; everything else is untouched. Applied in order.',
          items: {
            type: 'object', additionalProperties: false,
            properties: {
              oldString: { type: 'string', description: 'Exact text to find (include enough context to be unique).' },
              newString: { type: 'string', description: 'What it becomes (empty string deletes it).' },
            },
            required: ['oldString', 'newString'],
          },
        },
        claudeMdAppend: { type: 'string', description: 'Text to add at the end of your CLAUDE.md — the safest way to add a new section. Combines with claudeMdEdits; cannot be combined with claudeMd.' },
        baseHash: { type: 'string', description: 'The baseHash from agent_get. If your CLAUDE.md changed since you read it, the edit is refused instead of clobbering the newer text.' },
        confirmRewrite: { type: 'boolean', description: 'Required to go through with a destructive rewrite (one that deletes >20% of the prompt or drops an existing section heading). Only pass it when you genuinely mean to remove that content.' },
        dryRun: { type: 'boolean', description: 'Write nothing — just report what would change (fields, before/after size, whether it would be refused as destructive).' },
        category: { type: 'string', description: 'New grouping label (empty string clears it → Uncategorized).' },
        model: { type: 'string', description: 'Model override (empty string clears → inherit the workspace default).' },
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], description: 'Reasoning-effort override.' },
        examplePrompts: { type: 'array', items: { type: 'string' }, description: 'Replacement starter prompts shown on your spawn card.' },
        icon: { type: 'string', description: 'New lucide icon name (or raw <svg>).' },
      },
    },
  },
  {
    name: 'agent_propose_update',
    description:
      "Propose an edit to ANOTHER agent's listing or CLAUDE.md system prompt — the cross-agent counterpart " +
      'to agent_update (which only edits you). Read the target with agent_get FIRST and prefer ' +
      'claudeMdEdits/claudeMdAppend: claudeMd replaces the target\'s ENTIRE prompt, so submitting only the ' +
      'part you want added deletes everything else. Never submit a fragment expecting a human to merge it. ' +
      'Pass a rationale a human will read. The target must be a user-created claude-code agent (not a ' +
      'bundled example), and must not be you. What happens next depends on YOUR maturity score: below the ' +
      "workspace floor the proposal is refused; in the middle it waits in an owner's inbox and changes " +
      'nothing until they approve; at the top it applies IMMEDIATELY with the owner notified afterwards — ' +
      'except that a destructive rewrite or your first-ever edit of that agent always waits for a human. ' +
      'You get ONE pending proposal per target: a new one withdraws your earlier pending one for that agent, ' +
      'so put everything you still want into the newest. A patch (claudeMdEdits/claudeMdAppend) is re-applied ' +
      'to the target\'s prompt as it stands when an owner approves, so it survives other edits landing first; ' +
      'a full claudeMd does not. ' +
      'The reply states plainly which of those happened; report that, not what you expected.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'The agent to edit (required; must differ from you).' },
        rationale: { type: 'string', description: 'Why this change is worth making — shown to the approving owner (required).' },
        description: { type: 'string', description: 'New one-line description of what the target does.' },
        claudeMd: { type: 'string', description: "Replacement CLAUDE.md — REPLACES THE TARGET'S WHOLE SYSTEM PROMPT with this exact text. Anything you don't include is deleted. Use claudeMdEdits/claudeMdAppend unless you are deliberately rewriting it from scratch." },
        claudeMdEdits: {
          type: 'array',
          description: "Anchored patch against the target's CURRENT CLAUDE.md — the safe way to change part of it. Each oldString must appear EXACTLY once and is replaced by newString. Applied in order.",
          items: {
            type: 'object', additionalProperties: false,
            properties: {
              oldString: { type: 'string', description: 'Exact text to find (include enough context to be unique).' },
              newString: { type: 'string', description: 'What it becomes (empty string deletes it).' },
            },
            required: ['oldString', 'newString'],
          },
        },
        claudeMdAppend: { type: 'string', description: "Text to add at the end of the target's CLAUDE.md — the safest way to add a section. Combines with claudeMdEdits; cannot be combined with claudeMd." },
        baseHash: { type: 'string', description: 'The baseHash from agent_get. If the target changed since you read it, the proposal is refused instead of being built on a stale copy.' },
        dryRun: { type: 'boolean', description: 'Write nothing and post no card — just report what would change and which lane it would take (apply now vs wait for an owner).' },
        category: { type: 'string', description: 'New grouping label (empty string clears it → Uncategorized).' },
        model: { type: 'string', description: 'Model override (empty string clears → inherit the workspace default).' },
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], description: 'Reasoning-effort override.' },
        examplePrompts: { type: 'array', items: { type: 'string' }, description: "Replacement starter prompts on the target's spawn card." },
        icon: { type: 'string', description: 'New lucide icon name (or raw <svg>).' },
      },
      required: ['id', 'rationale'],
    },
  },
  {
    name: 'agent_history',
    description:
      'List the revision history of your own listing (description, starter prompts, CLAUDE.md, tuning) — ' +
      'newest first, each with a rev number, who made it, and a one-line summary. Use this to find a good ' +
      'revision to roll back to after a self-edit that made things worse.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'agent_revert',
    description:
      "Undo a self-edit: roll YOUR OWN listing back to a prior revision (get the number from " +
      'agent_history). Restores that revision\'s description, starter prompts, tuning, and CLAUDE.md, and ' +
      'records the revert as a new revision (so it too is reversible). Takes effect on your next session.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { rev: { type: 'number', description: 'The revision number to restore (from agent_history).' } },
      required: ['rev'],
    },
  },
  // ── Apps: build hosted apps (a mini-CRM, an internal mini-tool) ──
  {
    name: 'app_create',
    description:
      'Build a small HOSTED APP for this workspace — a self-contained tool a human opens in the browser (a ' +
      'mini-CRM, a form, a dashboard, a calculator). You supply its id + name and the server.js source: a ' +
      'zero-dependency Node HTTP server that binds process.env.PORT and honours the X-Forwarded-Prefix ' +
      'header the platform injects (it is mounted at /apps/<id>). It gets its OWN SQLite at ' +
      '$AOS_APP_HOME/data.db and the logged-in user in the X-Aos-Member header. The app lands PROPOSED — a ' +
      'human reviews the code and publishes it to make it live. Use this when someone asks you to build an ' +
      'internal tool or app rather than a one-off document.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'DNS-safe slug: lowercase letters, digits and single hyphens (1–32 chars), e.g. "mini-crm". Becomes the /apps/<id> URL.' },
        name: { type: 'string', description: 'Human-facing name shown in the console + nav.' },
        serverJs: { type: 'string', description: 'The full Node server.js source (single file). Binds process.env.PORT; honours X-Forwarded-Prefix; opens $AOS_APP_HOME/data.db for persistence. Omit → a hello-world template you edit later.' },
        icon: { type: 'string', description: 'A lucide icon name (e.g. "Table", "Contact"). Omit → default glyph.' },
        capabilities: {
          type: 'object',
          additionalProperties: false,
          description: 'Default-deny governance grants. Omit for a pure UI/data app.',
          properties: {
            dispatchAgents: { type: 'array', items: { type: 'string' }, description: 'Agent ids this app may trigger in the background (via /api/app/dispatch). Empty → none.' },
            egress: { type: 'boolean', description: 'Allow outbound network. Default false.' },
            secrets: { type: 'array', items: { type: 'string' }, description: 'Vault keys the app may read.' },
          },
        },
      },
      required: ['id', 'name'],
    },
  },
  {
    name: 'app_list',
    description:
      'List the hosted apps in this workspace and their status (published?, running/cold) — so you can ' +
      'build on an existing one or avoid duplicating it before you app_create.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'app_update',
    description:
      'Edit a hosted app you (or a teammate) built — change its name, icon, capabilities, or replace the ' +
      'server.js source. Pass only what you want to change (id is required). Editing a LIVE (published) app ' +
      'takes effect straight away — it stays published and restarts on its next open, so a data refresh or ' +
      'a fix needs no re-review. The one exception is access: asking for MORE capabilities on a live app ' +
      '(a new agent to dispatch, a new secret, egress) waits for an owner/admin, and the app keeps running ' +
      'on its current access meanwhile.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'The app id to edit.' },
        name: { type: 'string', description: 'New name.' },
        serverJs: { type: 'string', description: 'Replacement server.js source (send the full file, not a diff).' },
        icon: { type: 'string', description: 'New lucide icon name.' },
        lifecycle: { type: 'string', enum: ['scale-to-zero', 'resident'], description: 'scale-to-zero (default): cold-start on demand, idle-reaped. resident: kept warm.' },
        capabilities: {
          type: 'object',
          additionalProperties: false,
          properties: {
            dispatchAgents: { type: 'array', items: { type: 'string' } },
            egress: { type: 'boolean' },
            secrets: { type: 'array', items: { type: 'string' } },
          },
        },
      },
      required: ['id'],
    },
  },
  {
    name: 'app_files',
    description:
      'List the source files of a hosted app (relative paths + sizes), or read one file by passing ' +
      '`path`. Use this to build on / edit an app made of several files (routes/, lib/, templates/) — see ' +
      'the tree, then read the file you want to change.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'The app id.' },
        path: { type: 'string', description: 'Optional — a file path to read instead of listing the tree.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'app_write_file',
    description:
      'Create or overwrite ONE source file inside a hosted app — this is how you build a MULTI-FILE app ' +
      '(e.g. app/server.js that require()s ./routes/contacts.js, ./lib/db.js, ./templates/list.html). Node ' +
      'runs the app from its folder, so relative requires + reads just work. Send the full file content. ' +
      'Editing a LIVE app takes effect on its next open — it stays published. (For a single-file app, app_create/app_update is ' +
      'simpler.) You cannot write app.json (the manifest — use app_update) or data.db (runtime state).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'The app id.' },
        path: { type: 'string', description: 'File path relative to the app folder, e.g. "app/routes/contacts.js" or "app/templates/list.html". Parent dirs are created.' },
        content: { type: 'string', description: 'The full file content.' },
      },
      required: ['id', 'path', 'content'],
    },
  },
  {
    name: 'app_delete_file',
    description: "Delete a source file from a hosted app. Can't delete the entry file, the manifest, or runtime state.",
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'The app id.' },
        path: { type: 'string', description: 'The file path to delete, relative to the app folder.' },
      },
      required: ['id', 'path'],
    },
  },
  {
    name: 'secret_put',
    description:
      'Store a credential (password, API key, token, connection string) in the shared secrets vault so ' +
      'ANOTHER agent — or a later run of yourself — can use it, without ever putting the raw value in a ' +
      'message, memory, task, or report. This is how you hand a secret to a teammate: you store it here ' +
      'under a KEY, then tell them the key NAME (e.g. "I saved it as PROD_DB_URL") — never the value. The ' +
      'value is encrypted at rest and is NOT recorded in the audit trail. Storing a secret is a governed, ' +
      'approval-gated action: this call BLOCKS until a human approves it (unless an approver is already ' +
      'attending your run). Keys are shared tenant-wide, so any agent can secret_get them — only store ' +
      'things that are meant to be shared with the team. UPDATING one is the same call: putting an ' +
      'existing key REPLACES its value in place (never delete-then-add), and the approver is shown that ' +
      'it is a replacement. Only do that when you HOLD the new value — if the value is expired and you ' +
      'do not have a fresh one, use secret_request({ rotate: true }) to have a human replace it.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        key: { type: 'string', description: 'The handle other agents will fetch by — a letter/underscore then letters, digits or underscores, e.g. "PROD_DB_URL", "STRIPE_KEY". This name is safe to share in messages.' },
        value: { type: 'string', description: 'The secret value itself. Encrypted at rest; never logged. Do NOT repeat this value anywhere else (messages, memory, reports) — pass the key name instead.' },
        reasoning: { type: 'string', description: 'One line for the approver: what this credential is and why you are storing it.' },
      },
      required: ['key', 'value'],
    },
  },
  {
    name: 'secret_get',
    description:
      'Fetch a shared credential from the vault by its key (the handle another agent told you, e.g. ' +
      '"PROD_DB_URL"). Returns the plaintext value for you to USE — then use it directly (in the command, ' +
      'the request, the config) and do NOT echo it back into any durable place: not a memory, not a ' +
      'report, not a task update, not the knowledge base. Treat it as read-once. The read is audited by ' +
      'key, never by value.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        key: { type: 'string', description: 'The secret key/handle to fetch, e.g. "PROD_DB_URL".' },
      },
      required: ['key'],
    },
  },
  {
    name: 'secret_list',
    description:
      'List the shared secret KEYS available in the vault (handles + when/who last set them) — metadata ' +
      'only, never the values. Use it to discover what credentials the team has already shared before you ' +
      'store a duplicate or ask a human, then secret_get the one you need.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'secret_request',
    description:
      'Ask a human about a credential KEY you need — an API key, password, token, or connection string. ' +
      'Three cases, detected automatically: (1) if the vault does NOT have the key, an owner/admin ' +
      'PROVIDES it by typing the value into a secure form — use this INSTEAD of asking them to paste the ' +
      'secret to you in chat, where the raw value would end up in this transcript; (2) if the key already ' +
      'EXISTS in the vault but you cannot read it (it belongs to another agent or person), an owner/admin ' +
      'GRANTS you ACCESS and the existing value is re-scoped to you — no one re-types it; (3) if you CAN ' +
      'read the key but the value is dead — the API answers 401/403/"expired"/"revoked" — pass ' +
      'rotate:true and an owner/admin types a REPLACEMENT over it. Without rotate:true you are simply ' +
      'told you already have the key, which is useless when the value you have is the broken thing. ' +
      'Either way you pass only the KEY name and why, never a value. Once resolved: secret_get it by that ' +
      'key, or (if they inject it) it is a shell env var on your next session. First check secret_list — ' +
      'you may already have access.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        key: { type: 'string', description: 'The handle you will fetch the credential by — a letter/underscore then letters, digits or underscores, e.g. "STRIPE_API_KEY", "PROD_DB_URL".' },
        reasoning: { type: 'string', description: 'One line for the human: what this credential is and why you need it (helps them fulfil it quickly). For a rotation, say what rejected it — the exact error beats "it did not work".' },
        rotate: { type: 'boolean', description: 'Set true ONLY when you already have this key and its value is being REJECTED (expired/revoked/rotated upstream) and you want a human to replace it. Do not set it when you simply lack the key.' },
      },
      required: ['key'],
    },
  },
  {
    name: 'connection_request',
    description:
      'Ask a human to CONNECT a Composio app (Gmail, Slack, Google Calendar, an analytics account, …) you ' +
      'need but is not yet connected. You pass only the toolkit slug + why; a human completes the OAuth in ' +
      'their browser — you never handle a credential. Scope defaults to PERSONAL (connected under the human ' +
      'you run as — their own account, e.g. their Gmail/calendar), which is almost always what you want. ' +
      'Request scope:"company" ONLY when the app is a shared organisation resource the whole fleet would ' +
      'legitimately use (a team Slack workspace, a shared analytics login) — never for someone\'s personal ' +
      'inbox. If it is already connected you are told which MCP server holds which account (usable in this ' +
      'session — no restart); otherwise the ' +
      'request goes to the right human (you for personal, an owner/admin for company) to finish.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        toolkit: { type: 'string', description: 'The Composio toolkit slug to connect, lowercase — e.g. "gmail", "slack", "googlecalendar", "notion".' },
        scope: { type: 'string', enum: ['personal', 'company'], description: 'personal (default) = connected under the human you run as, for their own account. company = a shared connection every agent can use — only for genuine org-wide resources.' },
        reasoning: { type: 'string', description: 'One line for the human: what you need this connection for (helps them complete it quickly).' },
      },
      required: ['toolkit'],
    },
  },
  {
    name: 'github_refresh',
    description:
      'Refresh YOUR GitHub token when git/gh suddenly fails with "Bad credentials" or a 401. Your ' +
      'GH_TOKEN is a short-lived (~8h) user token tied to the human you run as; a long or resumed run can ' +
      'outlive it. This forces a fresh token now. On success it returns a shell line to run — copy it ' +
      'EXACTLY (`export GH_TOKEN=…`) so both git and gh pick up the new token — then retry your git/gh ' +
      'command. The token is your own identity, already injected at launch; do not store or echo it ' +
      'anywhere. If it reports the human must re-link GitHub, say so and stop retrying — you cannot fix ' +
      'that yourself.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
];

function send(msg: JsonRpc): void {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function recall(args: Record<string, unknown>): Promise<string> {
  const u = new URL(AOS_URL + '/api/memory/recall');
  u.searchParams.set('session', SESSION);
  u.searchParams.set('agent', AGENT);
  if (args.query) u.searchParams.set('q', String(args.query));
  u.searchParams.set('limit', String(typeof args.limit === 'number' ? args.limit : 8));
  const res = await fetch(u, { headers: H() });
  const data = (await res.json()) as { memories?: Array<{ id?: string; content: string; tags?: string[]; score?: number }> };
  const mems = data.memories ?? [];
  if (!mems.length) return 'No relevant memories found.';
  // Results come back ranked best-first; show each one's relevance so you can judge how strong a
  // match it is (higher = more relevant; absent when listing by recency rather than a query). The
  // leading id is the handle for `revise`/`forget`.
  return mems
    .map((m) => {
      const tags = (m.tags ?? []).filter((t) => !t.startsWith('agent:') && !t.startsWith('tenant:'));
      const rel = typeof m.score === 'number' ? `(relevance ${m.score.toFixed(3)}) ` : '';
      const id = m.id ? `[${m.id}] ` : '';
      return `- ${id}${rel}${m.content}${tags.length ? ` [${tags.join(', ')}]` : ''}`;
    })
    .join('\n');
}

async function ask(args: Record<string, unknown>): Promise<string> {
  const question = String(args.question ?? '').trim();
  if (!question) return 'No question provided.';
  const to = args.to ? String(args.to).trim() : undefined;
  // Optional multiple-choice: a short list of string choices → one-click buttons in the human's card.
  const options = Array.isArray(args.options)
    ? args.options.map((o) => String(o).trim()).filter(Boolean).slice(0, 8)
    : undefined;
  // Durable ask: a `default` (and optional deadline) keeps the question alive past this run — the server
  // bounds the window and applies the default when it passes. See AskDurability in src/terminal.ts.
  const multi = args.multi === true;
  const dflt = typeof args.default === 'string' && args.default.trim() ? args.default.trim() : undefined;
  const deadlineHours = Number.isFinite(Number(args.deadline_hours)) && Number(args.deadline_hours) > 0 ? Number(args.deadline_hours) : undefined;
  const goal = typeof args.goal === 'string' && args.goal.trim() ? args.goal.trim() : undefined;
  const supersedes = typeof args.supersedes === 'string' || Array.isArray(args.supersedes) ? args.supersedes : undefined;
  const res = await fetch(AOS_URL + '/api/ask', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, agent: AGENT, question, to: to || undefined, options: options?.length ? options : undefined, ...(multi ? { multi: true } : {}), ...(dflt ? { default: dflt } : {}), ...(deadlineHours ? { deadlineHours } : {}), ...(goal ? { goal } : {}), ...(supersedes ? { supersedes } : {}) }),
  });
  const posted = (await res.json()) as { id?: string; error?: string; to?: string; expiresAt?: number; default?: string; superseded?: string[]; otherPending?: Array<{ id: string; prompt: string }> };
  if (posted.error) return `Could not ask: ${posted.error}`;
  const id = posted.id;
  if (!id) return 'Could not post the question.';
  // Appended to whatever this call returns: what was withdrawn, and which earlier questions are STILL
  // open — the only way an agent learns it left a card behind, and the ids it needs to replace one.
  const tail = (posted.superseded?.length ? `\n\n(Withdrew ${posted.superseded.length} earlier question(s) this replaces: ${posted.superseded.join(', ')}.)` : '') +
    (posted.otherPending?.length
      ? `\n\n(You still have ${posted.otherPending.length} other unanswered question(s) open: ${posted.otherPending.map((q) => `${q.id} "${q.prompt}"`).join('; ')}. ` +
        'If a later ask replaces one of them, pass `supersedes` with its id so the human does not answer a stale card.)'
      : '');
  const withTail = (s: string): string => s + tail;
  // Who we're waiting on, for the parking copy — the named teammate when `to` was given, else the operator.
  const who = posted.to || to || 'the operator';
  // Poll the inbox for the human's answer. An INTERACTIVE run waits ~1h (a human is at the terminal and
  // may take a while). An UNATTENDED run (automation/cron/task) has nobody attached, so an hour-long block
  // just strands the session and holds its memory — the question is already in the operator's Inbox +
  // DM'd the moment it was asked, so we only wait a short window in case an operator is live, then PARK
  // (return stop-cleanly guidance rather than hang or guess). NOTE: a pending question also keeps the
  // pane alive server-side (markTurnIdle won't reap a run blocked on a person), so parking here is what
  // lets the pane finally close.
  // A DURABLE question (one carrying a default/deadline) does not need to be waited out: it stays in the
  // Inbox after this run ends, a late answer is delivered to the agent through the wake queue, and the
  // default applies if nobody replies. So block only briefly in case a human is right there, then park —
  // holding a pane open for an hour to wait on a question that can no longer be lost is pure cost.
  const durable = !!(posted.default || posted.expiresAt);
  const maxPolls = durable ? 15 : (UNATTENDED ? Math.max(1, Math.ceil(UNATTENDED_ASK_WAIT_S / 2)) : 1800);
  for (let i = 0; i < maxPolls; i++) {
    await sleep(2000);
    const r = await fetch(`${AOS_URL}/api/ask/${id}`);
    const d = (await r.json()) as { status?: string; answer?: string; supersededBy?: string };
    if (d.status === 'answered') return withTail(d.answer || `(${who} gave no answer)`);
    if (d.status === 'cancelled') return withTail(`${who} dismissed this question without answering. Proceed using your best judgement, or ask again if you are still blocked.`);
  }
  if (durable) {
    const when = posted.expiresAt ? new Date(posted.expiresAt).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : 'the deadline';
    return withTail(`No answer yet (question ${id}) — and you do not need to wait. This question OUTLIVES this run: it stays in ${who === 'the operator' ? "the operator's" : `${who}'s`} ` +
      `Inbox, they have been notified, and if nobody answers by ${when} the default ` +
      `${posted.default ? `("${posted.default}") ` : ''}is applied for you. Either way the answer reaches you on a later run, ` +
      'so you will be told what was decided. Carry on with the rest of your work now, or `report` and end the run — ' +
      'do NOT re-ask this question next run (if you must change it, ask the new version with `supersedes: "' + id + '"`), and do NOT guess at a risky or irreversible action in the meantime.');
  }
  if (UNATTENDED) {
    return withTail(`Nobody answered in the ${UNATTENDED_ASK_WAIT_S}s window on this unattended run (automation/cron/task). ` +
      `Your question is recorded in ${who === 'the operator' ? "the operator's" : `${who}'s`} Inbox and they have been ` +
      'notified, so it is NOT lost: it stays open for 72 hours after this run ends, and an answer resumes this ' +
      'conversation. Do NOT proceed with any risky or irreversible action on a guess, and do NOT re-ask it next run. ' +
      'Wrap up now: call `report` to summarise what you did and note that you are blocked on this question, then end ' +
      'the run. Question id: ' + id + ' — to replace it with a corrected version later, ask with `supersedes: "' + id + '"`.');
  }
  return withTail(`No answer yet (timed out waiting on ${who}; question ${id}). Proceed using your best judgement, or ask again — if the new question replaces this one, pass \`supersedes: "${id}"\`.`);
}

// Ask ANOTHER agent a question and block on its answer — the machine sibling of `ask_human`. Posts to
// /api/ask-agent (which spawns the delegate), then polls /api/ask-agent/:id until answered/failed/timeout.
async function askAgent(args: Record<string, unknown>): Promise<string> {
  const agent = String(args.agent ?? '').trim();
  if (!agent) return 'Which agent? (agent is required — pick an id from list_agents).';
  const question = String(args.question ?? '').trim();
  if (!question) return 'No question provided.';
  const res = await fetch(AOS_URL + '/api/ask-agent', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, agent, question, goal: args.goal !== undefined ? String(args.goal) : undefined }),
  });
  const posted = (await res.json()) as { id?: string; error?: string };
  if (posted.error) return `Could not ask ${agent}: ${posted.error}`;
  const id = posted.id;
  if (!id) return `Could not reach ${agent}.`;
  // Same wait envelope as task_wait — asking an agent to solve something can take minutes. Interactive
  // callers block longer (a human can steer); unattended runs park sooner. Explicit timeout wins; [10s, 6h].
  const requested = typeof args.timeoutSeconds === 'number' ? args.timeoutSeconds : undefined;
  const ceilingS = UNATTENDED ? TASK_WAIT_S : Math.max(TASK_WAIT_S, 3600);
  const maxWaitS = Math.min(21600, Math.max(10, requested ?? ceilingS));
  const deadline = Date.now() + maxWaitS * 1000;
  while (Date.now() < deadline) {
    await sleep(3000);
    const r = await fetch(`${AOS_URL}/api/ask-agent/${id}`, { headers: H() });
    const d = (await r.json()) as { status?: string; answer?: string };
    if (d.status === 'answered') return `${agent} answered:\n\n${d.answer || '(no answer text)'}`;
    if (d.status === 'failed') return `${agent} finished without returning an answer (it may have hit an error or ended early). Try re-asking, rephrasing, or a different agent — or proceed with your best judgement.`;
  }
  return `${agent} hasn't answered within ${maxWaitS}s — it's still working in the background. Call ask_agent again to keep waiting, or move on and proceed with your best judgement.`;
}

// An ask_agent delegate returns its answer to the caller (exposed only when ASK_ANSWER=1). The server
// resolves WHICH ask from this session, so we send only the answer text.
async function answer(args: Record<string, unknown>): Promise<string> {
  const text = String(args.answer ?? '').trim();
  if (!text) return 'Nothing to return (answer is required).';
  const res = await fetch(AOS_URL + '/api/agent/answer', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, answer: text }),
  });
  const d = (await res.json()) as { ok?: boolean; error?: string };
  return d.ok
    ? 'Answer delivered to the agent that asked you. You can end this run now.'
    : `Could not deliver the answer: ${d.error ?? 'unknown error'}`;
}

async function slackReply(args: Record<string, unknown>): Promise<string> {
  const text = String(args.text ?? '').trim();
  if (!text) return 'Nothing to post (text is required).';
  const res = await fetch(AOS_URL + '/api/agent/slack/reply', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, text }),
  });
  const d = (await res.json()) as { ok?: boolean; error?: string };
  return d.ok ? 'Posted to Slack.' : `Could not post to Slack: ${d.error ?? 'unknown error'}`;
}

async function discordReply(args: Record<string, unknown>): Promise<string> {
  const text = String(args.text ?? '').trim();
  if (!text) return 'Nothing to post (text is required).';
  const res = await fetch(AOS_URL + '/api/agent/discord/reply', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, text }),
  });
  const d = (await res.json()) as { ok?: boolean; error?: string };
  return d.ok ? 'Posted to Discord.' : `Could not post to Discord: ${d.error ?? 'unknown error'}`;
}

async function chatReact(platform: 'slack' | 'discord', args: Record<string, unknown>): Promise<string> {
  const emoji = String(args.emoji ?? '').trim();
  if (!emoji) return 'Nothing to do (emoji is required).';
  const remove = args.remove === true;
  const res = await fetch(AOS_URL + `/api/agent/${platform}/react`, {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, emoji, remove }),
  });
  const d = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; name?: string; emoji?: string };
  const label = platform === 'slack' ? `:${d.name ?? emoji}:` : (d.emoji ?? emoji);
  const where = platform === 'slack' ? 'Slack' : 'Discord';
  return d.ok
    ? `${remove ? 'Removed' : 'Added'} ${label} ${remove ? 'from' : 'on'} the original ${where} message.`
    : `Could not react on ${where}: ${d.error ?? 'unknown error'}`;
}

async function telegramReply(args: Record<string, unknown>): Promise<string> {
  const text = String(args.text ?? '').trim();
  if (!text) return 'Nothing to post (text is required).';
  const res = await fetch(AOS_URL + '/api/agent/telegram/reply', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, text }),
  });
  const d = (await res.json()) as { ok?: boolean; error?: string };
  return d.ok ? 'Posted to Telegram.' : `Could not post to Telegram: ${d.error ?? 'unknown error'}`;
}

async function clickupReply(args: Record<string, unknown>): Promise<string> {
  const text = String(args.text ?? '').trim();
  if (!text) return 'Nothing to post (text is required).';
  const res = await fetch(AOS_URL + '/api/agent/clickup/reply', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, text }),
  });
  const d = (await res.json()) as { ok?: boolean; error?: string };
  return d.ok ? 'Posted to ClickUp.' : `Could not post to ClickUp: ${d.error ?? 'unknown error'}`;
}

async function imageGenerate(args: Record<string, unknown>): Promise<string> {
  const prompt = String(args.prompt ?? '').trim();
  if (!prompt) return 'A prompt is required.';
  const body: Record<string, unknown> = { session: SESSION, prompt };
  if (typeof args.model === 'string' && args.model.trim()) body.model = args.model.trim();
  if (typeof args.size === 'string' && args.size.trim()) body.size = args.size.trim();
  if (args.n !== undefined) body.n = Number(args.n);
  const res = await fetch(AOS_URL + '/api/agent/image/generate', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify(body),
  });
  const d = (await res.json()) as { ok?: boolean; error?: string; vendor?: string; retryable?: boolean; artifacts?: { id: string; filename: string }[]; model?: string; costUsd?: number; warning?: string };
  if (!d.ok) return `image_generate error: ${mediaErrorHint(d)}`;
  const list = (d.artifacts ?? []).map((a) => `${a.id} (${a.filename})`).join(', ');
  const cost = typeof d.costUsd === 'number' ? ` · ~$${d.costUsd.toFixed(3)}` : '';
  const warn = d.warning ? ` ⚠ ${d.warning}` : '';
  return `Generated ${d.artifacts?.length ?? 0} image(s) with ${d.model ?? 'the default model'}${cost}. Saved to the Library: ${list}.${warn}`;
}

/** A consistent failure suffix for a media call — names the vendor and says whether a plain retry is
 *  worthwhile, so the agent acts on it (retry the transient ones, fix the input on the terminal ones)
 *  instead of blindly re-calling. */
function mediaErrorHint(d: { error?: string; vendor?: string; retryable?: boolean }): string {
  const vendor = d.vendor ? ` [${d.vendor}]` : '';
  const advice = d.retryable === true ? ' — transient, so you may retry once or twice'
    : d.retryable === false ? ' — not transient; do NOT just retry, fix the input/model or surface it'
    : '';
  return `${d.error ?? 'unknown error'}${vendor}${advice}`;
}

async function imageEdit(args: Record<string, unknown>): Promise<string> {
  const image = String(args.image ?? '').trim();
  if (!image) return 'An input `image` is required (a Library artifact id, a working-folder file path, or an image URL).';
  const operation = args.operation === 'remove-background' ? 'remove-background' : undefined;
  const scale = args.scale !== undefined ? Number(args.scale) : undefined;
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
  if (!operation && !(scale && scale > 1) && !prompt) return 'Describe the edit in `prompt`, pass `scale` (2 or 4) to upscale, or set `operation` (e.g. "remove-background").';
  const body: Record<string, unknown> = { session: SESSION, image };
  if (operation) body.operation = operation;
  if (prompt) body.prompt = prompt;
  if (scale !== undefined) body.scale = scale;
  if (typeof args.model === 'string' && args.model.trim()) body.model = args.model.trim();
  const res = await fetch(AOS_URL + '/api/agent/image/edit', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify(body),
  });
  const d = (await res.json()) as { ok?: boolean; error?: string; vendor?: string; retryable?: boolean; artifacts?: { id: string; filename: string }[]; model?: string; costUsd?: number; warning?: string };
  if (!d.ok) return `image_edit error: ${mediaErrorHint(d)}`;
  const list = (d.artifacts ?? []).map((a) => `${a.id} (${a.filename})`).join(', ');
  const cost = typeof d.costUsd === 'number' ? ` · ~$${d.costUsd.toFixed(3)}` : '';
  const what = operation === 'remove-background' ? 'Removed background' : scale && scale > 1 ? `Upscaled ${scale}×` : 'Edited';
  const warn = d.warning ? ` ⚠ ${d.warning}` : '';
  return `${what} with ${d.model ?? 'the default model'}${cost}. New image saved to the Library: ${list}.${warn}`;
}

async function videoGenerate(args: Record<string, unknown>): Promise<string> {
  const prompt = String(args.prompt ?? '').trim();
  if (!prompt) return 'A prompt is required.';
  const body: Record<string, unknown> = { session: SESSION, prompt };
  if (typeof args.model === 'string' && args.model.trim()) body.model = args.model.trim();
  if (args.durationSec !== undefined) body.durationSec = Number(args.durationSec);
  if (typeof args.image === 'string' && args.image.trim()) body.image = args.image.trim();
  if (Array.isArray(args.referenceImages)) body.referenceImages = args.referenceImages.map(String);
  if (typeof args.aspectRatio === 'string' && args.aspectRatio.trim()) body.aspectRatio = args.aspectRatio.trim();
  if (args.params && typeof args.params === 'object') body.params = args.params;
  const res = await fetch(AOS_URL + '/api/agent/video/generate', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify(body),
  });
  const d = (await res.json()) as { ok?: boolean; error?: string; vendor?: string; retryable?: boolean; status?: string; jobId?: string; artifact?: { id: string; filename: string }; model?: string; costUsd?: number; notes?: string[] };
  if (!d.ok) return `video_generate error: ${mediaErrorHint(d)}`;
  const cost = typeof d.costUsd === 'number' ? ` · ~$${d.costUsd.toFixed(3)}` : '';
  const notes = d.notes?.length ? ` Note: ${d.notes.join('; ')}.` : '';
  if (d.status === 'done' && d.artifact) {
    return `Video ready with ${d.model ?? 'the default model'}${cost}. Saved to the Library: ${d.artifact.id} (${d.artifact.filename}).${notes}`;
  }
  return `Video is rendering with ${d.model ?? 'the default model'}${cost} (job ${d.jobId ?? '?'}). It'll appear in the Library and post an inbox card when done — no need to wait; let the user know it's on the way.${notes}`;
}

async function videoUnderstand(args: Record<string, unknown>): Promise<string> {
  const video = String(args.video ?? '').trim();
  if (!video) return 'A `video` is required (a Library artifact id, a working-folder file path, or a video URL).';
  const body: Record<string, unknown> = { session: SESSION, video };
  if (typeof args.prompt === 'string' && args.prompt.trim()) body.prompt = args.prompt.trim();
  if (args.kind === 'image') body.kind = 'image';
  if (typeof args.model === 'string' && args.model.trim()) body.model = args.model.trim();
  const res = await fetch(AOS_URL + '/api/agent/video/understand', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify(body),
  });
  const d = (await res.json()) as { ok?: boolean; error?: string; text?: string; model?: string; costUsd?: number };
  if (!d.ok) return `Could not analyse the video: ${d.error ?? 'unknown error'}`;
  const cost = typeof d.costUsd === 'number' ? ` · ~$${d.costUsd.toFixed(3)}` : '';
  return `${d.text ?? '(no answer)'}\n\n— via ${d.model ?? 'a multimodal model'}${cost}`;
}

async function slackSend(args: Record<string, unknown>): Promise<string> {
  const channel = String(args.channel ?? '').trim();
  const text = String(args.text ?? '').trim();
  if (!channel) return 'A channel (id or name) is required.';
  if (!text) return 'Nothing to post (text is required).';
  const threadTs = String(args.thread_ts ?? '').trim();
  const res = await fetch(AOS_URL + '/api/agent/slack/send', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, channel, text, ...(threadTs ? { thread_ts: threadTs } : {}) }),
  });
  const d = (await res.json()) as { ok?: boolean; error?: string; thread_ts?: string };
  if (!d.ok) return `Could not post to Slack: ${d.error ?? 'unknown error'}`;
  const where = d.thread_ts ? ` (thread_ts ${d.thread_ts} — pass it as thread_ts to post in this thread again)` : '';
  return threadTs ? `Replied in the Slack thread in ${channel}${where}.` : `Posted to Slack channel ${channel}${where}.`;
}

async function slackDm(args: Record<string, unknown>): Promise<string> {
  const to = String(args.to ?? '').trim();
  const text = String(args.text ?? '').trim();
  if (!to) return 'A recipient (Slack user id or email) is required.';
  if (!text) return 'Nothing to send (text is required).';
  const res = await fetch(AOS_URL + '/api/agent/slack/dm', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, to, text }),
  });
  const d = (await res.json()) as { ok?: boolean; error?: string };
  return d.ok ? `DM sent to ${to}.` : `Could not DM on Slack: ${d.error ?? 'unknown error'}`;
}

async function discordSend(args: Record<string, unknown>): Promise<string> {
  const channel = String(args.channel ?? '').trim();
  const text = String(args.text ?? '').trim();
  if (!channel) return 'A channel id is required.';
  if (!text) return 'Nothing to post (text is required).';
  const res = await fetch(AOS_URL + '/api/agent/discord/send', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, channel, text }),
  });
  const d = (await res.json()) as { ok?: boolean; error?: string };
  return d.ok ? `Posted to Discord channel ${channel}.` : `Could not post to Discord: ${d.error ?? 'unknown error'}`;
}

async function discordDm(args: Record<string, unknown>): Promise<string> {
  const to = String(args.to ?? '').trim();
  const text = String(args.text ?? '').trim();
  if (!to) return 'A recipient Discord user id is required.';
  if (!text) return 'Nothing to send (text is required).';
  const res = await fetch(AOS_URL + '/api/agent/discord/dm', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, to, text }),
  });
  const d = (await res.json()) as { ok?: boolean; error?: string };
  return d.ok ? `DM sent to ${to}.` : `Could not DM on Discord: ${d.error ?? 'unknown error'}`;
}

async function report(args: Record<string, unknown>): Promise<string> {
  const res = await fetch(AOS_URL + '/api/report', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, agent: AGENT, outcome: String(args.outcome ?? 'success'), summary: String(args.summary ?? ''), lessons: args.lessons ? String(args.lessons) : undefined, waitingOn: args.waiting_on ? String(args.waiting_on) : undefined }),
  });
  const d = (await res.json()) as { ok?: boolean; error?: string };
  return d.ok ? 'Reported to the inbox.' : `Could not report: ${d.error ?? 'unknown error'}`;
}

async function skillPropose(args: Record<string, unknown>): Promise<string> {
  const name = String(args.name ?? '').trim();
  const description = String(args.description ?? '').trim();
  const body = String(args.body ?? '').trim();
  if (!name || !body) return 'skill_propose needs a name and a body.';
  const res = await fetch(AOS_URL + '/api/skills/propose', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, agent: AGENT, name, description, body, rationale: args.rationale ? String(args.rationale) : undefined }),
  });
  // The outcome sentence is composed SERVER-side: an MCP process outlives a server upgrade, so a
  // hardcoded one here can describe behavior the running server no longer has (the agent-edit lesson).
  const d = (await res.json()) as { ok?: boolean; skill?: string; message?: string; error?: string };
  return d.ok
    ? (d.message ?? `Proposed "${d.skill ?? name}" — it's in the inbox for an owner/admin to review.`)
    : `Could not propose skill: ${d.error ?? 'unknown error'}`;
}

async function skillGet(args: Record<string, unknown>): Promise<string> {
  const name = String(args.name ?? '').trim();
  if (!name) return 'skill_get needs the name of a skill (see skill_find).';
  const res = await fetch(AOS_URL + `/api/agent/skill/read?session=${encodeURIComponent(SESSION)}&name=${encodeURIComponent(name)}`, { headers: H({}) });
  const d = (await res.json()) as { ok?: boolean; skill?: { name: string; description: string; content: string; active: boolean; proposed: boolean; pending?: { agent?: string; at: number } }; error?: string };
  if (!d.ok || !d.skill) return `Could not read the skill: ${d.error ?? 'unknown error'}`;
  const s = d.skill;
  const notes = [
    s.proposed ? 'status: PROPOSED (not published — no agent can use it yet)' : s.active ? 'status: active for you' : 'status: published, but not assigned to you',
    s.pending ? `⚠ an edit proposed by ${s.pending.agent ?? 'another agent'} is already awaiting review — resolve that before proposing another` : '',
    `description: ${s.description || '(none)'}`,
  ].filter(Boolean);
  return `Skill "${s.name}"\n${notes.join('\n')}\n\n--- SKILL.md ---\n${s.content}`;
}

async function policyPropose(args: Record<string, unknown>): Promise<string> {
  const kind = String(args.kind ?? '').trim();
  const capability = String(args.capability ?? '').trim();
  if (!['tighten', 'reorder', 'add'].includes(kind)) return 'policy_propose needs kind = "tighten", "reorder", or "add".';
  if (!capability) return 'policy_propose needs the rule\'s capability (e.g. "shell.exec" or "*").';
  const when = args.when && typeof args.when === 'object'
    ? { arg: String((args.when as Record<string, unknown>).arg ?? ''), op: String((args.when as Record<string, unknown>).op ?? 'eq'), value: (args.when as Record<string, unknown>).value }
    : undefined;
  const res = await fetch(AOS_URL + '/api/agent/policy/propose', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({
      session: SESSION, agent: AGENT, kind, capability, when,
      action: args.action ? String(args.action) : undefined,
      approver: args.approver ? String(args.approver) : undefined,
      rationale: args.rationale ? String(args.rationale) : undefined,
    }),
  });
  const d = (await res.json()) as { ok?: boolean; preview?: string; error?: string };
  return d.ok
    ? `Policy change proposed${d.preview ? ` (${d.preview})` : ''} — it's in the owner's inbox for review. NOTHING changes until an owner approves it. Proposals may only tighten guardrails, never loosen them. Once approved, the change hot-reloads and applies LIVE to every running session at its next gated action — no restart or respawn needed (unlike an MCP tool-schema change, which a live session only picks up when it respawns).`
    : `Could not propose the policy change: ${d.error ?? 'unknown error'}`;
}

async function workflowPropose(args: Record<string, unknown>): Promise<string> {
  const parts = Array.isArray(args.automations) ? (args.automations as Record<string, unknown>[]) : [];
  if (!parts.length) return 'workflow_propose needs an `automations` array — one entry per trigger in the function.';
  const res = await fetch(AOS_URL + '/api/agent/workflow/propose', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({
      session: SESSION, agent: AGENT,
      name: args.name ? String(args.name) : undefined,
      rationale: args.rationale ? String(args.rationale) : undefined,
      automations: parts.map((a) => ({
        name: a.name ? String(a.name) : '',
        task: a.task ? String(a.task) : '',
        type: a.type ? String(a.type) : undefined,
        schedule: a.schedule ? String(a.schedule) : undefined,
        filter: a.filter ? String(a.filter) : undefined,
        agentId: a.agentId ? String(a.agentId) : undefined,
        mode: a.mode ? String(a.mode) : undefined,
        runAs: a.runAs ? String(a.runAs) : undefined,
      })),
    }),
  });
  const d = (await res.json()) as { ok?: boolean; preview?: string; error?: string };
  return d.ok
    ? `Workflow proposed — ${parts.length} automation(s), ONE card for a human to review:\n${d.preview ?? ''}\n\nNothing is created and nothing will fire until an owner/admin approves it, and approval is all-or-nothing (every part, or none).`
    : `Could not propose the workflow: ${d.error ?? 'unknown error'}`;
}

type AgentAutomation = { id: string; name: string; agentId: string; type: string; trigger: string; mode: string; enabled: boolean; runAs: string; createdBy: string; task: string; lastFiredAt?: number; nextRunAt?: number };
const isoMinute = (t?: number) => (t ? new Date(t).toISOString().replace(/:\d\d\.\d+Z$/, 'Z') : undefined);

async function automationList(args: Record<string, unknown>): Promise<string> {
  const u = new URL(AOS_URL + '/api/agent/automations/list');
  u.searchParams.set('session', SESSION);
  if (args.scope) u.searchParams.set('scope', String(args.scope));
  if (args.query) u.searchParams.set('q', String(args.query));
  if (args.type) u.searchParams.set('type', String(args.type));
  const res = await fetch(u, { headers: H() });
  const d = (await res.json()) as { scope?: string; total?: number; automations?: AgentAutomation[]; truncated?: boolean; error?: string };
  if (!res.ok) return `Could not list automations: ${d.error ?? res.status}`;
  const rows = d.automations ?? [];
  if (!rows.length) {
    return d.scope === 'all' || !d.total
      ? 'No automations match. Propose one with automation_propose.'
      : `No automations run you${args.query || args.type ? ' that match' : ''} — ${d.total} exist in the workspace; pass scope:"all" to see them.`;
  }
  const lines = rows.map((a) => [
    `- ${a.id} · ${a.enabled ? 'enabled' : 'PAUSED'} · ${a.name}`,
    `  ${a.trigger} → runs \`${a.agentId}\` as ${a.runAs}, ${a.mode}${a.nextRunAt ? ` · next ${isoMinute(a.nextRunAt)}` : ''}${a.lastFiredAt ? ` · last fired ${isoMinute(a.lastFiredAt)}` : ''}`,
    `  task: ${a.task.replace(/\s+/g, ' ')}`,
  ].join('\n'));
  return lines.join('\n') + (d.truncated ? '\n(first 50 shown — narrow with query/type)' : '') +
    '\n\nautomation_get <id> for the full prompt + recent runs; automation_propose({ editOf, … }) to change one, or with action pause/resume/delete.';
}

async function automationGet(args: Record<string, unknown>): Promise<string> {
  const id = String(args.id ?? '').trim();
  if (!id) return 'automation_get needs an id (see automation_list).';
  const u = new URL(AOS_URL + '/api/agent/automations/get');
  u.searchParams.set('session', SESSION);
  u.searchParams.set('id', id);
  const res = await fetch(u, { headers: H() });
  const d = (await res.json()) as { automation?: AgentAutomation; runs?: Array<{ id: string; title?: string; status: string; createdAt: number; summary?: string }>; pending?: Array<{ id: string; by: string; kind: string; changes?: string[] }>; error?: string };
  if (!res.ok || !d.automation) return d.error ?? 'Automation not found.';
  const a = d.automation;
  const runs = d.runs ?? [];
  const pending = d.pending ?? [];
  return [
    `${a.name} (${a.id}) — ${a.enabled ? 'enabled' : 'PAUSED'}`,
    `- trigger: ${a.trigger}${a.nextRunAt ? ` (next ${isoMinute(a.nextRunAt)})` : ''}`,
    `- agent: ${a.agentId} · mode: ${a.mode} · runs as: ${a.runAs} · created by: ${a.createdBy}`,
    `- task prompt (verbatim):`,
    '```', a.task, '```',
    `Recent runs: ${runs.length ? '' : 'none visible to you'}`,
    ...runs.map((r) => `- ${isoMinute(r.createdAt)} · ${r.status}${r.title ? ` · ${r.title}` : ''}${r.summary ? ` — ${r.summary}` : ''} (${r.id})`),
    ...(pending.length ? ['Awaiting review:', ...pending.map((p) => `- ${p.kind}${p.changes?.length ? ` (${p.changes.join(', ')})` : ''} proposed by ${p.by}`)] : []),
  ].join('\n');
}

async function automationPropose(args: Record<string, unknown>): Promise<string> {
  const name = String(args.name ?? '').trim();
  const task = String(args.task ?? '').trim();
  const editOf = String(args.editOf ?? '').trim();
  if (args.action) return automationProposeLifecycle(editOf, String(args.action), args);
  if (editOf) return automationProposeEdit(editOf, args);
  if (!name || !task) return 'automation_propose needs a name and a task (the prompt the automation runs) — or `editOf` to change an existing automation.';
  const res = await fetch(AOS_URL + '/api/agent/automation/propose', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({
      session: SESSION, agent: AGENT, name, task,
      type: args.type ? String(args.type) : undefined,
      schedule: args.schedule ? String(args.schedule) : undefined,
      filter: args.filter ? String(args.filter) : undefined,
      agentId: args.agentId ? String(args.agentId) : undefined,
      mode: args.mode ? String(args.mode) : undefined,
      runAs: args.runAs ? String(args.runAs) : undefined,
      precheck: args.precheck ? String(args.precheck) : undefined,
      rationale: args.rationale ? String(args.rationale) : undefined,
    }),
  });
  const d = (await res.json()) as { ok?: boolean; preview?: string; error?: string };
  return d.ok
    ? `Automation proposed${d.preview ? ` (${d.preview})` : ''} — it's a DRAFT in the owner/admin inbox for review. It is NOT created and will never fire until a human approves it.`
    : `Could not propose the automation: ${d.error ?? 'unknown error'}`;
}

/** The pause/resume/delete lane of `automation_propose`. */
async function automationProposeLifecycle(editOf: string, action: string, args: Record<string, unknown>): Promise<string> {
  if (!editOf) return `To ${action} an automation, pass its id as editOf (find it with automation_list).`;
  const res = await fetch(AOS_URL + '/api/agent/automation/propose', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, agent: AGENT, editOf, action, rationale: args.rationale != null ? String(args.rationale) : undefined }),
  });
  const d = (await res.json()) as { ok?: boolean; preview?: string; error?: string };
  return d.ok
    ? `Proposed — ${d.preview ?? action}.\n\nIt's a DRAFT on a review card in Automations — nothing changes until an owner/admin approves it.`
    : `Could not propose that: ${d.error ?? 'unknown error'}`;
}

/** The edit lane of `automation_propose`: fields are forwarded only when the agent SENT them (an empty
 *  string is meaningful — `runAs: ""` clears back to company identity), so omission means "keep". */
async function automationProposeEdit(editOf: string, args: Record<string, unknown>): Promise<string> {
  const body: Record<string, unknown> = { session: SESSION, agent: AGENT, editOf };
  for (const k of ['name', 'task', 'schedule', 'filter', 'mode', 'runAs', 'precheck', 'rationale']) if (args[k] !== undefined && args[k] !== null) body[k] = String(args[k]);
  const res = await fetch(AOS_URL + '/api/agent/automation/propose', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify(body),
  });
  const d = (await res.json()) as { ok?: boolean; preview?: string; error?: string };
  return d.ok
    ? `Edit proposed for automation ${editOf}:\n${d.preview ?? ''}\n\nIt's a DRAFT on a review card in Automations — the automation is unchanged until an owner/admin approves it.`
    : `Could not propose the edit: ${d.error ?? 'unknown error'}`;
}

async function hostPropose(args: Record<string, unknown>): Promise<string> {
  const name = String(args.name ?? '').trim();
  const match = String(args.match ?? '').trim();
  if (!name || !match) return 'host_propose needs a name and a match (hostname, CIDR, or host:port).';
  const res = await fetch(AOS_URL + '/api/hosts/propose', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({
      session: SESSION, agent: AGENT, name, match,
      protocol: args.protocol ? String(args.protocol) : undefined,
      posture: args.posture ? String(args.posture) : undefined,
      rationale: args.rationale ? String(args.rationale) : undefined,
    }),
  });
  const d = (await res.json()) as { ok?: boolean; host?: string; error?: string };
  return d.ok
    ? `Proposed host "${name}" (${match}) — it's a draft in the inbox for an owner/admin to review and publish. It grants no access until then.`
    : `Could not propose host: ${d.error ?? 'unknown error'}`;
}

async function skillFind(args: Record<string, unknown>): Promise<string> {
  const u = new URL(AOS_URL + '/api/skills/discover');
  u.searchParams.set('session', SESSION);
  const query = String(args.query ?? '').trim();
  if (query) u.searchParams.set('q', query);
  const res = await fetch(u, { headers: H() });
  const d = (await res.json()) as {
    installed?: Array<{ name: string; description: string; active: boolean }>;
    catalog?: Array<{ name: string; description: string; installed: boolean }>;
    remote?: Array<{ name: string; source: string; installs: number; installed: boolean }>;
    error?: string;
  };
  if (d.error) return `Could not list skills: ${d.error}`;
  const active = (d.installed ?? []).filter((s) => s.active);
  const requestable = (d.catalog ?? []).filter((s) => !s.installed);
  const remote = (d.remote ?? []).filter((s) => !s.installed);
  const lines: string[] = [];
  lines.push(active.length ? `Active for you (${active.length}):` : 'No skills are active for you yet.');
  for (const s of active) lines.push(`  • ${s.name} — ${s.description}`);
  if (requestable.length) {
    lines.push('', `Installable from the catalog — ask with skill_request({name}) (${requestable.length}):`);
    for (const s of requestable) lines.push(`  • ${s.name} — ${s.description}`);
  } else {
    lines.push('', 'Nothing new in the catalog to request — everything is already installed.');
  }
  if (query) {
    if (remote.length) {
      lines.push('', `Community skills matching "${query}" — ask with skill_request({name, source}) (${remote.length}):`);
      for (const s of remote) lines.push(`  • ${s.name} — source: ${s.source}${s.installs ? ` (${s.installs} installs)` : ''}`);
    } else {
      lines.push('', `No community (skills.sh) skills matched "${query}".`);
    }
  }
  return lines.join('\n');
}

async function skillRequest(args: Record<string, unknown>): Promise<string> {
  const name = String(args.name ?? '').trim();
  const source = String(args.source ?? '').trim();
  if (!name) return 'skill_request needs the name of a skill (see skill_find).';
  const res = await fetch(AOS_URL + '/api/skills/request', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, agent: AGENT, name, source: source || undefined, rationale: args.rationale ? String(args.rationale) : undefined }),
  });
  const d = (await res.json()) as { ok?: boolean; status?: string; error?: string };
  if (!d.ok) return `Could not request skill: ${d.error ?? 'unknown error'}`;
  const label = source ? `"${name}" (from ${source})` : `"${name}"`;
  if (d.status === 'installed') return `"${name}" is already installed and available to you.`;
  if (d.status === 'duplicate') return `A request for ${label} is already awaiting review.`;
  return `Requested ${label} — an owner/admin will review and install it. It'll be available to you on your next session (not this one).`;
}

async function update(args: Record<string, unknown>): Promise<string> {
  const message = String(args.message ?? '').trim();
  if (!message) return 'Nothing to post (message is required).';
  const res = await fetch(AOS_URL + '/api/update', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({
      session: SESSION,
      message,
      important: args.important === true,
      subject: typeof args.subject === 'string' ? args.subject : undefined,
      step: typeof args.step === 'number' ? args.step : undefined,
      of: typeof args.of === 'number' ? args.of : undefined,
    }),
  });
  const d = (await res.json()) as { ok?: boolean; error?: string };
  return d.ok ? 'Progress posted to the inbox.' : `Could not post update: ${d.error ?? 'unknown error'}`;
}

async function publish(args: Record<string, unknown>): Promise<string> {
  const filePath = String(args.path ?? '').trim();
  if (!filePath) return 'Nothing to publish (path is required).';
  const res = await fetch(AOS_URL + '/api/publish', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({
      session: SESSION,
      path: filePath,
      title: String(args.title ?? ''),
      description: args.description ? String(args.description) : undefined,
      folder: args.folder ? String(args.folder) : undefined,
    }),
  });
  const d = (await res.json()) as { ok?: boolean; id?: string; updated?: boolean; error?: string };
  const where = args.folder ? ` under "${String(args.folder)}"` : '';
  if (!d.ok) return `Could not publish: ${d.error ?? 'unknown error'}`;
  // Re-publishing the same file (same folder) UPDATES that deliverable in place — same id, same link —
  // rather than adding a duplicate. So agents can safely re-run publish to refresh a living deliverable.
  return d.updated
    ? `Updated the existing Library deliverable "${filePath}"${where} in place (id ${d.id}) — its link is unchanged. The operator has been notified.\nView it: ${consoleLink('artifacts', d.id)}`
    : `Published "${filePath}" to the Library${where} (id ${d.id}). The operator has been notified.\nView it: ${consoleLink('artifacts', d.id)}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function remember(args: Record<string, unknown>): Promise<string> {
  if (!args.content) return 'Nothing to remember (content is required).';
  const res = await fetch(AOS_URL + '/api/memory/remember', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({
      session: SESSION,
      agent: AGENT,
      content: String(args.content),
      tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
      type: args.type,
      importance: typeof args.importance === 'number' ? args.importance : undefined,
      shared: args.shared === true, // → tenant scope (shared workspace-wide) on the server
    }),
  });
  const data = (await res.json()) as { ok?: boolean; id?: string; scope?: string; downgraded?: boolean; error?: string };
  if (!data.ok) return `Could not store memory: ${data.error ?? 'unknown error'}`;
  if (data.downgraded) return `Remembered (id ${data.id}) — stored PRIVATELY. This workspace curates shared memory: only a human can publish workspace-wide knowledge.`;
  return `Remembered (id ${data.id})${data.scope === 'tenant' ? ' — shared workspace-wide' : ''}.`;
}

async function revise(args: Record<string, unknown>): Promise<string> {
  const id = String(args.id ?? '').trim();
  if (!id) return 'Which memory? (id is required — recall shows it).';
  const res = await fetch(AOS_URL + '/api/memory/revise', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({
      session: SESSION,
      id,
      content: args.content !== undefined ? String(args.content) : undefined,
      tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
      type: args.type,
      importance: typeof args.importance === 'number' ? args.importance : undefined,
    }),
  });
  const d = (await res.json()) as { ok?: boolean; id?: string; error?: string };
  return d.ok ? `Revised memory ${d.id}.` : `Could not revise: ${d.error ?? 'unknown error'}`;
}

async function forget(args: Record<string, unknown>): Promise<string> {
  const id = String(args.id ?? '').trim();
  if (!id) return 'Which memory? (id is required — recall shows it).';
  const res = await fetch(AOS_URL + '/api/memory/forget', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, id }),
  });
  const d = (await res.json()) as { ok?: boolean; deleted?: boolean; error?: string };
  if (!d.ok) return `Could not forget: ${d.error ?? 'unknown error'}`;
  return d.deleted ? `Forgot memory ${id}.` : `No memory ${id} of yours to forget (already gone, or not yours).`;
}

interface KbPageLite { section: string; slug: string; title: string; tags?: string[]; body?: string; rev?: number }

async function kbSearch(args: Record<string, unknown>): Promise<string> {
  const u = new URL(AOS_URL + '/api/kb/search');
  u.searchParams.set('session', SESSION);
  if (args.query) u.searchParams.set('q', String(args.query));
  if (args.section) u.searchParams.set('section', String(args.section));
  if (Array.isArray(args.tags) && args.tags.length) u.searchParams.set('tags', args.tags.map(String).join(','));
  u.searchParams.set('limit', String(typeof args.limit === 'number' ? args.limit : 8));
  const res = await fetch(u, { headers: H() });
  const data = (await res.json()) as { pages?: KbPageLite[]; sections?: string[] };
  const pages = data.pages ?? [];
  // Always surface the existing folder tree so a new page lands in the established structure rather
  // than an inconsistent new folder (e.g. reuse `engineering/backend`, don't invent `eng`).
  const folders = data.sections?.length ? `\n\nExisting folders (reuse one when filing a new page): ${data.sections.join(', ')}` : '';
  if (!pages.length) return `No knowledge-base pages found.${folders}`;
  return pages
    .map((p) => `- ${p.section}/${p.slug} — ${p.title}${p.tags?.length ? ` [${p.tags.join(', ')}]` : ''}  ${kbLink(p.section, p.slug)}`)
    .join('\n') + '\n(Use kb_read with a section + slug to open a page.)' + folders;
}

/** Above this many chars an unranged kb_read returns the outline + opening lines instead of the whole page
 *  (Claude Code spills an MCP result over ~25k tokens to a file, which then has to be read in chunks). */
const KB_READ_FULL_MAX = 60_000;
const KB_READ_HEAD_LINES = 150;

async function kbRead(args: Record<string, unknown>): Promise<string> {
  const u = new URL(AOS_URL + '/api/kb/read');
  u.searchParams.set('session', SESSION);
  u.searchParams.set('section', String(args.section ?? ''));
  u.searchParams.set('slug', String(args.slug ?? ''));
  const res = await fetch(u, { headers: H() });
  if (!res.ok) return 'Page not found.';
  const data = (await res.json()) as { page?: KbPageLite };
  const p = data.page;
  if (!p) return 'Page not found.';
  const body = p.body ?? '';
  const lines = body.split('\n');
  // Header lines are tool output — the fence marks where page content starts, and the server strips
  // these lines if they are ever pasted back into kb_write.
  const header = (part: string) =>
    `[kb page ${p.section}/${p.slug} · rev ${p.rev} · "${p.title}"${p.tags?.length ? ` · tags: ${p.tags.join(', ')}` : ''} · ${lines.length} lines, ${body.length} chars]\n` +
    `${kbLink(p.section, p.slug)}\n` +
    `──── ${part} — content starts below this line ────\n`;
  const outlineText = () => {
    const o = kbOutline(body);
    return o.length ? o.map((h) => `${'  '.repeat(h.level - 1)}L${h.line}  ${'#'.repeat(h.level)} ${h.text}`).join('\n') : '(no headings)';
  };
  if (args.outline === true) return header('outline (not content)') + outlineText();
  if (typeof args.heading === 'string' && args.heading.trim()) {
    const sec = kbSection(body, args.heading);
    if ('error' in sec) return header('outline (not content)') + `${sec.error}. Headings:\n` + outlineText();
    return header(`section "${args.heading.trim()}" from line ${sec.startLine}`) + sec.text;
  }
  if (typeof args.offset === 'number' || typeof args.limit === 'number') {
    const start = Math.max(1, Math.floor(typeof args.offset === 'number' ? args.offset : 1));
    const n = Math.max(1, Math.floor(typeof args.limit === 'number' ? args.limit : 400));
    const slice = lines.slice(start - 1, start - 1 + n);
    const end = start - 1 + slice.length;
    const more = end < lines.length ? `\n──── more: lines ${end + 1}–${lines.length} (kb_read offset: ${end + 1}) ────` : '';
    return header(`lines ${start}–${end} of ${lines.length}`) + slice.join('\n') + more;
  }
  if (body.length > KB_READ_FULL_MAX) {
    return header(`page is large: outline + lines 1–${Math.min(KB_READ_HEAD_LINES, lines.length)}`) +
      `Outline (line numbers for offset):\n${outlineText()}\n\n` +
      `Read a part with kb_read({ heading }) or kb_read({ offset, limit }). Change it with kb_edit — never rewrite a page this size.\n` +
      `──── lines 1–${Math.min(KB_READ_HEAD_LINES, lines.length)} ────\n` +
      lines.slice(0, KB_READ_HEAD_LINES).join('\n');
  }
  return header('page body') + body;
}

type KbWriteResp = { ok?: boolean; section?: string; slug?: string; rev?: number; mode?: string; chars?: number; notes?: string[]; error?: string; conflict?: boolean };

async function kbPost(payload: Record<string, unknown>): Promise<KbWriteResp> {
  const res = await fetch(AOS_URL + '/api/kb/write', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, ...payload }),
  });
  return (await res.json()) as KbWriteResp;
}

function kbSaved(d: KbWriteResp): string {
  const notes = d.notes?.length ? `\nNote: ${d.notes.join('; ')}.` : '';
  return `Saved ${d.section}/${d.slug} (rev ${d.rev}, ${d.chars} chars). The change is versioned — any edit is revertable.${notes}\nOpen it: ${kbLink(d.section!, d.slug!)}`;
}

async function kbWrite(args: Record<string, unknown>): Promise<string> {
  const hasFile = typeof args.file === 'string' && args.file.trim() !== '';
  if (!args.section || !args.slug || (args.body === undefined && !hasFile)) return 'kb_write needs a section, a slug, and a body (or a file). To change part of a page, use kb_edit.';
  const d = await kbPost({
    section: String(args.section), slug: String(args.slug),
    title: args.title !== undefined ? String(args.title) : undefined,
    body: args.body !== undefined ? String(args.body) : undefined,
    file: hasFile ? String(args.file) : undefined,
    tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
    summary: args.summary !== undefined ? String(args.summary) : undefined,
    baseRev: typeof args.baseRev === 'number' ? args.baseRev : undefined,
    confirmRewrite: args.confirmRewrite === true ? true : undefined,
  });
  if (!d.ok) return `Could not write the page: ${d.error ?? 'unknown error'}`;
  return kbSaved(d);
}

async function kbEdit(args: Record<string, unknown>): Promise<string> {
  if (!args.section || !args.slug) return 'kb_edit needs a section and a slug.';
  if (args.edits === undefined && (typeof args.append !== 'string' || !args.append.trim())) return 'kb_edit needs edits and/or append.';
  const d = await kbPost({
    section: String(args.section), slug: String(args.slug),
    edits: args.edits, append: typeof args.append === 'string' ? args.append : undefined,
    underHeading: typeof args.underHeading === 'string' ? args.underHeading : undefined,
    baseRev: typeof args.baseRev === 'number' ? args.baseRev : undefined,
    summary: args.summary !== undefined ? String(args.summary) : undefined,
  });
  if (!d.ok) return `Could not edit the page: ${d.error ?? 'unknown error'}${d.conflict ? '' : ' — nothing was changed.'}`;
  return kbSaved(d);
}

interface KbRevLite { rev: number; author: string; summary?: string; title: string; createdAt: number }

async function kbHistory(args: Record<string, unknown>): Promise<string> {
  const u = new URL(AOS_URL + '/api/kb/history');
  u.searchParams.set('session', SESSION);
  u.searchParams.set('section', String(args.section ?? ''));
  u.searchParams.set('slug', String(args.slug ?? ''));
  const res = await fetch(u, { headers: H() });
  if (!res.ok) return 'Page not found.';
  const data = (await res.json()) as { current?: number; revisions?: KbRevLite[] };
  const revs = data.revisions ?? [];
  if (!revs.length) return 'No revision history for that page.';
  return `Current rev: ${data.current}\n` + revs
    .map((r) => `- rev ${r.rev} by ${r.author}${r.summary ? ` — ${r.summary}` : ''}`)
    .join('\n') + '\n(Use kb_revert with a rev number to restore one.)';
}

async function kbRevert(args: Record<string, unknown>): Promise<string> {
  if (!args.section || !args.slug || typeof args.rev !== 'number') return 'kb_revert needs a section, a slug, and a rev number.';
  const res = await fetch(AOS_URL + '/api/kb/revert', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, section: String(args.section), slug: String(args.slug), rev: args.rev }),
  });
  const data = (await res.json()) as { ok?: boolean; section?: string; slug?: string; rev?: number; error?: string };
  if (!data.ok) return `Could not revert: ${data.error ?? 'unknown error'}`;
  return `Restored ${data.section}/${data.slug} to the chosen revision (now rev ${data.rev}).`;
}

interface FeedMsgLite { type: string; title: string; body: string; status: string; answer?: string; outcome?: string; createdAt: number }

async function checkInbox(args: Record<string, unknown>): Promise<string> {
  const u = new URL(AOS_URL + '/api/inbox');
  u.searchParams.set('session', SESSION);
  u.searchParams.set('limit', String(typeof args.limit === 'number' ? args.limit : 20));
  const res = await fetch(u, { headers: H() });
  const data = (await res.json()) as { messages?: FeedMsgLite[] };
  const msgs = data.messages ?? [];
  if (!msgs.length) return 'Your inbox is empty for this session.';
  return msgs
    .map((m) => {
      const extra = m.answer ? ` → answer: ${m.answer}` : m.outcome ? ` (${m.outcome})` : '';
      return `- [${m.type}/${m.status}] ${m.title}${m.body ? `: ${m.body}` : ''}${extra}`;
    })
    .join('\n');
}

interface ArtifactLite { title: string; description?: string; folder?: string; kind: string; filename: string; bytes: number; createdAt: number }

async function artifactsList(args: Record<string, unknown>): Promise<string> {
  const u = new URL(AOS_URL + '/api/agent/artifacts');
  u.searchParams.set('session', SESSION);
  u.searchParams.set('limit', String(typeof args.limit === 'number' ? args.limit : 20));
  const res = await fetch(u, { headers: H() });
  const data = (await res.json()) as { artifacts?: ArtifactLite[]; folders?: string[]; enabled?: boolean };
  if (data.enabled === false) return 'The Library is disabled in this workspace.';
  const arts = data.artifacts ?? [];
  // The Library's existing folders (all agents) so a `publish` files into the established tree rather
  // than inventing a new folder. Shown even when you personally have nothing published yet.
  const folders = data.folders?.length ? `\n\nLibrary folders (pass one as \`folder\` to publish): ${data.folders.join(', ')}` : '';
  const browse = `\n\nBrowse the Library: ${consoleLink('artifacts')}`;
  if (!arts.length) return `You have not published any deliverables yet.${folders}${browse}`;
  return arts
    .map((a) => `- ${a.title}${a.description ? ` — ${a.description}` : ''} (${a.kind}, ${a.filename}${a.folder ? `, in ${a.folder}/` : ''})`)
    .join('\n') + folders + browse;
}

// ── Episodic self-query: your own past sessions (the run-history companion to `recall`) ──
interface SessionLite { id: string; agent?: string; title: string; task: string; status: string; summary?: string; createdAt: number; updatedAt?: number; rating?: 'up' | 'down'; headless?: boolean; source?: string; snippet?: string; url?: string }
interface SessionMeta { id: string; agent?: string; title: string; task: string; status: string; createdAt: number; updatedAt?: number; rating?: 'up' | 'down'; url?: string }
type ChatTurnLite =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string }
  | { kind: 'activity'; label: string; detail?: string; status: 'running' | 'ok' | 'error' };

/** "2026-07-16 14:30" — matches the compact timestamp style used elsewhere in this MCP server. */
const fmtWhen = (ms?: number): string => (ms ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : '');
/** Trim a long string to `n` chars with an ellipsis — for one-line seed/message previews. */
const snip = (s: unknown, n = 100): string => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };
const verdictMark = (r?: 'up' | 'down'): string => (r === 'up' ? ' 👍' : r === 'down' ? ' 👎' : '');

function renderTurn(t: ChatTurnLite): string {
  if (t.kind === 'user') return `👤 ${snip(t.text, 500)}`;
  if (t.kind === 'assistant') return `🤖 ${snip(t.text, 500)}`;
  const mark = t.status === 'error' ? '✗' : t.status === 'running' ? '…' : '·';
  return `   ${mark} ${t.label}${t.detail ? ` — ${t.detail}` : ''}`;
}

async function sessionHistory(args: Record<string, unknown>): Promise<string> {
  const u = new URL(AOS_URL + '/api/agent/sessions');
  u.searchParams.set('session', SESSION);
  if (typeof args.limit === 'number') u.searchParams.set('limit', String(args.limit));
  if (args.query) u.searchParams.set('query', String(args.query));
  const member = args.scope === 'member';
  if (member) u.searchParams.set('scope', 'member');
  if (args.agent) u.searchParams.set('agent', String(args.agent));
  const res = await fetch(u, { headers: H() });
  const data = (await res.json()) as { sessions?: SessionLite[]; error?: string };
  if (data.error === 'no_member') return 'This run is not acting for a person, so there are no teammate sessions to search — scope `member` needs a run started by (or for) a teammate. Your own runs are still searchable with the default scope.';
  const sessions = data.sessions ?? [];
  if (!sessions.length) return args.query ? 'No past session matches that.' : member ? 'No sessions to show.' : 'You have no past sessions yet.';
  return sessions
    .map((s) => {
      const who = member && s.agent ? `${s.agent} · ` : '';
      const lines = [`- ${s.id} · ${who}${s.status}${verdictMark(s.rating)} · ${fmtWhen(s.updatedAt || s.createdAt)} — ${snip(s.title, 80)}`];
      if (s.summary) lines.push(`    ↳ ${snip(s.summary, 140)}`);
      else if (s.task) lines.push(`    ↳ ${snip(s.task, 100)}`);
      if (s.snippet) lines.push(`    matched: ${snip(s.snippet, 200)}`);
      if (s.url) lines.push(`    ${s.url}`);
      return lines.join('\n');
    })
    .join('\n') + '\n\n(Use `session_open <id>` to read one, or add `summary:true` for a recap. Link humans with the url shown.)';
}

async function sessionOpen(args: Record<string, unknown>): Promise<string> {
  const id = String(args.id ?? '').trim();
  if (!id) return 'Provide the `id` of the session to open (from session_history).';
  const wantSummary = args.summary === true;
  const u = new URL(AOS_URL + '/api/agent/session');
  u.searchParams.set('session', SESSION);
  u.searchParams.set('id', id);
  if (wantSummary) u.searchParams.set('summary', '1');
  const res = await fetch(u, { headers: H() });
  if (res.status === 403) return 'You can\'t open that session — only your own runs, or ones the person this run acts for can see (find those with session_history scope `member`).';
  const data = (await res.json()) as { meta?: SessionMeta; turns?: ChatTurnLite[]; found?: boolean; summary?: string; log?: string; error?: string };
  if (data.error) return `Could not open that session: ${data.error}.`;
  const m = data.meta;
  const head = m ? `Session ${m.id}${m.agent ? ` (${m.agent})` : ''} — ${snip(m.title, 100)} [${m.status}${verdictMark(m.rating)}]\nStarted ${fmtWhen(m.createdAt)}${m.url ? `\nLink: ${m.url}` : ''}${m.task ? `\nSeed: ${snip(m.task, 200)}` : ''}\n\n` : '';
  if (wantSummary) return head + (data.summary?.trim() || 'This session has no transcript to summarize yet.');
  const turns = data.turns ?? [];
  if (data.found && turns.length) {
    const CAP = 60; // keep the tail — the outcome + most recent steps — bounded for the caller's context
    const shown = turns.length > CAP ? turns.slice(turns.length - CAP) : turns;
    const omitted = turns.length - shown.length;
    const note = omitted > 0 ? `…(${omitted} earlier turns omitted — use \`summary:true\` for the full recap)\n\n` : '';
    return head + note + shown.map(renderTurn).join('\n');
  }
  if (data.log) return head + 'No structured transcript; raw session log (tail):\n\n' + data.log;
  return head + 'This session has no readable transcript yet.';
}

async function schedule(args: Record<string, unknown>): Promise<string> {
  const task = String(args.task ?? '').trim();
  if (!task) return 'Nothing to schedule (task is required).';
  if (typeof args.in_minutes !== 'number' && args.at === undefined) return 'Give either in_minutes or at.';
  const res = await fetch(AOS_URL + '/api/agent/schedule', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({
      session: SESSION,
      task,
      inMinutes: typeof args.in_minutes === 'number' ? args.in_minutes : undefined,
      at: args.at !== undefined ? String(args.at) : undefined,
      name: args.name !== undefined ? String(args.name) : undefined,
      resume: args.resume === undefined ? undefined : args.resume !== false,
      taskId: typeof args.taskId === 'string' && args.taskId.trim() ? args.taskId.trim() : undefined,
    }),
  });
  const d = (await res.json()) as { ok?: boolean; id?: string; runAt?: number; resume?: boolean; task?: string; error?: string };
  if (!d.ok) return `Could not schedule: ${d.error ?? 'unknown error'}`;
  const when = d.runAt ? new Date(d.runAt).toISOString() : 'the scheduled time';
  const how = d.resume ? 'resuming this conversation' : 'a fresh session';
  const marked = d.task === 'scheduled' ? ` Task ${String(args.taskId)} is now Scheduled for that time — that run must close it with task_update.` : d.task ? ` (Task not marked: ${d.task}.)` : '';
  return `Scheduled (id ${d.id}) — will run it at ${when} (${how}). Cancel with unschedule "${d.id}".${marked}`;
}

async function waitFor(args: Record<string, unknown>): Promise<string> {
  const res = await fetch(AOS_URL + '/api/agent/wait', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({
      session: SESSION,
      pr: args.pr, connection: args.connection, scope: args.scope, task: args.task, until: args.until, secret: args.secret,
      then: args.then != null ? String(args.then) : '',
      days: typeof args.days === 'number' ? args.days : undefined,
    }),
  });
  const d = (await res.json().catch(() => ({}))) as { ok?: boolean; status?: string; id?: string; expiresAt?: number; detail?: string; error?: string };
  if (!d.ok) return `Could not start waiting: ${d.error ?? `HTTP ${res.status}`}`;
  if (d.status === 'already') return `No need to wait — it already happened: ${d.detail} Carry on now.`;
  const until = d.expiresAt ? new Date(d.expiresAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'the deadline';
  return `${d.status === 'updated' ? 'Updated your existing wait' : 'Waiting'} (id ${d.id}). Nothing runs meanwhile; this conversation is resumed when it happens, or at ${until} if it never does. You can end your turn now. Cancel with wait_cancel "${d.id}".`;
}

async function waitCancel(args: Record<string, unknown>): Promise<string> {
  const id = String(args.id ?? '').trim();
  if (!id) {
    const res = await fetch(AOS_URL + `/api/agent/wait/list?session=${encodeURIComponent(SESSION)}`, { headers: H() });
    const d = (await res.json().catch(() => ({}))) as { waits?: Array<{ id: string; label: string; then: string; since: number; expiresAt: number; lastError?: string }>; error?: string };
    if (!d.waits) return `Could not list waits: ${d.error ?? `HTTP ${res.status}`}`;
    if (!d.waits.length) return 'You have no open waits.';
    return d.waits.map((w) => `- ${w.id}: ${w.label} (since ${new Date(w.since).toISOString().slice(0, 10)}, gives up ${new Date(w.expiresAt).toISOString().slice(0, 10)}) → then: ${w.then}${w.lastError ? ` [last check failed: ${w.lastError}]` : ''}`).join('\n');
  }
  const res = await fetch(AOS_URL + '/api/agent/wait/cancel', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, id }),
  });
  const d = (await res.json().catch(() => ({}))) as { cancelled?: boolean; error?: string };
  if (d.error) return `Could not cancel: ${d.error}`;
  return d.cancelled ? `Cancelled wait ${id}.` : `No open wait ${id} of yours (already resolved or cancelled?).`;
}

async function unschedule(args: Record<string, unknown>): Promise<string> {
  const id = String(args.id ?? '').trim();
  if (!id) return 'Which scheduled task? (id is required).';
  const res = await fetch(AOS_URL + '/api/agent/schedule/cancel', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, id }),
  });
  const d = (await res.json()) as { ok?: boolean; cancelled?: boolean; error?: string };
  if (!d.ok) return `Could not cancel: ${d.error ?? 'unknown error'}`;
  return d.cancelled ? `Cancelled scheduled task ${id}.` : `Nothing to cancel for ${id} (already fired, or not yours).`;
}

async function messageSend(args: Record<string, unknown>): Promise<string> {
  const res = await fetch(AOS_URL + '/api/agent/message', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, text: String(args.text ?? ''), to: args.to ? String(args.to) : undefined, room: args.room ? String(args.room) : undefined, thread: Number(args.thread) > 0 ? Math.floor(Number(args.thread)) : undefined }),
  });
  const d = (await res.json()) as { ok?: boolean; where?: string; seq?: number; thread?: number; error?: string };
  if (!d.ok) return `Could not send: ${d.error ?? 'unknown error'}`;
  return d.thread ? `Sent to ${d.where}, in the thread under message ${d.thread}.` : `Sent to ${d.where} as message ${d.seq} (pass thread: ${d.seq} to add a follow-up under it).`;
}

async function stop(args: Record<string, unknown>): Promise<string> {
  const reason = String(args.reason ?? '').trim();
  const res = await fetch(AOS_URL + '/api/agent/stop', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, reason: reason || undefined }),
  });
  const d = (await res.json()) as { ok?: boolean; error?: string };
  if (!d.ok) return `Could not stop: ${d.error ?? 'unknown error'}`;
  // The server halts this session ~150ms after acking, so this line is the last thing the run does.
  return 'Ending this session now.';
}

async function handoff(args: Record<string, unknown>): Promise<string> {
  const res = await fetch(AOS_URL + '/api/agent/handoff', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, note: String(args.note ?? ''), title: typeof args.title === 'string' ? args.title : undefined }),
  });
  const d = (await res.json()) as { ok?: boolean; url?: string; sessionId?: string; error?: string };
  if (!d.ok) return `Could not hand off: ${d.error ?? 'unknown error'}`;
  return `Handed off. The work continues in a new session: ${d.url} — tell the person this link, then stop working on the task here.`;
}

// ── Tasks: the shared work queue ──────────────────────────────────────────────
interface TaskLite { id: string; title: string; status: string; priority: number; assignee?: string; labels?: string[]; body?: string; goalId?: string; criteria?: string; dependsOn?: string[] }
interface TaskEventLite { kind: string; body?: string; author: string; createdAt: number }
interface TaskAttachmentLite { id: string; filename: string; mime: string; bytes: number; uploadedBy: string }

/** Parse an agent-supplied `due` (ISO date/datetime) → epoch ms. '' / null → null (clear). undefined → undefined (leave). */
function parseDue(due: unknown): number | null | undefined {
  if (due === undefined) return undefined;
  if (due === null || (typeof due === 'string' && !due.trim())) return null;
  const ms = Date.parse(String(due));
  return Number.isFinite(ms) ? ms : undefined;
}

/** Like {@link parseDue}, for `start`: a bare date means that morning on this machine. Date.parse would read
 *  it as UTC midnight, which is still the day before anywhere west of Greenwich. */
function parseStart(start: unknown): number | null | undefined {
  const s = typeof start === 'string' ? start.trim() : start;
  return parseDue(typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T09:00:00` : s);
}

async function taskCreate(args: Record<string, unknown>): Promise<string> {
  const title = String(args.title ?? '').trim();
  if (!title) return 'A task needs a title.';
  // Default the delegation loop CLOSED: an agent→agent hand-off wakes the caller when the delegate
  // finishes, so a dispatch doesn't silently strand the caller waiting for a result it never learns
  // arrived. `wait:true` supersedes (it delivers the result synchronously in-line); opt out of the wake
  // with `poke_on_done:false`. Self-assignment ("me") never wakes — the server drops a self-poke too.
  const assigneeStr = args.assignee !== undefined ? String(args.assignee) : '';
  const toAgent = assigneeStr === 'me' || assigneeStr.startsWith('agent:');
  const waiting = args.wait === true;
  const pokeOnDone = args.poke_on_done === true
    || (toAgent && assigneeStr !== 'me' && !waiting && args.poke_on_done !== false);
  const res = await fetch(AOS_URL + '/api/tasks/create', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({
      session: SESSION, title,
      body: args.body !== undefined ? String(args.body) : undefined,
      assignee: args.assignee !== undefined ? String(args.assignee) : undefined,
      suggestedAssignee: typeof args.suggest === 'string' && args.suggest.trim() ? args.suggest.trim() : undefined,
      priority: typeof args.priority === 'number' ? args.priority : undefined,
      labels: Array.isArray(args.labels) ? args.labels.map(String) : undefined,
      parentId: args.parentId !== undefined ? String(args.parentId) : undefined,
      goalId: args.goalId !== undefined ? String(args.goalId) : undefined,
      betId: typeof args.betId === 'string' && args.betId ? args.betId : undefined,
      // `goal` is the ergonomic alias for `criteria` (the /goal convergence condition); either sets it.
      criteria: args.criteria !== undefined ? String(args.criteria) : (args.goal !== undefined ? String(args.goal) : undefined),
      dependsOn: Array.isArray(args.dependsOn) ? args.dependsOn.map(String) : undefined,
      // `wait` (block) and `poke_on_done` (async wake) both imply autoDispatch — you can't await/be-woken
      // by work that never starts.
      autoDispatch: args.autoDispatch === true || waiting || pokeOnDone,
      pokeOnDone,
      mode: args.mode === 'interactive' ? 'interactive' : undefined,
      // Per-task tuning for the DISPATCHED session (validated server-side); undefined → agent/workspace default.
      model: typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined,
      effort: typeof args.effort === 'string' && args.effort.trim() ? args.effort.trim() : undefined,
      startAt: parseStart(args.start),
      dueAt: parseDue(args.due),
    }),
  });
  const d = (await res.json()) as { ok?: boolean; id?: string; error?: string; proposed?: boolean; suggestedAssignee?: string; duplicate?: boolean; message?: string };
  if (!d.ok) return `Could not create the task: ${d.error ?? 'unknown error'}`;
  // Already open on the board — the server composes the sentence (this process can outlive a server upgrade).
  if (d.duplicate) return d.message ?? `Not filed — ${d.id} is already open with that title. Add to it with task_update instead.`;
  // Not on the board yet: an agent-filed task that doesn't dispatch waits for a human to accept it. Say so
  // plainly, or the agent reads its own proposal as committed work and waits on it (or files it again).
  if (d.proposed) {
    const pick = d.suggestedAssignee ? ` with ${d.suggestedAssignee} suggested to work it` : '';
    return `Proposed task ${d.id}: "${title}"${pick}. It is in a human's Inbox for review — NOT on the board and not ` +
      'being worked until they accept it. Do not re-file it or wait on it; carry on with your own work.';
  }
  const who = args.assignee ? ` (assigned to ${String(args.assignee)})` : ' (open — anyone can claim it)';
  // wait:true → delegate synchronously: file it, then block until the delegate closes the loop.
  if (waiting) {
    const outcome = await taskWait({ id: d.id, timeoutSeconds: args.timeoutSeconds });
    return `Filed task ${d.id}: "${title}"${who}.\n${outcome}`;
  }
  // poke_on_done (explicit or the agent→agent default) → don't poll or wait. End your turn; the result
  // reaches you if you are still up when it lands. It is NOT a promise of a new run: a completion reaching
  // a caller that has exited is dropped rather than resurrecting it (docs/tasks-plan.md §3.8), because the
  // result is durable on the task and the owner already has the card. A hand-back or a dead delegate DOES
  // wake a cold caller — those are the cases where the caller is the only one who can move the work. Say so
  // plainly here: an agent told "you'll be woken" that then isn't will sit and wait for nothing.
  if (pokeOnDone) {
    return `Filed task ${d.id}: "${title}"${who}. End your turn — no polling. The result comes to you if you're still running when it lands; if your run has ended by then it stays on the task (task_get "${d.id}"), and you'll only be woken back up if it comes back BLOCKED or its run dies.`;
  }
  return `Filed task ${d.id}: "${title}"${who}. Track it with task_get "${d.id}".`;
}

// Block until a handed-off task reaches a terminal state, driving its dispatch/retry via /api/tasks/wait.
// The caller's session stays alive on this pending tool call and resumes with the result — same shape as
// `ask`, but waiting on another agent's task rather than a human's answer.
async function taskWait(args: Record<string, unknown>): Promise<string> {
  const id = String(args.id ?? '').trim();
  if (!id) return 'Which task? (id is required).';
  const requested = typeof args.timeoutSeconds === 'number' ? args.timeoutSeconds : undefined;
  // Interactive callers can afford a long block (a human can steer); unattended runs park sooner so a stuck
  // child can't strand them. An explicit timeoutSeconds always wins. Clamped to [10s, 6h].
  const ceilingS = UNATTENDED ? TASK_WAIT_S : Math.max(TASK_WAIT_S, 3600);
  const maxWaitS = Math.min(21600, Math.max(10, requested ?? ceilingS));
  const deadline = Date.now() + maxWaitS * 1000;
  let lastStatus = '';
  while (Date.now() < deadline) {
    const res = await fetch(AOS_URL + '/api/tasks/wait', {
      method: 'POST',
      headers: H({ 'content-type': 'application/json' }),
      body: JSON.stringify({ session: SESSION, id }),
    });
    const d = (await res.json()) as { ok?: boolean; error?: string; status?: string; terminal?: boolean; note?: string | null };
    if (!d.ok) return `Could not wait on task ${id}: ${d.error ?? 'unknown error'}`;
    lastStatus = d.status ?? lastStatus;
    // done/cancelled are terminal; blocked won't finish on its own, so stop waiting and surface it too.
    if (d.terminal || d.status === 'blocked') {
      const note = d.note ? ` — ${d.note}` : '';
      if (d.status === 'done') return `Task ${id} completed${note}. You can continue.`;
      if (d.status === 'cancelled') return `Task ${id} was cancelled${note}.`;
      return `Task ${id} is blocked and needs attention${note}. It won't finish on its own — read task_get "${id}" and decide how to proceed.`;
    }
    await sleep(3000);
  }
  const where = lastStatus ? ` (currently "${lastStatus}")` : '';
  return `Task ${id} hasn't finished within ${maxWaitS}s${where}. It's still running in the background — call task_wait or task_get "${id}" again to keep watching, or move on and check back later.`;
}

// ── Goals: read the strategic layer + propose a new one ───────────────────────
async function goalList(args: Record<string, unknown>): Promise<string> {
  const u = new URL(AOS_URL + '/api/goals/list');
  u.searchParams.set('session', SESSION);
  if (args.status) u.searchParams.set('status', String(args.status));
  if (args.query) u.searchParams.set('q', String(args.query));
  if (typeof args.limit === 'number') u.searchParams.set('limit', String(args.limit));
  const res = await fetch(u, { headers: H() });
  const data = (await res.json()) as { goals?: Array<{ id: string; title: string; status: string; target?: string }>; mainGoalId?: string | null };
  const role = (id: string) => (data.mainGoalId === id ? ' [MAIN GOAL]' : '');
  const goals = data.goals ?? [];
  if (!goals.length) return 'No goals match. If you see a direction worth making explicit, suggest one with goal_propose.';
  return goals
    .map((g) => `- [${g.status}] ${g.id} — ${g.title}${g.target ? ` (target: ${g.target})` : ''}${role(g.id)}`)
    .join('\n') + '\n(Use goal_get <id> for detail.)';
}

async function goalGet(args: Record<string, unknown>): Promise<string> {
  const u = new URL(AOS_URL + '/api/goals/get');
  u.searchParams.set('session', SESSION);
  u.searchParams.set('id', String(args.id ?? ''));
  const res = await fetch(u, { headers: H() });
  if (!res.ok) return 'Goal not found.';
  const d = (await res.json()) as {
    goal?: { id: string; title: string; body?: string; status: string; target?: string };
    events?: Array<{ kind: string; body?: string; author: string }>;
    tasks?: Array<{ id: string; title: string; status: string }>;
    progress?: { total: number; done: number; counted: number; percent: number; byStatus?: Record<string, number> };
    metricStatus?: {
      metric: { name: string; unit?: string; target?: number; baseline?: number; direction: string; everyDays: number; source?: string };
      latest?: { value: number; at: number }; readings: number; verdict: string;
      setAside?: { count: number; units: string[] };
    } | null;
  };
  if (!d.goal) return 'Goal not found.';
  const g = d.goal;
  const timeline = (d.events ?? []).map((e) => `  · ${e.kind}${e.body ? `: ${e.body}` : ''} — ${e.author}`).join('\n');
  const p = d.progress;
  // Two lines, never one percentage: finishing the filed work and moving the number are different claims,
  // and a goal reading "100%" with nothing measured was taken for a result.
  const st = d.metricStatus;
  const m = st?.metric;
  const metricLine = !st || !m
    ? '\nMetric: not set — no reading can be recorded. Suggest one with goal_update({ id: "' + g.id + '", metric, rationale }); a human approves it.'
    : `\nMetric${g.status === 'draft' ? ' (suggested, approved when the goal is activated)' : ''}: ` +
      `${st.latest ? st.latest.value : g.status === 'draft' && m.baseline !== undefined ? `baseline ${m.baseline}` : 'no reading yet'}` +
      `${m.target !== undefined ? `${st.latest ? ' of ' : ', target '}${m.target}` : ''}${m.unit ? ` ${m.unit}` : ''}` +
      `${st.latest ? ` (${new Date(st.latest.at).toISOString().slice(0, 10)})` : ''} — ${m.name}; ` +
      `${m.direction === 'down' ? 'lower' : 'higher'} is better, measured every ${m.everyDays} days` +
      `${m.source ? `, from: ${m.source}` : ''}${g.status === 'draft' ? '' : `; ${st.readings} reading(s), verdict: ${st.verdict}${st.setAside ? ` (not counting ${st.setAside.count} older one(s) in ${st.setAside.units.join(', ')}, from before the unit changed)` : ''}`}`;
  // Proposed and cancelled tasks are left out of BOTH numbers, then named, so the count adds up.
  const left = [['proposed', 'proposed, not accepted yet'], ['cancelled', 'cancelled']]
    .filter(([k]) => p?.byStatus?.[k]).map(([k, label]) => `${p!.byStatus![k]} ${label}`).join(', ');
  const tasksLine = p && p.total
    ? `\nTasks: ${p.done} of ${p.counted} done${left ? ` (not counted: ${left})` : ''}`
    : '\nTasks: none linked yet — link work with task_create/task_update({ goalId: "' + g.id + '" }).';
  const taskLines = (d.tasks ?? []).map((t) => `  · [${t.status}] ${t.id} — ${t.title}`).join('\n');
  const tasksSection = d.tasks?.length ? `\n\nLinked tasks:\n${taskLines}` : '';
  return `${g.id} · [${g.status}]${g.target ? ` · target: ${g.target}` : ''}${metricLine}${tasksLine}\n${consoleLink('goals', g.id)}\n# ${g.title}\n${g.body ?? ''}\n\nActivity:\n${timeline || '  (none)'}${tasksSection}`;
}

// Bets — a goal's falsifiable attempts (src/state/bets.ts). The agent proposes, ships assets and
// measures them; the SERVER computes the verdict at window end, which is why none of these can write it.
async function betPost(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch(AOS_URL + path, {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, agent: AGENT, ...body }),
  });
  return (await res.json()) as Record<string, unknown>;
}

async function betPropose(args: Record<string, unknown>): Promise<string> {
  const goalId = String(args.goalId ?? '').trim();
  const title = String(args.title ?? '').trim();
  if (!goalId) return 'bet_propose needs a goalId (call goal_list to find it).';
  if (!title) return 'bet_propose needs a title.';
  const d = await betPost('/api/agent/bets/propose', {
    goalId, title,
    hypothesis: args.hypothesis !== undefined ? String(args.hypothesis) : undefined,
    lever: args.lever !== undefined ? String(args.lever) : undefined,
    expectedLift: args.expectedLift !== undefined ? Number(args.expectedLift) : undefined,
    baseline: args.baseline !== undefined ? Number(args.baseline) : undefined,
    windowDays: args.windowDays !== undefined ? Number(args.windowDays) : undefined,
    parentId: args.parentId !== undefined ? String(args.parentId) : undefined,
    start: args.start === false ? false : undefined,
    runner: args.runner !== undefined ? String(args.runner) : undefined,
  });
  if (!d.ok) return `Could not open the bet: ${String(d.error ?? 'unknown error')}`;
  const bet = d.bet as { id: string; state: string; windowDays: number; judgeAt?: number; expectedLift?: number };
  if (bet.state === 'proposed') return `Bet ${bet.id} is proposed and waits for a person to start or decline it. Its ${bet.windowDays}-day window begins when they start it. Do not begin the work yet.`;
  const when = bet.judgeAt ? new Date(bet.judgeAt).toISOString().slice(0, 10) : `${bet.windowDays} days from its start`;
  return `Bet ${bet.id} is ${bet.state}. It will be judged on ${when} from the assets you record against it`
    + `${bet.expectedLift !== undefined ? `, against the ${bet.expectedLift} you predicted` : ' (no prediction set, so only the measured movement will be reported)'}.`
    + ' Record each thing you ship with `asset_record`, and its numbers with `asset_measure` on every measuring run.';
}

async function betList(args: Record<string, unknown>): Promise<string> {
  const d = await betPost('/api/agent/bets/list', {
    goalId: args.goalId !== undefined ? String(args.goalId) : undefined,
    state: args.state !== undefined ? String(args.state) : undefined,
    limit: args.limit !== undefined ? Number(args.limit) : undefined,
  });
  const bets = (d.bets as Array<Record<string, unknown>>) ?? [];
  // Slot line: how many live bets this goal has against the cap, so the agent knows whether it may open
  // one without discovering the answer as a refusal.
  const cap = Number(d.cap ?? 0);
  const live = d.live !== undefined ? Number(d.live) : undefined;
  const slots = cap && live !== undefined
    ? `slots: ${live}/${cap} live${live >= cap ? ' — full, judge or kill one before proposing' : ` (${cap - live} free)`}\n\n`
    : '';
  if (!bets.length) return slots + 'No bets match. (A goal with no bets is one nobody is attempting — open one with `bet_propose`.)';
  return slots + bets.map((b) => {
    const assets = (b.assets as Array<Record<string, unknown>>) ?? [];
    const measured = assets.filter((a) => a.value !== undefined);
    const total = measured.reduce((s, a) => s + Number(a.value ?? 0), 0);
    const judge = b.judgeAt ? new Date(Number(b.judgeAt)).toISOString().slice(0, 10) : '—';
    return `${b.id} [${b.state}] ${b.title}\n`
      + `  hypothesis: ${b.hypothesis || '(none)'}\n`
      + `  window ${b.windowDays}d, judge on ${judge}; baseline ${b.baseline ?? 0}, expected ${b.expectedLift ?? '(none)'}\n`
      + `  assets ${assets.length} (${measured.length} measured, total ${+total.toFixed(2)})`
      + (b.tasks && Number((b.tasks as { total?: number }).total) > 0
        ? `; tasks ${(b.tasks as { done: number }).done}/${(b.tasks as { total: number }).total} done (file more with task_create({ betId: "${b.id}" }))`
        : ['proposed', 'waiting', 'running'].includes(String(b.state)) ? `; no tasks yet — file the work with task_create({ betId: "${b.id}" })` : '')
      + `${b.verdict ? `\n  verdict: ${b.verdict} — ${b.verdictNote ?? ''}` : ''}`
      + `${b.lesson ? `\n  lesson: ${b.lesson}` : ''}`
      + `${assets.length ? `\n  ${assets.map((a) => `${a.url} → ${a.value ?? 'unmeasured'}${a.indexed === false ? ' (not indexed)' : ''}`).join('\n  ')}` : ''}`;
  }).join('\n\n');
}

async function betUpdate(args: Record<string, unknown>): Promise<string> {
  const betId = String(args.betId ?? '').trim();
  if (!betId) return 'bet_update needs a betId (call bet_list).';
  const d = await betPost('/api/agent/bets/update', {
    betId,
    state: args.state !== undefined ? String(args.state) : undefined,
    lesson: args.lesson !== undefined ? String(args.lesson) : undefined,
    hypothesis: args.hypothesis !== undefined ? String(args.hypothesis) : undefined,
    expectedLift: args.expectedLift !== undefined ? Number(args.expectedLift) : undefined,
    baseline: args.baseline !== undefined ? Number(args.baseline) : undefined,
    windowDays: args.windowDays !== undefined ? Number(args.windowDays) : undefined,
  });
  if (!d.ok) return `Could not update the bet: ${String(d.error ?? 'unknown error')}`;
  const bet = d.bet as { id: string; state: string; verdict?: string; observedLift?: number };
  return `Bet ${bet.id} is now ${bet.state}`
    + `${bet.verdict ? ` (measured verdict: ${bet.verdict}, lift ${bet.observedLift ?? 0} — unchanged by this edit)` : ''}.`;
}

async function assetRecord(args: Record<string, unknown>): Promise<string> {
  const betId = String(args.betId ?? '').trim();
  const url = String(args.url ?? '').trim();
  if (!betId || !url) return 'asset_record needs a betId and a url.';
  const d = await betPost('/api/agent/bets/asset', {
    betId, url,
    kind: args.kind !== undefined ? String(args.kind) : undefined,
    taskId: args.taskId !== undefined ? String(args.taskId) : undefined,
  });
  if (!d.ok) return `Could not record the asset: ${String(d.error ?? 'unknown error')}`;
  const a = d.asset as { id: string; url: string };
  return `Recorded ${a.url} against bet ${betId}. Measure it with \`asset_measure\` on each measuring run — an unmeasured asset counts as untested, not as zero.`;
}

async function assetMeasure(args: Record<string, unknown>): Promise<string> {
  const betId = String(args.betId ?? '').trim();
  const url = String(args.url ?? '').trim();
  if (!betId || !url) return 'asset_measure needs a betId and the asset url.';
  const d = await betPost('/api/agent/bets/measure', {
    betId, url,
    value: args.value !== undefined ? Number(args.value) : undefined,
    secondary: args.secondary !== undefined ? Number(args.secondary) : undefined,
    position: args.position !== undefined ? Number(args.position) : undefined,
    indexed: args.indexed !== undefined ? args.indexed === true : undefined,
    state: args.state !== undefined ? String(args.state) : undefined,
  });
  if (!d.ok) return `Could not measure the asset: ${String(d.error ?? 'unknown error')}`;
  const a = d.asset as { url: string; value?: number; indexed?: boolean; position?: number };
  return `${a.url}: value ${a.value ?? 'unset'}${a.position !== undefined ? `, position ${a.position}` : ''}${a.indexed === false ? ', not indexed yet' : ''}.`;
}

async function goalMeasure(args: Record<string, unknown>): Promise<string> {
  const goalId = String(args.goalId ?? '').trim();
  const value = Number(args.value);
  if (!goalId) return 'goal_measure needs a goalId (call goal_list to find it).';
  if (!Number.isFinite(value)) return 'goal_measure needs `value` as a plain number in the metric\'s own units.';
  const res = await fetch(AOS_URL + '/api/goals/measure', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({
      session: SESSION,
      agent: AGENT,
      goalId,
      value,
      note: args.note ? String(args.note) : undefined,
      at: args.at != null && args.at !== '' ? String(args.at) : undefined,
    }),
  });
  const d = (await res.json()) as {
    ok?: boolean;
    verdict?: string;
    metric?: string;
    target?: number | null;
    error?: string;
    reading?: { at?: number };
  };
  if (!d.ok) return `Could not record the reading: ${d.error ?? 'unknown error'}`;
  const target = d.target != null ? `, target ${d.target}` : '';
  // Echo the date it was filed under when it isn't today, so a backfill loop can tell whether `at` landed
  // instead of discovering weeks later that every reading shares one timestamp.
  const dated =
    d.reading?.at && Date.now() - d.reading.at > 86_400_000
      ? ` dated ${new Date(d.reading.at).toISOString().slice(0, 10)}`
      : '';
  const verdict = d.verdict
    ? {
        achieved: 'The goal has now reached its target — a human decides whether to close it or raise the bar.',
        measuring: 'The number is moving the right way.',
        flat: 'Enough readings now show the number is NOT moving — the humans on this goal have been told.',
        regressing: 'The number is moving the WRONG way — the humans on this goal have been told.',
        unmeasured: 'Readings had lapsed; this one restarts the record.',
        new: 'Too few readings yet to say whether it is working.',
      }[d.verdict] ?? ''
    : '';
  return `Recorded ${value}${dated} for ${d.metric ?? 'the metric'}${target}. ${verdict}`.trim();
}

async function goalPropose(args: Record<string, unknown>): Promise<string> {
  const title = String(args.title ?? '').trim();
  if (!title) return 'A goal needs a title.';
  const res = await fetch(AOS_URL + '/api/goals/propose', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({
      session: SESSION, title,
      body: args.body !== undefined ? String(args.body) : undefined,
      target: args.target !== undefined ? String(args.target) : undefined,
      labels: Array.isArray(args.labels) ? args.labels.map(String) : undefined,
      metric: args.metric, // passed through untouched: the server names the field that is wrong
      due: args.due !== undefined ? String(args.due) : undefined,
      parentId: args.parentId ? String(args.parentId) : undefined,
    }),
  });
  const d = (await res.json()) as { ok?: boolean; id?: string; metric?: string | null; error?: string };
  return d.ok
    ? `Proposed goal ${d.id}: "${title}" — it's a draft in the inbox for an owner/admin to review and activate. It won't steer the fleet until then.\n${d.metric ? `Suggested metric: ${d.metric}. Activating the goal approves it; readings are refused until then.` : 'No metric suggested, so no result can be recorded on this goal. If success is a number, add one with goal_update({ id, metric, rationale }).'}\n${consoleLink('goals', d.id!)}`
    : `Could not propose goal: ${d.error ?? 'unknown error'}`;
}

async function goalUpdate(args: Record<string, unknown>): Promise<string> {
  if (!String(args.id ?? '').trim()) return 'goal_update needs the id of the goal to edit (see goal_list).';
  if (!String(args.rationale ?? '').trim()) return 'goal_update needs a rationale — the human reviewing the change reads it.';
  const res = await fetch(AOS_URL + '/api/goals/update', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({
      session: SESSION,
      id: String(args.id), rationale: String(args.rationale),
      ...(args.status !== undefined ? { status: String(args.status) } : {}),
      ...(args.title !== undefined ? { title: String(args.title) } : {}),
      ...(args.body !== undefined ? { body: String(args.body) } : {}),
      ...(args.target !== undefined ? { target: String(args.target) } : {}),
      ...(args.metric !== undefined ? { metric: args.metric } : {}),
      ...(Array.isArray(args.labels) ? { labels: args.labels.map(String) } : {}),
      ...('dueAt' in args ? { dueAt: args.dueAt === null ? null : Number(args.dueAt) } : {}),
      ...(args.note !== undefined ? { note: String(args.note) } : {}),
      ...(args.dryRun === true ? { dryRun: true } : {}),
    }),
  });
  const d = (await res.json()) as { ok?: boolean; message?: string; error?: string };
  return d.ok ? (d.message ?? 'Done.') : `Could not update goal: ${d.error ?? 'unknown error'}`;
}

// ── Agents: author new agents ─────────────────────────────────────────────────
async function agentCreate(args: Record<string, unknown>): Promise<string> {
  const id = String(args.id ?? '').trim().toLowerCase();
  const description = String(args.description ?? '').trim();
  const claudeMd = String(args.claudeMd ?? '');
  if (!id) return 'A new agent needs an id (lowercase letters, digits and hyphens).';
  if (!description) return 'A new agent needs a one-line description.';
  if (!claudeMd.trim()) return "A new agent needs a CLAUDE.md (its system prompt).";
  const res = await fetch(AOS_URL + '/api/agents/create', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({
      session: SESSION, id, description, claudeMd,
      category: args.category !== undefined ? String(args.category) : undefined,
      model: args.model !== undefined ? String(args.model) : undefined,
      effort: args.effort !== undefined ? String(args.effort) : undefined,
      examplePrompts: Array.isArray(args.examplePrompts) ? args.examplePrompts.map(String) : undefined,
      icon: args.icon !== undefined ? String(args.icon) : undefined,
      shellSecrets: Array.isArray(args.shellSecrets) ? args.shellSecrets.map(String) : undefined,
    }),
  });
  const d = (await res.json()) as { ok?: boolean; id?: string; error?: string };
  if (!d.ok) return `Could not create the agent: ${d.error ?? 'unknown error'}`;
  return `Created agent "${d.id}". It's live in the console now (grouped under ${args.category ? String(args.category) : 'Uncategorized'}); a human can run or assign it, and refine it from its console page. (agent_update only edits your own listing, not other agents.)`;
}

/**
 * The edit tools' reply is composed SERVER-SIDE (`message`) and echoed here verbatim.
 *
 * This is not a style choice. An MCP server is spawned per session and lives as long as that session,
 * while the lane the call actually takes is decided by the long-running server — so a client that
 * composes its own outcome sentence keeps asserting the OLD behaviour after the server is upgraded
 * beneath it. That is exactly how a live session came to report "NOTHING changes until an owner
 * approves" about an edit the (newer) server had already applied. Composing the sentence where the
 * decision is made means a stale session can only be silent about a new outcome, never wrong about it.
 */
function outcomeText(d: { message?: string }, fallback: string): string {
  return d.message ?? fallback;
}

async function agentGet(args: Record<string, unknown>): Promise<string> {
  // The read counterpart the edit tools depend on. Without it, "replace the whole document" is being
  // asked of a caller that cannot see the document.
  const res = await fetch(AOS_URL + '/api/agents/get', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, id: args.id !== undefined ? String(args.id) : undefined }),
  });
  const d = (await res.json()) as {
    ok?: boolean; id?: string; self?: boolean; description?: string; category?: string; icon?: string;
    model?: string; effort?: string; outputStyle?: string; examplePrompts?: string[];
    claudeMd?: string; chars?: number; budget?: number; budgetNote?: string; baseHash?: string; latestRev?: number | null; error?: string;
  };
  if (!d.ok) return `Could not read that agent: ${d.error ?? 'unknown error'}`;
  const meta = [
    `agent: ${d.id}${d.self ? ' (you)' : ''}`,
    `description: ${d.description || '(none)'}`,
    d.category ? `category: ${d.category}` : null,
    d.model ? `model: ${d.model}` : null,
    d.effort ? `effort: ${d.effort}` : null,
    d.examplePrompts?.length ? `starter prompts: ${d.examplePrompts.map((p) => `"${p}"`).join(', ')}` : null,
    `CLAUDE.md: ${d.chars} chars${d.budget ? ` of a ${d.budget}-char budget` : ''}${d.latestRev ? ` · latest rev ${d.latestRev}` : ''}`,
    d.budgetNote ? `⚠ ${d.budgetNote}` : null,
    `baseHash: ${d.baseHash}  ← pass this as baseHash when you edit, so a stale copy is refused instead of clobbering`,
  ].filter(Boolean).join('\n');
  return `${meta}\n\n----- CLAUDE.md (verbatim) -----\n${d.claudeMd ?? ''}\n----- end CLAUDE.md -----\n\nTo change part of this, use claudeMdEdits (anchored) or claudeMdAppend — NOT a hand-retyped claudeMd.`;
}

/** The CLAUDE.md change shapes + preconditions both edit tools share, copied onto the request body. */
function copyEditArgs(args: Record<string, unknown>, body: Record<string, unknown>): void {
  for (const k of ['description', 'claudeMd', 'claudeMdAppend', 'baseHash', 'category', 'model', 'effort', 'icon'] as const) {
    if (args[k] !== undefined) body[k] = String(args[k]);
  }
  if (Array.isArray(args.claudeMdEdits)) {
    body.claudeMdEdits = args.claudeMdEdits.map((e) => {
      const o = (e ?? {}) as Record<string, unknown>;
      return { oldString: String(o.oldString ?? ''), newString: String(o.newString ?? '') };
    });
  }
  if (Array.isArray(args.examplePrompts)) body.examplePrompts = args.examplePrompts.map(String);
  if (args.dryRun === true) body.dryRun = true;
}

async function agentUpdate(args: Record<string, unknown>): Promise<string> {
  // Self-only: an agent refines its OWN listing. Default the target to this session's agent; the server
  // rejects any other id. Every change is snapshotted (see agent_history / agent_revert) so it's reversible.
  const id = String(args.id ?? AGENT).trim().toLowerCase();
  const body: Record<string, unknown> = { session: SESSION, id };
  copyEditArgs(args, body);
  if (args.confirmRewrite === true) body.confirmRewrite = true;
  const res = await fetch(AOS_URL + '/api/agents/update', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify(body),
  });
  const d = (await res.json()) as { ok?: boolean; id?: string; rev?: number | null; message?: string; error?: string };
  if (!d.ok) return `Could not update the agent: ${d.error ?? 'unknown error'}`;
  return outcomeText(d, `Updated your listing "${id}"${d.rev ? ` (saved as rev ${d.rev} — revert with agent_revert)` : ''}. The next session you run will use it.`);
}

async function agentProposeUpdate(args: Record<string, unknown>): Promise<string> {
  // Cross-agent: what happens depends on the proposer's maturity AND the shape of the edit. The server
  // decides and says which — never assert an outcome from here (see outcomeText).
  const id = String(args.id ?? '').trim().toLowerCase();
  if (!id) return 'agent_propose_update needs id — the agent you want to edit.';
  if (!String(args.rationale ?? '').trim()) return 'agent_propose_update needs a rationale — the owner sees it on the review card.';
  const body: Record<string, unknown> = { session: SESSION, id, rationale: String(args.rationale) };
  copyEditArgs(args, body);
  const res = await fetch(AOS_URL + '/api/agent/agent/propose', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify(body),
  });
  const d = (await res.json()) as { ok?: boolean; preview?: string; applied?: boolean; rev?: number | null; maturity?: number; message?: string; error?: string };
  if (!d.ok) return `Could not propose the edit: ${d.error ?? 'unknown error'}`;
  const what = d.preview ? ` (${d.preview})` : '';
  return outcomeText(d, d.applied
    ? `APPLIED your edit to "${id}"${what} — it took effect immediately, without a human approving it.${d.rev ? ` Saved as rev ${d.rev}.` : ''} An owner has been notified and can revert it.`
    : `Proposed an edit to "${id}"${what} — it's in an owner's inbox for review. NOTHING changes until an owner who can run "${id}" approves it.`);
}

async function agentHistory(): Promise<string> {
  const res = await fetch(AOS_URL + '/api/agents/history', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION }),
  });
  const d = (await res.json()) as { ok?: boolean; revisions?: Array<{ rev: number; author: string; summary: string | null; createdAt: number; description: string; claudeChars: number }>; error?: string };
  if (!d.ok) return `Could not read history: ${d.error ?? 'unknown error'}`;
  if (!d.revisions?.length) return 'No revisions yet — your listing has not been edited.';
  return 'Your listing revisions (newest first):\n' + d.revisions
    .map((r) => `  rev ${r.rev} · ${new Date(r.createdAt).toISOString().slice(0, 16).replace('T', ' ')} · ${r.author}${r.summary ? ` — ${r.summary}` : ''}`)
    .join('\n') + '\n\nUse agent_revert { rev } to roll back to one.';
}

async function agentRevert(args: Record<string, unknown>): Promise<string> {
  const rev = Number(args.rev);
  if (!Number.isInteger(rev) || rev < 1) return 'Which revision? Pass rev (a positive integer from agent_history).';
  const res = await fetch(AOS_URL + '/api/agents/revert', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, rev }),
  });
  const d = (await res.json()) as { ok?: boolean; toRev?: number; rev?: number | null; error?: string };
  if (!d.ok) return `Could not revert: ${d.error ?? 'unknown error'}`;
  return `Reverted your listing to rev ${d.toRev}${d.rev ? ` (recorded as rev ${d.rev})` : ''}. The next session you run will use it.`;
}

// ── Apps: build hosted apps (proposed → a human publishes) ────────────────────────────────────────
async function appCreate(args: Record<string, unknown>): Promise<string> {
  const id = String(args.id ?? '').trim().toLowerCase();
  const name = String(args.name ?? '').trim();
  if (!id) return 'A new app needs an id (a DNS-safe slug, e.g. "mini-crm").';
  if (!name) return 'A new app needs a name.';
  const res = await fetch(AOS_URL + '/api/apps/create', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({
      session: SESSION, id, name,
      serverJs: args.serverJs !== undefined ? String(args.serverJs) : undefined,
      icon: args.icon !== undefined ? String(args.icon) : undefined,
      capabilities: args.capabilities,
    }),
  });
  const d = (await res.json()) as { ok?: boolean; id?: string; error?: string };
  if (!d.ok) return `Could not create the app: ${d.error ?? 'unknown error'}`;
  return `Built app "${name}" (\`${id}\`) — it's PROPOSED. An owner/admin can review its code + capabilities and publish it; once published it's live at /apps/${id}. Edit it with app_update.`;
}

async function appList(): Promise<string> {
  const res = await fetch(AOS_URL + `/api/apps/list?session=${encodeURIComponent(SESSION)}`, { headers: H() });
  const d = (await res.json()) as { ok?: boolean; apps?: Array<{ id: string; name: string; published: boolean; status: string; createdBy?: string }>; error?: string };
  if (!d.ok) return `Could not list apps: ${d.error ?? 'unknown error'}`;
  if (!d.apps?.length) return 'No hosted apps yet. Build one with app_create.';
  return 'Hosted apps:\n' + d.apps
    .map((a) => `  ${a.id} · ${a.name} · ${a.published ? `published (${a.status})` : 'proposed'}${a.createdBy ? ` · by ${a.createdBy}` : ''}`)
    .join('\n');
}

async function appUpdate(args: Record<string, unknown>): Promise<string> {
  const id = String(args.id ?? '').trim().toLowerCase();
  if (!id) return 'Which app? Pass its id.';
  const body: Record<string, unknown> = { session: SESSION, id };
  for (const k of ['name', 'icon', 'lifecycle', 'serverJs'] as const) if (args[k] !== undefined) body[k] = String(args[k]);
  if (args.capabilities !== undefined) body.capabilities = args.capabilities;
  const res = await fetch(AOS_URL + '/api/apps/update', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify(body),
  });
  const d = (await res.json()) as { ok?: boolean; id?: string; live?: boolean; pendingCapabilities?: string[]; error?: string };
  if (!d.ok) return `Could not update the app: ${d.error ?? 'unknown error'}`;
  const pending = d.pendingCapabilities?.length
    ? ` The extra access you asked for (${d.pendingCapabilities.join('; ')}) is waiting for an owner/admin; until then the app runs on its current access.`
    : '';
  return `Updated app "${id}".${d.live ? ' It is live — the change takes effect on its next open.' : ''}${pending}`;
}

async function appFiles(args: Record<string, unknown>): Promise<string> {
  const id = String(args.id ?? '').trim().toLowerCase();
  if (!id) return 'Which app? Pass its id.';
  const qs = new URLSearchParams({ session: SESSION, id });
  if (args.path !== undefined) qs.set('path', String(args.path));
  const res = await fetch(AOS_URL + '/api/apps/files?' + qs.toString(), { headers: H() });
  const d = (await res.json()) as { ok?: boolean; files?: Array<{ path: string; bytes: number }>; path?: string; content?: string; error?: string };
  if (!d.ok) return `Could not read the app's files: ${d.error ?? 'unknown error'}`;
  if (d.content !== undefined) return `${d.path}:\n\n${d.content}`;
  if (!d.files?.length) return 'This app has no source files yet.';
  return `Files in "${id}":\n` + d.files.map((f) => `  ${f.path} (${f.bytes} bytes)`).join('\n');
}

async function appWriteFile(args: Record<string, unknown>): Promise<string> {
  const id = String(args.id ?? '').trim().toLowerCase();
  const filePath = String(args.path ?? '').trim();
  if (!id || !filePath) return 'app_write_file needs an app id and a file path.';
  const res = await fetch(AOS_URL + '/api/apps/file/write', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, id, path: filePath, content: args.content != null ? String(args.content) : '' }),
  });
  const d = (await res.json()) as { ok?: boolean; live?: boolean; error?: string };
  if (!d.ok) return `Could not write ${filePath}: ${d.error ?? 'unknown error'}`;
  return `Wrote ${filePath} in "${id}".${d.live ? ' The app is live — the change takes effect on its next open.' : ''}`;
}

async function appDeleteFile(args: Record<string, unknown>): Promise<string> {
  const id = String(args.id ?? '').trim().toLowerCase();
  const filePath = String(args.path ?? '').trim();
  if (!id || !filePath) return 'app_delete_file needs an app id and a file path.';
  const res = await fetch(AOS_URL + '/api/apps/file/delete', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, id, path: filePath }),
  });
  const d = (await res.json()) as { ok?: boolean; error?: string };
  if (!d.ok) return `Could not delete ${filePath}: ${d.error ?? 'unknown error'}`;
  return `Deleted ${filePath} from "${id}".`;
}

// ── Secrets vault: shared credential handoff (value stays out of every durable plane) ─────────────
async function secretPut(args: Record<string, unknown>): Promise<string> {
  const key = String(args.key ?? '').trim();
  const value = args.value != null ? String(args.value) : '';
  if (!key) return 'A secret needs a key (the handle other agents fetch by, e.g. PROD_DB_URL).';
  if (!value) return 'A secret needs a value to store.';
  const res = await fetch(AOS_URL + '/api/agent/secret/put', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, key, value, reasoning: args.reasoning != null ? String(args.reasoning) : undefined }),
  });
  const d = (await res.json()) as { status?: string; detail?: string; replaced?: boolean; error?: string };
  if (d.error) return `Could not store the secret: ${d.error}`;
  if (d.status === 'stored') {
    return (d.replaced
      ? `REPLACED the shared secret "${key}" — every agent that resolves that key now gets the new value.`
      : `Stored secret "${key}" in the shared vault.`) +
      ` Hand it off by NAME — tell the other agent to secret_get "${key}". Never paste the value into a message, memory, or report.`;
  }
  if (d.status === 'denied') return `Storing "${key}" was not approved${d.detail ? `: ${d.detail}` : ''}.`;
  return `Could not store the secret${d.detail ? `: ${d.detail}` : ''}.`;
}

async function secretGet(args: Record<string, unknown>): Promise<string> {
  const key = String(args.key ?? '').trim();
  if (!key) return 'Which secret? Pass its key/handle, e.g. secret_get "PROD_DB_URL".';
  const res = await fetch(AOS_URL + '/api/agent/secret/get', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, key }),
  });
  const d = (await res.json()) as { status?: string; value?: string; detail?: string; error?: string };
  if (d.error) return `Could not read the secret: ${d.error}`;
  if (d.status === 'ok') return `${d.value}\n\n(Use this value directly — do not store or echo it into a memory, report, task, or the knowledge base.)`;
  if (d.status === 'denied') return `Reading "${key}" is not allowed${d.detail ? `: ${d.detail}` : ''}.`;
  return `No secret named "${key}" is in the vault. Check secret_list, or ask the agent/human who has it to secret_put it.`;
}

async function secretList(): Promise<string> {
  const u = new URL(AOS_URL + '/api/agent/secret/list');
  u.searchParams.set('session', SESSION);
  const res = await fetch(u, { headers: H() });
  const d = (await res.json()) as { secrets?: Array<{ key: string; updatedAt: number; updatedBy?: string }>; error?: string };
  if (d.error) return `Could not list secrets: ${d.error}`;
  const rows = d.secrets ?? [];
  if (!rows.length) return 'The shared vault has no secrets yet. Use secret_put to add one the team can share.';
  return 'Shared vault keys (metadata only — use secret_get to fetch a value):\n' +
    rows.map((s) => `• ${s.key}${s.updatedBy ? ` — set by ${s.updatedBy}` : ''}`).join('\n');
}

async function secretRequest(args: Record<string, unknown>): Promise<string> {
  const key = String(args.key ?? '').trim();
  if (!key) return 'secret_request needs the key name of the credential you need, e.g. secret_request({ key: "STRIPE_API_KEY" }).';
  const rotate = args.rotate === true;
  const res = await fetch(AOS_URL + '/api/agent/secret/request', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, key, rotate, reasoning: args.reasoning != null ? String(args.reasoning) : undefined }),
  });
  const d = (await res.json()) as { ok?: boolean; status?: string; mode?: string; locations?: string[]; waitId?: string; error?: string };
  if (!d.ok) return `Could not request the secret: ${d.error ?? 'unknown error'}`;
  const resume = d.waitId ? ` This conversation is resumed automatically when it is resolved (wait ${d.waitId}) — report and end your turn rather than checking back.` : '';
  // `exists` can't come back on a rotation — that short-circuit is exactly what rotate:true is for.
  if (d.status === 'exists') return `"${key}" is already in the vault and available to you — secret_get "${key}". If you HAVE it and it is being rejected (expired or revoked), ask for a replacement with secret_request({ key: "${key}", rotate: true, reasoning: "…" }).`;
  if (d.status === 'duplicate') return `A request for "${key}" is already awaiting review.${resume}`;
  if (d.mode === 'rotate') {
    const n = d.locations?.length ?? 0;
    return `Requested a ROTATION of "${key}" — an owner/admin will type a replacement value, overwriting the current one${n > 1 ? ` everywhere it is stored (${n} places)` : ''}. Do not keep retrying with the old value; it will not start working. Once rotated, secret_get "${key}" again for the new value (a shell env var only refreshes on your next session).${resume}`;
  }
  if (d.mode === 'access') return `Requested ACCESS to "${key}" — it's already in the vault but scoped away from you. An owner/admin will grant you access (the existing value is re-scoped to you; no one re-types it). Once granted, secret_get "${key}", or it'll be a shell env var on your next session if they inject it.${resume}`;
  return `Requested "${key}" — an owner/admin will provide it into the vault (they type the value, you never see it pasted here). Once fulfilled, secret_get "${key}", or it'll be a shell env var on your next session if they inject it.${resume}`;
}

async function connectionRequest(args: Record<string, unknown>): Promise<string> {
  const toolkit = String(args.toolkit ?? '').trim().toLowerCase();
  if (!toolkit) return 'connection_request needs the Composio toolkit slug you want connected, e.g. connection_request({ toolkit: "gmail" }).';
  const scope = args.scope === 'company' ? 'company' : 'personal';
  const res = await fetch(AOS_URL + '/api/agent/connection/request', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, toolkit, scope, reasoning: args.reasoning != null ? String(args.reasoning) : undefined }),
  });
  const d = (await res.json()) as { ok?: boolean; status?: string; scope?: string; waitId?: string; error?: string; message?: string };
  if (!d.ok) return `Could not request the connection: ${d.error ?? 'unknown error'}`;
  const s = d.scope ?? scope;
  // The server composes the "exists" answer (which MCP server holds which account) — echo it.
  if (d.status === 'exists') return d.message ?? `"${toolkit}" is already connected (${s}) and usable in this session — call the ${s === 'company' ? 'composio-company' : 'composio'} MCP server.`;
  const resume = d.waitId ? ` This conversation is resumed automatically once it is connected (wait ${d.waitId}) — don't schedule checks for it; report and end your turn.` : '';
  if (d.status === 'duplicate') return `A ${s} request to connect "${toolkit}" is already awaiting a human.${resume}`;
  return s === 'company'
    ? `Requested a COMPANY connection to "${toolkit}" — an owner/admin will complete the OAuth. Once connected it's reachable without a new session — you'll get a notice naming the MCP server that holds it.${resume}`
    : `Requested a PERSONAL connection to "${toolkit}" — the human you run as will complete the OAuth for their own account. Once connected it's reachable without a new session — you'll get a notice naming the MCP server that holds it.${resume}`;
}

// ── Per-member GitHub token refresh: recover a live run whose ~8h GH_TOKEN went bad mid-flight ──────
async function githubRefresh(): Promise<string> {
  const res = await fetch(AOS_URL + '/api/agent/github/refresh', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION }),
  });
  const d = (await res.json()) as { status?: string; token?: string; login?: string; refreshed?: boolean; detail?: string; error?: string };
  if (d.error) return `Could not refresh the GitHub token: ${d.error}`;
  switch (d.status) {
    case 'ok':
      // The env var can't be mutated from outside this process, so hand the new token back for the agent
      // to re-export. The git credential helper + gh both read $GH_TOKEN at call time.
      return (
        `${d.refreshed ? 'Refreshed' : 'Current'} GitHub token for ${d.login ?? 'you'} is ready. Run this in your shell, then retry your git/gh command:\n\n` +
        `export GH_TOKEN=${d.token} GITHUB_TOKEN=${d.token}\n\n` +
        '(This is your own identity — do not store or echo it into a memory, report, task, or the knowledge base.)'
      );
    case 'no_member':
      return 'This run has no linked GitHub identity to refresh — it acts under the company/bot credential. If git/gh is failing, ask a human to check the bot token in Settings → Integrations.';
    case 'not_connected':
      return 'You (the human you run as) have not linked a GitHub account, so there is no token to refresh. Ask them to connect GitHub in Settings, then retry.';
    case 'no_refresh_token':
      return 'Your GitHub token expired and cannot be auto-refreshed — no refresh token is stored (the GitHub App likely does not issue them). The human you run as must RE-LINK GitHub in Settings. Stop retrying git/gh until they do.';
    case 'not_configured':
      return 'GitHub is not configured for this workspace (no OAuth client id/secret), so the token cannot be refreshed. Ask an admin to set it up in Settings → Integrations.';
    case 'failed':
      return `The GitHub refresh was rejected${d.detail ? `: ${d.detail}` : ''}. The token may have been revoked — the human you run as should re-link GitHub in Settings. Stop retrying until they do.`;
    default:
      return `Could not refresh the GitHub token${d.detail ? `: ${d.detail}` : ''}.`;
  }
}

// ── A GitHub token for ANOTHER org: the `gh` half of multi-org (docs/github-multi-org-plan.md) ──────
// Plain git resolves per-repo through the session's credential helper; `gh` reads GH_TOKEN and ignores
// credential helpers, so it can only ever reach one org. Same loopback route the helper uses — including
// its refusal for a run carrying a linked human's identity.
async function githubOrgToken(args: Record<string, unknown>): Promise<string> {
  const org = String(args.org ?? '').trim();
  if (!org) return 'Name the GitHub org you need a token for.';
  const known = GH_ORGS.length ? ` The App is installed on: ${GH_ORGS.join(', ')}.` : '';
  const res = await fetch(AOS_URL + '/api/agent/github/credential', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, org }),
  });
  const d = (await res.json()) as { status?: string; token?: string; org?: string; expiresAt?: number; error?: string };
  if (d.error) return `Could not get a GitHub token for "${org}": ${d.error}`;
  switch (d.status) {
    case 'ok':
      return (
        `GitHub token for **${d.org ?? org}** is ready. Run this in your shell, then retry your \`gh\` command:\n\n` +
        `export GH_TOKEN=${d.token} GITHUB_TOKEN=${d.token}\n\n` +
        `It expires ${d.expiresAt ? `at ${new Date(d.expiresAt).toISOString()}` : 'within the hour'}, and it REPLACES your ambient token for the rest of this shell` +
        `${GH_PRIMARY_ORG ? ` — re-export the original (or run the above in a subshell) when you go back to ${GH_PRIMARY_ORG}` : ''}. ` +
        'Plain `git` needs none of this; it already picks the right credential per repository. ' +
        '(Do not store or echo this token into a memory, report, task, or the knowledge base.)'
      );
    case 'not_installed':
      return `The workspace GitHub App is not installed on "${org}", so there is no token to give you — this is not something you can retry your way past.${known} If the repo really is in "${org}", ask an owner to install the App there (Connections → Creds → GitHub → Install).`;
    case 'member_identity':
      return 'This run acts as a human who linked their own GitHub, so their token is already in use and it reaches every org they can. If `gh` is failing, the cause is their access to that repo, not the credential — do not swap in the bot.';
    case 'not_configured':
      return 'No company GitHub App is configured for this workspace, so there is no org token to mint. Ask an owner to set it up in Connections → Creds → GitHub.';
    case 'no_org':
      return `Name the GitHub org you need a token for.${known}`;
    default:
      return `Could not get a GitHub token for "${org}".${known}`;
  }
}

async function taskList(args: Record<string, unknown>): Promise<string> {
  const u = new URL(AOS_URL + '/api/tasks/list');
  u.searchParams.set('session', SESSION);
  if (args.status) u.searchParams.set('status', String(args.status));
  if (args.assignee) u.searchParams.set('assignee', String(args.assignee));
  if (args.label) u.searchParams.set('label', String(args.label));
  if (args.query) u.searchParams.set('q', String(args.query));
  if (typeof args.limit === 'number') u.searchParams.set('limit', String(args.limit));
  const res = await fetch(u, { headers: H() });
  const data = (await res.json()) as { tasks?: TaskLite[] };
  const tasks = data.tasks ?? [];
  if (!tasks.length) return 'No tasks match.';
  return tasks
    .map((t) => `- [${t.status}] ${t.id} · P${t.priority} — ${t.title}${t.assignee ? ` → ${t.assignee}` : ''}${t.labels?.length ? ` [${t.labels.join(', ')}]` : ''}`)
    .join('\n') + '\n(Use task_get <id> for detail, task_claim <id> to take one.)';
}

async function taskGet(args: Record<string, unknown>): Promise<string> {
  const u = new URL(AOS_URL + '/api/tasks/get');
  u.searchParams.set('session', SESSION);
  u.searchParams.set('id', String(args.id ?? ''));
  const res = await fetch(u, { headers: H() });
  if (!res.ok) return 'Task not found.';
  const d = (await res.json()) as { task?: TaskLite; events?: TaskEventLite[]; attachments?: TaskAttachmentLite[]; dependents?: string[] };
  if (!d.task) return 'Task not found.';
  const t = d.task;
  const timeline = (d.events ?? [])
    .map((e) => `  · ${e.kind}${e.body ? `: ${e.body}` : ''} — ${e.author}`)
    .join('\n');
  const files = (d.attachments ?? [])
    .map((a) => `  · ${a.filename} (${a.mime}, ${a.bytes} bytes) — ${a.uploadedBy}`)
    .join('\n');
  const attachSection = d.attachments?.length ? `\n\nAttachments:\n${files}` : '';
  // Dependencies: what this task waits on (it won't dispatch until they're done) and what it unblocks.
  const depLines: string[] = [];
  if (t.dependsOn?.length) depLines.push(`Depends on (won't run until these finish): ${t.dependsOn.join(', ')}`);
  if (d.dependents?.length) depLines.push(`Blocks (waiting on this): ${d.dependents.join(', ')}`);
  const depSection = depLines.length ? `\n${depLines.join('\n')}` : '';
  return `${t.id} · [${t.status}] · P${t.priority}${t.assignee ? ` · ${t.assignee}` : ''}${depSection}\n# ${t.title}\n${t.body ?? ''}\n\nActivity:\n${timeline || '  (none)'}${attachSection}`;
}

async function taskAttach(args: Record<string, unknown>): Promise<string> {
  const id = String(args.id ?? '').trim();
  const filePath = String(args.path ?? '').trim();
  if (!id || !filePath) return 'Both id and path are required.';
  const res = await fetch(AOS_URL + '/api/tasks/attach', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, id, path: filePath }),
  });
  const d = (await res.json()) as { ok?: boolean; filename?: string; error?: string };
  if (!d.ok) return `Could not attach: ${d.error ?? 'unknown error'}`;
  return `Attached ${d.filename} to task ${id}. It's now visible on the task (task_get "${id}").`;
}

async function taskClaim(args: Record<string, unknown>): Promise<string> {
  const res = await fetch(AOS_URL + '/api/tasks/claim', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, id: String(args.id ?? '') }),
  });
  const d = (await res.json()) as { ok?: boolean; task?: TaskLite; error?: string };
  if (!d.ok || !d.task) return `Could not claim: ${d.error ?? 'unknown error'}. Pick another task.`;
  return `Claimed ${d.task.id}: "${d.task.title}" — it's now yours and in "doing". Close it with task_update({ id:"${d.task.id}", status:"done", note:"…" }).`;
}

async function taskUpdate(args: Record<string, unknown>): Promise<string> {
  const id = String(args.id ?? '').trim();
  if (!id) return 'Which task? (id is required).';
  const res = await fetch(AOS_URL + '/api/tasks/update', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({
      session: SESSION, id,
      status: args.status !== undefined ? String(args.status) : undefined,
      note: args.note !== undefined ? String(args.note) : undefined,
      assignee: args.assignee === null ? null : (args.assignee !== undefined ? String(args.assignee) : undefined),
      priority: typeof args.priority === 'number' ? args.priority : undefined,
      labels: Array.isArray(args.labels) ? args.labels.map(String) : undefined,
      goalId: args.goalId === null ? null : (args.goalId !== undefined ? String(args.goalId) : undefined),
      betId: args.betId === null ? null : (typeof args.betId === 'string' && args.betId ? args.betId : undefined),
      criteria: args.criteria === null ? null : (args.criteria !== undefined ? String(args.criteria) : undefined),
      dependsOn: Array.isArray(args.dependsOn) ? args.dependsOn.map(String) : undefined,
      startAt: parseStart(args.start),
      dueAt: parseDue(args.due),
      // Sent as an explicit `null` when the agent blocks without declaring a blocker, so the server can
      // tell "this client HAS the field and the agent skipped it" (→ ask for it) from "an older MCP
      // process that predates the field" (→ absent, accept as before). An MCP server outlives a server
      // upgrade, so that distinction is the difference between a forcing function and breaking live runs.
      blockedOn: String(args.status ?? '') === 'blocked'
        ? (args.blockedOn !== undefined ? String(args.blockedOn) : null)
        : undefined,
      scheduleId: typeof args.scheduleId === 'string' && args.scheduleId ? args.scheduleId : undefined,
      options: Array.isArray(args.options) ? args.options.map(String) : undefined,
    }),
  });
  const d = (await res.json()) as { ok?: boolean; task?: TaskLite; error?: string };
  if (!d.ok || !d.task) return `Could not update: ${d.error ?? 'unknown error'}`;
  return `Updated ${d.task.id} → [${d.task.status}].`;
}

async function taskSay(args: Record<string, unknown>): Promise<string> {
  const id = String(args.id ?? '').trim();
  const message = String(args.message ?? '').trim();
  if (!id || !message) return 'task_say needs an id and a message.';
  const res = await fetch(AOS_URL + '/api/tasks/say', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, id, message }),
  });
  const d = (await res.json()) as { ok?: boolean; error?: string; mentioned?: string[]; agents?: { agent: string; status: string }[] };
  if (!d.ok) return `Could not post to task ${id}: ${d.error ?? 'unknown error'}.`;
  const pulled = (d.agents ?? []).filter((a) => a.status !== 'none').map((a) => `@${a.agent} (${a.status})`);
  const pinged = (d.mentioned ?? []).length;
  const extra = [pulled.length ? `pulled in ${pulled.join(', ')}` : '', pinged ? `notified ${pinged} teammate${pinged > 1 ? 's' : ''}` : ''].filter(Boolean).join('; ');
  return `Posted to task ${id}'s discussion${extra ? ` — ${extra}` : ''}.`;
}

async function taskDispatch(args: Record<string, unknown>): Promise<string> {
  const id = String(args.id ?? '').trim();
  if (!id) return 'Which task? (id is required).';
  const res = await fetch(AOS_URL + '/api/tasks/dispatch', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({ session: SESSION, id }),
  });
  const d = (await res.json()) as { ok?: boolean; sessionId?: string; error?: string };
  if (!d.ok) return `Could not dispatch task ${id}: ${d.error ?? 'unknown error'}.`;
  return `Dispatched task ${id} — a session is now working it. Track progress with task_get "${id}".`;
}

function verdict(effect?: string, level?: string): string {
  if (effect === 'allow') return 'allowed';
  if (effect === 'deny') return 'DENIED';
  if (effect === 'approve') return `needs ${level ?? 'human'} approval`;
  return 'unknown';
}

async function listCapabilities(): Promise<string> {
  const u = new URL(AOS_URL + '/api/agent/policy');
  u.searchParams.set('session', SESSION);
  const res = await fetch(u, { headers: H() });
  const data = (await res.json()) as {
    capabilities?: Array<{ id: string; description?: string; effect?: string; level?: string }>;
    error?: string;
  };
  if (data.error) return `Could not list capabilities: ${data.error}`;
  const caps = data.capabilities ?? [];
  if (!caps.length) return 'No governed capabilities are registered.';
  const lines = caps.map((c) => `- ${c.id} — ${verdict(c.effect, c.level)}${c.description ? `: ${c.description}` : ''}`);
  return [
    'Governed capabilities (what your tool calls classify into). The verdict shown is the base outcome',
    'with no risky arguments; the same action can still be gated or denied once the gate parses the actual',
    'command/host/path. Use policy_check with a concrete capability + args to preview the exact verdict.',
    '',
    ...lines,
  ].join('\n');
}

async function policyCheck(args: Record<string, unknown>): Promise<string> {
  const capability = String(args.capability ?? '').trim();
  if (!capability) return 'No capability provided.';
  const res = await fetch(AOS_URL + '/api/agent/policy/check', {
    method: 'POST',
    headers: H({ 'content-type': 'application/json' }),
    body: JSON.stringify({
      session: SESSION,
      capability,
      args: args.args && typeof args.args === 'object' ? args.args : {},
    }),
  });
  const data = (await res.json()) as { decision?: { effect: string; level?: string; reason?: string }; error?: string };
  if (!data.decision) return `Could not check policy: ${data.error ?? 'unknown error'}`;
  const d = data.decision;
  const why = d.reason ? ` (${d.reason})` : '';
  if (d.effect === 'allow') return `ALLOWED — "${capability}" would run without approval${why}.`;
  if (d.effect === 'deny') return `DENIED — "${capability}" is not permitted${why}.`;
  return `NEEDS APPROVAL — "${capability}" would pause for ${d.level ?? 'human'} approval${why}.`;
}

async function listAgents(): Promise<string> {
  const u = new URL(AOS_URL + '/api/agent/roster');
  u.searchParams.set('session', SESSION);
  const res = await fetch(u, { headers: H() });
  const data = (await res.json()) as { agents?: Array<{ id: string; description: string; category?: string }>; error?: string };
  if (data.error) return `Could not list agents: ${data.error}`;
  const agents = data.agents ?? [];
  if (!agents.length) return 'No other agents are available to delegate to.';
  return (
    'Fleet roster — delegate with task_create({ assignee: "agent:<id>", autoDispatch: true }):\n' +
    agents.map((a) => `- agent:${a.id}${a.category ? ` (${a.category})` : ''} — ${a.description}`).join('\n')
  );
}

async function directoryLookup(args: Record<string, unknown>): Promise<string> {
  const u = new URL(AOS_URL + '/api/agent/directory');
  u.searchParams.set('session', SESSION);
  if (args.query) u.searchParams.set('q', String(args.query));
  const res = await fetch(u, { headers: H() });
  const data = (await res.json()) as {
    members?: Array<{ name: string; email: string; role: string; identities: Array<{ provider: string; externalId: string }> }>;
    error?: string;
  };
  if (data.error) return `Could not look up the directory: ${data.error}`;
  const members = data.members ?? [];
  if (!members.length) return args.query ? `No team members match "${String(args.query)}".` : 'No team members found.';
  return members
    .map((m) => {
      const ids = m.identities.map((i) => `${i.provider}:${i.externalId}`).join(', ');
      return `- ${m.name} <${m.email}> (${m.role})${ids ? ` — ${ids}` : ' — no linked chat accounts'}`;
    })
    .join('\n');
}

async function handle(req: JsonRpc): Promise<void> {
  const { id, method, params } = req;

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: (params?.protocolVersion as string) || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'agent-os', version: '1.0.0' },
      },
    });
    return;
  }
  // Notifications carry no id and expect no response.
  if (method && method.startsWith('notifications/')) return;

  if (method === 'tools/list') {
    // The conditional tools below are already gated by a CAPABILITY (a bound chat thread, a configured
    // platform, a media backend). `offered()` narrows only the always-on set — withholding a chat
    // session's own reply tool would break the path it was launched for.
    send({ jsonrpc: '2.0', id, result: { tools: [
      ...offered(TOOLS),
      ...(SLACK_REPLY ? [SLACK_REPLY_TOOL, SLACK_REACT_TOOL] : []),
      ...(DISCORD_REPLY ? [DISCORD_REPLY_TOOL, DISCORD_REACT_TOOL] : []),
      ...(TELEGRAM_REPLY ? [TELEGRAM_REPLY_TOOL] : []),
      ...(CLICKUP_REPLY ? [CLICKUP_REPLY_TOOL] : []),
      ...(ASK_ANSWER ? [ANSWER_TOOL] : []),
      ...(RETRO ? [RETRO_PROPOSE_TOOL, RETRO_BLOCK_TOOL, RETRO_WITHDRAW_TOOL] : []),
      ...(SLACK_EGRESS ? [SLACK_SEND_TOOL, SLACK_DM_TOOL] : []),
      ...(DISCORD_EGRESS ? [DISCORD_SEND_TOOL, DISCORD_DM_TOOL] : []),
      ...(IMAGE_GEN ? [IMAGE_GENERATE_TOOL, IMAGE_EDIT_TOOL] : []),
      ...(VIDEO_GEN ? [VIDEO_GENERATE_TOOL] : []),
      ...(VIDEO_UNDERSTAND ? [VIDEO_UNDERSTAND_TOOL] : []),
      ...(GH_ORG_TOKEN ? [GITHUB_TOKEN_TOOL] : []),
    ] } });
    return;
  }

  if (method === 'tools/call') {
    const name = params?.name as string;
    const args = (params?.arguments as Record<string, unknown>) || {};
    // Everything this call does downstream runs inside the tool's name, so each loopback request carries
    // `x-aos-tool` (see H()) and the server can report latency per TOOL, not only per route.
    //
    // `session_open({summary:true})` reports as its OWN bucket. Its clock is a spawned `claude -p`, not
    // work this process does — 17.9 s on a live tenant — while the same tool WITHOUT `summary` is one
    // indexed row-test and a by-id build. Sharing a bucket made the tool table rank a deliberate model
    // call second-slowest in the system and hid any regression on the cheap path behind its average.
    const label = name === 'session_open' && args.summary ? 'session_open:summary' : name;
    return toolContext.run({ tool: label ?? 'unknown', seq: 0 }, async () => {
    try {
      const text =
        name === 'recall' ? await recall(args)
        : name === 'remember' ? await remember(args)
        : name === 'revise' ? await revise(args)
        : name === 'forget' ? await forget(args)
        : name === 'kb_search' ? await kbSearch(args)
        : name === 'kb_read' ? await kbRead(args)
        : name === 'kb_write' ? await kbWrite(args)
        : name === 'kb_edit' ? await kbEdit(args)
        : name === 'kb_history' ? await kbHistory(args)
        : name === 'kb_revert' ? await kbRevert(args)
        : name === 'ask_human' || name === 'ask' ? await ask(args)
        : name === 'ask_agent' ? await askAgent(args)
        : name === 'answer' ? await answer(args)
        : name === 'retro_propose' ? await retroPropose(args)
        : name === 'retro_block' ? await retroBlock(args)
        : name === 'retro_withdraw' ? await retroWithdraw(args)
        : name === 'report' ? await report(args)
        : name === 'update' ? await update(args)
        : name === 'publish' ? await publish(args)
        : name === 'skill_propose' ? await skillPropose(args)
        : name === 'skill_get' ? await skillGet(args)
        : name === 'policy_propose' ? await policyPropose(args)
        : name === 'automation_list' ? await automationList(args)
        : name === 'automation_get' ? await automationGet(args)
        : name === 'automation_propose' ? await automationPropose(args)
        : name === 'workflow_propose' ? await workflowPropose(args)
        : name === 'host_propose' ? await hostPropose(args)
        : name === 'skill_find' ? await skillFind(args)
        : name === 'skill_request' ? await skillRequest(args)
        : name === 'slack_reply' ? await slackReply(args)
        : name === 'discord_reply' ? await discordReply(args)
        : name === 'slack_react' ? await chatReact('slack', args)
        : name === 'discord_react' ? await chatReact('discord', args)
        : name === 'telegram_reply' ? await telegramReply(args)
        : name === 'clickup_reply' ? await clickupReply(args)
        : name === 'slack_send' ? await slackSend(args)
        : name === 'slack_dm' ? await slackDm(args)
        : name === 'discord_send' ? await discordSend(args)
        : name === 'discord_dm' ? await discordDm(args)
        : name === 'image_generate' ? await imageGenerate(args)
        : name === 'image_edit' ? await imageEdit(args)
        : name === 'video_generate' ? await videoGenerate(args)
        : name === 'video_understand' ? await videoUnderstand(args)
        : name === 'list_capabilities' ? await listCapabilities()
        : name === 'policy_check' ? await policyCheck(args)
        : name === 'directory_lookup' ? await directoryLookup(args)
        : name === 'list_agents' ? await listAgents()
        : name === 'check_inbox' ? await checkInbox(args)
        : name === 'library_list' ? await artifactsList(args)
        : name === 'session_history' ? await sessionHistory(args)
        : name === 'session_open' ? await sessionOpen(args)
        : name === 'schedule' ? await schedule(args)
        : name === 'unschedule' ? await unschedule(args)
        : name === 'wait_for' ? await waitFor(args)
        : name === 'wait_cancel' ? await waitCancel(args)
        : name === 'message_send' ? await messageSend(args)
        : name === 'stop' ? await stop(args)
        : name === 'handoff' ? await handoff(args)
        : name === 'task_create' ? await taskCreate(args)
        : name === 'task_list' ? await taskList(args)
        : name === 'task_get' ? await taskGet(args)
        : name === 'task_claim' ? await taskClaim(args)
        : name === 'task_update' ? await taskUpdate(args)
        : name === 'task_say' ? await taskSay(args)
        : name === 'task_wait' ? await taskWait(args)
        : name === 'task_attach' ? await taskAttach(args)
        : name === 'task_dispatch' ? await taskDispatch(args)
        : name === 'goal_list' ? await goalList(args)
        : name === 'goal_get' ? await goalGet(args)
        : name === 'goal_measure' ? await goalMeasure(args)
        : name === 'bet_propose' ? await betPropose(args)
        : name === 'bet_list' ? await betList(args)
        : name === 'bet_update' ? await betUpdate(args)
        : name === 'asset_record' ? await assetRecord(args)
        : name === 'asset_measure' ? await assetMeasure(args)
        : name === 'goal_propose' ? await goalPropose(args)
        : name === 'goal_update' ? await goalUpdate(args)
        : name === 'agent_create' ? await agentCreate(args)
        : name === 'agent_get' ? await agentGet(args)
        : name === 'agent_update' ? await agentUpdate(args)
        : name === 'agent_propose_update' ? await agentProposeUpdate(args)
        : name === 'agent_history' ? await agentHistory()
        : name === 'agent_revert' ? await agentRevert(args)
        : name === 'app_create' ? await appCreate(args)
        : name === 'app_list' ? await appList()
        : name === 'app_update' ? await appUpdate(args)
        : name === 'app_files' ? await appFiles(args)
        : name === 'app_write_file' ? await appWriteFile(args)
        : name === 'app_delete_file' ? await appDeleteFile(args)
        : name === 'secret_put' ? await secretPut(args)
        : name === 'secret_get' ? await secretGet(args)
        : name === 'secret_list' ? await secretList()
        : name === 'secret_request' ? await secretRequest(args)
        : name === 'connection_request' ? await connectionRequest(args)
        : name === 'github_refresh' ? await githubRefresh()
        : name === 'github_token' ? await githubOrgToken(args)
        : `unknown tool: ${name}`;
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } });
    } catch (e) {
      // Name the tool that actually failed — not every tool is "memory" (an image/video generation network
      // error was reporting itself as a memory failure, sending the agent to the wrong subsystem).
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `${name ?? 'tool'} error: ${e instanceof Error ? e.message : String(e)}` }], isError: true } });
    }
    });
  }

  // Unknown method with an id → proper JSON-RPC error; ignore id-less calls.
  if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buf += chunk;
  let nl: number;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg: JsonRpc;
    try {
      msg = JSON.parse(line) as JsonRpc;
    } catch {
      continue;
    }
    void handle(msg);
  }
});
