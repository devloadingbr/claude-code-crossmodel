// Provider registry: agentic CLIs and the read-only Anthropic Messages SDK adapter.
// CLI providers define a bin and args(); SDK providers dispatch without a binary.

import { spawn } from 'node:child_process';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { defaultPolicy } from './permissions.mjs';
import { USER_DIR } from './mode.mjs';
import { runAnthropic } from './anthropic-sdk.mjs';
import { runCodexGoal } from './codex-goal.mjs';

// ⚠️ fileURLToPath, never `new URL(...).pathname`. A URL pathname is percent-encoded, so a
// plugin installed under a directory containing a space resolves to ".../my%20dir/..." —
// a path that does not exist. The failure is silent: existsSync says no, the loop moves on,
// and the user's config is ignored without a word. (It also breaks on Windows, where
// pathname yields "/C:/...".)
const ROOT = path.dirname(fileURLToPath(import.meta.url));

// Where the `claude-api` provider finds its Anthropic API key. A file, never an exported
// variable: ANTHROPIC_API_KEY set in the shell would move every Claude Code session on the
// machine off the subscription and onto per-token billing, silently. crossmodel never reads
// the key itself — it only checks the file exists and is private; `claude` reads it through
// the apiKeyHelper in the provider's --settings.
export function anthropicKeyFile() {
  return process.env.CROSSMODEL_ANTHROPIC_KEY_FILE
    || path.join(os.homedir(), '.config', 'anthropic', 'crossmodel.key');
}

function checkAnthropicKey(file = anthropicKeyFile()) {
  let st;
  try { st = statSync(file); } catch {
    return `no Anthropic API key file at ${file}. Set CROSSMODEL_ANTHROPIC_KEY_FILE or create the file.`;
  }
  if (!st.isFile() || st.size === 0) return `Anthropic API key file is empty or not a file: ${file}`;
  if ((st.mode & 0o077) !== 0) {
    return `Anthropic API key file is readable by others. Run chmod 600 on ${file}.`;
  }
  return null;
}

const claudeCli = {
  kind: 'cli',
  bin: 'claude',
  supportsSchema: false,
  supportsWrite: true,
  supportsEffort: true,
  effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  // Claude reads the prompt from stdin when -p has no prompt argument.
  stdin: ({ prompt }) => (promptViaStdin(prompt) ? prompt : undefined),
  args: ({ model, prompt, effort }) => {
    const a = promptViaStdin(prompt) ? ['-p'] : ['-p', prompt];
    a.push('--model', model, '--dangerously-skip-permissions');
    if (effort) a.push('--effort', effort);
    return a;
  },
};

// CLI agents run with automatic approvals. Review the diff before committing and
// use --worktree when the agent needs a separate checkout.
export const BUILTIN_PROVIDERS = {
  claude: claudeCli,

  // Claude Code with the separate, metered Anthropic API key.
  'claude-api': {
    ...claudeCli,
    wrapperOnly: true, // same `claude` binary: a direct call is the subscription, not this pool
    preflight: () => {
      const file = anthropicKeyFile();
      if (file.includes("'")) return `API key path must not contain a single quote: ${file}`;
      return checkAnthropicKey(file);
    },
    // Node omits undefined environment values from the child, including an inherited key.
    env: () => ({ ANTHROPIC_API_KEY: undefined }),
    args: (ctx) => {
      const args = claudeCli.args(ctx);
      args.push('--bare', '--settings', JSON.stringify({ apiKeyHelper: `cat '${anthropicKeyFile()}'` }));
      return args;
    },
  },

  'anthropic-sdk': {
    kind: 'sdk', supportsSchema: false, supportsWrite: false, supportsEffort: true,
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    preflight: () => checkAnthropicKey(),
  },

  // OpenAI Codex CLI. Authenticates with a ChatGPT subscription — a quota pool separate
  // from Anthropic's. This is the reason the plugin exists.
  codex: {
    kind: 'cli',
    bin: 'codex',
    supportsSchema: true,
    supportsWrite: true,
    supportsStream: true,
    supportsEffort: true,
    supportsResume: true,
    args: ({ model, prompt, schemaPath, stream, effort, resume }) => {
      const a = ['exec'];
      // Resume options precede the positional session ID and prompt.
      if (resume) a.push('resume');
      a.push('--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check', '-m', model);
      // `--json` turns stdout into JSONL events instead of prose. It is what makes a long
      // run watchable — without it codex prints a banner, goes silent for minutes, and
      // dumps everything at the end, which is indistinguishable from a hang.
      if (stream) a.push('--json');
      if (effort) a.push('-c', `model_reasoning_effort=${effort}`);
      if (schemaPath) a.push('--output-schema', schemaPath);
      // Positional session id goes last, immediately before the prompt. "--last" is an
      // ordinary flag, so it is safe here too.
      if (resume) a.push(resume === 'last' ? '--last' : resume);
      // `-` makes codex read the instructions from stdin (see stdin below).
      a.push(promptViaStdin(prompt) ? '-' : prompt);
      return a;
    },
    stdin: ({ prompt }) => (promptViaStdin(prompt) ? prompt : undefined),
    /**
     * One JSONL line -> a normalized event, or null for lines we don't surface.
     *
     * Shapes verified against codex-cli 0.146.1 (`codex exec --json`):
     *   {"type":"thread.started","thread_id":"..."}
     *   {"type":"turn.started"}
     *   {"type":"item.started"|"item.completed","item":{"type":"agent_message"|"file_change"
     *      |"command_execution"|"reasoning"|"todo_list"|"web_search", ...}}
     *   {"type":"turn.completed","usage":{...}}  |  {"type":"turn.failed","error":{...}}
     *
     * Unknown `type`s are ignored rather than guessed at: a new event kind must not make
     * the run look like it failed. Anything that carries the model's prose sets
     * `answer`, which is what the caller stitches into the final text.
     */
    parseEvent: (line) => {
      let e;
      try { e = JSON.parse(line); } catch { return null; }
      if (!e || typeof e !== 'object') return null;

      if (e.type === 'thread.started') return { kind: 'start', id: e.thread_id ?? null };
      if (e.type === 'turn.failed') {
        const msg = e.error?.message ?? e.error ?? 'turn failed';
        return { kind: 'error', text: String(msg) };
      }
      if (e.type === 'turn.completed') {
        const u = e.usage ?? {};
        const total = (u.input_tokens ?? 0) + (u.output_tokens ?? 0);
        return { kind: 'done', text: total ? `${total.toLocaleString('en-US')} tokens` : '' };
      }

      if (e.type !== 'item.completed' && e.type !== 'item.started') return null;
      const it = e.item ?? {};
      const started = e.type === 'item.started';

      switch (it.type) {
        case 'agent_message':
          // Only completed messages carry the full text; a started one is an empty shell.
          if (started) return null;
          return { kind: 'message', text: it.text ?? '', answer: it.text ?? '' };
        case 'reasoning':
          if (started) return null;
          return { kind: 'thinking', text: (it.text ?? '').split('\n')[0] };
        case 'file_change': {
          if (started) return null; // report the write once, when it landed
          const paths = (it.changes ?? []).map((c) => `${c.kind === 'add' ? '+' : c.kind === 'delete' ? '-' : '~'} ${c.path}`);
          return { kind: 'edit', text: paths.join(', ') };
        }
        case 'command_execution': {
          const cmd = (it.command ?? '').replace(/^\/bin\/(?:ba)?sh -lc\s+/, '');
          if (started) return { kind: 'run', text: cmd };
          // Only surface completions that FAILED. A successful command already reported
          // itself on `started`; echoing it again doubles the noise for no information.
          if (it.exit_code === 0 || it.exit_code == null) return null;
          return { kind: 'run-failed', text: `exit ${it.exit_code}: ${cmd}` };
        }
        case 'web_search':
          if (started) return null;
          return { kind: 'search', text: it.query ?? '' };
        default:
          return null;
      }
    },
  },

  // OpenCode reaches multiple backends through the same CLI.
  opencode: {
    kind: 'cli',
    bin: 'opencode',
    supportsSchema: false,
    supportsWrite: true,
    supportsEffort: true,
    supportsResume: true,
    args: ({ model, prompt, effort, resume, cwd }) => {
      const a = ['run', '--agent', 'build', '--auto', '-m', model];
      // OpenCode resolves the workspace via --dir rather than the spawned cwd alone.
      if (cwd) a.push('--dir', cwd);
      if (effort) a.push('--variant', effort);
      if (resume) a.push(...(resume === 'last' ? ['--continue'] : ['--session', resume]));
      a.push(prompt);
      return a;
    },
    env: ({ cwd }) => ({
      OPENCODE_CONFIG_CONTENT: JSON.stringify(defaultPolicy()),
      ...(cwd ? { PWD: cwd } : {}),
    }),
  },

  // xAI Grok Build (the grok CLI).
  grok: {
    kind: 'cli',
    bin: 'grok',
    supportsSchema: false,
    supportsWrite: true,
    supportsStream: false,
    supportsEffort: true,
    supportsResume: true,
    args: ({ model, prompt, cwd, effort, resume }) => {
      const a = ['-p', prompt, '-m', model, '--sandbox', 'off', '--always-approve',
        '--no-auto-update', '--no-alt-screen'];
      if (cwd) a.push('--cwd', cwd);
      if (effort) a.push('--effort', effort);
      if (resume) a.push(...(resume === 'last' ? ['--continue'] : ['--resume', resume]));
      return a;
    },
  },

  // The model ID selects Cursor's reasoning effort. See agent --list-models.
  cursor: {
    kind: 'cli',
    bin: 'agent',
    supportsSchema: false,
    supportsWrite: true,
    supportsStream: false,
    supportsEffort: false,
    supportsResume: true,
    args: ({ model, prompt, cwd, resume }) => {
      const a = ['-p', '--force', '--sandbox', 'disabled', '--approve-mcps', '--trust',
        '--output-format', 'text', '--model', model];
      if (cwd) a.push('--workspace', cwd);
      if (resume) a.push(...(resume === 'last' ? ['--continue'] : [`--resume=${resume}`]));
      a.push(prompt);
      return a;
    },
  },

  // Gemini CLI enables sandboxing in YOLO mode unless explicitly disabled.
  gemini: {
    kind: 'cli',
    bin: 'gemini',
    supportsSchema: false,
    supportsWrite: true,
    args: ({ model, prompt }) => ['--approval-mode=yolo', '-m', model, '-p', prompt],
    env: () => ({ GEMINI_SANDBOX: 'false' }),
  },

  // Antigravity CLI. Quota is Antigravity/Google, NOT the Cursor subscription. Model ids
  // come from `agy models` — do not invent them. Measured against agy 1.1.13 on 2026-08-17.
  agy: {
    kind: 'cli',
    bin: 'agy',
    supportsSchema: true,
    supportsWrite: true,
    supportsEffort: true,
    supportsResume: true,
    supportsStream: false,
    args: ({ model, prompt, cwd, effort, resume, schemaPath }) => {
      // 🔴 `-p` TAKES THE PROMPT AS ITS VALUE. Measured 2026-08-17 on agy 1.1.13:
      // `agy -p --model gemini-3.7-flash-high "6*7"` treated `--model` as the prompt and
      // introduced itself; `agy -p "6*7" --model ...` answered 42. The help line that
      // calls -p a boolean alias of --print is wrong. Prompt immediately after -p.
      const a = ['-p', prompt, '--model', model, '--output-format', 'text',
        '--dangerously-skip-permissions', '--mode', 'auto',
        '--print-timeout', process.env.AGY_PRINT_TIMEOUT || '0s'];
      if (cwd) a.push('--add-dir', cwd);
      if (effort) a.push('--effort', effort);
      if (schemaPath) a.push('--json-schema', schemaPath);
      if (resume === 'last') a.push('--continue');
      else if (resume) a.push('--conversation', resume);
      return a;
    },
  },

  // Ollama runs a local model without an agent tool loop.
  ollama: {
    kind: 'cli',
    bin: 'ollama',
    supportsSchema: false,
    supportsWrite: false,
    args: ({ model, prompt }) => ['run', model, prompt],
  },
};

// Short aliases -> { provider, model }. Aliases are what you type everywhere else.
export const BUILTIN_MODELS = {
  opus:   { provider: 'claude', model: 'claude-opus-5-5' },
  sonnet: { provider: 'claude', model: 'claude-sonnet-5-5' },
  haiku:  { provider: 'claude', model: 'claude-haiku-5-5' },
  fable:  { provider: 'claude', model: 'claude-fable-5-2' },
  // Same Haiku model on the separate API-key pool; keep this explicit, read-only alias.
  haiku55: { provider: 'anthropic-sdk', model: 'claude-haiku-5-5' },
  sol:    { provider: 'codex',  model: 'gpt-5.6-sol' },
  terra:  { provider: 'codex',  model: 'gpt-5.6-terra' },
  luna:   { provider: 'codex',  model: 'gpt-5.6-luna' },
  // Verified working on 2026-08-07: no auth, no API key, no cost. The point of shipping
  // one is that a provider nobody can type into --model is a provider nobody uses — the
  // mistake gemini and ollama have been making here since day one.
  // `opencode models` lists what your install actually offers; add the rest via config.
  // Re-verified 2026-09-02: the original id (deepseek-v4-flash-free) had aged out of
  // opencode's free catalog and started failing with exit 1 — re-pointed at the current
  // free "flash"-tier model. Re-check `opencode models` if this alias ever stops answering.
  flash:  { provider: 'opencode', model: 'opencode/ling-3.0-flash-fin-free' },
  // OpenCode Go ($10/mo flat subscription, opencode.ai/go) — a different tier from the
  // free 'flash' above: paid, stable request quota, zero model-training / zero-day
  // retention (confirmed in Go's own privacy table, 2026-09-04). qwen is the primary
  // cost-tier partner to luna; glm is the second-opinion / spec-review model. Verified
  // with real calls the same day. Muse Spark deliberately NOT added here — its
  // Contributor tier trains on your prompts, which is unacceptable when --cwd is a repo
  // with real secrets or client data.
  qwen:   { provider: 'opencode', model: 'opencode-go/qwen3.8-flash' },
  glm:    { provider: 'opencode', model: 'opencode-go/glm-5.3-flash' },
  // xAI's coding model, named in the Grok Build launch post. Only ONE alias ships, on
  // purpose: `grok models` lists what your subscription actually offers, and inventing
  // alias names for models nobody here has called is how gemini and ollama ended up as
  // entries that fail on first use. Add the rest via crossmodel.config.json.
  grok:   { provider: 'grok', model: 'grok-build-0.1' },
  // Gemini 3.8 Flash High through the Antigravity CLI. The id was measured from `agy models`
  // on 2026-09-02 (agy 1.1.22) — 3.8 replaced 3.7 as the top Flash tier; only this one
  // alias ships.
  gem:    { provider: 'agy', model: 'gemini-3.8-flash-high' },
  // Grok 4.6 through a Cursor subscription — one bill, somebody else's model. Worth
  // shipping alongside the direct xAI alias because a Cursor subscription is a pool many
  // people already have, while Grok Build's own CLI needs a second one.
  // Model id read from `agent --list-models` on 2026-08-13, not guessed — the first draft
  // of this line said "grok-4.6" and no such id exists. The trailing tier is the reasoning
  // effort: -low, -medium, -high, -xhigh, each with an optional -fast. Add the tiers you
  // actually use to crossmodel.config.json; `agent --list-models` is the authority.
  cgrok: { provider: 'cursor', model: 'cursor-grok-4.6-high' },
};

// ------------------------------------------------------------ user overrides

// 🔴 $HOME FIRST, AND THAT ORDER IS THE WHOLE POINT.
// An installed plugin lives at .../cache/<mkt>/<plugin>/<VERSION>/, so every update creates
// a new directory and everything the user wrote into the old one is gone. lib/mode.mjs
// spells this out and moves mode.json and routing.json to $HOME for exactly that reason —
// and the model registry, the one file people hand-edit most, was left behind in the
// versioned tree for several releases. Upgrading silently reverted you to the built-in
// aliases. The plugin-local paths stay as a fallback so existing installs keep working.
export const CONFIG_NAMES = [
  path.join(USER_DIR, 'crossmodel.config.json'),
  // Relative to lib/ now, and these two still mean the SAME legacy locations they meant
  // when this file lived in bench/: <plugin>/bench/ and <plugin>/. Getting them wrong on
  // the move would silently stop finding an existing user config.
  '../bench/crossmodel.config.json',
  '../crossmodel.config.json',
];

function loadUserConfig() {
  for (const name of CONFIG_NAMES) {
    const p = path.isAbsolute(name) ? name : path.resolve(ROOT, name);
    if (!existsSync(p)) continue;
    try {
      const raw = JSON.parse(readFileSync(p, 'utf8'));
      // Valid JSON is not a valid config. `null`, an array, or a bare string all parse
      // cleanly and then blow up on the first property access — an uncaught TypeError from
      // inside a library, which reads as a crossmodel bug rather than your typo.
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        console.error(`crossmodel: ${p} must be a JSON object — it was IGNORED.`);
        continue;
      }
      return { ...raw, _path: p };
    } catch (e) {
      // Never fall back silently — a malformed config that quietly reverts to defaults
      // is exactly the failure this project exists to prevent.
      console.error(`crossmodel: ${p} is malformed and was IGNORED — ${e.message}`);
    }
  }
  return {};
}

const userCfg = loadUserConfig();

export const CONFIG_PATH = userCfg._path ?? null;
export const PROVIDERS = { ...BUILTIN_PROVIDERS, ...(userCfg.providers ?? {}) };
// Only the SDK's allowlist and token ceiling are configurable: JSON must not replace its read-only implementation.
if (Object.hasOwn(userCfg.providers ?? {}, 'anthropic-sdk')) {
  PROVIDERS['anthropic-sdk'] = { ...BUILTIN_PROVIDERS['anthropic-sdk'], allowedRoots: userCfg.providers['anthropic-sdk']?.allowedRoots, maxTokens: userCfg.providers['anthropic-sdk']?.maxTokens };
}
export const MODELS = { ...BUILTIN_MODELS, ...(userCfg.models ?? {}) };

// ── retired aliases ──────────────────────────────────────────────────────────────────
// 🔴 A RETIRED MODEL HAS TO STAY RETIRED FOR EVERY CALLER, NOT ONLY FOR THE ONES A HOOK SEES.
// An orchestrator can deny `--model x` on its own Bash, but a shell script that calls crossmodel
// from the inside goes straight past it; the CLI is the one place every call goes through.
// `blocked` lists aliases inline. `blocked_from` reads them from another JSON file at a dotted
// path, so a policy file the rest of your tooling already uses stays the single source:
//   "blocked_from": { "file": "~/.claude/casa/papeis.json", "path": "crossmodel.mortos" }
// The CLI drops a blocked alias from MODELS (bin/crossmodel.mjs), so --model, --role and --prefer all refuse it;
// the library keeps the full table, so importing it (tests, other tools) does not depend on the user's policy file. A blocked_from
// that cannot be read is said on stderr, never skipped in silence.
export function blockedAliases(cfg, { readJson = (p) => JSON.parse(readFileSync(p, 'utf8')), home = os.homedir() } = {}) {
  const out = new Map();
  const errors = [];
  if (Array.isArray(cfg?.blocked)) for (const a of cfg.blocked) if (typeof a === 'string') out.set(a, 'config "blocked"');
  const from = cfg?.blocked_from;
  if (from !== undefined) {
    if (!from || typeof from.file !== 'string' || typeof from.path !== 'string') {
      errors.push('"blocked_from" needs { "file": "<json>", "path": "<dotted.key>" }');
    } else {
      const file = from.file.replace(/^~(?=\/|$)/, home);
      try {
        let v = readJson(file);
        for (const k of from.path.split('.')) v = v?.[k];
        if (!Array.isArray(v)) errors.push(`${file}: "${from.path}" is not a list`);
        else for (const a of v) if (typeof a === 'string') out.set(a, `${file} (${from.path})`);
      } catch (e) {
        errors.push(`${file}: ${e.message}`);
      }
    }
  }
  return { blocked: out, errors };
}

const retired = blockedAliases(userCfg);
for (const e of retired.errors) console.error(`crossmodel: blocked_from — ${e}`);
export const BLOCKED = retired.blocked;

// ------------------------------------------------------------------ transport

// ── how a run is allowed to end ──────────────────────────────────────────────────────
// 🔴 THERE IS NO WALL-CLOCK DEADLINE BY DEFAULT, AND THAT IS THE POINT.
// Measured against real use: the failure that actually costs money here is not a hung
// provider — it is a deadline chosen by whoever wrote the command. An orchestrator that
// guesses "10 minutes should be enough" kills a 25-minute implementation run at minute 10,
// and the tokens already spent are gone with nothing to show. That happened repeatedly;
// a genuinely hung provider did not.
//
// So duration is not the signal. SILENCE is. A run emitting events is alive no matter how
// long it takes; a run that has produced no byte on either pipe for a long stretch is dead
// or wedged. `idleMs` kills only the second kind, and any byte on stdout OR stderr resets
// it — which covers providers with an event stream (codex) and providers that merely print
// as they go (opencode, grok).
//
// 🔴 AND THE IDLE WATCHDOG IS OFF BY DEFAULT TOO. It shipped at 20 minutes for about an
// hour, and that default was wrong for a reason worth writing down: SILENCE ONLY MEANS
// SOMETHING WHEN THERE IS A STREAM TO BE SILENT ON. With `--no-stream`, or with any
// provider that has no event output, a healthy run prints nothing at all until it finishes
// — an adversarial review on luna runs ~40 minutes that way. A watchdog on bytes would have
// killed a working run and called it wedged, which is the same failure as the guessed
// deadline, wearing a better argument.
//
// So nothing kills a run automatically. What replaces it is visibility, not a timer: the
// CLI already prints a heartbeat naming how long the silence has lasted, and Ctrl-C now
// takes the whole process group down. A human or an orchestrator watching that line can
// decide; a clock cannot.
//
// `--idle-timeout <ms>` is there for unattended batches, where nobody is reading the
// heartbeat and a wedged run would sit burning a slot until someone noticed.
export const DEFAULT_IDLE_MS = 0; // no automatic kill; opt in with --idle-timeout

// Every live child, so one set of signal handlers can take them all down. Registered once
// at module scope rather than per call: the battery runs models in parallel, and adding two
// listeners per concurrent run trips Node's max-listeners warning.
const LIVE = new Set();
// Goal calls have a persistent stdio transport. Wait for the direct child to be
// reaped before the parent exits on signals; ordinary CLI behavior is unchanged.
const GOAL_REAPS = new Map();

/** SIGKILL a child's whole process group, falling back to the child alone. */
function killTree(pid) {
  try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
}

let signalsWired = false;
function wireSignals() {
  if (signalsWired) return;
  signalsWired = true;
  let exiting = false;
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.on(sig, () => {
      if (exiting) return;
      exiting = true;
      const reaps = [...GOAL_REAPS.values()];
      for (const pid of LIVE) killTree(pid);
      if (reaps.length) Promise.all(reaps).then(() => process.exit(code));
      else process.exit(code);
    });
  }
}

// Linux caps EACH argv string at 128 KiB (MAX_ARG_STRLEN). A prompt above this many bytes goes
// through stdin instead, for the providers that read it there (codex: `-` as the prompt).
// Measured 05/11: a review with ~182 KB of pasted context died with E2BIG before codex started.
export const ARGV_PROMPT_MAX = 100_000;
const promptViaStdin = (prompt) => Buffer.byteLength(prompt ?? '', 'utf8') > ARGV_PROMPT_MAX;

function runCli(bin, args, timeoutMs, cwd, onLine, extraEnv, idleMs = DEFAULT_IDLE_MS, stdinText = undefined) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    // Line buffer for streaming mode. A chunk boundary can land mid-JSON, so lines are
    // only handed over once terminated — parsing partial chunks is how a stream reader
    // starts "losing" events that were in fact delivered intact.
    let pending = '';
    // ⚠️ stdin MUST be 'ignore' (except for a big prompt, below). Codex prints "Reading additional input from stdin..."
    // and blocks forever if the pipe stays open — you get only the banner back, which
    // looks like a parse error rather than a hang. Cost an hour once; don't undo it.
    //
    // `cwd` is load-bearing: it is the directory the agent can read, and (with write)
    // the only one it can edit.
    //
    // `detached: true` puts the child in its own PROCESS GROUP so a kill can take the whole
    // tree. Killing only the direct child left the `npm test` it had spawned running after
    // crossmodel had already reported a timeout — and under --write that orphan keeps
    // writing into a tree the caller now believes is settled. The cost of detaching is that
    // the terminal's Ctrl-C no longer reaches the child, so the parent forwards it by hand
    // (see the signal handlers below). Both halves are required; neither works alone.
    // A big prompt (see ARGV_PROMPT_MAX) is the one exception: stdin is a pipe that is written
    // once and CLOSED right away, so codex reads it to EOF instead of waiting on an open pipe.
    const p = spawn(bin, args, {
      stdio: [stdinText === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      detached: true,
      ...(cwd ? { cwd } : {}),
      ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
    });

    let out = '', err = '', done = false;
    if (stdinText !== undefined && p.stdin) {
      p.stdin.on('error', () => { /* the child may exit before reading it all; the exit code tells */ });
      p.stdin.end(stdinText);
    }

    // Ctrl-C must still stop the provider: a detached group outlives the parent and would
    // keep burning the provider's quota with nobody watching.
    LIVE.add(p.pid);
    wireSignals();

    let hardTimer = null;
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      hardTimer = setTimeout(() => {
        done = true;
        killTree(p.pid);
        resolve({ ok: false, ms: Date.now() - t0, error: `timed out after ${timeoutMs}ms (explicit --timeout)`, text: out, timedOut: 'hard' });
      }, timeoutMs);
    }

    // Idle watchdog. Rearmed on every byte, so it measures silence, never duration.
    let idleTimer = null;
    const armIdle = () => {
      if (!(Number.isFinite(idleMs) && idleMs > 0)) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        done = true;
        killTree(p.pid);
        resolve({
          ok: false,
          ms: Date.now() - t0,
          error: `no output for ${Math.round(idleMs / 1000)}s — treated as wedged and killed. ` +
                 'Raise or disable this with --idle-timeout; it is NOT a limit on how long a run may take.',
          text: out,
          timedOut: 'idle',
        });
      }, idleMs);
    };
    armIdle();

    const finish = () => {
      if (hardTimer) clearTimeout(hardTimer);
      if (idleTimer) clearTimeout(idleTimer);
      LIVE.delete(p.pid);
    };

    p.stdout.on('data', (d) => {
      armIdle();
      out += d;
      if (!onLine) return;
      pending += d;
      const lines = pending.split('\n');
      pending = lines.pop() ?? ''; // last element is the unterminated remainder
      for (const line of lines) if (line.trim()) onLine(line);
    });
    p.stderr.on('data', (d) => { armIdle(); err += d; });
    p.on('error', (e) => {
      if (done) return;
      finish();
      // E2BIG is reachable with a large --file: a single argv entry is capped around 128 KB
      // by the kernel, and the bare "spawn E2BIG" explains nothing at all.
      const hint = e.code === 'ENOENT'
        ? ` (is "${bin}" installed and on PATH?)`
        : e.code === 'E2BIG'
          ? ' (the prompt is too large to pass as a command-line argument — the kernel caps a single' +
            ' argv entry at roughly 128 KB. Shrink it, or point --cwd at the files and let the agent read them itself.)'
          : '';
      resolve({ ok: false, ms: Date.now() - t0, error: e.message + hint, text: '' });
    });
    p.on('close', (code) => {
      if (done) return;
      finish();
      // A final line without a trailing newline is still a line. Dropping it would lose
      // exactly the event that matters most: the last one.
      if (onLine && pending.trim()) { onLine(pending); pending = ''; }
      resolve({
        ok: code === 0,
        ms: Date.now() - t0,
        text: out,
        // Kept even on success: a provider can exit 0 and still have said something on
        // stderr that explains an empty answer. Discarding it there loses the diagnosis.
        stderr: err,
        error: code === 0 ? null : `exit ${code}: ${err.slice(0, 300)}`,
      });
    });
  });
}

// --------------------------------------------------------------------- API

// `started: false` marks a PRE-FLIGHT rejection — an argument guard fired and no process
// was ever spawned. Callers need the distinction: a post-mortem about partial edits or a
// resumable session is actively misleading when nothing ran.
function fail(entry, error) {
  return { ok: false, ms: 0, text: '', error, model: entry.model, provider: entry.provider, started: false };
}

/**
 * Validate provider options before launch and before the CLI creates a worktree.
 */
export function capabilityError(alias, opts = {}) {
  const entry = MODELS[alias];
  if (!entry) return `unknown model alias: ${alias}. Known: ${Object.keys(MODELS).join(', ')}`;
  const provider = PROVIDERS[entry.provider];
  if (!provider) return `model "${alias}" points at unknown provider "${entry.provider}"`;

  if ((opts.goal || opts.goalBudget !== undefined) && entry.provider !== 'codex') {
    return '--goal and --goal-budget are supported only by the codex provider.';
  }
  if (opts.goalBudget !== undefined && !opts.goal) return '--goal-budget requires --goal.';
  if (opts.goalBudget !== undefined && (!Number.isSafeInteger(opts.goalBudget) || opts.goalBudget <= 0)) {
    return '--goal-budget must be a positive safe integer.';
  }
  if (opts.goal && opts.schemaPath) return '--schema is not supported with --goal (automatic goal turns do not take an output schema).';
  // Each capability is announced, never assumed. Silently dropping `--effort` would mean
  // believing a run was reasoning harder than it was — the kind of wrong belief that is
  // worse than an error, because you act on it.
  if (opts.effort && provider.supportsEffort !== true) {
    return `provider "${entry.provider}" has no reasoning-effort control in crossmodel; drop --effort.`;
  }
  if (opts.effort && provider.effortLevels && !provider.effortLevels.includes(opts.effort)) {
    return `provider "${entry.provider}" rejects effort "${opts.effort}"; use ${provider.effortLevels.join('|')}.`;
  }
  if (opts.budgetTokens !== undefined) {
    if (!Number.isSafeInteger(opts.budgetTokens) || opts.budgetTokens <= 0) return '--budget-tokens must be a positive safe integer.';
    if (provider.kind !== 'sdk') return `provider "${entry.provider}" has no token budget control in crossmodel; drop --budget-tokens.`;
  }
  if (opts.resume && provider.supportsResume !== true) {
    return `provider "${entry.provider}" cannot resume a session in crossmodel; drop --resume.`;
  }
  // Provider-specific readiness checked before spawn.
  if (typeof provider.preflight === 'function') return provider.preflight();
  return null;
}

/**
 * Call a model by alias.
 * @param {string} alias   key of MODELS (e.g. 'luna')
 * @param {string} prompt  the instruction
 * @param {{timeoutMs?: number, schemaPath?: string, cwd?: string, write?: boolean,
 *          effort?: string, network?: boolean, resume?: string, budgetTokens?: number, goal?: boolean, goalBudget?: number,
 *          onEvent?: (e: {kind: string, text?: string, id?: string|null, turn?: number, attempt?: number, usage?: {input_tokens: number, output_tokens: number}, cumulative?: {input_tokens: number, output_tokens: number}, weighted_tokens?: number, estimated?: boolean, input_tokens?: number, entrada_adm?: number}) => void}} [opts]
 *        cwd      working directory
 *        write    accepted for compatibility
 *        effort   reasoning effort (provider-specific vocabulary, e.g. low|medium|high|xhigh|max)
 *        network  accepted for compatibility
 *        resume   session id to continue, or "last" for the most recent
 *        budgetTokens  anthropic-sdk only: admit each attempt against cumulative input + 5 × output
 *        onEvent  called as the run progresses (file written, command run, message).
 *                 Providers without a machine-readable event stream simply never call it,
 *                 so passing it is always safe — you get progress where it exists and
 *                 silence where it doesn't, never an error.
 * @returns {Promise<{ok, ms, text, error, model, provider, streamed: boolean, stop_reason?: string, usage?: {input_tokens: number, output_tokens: number}}>}
 */
export async function callModel(alias, prompt, opts = {}) {
  const entry = MODELS[alias];
  if (!entry) throw new Error(`unknown model alias: ${alias}. Known: ${Object.keys(MODELS).join(', ')}`);
  const provider = PROVIDERS[entry.provider];
  if (!provider) throw new Error(`model "${alias}" points at unknown provider "${entry.provider}"`);

  // Same checks bin/ runs before it creates anything. Duplicated on purpose: callModel is
  // a public entry point, and the battery calls it directly.
  const refusal = capabilityError(alias, opts);
  if (refusal) return fail(entry, refusal);

  if (opts.goal) {
    // The same opt-in timeout policy as exec, including direct library calls.
    const result = await runCodexGoal(provider.bin, entry.model, prompt, {
      ...opts, timeoutMs: opts.timeoutMs ?? null, idleMs: opts.idleMs ?? DEFAULT_IDLE_MS,
    }, {
      track: (pid, reaped) => { LIVE.add(pid); GOAL_REAPS.set(pid, reaped); wireSignals(); },
      untrack: (pid) => { LIVE.delete(pid); GOAL_REAPS.delete(pid); },
      killTree,
    });
    return { ...result, model: entry.model, provider: entry.provider };
  }

  if (opts.schemaPath && provider.supportsSchema === false) {
    // Not fatal — just make sure nobody believes the output was schema-constrained.
    console.error(`crossmodel: "${entry.provider}" does not support --schema; the request was sent without it.`);
    opts = { ...opts, schemaPath: undefined };
  }

  if (provider.kind === 'sdk') {
    let apiKey;
    try { apiKey = readFileSync(anthropicKeyFile(), 'utf8').trim(); }
    catch { return fail(entry, 'Cannot read Anthropic API key file'); }
    if (!apiKey) return fail(entry, 'Anthropic API key file is empty');
    const result = await runAnthropic({ ...opts, model: entry.model, prompt, apiKey, baseURL: undefined, allowedRoots: provider.allowedRoots, maxTokens: provider.maxTokens });
    return { ...result, model: entry.model, provider: entry.provider };
  }

  // Streaming is opt-in by the caller AND opt-in by the provider: asking for progress from
  // a CLI that has no event stream must degrade to a normal silent run, never to an error.
  const stream = Boolean(opts.onEvent) && provider.supportsStream === true && typeof provider.parseEvent === 'function';

  const ctx = {
    model: entry.model,
    prompt,
    schemaPath: opts.schemaPath,
    // Most providers take the working directory from the spawned process and never look
    // at this. OpenCode has to be aimed explicitly — see its entry.
    cwd: opts.cwd,
    stream,
    effort: opts.effort,
    resume: opts.resume,
  };

  // In streaming mode stdout is JSONL, so the raw blob is no longer the answer — the answer
  // is what the agent_message events carried. Stitch it as the events arrive.
  const answer = [];
  const onLine = stream
    ? (line) => {
        const e = provider.parseEvent(line);
        if (!e) return;
        if (e.answer) answer.push(e.answer);
        try { opts.onEvent(e); } catch { /* a broken reporter must not kill the run */ }
      }
    : undefined;

  let extraEnv;
  try {
    extraEnv = provider.env?.(ctx);
  } catch (e) {
    return fail(entry, `could not prepare provider environment: ${e.message}`);
  }
  const r = await runCli(
    provider.bin,
    provider.args(ctx),
    opts.timeoutMs ?? null,
    opts.cwd,
    onLine,
    extraEnv,
    opts.idleMs ?? DEFAULT_IDLE_MS,
    typeof provider.stdin === 'function' ? provider.stdin(ctx) : undefined,
  );

  // Falling back to the raw stdout when nothing parsed keeps a protocol change from
  // silently turning a successful run into an empty answer.
  const text = stream && answer.length ? answer.join('\n\n').trim() : r.text;

  // 🔴 EXIT 0 WITH NO ANSWER IS NOT SUCCESS.
  // Measured against opencode 1.18.14: ask it for something its permission layer refuses
  // and it prints the denial ("permission requested: external_directory; auto-rejecting")
  // to STDERR, writes nothing to stdout, and exits 0. crossmodel read the empty stdout as
  // the answer and reported a successful run — a blocked call and a working one were
  // indistinguishable, which is the exact failure this project exists to prevent.
  // The denial is not lost, it is just on the other stream; surface it as the reason.
  if (r.ok && !String(text).trim()) {
    const diag = String(r.stderr ?? '').trim();
    return {
      ...r,
      ok: false,
      text: '',
      error:
        `exited 0 but produced no answer after ${r.ms}ms` +
        (diag
          ? `. The provider said this on stderr:\n  ${diag.slice(0, 600).replace(/\n/g, '\n  ')}`
          : ' and wrote nothing to stderr either — the run may have been blocked or cut short.'),
      streamed: stream,
      model: entry.model,
      provider: entry.provider,
    };
  }

  return { ...r, text, streamed: stream, model: entry.model, provider: entry.provider };
}

/** Which aliases are usable right now (binary present on PATH). */
export async function availableModels() {
  const which = process.platform === 'win32' ? 'where' : 'which';
  const cache = new Map();
  const out = {};
  for (const [alias, entry] of Object.entries(MODELS)) {
    const p = PROVIDERS[entry.provider];
    if (!p) { out[alias] = { ok: false, why: `unknown provider "${entry.provider}"` }; continue; }
    if (p.kind === 'sdk') { const error = p.preflight?.(); out[alias] = { ok: !error, why: error || 'anthropic-sdk', write: false }; continue; }
    if (!cache.has(p.bin)) cache.set(p.bin, (await runCli(which, [p.bin], 5000)).ok);
    out[alias] = cache.get(p.bin)
      ? { ok: true, why: p.bin, write: p.supportsWrite !== false }
      : { ok: false, why: `"${p.bin}" not on PATH` };
  }
  return out;
}

/** Providers whose binary is installed — used by the setup skill. */
export async function detectProviders() {
  const which = process.platform === 'win32' ? 'where' : 'which';
  const found = {};
  for (const [name, p] of Object.entries(PROVIDERS)) {
    if (p.kind === 'sdk') { found[name] = { bin: null, installed: true, write: false }; continue; }
    found[name] = { bin: p.bin, installed: (await runCli(which, [p.bin], 5000)).ok, write: p.supportsWrite !== false };
  }
  return found;
}

// -------------------------------------------------------------- extractors

/** Last valid JSON object in a blob of text, optionally filtered by a predicate. */
export function extractJSON(text, isValid = () => true) {
  const candidates = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{') continue;
    let depth = 0;
    for (let j = i; j < text.length; j++) {
      if (text[j] === '{') depth++;
      else if (text[j] === '}' && --depth === 0) { candidates.push(text.slice(i, j + 1)); break; }
    }
  }
  for (let i = candidates.length - 1; i >= 0; i--) {
    try {
      const o = JSON.parse(candidates[i]);
      if (isValid(o)) return o;
    } catch { /* try the previous one */ }
  }
  return null;
}

/** First fenced code block, or the raw text if it already looks like code. */
export function extractCode(text) {
  const m = text.match(/```(?:javascript|js|typescript|ts|mjs)?\s*\n([\s\S]*?)```/);
  if (m) return m[1].trim();
  if (/\b(export|function|const)\b/.test(text)) return text.trim();
  return null;
}
