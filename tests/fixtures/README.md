# Recorded harness streams

Real event streams recorded on 2026-10-24 from tiny live runs in throwaway git repositories
("create hello.txt containing hi", then one resumed follow-up), used by the fake CLIs in
`tests/fakes/`. Identifiers are scrubbed: the run folder is `{{cwd}}`, the session/thread id
is `{{session}}`, message/request/tool ids are replaced, and owner paths/accounts are generic.

| File | Source command |
|---|---|
| `claude/start.jsonl` | `claude -p --output-format stream-json --verbose --permission-mode bypassPermissions --model sonnet --effort low` (2.1.310; hook events and the long tool/plugin lists trimmed) |
| `claude/resume.jsonl` | the same with `--resume <session>` |
| `stream_event` lines in both | not recorded: added on 2026-11-28 in the CLI's `--include-partial-messages` shape (`message_start` with the assistant event's usage and `output_tokens: 1`, then `message_delta` with that message's final usage, derived from the result's per-run `usage` and its last-message `iterations` entry); content-block events are omitted. The fake drops them unless the flag is passed. The resume result's `modelUsage` and `total_cost_usd` are start + resume (session-wide), its `usage` is per run |
| `claude/auth-status.json` | `claude auth status --json` on a plan login |
| `codex/start.jsonl` | `codex exec --json --dangerously-bypass-approvals-and-sandbox -m gpt-6-luna` (0.164.0) |
| `codex/resume.jsonl` | `codex exec resume --json … <thread> -` with a `file_change` item |
| `codex/app-server.jsonl` | `codex app-server` replies to `initialize`, `account/read`, `account/rateLimits/read` |
| `agy/start.jsonl` | `agy --output-format stream-json --disable-slash-commands --dangerously-skip-permissions --print=<prompt>` (1.5.16, recorded 2026-11-26 in an empty folder; the prompt is an argument, not stdin; the probe prompt was "create hello.txt containing hi, then reply ok") |
| `agy/resume.jsonl` | the same with `--mode accept-edits --effort low --resume <conversation>` and a "reply ok" prompt; its `result.usage` covers the whole conversation |
| `pi/start.jsonl` | `pi -p --mode json --provider openai-codex --model gpt-5.6-luna --thinking low` (0.85.1; `agent_end` transcript shortened) |
| `pi/resume.jsonl` | the same with `--session <id>` and an `edit` tool call |

Observed status texts: `codex login status` writes `Logged in using ChatGPT`, `API key configured - sk-…`
or `Not logged in` (exit 1) to stderr; pi 1.6.0 `--list-models` prints
`No models available. Use /login …` (exit 0) without a signed-in provider; `agy models` prints tab-separated `<id> <name>` lines when signed in.
