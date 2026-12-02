import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type { OciGuardrailReader } from '../../cloud-readiness/src/oci-guardrails.js';
import type { OciReader } from '../../cloud-readiness/src/oci-inspect.js';
import { OperationJournal } from '../../cli/src/journal.js';
import { InMemoryOciOnboardGateway, ORACLE_RESOURCE_ORDER } from '../src/onboard-gateway.js';
import { InMemoryOciComputeGateway } from '../src/provider.js';
import { oracleDown, oracleInit, readOracleStatus, type OracleDeps } from '../src/onboard.js';

const temporaryDirectories: string[] = [];
afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

async function createDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'router-oracle-init-'));
  temporaryDirectories.push(directory);
  return directory;
}

function inspectionReader(options: {
  unknown?: boolean;
  domains?: string[];
  a1InUse?: () => boolean;
  a1Used?: number;
} = {}): OciReader {
  const domains = options.domains ?? ['tenant:US-ASHBURN-1-AD-1', 'tenant:US-ASHBURN-1-AD-2'];
  return {
    async regions() {
      return [{ regionName: 'us-ashburn-1', isHomeRegion: true, status: 'READY' }];
    },
    async domains() {
      return domains;
    },
    selectRegion() {},
    async values(query) {
      if (options.unknown) return { items: [] };
      const value = query.name.includes('memory') ? 24 : query.name.includes('storage') ? 200 : 4;
      return {
        items: [{
          name: query.name,
          scopeType: query.scope,
          ...(query.availabilityDomain ? { availabilityDomain: query.availabilityDomain } : {}),
          value,
        }],
      };
    },
    async availability(query) {
      const value = query.name.includes('memory') ? 24 : query.name.includes('storage') ? 200 : 4;
      const isStorage = query.name.includes('storage');
      const used = isStorage
        ? 0
        : options.a1InUse?.()
        ? query.name.includes('memory') ? 12 : query.name.includes('storage') ? 50 : 2
        : options.a1Used ?? 0;
      return {
        used,
        available: options.a1InUse?.() && !isStorage
          ? 0
          : Math.max(0, value - used),
      };
    },
  };
}

const safeQuotaStatements = [
  'zero compute-core quotas in compartment agent-router',
  'set compute-core quota standard-a1-core-count to 2 in compartment agent-router',
  'set compute-memory quota standard-a1-memory-count to 12 in compartment agent-router',
  'set block-storage quota total-storage-gb to 50 in compartment agent-router',
];

function guardrailReader(options: { visible?: () => boolean } = {}): OciGuardrailReader {
  return {
    async quotaStatements() {
      return options.visible?.() === false ? [] : safeQuotaStatements;
    },
    async budgets() {
      return options.visible?.() === false
        ? []
        : [{
            lifecycleState: 'ACTIVE',
            resetPeriod: 'MONTHLY',
            amount: 1,
            coversTarget: true,
            alerts: [{
              lifecycleState: 'ACTIVE',
              type: 'ACTUAL',
              thresholdType: 'ABSOLUTE',
              threshold: 1,
              hasRecipients: true,
            }],
          }];
    },
  };
}

function makeDeps(
  dir: string,
  options: {
    onboard?: InMemoryOciOnboardGateway;
    compute?: InMemoryOciComputeGateway;
    inspection?: OciReader;
    confirm?: (lines: string[]) => Promise<boolean>;
    guardrailVisible?: () => boolean;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): OracleDeps {
  const onboard = options.onboard ?? new InMemoryOciOnboardGateway();
  const compute = options.compute ?? new InMemoryOciComputeGateway({
    ingressRules: [{ protocol: '6', source: '0.0.0.0/0', tcpMin: 22, tcpMax: 22 }],
  });
  return {
    dir,
    onboard,
    inspectReader: options.inspection ?? inspectionReader(),
    createGuardrailReader: () => ({
      reader: guardrailReader(options.guardrailVisible ? { visible: options.guardrailVisible } : {}),
      close() {},
    }),
    createCompute: () => ({ gateway: compute, close() {} }),
    confirm: options.confirm ?? (async () => true),
    async keygen(path, comment) {
      await writeFile(path, [
        '-----BEGIN OPENSSH PRIVATE KEY-----',
        'Y2lwaGVy',
        '-----END OPENSSH PRIVATE KEY-----',
      ].join('\n'), { mode: 0o600 });
      await writeFile(`${path}.pub`, `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGb9exampleKeyMaterial0123456789abcdef ${comment}`, {
        mode: 0o600,
      });
    },
    async waitForSsh() {},
    async setup(options) {
      return {
        target: options.target,
        remoteDir: '/home/agentrouter/.agent-router',
        remoteWorkspace: '/home/agentrouter/workspace',
        routerVersion: '0.1.0',
        nodeVersion: '24.18.1',
        agent: { kind: 'claude-code', version: '2.0.0' },
        session: 'agent-router-claude-code',
        sessionState: 'started',
        tokenInstalled: options.claudeToken !== undefined,
        connect: 'agent-router connect',
      };
    },
    log() {},
    now: () => new Date(),
    sleep: options.sleep ?? (async () => {}),
  };
}

test('creates the Always Free SSH host in order and saves secure local connection state', async () => {
  const dir = join(await createDirectory(), 'oracle');
  const onboard = new InMemoryOciOnboardGateway();
  const compute = new InMemoryOciComputeGateway({
    ingressRules: [{ protocol: '6', source: '0.0.0.0/0', tcpMin: 22, tcpMax: 22 }],
  });
  const setupTargets: string[] = [];
  const deps = makeDeps(dir, { onboard, compute });
  deps.setup = async options => {
    setupTargets.push(options.target);
    return {
      target: options.target,
      remoteDir: '/home/agentrouter/.agent-router',
      remoteWorkspace: '/home/agentrouter/workspace',
      routerVersion: '0.1.0',
      nodeVersion: '24.18.1',
      agent: { kind: 'claude-code', version: '2.0.0' },
      session: 'agent-router-claude-code',
      sessionState: 'started',
      tokenInstalled: options.claudeToken !== undefined,
      connect: 'agent-router connect',
    };
  };

  const result = await oracleInit({ alertEmail: 'owner@example.com', yes: true }, deps);
  const state = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')) as {
    resources: Record<string, { id?: string }>;
  };
  const cloudInit = Buffer.from(compute.lastLaunchParams!.userDataBase64, 'base64').toString('utf8');
  const hostPublicKey = (await readFile(join(dir, 'ssh', 'host_ed25519.pub'), 'utf8')).trim();
  const [instance] = await compute.listInstances({ workspaceKey: 'oracle' });

  expect(result).toMatchObject({ status: 'READY', publicIp: '203.0.113.1', region: 'us-ashburn-1', connect: 'agent-router connect' });
  expect(onboard.callLog.filter(call => call.operation === 'create').map(call => call.kind)).toEqual(ORACLE_RESOURCE_ORDER);
  expect(onboard.callLog.filter(call => call.operation === 'create').every(call =>
    call.tags?.['agent-router-managed'] === 'true' && call.tags['agent-router-init'])).toBe(true);
  expect(compute.lastLaunchParams).toMatchObject({ assignPublicIp: true, shape: 'VM.Standard.A1.Flex' });
  expect(cloudInit).toContain('name: agentrouter');
  expect(cloudInit).toContain(hostPublicKey);
  expect(cloudInit).toContain('ssh_genkeytypes: []');
  expect(await readFile(join(dir, 'ssh', 'known_hosts'), 'utf8')).toBe(`203.0.113.1 ${hostPublicKey}\n`);
  await expect(lstat(join(dir, 'ssh', 'host_ed25519'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(setupTargets).toEqual(['agentrouter@203.0.113.1']);
  expect(Object.values(state.resources).every(resource => resource.id)).toBe(true);
  expect((await lstat(dir)).mode & 0o777).toBe(0o700);
  expect((await lstat(join(dir, 'state.json'))).mode & 0o777).toBe(0o600);
  expect((await lstat(join(dir, 'ssh'))).mode & 0o777).toBe(0o700);
  expect((await lstat(join(dir, 'ssh', 'id_ed25519'))).mode & 0o777).toBe(0o600);
  expect((await lstat(join(dir, 'ssh', 'known_hosts'))).mode & 0o777).toBe(0o600);
  expect((await readOracleStatus(dir))?.ready).toBe(true);
  expect(instance).toBeDefined();
});

test('declining confirmation, unknown entitlement evidence, and an unmanaged name clash create nothing', async () => {
  const declinedDir = join(await createDirectory(), 'declined');
  const declinedGateway = new InMemoryOciOnboardGateway();
  const declined = await oracleInit(
    { alertEmail: 'owner@example.com' },
    makeDeps(declinedDir, { onboard: declinedGateway, confirm: async () => false }),
  );
  expect(declined).toEqual({ status: 'CANCELLED' });
  expect(declinedGateway.createCounts.compartment).toBe(0);

  const unknownDir = join(await createDirectory(), 'unknown');
  const unknownGateway = new InMemoryOciOnboardGateway();
  await expect(
    oracleInit(
      { alertEmail: 'owner@example.com', yes: true },
      makeDeps(unknownDir, { onboard: unknownGateway, inspection: inspectionReader({ unknown: true }) }),
    ),
  ).rejects.toThrow('ORACLE_A1_ALREADY_IN_USE');
  expect(unknownGateway.createCounts.compartment).toBe(0);

  const clashDir = join(await createDirectory(), 'clash');
  const clashGateway = new InMemoryOciOnboardGateway();
  clashGateway.seedUnmanagedCompartment();
  await expect(
    oracleInit({ alertEmail: 'owner@example.com', yes: true }, makeDeps(clashDir, { onboard: clashGateway })),
  ).rejects.toThrow('ORACLE_COMPARTMENT_NAME_TAKEN');
  expect(clashGateway.createCounts.compartment).toBe(0);
});

test('blocks new launch when any A1 OCPU usage is already present', async () => {
  const dir = join(await createDirectory(), 'oracle');
  const onboard = new InMemoryOciOnboardGateway();
  let confirmations = 0;
  const deps = makeDeps(dir, {
    onboard,
    inspection: inspectionReader({ a1Used: 1 }),
    confirm: async () => {
      confirmations += 1;
      return true;
    },
  });

  await expect(oracleInit({ alertEmail: 'owner@example.com' }, deps)).rejects.toThrow(
    'ORACLE_A1_ALREADY_IN_USE: other A1 instances in this tenancy would push usage past the Always Free allowance',
  );
  expect(onboard.callLog).toEqual([]);
  expect(confirmations).toBe(0);
});

test('rejects malformed alert email before inspecting OCI or mutating resources', async () => {
  const dir = join(await createDirectory(), 'invalid-email');
  const onboard = new InMemoryOciOnboardGateway();
  await expect(
    oracleInit({ alertEmail: 'not-an-email', yes: true }, makeDeps(dir, { onboard })),
  ).rejects.toThrow();
  expect(onboard.callLog).toEqual([]);
});

test('recovers an existing instance before requiring fresh A1 availability', async () => {
  const dir = join(await createDirectory(), 'oracle');
  const compute = new InMemoryOciComputeGateway({
    ingressRules: [{ protocol: '6', source: '0.0.0.0/0', tcpMin: 22, tcpMax: 22 }],
  });
  let a1InUse = false;
  const deps = makeDeps(dir, {
    compute,
    inspection: inspectionReader({ a1InUse: () => a1InUse }),
  });
  const setupTargets: string[] = [];
  const successfulSetup = deps.setup;
  deps.setup = async options => {
    setupTargets.push(options.target);
    if (setupTargets.length === 1) throw new Error('SETUP_INTERRUPTED');
    return successfulSetup(options);
  };

  await expect(oracleInit({ alertEmail: 'owner@example.com', yes: true }, deps)).rejects.toThrow('SETUP_INTERRUPTED');
  a1InUse = true;

  const result = await oracleInit({ alertEmail: 'owner@example.com', yes: true }, deps);

  expect(result).toMatchObject({ status: 'READY' });
  expect(compute.launchCount).toBe(1);
  expect(setupTargets).toEqual(['agentrouter@203.0.113.1', 'agentrouter@203.0.113.1']);
});

test('adopts resources created before faults for every kind using stable retry tokens', async () => {
  for (const kind of ORACLE_RESOURCE_ORDER) {
    const dir = join(await createDirectory(), kind);
    const onboard = new InMemoryOciOnboardGateway({ failAfterCreate: kind });
    const deps = makeDeps(dir, { onboard });
    await expect(oracleInit({ alertEmail: 'owner@example.com', yes: true }, deps)).rejects.toThrow(/after create/i);
    await oracleInit({ alertEmail: 'owner@example.com', yes: true }, deps);
    expect(onboard.createCounts[kind]).toBe(1);
    expect(ORACLE_RESOURCE_ORDER.every(resourceKind => onboard.createCounts[resourceKind] === 1)).toBe(true);
  }
});

test('down finds and deletes a compartment whose create response was lost', async () => {
  const dir = join(await createDirectory(), 'oracle');
  const onboard = new InMemoryOciOnboardGateway({ failAfterCreate: 'compartment' });
  const deps = makeDeps(dir, { onboard });
  await expect(oracleInit({ alertEmail: 'owner@example.com', yes: true }, deps)).rejects.toThrow(/after create/i);

  const result = await oracleDown({ yes: true }, deps);

  expect(result).toMatchObject({ status: 'DELETED' });
  expect(onboard.callLog.some(call => call.operation === 'find' && call.kind === 'compartment')).toBe(true);
  expect(onboard.callLog.filter(call => call.operation === 'delete').map(call => call.kind)).toEqual(['compartment']);
  expect(await readOracleStatus(dir)).toBeNull();
});

test('down drops a pending retry token when its resource was never created', async () => {
  const dir = join(await createDirectory(), 'oracle');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, 'state.json'), JSON.stringify({
    schemaVersion: 1,
    initId: `init_${'a'.repeat(32)}`,
    region: 'us-ashburn-1',
    alertEmail: 'owner@example.com',
    resources: { compartment: { retryToken: 'rt_never_created' } },
    ready: false,
  }), { mode: 0o600 });
  const onboard = new InMemoryOciOnboardGateway();

  const result = await oracleDown({ yes: true }, makeDeps(dir, { onboard }));

  expect(result).toMatchObject({ status: 'DELETED' });
  expect(onboard.callLog.some(call => call.operation === 'find' && call.kind === 'compartment')).toBe(true);
  expect(onboard.callLog.filter(call => call.operation === 'delete')).toEqual([]);
  expect(await readOracleStatus(dir)).toBeNull();
});

test('reuses a READY instance without duplicate resources and tears down in reverse order', async () => {
  const root = await createDirectory();
  const dir = join(root, 'oracle');
  const onboard = new InMemoryOciOnboardGateway();
  const compute = new InMemoryOciComputeGateway({
    ingressRules: [{ protocol: '6', source: '0.0.0.0/0', tcpMin: 22, tcpMax: 22 }],
  });
  const deps = makeDeps(dir, { onboard, compute });
  await oracleInit({ alertEmail: 'owner@example.com', yes: true }, deps);
  const counts = { ...onboard.createCounts };
  await oracleInit({ alertEmail: 'owner@example.com', yes: true }, deps);
  expect(onboard.createCounts).toEqual(counts);
  expect(compute.launchCount).toBe(1);

  const resourceIds = (await readOracleStatus(dir))!.resources;
  onboard.preDelete('subnet', resourceIds.subnet!);
  await mkdir(join(dir, 'oci'), { recursive: true, mode: 0o700 });
  await writeFile(join(dir, 'oci', 'config'), 'keep session', { mode: 0o600 });
  const deletionStart = onboard.callLog.length;
  const result = await oracleDown({ yes: true }, deps);
  expect(result).toMatchObject({ status: 'DELETED' });
  expect(onboard.callLog.slice(deletionStart).filter(call => call.operation === 'delete').map(call => call.kind))
    .toEqual([...ORACLE_RESOURCE_ORDER].reverse().filter(kind => kind !== 'budgetAlert'));
  const deletionCalls = onboard.callLog.slice(deletionStart);
  const selectRegionIndex = deletionCalls.findIndex(call =>
    call.operation === 'selectRegion' && call.region === 'us-ashburn-1',
  );
  const firstDeleteIndex = deletionCalls.findIndex(call => call.operation === 'delete');
  expect(selectRegionIndex).toBeGreaterThanOrEqual(0);
  expect(selectRegionIndex).toBeLessThan(firstDeleteIndex);
  expect(onboard.callLog.slice(deletionStart).filter(call =>
    call.kind === 'budgetAlert' && (call.operation === 'delete' || call.operation === 'waitDeleted'),
  )).toEqual([]);
  expect(await readOracleStatus(dir)).toBeNull();
  await expect(lstat(join(dir, 'oci', 'config'))).resolves.toBeDefined();
});

test('requires the saved region before deleting any Oracle resources', async () => {
  const dir = join(await createDirectory(), 'oracle');
  const onboard = new InMemoryOciOnboardGateway();
  const deps = makeDeps(dir, { onboard });
  await oracleInit({ alertEmail: 'owner@example.com', yes: true }, deps);

  const state = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')) as {
    region: string | null;
    resources: Record<string, { id: string }>;
  };
  state.region = null;
  state.resources = { subnet: state.resources.subnet! };
  await writeFile(join(dir, 'state.json'), JSON.stringify(state), { mode: 0o600 });

  const deletionStart = onboard.callLog.length;
  await expect(oracleDown({ yes: true }, deps)).rejects.toThrow('ORACLE_REGION_MISSING');
  expect(onboard.callLog.slice(deletionStart).some(call => call.operation === 'delete')).toBe(false);
});

test('clears ready state after worker teardown even when a network deletion fails', async () => {
  class FailingSubnetDeleteGateway extends InMemoryOciOnboardGateway {
    failSubnetDelete = false;

    override async delete(kind: Parameters<InMemoryOciOnboardGateway['delete']>[0], id: string) {
      if (this.failSubnetDelete && kind === 'subnet') throw new Error('SIMULATED_SUBNET_DELETE_FAILURE');
      await super.delete(kind, id);
    }
  }

  const dir = join(await createDirectory(), 'oracle');
  const onboard = new FailingSubnetDeleteGateway();
  const deps = makeDeps(dir, { onboard });
  await oracleInit({ alertEmail: 'owner@example.com', yes: true }, deps);
  onboard.failSubnetDelete = true;

  await expect(oracleDown({ yes: true }, deps)).rejects.toThrow('SIMULATED_SUBNET_DELETE_FAILURE');
  expect(await readOracleStatus(dir)).toMatchObject({ ready: false, publicIp: null });
});

test('keeps state when worker teardown detects a leaked boot volume', async () => {
  const dir = join(await createDirectory(), 'oracle');
  const compute = new InMemoryOciComputeGateway({
    ingressRules: [{ protocol: '6', source: '0.0.0.0/0', tcpMin: 22, tcpMax: 22 }],
  });
  const deps = makeDeps(dir, { compute });
  await oracleInit({ alertEmail: 'owner@example.com', yes: true }, deps);
  compute.injectOrphanBootVolume('oracle');

  await expect(oracleDown({ yes: true }, deps)).rejects.toThrow('LEAKED_RESOURCES_DETECTED');
  expect(await readOracleStatus(dir)).not.toBeNull();
});

test('reconciles a crash after instance launch without launching a duplicate', async () => {
  const dir = join(await createDirectory(), 'oracle');
  const compute = new InMemoryOciComputeGateway({
    ingressRules: [{ protocol: '6', source: '0.0.0.0/0', tcpMin: 22, tcpMax: 22 }],
    faultMode: 'CRASH_AFTER_CREATE',
  });
  const deps = makeDeps(dir, { compute });
  await expect(oracleInit({ alertEmail: 'owner@example.com', yes: true }, deps)).rejects.toThrow(
    /Simulated post-launch transport crash/,
  );
  compute.setFaultMode('NONE');
  await oracleInit({ alertEmail: 'owner@example.com', yes: true }, deps);
  expect(compute.launchCount).toBe(1);
  expect(await new OperationJournal(join(dir, 'journal')).listBlocking('oracle')).toEqual([]);
});

test('waits for quota and budget guardrails to propagate before provisioning', async () => {
  const dir = join(await createDirectory(), 'oracle');
  let visible = false;
  const sleeps: number[] = [];
  const deps = makeDeps(dir, {
    guardrailVisible: () => visible,
    sleep: async ms => {
      sleeps.push(ms);
      visible = true;
    },
  });

  await oracleInit({ alertEmail: 'owner@example.com', yes: true }, deps);
  expect(sleeps).toContain(10_000);
});

test('retries only A1 out-of-capacity across fitting availability domains', async () => {
  class FirstAdOutOfCapacityGateway extends InMemoryOciComputeGateway {
    override async launchInstance(params: Parameters<InMemoryOciComputeGateway['launchInstance']>[0]) {
      this.setFaultMode(params.availabilityDomain === 'AD-1' ? 'OUT_OF_CAPACITY' : 'NONE');
      return await super.launchInstance(params);
    }
  }
  const dir = join(await createDirectory(), 'oracle');
  const compute = new FirstAdOutOfCapacityGateway({
    ingressRules: [{ protocol: '6', source: '0.0.0.0/0', tcpMin: 22, tcpMax: 22 }],
  });

  const result = await oracleInit({ alertEmail: 'owner@example.com', yes: true }, makeDeps(dir, { compute }));

  expect(result).toMatchObject({ status: 'READY' });
  expect(compute.launchCount).toBe(1);
  expect((await compute.listInstances({ workspaceKey: 'oracle' }))[0]?.availabilityDomain).toBe('AD-2');
});

test('preserves the provisioned network and asks the user to retry when all ADs lack capacity', async () => {
  const dir = join(await createDirectory(), 'oracle');
  const compute = new InMemoryOciComputeGateway({
    ingressRules: [{ protocol: '6', source: '0.0.0.0/0', tcpMin: 22, tcpMax: 22 }],
    faultMode: 'OUT_OF_CAPACITY',
  });
  const onboard = new InMemoryOciOnboardGateway();

  await expect(
    oracleInit({ alertEmail: 'owner@example.com', yes: true }, makeDeps(dir, { compute, onboard })),
  ).rejects.toThrow('ORACLE_OUT_OF_CAPACITY');
  expect(compute.launchCount).toBe(0);
  expect(onboard.createCounts.subnet).toBe(1);
  expect((await readOracleStatus(dir))?.resources.subnet).toBeDefined();
});
