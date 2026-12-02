# Oracle `init`, `connect`, `status`, and `down`

Milestone 2 is implemented and covered with injected readers, gateways, CLI runners, and SSH setup dependencies. Unit tests do not invoke the real OCI CLI or OCI SDK network and do not create or modify cloud resources.

The fake-based suite covers resource ordering and ownership tags, exact A1 quota statements, public TCP/22 networking, the locked-down SSH cloud-init payload, local key and state-file permissions, browser-session command construction, durable create/retry-token recovery, capacity fallback between fitting availability domains, readiness and setup, local-only status, and reverse-order teardown. The budget alert is not deleted independently; deleting its budget removes the alert and clears both saved state entries.

Verification on Node 24.22.3 and pnpm 12.23.0: `pnpm typecheck` passed; `pnpm vitest run packages/cloud-oci packages/cli packages/host-ssh` passed with 233 tests and 2 skipped across 25 files; `pnpm check` passed with 920 tests and 3 skipped across 61 files.

The quota fix follows Oracle's [Compute quota documentation](https://docs.oracle.com/en-us/iaas/Content/Quotas/Concepts/resourcequotas_topic-Compute_Quotas.htm): `standard-a1-memory-count` belongs to `compute-memory`. The A1 memory cap is accepted only in that family, and positive unknown compute-memory limits fail closed.

## Not verified against a real Oracle account

- Session-token authentication for every SDK call, including quota and budget creation.
- Whether a free account can create budgets and quotas.
- Real quota/budget propagation delay.
- Reuse of the name of a deleted compartment.
- The compartment becoming ACTIVE and usable in quota statements within the wait time.
- Whether Oracle Ubuntu 24.04's default iptables rules allow port 22.
- Cloud-init `ssh_keys` host-key behavior on Oracle's Ubuntu 24.04 image.
- `cloud-init status --wait` behavior on Oracle's Ubuntu 24.04 image.
- OCPU-hours already used earlier in the month and whether the account has been upgraded to Pay As You Go are not read. On a Pay As You Go account, a VM that ran earlier in the month could still incur charges; Oracle's terms state that a non-upgraded Always Free account cannot be charged.
- Actual A1 capacity in a user's home region.
- A real Claude token in an interactive tmux session.
