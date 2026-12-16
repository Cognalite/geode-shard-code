---
format: 3
name: Code Mode
description: Direct coding workspace for Claude Code, Codex, and Antigravity with separated projects and threads, Git diffs, worktrees, and cross-CLI delegation.
version: 2.0.0
category: Development
capabilities:
  - Multi-CLI Workspace
  - Git & Worktrees
  - Cross-CLI Delegation
  - Scheduled Automations
examples:
  - Refactor the auth middleware into an isolated worktree and run the test suite
  - Inspect our uncommitted diff, split it into clean commits, and summarize the changes
  - Delegate a security review of the API routes to Codex while keeping this thread moving
images:
  - path: assets/preview-workspace.png
    alt: Code Mode workspace with unified CLI, model, effort and permissions picker
    caption: Workspace & unified picker
  - path: assets/preview-git.png
    alt: Active coding thread with cross-CLI delegation, inline approval, and Git diff panel
    caption: Git diffs & delegation
---
# Code Mode

Geode's Native Code Mode Shard (`code`) adds a dedicated **Code** workspace mode alongside **Chat**,
driving your installed coding CLIs directly over their official interactive protocols:

- **Claude Code** (`claude` via `@anthropic-ai/claude-agent-sdk`)
- **Codex** (`codex` via `codex app-server`)
- **Antigravity** (`agy >= 1.5.5` via `agy acp`)

## Chat | Code Split

- **Chat Mode** remains Geode's calm, general-purpose chat workspace powered by Geode's own agent loop.
- **Code Mode** provides a separated **New thread**, **Projects**, **Recents**, and **Settled** sidebar,
  live streaming timelines, inline approvals and structured user questions, mid-turn steering and editable
  message queues, a dedicated **Git** tab inside Geode's `WorkspacePanel`, managed worktrees, and
  cross-CLI delegation through a per-thread loopback `geode-code` MCP server.
- Existing v0.7.1 `code`-marked chats remain readable as ordinary Chat Mode history.

## Settings

Configure defaults, coding CLIs, and git worktrees inside the Shard detail popup under **Shards → Code Mode**:

- **General:** Default CLI selection and Geode Connectors MCP server forwarding.
- **CLIs:** Live readiness status, per-CLI enable switches, default models/efforts/permissions, model catalog visibility and custom model IDs, executable/environment/argument overrides, and plan usage meters.
- **Git & Worktrees:** Default worktree location (with folder picker), branch prefix, and automatic clean worktree cleanup.

## Development & Tests

Requires Bun >= 1.4.2 and a built Geode checkout (`GEODE_CHECKOUT=/path/to/Geode/geode`):

```sh
GEODE_CHECKOUT=/path/to/Geode/geode bun run test
```
