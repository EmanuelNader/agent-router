import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { CLAUDE_CODE_SETUP_VERSION } from '../../agent-claude-code/src/adapter.js';
import { ROUTER_CLI_VERSION } from '../../cli/src/cli.js';
import { OperationJournal } from '../../cli/src/journal.js';
import { NODE_RUNTIME } from '../../cloud-oci/src/cloud-init.js';
import { isLocalSshdAvailable, startEphemeralSshd, type EphemeralSshd } from '../src/ephemeral-sshd.js';
import { moveWorkspaceToHost } from '../src/move.js';
import { setupHost } from '../src/setup.js';
import { SshCliTransport } from '../src/transport.js';

const liveSetupEnabled = process.env.AGENT_ROUTER_LIVE_SETUP === '1' && isLocalSshdAvailable();
let root: string | undefined;
let sshd: EphemeralSshd | undefined;
let transport: SshCliTransport | undefined;
let sessionName: string | undefined;

afterAll(async () => {
  if (transport && sessionName) {
    await transport
      .runRemoteCommand(['tmux', '-L', 'agent-router', 'kill-session', '-t', sessionName])
      .catch(() => undefined);
  }
  if (sshd) await sshd.close();
  if (root) await rm(root, { recursive: true, force: true });
});

test.skipIf(!liveSetupEnabled)(
  'sets up Claude Code over ephemeral SSH, converges on rerun, and supports move',
  async () => {
    const totalStartedAt = Date.now();
    root = await mkdtemp(join(tmpdir(), 'router-live-setup-'));
    const isolatedHome = join(root, 'claude-home');
    await mkdir(isolatedHome, { recursive: true, mode: 0o700 });
    for (const startupFile of ['.profile', '.bash_profile', '.bashrc']) {
      await writeFile(join(isolatedHome, startupFile), 'PATH=/usr/bin:/bin\nexport PATH\n');
    }
    sshd = await startEphemeralSshd(join(root, 'sshd'), {
      environment: {
        HOME: isolatedHome,
        CLAUDE_CONFIG_DIR: join(isolatedHome, '.claude'),
        XDG_CONFIG_HOME: join(isolatedHome, '.config'),
        XDG_DATA_HOME: join(isolatedHome, '.local', 'share'),
        XDG_CACHE_HOME: join(isolatedHome, '.cache'),
        XDG_STATE_HOME: join(isolatedHome, '.local', 'state'),
        PATH: '/usr/bin:/bin',
      },
    });
    const target = `${sshd.username}@127.0.0.1`;
    const remoteDir = join(root, 'remote', 'agent-router');
    const remoteWorkspace = join(root, 'remote', 'workspace');
    sessionName = `agent-router-setup-${process.pid}-${Date.now()}`;
    const setupOptions = {
      target,
      agent: 'claude-code' as const,
      remoteDir,
      remoteWorkspace,
      sessionName,
      port: sshd.port,
      identityFile: sshd.clientPrivateKeyPath,
      knownHostsFile: sshd.knownHostsPath,
    };
    transport = new SshCliTransport({
      target,
      remoteSpoolDirectory: join(remoteDir, 'spool'),
      port: sshd.port,
      identityFile: sshd.clientPrivateKeyPath,
      knownHostsFile: sshd.knownHostsPath,
      timeoutMs: 15 * 60_000,
    });
    expect((await transport.runRemoteCommand(['printenv', 'HOME'])).stdout.trim()).toBe(isolatedHome);
    expect((await transport.runRemoteCommand(['printenv', 'PATH'])).stdout.trim()).toBe('/usr/bin:/bin');
    await expect(transport.runRemoteCommand(['command', '-v', 'node'])).rejects.toThrow();

    const firstSetup = await setupHost(setupOptions);
    expect(firstSetup.sessionState).toBe('started');
    expect(firstSetup.routerVersion).toBe(ROUTER_CLI_VERSION);
    expect((await transport.runRemoteCommand([`${remoteDir}/bin/agent-router`, '--version'])).stdout.trim()).toBe(
      ROUTER_CLI_VERSION,
    );
    expect((await transport.runRemoteCommand([`${remoteDir}/node/bin/node`, '--version'])).stdout.trim()).toBe(
      `v${NODE_RUNTIME.version}`,
    );
    expect(
      (await transport.runRemoteCommand([`${remoteDir}/claude/bin/claude`, '--version'])).stdout
        .trim()
        .startsWith(CLAUDE_CODE_SETUP_VERSION),
    ).toBe(true);
    await transport.runRemoteCommand(['tmux', '-L', 'agent-router', 'has-session', '-t', sessionName]);
    expect(
      JSON.parse((await transport.runRemoteCommand(['cat', `${remoteDir}/host.json`])).stdout),
    ).toMatchObject({
      schema: 1,
      routerVersion: ROUTER_CLI_VERSION,
      nodeVersion: NODE_RUNTIME.version,
      agent: { kind: 'claude-code', version: CLAUDE_CODE_SETUP_VERSION },
      workspace: remoteWorkspace,
      session: sessionName,
    });
    expect((await transport.runRemoteCommand(['stat', '-c', '%a', `${remoteDir}/host.json`])).stdout.trim()).toBe('600');

    const rerunStartedAt = Date.now();
    const rerun = await setupHost(setupOptions);
    const rerunDurationMs = Date.now() - rerunStartedAt;
    expect(rerun.sessionState).toBe('already-running');
    expect(rerunDurationMs).toBeLessThan(120_000);
    const sessions = (await transport.runRemoteCommand(['tmux', '-L', 'agent-router', 'list-sessions'])).stdout
      .trim()
      .split(/\r?\n/)
      .filter(line => line.includes(sessionName!));
    expect(sessions).toHaveLength(1);

    const sourceWorkspace = join(root, 'fixture-workspace');
    const movedWorkspace = join(root, 'remote', 'moved-fixture');
    await mkdir(sourceWorkspace, { recursive: true });
    await writeFile(join(sourceWorkspace, 'fixture.txt'), 'setup move fixture\n');
    const moved = await moveWorkspaceToHost({
      workspaceKey: 'setup-live-fixture',
      journal: new OperationJournal(join(root, 'journal')),
      encryptionKey: randomBytes(32),
      sourceWorkspace,
      agent: { kind: 'none' },
      transport,
      routerVersion: ROUTER_CLI_VERSION,
      remoteRouter: `${remoteDir}/bin/agent-router`,
      remoteWorkspace: movedWorkspace,
      remoteSpool: join(remoteDir, 'spool'),
    });
    expect(moved.remoteWorkspace).toBe(movedWorkspace);
    expect(await readFile(join(movedWorkspace, 'fixture.txt'), 'utf8')).toBe('setup move fixture\n');
  },
  15 * 60_000,
);
