# Codex CLI 0.172 re-check

Recorded 2026-11-30 on Ubuntu Linux `x86_64` (Node 24.22.3, `pnpm 12.23.0`) with global `codex-cli 0.172.0` and Claude Code `2.1.329` available on `PATH`. No model inference or cloud calls.

| Check | Result | Notes |
| --- | --- | --- |
| `codex --version` | PASS | `codex-cli 0.172.0` |
| `pnpm vitest run packages/agent-codex/test/adapter.test.ts packages/workspace/test/mcp-live.test.ts packages/cli/test/move.test.ts` | PASS | 3 files passed; 13 tests passed, 0 skipped. Includes live app-server rollout export/import and cold resume, MCP loader verification, and both Codex move tests |
| `packages/workspace/test/mcp-live.test.ts` | `MCP_LOADERS_VERIFIED` | The live test asserted the status; Codex and Claude loaded the translated isolated MCP configuration |
| `pnpm check` | PASS | 849 passed, 2 skipped (56 test files passed, 2 skipped); Codex CLI 0.172.0 and Claude Code 2.1.329 were available on `PATH` |

The accepted Codex version line is `0.172.`. The live adapter test exported a settled shell rollout from an isolated `CODEX_HOME`, imported it into a fresh home for a relocated workspace, and resumed the thread; no rollout or thread parsing failure was observed.

Not tested: model-generated turns, long or trace-heavy rollouts, other Codex releases, or `pnpm e2e`.
