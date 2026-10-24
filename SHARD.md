---
format: 3
name: Code Mode
description: Code chats that delegate substantial work to Claude Code, Codex or pi on your own plans, with git status, diffs and worktrees.
version: 0.1.0
---
# Code Mode

Geode's Native Code Mode Shard (`code`) turns a chat into a coding harness that mostly
orchestrates other harnesses. A code chat gets short, pi-style coding instructions; the model
answers questions and makes quick edits itself and hands substantial changes to a coding
harness (Claude Code, Codex or pi) running on your own plan. With no harness installed, Geode
codes directly. Removing the Shard leaves Geode the plain chat agent.

**Status: wave 1.** This release contains the harness adapters, the git service, delegation
attribution, the Code settings model and routes, and drafts of the coding prompt and notes.
The chat/code toggle, mark-scoped prompt and tools, delegation jobs, indicators, widgets and
the Settings page arrive with Geode's chat-mark and background-job seams (wave 2). Until then
the Shard adds no tools, prompt text or interface to any chat.

## Harnesses

Adapters are tried in the order Claude Code, Codex, pi. Each one is detected independently
(presence, version, sign-in); a missing or broken CLI disables only its own adapter.

| Harness | Command | Session follow-ups | Permission profiles (first is the default) |
|---|---|---|---|
| Claude Code | `claude -p --output-format stream-json --verbose`, prompt on stdin | `--session-id` on start, `--resume <id>` | `bypassPermissions`, `acceptEdits`, `plan` |
| Codex | `codex exec --json … -`, prompt on stdin | `codex exec resume --json … <thread> -` | `full` (no sandbox, no approvals), `workspace-write` (with a network toggle), `read-only` |
| pi | `pi -p --mode json --provider openai-codex`, prompt on stdin | `--session <id>` | `unrestricted`, `read-only` (`read,grep,find,ls` tools only) |

The defaults are full permissions, the usual developer setup: the harness edits files and runs
commands in the delegation folder without asking. Tighter profiles never wait for an answer:
Claude Code runs them with `--permission-prompts none` and Codex with `approval_policy="never"`,
so anything a profile does not allow is denied rather than prompted. Harness approval prompts
are not bridged into Geode. A delegation call itself goes through the chat's Geode permission
mode like any tool; once started, the harness acts under its own rules.

Model and effort can be set per harness (Claude Code `--model`/`--effort`, Codex `-m` and
`model_reasoning_effort`, pi `--model`/`--thinking`); empty keeps the CLI's own default. A binary
path override replaces the PATH lookup.

Each run reports one-line progress, the files the harness says it wrote, token usage (and the
API-equivalent cost that Claude Code and pi report; this is an estimate, not a charge) and a
bounded final reply. Stop kills the harness's whole process tree, including shells and servers it
started; a finished run also reaps anything left in its process group.

## Plan billing only

Code Mode drives your installed CLIs with their own plan logins. These are billing-route guards,
not spend or token caps:

- **Every child environment is scrubbed.** Claude Code runs without `ANTHROPIC_API_KEY`,
  `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, the Bedrock/Vertex/Foundry switches and their
  endpoint variables. Codex and pi run without `OPENAI_API_KEY`, `OPENAI_BASE_URL`,
  `CODEX_API_KEY` and the Azure OpenAI equivalents.
- **Claude Code** must be signed in with a Claude plan. A delegation is refused unless the
  stream's init event reports `apiKeySource: "none"`; detection already refuses a non-plan login
  before starting. With the environment scrubbed, only a key configured inside Claude Code itself
  (its settings or an `apiKeyHelper`) can reach the init check, and the run is killed as soon as
  that event arrives. Work reported before the init event is refused too. The delegation is stopped as
  soon as a `rate_limit_event` reports `isUsingOverage: true`; it can resume after the plan
  window resets.
- **Codex** must report `Logged in using ChatGPT` from `codex login status`; API-key sign-in is
  refused. Runs pin the built-in `openai` provider so a custom provider in `config.toml` cannot
  route the run to API billing.
- **pi** must report ChatGPT OAuth for its `openai-codex` provider
  (`pi auth check --provider openai-codex --json --no-refresh`); runs are pinned to that provider
  and model names with another provider prefix are refused. A reply from any other provider stops
  the run.

Plan usage comes from each harness's own reports: Claude Code's `rate_limit_event`
(five-hour and seven-day utilisation), and Codex's `account/rateLimits/read` through
`codex app-server`. pi reports no plan windows.

## Git

In code chats whose folder is a git repository, Code Mode reads branch, upstream ahead/behind
and changed files with line counts, shows the working-tree diff by file, lists worktrees,
switches or creates branches, commits all changes with a message and pushes (setting the
upstream on first push, never forcing). It has no per-file discard and no hunk staging.

Delegations work in the chat's folder by default. A worktree and branch are created on request
under the configured location (default: `<repo>-worktrees/<name>` beside the repository) with
the configured branch prefix (default `geode/`). Cleanup removes Code Mode worktrees whose
branch is merged into the main worktree's branch and that have no uncommitted changes, plus
worktrees whose folder is gone; dirty, locked and unmerged ones are kept.

Only one delegation runs in a working tree at a time. A second delegation into the same tree is
refused with a message naming the running one and suggesting a worktree; it is never queued.
Changes are attributed to the delegation that made them by comparing content fingerprints of the
changed files before and after the run and combining them with the files the harness reported.
Files the owner changed outside a delegation stay unattributed, and later edits to an attributed
file are marked as changed since.

## Settings

`GET`/`PUT /settings/code` hold the Code settings: default harness (Automatic, None or a
harness), per-harness enable, binary path, model, effort and permission profile, Codex network
access, worktrees by default (off), worktree location, branch prefix, automatic cleanup (off) and
which indicators show. `GET /harnesses` reports detection and plan usage (`?refresh=1` re-checks).

## Development and tests

This is a format-3 Shard for server SDK 3.0.0; it will move to SDK 3.1.0 / UI 2.4.0 with the
wave-2 seams. No dependency manifest or lockfile is needed. Use Bun >=1.4.2:

```sh
bun run test
```

`bun run test` runs `test.ts`, which runs the Bun suites in `tests/`. Fake `claude`, `codex` and
`pi` scripts (`tests/fakes/`) replay real event streams recorded from tiny live runs
(`tests/fixtures/`, scrubbed) to cover detection, start/resume, progress, bounded results,
usage, cancellation of the process tree, broken-CLI isolation and every billing guard. Git tests
use throwaway repositories and a local bare remote.

`bun scripts/live-smoke.ts [claude] [codex] [pi]` makes one tiny real run per installed harness
on your plans in a throwaway repository (plus one Claude Code resume). It is opt-in and not part
of the suite.

For the standalone gate, run `bun "$GEODE_CHECKOUT/dist/sdk/check.js" .` here; the id `code` is
derived from the checkout name `geode-shard-code`.
