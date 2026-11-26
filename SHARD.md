---
format: 3
name: Code Mode
description: Code chats that hand coding to Claude Code, Codex, Antigravity or pi with your own sign-ins, with git status, diffs and worktrees.
version: 0.6.0
---
# Code Mode

Geode's Native Code Mode Shard (`code`) turns a chat into a coding harness that mostly
orchestrates other harnesses. A code chat gets short, pi-style instructions and a focused core
context; coding requests go straight to a coding harness (Claude Code, Codex, Antigravity or pi)
running with your own sign-in, with your message forwarded as written, and Geode relays the result. With no harness installed, Geode
codes directly. Removing the Shard leaves Geode the plain chat agent.

## Code chats and the toggle

On a new chat, a centered **Chat | Code** pill switcher sits directly below the composer to choose
whether the chat starts as an ordinary chat or a code chat. While **Code** is selected, a chat
started from the composer (or a new workspace chat) carries this Shard's mark
(`chatMark: { label: 'Code' }`). The selection is saved in this Shard's state (`GET /state`,
`PUT /view`) and follows across reloads and windows.

The mark is fixed for the chat's lifetime, so the toggle is hidden once a chat exists. An existing
code chat shows a compact **Code** indicator pill and its git/delegation/usage strip above the
composer; an ordinary chat shows nothing from Code Mode and keeps its default UI. The **Code** pill
is a quiet button: it opens Code Mode's Shard popup on **Settings** (`openShardDetail('code', 'settings')`).

Only marked chats get Code Mode's model-facing parts; an unmarked chat sees nothing from it:

- **Prompt** — a short, pi-style coding section (`scope: 'marked'`), harness-first: when a harness is
  available it does the coding. Geode delegates every coding request straight away, forwarding the
  owner's message verbatim (`delegate` without `task`; optional `context` for facts the harness cannot
  see), ends its turn with one short line, then relays the result in a few lines and checks further only when the report
  shows a failure or the owner asks. Geode acts itself for questions, trivial edits and Geode-only
  capabilities; an owner-named harness ("use Codex for this") wins, then the owner's orchestrator
  instructions (passing `harness`, `model` and `effort` as they say); with no harness it codes directly.
- **Per-turn notes** — harness availability (the default and other ready harnesses with their
  version and configured model/effort or "harness default", unavailable ones with the reason, and
  turned-off ones), the owner's **additional orchestrator instructions** when set (a quietly removable
  fragment that reaches code chats only, so edits apply from the next turn of every code chat), the git status of the chat folder when it is a repository (branch,
  upstream ahead/behind, up to 20 changed files with line counts), and this chat's running
  delegations. Core job notes deliver terminal results once for review. Each note gets an
  equal share of the turn's state budget.
- **Tools** (`scope: 'marked'`, so dispatch elsewhere fails with `chat_mark_required`):
  `git_status` (read-only), `worktree` (create, or clean up merged ones), `delegate`,
  `delegation_status` (read-only) and `delegation_stop`. `delegate` takes optional `model` and `effort`:
  each resolves as the argument, else that harness's value in Code settings, else the CLI's own
  default, and values the harness's adapter rejects are refused before anything starts. `delegate`, `worktree` and
  `delegation_stop` are effectful and follow the chat's permission mode; the `delegate` card
  says that once started the harness acts under its own permission rules.

On code chats, the bar above the composer adds small indicators, each opening its widget:

- **Branch** (with ahead/behind) — a popover with the upstream, Push, Switch branch, New
  branch and the repository's worktrees.
- **Changes** (file count, +/−) — the Changes widget: the working-tree diff by file, grouped by
  reported harness writes or changes observed during a delegation ("Not from a delegation" for
  the rest, and a note when a file was edited again afterwards), and **Commit all** with a message. There is no per-file
  discard and no hunk staging.
- **Delegations** — this chat's running and recent delegations with status, harness, elapsed
  time, latest progress and Stop.
- **Plan usage** — the busiest plan window any harness reports; the popover lists each
  harness's windows.

Widgets appear on code chats whenever the open chat's folder is a git repository. Every owner
action goes through a Shard route that takes a **chat id**, never a path: the server looks up
that chat's folder (`chats.get`) and refuses unknown, hidden and check chats. Switching branch,
creating a branch and committing wait while a delegation runs in that work tree. Indicators
need an open code chat; on a new-chat draft only the centered Chat / Code switcher appears below the composer.

## Delegations

`delegate` picks the harness (owner-named, else the default from Code settings), the folder
(the chat folder; a new worktree when asked or when worktrees are on by default; or an existing
worktree of the same repository), claims the folder, snapshots it, starts the adapter and
returns at once with the delegation id. A follow-up to the same harness from the same chat and
folder resumes its session (`newSession: true` starts fresh). On completion the record keeps
the bounded reply, usage, the files the harness reported and the attributed changes; records
live in Shard state (newest 200).

Every delegation is a **Geode background job**. The tool starts the job while its invocation is
live and returns its id immediately. The run waits for running jobs and the model reviews each
bounded result note before finishing. Completion also wakes an idle chat under its captured
authority. Code Mode's job card shows the harness, progress, elapsed time, files and token usage;
other Shards keep their own job cards. Expand a card for the result, folder, session and usage.

Owner Stop on the job card, chat Stop, deletion and Shard withdrawal reach the job cancel handler
and stop the CLI's whole process tree. The model's `delegation_stop` and the Delegations popover
stop the same process; their job result records that stop. Changes already made remain in place.
On restart, Code Mode reconciles its ledger with core jobs before the first admitted route, tool
or context call (the jobs API becomes available after activation), marks unknown outcomes interrupted,
restores saved sessions for explicit follow-ups, releases collision reservations and never replays work.

Terminal ledger values fit the 64 KiB state limit by serialized UTF-8 bytes. If detailed persistence
fails, a compact terminal record is written and the failure is logged and included in the result.
The complete model-facing description is at most 8,000 characters. Job data stays within 16 KiB
and includes `harness`, `model`, `effort`, `sessionId` when available, `folder`, optional `worktree`,
`status`, `usage: { input, output, cached?, costUsd? }`, optional `rateLimits`, `filesTouched` and
`durationMs`; long file lists and exceptional metadata are shortened. Progress data stays below
4 KiB. These bounds limit stored/displayed results, not the harness's work or plan consumption.

## Harnesses

Adapters are tried in the order Claude Code, Codex, Antigravity, pi. Each one is detected
independently: it is usable when the executable is found, its version is readable and it is signed
in. Any sign-in the CLI accepts works (a plan, OAuth or an API key). A missing or broken CLI
disables only its own adapter.

| Harness | Command | Session follow-ups | Permission profiles (first is the default) |
|---|---|---|---|
| Claude Code | `claude -p --output-format stream-json --verbose`, prompt on stdin | `--session-id` on start, `--resume <id>` | `bypassPermissions`, `acceptEdits`, `plan` |
| Codex | `codex exec --json … -`, prompt on stdin | `codex exec resume --json … <thread> -` | `full` (no sandbox, no approvals), `workspace-write` (with a network toggle), `read-only` |
| Antigravity | `agy --output-format stream-json --disable-slash-commands --print=<prompt>` (prompt as an argument; briefs over 30,000 characters are refused) | `--resume <id>` | `dangerously-skip-permissions` (full access), `accept-edits` (`--mode accept-edits`), `plan` (`--mode plan`) |
| pi | `pi -p --mode json`, prompt on stdin, with the owner's configured providers | `--session <id>` | `unrestricted`, `read-only` (`read,grep,find,ls` tools only) |

Detection reads `claude auth status --json`, `codex login status`, `agy models` (whose model ids
the Settings page offers) and `pi --list-models` (pi lists only models whose provider has
credentials).

The defaults are full permissions, the usual developer setup: the harness edits files and runs
commands in the delegation folder without asking. Tighter profiles never wait for an answer:
Claude Code runs them with `--permission-prompts none` and Codex with `approval_policy="never"`,
so anything a profile does not allow is denied rather than prompted. Harness approval prompts
are not bridged into Geode. A delegation call itself goes through the chat's Geode permission
mode like any tool; once started, the harness acts under its own rules.

Model and effort can be set per harness (Claude Code `--model`/`--effort`, Codex `-m` and
`model_reasoning_effort`, Antigravity `--model`/`--effort`, pi `--model`/`--thinking`; pi also
accepts `provider/model` ids); empty keeps the CLI's own default, and a delegation can override
both. A binary path override replaces the PATH lookup.

Children inherit the owner's environment, API-key variables included; only an enclosing Claude
Code session's markers are removed for Claude Code. Claude Code runs start clean
(`--safe-mode --strict-mcp-config --mcp-config '{"mcpServers":{}}' --no-chrome
--disable-slash-commands`): no personal MCP servers or claude.ai connectors, Chrome, skills or
commands. Codex passes `--ignore-rules` so execpolicy rule files do not change how a delegation
runs. pi runs with `--offline --no-approve --no-extensions --no-skills --no-prompt-templates
--no-themes` so a headless run never waits for extension interaction; its sessions persist in a
private temporary directory keyed by the owner home and delegation folder.

Each run reports one-line progress, the files the harness says it wrote, token usage (and the
API-equivalent cost that Claude Code and pi report; this is an estimate, not a charge) and a
bounded final reply. Stop kills the harness's whole process tree, including shells and servers it
started; a finished run also reaps anything left in its process group.

Plan usage comes from each harness's own reports: Claude Code's `rate_limit_event`
(five-hour and seven-day utilisation, including whether a window is in overage), and Codex's
`account/rateLimits/read` through `codex app-server`. They are recorded and shown, never used to
stop a run; the `stopped` status appears only on records from older versions. Stop also cancels
the post-run usage collection and its process tree. Antigravity and pi report no plan windows.

## Git

In code chats whose folder is a git repository, Code Mode reads branch, upstream ahead/behind
and changed files with line counts, shows the working-tree diff by exact filename (including
wildcard characters), lists worktrees,
switches or creates branches, commits all changes with a message and pushes (setting the
upstream on first push, never forcing, and naming only the current branch in an explicit refspec). It has no per-file discard and no hunk staging.

Delegations work in the chat's folder by default. A worktree and branch are created on request
under the configured location (default: `<repo>-worktrees/<name>` beside the repository) with
the configured branch prefix (default `geode/`). Cleanup removes Code Mode worktrees whose
branch is merged into the main worktree's branch and that have no uncommitted changes, plus
worktrees whose folder is gone; dirty, locked, unmerged and actively delegated worktrees are kept.
Manual and automatic cleanup reserve candidates against concurrent delegation starts.

Only one delegation runs in a working tree at a time. A second delegation into the same tree is
refused with a message naming the running one and suggesting a worktree; it is never queued.
Content fingerprints before and after the run identify changed files, while harness write events
provide attribution evidence only after a successful tool result; failed or unfinished requests
do not count as harness writes. Reported writes are labelled as reported by the harness. Other
changes are labelled "Observed during run": the owner may have made them. HEAD movement is also
an observation, not proof that the harness committed. Files unchanged during a delegation stay
unattributed, and later edits to a recorded file are marked as changed since.

## Settings

**Shards → Code Mode → Settings** (also one click from a code chat's **Code** pill) shows the
Shard's `code` component section inside the Shard popup and joins its Save/Discard flow:

- **Harnesses** — a two-pane card: a rail lists Claude Code, Codex, Antigravity and pi with a
  status dot and state (`Ready · <version>`, `Off`, `Not signed in`, `Not installed`); the
  selected harness's pane shows its version and sign-in, an enable switch (only while it is
  usable; otherwise a notice says what is needed), **Preferred model** (`Harness default`, the
  models `agy models` lists plus `Custom model ID…`, or a free model id), **Effort**,
  **Permissions** (plus Codex's sandbox network switch for `workspace-write`), **Executable**
  override and that harness's plan usage meters when reported. `Check again` re-runs detection.
  The rail is a keyboard tab list and stacks above the pane in a narrow popup.
- **Orchestrator** — the default harness (Automatic: the first enabled, ready harness in order;
  None — Geode codes directly; or an enabled harness) and **Additional instructions** (up to
  8,000 characters) that guide which harness, model and effort Geode picks.
- **Worktrees** — by default (off), location, branch prefix, automatic cleanup of merged worktrees.
- **Composer indicators** — which indicators show in code chats.

Values live in this Shard's state behind `GET`/`PUT /settings/code` (full validation with exact
keys, field errors). Geode's settings revision header covers only schema sections and forwards no custom
request headers, so the route carries the same protocol itself: a GET answers with
`x-code-settings-revision`, a PUT with `?base=<revision>` is refused with `409
shard_settings_changed` when the stored values changed since. Revision comparison and persistence
are serialized. A successful PUT signals open forms (`settings` event). A form with a draft then keeps it and offers Reload instead of
overwriting. `GET /harnesses` reports detection and plan usage (`?refresh=1` re-checks).

## Development and tests

A format-3 Native Shard for server SDK 3.3.0 and `@geode/ui` 2.4.0 (chat marks and background jobs). No dependency
manifest or lockfile is needed. Use Bun >=1.4.2 and a built Geode checkout:

```sh
GEODE_CHECKOUT=/path/to/geode bun run test
```

`test.ts` runs the Bun suites in `tests/`. Fake `claude`, `codex`, `agy` and `pi` scripts
(`tests/fakes/`) replay real event streams recorded from tiny live runs (`tests/fixtures/`,
scrubbed) to cover detection and sign-in states, start/resume, progress, bounded results, usage,
option validation, cancellation of the process tree and broken-CLI isolation. Git tests use throwaway
repositories and a local bare remote. `tests/delegations.test.ts` and `tests/routes.test.ts`
cover the delegation service, tools, notes and owner routes. `tests/journey.test.ts` starts the
checkout's real server with this repository's committed HEAD as a Native Shard (fake CLIs as
binary overrides) and drives marks, scoped prompt/tools/notes, delegation → attribution →
commit → push, job review/wake/recovery, Stop, settings revisions and the UI in the checkout's
browser engine, including the Settings popup (set `CODE_MODE_SCREENS=<folder>` to keep its
light/dark, desktop/390 px screenshots).

`bun scripts/live-smoke.ts [claude] [codex] [agy] [pi]` makes one tiny real run per installed
harness with your sign-ins in a throwaway repository (one trivial task per harness). It is opt-in and not part
of the suite.

For the standalone gate, run `bun "$GEODE_CHECKOUT/dist/sdk/check.js" .` here; the id `code` is
derived from the checkout name `geode-shard-code`.
