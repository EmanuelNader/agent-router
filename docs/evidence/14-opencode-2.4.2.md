# OpenCode 2.4.2 pin

Recorded 2026-11-30 on Ubuntu Linux `x86_64` (Node 24.22.3, `pnpm 12.23.0`). The repository pins `@opencode/cli` 2.4.2. No cloud calls or real model inference; inbox delivery uses a loopback stub model.

| Check | Result | Notes |
| --- | --- | --- |
| `pnpm install --frozen-lockfile` | PASS | `@opencode/cli` 2.4.2 installed from the lockfile |
| `pnpm check` | PASS | 850 passed, 2 skipped (56 test files passed, 2 skipped); ran with Codex CLI 0.171.0 and Claude Code 2.1.329 discoverable on `PATH` |
| `pnpm agent:probe` | PASS | `packageVersion` 2.4.2; authenticated API, HTTP 401 without credentials, ancestor configuration excluded |
| `pnpm agent:roundtrip` | PASS | Settled shell history and workspace state imported into fresh agent state |
| `pnpm agent:acp-roundtrip` | `ACP_VERIFIED` | `agentVersion` 2.4.2; cold load replays imported settled history |
| `pnpm agent:inbox-probe` | `INBOX_READMISSION_OBSERVED` | Three inbox items survived export/import and re-admission |
| `pnpm vitest run packages/cli/test/move.test.ts` | PASS | 10 passed, including the OpenCode move tests |
| `AGENT_ROUTER_SOURCE_OPENCODE=/home/ubuntu/oc-old/2.2.7/node_modules/.bin/opencode pnpm agent:roundtrip` | PASS | 2.2.7 export imported into the pinned 2.4.2 destination |
| `AGENT_ROUTER_SOURCE_OPENCODE=/home/ubuntu/oc-old/2.3.2/node_modules/.bin/opencode pnpm agent:roundtrip` | PASS | 2.3.2 export imported into the pinned 2.4.2 destination |
| Manifest compatibility | PASS | `RESTORABLE_OPENCODE_VERSIONS` includes 2.2.7, 2.3.2 and 2.4.2; manifest tests accept 2.2.7 and 2.3.2 |
| 2.3.2-to-2.4.2 pending inbox transfer | PASS | Cross-version `inbox-delivery.test.ts`: 1 passed; queued and steered text prompts plus a synthetic shell item crossed the checkpoint and were delivered to the stub model |
| Live `/openapi.json` comparison, 2.3.2 vs 2.4.2 | PASS | Both returned OpenAPI 3.1.0. Inbox GET, DELETE and PATCH paths and schemas matched; PATCH requires `delivery: "steer" \| "queue"`. Prompt and synthetic POST request schemas matched, with required `text` and their existing optional fields. No inbox-admission endpoint exists for `compaction` or `move`; `/compact` and `/move` are direct actions |

Both older exports were observed to import into 2.4.2 before finalizing the manifest set. The 2.2.7 entry was retained, and 2.3.2 was added after its import passed.

Not re-run here: `pnpm e2e` (known blocked because the `ubuntu:24.04` image is unavailable), `pnpm benchmark`, Docker/restic proofs, macOS results from earlier evidence, or live cloud-account checks. No real provider model was called.
