import { SshCliTransport } from './transport.js';

export interface OracleReadinessTransport {
  runRemoteCommand(command: string[], input?: Buffer): Promise<{ stdout: string }>;
}

export async function waitForOracleSsh(
  target: string,
  options: { identityFile: string; knownHostsFile: string },
  dependencies: {
    createTransport?: (timeoutMs: number) => OracleReadinessTransport;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<void> {
  const createTransport = dependencies.createTransport ?? (timeoutMs => new SshCliTransport({
    target,
    remoteSpoolDirectory: '/tmp/agent-router-oracle-readiness',
    identityFile: options.identityFile,
    knownHostsFile: options.knownHostsFile,
    strictHostKeyChecking: 'yes',
    timeoutMs,
  }));
  const now = dependencies.now ?? Date.now;
  const sleep = dependencies.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const deadline = now() + 10 * 60_000;
  const ssh = createTransport(15_000);
  let connected = false;
  while (now() < deadline) {
    try {
      await ssh.runRemoteCommand(['true']);
      connected = true;
      break;
    } catch {
      await sleep(Math.min(10_000, Math.max(0, deadline - now())));
    }
  }
  if (!connected) throw new Error('ORACLE_SSH_TIMEOUT');
  try {
    await createTransport(15 * 60_000).runRemoteCommand(
      ['sh', '-s'],
      Buffer.from('cloud-init status --wait >/dev/null 2>&1; rc=$?; [ "$rc" -eq 0 ] || [ "$rc" -eq 2 ]\n'),
    );
  } catch {
    throw new Error('ORACLE_CLOUD_INIT_FAILED');
  }
}
