import { spawn } from 'node:child_process';
import { chmod, lstat, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { checkedDirectory } from '../../cloud-readiness/src/oci-connection.js';

const OCI_CLI_INSTALL_URL = 'https://docs.oracle.com/en-us/iaas/Content/API/SDKDocs/cliinstall.htm';

export interface OciCliRunner {
  run(args: string[], options: { interactive: boolean }): Promise<{ code: number; stdout: string }>;
}

export const defaultOciCliRunner: OciCliRunner = {
  run(args, options) {
    return new Promise((resolve, reject) => {
      const child = spawn('oci', args, {
        stdio: options.interactive ? 'inherit' : ['ignore', 'pipe', 'inherit'],
      });
      let stdout = '';
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.once('error', reject);
      child.once('close', code => resolve({ code: code ?? 127, stdout }));
    });
  },
};

function cliMissingError(): Error {
  return new Error(`OCI_CLI_MISSING: install the OCI CLI from ${OCI_CLI_INSTALL_URL}`);
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.()) {
    throw new Error('OCI session directory must be an owner-owned real directory');
  }
  await chmod(directory, 0o700);
}

async function ensureOracleDirectory(directory: string): Promise<string> {
  const absolute = resolve(directory);
  let ancestor = dirname(absolute);
  while (true) {
    try {
      const stat = await lstat(ancestor);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error('OCI session directory parent must be a real directory');
      }
      await checkedDirectory(ancestor);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      const parent = dirname(ancestor);
      if (parent === ancestor) throw err;
      ancestor = parent;
    }
  }
  await mkdir(dirname(absolute), { recursive: true, mode: 0o700 });
  const safeDirectory = await checkedDirectory(absolute);
  try {
    const stat = await lstat(safeDirectory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error('OCI session directory must be a real directory');
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  await ensurePrivateDirectory(safeDirectory);
  return safeDirectory;
}

export async function ensureOciSession(
  opts: { dir: string; region?: string },
  runner: OciCliRunner = defaultOciCliRunner,
): Promise<{ configPath: string; profile: 'agent-router' }> {
  const directory = await ensureOracleDirectory(opts.dir);
  try {
    const version = await runner.run(['--version'], { interactive: false });
    if (version.code !== 0) throw cliMissingError();
  } catch {
    throw cliMissingError();
  }

  const ociDirectory = join(directory, 'oci');
  const configPath = join(ociDirectory, 'config');
  const sessionsDirectory = join(ociDirectory, 'sessions');
  await ensurePrivateDirectory(ociDirectory);

  let configExists = false;
  try {
    const config = await lstat(configPath);
    if (!config.isFile() || config.isSymbolicLink() || config.uid !== process.getuid?.()) {
      throw new Error('OCI session config must be an owner-owned regular file');
    }
    configExists = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  if (configExists) {
    try {
      const validation = await runner.run(
        ['session', 'validate', '--config-file', configPath, '--profile', 'agent-router', '--local'],
        { interactive: false },
      );
      if (validation.code === 0) return { configPath, profile: 'agent-router' };
    } catch {
      // A failed local validation is repaired through the interactive authentication flow.
    }
  }

  await ensurePrivateDirectory(sessionsDirectory);
  const authenticateArgs = [
    'session',
    'authenticate',
    '--config-location',
    configPath,
    '--profile-name',
    'agent-router',
    '--token-location',
    sessionsDirectory,
    '--session-expiration-in-minutes',
    '60',
    ...(opts.region ? ['--region', opts.region] : []),
  ];
  let authentication: { code: number; stdout: string };
  try {
    authentication = await runner.run(authenticateArgs, { interactive: true });
  } catch {
    throw new Error('ORACLE_LOGIN_FAILED');
  }
  if (authentication.code !== 0) throw new Error('ORACLE_LOGIN_FAILED');
  return { configPath, profile: 'agent-router' };
}
