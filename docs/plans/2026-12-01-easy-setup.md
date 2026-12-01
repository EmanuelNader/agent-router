# Plan: easy setup of a coding agent on a VPS

Status: proposed, not implemented. Written 2026-12-01.

## Goal

Getting a coding agent running on a VPS should take one command once the user has a Linux machine they can SSH into. Today it takes many manual steps:

- `oci:up` and `hetzner:up` need a cloud API key plus several IDs and flags, and have never run against a live account.
- The cloud-init worker installs Node and OpenCode only. It does not install Codex, Claude Code, or Agent Router, so `move` to that worker refuses.
- Logging the agent in, keeping it running after disconnect, and reconnecting are left to the user.

Agent Router stays local-first: no hosted service, no stored provider credentials, user-owned machines.

## Commands

### 1. `agent-router setup <user@host> --agent <claude-code|codex-cli|opencode|none>`

Makes any SSH-reachable Linux host ready to run an agent and to receive `move`.

1. Preflight over SSH, changing nothing: Linux, `x86_64` or `aarch64`, free disk, existing Node, `tmux`, passwordless `sudo`.
2. Install into the login user's home (`~/.agent-router`), with no root needed:
   - Node 24 from the official tarball, checked against the SHA-256 values already pinned in `packages/cloud-oci/src/cloud-init.ts`.
   - Agent Router at the local version, copied from the local build over SSH. The npm name `agent-router` belongs to an unrelated package and this repo is private, so it is not installed from npm.
   - The chosen agent at the pinned compatible version.
3. `tmux`: use it if present. Otherwise install it only with passwordless `sudo`, or refuse with the command the user should run.
4. Write `~/.agent-router/host.json` with the installed versions. Rerunning `setup` converges to the same state; a version mismatch is upgraded, not duplicated.
5. Start the agent in a `tmux` session named `agent-router-<workspace>`, so it survives the SSH connection closing.
6. With `--workspace ./project`, run the existing `move` after setup.

### 2. Agent login on the remote

Default: the user logs in once inside the remote session that `connect` opens, using the agent's own login flow. Agent Router never sees the credential.

Optional non-interactive login, sent over the SSH session's stdin and never on a command line or in an Agent Router file:

| Agent | Observed locally | Unverified |
| --- | --- | --- |
| Codex CLI 0.172.0 | `codex login --with-api-key` and `--with-access-token` read from stdin | Whether a login made on another machine can be reused |
| Claude Code 2.1.329 | `claude setup-token` creates a long-lived token (subscription required) | How the remote process should be given that token |
| OpenCode 2.4.2 | `opencode auth login` exists | A non-interactive form |

Each "unverified" item needs a live check before `setup` relies on it.

### 3. `agent-router connect <user@host> [--workspace <name>]`

Runs `ssh -t` and attaches to the agent's `tmux` session. The existing remote-control pairing (`pair`) stays as the alternative for agents that support it.

### 4. `agent-router up --provider <oracle|hetzner>` (after 1–3 work)

Creates the free VM from an existing provider login, waits for SSH, then runs `setup`. It reuses the fail-closed `oci:up` / `hetzner:up` guards, and discovers the compartment, subnet and image instead of asking for IDs. The cloud-init script stays minimal; `setup` is the single install path. Provider sign-up and payment details stay manual.

## Milestones

1. **`setup --agent none` and `connect`.** Verified against the throwaway SSH server (`ephemeral-sshd.ts`) and the Ubuntu 24.04 container, on x64 and ARM64. `move` to a host prepared by `setup` passes.
2. **Agents and login.** Each agent installed at its pinned version, started in `tmux`, and resumed after reconnecting. Live login checks for the unverified rows above.
3. **Quickstart in the README.** From "I have `user@host`" to a running agent in three commands.
4. **`up --provider`.** The first live run is done by the user in a dedicated compartment or project. Local tests and CI never create cloud resources.

## Out of scope

- Provider sign-up, payment details, and anything that costs money.
- A hosted service or a credential proxy.
- Moving running processes; `move` keeps its current guarantees.

## Open questions

1. Login default: log in once inside `connect` (proposed), or require an API key up front for a hands-off setup.
2. Distribution: copy the local build over SSH (proposed), or publish under a scoped npm name.
3. Root: user-space install with optional passwordless `sudo` for `tmux` (proposed), or require root.
4. Which agent to support first in milestone 2.
