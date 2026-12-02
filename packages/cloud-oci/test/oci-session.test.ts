import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { ensureOciSession, type OciCliRunner } from '../src/oci-session.js';

const temporaryDirectories: string[] = [];
afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

async function createDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'router-oci-session-'));
  temporaryDirectories.push(directory);
  return directory;
}

test('reuses a locally validated OCI session profile', async () => {
  const dir = await createDirectory();
  const ociDirectory = join(dir, 'oci');
  await mkdir(ociDirectory, { mode: 0o700 });
  const configPath = join(ociDirectory, 'config');
  await writeFile(configPath, '[agent-router]\n', { mode: 0o600 });
  const calls: { args: string[]; interactive: boolean }[] = [];
  const runner: OciCliRunner = {
    async run(args, options) {
      calls.push({ args, interactive: options.interactive });
      return { code: 0, stdout: 'fixture' };
    },
  };

  await expect(ensureOciSession({ dir, region: 'us-ashburn-1' }, runner)).resolves.toEqual({
    configPath,
    profile: 'agent-router',
  });
  expect(calls).toEqual([
    { args: ['--version'], interactive: false },
    {
      args: ['session', 'validate', '--config-file', configPath, '--profile', 'agent-router', '--local'],
      interactive: false,
    },
  ]);
});

test('authenticates interactively with the requested region when no local session validates', async () => {
  const dir = await createDirectory();
  const calls: { args: string[]; interactive: boolean }[] = [];
  const runner: OciCliRunner = {
    async run(args, options) {
      calls.push({ args, interactive: options.interactive });
      return { code: 0, stdout: args[0] === '--version' ? 'Oracle Cloud Infrastructure CLI' : '' };
    },
  };

  const result = await ensureOciSession({ dir, region: 'us-ashburn-1' }, runner);

  expect(result).toEqual({
    configPath: join(dir, 'oci', 'config'),
    profile: 'agent-router',
  });
  expect(calls).toEqual([
    { args: ['--version'], interactive: false },
    {
      args: [
        'session',
        'authenticate',
        '--config-location',
        join(dir, 'oci', 'config'),
        '--profile-name',
        'agent-router',
        '--token-location',
        join(dir, 'oci', 'sessions'),
        '--session-expiration-in-minutes',
        '60',
        '--region',
        'us-ashburn-1',
      ],
      interactive: true,
    },
  ]);
});

test('reports a missing OCI CLI when the version command cannot be started', async () => {
  const dir = await createDirectory();
  const runner: OciCliRunner = {
    async run() {
      throw Object.assign(new Error('not installed'), { code: 'ENOENT' });
    },
  };

  await expect(ensureOciSession({ dir }, runner)).rejects.toThrow(
    'OCI_CLI_MISSING: install the OCI CLI from https://docs.oracle.com/en-us/iaas/Content/API/SDKDocs/cliinstall.htm',
  );
});

test('reports a failed interactive OCI login', async () => {
  const dir = await createDirectory();
  const runner: OciCliRunner = {
    async run(args) {
      return { code: args[0] === '--version' ? 0 : 1, stdout: '' };
    },
  };

  await expect(ensureOciSession({ dir }, runner)).rejects.toThrow('ORACLE_LOGIN_FAILED');
});

test('refuses session credentials inside a Git checkout before invoking the OCI CLI', async () => {
  const root = await createDirectory();
  await mkdir(join(root, '.git'));
  let runnerCalls = 0;
  const runner: OciCliRunner = {
    async run() {
      runnerCalls += 1;
      return { code: 0, stdout: '' };
    },
  };

  await expect(ensureOciSession({ dir: join(root, 'oracle') }, runner)).rejects.toThrow(
    'Keep OCI credentials outside Git checkouts',
  );
  expect(runnerCalls).toBe(0);
});
