import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import {
  buildRemoteInstallScript,
  setupHost,
  type RemoteInstallScriptParams,
  type SetupHostOptions,
  type SetupRemoteTransport,
} from '../src/setup.js';

interface RecordedCall {
  command: string[];
  input?: Buffer;
}

class RecordingTransport implements SetupRemoteTransport {
  readonly calls: RecordedCall[] = [];

  constructor(
    readonly unameOutput = 'Linux x86_64',
    readonly home = '/home/setup-user',
    readonly routerVersion = '1.0.0',
    readonly installOutput = 'AGENT_ROUTER_SETUP_OK\n',
    readonly sessionOutput = 'AGENT_ROUTER_SESSION started\n',
  ) {}

  async runRemoteCommand(command: string[], input?: Buffer): Promise<{ stdout: string }> {
    this.calls.push({
      command: [...command],
      ...(input !== undefined ? { input: Buffer.from(input) } : {}),
    });
    if (command[0] === 'uname') return { stdout: `${this.unameOutput}\n` };
    if (command[0] === 'pwd') return { stdout: `${this.home}\n` };
    if (command[0] === 'sh' && input?.toString('utf8').includes('AGENT_ROUTER_SETUP_OK')) {
      return { stdout: this.installOutput };
    }
    if (command[0] === 'sh' && input?.toString('utf8').includes('AGENT_ROUTER_SESSION')) {
      return { stdout: this.sessionOutput };
    }
    if (command.at(-1) === '--version' && command[0]?.endsWith('/bin/agent-router')) {
      return { stdout: `${this.routerVersion}\n` };
    }
    return { stdout: '' };
  }
}

function commandAvailable(command: string, args: string[]): boolean {
  try {
    execFileSync(command, args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

test('setup sends commands in order, keeps the token on write-secret stdin, and omits it from output', async () => {
  const transport = new RecordingTransport();
  const token = 'test-oauth-token-that-must-not-leak';
  const archive = Buffer.from('router-tarball-fixture');
  const result = await setupHost(
    {
      target: 'ubuntu@vps.example',
      agent: 'claude-code',
      claudeToken: token,
    },
    { transport, routerArchive: archive },
  );
  const remoteDir = '/home/setup-user/.agent-router';
  const routerTmp = `${remoteDir}/router.tmp`;

  expect(transport.calls.map(call => call.command)).toEqual([
    ['uname', '-sm'],
    ['pwd'],
    ['sh', '-s'],
    ['rm', '-rf', routerTmp],
    ['mkdir', '-p', routerTmp],
    ['tar', '-xzf', '-', '-C', routerTmp],
    ['sh', '-s'],
    [`${remoteDir}/bin/agent-router`, '--version'],
    [`${remoteDir}/bin/write-secret`, 'claude-oauth-token'],
    ['sh', '-s'],
    ['sh', '-s'],
  ]);
  expect(transport.calls[5]?.input).toEqual(archive);
  const tokenCall = transport.calls[8]!;
  expect(tokenCall.input?.toString('utf8')).toBe(token);
  expect(transport.calls.filter(call => call.input?.includes(Buffer.from(token)))).toEqual([tokenCall]);
  expect(transport.calls.map(call => call.command.join(' ')).join('\n')).not.toContain(token);
  expect(JSON.stringify(result)).not.toContain(token);
  expect(result).toMatchObject({
    target: 'ubuntu@vps.example',
    remoteDir,
    remoteWorkspace: '/home/setup-user/workspace',
    routerVersion: '1.0.0',
    agent: { kind: 'claude-code', version: '2.1.329' },
    session: 'agent-router-claude-code',
    tokenInstalled: true,
    sessionState: 'started',
    connect: 'agent-router connect ubuntu@vps.example',
  });
  expect(transport.calls[2]?.input?.toString('utf8')).toContain('set -eu');
  expect(transport.calls[9]?.input?.toString('utf8')).toContain('"schema":1');
}, 20_000);

test('shell-quotes IPv6 targets and identity paths in the printed connect command', async () => {
  const result = await setupHost(
    { target: 'user@[::1]', identityFile: "/tmp/O'Brien identity" },
    { transport: new RecordingTransport(), routerArchive: Buffer.from('archive') },
  );
  expect(result.connect).toBe("agent-router connect 'user@[::1]' --identity-file '/tmp/O'\\''Brien identity'");
});

test.each([
  { options: { agent: 'none' as const }, name: 'agent none' },
  { options: { agent: 'claude-code' as const, noStart: true }, name: '--no-start' },
])('reports not-started when setup uses $name', async ({ options }) => {
  const transport = new RecordingTransport();
  const result = await setupHost(
    { target: 'ubuntu@vps.example', ...options },
    { transport, routerArchive: Buffer.from('archive') },
  );
  expect(result.sessionState).toBe('not-started');
  expect(transport.calls.some(call => call.input?.toString('utf8').includes('AGENT_ROUTER_SESSION'))).toBe(false);
});

test('reports an existing session without killing it unless restart is requested', async () => {
  const runningTransport = new RecordingTransport(
    'Linux x86_64',
    '/home/setup-user',
    '1.0.0',
    'AGENT_ROUTER_SETUP_OK\n',
    'AGENT_ROUTER_SESSION already-running\n',
  );
  const running = await setupHost(
    { target: 'ubuntu@vps.example', agent: 'claude-code' },
    { transport: runningTransport, routerArchive: Buffer.from('archive') },
  );
  expect(running.sessionState).toBe('already-running');
  const keepRunningScript = runningTransport.calls.at(-1)?.input?.toString('utf8') ?? '';
  expect(keepRunningScript).toContain('AGENT_ROUTER_SESSION already-running');
  expect(keepRunningScript).not.toContain('kill-session');

  const restartTransport = new RecordingTransport();
  const restarted = await setupHost(
    { target: 'ubuntu@vps.example', agent: 'claude-code', restart: true },
    { transport: restartTransport, routerArchive: Buffer.from('archive') },
  );
  expect(restarted.sessionState).toBe('started');
  const restartScript = restartTransport.calls.at(-1)?.input?.toString('utf8') ?? '';
  expect(restartScript.indexOf('kill-session')).toBeGreaterThanOrEqual(0);
  expect(restartScript.indexOf('kill-session')).toBeLessThan(restartScript.indexOf('new-session'));
});

test.each([
  { name: 'Claude token', options: { claudeToken: 'fixture-oauth-token' } },
  { name: 'restart', options: { restart: true } },
])('requires Claude Code for $name before making remote calls', async ({ options }) => {
  const transport = new RecordingTransport();
  await expect(
    setupHost(
      { target: 'ubuntu@vps.example', ...options },
      { transport, routerArchive: Buffer.from('archive') },
    ),
  ).rejects.toThrow('--claude-token-file and --restart require --agent claude-code');
  expect(transport.calls).toEqual([]);
});

test.each(['Darwin arm64', 'Linux riscv64'])(
  'rejects unsupported host %s before any changes',
  async unameOutput => {
    const transport = new RecordingTransport(unameOutput);
    await expect(
      setupHost({ target: 'ubuntu@vps.example' }, { transport, routerArchive: Buffer.from('archive') }),
    ).rejects.toMatchObject({ code: 'SETUP_UNSUPPORTED_HOST' });
    expect(transport.calls.map(call => call.command)).toEqual([['uname', '-sm']]);
  },
);

test('parses a handled install failure from the script last line', async () => {
  const transport = new RecordingTransport(
    'Linux x86_64',
    '/home/setup-user',
    '1.0.0',
    'noise from package manager\nAGENT_ROUTER_SETUP_FAIL SETUP_TMUX_MISSING install tmux with sudo apt-get install -y tmux\n',
  );
  await expect(
    setupHost({ target: 'ubuntu@vps.example' }, { transport, routerArchive: Buffer.from('archive') }),
  ).rejects.toMatchObject({
    code: 'SETUP_TMUX_MISSING',
    message: expect.stringContaining('install tmux with sudo apt-get install -y tmux'),
  });
});

test('rejects a remote Agent Router version mismatch', async () => {
  const transport = new RecordingTransport('Linux x86_64', '/home/setup-user', '9.9.9');
  await expect(
    setupHost({ target: 'ubuntu@vps.example' }, { transport, routerArchive: Buffer.from('archive') }),
  ).rejects.toMatchObject({ code: 'SETUP_ROUTER_VERSION_MISMATCH' });
});

test.each([
  ['/home/setup-user/agent-router', '/home/setup-user/agent-router/workspace'],
  ['/home/setup-user/agent-router/workspace', '/home/setup-user/agent-router'],
  ['/home/setup-user/agent-router', '/home/setup-user/agent-router'],
])('rejects overlapping remote paths %s and %s before mutation', async (remoteDir, remoteWorkspace) => {
  const transport = new RecordingTransport();
  await expect(
    setupHost(
      { target: 'ubuntu@vps.example', remoteDir, remoteWorkspace },
      { transport, routerArchive: Buffer.from('archive') },
    ),
  ).rejects.toMatchObject({ code: 'SETUP_PATH_OVERLAP' });
  expect(transport.calls.map(call => call.command)).toEqual([['uname', '-sm'], ['pwd']]);
});

test.each([
  [{ target: '-oProxyCommand=bad' }, /target/i],
  [{ target: 'ubuntu@vps.example', sessionName: 'bad;name' }, /session/i],
  [{ target: 'ubuntu@vps.example', remoteDir: '/tmp/../escape' }, /remote directory/i],
])('rejects invalid setup input before any remote call', async (options, message) => {
  const transport = new RecordingTransport();
  await expect(
    setupHost(options as SetupHostOptions, { transport, routerArchive: Buffer.from('archive') }),
  ).rejects.toThrow(message);
  expect(transport.calls).toEqual([]);
});

test.runIf(commandAvailable('tmux', ['-V']) && commandAvailable('xz', ['--version']))(
  'installs from a local Node archive without system Node on PATH, creates secure helpers, skips a rerun, and rejects a bad checksum',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'router-setup-script-'));
    tempDirs.push(root);
    const systemBin = join(root, 'system-bin');
    await mkdir(systemBin);
    for (const command of ['tar', 'xz', 'sha256sum', 'curl', 'tmux', 'mkdir', 'chmod', 'rm', 'mv', 'cat', 'mktemp']) {
      const executable = execFileSync('which', [command], { encoding: 'utf8' }).trim();
      await symlink(executable, join(systemBin, command));
    }
    const archiveRoot = join(root, 'node-dist');
    const nodeDir = 'node-v24.18.1-linux-x64';
    const binDir = join(archiveRoot, nodeDir, 'bin');
    await mkdir(binDir, { recursive: true });
    await writeFile(
      join(binDir, 'node'),
      `#!/bin/sh
if [ "\${1-}" = "--version" ]; then printf '%s\\n' 'v24.18.1'; exit 0; fi
exec '${process.execPath}' "$@"
`,
      { mode: 0o700 },
    );
    await chmod(join(binDir, 'node'), 0o700);
    await writeFile(
      join(binDir, 'npm'),
      `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const prefix = args[args.indexOf('--prefix') + 1];
const packageSpec = args.find(arg => arg.startsWith('pnpm@'));
if (!prefix || !packageSpec) process.exit(1);
const pnpmPath = path.join(prefix, 'bin', 'pnpm');
fs.mkdirSync(path.dirname(pnpmPath), { recursive: true });
fs.writeFileSync(pnpmPath, '#!/usr/bin/env node\\nconsole.log(' + JSON.stringify(packageSpec.slice(5)) + ');\\n', { mode: 0o700 });
fs.chmodSync(pnpmPath, 0o700);
`,
      { mode: 0o700 },
    );
    await chmod(join(binDir, 'npm'), 0o700);
    const archivePath = join(archiveRoot, `${nodeDir}.tar.xz`);
    execFileSync('tar', ['-cJf', archivePath, '-C', archiveRoot, nodeDir]);
    const nodeSha256 = createHash('sha256').update(await readFile(archivePath)).digest('hex');
    const remoteDir = join(root, 'remote-agent-router');
    const remoteWorkspace = join(root, 'remote-workspace');
    const baseParams: RemoteInstallScriptParams = {
      remoteDir,
      remoteWorkspace,
      nodeVersion: '24.18.1',
      nodeArch: 'x64',
      nodeSha256,
      nodeBaseUrl: pathToFileURL(archiveRoot).href,
      pnpmVersion: '12.23.0',
      agent: 'none',
      claudeVersion: '2.1.329',
      sessionName: 'agent-router-claude-code',
    };
    const runScript = (params: RemoteInstallScriptParams) =>
      execFileSync('/bin/sh', ['-s'], {
        input: Buffer.from(buildRemoteInstallScript(params)),
        encoding: 'utf8',
        env: { ...process.env, PATH: systemBin },
      });

    expect(runScript(baseParams).trimEnd().split('\n').at(-1)).toBe('AGENT_ROUTER_SETUP_OK');
    for (const helper of ['agent-router', 'write-secret', 'claude-session', 'attach']) {
      expect((await stat(join(remoteDir, 'bin', helper))).mode & 0o777).toBe(0o700);
    }

    const writeSecret = join(remoteDir, 'bin', 'write-secret');
    execFileSync(writeSecret, ['fixture-token'], { input: Buffer.from('secret-content\n') });
    expect(await readFile(join(remoteDir, 'secrets', 'fixture-token'), 'utf8')).toBe('secret-content\n');
    expect((await stat(join(remoteDir, 'secrets', 'fixture-token'))).mode & 0o777).toBe(0o600);
    expect(() =>
      execFileSync(writeSecret, ['empty-token'], {
        input: Buffer.alloc(0),
        stdio: ['pipe', 'ignore', 'ignore'],
      }),
    ).toThrow();
    expect(existsSync(join(remoteDir, 'secrets', 'empty-token'))).toBe(false);

    const badChecksumParams = {
      ...baseParams,
      remoteDir: join(root, 'bad-checksum-root'),
      remoteWorkspace: join(root, 'bad-checksum-workspace'),
      nodeSha256: '0'.repeat(64),
    };
    const checksumOutput = runScript(badChecksumParams);
    expect(checksumOutput.trimEnd().split('\n').at(-1)).toMatch(
      /^AGENT_ROUTER_SETUP_FAIL SETUP_NODE_CHECKSUM /,
    );

    await rm(archivePath);
    expect(runScript(baseParams).trimEnd().split('\n').at(-1)).toBe('AGENT_ROUTER_SETUP_OK');
  },
);
