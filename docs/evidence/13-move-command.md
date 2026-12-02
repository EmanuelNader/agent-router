# `agent-router move`

Recorded 2026-11-22 on Ubuntu Linux `x86_64` (Node 24, `pnpm 12.21.0`). The remote host is the repository's throwaway loopback `sshd`; the "remote" Agent Router is the same CLI run from source. No cloud calls and no model inference.

| Check | Result | Where |
| --- | --- | --- |
| Workspace restored on the remote side by the remote Agent Router over SSH | PASS | `packages/cli/test/move.test.ts` |
| Key delivered on stdin; no file on either side other than the key file contains it; absent from the remote command vector | PASS | `packages/cli/test/move.test.ts`, `packages/host-ssh/test/move.test.ts` |
| Uploaded checkpoint removed from the remote spool after success | PASS | `packages/cli/test/move.test.ts` |
| Claude Code history relocated and rewritten for the remote path | PASS | `packages/cli/test/move.test.ts` |
| Codex CLI 0.171.0 history: a settled shell turn recorded by the installed Codex is moved, then the installed Codex resumes the thread from the target `CODEX_HOME` with the remote path as `cwd` and the turn intact (added 2026-11-23) | PASS | `packages/cli/test/move.test.ts` |
| OpenCode 2.3.2 history: a settled shell turn is exported from a running source server and imported by the remote Agent Router into a second running server; messages are identical and the session directory is the remote path (added 2026-11-23) | PASS | `packages/cli/test/move.test.ts` |
| Missing remote Agent Router, version mismatch, or existing remote workspace refuses before capture; no blocking journal entry | PASS | both test files |
| Failure or unverifiable manifest after the remote restore starts records `NEEDS_RECONCILE`; source kept even with `--remove-source` | PASS | `packages/host-ssh/test/move.test.ts` |
| `--remove-source` removes the source after a verified remote restore | PASS | `packages/cli/test/move.test.ts` |
| `--stop-source-pid`: the source OpenCode 2.3.2 server is exported, then stopped with SIGTERM before the workspace is read; it is gone after the move and the history is on the remote server (added 2026-11-23) | PASS | `packages/cli/test/move.test.ts` |
| `--stop-source-pid` leaves the process running when the remote pre-flight check fails, and refuses a PID that is not running before anything else (added 2026-11-23) | PASS | `packages/cli/test/move.test.ts` |
| A process that ignores SIGTERM fails the stop after the timeout and is not killed; the CLI's own PID, its parent and PID 1 are refused (added 2026-11-23) | PASS | `packages/host-ssh/test/stop-process.test.ts` |
| The process is identified by PID and start time before the remote checks (Linux: `/proc/<pid>/stat` ticks since boot; elsewhere `ps`, not run here); a PID with another start time is not signalled, and an exited process its parent has not reaped counts as stopped (added 2026-11-23) | PASS | `packages/host-ssh/test/stop-process.test.ts` |
| `--stop-source-pid` stops a running Codex CLI 0.171.0 `app-server` that holds a thread with one shell turn; the process is gone and the installed Codex resumes the thread at the remote path (added 2026-11-23; skipped without a supported Codex CLI, as in CI) | PASS | `packages/cli/test/move.test.ts` |
| `--stop-source-pid` stops a running Claude Code 2.1.329 process (`claude mcp serve`, no credentials) with SIGTERM; planted history arrives rewritten for the remote path (added 2026-11-23; skipped without Claude Code, as in CI) | PASS | `packages/cli/test/move.test.ts` |
| Remote arguments containing shell syntax refused | PASS | `packages/host-ssh/test/move.test.ts` |
| Without `--remote-router`, the CLI probes the remote home, selects its executable `~/.agent-router/bin/agent-router`, and falls back to `agent-router` on `PATH` otherwise | PASS | `packages/cli/test/move.test.ts` (fake SSH command recorder) |

`pnpm check` on 2026-12-01 (Node 24.22.3, pnpm 12.23.0, Codex CLI 0.172.0 and Claude Code 2.1.329 on `PATH`): 911 passed, 3 skipped (61 test files passed, 3 skipped). The live Codex and Claude Code tests ran in this environment; they skip in CI when those CLIs are absent.

## Not established

- A real second machine, a different architecture, or a remote install from `dist/`. Only loopback SSH was exercised.
- Codex and OpenCode history with model turns. The fixtures are shell turns, which need no credentials or inference. Both agent states were isolated and on the same machine.
- For OpenCode, the source server must be running during `move` and an OpenCode server must already be running on the remote host; `move` starts neither.
- Stopping anything other than one process. `--stop-source-pid <pid>` sends SIGTERM to that PID only and waits up to 30 seconds. It does not stop child processes, a process group, a service manager unit that would restart the agent, or an agent on another machine, and it cannot tell whether the PID belongs to an agent. Off Linux the start time comes from `ps` with one-second resolution and was not exercised. Without the flag the operator must still stop the agent first.
- Stopping an interactive Codex CLI or Claude Code session, or one in the middle of a model turn. The Codex process stopped was an `app-server` with a settled shell turn. The Claude Code process was `claude mcp serve` started without credentials, which writes no session history; its history was a planted fixture. So whether Claude Code flushes an active session's history on SIGTERM was not observed. On this machine the npm `codex` command replaces itself with the native binary, so one PID covered it; an install where a launcher stays as the parent was not run.
- Restarting the source agent. After a failure that follows the stop, the error says the agent was stopped; `move` does not restart it. The source workspace is untouched.
- Running processes, sockets, and in-flight side effects are not moved. Text-only pending OpenCode inbox items are moved ([12-opencode-inbox.md](12-opencode-inbox.md)); any other inbox item blocks the move.
