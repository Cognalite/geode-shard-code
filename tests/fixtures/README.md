# Recorded harness streams

Real event streams recorded on 2026-10-24 from tiny live runs in throwaway git repositories
("create hello.txt containing hi", then one resumed follow-up), used by the fake CLIs in
`tests/fakes/`. Identifiers are scrubbed: the run folder is `{{cwd}}`, the session/thread id
is `{{session}}`, message/request/tool ids are replaced, and owner paths/accounts are generic.

| File | Source command |
|---|---|
| `claude/start.jsonl` | `claude -p --output-format stream-json --verbose --permission-mode bypassPermissions --model sonnet --effort low` (2.1.310; hook events and the long tool/plugin lists trimmed) |
| `claude/resume.jsonl` | the same with `--resume <session>` |
| `claude/api-key-init.jsonl` | the same with a bogus `ANTHROPIC_API_KEY` set: init reports `apiKeySource: "ANTHROPIC_API_KEY"` |
| `claude/auth-status.json` | `claude auth status --json` on a plan login |
| `codex/start.jsonl` | `codex exec --json --dangerously-bypass-approvals-and-sandbox -m gpt-6-luna` (0.164.0) |
| `codex/resume.jsonl` | `codex exec resume --json … <thread> -` with a `file_change` item |
| `codex/app-server.jsonl` | `codex app-server` replies to `initialize`, `account/read`, `account/rateLimits/read` |
| `pi/start.jsonl` | `pi -p --mode json --provider openai-codex --model gpt-5.6-luna --thinking low` (0.85.1; `agent_end` transcript shortened) |
| `pi/resume.jsonl` | the same with `--session <id>` and an `edit` tool call |

Observed status texts: `codex login status` writes `Logged in using ChatGPT`, `API key configured - sk-…`
or `Not logged in` (exit 1) to stderr; `pi auth check --provider openai-codex --json --no-refresh` prints
`{"status":"ready","provider":"openai-codex","authType":"oauth"}`, `authType: "api_key"` for keys, or
`{"status":"not_ready",…,"reason":"credentials_not_configured"}`.
