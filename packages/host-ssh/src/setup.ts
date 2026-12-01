import { execFileSync, spawn } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLAUDE_CODE_SETUP_VERSION } from '../../agent-claude-code/src/adapter.js';
import { NODE_RUNTIME } from '../../cloud-oci/src/cloud-init.js';
import { ROUTER_CLI_VERSION } from '../../cli/src/cli.js';
import { assertRemoteWords } from './move.js';
import {
  buildInteractiveSshArgs,
  SshCliTransport,
  validateRemotePosixDirectory,
  validateSshTarget,
  type SshConnectionOptions,
} from './transport.js';

const SETUP_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_SESSION_NAME = 'agent-router-claude-code';
const REMOTE_PROBE_SPOOL = '/tmp/agent-router-setup-spool';

export interface SetupRemoteTransport {
  runRemoteCommand(command: string[], input?: Buffer): Promise<{ stdout: string }>;
}

export interface SetupHostOptions {
  target: string;
  agent?: 'none' | 'claude-code';
  remoteDir?: string;
  remoteWorkspace?: string;
  sessionName?: string;
  claudeToken?: string;
  noStart?: boolean;
  restart?: boolean;
  port?: number;
  identityFile?: string;
  knownHostsFile?: string;
  nodeBaseUrl?: string;
}

export interface SetupHostDependencies {
  transport?: SetupRemoteTransport;
  routerArchive?: Buffer;
}

export interface SetupHostResult {
  target: string;
  remoteDir: string;
  remoteWorkspace: string;
  routerVersion: string;
  nodeVersion: string;
  agent: { kind: 'claude-code'; version: string } | null;
  session: string;
  sessionState: 'started' | 'already-running' | 'not-started';
  tokenInstalled: boolean;
  connect: string;
}

export interface RemoteInstallScriptParams {
  remoteDir: string;
  remoteWorkspace: string;
  nodeVersion: string;
  nodeArch: 'arm64' | 'x64';
  nodeSha256: string;
  nodeBaseUrl: string;
  pnpmVersion: string;
  agent: 'none' | 'claude-code';
  claudeVersion: string;
  sessionName: string;
}

export class SetupError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'SetupError';
    this.code = code;
  }
}

function validateSessionName(sessionName: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(sessionName)) {
    throw new Error('Invalid session name: expected [A-Za-z0-9_-]+');
  }
  return assertRemoteWords([sessionName])[0]!;
}

function validateToken(token: string): string {
  if (!token || /[\s\0]/.test(token)) {
    throw new Error('Claude Code token must contain one non-empty value without whitespace');
  }
  return token;
}

function validateNodeBaseUrl(value: string): string {
  assertRemoteWords([value]);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('Node base URL must use https://nodejs.org or file://');
  }
  if (
    (parsed.protocol !== 'https:' || parsed.hostname !== 'nodejs.org') &&
    (parsed.protocol !== 'file:' || parsed.hostname !== '')
  ) {
    throw new Error('Node base URL must use https://nodejs.org or file://');
  }
  return value.replace(/\/+$/, '');
}

function validateSemver(value: string, label: string): string {
  if (!/^\d+\.\d+\.\d+$/.test(value)) {
    throw new Error(`${label} must be an exact X.Y.Z version`);
  }
  return assertRemoteWords([value])[0]!;
}

function validateInstallParams(params: RemoteInstallScriptParams): RemoteInstallScriptParams {
  const remoteDir = validateRemotePosixDirectory(params.remoteDir);
  const remoteWorkspace = validateRemotePosixDirectory(params.remoteWorkspace);
  const nodeVersion = validateSemver(params.nodeVersion, 'Node version');
  const pnpmVersion = validateSemver(params.pnpmVersion, 'pnpm version');
  const claudeVersion = validateSemver(params.claudeVersion, 'Claude Code version');
  const nodeSha256 = params.nodeSha256.toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(nodeSha256)) {
    throw new Error('Node checksum must be a 64-character SHA-256 digest');
  }
  assertRemoteWords([nodeSha256]);
  const nodeBaseUrl = validateNodeBaseUrl(params.nodeBaseUrl);
  const sessionName = validateSessionName(params.sessionName);
  if (params.nodeArch !== 'arm64' && params.nodeArch !== 'x64') {
    throw new Error('Unsupported Node architecture');
  }
  if (params.agent !== 'none' && params.agent !== 'claude-code') {
    throw new Error('setup supports --agent claude-code or none for now');
  }
  return {
    ...params,
    remoteDir,
    remoteWorkspace,
    nodeVersion,
    nodeSha256,
    nodeBaseUrl,
    pnpmVersion,
    claudeVersion,
    sessionName,
  };
}

export function buildRemoteInstallScript(paramsInput: RemoteInstallScriptParams): string {
  const params = validateInstallParams(paramsInput);
  const { remoteDir, remoteWorkspace, nodeVersion, nodeArch, nodeSha256, nodeBaseUrl, pnpmVersion, agent, claudeVersion, sessionName } = params;
  const nodeArchive = `node-v${nodeVersion}-linux-${nodeArch}.tar.xz`;
  const nodeUrl = `${nodeBaseUrl}/${nodeArchive}`;

  return [
    'set -eu',
    'umask 077',
    'fail() { code=$1; shift; printf "AGENT_ROUTER_SETUP_FAIL %s %s\\n" "$code" "$*"; exit 0; }',
    "trap 'status=$?; if [ \"$status\" -ne 0 ]; then printf \"AGENT_ROUTER_SETUP_FAIL SETUP_SCRIPT_FAILED remote install failed\\\\n\"; exit 0; fi' EXIT",
    `R='${remoteDir}'`,
    `W='${remoteWorkspace}'`,
    `mkdir -p "$R/bin" "$R/secrets" "$W"`,
    `chmod 0700 "$R/bin" "$R/secrets"`,
    'missing=""',
    'for tool in tar xz sha256sum; do',
    '  if ! command -v "$tool" >/dev/null 2>&1; then',
    '    if [ -n "$missing" ]; then missing="$missing, "; fi',
    '    missing="${missing}${tool}"',
    '  fi',
    'done',
    'if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then',
    '  if [ -n "$missing" ]; then missing="$missing, "; fi',
    '  missing="${missing}curl or wget"',
    'fi',
    'if [ -n "$missing" ]; then',
    '  if command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then',
    '    if command -v apt-get >/dev/null 2>&1; then',
    '      export DEBIAN_FRONTEND=noninteractive',
    '      if ! sudo -n apt-get update -y >/dev/null 2>&1 || ! sudo -n apt-get install -y --no-install-recommends tar xz-utils coreutils ca-certificates curl >/dev/null 2>&1; then',
    '        fail SETUP_MISSING_TOOLS "missing tools: $missing; run sudo apt-get install -y tar xz-utils coreutils ca-certificates curl"',
    '      fi',
    '    elif command -v dnf >/dev/null 2>&1; then',
    '      if ! sudo -n dnf install -y tar xz coreutils ca-certificates curl >/dev/null 2>&1; then',
    '        fail SETUP_MISSING_TOOLS "missing tools: $missing; run sudo dnf install -y tar xz coreutils ca-certificates curl"',
    '      fi',
    '    else',
    '      fail SETUP_MISSING_TOOLS "missing tools: $missing; install tar, xz, sha256sum, and curl or wget"',
    '    fi',
    '  else',
    '    fail SETUP_MISSING_TOOLS "missing tools: $missing; run sudo apt-get install -y tar xz-utils coreutils ca-certificates curl or sudo dnf install -y tar xz coreutils ca-certificates curl"',
    '  fi',
    'fi',
    'if ! command -v tmux >/dev/null 2>&1; then',
    '  if command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then',
    '    if command -v apt-get >/dev/null 2>&1; then',
    '      export DEBIAN_FRONTEND=noninteractive',
    '      if ! sudo -n apt-get update -y >/dev/null 2>&1 || ! sudo -n apt-get install -y tmux >/dev/null 2>&1; then',
    '        fail SETUP_TMUX_MISSING "tmux is missing; run sudo apt-get install -y tmux"',
    '      fi',
    '    elif command -v dnf >/dev/null 2>&1; then',
    '      if ! sudo -n dnf install -y tmux >/dev/null 2>&1; then',
    '        fail SETUP_TMUX_MISSING "tmux is missing; run sudo dnf install -y tmux"',
    '      fi',
    '    else',
    '      fail SETUP_TMUX_MISSING "tmux is missing; run sudo apt-get install -y tmux or sudo dnf install -y tmux"',
    '    fi',
    '  else',
    '    fail SETUP_TMUX_MISSING "tmux is missing; run sudo apt-get install -y tmux or sudo dnf install -y tmux"',
    '  fi',
    'fi',
    `if [ -x "$R/node/bin/node" ] && [ "$("$R/node/bin/node" --version 2>/dev/null || true)" = 'v${nodeVersion}' ]; then`,
    '  :',
    'else',
    `  node_url='${nodeUrl}'`,
    '  if command -v curl >/dev/null 2>&1; then',
    '    curl -fsSL "$node_url" -o "$R/node.tar.xz"',
    '  else',
    '    wget -q -O "$R/node.tar.xz" "$node_url"',
    '  fi',
    `  if ! printf '%s  %s\\n' '${nodeSha256}' "$R/node.tar.xz" | sha256sum -c - >/dev/null 2>&1; then`,
    '    rm -f "$R/node.tar.xz"',
    '    fail SETUP_NODE_CHECKSUM "Node archive checksum verification failed"',
    '  fi',
    '  rm -rf "$R/node.tmp"',
    '  mkdir -p "$R/node.tmp"',
    '  tar -xJf "$R/node.tar.xz" -C "$R/node.tmp" --strip-components=1',
    '  rm -rf "$R/node"',
    '  mv "$R/node.tmp" "$R/node"',
    '  rm -f "$R/node.tar.xz"',
    'fi',
    'PATH="$R/node/bin:$PATH"',
    'export PATH',
    `if [ -x "$R/pnpm/bin/pnpm" ] && [ "$("$R/pnpm/bin/pnpm" --version 2>/dev/null || true)" = '${pnpmVersion}' ]; then`,
    '  :',
    'else',
    `  "$R/node/bin/npm" install -g --prefix "$R/pnpm" "pnpm@${pnpmVersion}"`,
    'fi',
    ...(agent === 'claude-code'
      ? [
          'claude_version_output=""',
          'if [ -x "$R/claude/bin/claude" ]; then',
          '  claude_version_output="$("$R/claude/bin/claude" --version 2>/dev/null || true)"',
          'fi',
          `case "$claude_version_output" in '${claudeVersion}'*)`,
          '  :',
          '  ;;',
          '*)',
          `  "$R/node/bin/npm" install -g --prefix "$R/claude" "@anthropic-ai/claude-code@${claudeVersion}"`,
          '  ;;',
          'esac',
        ]
      : []),
    `cat > "$R/bin/agent-router" <<'AGENT_ROUTER_HELPER'`,
    '#!/bin/sh',
    `exec '${remoteDir}/node/bin/node' '${remoteDir}/router/bin/agent-router.mjs' "$@"`,
    'AGENT_ROUTER_HELPER',
    `cat > "$R/bin/write-secret" <<'AGENT_ROUTER_SECRET_HELPER'`,
    '#!/bin/sh',
    'set -eu',
    'umask 077',
    'if [ "$#" -ne 1 ]; then printf "%s\\n" "usage: write-secret <name>" >&2; exit 1; fi',
    'case "$1" in ""|*[!A-Za-z0-9_-]*) printf "%s\\n" "invalid secret name" >&2; exit 1 ;; esac',
    `secrets='${remoteDir}/secrets'`,
    'tmp="$(mktemp "$secrets/.$1.XXXXXX")"',
    'trap \'rm -f "$tmp"\' EXIT',
    'cat > "$tmp"',
    'if [ ! -s "$tmp" ]; then printf "%s\\n" "secret input must not be empty" >&2; exit 1; fi',
    'chmod 0600 "$tmp"',
    'mv -f "$tmp" "$secrets/$1"',
    'trap - EXIT',
    'AGENT_ROUTER_SECRET_HELPER',
    `cat > "$R/bin/claude-session" <<'AGENT_ROUTER_CLAUDE_HELPER'`,
    '#!/bin/sh',
    'set -eu',
    `if [ -f '${remoteDir}/secrets/claude-oauth-token' ]; then`,
    `  CLAUDE_CODE_OAUTH_TOKEN="$(cat '${remoteDir}/secrets/claude-oauth-token')"`,
    '  export CLAUDE_CODE_OAUTH_TOKEN',
    'fi',
    `PATH='${remoteDir}/node/bin:${remoteDir}/claude/bin':"$PATH"`,
    'export PATH',
    'exec claude "$@"',
    'AGENT_ROUTER_CLAUDE_HELPER',
    `cat > "$R/bin/attach" <<'AGENT_ROUTER_ATTACH_HELPER'`,
    '#!/bin/sh',
    'set -eu',
    'if [ "$#" -ne 1 ]; then printf "%s\\n" "usage: attach <session>" >&2; exit 1; fi',
    'case "$1" in ""|*[!A-Za-z0-9_-]*) printf "%s\\n" "invalid session name" >&2; exit 1 ;; esac',
    `exec tmux -L agent-router new-session -A -s "$1" -c '${remoteWorkspace}' '${remoteDir}/bin/claude-session'`,
    'AGENT_ROUTER_ATTACH_HELPER',
    'chmod 0700 "$R/bin/agent-router" "$R/bin/write-secret" "$R/bin/claude-session" "$R/bin/attach"',
    `printf '%s\\n' 'AGENT_ROUTER_SETUP_OK'`,
    '',
  ].join('\n');
}

async function findAgentRouterRoot(): Promise<{ root: string; packageJson: { packageManager?: unknown } }> {
  let current = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    try {
      const packageJson = JSON.parse(await readFile(path.join(current, 'package.json'), 'utf8')) as {
        name?: unknown;
        packageManager?: unknown;
      };
      if (packageJson.name === 'agent-router') return { root: current, packageJson };
    } catch {
      // Continue walking until the repository package root is found.
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error('Could not locate the Agent Router package root');
}

async function readPnpmVersion(packageManagerValue: unknown): Promise<string> {
  if (typeof packageManagerValue !== 'string') {
    throw new Error('packageManager must be an exact pnpm@X.Y.Z version');
  }
  const match = /^pnpm@(\d+\.\d+\.\d+)$/.exec(packageManagerValue);
  if (!match) throw new Error('packageManager must be an exact pnpm@X.Y.Z version');
  return match[1]!;
}

async function buildRouterArchive(): Promise<Buffer> {
  const { root } = await findAgentRouterRoot();
  const cliEntry = path.join(root, 'dist', 'packages', 'cli', 'src', 'cli.js');
  try {
    await access(cliEntry);
  } catch {
    throw new Error('Agent Router CLI build is missing; run pnpm build first');
  }
  try {
    return execFileSync(
      'tar',
      ['-czf', '-', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'bin', 'dist'],
      { cwd: root, maxBuffer: 256 * 1024 * 1024 },
    );
  } catch {
    throw new Error('Could not create the local Agent Router archive');
  }
}

async function readPackagePnpmVersion(): Promise<string> {
  const { packageJson } = await findAgentRouterRoot();
  return await readPnpmVersion(packageJson.packageManager);
}

function getConnectionOptions(options: Pick<SetupHostOptions, 'port' | 'identityFile' | 'knownHostsFile'>): SshConnectionOptions {
  return {
    ...(options.port !== undefined ? { port: options.port } : {}),
    ...(options.identityFile !== undefined ? { identityFile: options.identityFile } : {}),
    ...(options.knownHostsFile !== undefined ? { knownHostsFile: options.knownHostsFile } : {}),
  };
}

function createTransport(
  target: string,
  remoteDir: string | undefined,
  options: Pick<SetupHostOptions, 'port' | 'identityFile' | 'knownHostsFile'>,
): SshCliTransport {
  return new SshCliTransport({
    target,
    remoteSpoolDirectory: remoteDir ?? REMOTE_PROBE_SPOOL,
    ...getConnectionOptions(options),
    timeoutMs: SETUP_TIMEOUT_MS,
  });
}

function parseInstallResult(stdout: string): void {
  const lastLine = stdout.trimEnd().split(/\r?\n/).at(-1) ?? '';
  if (lastLine === 'AGENT_ROUTER_SETUP_OK') return;
  const failure = /^AGENT_ROUTER_SETUP_FAIL ([A-Z0-9_]+) (.+)$/.exec(lastLine);
  if (failure) throw new SetupError(failure[1]!, failure[2]!);
  throw new SetupError('SETUP_SCRIPT_FAILED', 'remote install script did not report completion');
}

async function runRemote(
  transport: SetupRemoteTransport,
  command: string[],
  input?: Buffer,
): Promise<{ stdout: string }> {
  try {
    return await transport.runRemoteCommand(command, input);
  } catch {
    throw new SetupError('SETUP_SCRIPT_FAILED', 'remote setup command failed');
  }
}

function setupScriptForHostMetadata(
  remoteDir: string,
  metadata: {
    schema: 1;
    routerVersion: string;
    nodeVersion: string;
    pnpmVersion: string;
    agent: { kind: 'claude-code'; version: string } | null;
    workspace: string;
    session: string;
  },
): Buffer {
  const json = JSON.stringify(metadata);
  return Buffer.from(
    [
      'set -eu',
      'umask 077',
      `cat > '${remoteDir}/host.json.tmp' <<'AGENT_ROUTER_HOST_JSON'`,
      json,
      'AGENT_ROUTER_HOST_JSON',
      `chmod 0600 '${remoteDir}/host.json.tmp'`,
      `mv -f '${remoteDir}/host.json.tmp' '${remoteDir}/host.json'`,
      '',
    ].join('\n'),
  );
}

function setupStartScript(remoteDir: string, remoteWorkspace: string, sessionName: string, restart: boolean): Buffer {
  const existingSession = restart
    ? [`  tmux -L agent-router kill-session -t '${sessionName}'`]
    : [`  printf '%s\\n' 'AGENT_ROUTER_SESSION already-running'`, '  exit 0'];
  return Buffer.from([
    'set -eu',
    `if tmux -L agent-router has-session -t '${sessionName}' >/dev/null 2>&1; then`,
    ...existingSession,
    'fi',
    `tmux -L agent-router new-session -d -s '${sessionName}' -c '${remoteWorkspace}' '${remoteDir}/bin/claude-session'`,
    `printf '%s\\n' 'AGENT_ROUTER_SESSION started'`,
    '',
  ].join('\n'));
}

function parseSessionState(output: string): 'started' | 'already-running' {
  const lastLine = output.trimEnd().split(/\r?\n/).at(-1);
  const match = /^AGENT_ROUTER_SESSION (started|already-running)$/.exec(lastLine ?? '');
  if (!match) {
    throw new SetupError('SETUP_SCRIPT_FAILED', 'remote setup session script did not report session state');
  }
  return match[1] as 'started' | 'already-running';
}

function quotePosixArgument(value: string): string {
  if (/^[A-Za-z0-9@%+=:,./_-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function connectCommand(
  target: string,
  remoteDirWasSpecified: boolean,
  remoteDir: string,
  sessionNameWasSpecified: boolean,
  sessionName: string,
  options: Pick<SetupHostOptions, 'port' | 'identityFile' | 'knownHostsFile'>,
): string {
  const flags = [
    ...(remoteDirWasSpecified ? ['--remote-dir', remoteDir] : []),
    ...(sessionNameWasSpecified ? ['--session-name', sessionName] : []),
    ...(options.port !== undefined ? ['--ssh-port', String(options.port)] : []),
    ...(options.identityFile !== undefined ? ['--identity-file', options.identityFile] : []),
    ...(options.knownHostsFile !== undefined ? ['--known-hosts-file', options.knownHostsFile] : []),
  ];
  return ['agent-router', 'connect', target, ...flags].map(quotePosixArgument).join(' ');
}

export async function setupHost(
  options: SetupHostOptions,
  dependencies: SetupHostDependencies = {},
): Promise<SetupHostResult> {
  const target = validateSshTarget(options.target);
  const agent = options.agent ?? 'none';
  if (agent !== 'none' && agent !== 'claude-code') {
    throw new Error('setup supports --agent claude-code or none for now');
  }
  if (agent !== 'claude-code' && (options.claudeToken !== undefined || options.restart === true)) {
    throw new Error('--claude-token-file and --restart require --agent claude-code');
  }
  const sessionName = validateSessionName(options.sessionName ?? DEFAULT_SESSION_NAME);
  const remoteDirInput = options.remoteDir === undefined
    ? undefined
    : validateRemotePosixDirectory(options.remoteDir);
  const remoteWorkspaceInput = options.remoteWorkspace === undefined
    ? undefined
    : validateRemotePosixDirectory(options.remoteWorkspace);
  const claudeToken = options.claudeToken === undefined ? undefined : validateToken(options.claudeToken);
  const nodeBaseUrl = validateNodeBaseUrl(options.nodeBaseUrl ?? `https://nodejs.org/dist/v${NODE_RUNTIME.version}`);
  const transport = dependencies.transport ?? createTransport(target, remoteDirInput, options);
  const pnpmVersion = await readPackagePnpmVersion();
  const routerArchive = dependencies.routerArchive ?? await buildRouterArchive();

  const uname = await runRemote(transport, ['uname', '-sm']);
  const [platform, machine, ...extra] = uname.stdout.trim().split(/\s+/);
  if (platform !== 'Linux' || extra.length > 0 || !['x86_64', 'amd64', 'aarch64', 'arm64'].includes(machine ?? '')) {
    throw new SetupError('SETUP_UNSUPPORTED_HOST', 'setup requires Linux x86_64, amd64, aarch64, or arm64');
  }
  const nodeArch = machine === 'aarch64' || machine === 'arm64' ? 'arm64' : 'x64';
  const homeResult = await runRemote(transport, ['pwd']);
  const home = validateRemotePosixDirectory(homeResult.stdout.trim());
  const remoteDir = remoteDirInput ?? validateRemotePosixDirectory(path.posix.join(home, '.agent-router'));
  const remoteWorkspace =
    remoteWorkspaceInput ?? validateRemotePosixDirectory(path.posix.join(home, 'workspace'));
  if (
    remoteWorkspace === remoteDir ||
    remoteWorkspace.startsWith(`${remoteDir}/`) ||
    remoteDir.startsWith(`${remoteWorkspace}/`)
  ) {
    throw new SetupError('SETUP_PATH_OVERLAP', 'remote install directory and workspace must not overlap');
  }

  const installScript = buildRemoteInstallScript({
    remoteDir,
    remoteWorkspace,
    nodeVersion: NODE_RUNTIME.version,
    nodeArch,
    nodeSha256: NODE_RUNTIME.sha256[nodeArch],
    nodeBaseUrl,
    pnpmVersion,
    agent,
    claudeVersion: CLAUDE_CODE_SETUP_VERSION,
    sessionName,
  });
  const installResult = await runRemote(transport, ['sh', '-s'], Buffer.from(installScript));
  parseInstallResult(installResult.stdout);

  const routerTmp = `${remoteDir}/router.tmp`;
  await runRemote(transport, ['rm', '-rf', routerTmp]);
  await runRemote(transport, ['mkdir', '-p', routerTmp]);
  await runRemote(transport, ['tar', '-xzf', '-', '-C', routerTmp], routerArchive);
  const routerInstallScript = [
    'set -eu',
    `cd '${routerTmp}'`,
    `PATH='${remoteDir}/node/bin':"$PATH" '${remoteDir}/pnpm/bin/pnpm' install --prod --frozen-lockfile --ignore-scripts`,
    `rm -rf '${remoteDir}/router'`,
    `mv '${routerTmp}' '${remoteDir}/router'`,
    '',
  ].join('\n');
  await runRemote(transport, ['sh', '-s'], Buffer.from(routerInstallScript));

  const routerCommand = `${remoteDir}/bin/agent-router`;
  const installedVersion = (await runRemote(transport, [routerCommand, '--version'])).stdout.trim();
  if (installedVersion !== ROUTER_CLI_VERSION) {
    throw new SetupError('SETUP_ROUTER_VERSION_MISMATCH', 'remote Agent Router version differs from local');
  }

  if (claudeToken !== undefined) {
    await runRemote(
      transport,
      [`${remoteDir}/bin/write-secret`, 'claude-oauth-token'],
      Buffer.from(claudeToken),
    );
  }

  const agentInfo = agent === 'claude-code'
    ? { kind: 'claude-code' as const, version: CLAUDE_CODE_SETUP_VERSION }
    : null;
  const metadata = {
    schema: 1 as const,
    routerVersion: ROUTER_CLI_VERSION,
    nodeVersion: NODE_RUNTIME.version,
    pnpmVersion,
    agent: agentInfo,
    workspace: remoteWorkspace,
    session: sessionName,
  };
  await runRemote(transport, ['sh', '-s'], setupScriptForHostMetadata(remoteDir, metadata));

  const sessionState =
    agent === 'claude-code' && options.noStart !== true
      ? parseSessionState(
          (
            await runRemote(
              transport,
              ['sh', '-s'],
              setupStartScript(remoteDir, remoteWorkspace, sessionName, options.restart === true),
            )
          ).stdout,
        )
      : 'not-started';

  return {
    target,
    remoteDir,
    remoteWorkspace,
    routerVersion: ROUTER_CLI_VERSION,
    nodeVersion: NODE_RUNTIME.version,
    agent: agentInfo,
    session: sessionName,
    sessionState,
    tokenInstalled: claudeToken !== undefined,
    connect: connectCommand(
      target,
      options.remoteDir !== undefined,
      remoteDir,
      options.sessionName !== undefined,
      sessionName,
      options,
    ),
  };
}

export interface ConnectHostOptions {
  target: string;
  remoteDir?: string;
  sessionName?: string;
  port?: number;
  identityFile?: string;
  knownHostsFile?: string;
}

export async function connectHost(options: ConnectHostOptions): Promise<number> {
  const target = validateSshTarget(options.target);
  const sessionName = validateSessionName(options.sessionName ?? DEFAULT_SESSION_NAME);
  const remoteDirInput = options.remoteDir === undefined
    ? undefined
    : validateRemotePosixDirectory(options.remoteDir);
  const probe = createTransport(target, remoteDirInput, options);
  const home = validateRemotePosixDirectory((await runRemote(probe, ['pwd'])).stdout.trim());
  const remoteDir = remoteDirInput ?? validateRemotePosixDirectory(path.posix.join(home, '.agent-router'));
  const remoteAttach = `${remoteDir}/bin/attach`;
  const connectionOptions: SshConnectionOptions = getConnectionOptions(options);
  const sshArgs = buildInteractiveSshArgs(target, [remoteAttach, sessionName], connectionOptions);
  const sshBinary = 'ssh';
  const env = options.identityFile === undefined ? process.env : { ...process.env, SSH_AUTH_SOCK: '' };

  return await new Promise<number>(resolve => {
    const child = spawn(sshBinary, sshArgs, { env, stdio: 'inherit' });
    child.once('error', () => resolve(1));
    child.once('close', code => resolve(code ?? 1));
  });
}
