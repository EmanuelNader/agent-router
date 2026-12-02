import { expect, test } from 'vitest';
import { waitForOracleSsh, type OracleReadinessTransport } from '../src/oracle-readiness.js';

test('waits for strict SSH and then waits for cloud-init', async () => {
  const commands: string[][] = [];
  const timeouts: number[] = [];
  const transport: OracleReadinessTransport = {
    async runRemoteCommand(command) {
      commands.push(command);
      return { stdout: '' };
    },
  };

  await waitForOracleSsh('agentrouter@203.0.113.1', {
    identityFile: '/home/test/.agent-router/oracle/ssh/id_ed25519',
    knownHostsFile: '/home/test/.agent-router/oracle/ssh/known_hosts',
  }, { createTransport: timeoutMs => { timeouts.push(timeoutMs); return transport; } });

  expect(commands).toEqual([
    ['true'],
    ['sh', '-c', 'cloud-init status --wait >/dev/null 2>&1; rc=$?; [ "$rc" -eq 0 ] || [ "$rc" -eq 2 ]'],
  ]);
  expect(timeouts).toEqual([15_000, 15 * 60_000]);
});

test('reports cloud-init failure after SSH becomes available', async () => {
  const transport: OracleReadinessTransport = {
    async runRemoteCommand(command) {
      if (command[0] === 'sh') throw new Error('remote command returned nonzero');
      return { stdout: '' };
    },
  };
  await expect(waitForOracleSsh('agentrouter@203.0.113.1', {
    identityFile: '/home/test/id_ed25519',
    knownHostsFile: '/home/test/known_hosts',
  }, { createTransport: () => transport })).rejects.toThrow('ORACLE_CLOUD_INIT_FAILED');
});

test('times out after the bounded SSH polling period', async () => {
  let time = 0;
  const transport: OracleReadinessTransport = { async runRemoteCommand() { throw new Error('not ready'); } };
  await expect(waitForOracleSsh('agentrouter@203.0.113.1', {
    identityFile: '/home/test/id_ed25519',
    knownHostsFile: '/home/test/known_hosts',
  }, {
    createTransport: () => transport,
    now: () => time,
    sleep: async ms => { time += ms; },
  })).rejects.toThrow('ORACLE_SSH_TIMEOUT');
});
