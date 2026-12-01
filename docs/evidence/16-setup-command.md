# SSH setup and connect

Recorded 2026-12-01 on Ubuntu Linux `x86_64` (Node 24.22.3, `pnpm 12.23.0`, Codex CLI 0.172.0, Claude Code 2.1.329).

| Check | Result | Notes |
| --- | --- | --- |
| `pnpm typecheck` | PASS | `tsc --noEmit` |
| `pnpm vitest run packages/host-ssh packages/cli` | PASS | 18 files passed, 1 skipped; 173 tests passed, 1 skipped. The opt-in setup test was skipped in this run |
| `pnpm vitest run packages/host-ssh/test/setup.test.ts` | PASS | 1 file passed; 9 tests passed |
| `pnpm vitest run packages/cli/test/move.test.ts -t 'move probes the remote home'` | PASS | 1 test passed; exercised managed-router selection and PATH fallback through a fake SSH command recorder |
| `AGENT_ROUTER_LIVE_SETUP=1 pnpm vitest run packages/host-ssh/test/live-setup.test.ts` | PASS | 1 live test passed in 60.70 seconds, using an ephemeral loopback `sshd` and isolated HOME/XDG/Claude config directories. It installed Node, pnpm, Agent Router, and Claude Code; verified versions, `host.json` mode `0600`, and the tmux session; reran setup within the test's 120-second bound; and moved a fixture workspace |
| `pnpm check` | PASS | 863 passed, 3 skipped (57 files passed, 3 skipped) |

The test VM reported `Linux x86_64`; ARM64 was not run. Setup used real Node.js and npm downloads. The live test used no Claude token and performed no model inference.

Not verified: ARM64 setup; Claude OAuth login through `CLAUDE_CODE_OAUTH_TOKEN` in an interactive tmux session with a real token; or setup on a real second machine.
