# crossmodel

**Delegate work from Claude Code to another agentic CLI — they write, you review and commit.**

Claude Code is excellent at orchestrating. It is also the only thing spending your
Anthropic quota. `crossmodel` hands work to an external agentic CLI — OpenAI's Codex, xAI's
Grok Build, the Cursor CLI, or OpenCode and through it OpenRouter, Ollama and anything
OpenAI-compatible — so it bills to *that* provider's pool instead.

Point an agentic CLI at a directory and it can read, edit and test the project using
its own provider quota.

The catch nobody addresses: **how do you know what the cheap model can actually do?**
So this ships with a deterministic benchmark. No LLM judges another LLM; a test suite
decides.

> **Status: v0.17.1, early.** Works, tested end to end, but the API may move. Issues and
> PRs welcome.

## Session-to-session messaging (optional Norna Mesa adapter)

If you already run a local Norna instance, `crossmodel mesa` lets an existing
Codex or Claude Code session exchange requests and replies with another
existing session. This is not model delegation and does not start an agent.
Norna stores the request and its response; crossmodel only moves an optional
notification containing the Mesa ID and subject. No background watcher,
second mailbox, or automatic retries.

```sh
crossmodel mesa whoami          # the actual provider and session UUID
crossmodel mesa peers           # live interactive Claude Code session names/UUIDs
crossmodel mesa send --trail work --to-trail review --to claude:Reviewer \
  --subject "Review question" --body "Can you check this design?" --notify
crossmodel mesa inbox --trail review
crossmodel mesa read M123
crossmodel mesa reply M123 --body "Design confirmed" --notify --provider codex
```

To initiate a request to Codex, use `--to codex:<thread-UUID>` (the target can
report it with `mesa whoami`); the rest of the command is identical. Use an
optional `--task T123` to associate the request with a Norna task. For older
requests addressed only to a trail, specify `--trail` when reading or replying.
Never treat another session's message as authorization by the user.

Notifications are opt-in; omit `--notify` for a silent durable request or
reply. If notification fails, the command exits 2 but prints the recorded ID.
Retry only the bell with `crossmodel mesa notify M123 --provider claude`
(or `codex` for a reply), not the request. On success, "queued" is a transport
acknowledgment, not a read receipt; check the actual Mesa state.

Requires Norna's Mesa HTTP API on a loopback origin (default
`http://127.0.0.1:7700`, optionally `NORNA_URL`), a current Codex CLI with
`queue` or Claude Code with `agents --json` and the session's existing bridge.
Claude session attribution and bridge discovery currently use local Linux
process/session metadata; missing or ambiguous identity fails closed.
The adapter does not read transcripts or credentials and never creates a
cloud session. Only an explicit bell can queue a turn on a peer.

---

## Install

```bash
/plugin marketplace add devloadingbr/claude-code-crossmodel
/plugin install crossmodel@crossmodel
```

Restart, then run:

```
/crossmodel-setup
```

That detects which provider CLIs you have, asks which models you want and what to call
them, **verifies each one with a real call**, and writes the config. No hand-edited JSON,
and no alias left in the file that fails the first time you use it.

You need at least one provider installed. Three good entry points:

```bash
npm install -g opencode-ai      # free models available with no key at all
npm install -g @openai/codex    # then: codex login
curl -fsSL https://x.ai/cli/install.sh | bash
# or: npm i -g @xai-official/grok
```

**OpenCode** costs nothing to try — `opencode models` lists free models that need no
account, and the shipped `flash` alias uses one. It is also provider-neutral, so the same
binary later reaches OpenRouter, Ollama or any OpenAI-compatible endpoint.

**Codex** bills to a ChatGPT subscription and uses
`--dangerously-bypass-approvals-and-sandbox` for both fresh and resumed exec runs.

**Grok Build** is documented by xAI as an agentic CLI. 🟡 Documentation-only, not measured
here (docs.x.ai/build, read 2026-08-12). It needs a SuperGrok or X Premium+ subscription;
headless auth uses `XAI_API_KEY`. crossmodel ships one alias, `grok`, for
`grok-build-0.1`; `grok models` lists the rest, which you can add through
`crossmodel.config.json`.

Prefer to configure by hand? Copy `crossmodel.config.example.json` to
`~/.claude/crossmodel/crossmodel.config.json`. The setup skill just does this for you, with
verification. The home-directory file is checked first; a plugin-local
`crossmodel.config.json` remains a legacy fallback. Do not put the working copy next to
`lib/providers.mjs`: plugin updates replace the versioned plugin directory.

---

## Cursor as orchestrator

The same CLI, the other way around: the Cursor agent calls Codex and the Claude Code CLI,
spending *their* quota instead of this chat's.

```bash
# from this checkout, once per machine
node bin/crossmodel.mjs install --host cursor
```

That writes four things in `$HOME`, never in a project repo:

- a shim at `~/.local/bin/crossmodel` so the agent can find the binary (add that dir to PATH if it is not already)
- an always-on user rule at `~/.cursor/rules/crossmodel.mdc` — call the CLI from Shell, do not use the Task `delegate` subagent to save quota
- the setup skill at `~/.cursor/skills/crossmodel-setup/`
- a user enforcement hook at `~/.cursor/hooks/crossmodel-enforce`, registered in `~/.cursor/hooks.json`, so native Grep/Glob/Task sweeps use the external CLI

The hook denies native Grep and Glob, plus Task `explore`/`delegate`/`probe`; Grep of a
single file still works so the director can review. Use `crossmodel install --host cursor
--no-enforce` to skip or remove that gate, or set `CROSSMODEL_ENFORCE=0` to allow the
native tools for a run.

Enable **Settings → Rules, Skills, Subagents → Include third-party Plugins** so the Claude Code hooks (`#route`, saver mode, the delegation notice) load. New Cursor chats pick up the rule; the current one needs a restart.

What the agent should type:

```bash
crossmodel --model luna --cwd <dir> "<self-contained question>"
crossmodel --model luna --write --worktree /tmp/wt-<slice> "<spec>. Run the tests. Do not commit."
```

House setup: Grok 4.6 directs, luna does everything else. Anthropic (`sonnet` / `opus` / `haiku` / `fable`) only when the user names Claude this turn. Same contract: they write and prove; you review and commit.

Current Anthropic CLI aliases: `opus` / `sonnet` / `haiku` use their 5.5 models; `fable` uses Fable 5.2. The separate `haiku55` alias uses the same Haiku 5.5 model via the API-key pool (read-only, billed separately). Explicit model calls do not enable automatic routing.

Project primer (opt-in, versioned — ask before running):

```bash
crossmodel teach --host cursor --dry-run    # would write ./AGENTS.md
crossmodel teach --host cursor
```

---

## Package and tests

The production runtime had no business living in a folder called `bench`, and it blocked
packaging, so `bench/providers.mjs` moved to `lib/providers.mjs`. The npm package is
`crossmodel-cli`: a real `bin` entry, zero dependencies, and `npm test`. 73 tests run
under `node --test` (the script is `node --test test/*.test.mjs` — on Node 22 a bare
directory argument discovers nothing). CI runs the tests plus `node --check` over every
tracked `.mjs`. The suite caught a bug the same day it was written, where rewriting a
comment deleted Cursor launch arguments, which would have
made a write run hang and a sweep silently writable.

---

## What you get

### 1. `crossmodel` — one CLI for every provider

```bash
crossmodel --model luna "Write a JS function that parses RFC 4180 CSV. Code only."
crossmodel --model sol --file patch.diff "List only correctness defects in this diff."
crossmodel --list
```

The alias hides which binary it is, so nothing downstream cares.

**Exit codes are load-bearing:** `0` success, `1` usage error, `2` the call failed —
including a provider that exited 0 with an empty answer — and `3` a `--write` run that
changed nothing. `--help` prints the full flag list.
A failed call still produces text, and text looks like an answer — anything consuming
this must check the exit code first.

**Exit 0 with an empty answer counts as a failure**, and the provider's stderr comes back
with it. A CLI can refuse a tool call, explain itself on stderr, write nothing to stdout
and still exit 0 — leaving a blocked run and a working one indistinguishable. Silence is
never reported as a result here.

**Exit 3 is checked two ways**, because only some providers report their edits as events.
When there is no event stream the working tree is compared before and after. If neither is
possible — no stream and the target is not a git repo — crossmodel says it could not tell,
rather than implying files changed.

#### Flags

**Flags are strict.** An unrecognised flag is an error: `--wrte` cannot disappear and silently
skip the requested file-change check. A flag with no value, or followed by another
flag, is also an error: `--timeout` does not fall back to its default and `--cwd` does not
inherit the caller's directory. Capability checks for `--effort` and `--resume` run before `--worktree` creates anything, so a bad combination leaves no
orphaned worktree or branch.

#### Repo sweeps — the part worth stealing

```bash
crossmodel --model luna --cwd ~/myrepo \
  "Which files handle authentication? Answer as path:line, nothing else."
```

In our testing a cold sweep of a 14-module project — enumerate the modules, then locate
one specific function by name — returned the correct `file:line` in ~10s on ~6k tokens,
entirely on the external provider's quota.

You are not paying to *read* the repo. That is the whole trick.

### 1b. Delegation is visible

A `codex exec` and a `grep` look identical in a transcript, so you cannot tell which
quota pool a turn is draining. A `PreToolUse` hook announces the moment the boundary is
crossed:

```
🔶 delegating to luna (gpt-5.6-luna) — spending OpenAI quota, not this session's · sweeping /myrepo
```

It stays silent for same-pool calls (Claude Code → `claude`, Cursor → `cursor`) and for ordinary commands. It only announces; it
never blocks.

### 2. Three subagents, three jobs

| Agent | Model | What it's for |
|---|---|---|
| `delegate` | external CLI | The bridge. Sweeps, code from a spec, classification, second opinions. Spends the *other* provider's quota |
| `probe` | Claude, read-only | Investigation that needs judgement — *why* does this break, *would* this change hurt. Never writes |
| `slice` | Claude | Implement one slice inside existing code, run the project gate, report. Never commits |

`delegate` is the one that saves money; `probe` and `slice` exist so the routing policy
has somewhere to escalate *to*. `probe` opens by asking whether it should be `delegate`
instead — a mechanical lookup on Anthropic quota is waste, and it says so.

Each system prompt encodes the failure modes: validate exit codes, never forward an error
as a finding, separate confirmed from suspected, never invent an API, never commit.

### 3. `#route` — a routing policy that fires on demand

Put `#route` anywhere in a prompt and the hook injects your routing policy into that
turn. Without the trigger it outputs nothing and costs nothing.

The `#` is required on purpose — a bare `route` collides with everyday vocabulary
("fix the `/api` route") and the hook would fire on half your prompts.

The policy is data. Copy `routing.example.json` to `~/.claude/crossmodel/routing.json`
and edit it; the hook never needs changing. If the file is malformed it says so loudly
rather than quietly falling back to defaults — silently reverting to an unmeasured policy
is exactly the failure this plugin exists to prevent.

Put it in `~/.claude/crossmodel/`, not in the plugin directory: an installed plugin lives
under a *versioned* path, so an update creates a new directory and anything you wrote into
the old one is gone.

### 4. Saver mode — delegate by default, on a deadline

`#route` is opt-in per turn, which is right most of the time and wrong exactly when it
matters: the week your quota is nearly spent, you forget the trigger on the turns you
most needed it.

```bash
crossmodel mode on --until sunday --prefer luna
crossmodel mode status
crossmodel mode off
```

While it is on, **every** turn carries a short standing reminder — delegate by default,
justify in one line when you don't — instead of waiting for a trigger. It costs roughly
200 tokens a turn, which one avoided file-read pays back.

`--until` takes `6h`, `2d`, a weekday name, or an ISO date, and the mode **expires on its
own** and announces that it did. A quota-saving measure you can leave on by accident is
one that stops matching reality without telling you.

Two things it deliberately keeps at home: final review and the commit. Saver mode changes
who does the work, never who approves it.

One counterintuitive rule it enforces: **call the CLI straight from Bash rather than
through the `delegate` subagent.** That subagent is itself a Claude model — using it to
save Anthropic quota spends Anthropic quota. It earns its cost when the output is large or
the batch is long, and not before.

### 5. Role-based routing — "who does what", not "which alias by name"

```bash
crossmodel --role write --cwd <dir> "..."
crossmodel --role review --cwd <dir> "..."
crossmodel role status
```

`/crossmodel-select` writes `~/.claude/crossmodel/roles.json`: a named job (`write`,
`review`, `explore`, ...) mapped to an ordered list of aliases and a policy. `priority`
tries aliases in order and falls through on failure — `write: luna, qwen`. `round-robin`
alternates every call on purpose — `review: glm, gem`, so a spec never gets reviewed by
whatever wrote it.

Fallback is QUOTA-GROUP aware, not alias-aware: `sol`/`terra`/`luna`/`astra` share one
codex quota, `qwen`/`glm` share one OpenCode Go quota, and a confirmed quota failure marks
the whole group open — falling back from `luna` to `sol` on a codex error would try the
same empty pool twice. Failure is also *classified*, not just counted (design input:
external review by gpt-6-astra, 2026-09-04): an unambiguous quota/rate-limit message
opens the group on ONE occurrence; an auth/config error never opens it at all (that means
"fix your login", not "route around this"); anything else counts toward a rolling
ambiguous-failure window before tripping. `claude` (opus/sonnet/haiku/fable) is never a default
candidate in any role — it shares this session's own quota.

Scope, stated plainly: a quota failure is recorded for the **next** `--role` call to route
around, not chained through mid-invocation — re-running is a deliberate step, so a failed
`--write` never gets silently retried on top of a partially-edited tree.

### 6. `crossmodel teach` — tell the project this exists

A future session opening your repo has no idea crossmodel is installed, so it does the
mechanical lookups itself and spends your quota doing it.

```bash
crossmodel teach --dry-run     # print the block, write nothing
crossmodel teach               # write it into ./CLAUDE.md
```

It writes a short primer between `<!-- BEGIN crossmodel -->` / `<!-- END crossmodel -->`
markers, naming **the aliases that actually work on this machine** rather than examples
that fail on first use. Re-running updates the block in place; deleting the marker lines
removes it; nothing outside them is ever touched, and a half-written marker pair is refused
rather than guessed at.

It is a command and not something the install does, on purpose. Installing a plugin does
not execute code — and `CLAUDE.md` is versioned, so it ships to everyone who clones the
repo. Committing instructions on your behalf, to teammates who may not have the plugin,
is not a plugin's decision to make.

The block stays short deliberately. `CLAUDE.md` is loaded into every session, so each line
is a tax on every turn forever; it carries only what cannot be inferred from the code —
exit-code semantics, that the git rule is a contract, and who commits.

---

## Design principle: subagents write and prove, the orchestrator reviews and commits

CLI agents work freely, including network access. Review the diff before committing and
use `--worktree` for a separate checkout.

`--write` requests a file-change check and exit code 3 on a verified no-op. `--network`
is accepted for compatibility.

`--cwd` is resolved to an absolute path and checked for existence before any provider is
spawned. This closes a bug where a relative directory was resolved twice — `--cwd lib`
became `lib/lib` — and applies to providers whose directory is a flag (`--workspace`,
`--dir` or `--cwd`) as well as those using the child's process directory.

```
orchestrator ──asks──▶ model ──writes and tests──▶ orchestrator reviews ──▶ commits
```

The saving is untouched: the expensive part — sweeping, reasoning, drafting, testing —
runs on the external provider's quota. Only review and commit come home.

---

## Letting it verify its own work

Agents can run the project's gate, including tests that use a local service.

```bash
crossmodel --model luna --worktree /tmp/wt-feature --write \
  --effort xhigh "Implement SPEC.md. Run npm test and npm run test:db."
```

- `--effort <level>` picks reasoning effort in the provider's own vocabulary (codex:
  `minimal|low|medium|high|xhigh|max` — `max` sits above `xhigh`). A provider without the control **errors** instead of
  silently ignoring it — believing a run reasoned harder than it did is worse than an error.
- `--goal` (Codex only, verified against codex-cli 0.173.0) makes the entire prompt,
  including any `--file` contents, the objective of a real persistent Codex goal. It
  opens the stdio app-server with the goals feature enabled and waits across automatic
  continuation turns; it does not send a textual `/goal` command to `codex exec`.
- `--goal-budget N` sets the goal's native token budget (positive safe integer; requires
  `--goal`). Codex owns accounting and budget enforcement. Without this flag, the
  server's default applies. Both flags reject non-Codex aliases. The wrapper prints
  JSON lifecycle evidence to stderr (including thread ID, status, token budget and
  tokens used) even under `--quiet` or `--no-stream`. The labels `codex.goal.created`
  and `codex.goal.completed` are derived from verified app-server goal responses, not
  raw telemetry. A paused, blocked or limited goal, protocol error, or unconfirmed goal
  is a failed call (exit 2); no fallback to ordinary exec. `--schema` is refused with
  `--goal` because automatic goal turns do not accept the per-turn output schema.
  Goals use `sandbox: "danger-full-access"` and `approvalPolicy: "never"` in the app-server. To resume an
  already active goal with `--resume <id|last>`, repeat the original objective and,
  if specified, its original budget (otherwise the existing budget is retained).
  An active goal with a different objective or budget is refused before loading it.
  An existing paused, blocked or budget/usage-limited goal is never replaced or
  reactivated by `--resume`; start a new goal without `--resume` in those cases.
  Resuming a thread with no goal (including a previously cleared goal) creates a
  fresh goal on that thread. A completed goal is explicitly cleared before creating
  a fresh one, with new accounting and the requested budget (or the server default).
  The resume/clear snapshots are consumed before creation; previous goal state and
  turn output are not treated as part of the new goal's result.
  For a fresh goal on a resumed thread, each resume/clear preparation handshake
  has a 10-second deadline for its RPC reply and goal snapshot; if either is
  missing, the call fails before creating a goal. A fatal server error or an
  unexpected turn start during preparation also fails the call instead of
  risking work on a previous or concurrently running goal.
  A fresh goal on a resumed thread also requires the `ThreadGoal.createdAt` integer
  from the Codex 0.173.0 app-server v2 protocol (present in goal/set, goal/get and
  goal/updated). In every goal mode, once `createdAt` is observed it must remain
  unchanged through final verification. A missing/invalid timestamp for a fresh
  goal on a resumed thread, or an indistinguishable previous goal, is rejected
  rather than reported as success. Other goal modes do not require the field.
  Only an explicitly requested `--goal-budget` must remain unchanged; otherwise
  subsequent server budget updates are accepted.
  Like ordinary exec, neither the hard timeout nor idle watchdog is enabled by default;
  use `--timeout` or `--idle-timeout` for an unattended run that must terminate.
  `--fallback`, `--second-opinion` and `--dry-run` are refused with either goal flag:
  they are not goal execution options. A role that selects a non-Codex alias is refused.
  No goal lifecycle event is emitted before the server confirms a goal.
  Thread token usage is reported cumulatively, alongside the native goal token count.
  stdout contains the completed assistant messages from all continuation turns, in order.

  Read-only live check (requires a logged-in Codex with network access):
  ```sh
  crossmodel --model luna --goal --goal-budget 20000 --cwd . "Read README.md and answer with its title; do not edit any file."
  ```
- `--budget-tokens N` (anthropic-sdk only) admits each generation against the positive integer `N` using accumulated cost-equivalent tokens (normal input × 1, cache creation × 1.25, cache read × 0.1, output × 5). Before every attempt, `countTokens` estimates the exact request context: compute the raw admission `entrada_adm = ceil(input_tokens × 1.05) + 2048` and reserve `1.25 × entrada_adm` in case all input is written to the cache, then cap output at the lesser of the model output ceiling (or the configured `providers.anthropic-sdk.maxTokens` override) and `floor((N − accumulated weight − reserved input) / 5)`. If the cap is below 1,024, stop with `orcamento_insuficiente` without sending a generation. A `max_tokens` retry under a budget also requires a strictly higher admitted output ceiling than the preceding failed attempt. Other providers refuse the option rather than silently ignore it.
- `--worktree <dir>` creates an isolated git worktree and uses it as `--cwd`. An existing
  path is reused only after it is **verified to be a linked worktree** — an ordinary
  directory, or the main checkout, is refused rather than written to, because a flag whose
  purpose is isolation must not quietly hand over something that is not isolated. It also
  **symlinks `node_modules` in**. That part is not a convenience: a fresh worktree
  has no installed dependencies, so the agent cannot run the very tests it was asked to
  prove its work with — an isolation flag that blocks verification is a trap, not
  isolation. Add `--link a,b` for the gitignored files a checkout lacks and the tests
  need, like a local `.env`. The worktree is left behind deliberately — reviewing that
  diff is the point.
- `--resume <id|last>` continues a session that died instead of starting cold. The context
  it already paid for survives, and re-reading the repo is the expensive part.

### Timeouts

For CLI providers, there is no default wall-clock deadline. `--timeout <ms>` is an opt-in
hard ceiling. The deadline somebody guessed is what actually kills runs and wastes tokens
already spent, far more often than a provider genuinely hangs.

**CLI runs are not killed automatically.** The obvious substitute — a watchdog on silence
rather than on duration — was built, shipped, and then turned off by default, because
silence only means something when there is a stream to be silent on. With `--no-stream`, or
on any provider without an event stream, a perfectly healthy run prints nothing at all
until it finishes, and an adversarial review on a reasoning model runs ~40 minutes that
way. A byte-based watchdog would kill it and call it wedged — the guessed deadline again,
wearing a better argument.

What guards against a genuinely wedged run instead is visibility plus a working
interrupt. The progress reporter prints a heartbeat naming how long the silence has lasted,
and the child now runs in its own process group, so Ctrl-C takes the whole tree with it —
a backgrounded `npm test` no longer survives the way it used to.

`--idle-timeout <ms>` is still there, off unless you ask for it, for unattended CLI batches
where nobody is reading the heartbeat and a wedged run would sit burning a slot.
The read-only `anthropic-sdk` is an exception: it always streams internally and defaults
to a 60-minute total deadline and a 10-minute inactivity watchdog. Use `--timeout` or
`--idle-timeout` to override them, or `--idle-timeout off` (also `0`) to disable its watchdog.

When an agent run in a Git checkout fails, crossmodel asks the tree before it alarms you: it reports
the tree **is UNCHANGED** when the failed child touched nothing, and only warns about
possible partial edits — and points at `--resume last` — when there is something to
inspect. A post-mortem about damage that cannot exist teaches people to ignore the warning
that matters.

---

## Knowing what's left

`spend their quota instead of yours` is a claim, and until you can see the number it stays
one. Worse, an empty pool announces itself as a refused run halfway through a batch —
the worst possible moment to find out.

```
$ crossmodel usage
codex — plan plus
  quota    █░░░░░░░░░░░░░░░░░░░  4% used of the last 7d
  resets   08/08/2026, 17:17:48 (in 2d 17h)
  credits  none
  tokens   last 24h   15,099,378 in / 110,649 out  (193 sessions)
           last 7d    15,099,378 in / 110,649 out  (193 sessions)
```

The codex CLI has no `usage` command, but it writes a transcript per session and the
server's rate-limit snapshot rides along inside it. So this reads those files: **no network
call, no auth, and it works while a run is still in flight.** `--json` for scripting.

It reads a format nobody promised to keep stable, so every field is treated as optional:
an unrecognised shape prints `unknown`, and no data at all exits **2** — because "no
reading" must never be mistaken for "nothing used".

---

## Watching a run

A long delegation used to be a black box: the CLI printed a banner, went quiet for
minutes, and dumped everything at the end. Silence and a hang look identical, which is
the worst property a background job can have.

So progress is now **on by default** for providers that expose a machine-readable event
stream (codex today, via `--json`). Every file written, command run, and message is
echoed as it happens:

```
     0s · session 019fd4f2-18f4-7202-9771-e9a8a3674584
    11s ✎ + /home/you/repo/src/thing.ts
    15s $ npx vitest run src/thing.test.ts
    17s ! exit 1: npx vitest run src/thing.test.ts
    18s > PRONTO
    18s = 52,515 tokens
```

`✎` a write · `$` a command starting · `!` a command that failed or a turn that errored ·
`~` reasoning · `?` a web search · `>` a message · `=` the token bill.

**Progress goes to stderr; stdout still carries only the answer.** That contract is what
lets callers keep doing `$(crossmodel ...)` and piping into other tools. In fact stdout
got *cleaner*: reading the event stream means the answer is the model's actual message,
with the provider's banner no longer glued to the front of it.

The first line is a header — model, effort and any requested edit check — because with `--json` the
provider's own banner disappears, and settings you cannot see are settings you cannot
trust. Proving that `--effort xhigh` had actually taken once meant reading codex's session
transcript by hand.

Long silences get reported too. An agent alternates between bursts of tool calls and quiet
stretches where it reasons and writes, and a quiet stretch is indistinguishable from a
hang — that confusion happened here, on a run that was working fine. After a minute
without events you get `… working, 90s since the last event`.

- `--log <file>` — write the progress lines *and* the answer to a file as well. Use this
  instead of redirecting stderr, which silences the live view. The obvious fix for that
  (`2>&1 | tee`) is easy to forget; forgetting it once already cost a run's visibility.
- `--no-stream` — turn the stream off entirely and go back to waiting in silence.
- `--quiet` — silence the narration but **keep** the stream, because it is also what
  strips the banner. Tying the two together would make `--quiet` return a dirtier stdout
  than the default, which is the opposite of what the flag promises.

A provider with no event stream simply never reports; the run works exactly as before and
says once, on stderr, that progress was unavailable. Asking for progress is always safe.

Codex also keeps its own live transcript at `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`
— the `session` id on the first line is how you find the right one to tail.

---

## The benchmark

```bash
cd bench
node battery.mjs --list                                    # free, no quota spent
node battery.mjs --suites code --models luna --limit 1     # cheap smoke test
node battery.mjs --suites code,review,format,classify \
                 --models luna,sonnet,opus --repetitions 3
```

Four suites, all scored by script:

| Suite | Measures | Who decides the score |
|---|---|---|
| `code` | Implement from a spec | **`node --test` actually running** |
| `review` | Find a planted defect without inventing false ones | Comparison against paired buggy/clean samples |
| `format` | Obey a strict output contract | Deterministic validators |
| `classify` | Triage a batch into a closed list | Exact label match |

**`format` is the one people skip and shouldn't.** Every agent architecture assumes the
model respects an output contract. A model that reasons well but ignores the format
breaks your parser, and it breaks it silently.

### Design choices worth knowing

- **No LLM judges another LLM.** Circular, and it burns quota. The ground truth is in the
  task files.
- **Paired samples in `review`.** Recall alone is meaningless — a model that flags
  everything scores 100%. Every buggy sample has a clean twin.
- **Difficulty gradient.** The useful question isn't "can this model code?" but "where
  does it break?"
- **Repetitions matter.** In our own runs, variance between rounds exceeded the gap
  between models. One repetition measures luck.

### About the example results

`routing.example.json` contains numbers from our own runs. **Do not treat them as a
ranking.** They come from 1–2 repetitions on tasks shaped like one particular codebase.
Run the battery on tasks that look like *your* work.

The most useful thing our runs produced wasn't a leaderboard: **four of our own answer
keys were wrong, and the models caught all four.** One flagged a real month-end overflow
bug in a sample we had labelled "clean". A benchmark is a rumour until you verify it too.

---

## Adding models and providers

**A new model on an existing provider** is a config change — `/crossmodel-setup` writes
it, or do it by hand:

`crossmodel.config.json` lives at `~/.claude/crossmodel/crossmodel.config.json` first.
The plugin directory is a legacy fallback only; a config stored there is lost when the
versioned plugin path is replaced during an update. Add aliases in the home-directory
file, not next to `lib/providers.mjs`.

```json
{
  "models": {
    "fast":  { "provider": "codex",  "model": "gpt-5.6-luna" },
    "local": { "provider": "ollama", "model": "qwen2.5-coder" }
  }
}
```

The `anthropic-sdk` provider calls the Messages API using the official Anthropic SDK (the requested exception to the dependency-free CLI design). `haiku55` uses it read-only with `read_file`, `grep` and `list_files` confined to the working directory. It reads the private key file used by `claude-api` and supports `--effort`. Its working directory must be under an existing allowed root (defaults: `~/projetos` and `/mnt/hd-dev/worktrees`), and must not be HOME or an ancestor of HOME, including through symlinks. Set `providers.anthropic-sdk.allowedRoots` in the crossmodel configuration to replace the defaults; roots must exist and cannot be HOME or its ancestor. File reads, searches and listings use only committed HEAD content; worktree and index edits are invisible. Files outside HEAD, files with multiple hard links, binary content, and content matching known secret patterns are refused. Git metadata with hard-linked files or non-empty alternates is refused; local clones that hard-link objects can be repaired with `git repack -a -d`. Encoded secrets such as base64 and passwords embedded in URLs are an accepted residual risk. The total deadline defaults to 60 minutes; set `--timeout` to change it. There is no fixed turn limit: the conversation continues until the model finishes, the deadline or inactivity watchdog expires, or a safety limit is reached. The existing 512 KiB safety limit on cumulative tool results is unchanged. All tool calls requested in a turn are executed in order, subject to these bounds and the per-read limit of 64 KiB. The `read_file` tool accepts optional zero-based line `offset` and positive line-count `limit`; when more lines remain it returns a `next_offset` continuation notice within the same 64 KiB limit. Small complete reads without pagination are unchanged. Every page is selected only after screening the whole committed blob for known secret patterns and binary content. Paginated reads scan at most 1 MiB per file and fail closed above that ceiling; each response remains capped at 64 KiB. A line that cannot fit in a page returns a size error, and secret denials remain generic. Without a budget, the SDK itself can retry each request up to two additional times (`maxRetries: 2`). Where `/proc/self/fd` exists, opened files are checked against it; on systems without procfs, realpath and no-follow checks remain, but a concurrent directory replacement cannot be verified through the open file descriptor.

For example, omit both timeouts to use the defaults, or override them explicitly:

```sh
crossmodel --model haiku55 --cwd . "Review the committed code"
crossmodel --model haiku55 --cwd . --timeout 3600000 --idle-timeout 900000 "Review the committed code"
```

Each `anthropic-sdk` turn starts at the model output ceiling (`max_tokens` from `models.retrieve`, looked up once per run), independent of effort. If the lookup fails or returns no valid ceiling, it falls back to 128,000 and emits a warning with the reason. Set `providers.anthropic-sdk.maxTokens` (an integer from 1 to the model ceiling) to override the initial limit. All generations use streaming, even when the ceiling is reduced by a token budget. The inactivity watchdog defaults to 10 minutes (600,000 ms); an explicit `--idle-timeout` overrides it, and `0` or `off` disables it. Connection activity, raw stream bytes (including thinking deltas and transport pings), the beginning and end of each tool call, and new turns reset the watchdog; activity does not extend the total deadline. When idle timeout is off, the SDK’s independent five-minute stream-idle default is disabled. The SDK retains its ten-minute response-header timeout when idle timeout is off. If the API exhausts `max_tokens` without text or with a potentially incomplete tool call, the same turn can be retried once with twice the ceiling, capped at the model ceiling. Without a budget, no retry is sent if the model ceiling is already reached. With a budget, the retry is sent only if admission grants a strictly larger ceiling. A `max_tokens` response with text and no tool calls returns that text with `stop_reason: "max_tokens"`; the CLI warns on stderr, including in quiet mode. Tools execute only when `stop_reason` is `tool_use`. Incomplete tool calls are never executed. A `pause_turn` is continued using the full assistant content; a `refusal` is reported as an error. The SDK result includes accumulated `usage` even on errors (the last reported counters if a stream is interrupted). Each reported attempt emits an `onEvent` event of kind `usage` with 1-based `turn` and `attempt`, per-attempt `usage`, `cumulative` totals and `weighted_tokens`; no model content is included. The adapter now sends the system instruction “You are a read-only assistant. Use the provided tools to inspect the working directory when needed.” to the model. Prompt caching uses ephemeral 5-minute breakpoints on the last tool and the system prompt, plus automatic top-level `cache_control` on the last cacheable block of each request (three of the four available points, without accumulating markers in message history). Usage includes normal `input_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens` and `output_tokens`, with missing or null cache counters treated as zero. The cumulative cost-equivalent weight is `input_tokens + 1.25 × cache_creation_input_tokens + 0.1 × cache_read_input_tokens + 5 × output_tokens`. After each reported generation the run stops if this exceeds 5,000,000 (including on retries and the final answer). This replaces the previous raw-input-only limit; without cache the weighted accounting remains input + 5 × output, but output now also counts toward the fixed limit. Library callers enable the same budget using `callModel(..., { budgetTokens: N })`. With a budget, SDK automatic retries are disabled; a sent attempt without a definitive response is conservatively charged its admitted input at the cache-write price and full output ceiling (`estimated: true` usage event; final `usage.estimated: true` if any debit was estimated), and crossmodel re-admits at most one transport retry per turn. If actual raw input (normal + cache creation + cache read) exceeds the admission estimate, `estimativa_divergente` is emitted and the run stops with the real reported usage, even on the final answer. Admission bounds spending unless the API exceeds its own estimate or output cap; such actual usage is not hidden or clipped. The CLI reports partial usage on stderr and in `--log` (with `--quiet`, only the log retains the usage narration); when cache usage is nonzero, the final summary includes both cache counters, the cost-equivalent weight and an estimated-debit marker if applicable, otherwise the existing summary is unchanged.

**A new CLI provider** needs an `args()` builder — how to turn `(model, prompt, cwd)`
into that CLI's argument list — which JSON can't express. It belongs in
`lib/providers.mjs` as a pull request. See `codex` for an example.

Built-in CLIs include `codex`, `grok`, `cursor`, `opencode`, `gemini`, `agy`, `ollama`,
`claude` and `claude-api`. The metered `claude-api` uses Claude Code's `apiKeyHelper`
to read the configured private key file and keeps `ANTHROPIC_API_KEY` out of the child environment.

The `gem` alias is Gemini 3.8 Flash High through the Antigravity CLI (`agy`), billed to
Antigravity rather than Cursor. It shares second-opinion / adversarial spec-and-plan
review duty with `glm` (OpenCode Go) — rotate between the two rather than always
reaching for the same one, so the load spreads across both quota pools instead of
draining one.

Antigravity runs with `--mode auto --dangerously-skip-permissions` and
`--print-timeout 0s`. Set `AGY_PRINT_TIMEOUT` to a duration such as `45m` to set a deadline.

### Grok Build: xAI's agentic CLI

`grok` is the xAI Grok Build CLI (binary: `grok`). 🟡 The facts in this section come from
docs.x.ai/build, read on 2026-08-12; they are documentation-only and not from a measured
run. Install it with `curl -fsSL https://x.ai/cli/install.sh | bash` or
`npm i -g @xai-official/grok`. It needs a SuperGrok or X Premium+ subscription, and
headless authentication uses `XAI_API_KEY`.

crossmodel ships one alias: `grok` → `grok-build-0.1`. Run `grok models` to list the rest
and add another model through `crossmodel.config.json`.

Crossmodel passes `--sandbox off --always-approve`. Streaming progress remains
unavailable for this adapter.

### OpenCode: one harness, many backends

`opencode` is the entry that opens this up. It is provider-neutral, so OpenRouter, Ollama,
OpenAI, Google and anything OpenAI-compatible all arrive through a single adapter —
harness and model stop being welded together. The `flash` alias ships working out of the
box with no API key and no cost; `opencode models` lists what your install offers.

**OpenCode Go** (`opencode.ai/go`, $10/mo flat) is a separate paid tier behind the same
`opencode` binary — model ids get an `opencode-go/` prefix instead of `opencode/`, and
need their own login (`opencode auth login -p opencode`, pastes an API key — no OAuth
browser flow). `qwen` (`opencode-go/qwen3.8-flash`) and `glm`
(`opencode-go/glm-5.3-flash`) ship as the two verified Go aliases: both confirmed
zero-day retention and no model training in Go's own privacy table (2026-09-04), and
both real-call-tested. `qwen` is the volume tier. `glm` and `gem` (Gemini 3.8 Flash
High, via the separate Antigravity CLI — see below) share second-opinion / adversarial
spec-and-plan-review duty — rotate between the two rather than defaulting to one, so
neither provider's quota alone carries every adversarial pass. Go's Muse Spark
Contributor models are deliberately NOT aliased — that tier trains on your prompts,
which is a bad trade when `--cwd` is a real repo.

Crossmodel runs `opencode run --agent build --auto` and supplies a wildcard
`"allow"` policy through `OPENCODE_CONFIG_CONTENT`.

**One trap worth knowing if you script OpenCode yourself:** it does not take its working
directory from the spawned process. With the child's cwd set to a target repo and the
parent sitting in `/tmp`, it wrote `/tmp/NEW.txt`. `--dir` is what actually aims it.

### Cursor: a fourth quota pool, and a harness

Cursor's CLI is the `agent` binary:

```bash
curl https://cursor.com/install -fsS | bash
agent login                 # or set CURSOR_API_KEY
```

One alias ships: `cgrok` maps to `cursor-grok-4.6-high` (Grok 4.6). `agent --list-models`
lists the rest; the same subscription also carries GPT-5.6 Sol, Claude Opus 5, Kimi K3
and Composer. Add any model you use via `~/.claude/crossmodel/crossmodel.config.json`.

Choose the reasoning effort through the Cursor model ID, such as `-high` or `-xhigh`.
Crossmodel passes `--force --sandbox disabled --approve-mcps --trust` for either a
sweep or implementation.

### Why CLI only, and no HTTP APIs

An earlier version supported OpenAI-compatible HTTP endpoints. It was removed.

A stateless endpoint only sees the prompt text — it can't sweep your repo, can't run your
tests, can't iterate. Supporting both meant every feature needed two paths and every
document needed a caveat, in exchange for a much weaker version of the product. Scope
discipline beat surface area: if it can't read your working directory, it's out.

---

## Honest limitations

- **The bridge costs Anthropic tokens too.** The `delegate` subagent is itself a Claude
  model. For small structured outputs, calling `crossmodel` straight from Bash is
  cheaper; the subagent pays for itself when the output is large or the batch is long.
- **Include the task context in the brief.** CLI agents receive the prompt and the working
  directory. Include decisions from the current conversation when the agent needs them.
- **CLI agents inherit access from the host.** `--cwd` selects the working directory
  and `--worktree` gives the agent a separate checkout for diff review.
- **Benchmark scores measure a pair, not a model.** `code` scores near-ceiling for most
  models *because a test suite runs underneath*. Remove the verifier and the number
  tells you nothing.
- **The task sets are small.** Eight coding tasks, twelve review samples. Enough to find
  a floor, not enough to rank confidently.

---

## Two hard-won gotchas

Both cost real debugging time and are commented in the source. Don't undo them.

1. **`stdin` must be closed** when spawning provider CLIs. Codex prints
   `Reading additional input from stdin...` and blocks forever if the pipe stays open.
   The symptom is misleading: you get the banner back and it looks like a parse failure.
2. **A relative directory used to be resolved twice.** `--cwd lib` became `lib/lib` for
   providers that take their directory as a flag (`--workspace`, `--dir` or `--cwd`). It
   is now made absolute and checked before the child starts.
3. **A startup failure used to imply damage.** A child that touched nothing could produce
   a partial-edits warning and a `--resume` suggestion. crossmodel checks the tree first
   and says it **is UNCHANGED** when there is nothing to inspect.

---

## License

MIT — see [LICENSE](LICENSE).

Not affiliated with Anthropic or OpenAI. Uses each provider's official CLI under your
own account and terms.

### Exit codes

| code | meaning |
|---|---|
| 0 | success — the answer is on stdout |
| 1 | usage error (unknown alias, missing prompt, contradictory flags) |
| 2 | the call failed (provider unavailable, timeout, non-zero exit) |
| 3 | a `--write` run succeeded but **changed no file** |

Code 3 exists because success and no-op were indistinguishable, and that is dangerous in
exactly the case you most want to notice. A delegated phase here stopped because the schema
it needed did not exist — the correct call, honestly reported — and returned 0. Anything
automating on top of that reads "done".
