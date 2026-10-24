---
format: 3
name: Code Mode
description: Code chats that delegate substantial work to Claude Code, Codex or pi on your own plans, with git status, diffs and worktrees.
version: 0.2.0
---
# Code Mode

Geode's Native Code Mode Shard (`code`) turns a chat into a coding harness that mostly
orchestrates other harnesses. A code chat gets short, pi-style coding instructions; the model
answers questions and makes quick edits itself and hands substantial changes to a coding
harness (Claude Code, Codex or pi) running on your own plan. With no harness installed, Geode
codes directly. Removing the Shard leaves Geode the plain chat agent.

## Code chats and the toggle

A **Chat | Code** toggle sits above the composer. It sets the app's view and the mode of
**new** chats: while Code is on, a chat started from the composer (or a new workspace chat)
carries this Shard's mark (`chatMark: { label: 'Code' }`). The mark is fixed for the chat's
lifetime, so an existing chat always keeps its own mode: a code chat shows a small **Code chat**
badge in either view, and a chat started in chat mode opened in code view shows **Plain chat**
and keeps chat behaviour. The toggle is saved in this Shard's state (`GET /state`,
`PUT /view`) and follows across reloads and windows.

Only marked chats get Code Mode's model-facing parts; an unmarked chat sees nothing from it:

- **Prompt** — a short, pi-style coding section (`scope: 'marked'`): coding identity, working
  rules and the delegation policy. The model decides: quick edits and questions it handles
  itself, substantial changes go to the default harness, an owner-named harness ("use Codex
  for this") wins, and with no harness installed or enabled it codes directly.
- **Per-turn notes** — harness availability (default, other ready harnesses, unavailable ones
  with the reason), the git status of the chat folder when it is a repository (branch,
  upstream ahead/behind, up to 20 changed files with line counts), and this chat's running
  delegations and finished ones whose result the model has not read yet. Each note gets an
  equal share of the turn's state budget.
- **Tools** (`scope: 'marked'`, so dispatch elsewhere fails with `chat_mark_required`):
  `git_status` (read-only), `worktree` (create, or clean up merged ones), `delegate`,
  `delegation_status` (read-only) and `delegation_stop`. `delegate`, `worktree` and
  `delegation_stop` are effectful and follow the chat's permission mode; the `delegate` card
  says that once started the harness acts under its own permission rules.

In code view the bar adds small indicators, each opening its widget:

- **Branch** (with ahead/behind) — a popover with the upstream, Push, Switch branch, New
  branch and the repository's worktrees.
- **Changes** (file count, +/−) — the Changes widget: the working-tree diff by file, grouped by
  the delegation that made the changes ("Not from a delegation" for the rest, and a note when a
  file was edited again afterwards), and **Commit all** with a message. There is no per-file
  discard and no hunk staging.
- **Delegations** — this chat's running and recent delegations with status, harness, elapsed
  time, latest progress and Stop.
- **Plan usage** — the busiest plan window any harness reports; the popover lists each
  harness's windows.

Widgets appear in code view whenever the open chat's folder is a git repository. Every owner
action goes through a Shard route that takes a **chat id**, never a path: the server looks up
that chat's folder (`chats.get`) and refuses unknown, hidden and check chats. Switching branch,
creating a branch and committing wait while a delegation runs in that work tree. Indicators
need an open chat; on a new-chat draft the bar shows only the toggle.

## Delegations

`delegate` picks the harness (owner-named, else the default from Code settings), the folder
(the chat folder; a new worktree when asked or when worktrees are on by default; or an existing
worktree of the same repository), claims the folder, snapshots it, starts the adapter and
returns at once with the delegation id. A follow-up to the same harness from the same chat and
folder resumes its session (`newSession: true` starts fresh). On completion the record keeps
the bounded reply, usage, the files the harness reported and the attributed changes; records
live in Shard state (newest 200).

**Wave 2a limitation.** Geode's background-jobs seam is not in this build yet, so a delegation
runs detached from the tool call: there is no job card, no wake run when it finishes and no
review-before-completion gate. The model follows it through the per-turn note and
`delegation_status`; the owner through the Delegations indicator. Chat deletion and a chat Stop
event stop that chat's delegations; Stop in the popover stops one. A delegation running when
Geode or the Shard stops is marked interrupted and never replayed. `server/handoff.ts` is the one
place the jobs seam will take over.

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

**Shards → Code Mode → Settings → Code** is a component section that joins the Settings
Save/Discard flow. Per harness: detected status and version, use for delegations, permission
profile, Codex network access (for its write-in-the-folder sandbox), model, effort and executable
override; the default harness (Automatic, None or a harness); worktrees (by default — off,
location, branch prefix, automatic cleanup of merged worktrees); which indicators show; and plan
usage per harness. `Check again` re-runs detection.

Values live in this Shard's state behind `GET`/`PUT /settings/code` (full validation, field
errors). Geode's settings revision header covers only schema sections and forwards no custom
request headers, so the route carries the same protocol itself: a GET answers with
`x-code-settings-revision`, a PUT with `?base=<revision>` is refused with `409
shard_settings_changed` when the stored values changed since, and a successful PUT signals open
forms (`settings` event). A form with a draft then keeps it and offers Reload instead of
overwriting. `GET /harnesses` reports detection and plan usage (`?refresh=1` re-checks).

## Development and tests

A format-3 Native Shard for server SDK 3.1.0 and `@geode/ui` 2.4.0 (chat marks). No dependency
manifest or lockfile is needed. Use Bun >=1.4.2 and a built Geode checkout:

```sh
GEODE_CHECKOUT=/path/to/geode bun run test
```

`test.ts` runs the Bun suites in `tests/`. Fake `claude`, `codex` and `pi` scripts
(`tests/fakes/`) replay real event streams recorded from tiny live runs (`tests/fixtures/`,
scrubbed) to cover detection, start/resume, progress, bounded results, usage, cancellation of
the process tree, broken-CLI isolation and every billing guard. Git tests use throwaway
repositories and a local bare remote. `tests/delegations.test.ts` and `tests/routes.test.ts`
cover the delegation service, tools, notes and owner routes. `tests/journey.test.ts` starts the
checkout's real server with this repository's committed HEAD as a Native Shard (fake CLIs as
binary overrides) and drives marks, scoped prompt/tools/notes, delegation → attribution →
commit → push, lifecycle stop, settings revisions and the WebKit UI (needs Playwright WebKit;
set `CODE_MODE_SCREENS=<folder>` to keep its screenshots).

`bun scripts/live-smoke.ts [claude] [codex] [pi]` makes one tiny real run per installed harness
on your plans in a throwaway repository (plus one Claude Code resume). It is opt-in and not part
of the suite.

For the standalone gate, run `bun "$GEODE_CHECKOUT/dist/sdk/check.js" .` here; the id `code` is
derived from the checkout name `geode-shard-code`.
