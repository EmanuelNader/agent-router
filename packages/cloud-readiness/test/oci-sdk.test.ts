import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test } from 'vitest';
import { common } from 'oci-sdk';
import { createOciAuthProvider, perRequestTimeout } from '../src/oci-sdk.js';

test('each request copied from the options gets a fresh deadline', async () => {
  const options = perRequestTimeout(20);
  const first = { ...options }.signal;
  await delay(60);
  expect(first.aborted).toBe(true);
  const later = { ...options }.signal;
  expect(later).not.toBe(first);
  expect(later.aborted).toBe(false);
});

test('creates API-key and session auth providers from the selected profile without network access', async () => {
  const root = await mkdtemp(join(tmpdir(), 'router-oci-auth-'));
  try {
    const privateKeyPath = join(root, 'key.pem');
    const sessionTokenPath = join(root, 'token');
    const configPath = join(root, 'config');
    await writeFile(privateKeyPath, 'fixture private key\n', { mode: 0o600 });
    await writeFile(sessionTokenPath, 'fixture session token\n', { mode: 0o600 });
    await writeFile(
      configPath,
      [
        '[agent-router]',
        'user=ocid1.user.oc1..fixture',
        'fingerprint=00:11:22:33',
        `key_file=${privateKeyPath}`,
        `security_token_file=${sessionTokenPath}`,
        'tenancy=ocid1.tenancy.oc1..fixture',
        'region=us-ashburn-1',
        '',
      ].join('\n'),
      { mode: 0o600 },
    );

    const apiKey = createOciAuthProvider(configPath, 'agent-router', 'api-key');
    const session = createOciAuthProvider(configPath, 'agent-router', 'session');
    expect(apiKey).toBeInstanceOf(common.ConfigFileAuthenticationDetailsProvider);
    expect(session).toBeInstanceOf(common.SessionAuthDetailProvider);
    expect(await readFile(sessionTokenPath, 'utf8')).toBe('fixture session token\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
