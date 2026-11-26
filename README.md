# Code Mode Shard

A format-3 Geode Native Shard for code chats, Claude Code/Codex/Antigravity/pi delegations (any sign-in each CLI accepts),
and Git changes, branches and worktrees. Delegations are background jobs: the chat waits for
and reviews their results, job cards show progress and usage, and Stop cancels the process tree.
Requires the Geode chat-marks and shard-jobs seams (server SDK 3.1.0 / UI 2.4.0).

See [SHARD.md](SHARD.md) for behaviour, harnesses, permissions, the Settings popup,
Git attribution and development details.

With Bun 1.4.2 and a built Geode checkout:

```sh
export GEODE_CHECKOUT=/path/to/geode
bun run test
bun "$GEODE_CHECKOUT/dist/sdk/check.js" .
```

The suite uses fake CLIs, temporary repositories and the checkout's real server/browser fixture.
Set `CODE_MODE_SCREENS` to retain its light/dark, desktop/390 px screenshots. On the shared Code Mode test host,
use the prescribed heavy-test lock, `GALLIUM_DRIVER=llvmpipe` and a 3 GiB server scope.
`scripts/live-smoke.ts` is opt-in: it performs one tiny real task per selected harness with the
owner's sign-ins and is never part of the test suite.
