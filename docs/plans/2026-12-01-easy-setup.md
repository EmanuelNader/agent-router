# Plan: one command from an Oracle account to a running Claude Code agent

Status: milestone 2 implemented against fakes; real Oracle behavior remains unverified. Written 2026-12-01.

## Goal

A developer who has just signed up for Oracle Cloud runs one command and gets Claude Code running on an Always Free VM, which they can reconnect to from the laptop:

```sh
agent-router init          # browser logins, then create, install, start
agent-router connect       # attach to the running agent
agent-router down          # delete everything init created
```

Creating the Oracle account stays manual. It needs identity and card verification, and Oracle's terms forbid automating it.

Today the same result takes a cloud API key, four OCIDs, eight `oci:up` flags, a manual SSH key, and manual installation of Agent Router and the agent. The cloud-init worker installs only OpenCode, and `oci:up` has never run against a live account.

Agent Router stays local-first: no hosted service, and no long-lived cloud credential stored.

## `agent-router init` flow

Every step is idempotent and journaled. Rerunning `init` after a crash resumes from the journal instead of creating duplicates.

1. **Oracle login.** If the `oci` CLI is missing, print the one install command and stop. Otherwise run `oci session authenticate` with a dedicated profile: the user signs in in the browser and gets a session token that expires in at most 60 minutes. The TypeScript SDK reads it through `SessionAuthDetailProvider` (present in `oci-common` 2.148.0). Docs: <https://docs.oracle.com/en-us/iaas/Content/API/SDKDocs/clitoken.htm>.
2. **Read-only checks.** Reuse the existing inspection in `packages/cloud-readiness`: region subscription, availability domains, A1 and E2.1.Micro limits, and current usage. Missing or unknown data stops `init` (AGENTS.md rule).
3. **Guardrails.** In a dedicated compartment `agent-router`, create:
   - a compartment quota that caps compute at the Always Free shape sizes; `oci-guardrails.ts` already requires one;
   - a budget with an alert at or below $5; `evaluateBudgetAlerts` already requires one.
   The user sees the full list and confirms once before anything is created.
4. **Network.** Create one VCN, internet gateway, route table, security list that opens TCP 22 to the internet, and public subnet. SSH is key-only, with root and password access disabled. Every create call carries a retry token.
5. **SSH key.** Generate the client key pair in `~/.agent-router/oracle/ssh/` (0600). Generate the VM's ed25519 host key on the laptop, inject it through cloud-init `ssh_keys`, and pin it in a dedicated `known_hosts` file so there is no trust on first use. Delete the local host private key once the VM has an IP.
6. **VM.** Discover the latest Ubuntu 24.04 `aarch64` image. Launch `VM.Standard.A1.Flex` with 2 OCPUs and 12 GB, trying each availability domain. If all ADs report no A1 capacity, ask the user to retry later; do not fall back to E2.1.Micro (1 GB is too small for Claude Code) or any paid shape.
7. **Install.** Over SSH, install Node 24 (pinned SHA-256 values from `cloud-init.ts`), Agent Router (the local build, copied over SSH; the npm name `agent-router` belongs to an unrelated package), Claude Code at the pinned 2.1 version, and `tmux`. Write `~/.agent-router/host.json` with the versions.
8. **Claude Code login.** Run `claude setup-token` on the laptop, where the browser is. Send the token over SSH stdin to a 0600 file on the VM, and start Claude Code in `tmux` with `CLAUDE_CODE_OAUTH_TOKEN` read from that file, never from a command line. `ANTHROPIC_API_KEY` is an alternative for API-billed users. Docs: <https://code.claude.com/docs/en/authentication>.
9. **Done.** Print `agent-router connect`. Save the VM's address and key paths locally, so `connect`, `move` and `down` need no arguments.

## Other commands

- `agent-router connect`: `ssh -t` into the VM and attach to the agent's `tmux` session.
- `agent-router down`: re-run the Oracle login, then delete the VM, network, budget, quota and compartment, in reverse order, from the journal.
- `agent-router status`: VM state, versions, and remaining Always Free headroom.
- `move` keeps working; a VM created by `init` is a valid `move` target.

## Milestones

1. **`connect`, the install step, and the Claude Code login on any SSH host** (`agent-router setup user@host`). Verified against the throwaway SSH server and the Ubuntu 24.04 container. The token step is checked with a real `claude setup-token` token supplied by the user.
2. **Oracle `init`, `status` and `down`** implemented against SDK fakes. Session-token auth, compartment, quota, budget and network creation, A1 only (try each AD, otherwise ask the user to retry later; no E2.1.Micro fallback because 1 GB is too small for Claude Code), and resuming from the journal after a crash at every step.
3. **First live run by the user** in a fresh Always Free account, with `down` afterwards. Local tests and CI never create cloud resources.
4. **README quickstart:** sign up, `init`, `connect`.

## Out of scope

- Signing up for the cloud account or adding payment details.
- Other providers (Google Cloud, Hetzner) until Oracle works live.
- A hosted service or credential proxy.
- Codex CLI and OpenCode in `init`; they come after Claude Code.

## Unverified

- That `SessionAuthDetailProvider` works with a token from `oci session authenticate` for every call `init` makes, including budget and quota creation.
- That a new Always Free account can create budgets and quotas without upgrading to Pay As You Go.
- That Claude Code 2.1 started in `tmux` picks up `CLAUDE_CODE_OAUTH_TOKEN` for an interactive session, not just `claude -p`.
- How often A1 capacity is available in a new account's home region.
