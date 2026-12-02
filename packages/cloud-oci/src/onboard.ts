import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { OperationJournal } from '../../cli/src/journal.js';
import { checkedDirectory } from '../../cloud-readiness/src/oci-connection.js';
import { evaluateOciPaygGuardrails, inspectOciGuardrails, type OciGuardrailReader, type OciGuardrailReport } from '../../cloud-readiness/src/oci-guardrails.js';
import { inspectOci, type OciReader } from '../../cloud-readiness/src/oci-inspect.js';
import { previewOciDeployment } from '../../cloud-readiness/src/oci-plan.js';
import type { DeploymentRequest, OciInspection } from '../../cloud-readiness/src/oci-report.js';
import { setupHost, type SetupHostOptions, type SetupHostResult } from '../../host-ssh/src/setup.js';
import { waitForOracleSsh } from '../../host-ssh/src/oracle-readiness.js';
import { encodeSshHostCloudInitBase64 } from './cloud-init.js';
import { ORACLE_RESOURCE_ORDER, buildQuotaStatements, type OciOnboardGateway, type OracleResourceKind, type OracleResourceSpec } from './onboard-gateway.js';
import { OciWorkerProvisioner, type OciComputeGateway } from './provider.js';

const execFileAsync = promisify(execFile);
export const oracleAlertEmailSchema = z.string().regex(/^[^@\s,]+@[^@\s,]+\.[^@\s,]+$/);
const resourceStateSchema = z.object({ retryToken: z.string().min(1), id: z.string().min(1).optional() });
const stateSchema = z.object({
  schemaVersion: z.literal(1),
  initId: z.string().regex(/^init_[a-f0-9]{32}$/),
  region: z.string().nullable(),
  alertEmail: oracleAlertEmailSchema,
  resources: z.record(z.string(), resourceStateSchema),
  image: z.object({ id: z.string(), displayName: z.string() }).optional(),
  instance: z.object({ availabilityDomain: z.string().optional(), publicIp: z.string().optional() }).optional(),
  ready: z.boolean(),
});
type OracleState = z.infer<typeof stateSchema>;

export interface OracleDeps {
  dir: string;
  onboard: OciOnboardGateway;
  inspectReader: OciReader;
  createGuardrailReader(compartmentId: string): { reader: OciGuardrailReader; close(): void };
  createCompute(compartmentId: string): { gateway: OciComputeGateway; close(): void };
  confirm(lines: string[]): Promise<boolean>;
  keygen(path: string, comment: string): Promise<void>;
  waitForSsh(target: string, options: { identityFile: string; knownHostsFile: string }): Promise<void>;
  setup(options: SetupHostOptions): Promise<SetupHostResult>;
  log(line: string): void;
  now?(): Date;
  sleep?(ms: number): Promise<void>;
}

function oracleDirectory(path?: string): string {
  return resolve(path ?? join(homedir(), '.agent-router', 'oracle'));
}

async function ensureDirectory(path: string): Promise<string> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const directory = await checkedDirectory(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.()) {
    throw new Error('Oracle state directory must be an owner-owned real directory');
  }
  await chmod(directory, 0o700);
  return directory;
}

async function readState(dir: string): Promise<OracleState | null> {
  const file = join(dir, 'state.json');
  let stat;
  try {
    stat = await lstat(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid?.()) {
    throw new Error('ORACLE_STATE_UNSAFE');
  }
  const handle = await open(file, 'r');
  try {
    const current = await handle.stat();
    if (!current.isFile()) throw new Error('ORACLE_STATE_UNSAFE');
    await chmod(file, 0o600);
    return stateSchema.parse(JSON.parse(await handle.readFile('utf8'))) as OracleState;
  } finally {
    await handle.close();
  }
}

async function writeState(dir: string, state: OracleState): Promise<void> {
  const validated = stateSchema.parse(state);
  const file = join(dir, 'state.json');
  const temporary = join(dir, `.state-${randomBytes(8).toString('hex')}.tmp`);
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(validated, null, 2)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, file);
  const directory = await open(dir, 'r');
  try { await directory.sync(); } finally { await directory.close(); }
}

function newState(alertEmail: string): OracleState {
  return {
    schemaVersion: 1,
    initId: `init_${randomBytes(16).toString('hex')}`,
    region: null,
    alertEmail,
    resources: {},
    ready: false,
  };
}

const request: DeploymentRequest = { ocpus: 2, memoryGb: 12, bootGb: 50, additionalInstances: 1 };

function resourceSpec(kind: OracleResourceKind, state: OracleState, tenancyId: string): OracleResourceSpec {
  const id = (resource: OracleResourceKind) => state.resources[resource]?.id;
  const compartmentId = id('compartment');
  const vcnId = id('vcn');
  switch (kind) {
    case 'compartment': return { kind, name: 'agent-router', description: 'Agent Router Always Free resources' };
    case 'quota': return { kind, name: 'agent-router-free-tier', statements: buildQuotaStatements('agent-router') };
    case 'budget': return { kind, displayName: 'agent-router', targetCompartmentId: compartmentId ?? tenancyId, amount: 1 };
    case 'budgetAlert': return { kind, displayName: 'agent-router-alert', budgetId: id('budget')!, thresholdAbsolute: 1, recipients: state.alertEmail };
    case 'vcn': return { kind, compartmentId: compartmentId!, displayName: 'agent-router', cidrBlock: '10.0.0.0/16' };
    case 'internetGateway': return { kind, compartmentId: compartmentId!, vcnId: vcnId!, displayName: 'agent-router' };
    case 'routeTable': return { kind, compartmentId: compartmentId!, vcnId: vcnId!, displayName: 'agent-router', internetGatewayId: id('internetGateway')! };
    case 'securityList': return { kind, compartmentId: compartmentId!, vcnId: vcnId!, displayName: 'agent-router-ssh' };
    case 'subnet': return { kind, compartmentId: compartmentId!, vcnId: vcnId!, displayName: 'agent-router', cidrBlock: '10.0.0.0/24', routeTableId: id('routeTable')!, securityListId: id('securityList')! };
  }
}

function resourceDependenciesReady(kind: OracleResourceKind, state: OracleState): boolean {
  const id = (resource: OracleResourceKind) => state.resources[resource]?.id;
  switch (kind) {
    case 'compartment':
    case 'quota':
      return true;
    case 'budget':
    case 'vcn':
      return Boolean(id('compartment'));
    case 'budgetAlert':
      return Boolean(id('budget'));
    case 'internetGateway':
    case 'securityList':
      return Boolean(id('compartment') && id('vcn'));
    case 'routeTable':
      return Boolean(id('compartment') && id('vcn') && id('internetGateway'));
    case 'subnet':
      return Boolean(id('compartment') && id('vcn') && id('routeTable') && id('securityList'));
  }
}

function fittingAvailabilityDomains(inspections: OciInspection[], now: () => Date): OciInspection[] {
  return inspections.filter(inspection => previewOciDeployment(inspection, request, now()).status === 'QUOTA_FITS');
}

function assertNoOtherA1Instances(inspection: OciInspection): void {
  const regionalMetrics = [
    inspection.metrics.a1RegionalOcpus,
    inspection.metrics.a1RegionalMemoryGb,
  ];
  if (regionalMetrics.some(metric => metric.status !== 'KNOWN' || metric.used !== 0)) {
    throw new Error(
      'ORACLE_A1_ALREADY_IN_USE: other A1 instances in this tenancy would push usage past the Always Free allowance',
    );
  }
}

async function inspectGuardrails(
  deps: OracleDeps,
  compartmentId: string,
  inspection: OciInspection,
  existingInstance = false,
) {
  const reader = deps.createGuardrailReader(compartmentId);
  try {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const now = deps.now?.() ?? new Date();
      const report = await inspectOciGuardrails(reader.reader, 'agent-router', now);
      const evaluation = evaluateOciPaygGuardrails(inspection, report, request, now);
      const capacityBlockers = existingInstance
        ? new Set(previewOciDeployment(inspection, request, now).blockers)
        : new Set<string>();
      const blockers = evaluation.blockers.filter(reason => !capacityBlockers.has(reason));
      if (blockers.length === 0) return report;
      if (attempt < 5) await (deps.sleep?.(10_000) ?? new Promise(resolve => setTimeout(resolve, 10_000)));
      else throw new Error(`GUARDRAILS_BLOCKED: ${blockers.join(', ')}`);
    }
    throw new Error('GUARDRAILS_BLOCKED');
  } finally {
    reader.close();
  }
}

async function ensureKeyPair(dir: string, name: string, comment: string, keygen: OracleDeps['keygen']) {
  const privatePath = join(dir, name);
  const publicPath = `${privatePath}.pub`;
  const exists = async (path: string) => {
    try { await lstat(path); return true; } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
  };
  const privateExists = await exists(privatePath);
  const publicExists = await exists(publicPath);
  if (!privateExists && !publicExists) await keygen(privatePath, comment);
  else if (privateExists !== publicExists) throw new Error('ORACLE_KEYPAIR_INCOMPLETE');
  await chmod(privatePath, 0o600);
  await chmod(publicPath, 0o600);
  return { privatePath, publicPath, publicKey: (await readFile(publicPath, 'utf8')).trim() };
}

export async function oracleInit(
  input: { alertEmail: string; claudeToken?: string; yes?: boolean; region?: string },
  deps: OracleDeps,
) {
  const computeRef: { current?: ReturnType<OracleDeps['createCompute']> } = {};
  try {
    return await runOracleInit(input, deps, computeRef);
  } finally {
    computeRef.current?.close();
  }
}

async function runOracleInit(
  input: { alertEmail: string; claudeToken?: string; yes?: boolean; region?: string },
  deps: OracleDeps,
  computeRef: { current?: ReturnType<OracleDeps['createCompute']> },
) {
  const alertEmail = oracleAlertEmailSchema.parse(input.alertEmail);
  const dir = await ensureDirectory(oracleDirectory(deps.dir));
  const state = (await readState(dir)) ?? newState(alertEmail);
  state.alertEmail = alertEmail;
  deps.log('Inspecting Oracle home region and Always Free A1 capacity...');
  const home = await inspectOci(deps.inspectReader, input.region ? { region: input.region } : {});
  if (!home.homeRegion || home.issues.includes('REGION_NOT_HOME')) {
    throw new Error(`ORACLE_FREE_TIER_UNAVAILABLE: ${home.issues.join(', ') || 'HOME_REGION_UNKNOWN'}`);
  }
  deps.inspectReader.selectRegion(home.homeRegion);
  let instance: Awaited<ReturnType<OciComputeGateway['listInstances']>>[number] | undefined;
  if (state.resources.compartment?.id && state.region) {
    const compute = computeRef.current ??= deps.createCompute(state.resources.compartment.id);
    compute.gateway.selectRegion(state.region);
    const provisioner = new OciWorkerProvisioner({
      journal: new OperationJournal(join(dir, 'journal')),
      gateway: compute.gateway,
    });
    const blocking = (await new OperationJournal(join(dir, 'journal')).listBlocking('oracle'))
      .filter(record => record.kind === 'PROVISION');
    if (blocking.length) await provisioner.reconcile('oracle');
    const active = (await compute.gateway.listInstances({ workspaceKey: 'oracle' })).filter(
      value => value.lifecycleState !== 'TERMINATED' && value.lifecycleState !== 'TERMINATING',
    );
    if (active.length > 1) throw new Error('ORACLE_AMBIGUOUS_INSTANCE');
    instance = active[0];
  }
  if (!instance) assertNoOtherA1Instances(home);
  const domains = instance ? [] : await deps.inspectReader.domains();
  const inspections: OciInspection[] = [];
  if (!instance) {
    for (const domain of domains) inspections.push(await inspectOci(deps.inspectReader, {
      region: home.homeRegion,
      availabilityDomain: domain,
    }));
    for (const inspection of inspections) assertNoOtherA1Instances(inspection);
  }
  const fitting = instance ? [] : fittingAvailabilityDomains(inspections, () => deps.now?.() ?? new Date());
  if (!instance && fitting.length === 0) {
    const blockers = [...new Set(inspections.flatMap(value => previewOciDeployment(value, request, deps.now?.() ?? new Date()).blockers))];
    throw new Error(`ORACLE_FREE_TIER_UNAVAILABLE: ${blockers.join(', ') || 'NO_FITTING_AVAILABILITY_DOMAIN'}`);
  }
  state.region ??= home.homeRegion;
  await writeState(dir, state);
  deps.onboard.selectRegion(state.region);
  deps.log(`Using Oracle home region ${state.region}.`);

  const tenancyId = deps.onboard.tenancyId();
  for (const kind of ['compartment', 'quota', 'budget'] as const) {
    const found = await deps.onboard.find(resourceSpec(kind, state, tenancyId), state.initId);
    if (!state.resources[kind]?.id && found.managed.length === 0 && found.unmanagedNameClash) {
      throw new Error(`ORACLE_${kind === 'compartment' ? 'COMPARTMENT' : kind.toUpperCase()}_NAME_TAKEN`);
    }
  }

  const allSaved = ORACLE_RESOURCE_ORDER.every(kind => Boolean(state.resources[kind]?.id));
  if (!input.yes && !allSaved) {
    const approved = await deps.confirm([
      'Create an Oracle Always Free VM.Standard.A1.Flex instance (2 OCPU / 12 GB / 50 GB boot) using Ubuntu 24.04 Arm.',
      'Create a public IP and open SSH port 22 to the internet; login is key-only, with no root or password access.',
      `Create a $1 monthly budget alert sent to ${alertEmail}.`,
      'Create the compartment, quota, budget, VCN, internet gateway, route table, security list, and subnet.',
    ]);
    if (!approved) return { status: 'CANCELLED' as const };
  }

  const tags = { 'agent-router-managed': 'true', 'agent-router-init': state.initId };
  for (const kind of ORACLE_RESOURCE_ORDER) {
    if (state.resources[kind]?.id) continue;
    deps.log(`Ensuring Oracle ${kind} resource...`);
    const spec = resourceSpec(kind, state, tenancyId);
    const found = await deps.onboard.find(spec, state.initId);
    if (found.managed.length > 1) throw new Error(`ORACLE_AMBIGUOUS_RESOURCE: ${kind}`);
    if (found.managed.length === 1) {
      state.resources[kind] = { retryToken: state.resources[kind]?.retryToken ?? `rt_${randomBytes(16).toString('hex')}`, id: found.managed[0]! };
      await writeState(dir, state);
      await deps.onboard.waitReady(kind, found.managed[0]!);
      continue;
    }
    const retryToken = state.resources[kind]?.retryToken ?? `rt_${randomBytes(16).toString('hex')}`;
    state.resources[kind] = { retryToken };
    await writeState(dir, state);
    const id = await deps.onboard.create(spec, tags, retryToken);
    state.resources[kind] = { retryToken, id };
    await writeState(dir, state);
    await deps.onboard.waitReady(kind, id);
  }

  const compartmentId = state.resources.compartment!.id!;
  deps.log('Verifying Oracle quota and budget guardrails...');
  await inspectGuardrails(deps, compartmentId, instance ? home : fitting[0]!, Boolean(instance));
  const sshDir = join(dir, 'ssh');
  await mkdir(sshDir, { recursive: true, mode: 0o700 });
  await chmod(sshDir, 0o700);
  const clientKeys = await ensureKeyPair(sshDir, 'id_ed25519', 'agent-router-oracle-client', deps.keygen);
  deps.log('Preparing pinned SSH host identity...');
  let hostPublicKey: string;
  const hostPrivatePath = join(sshDir, 'host_ed25519');
  const hostPublicPath = `${hostPrivatePath}.pub`;
  if (state.instance?.publicIp && await lstat(hostPublicPath).then(() => true, () => false)) {
    hostPublicKey = (await readFile(hostPublicPath, 'utf8')).trim();
  } else {
    hostPublicKey = (await ensureKeyPair(sshDir, 'host_ed25519', 'agent-router-oracle-host', deps.keygen)).publicKey;
  }
  if (!state.image) deps.log('Selecting the latest Ubuntu 24.04 Arm image...');
  state.image ??= await deps.onboard.findUbuntuArmImage();
  await writeState(dir, state);

  const journal = new OperationJournal(join(dir, 'journal'));
  const compute = computeRef.current ??= deps.createCompute(compartmentId);
  compute.gateway.selectRegion(state.region!);
  const provisioner = new OciWorkerProvisioner({ journal, gateway: compute.gateway });
  if (!instance) {
    const blocking = (await journal.listBlocking('oracle')).filter(record => record.kind === 'PROVISION');
    if (blocking.length) await provisioner.reconcile('oracle');
    const active = (await compute.gateway.listInstances({ workspaceKey: 'oracle' })).filter(
      value => value.lifecycleState !== 'TERMINATED' && value.lifecycleState !== 'TERMINATING',
    );
    if (active.length > 1) throw new Error('ORACLE_AMBIGUOUS_INSTANCE');
    instance = active[0];
  }
  if (!instance) {
    const preferred = state.instance?.availabilityDomain;
    const candidates = [...fitting].sort((a, b) =>
      (a.availabilityDomain === preferred ? -1 : 0) - (b.availabilityDomain === preferred ? -1 : 0),
    );
    let provisioned = false;
    for (const candidate of candidates) {
      const fullAvailabilityDomain = domains.find(domain => domain.endsWith(candidate.availabilityDomain ?? ''));
      if (!fullAvailabilityDomain) continue;
      const fresh = await inspectOci(deps.inspectReader, {
        region: state.region!,
        availabilityDomain: fullAvailabilityDomain,
      });
      assertNoOtherA1Instances(fresh);
      if (previewOciDeployment(fresh, request, deps.now?.() ?? new Date()).status !== 'QUOTA_FITS') continue;
      const guardrails = await inspectGuardrails(deps, compartmentId, fresh);
      deps.log(`Provisioning VM.Standard.A1.Flex in ${candidate.availabilityDomain}...`);
      state.instance = { availabilityDomain: fresh.availabilityDomain ?? undefined };
      await writeState(dir, state);
      const result = await provisioner.provision({
        workspaceKey: 'oracle',
        access: 'public-ssh',
        cloudInit: { userDataBase64: encodeSshHostCloudInitBase64({
          sshAuthorizedKey: clientKeys.publicKey,
          hostKeyPrivate: await readFile(hostPrivatePath, 'utf8'),
          hostKeyPublic: hostPublicKey,
        }) },
        request,
        subnetRef: state.resources.subnet!.id!,
        imageRef: state.image.id,
        inspection: fresh,
        guardrails,
        now: deps.now?.() ?? new Date(),
      });
      if (result.status === 'OUT_OF_CAPACITY') continue;
      provisioned = true;
      break;
    }
    if (!provisioned) {
      throw new Error(`ORACLE_OUT_OF_CAPACITY: Oracle has no free Arm capacity in ${state.region} right now. Nothing billable was created; run agent-router init again later.`);
    }
  }

  let publicIp: string | null = null;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const instances = await compute.gateway.listInstances({ workspaceKey: 'oracle' });
    instance = instances.find(value => value.lifecycleState !== 'TERMINATED' && value.lifecycleState !== 'TERMINATING');
    if (instance?.lifecycleState === 'RUNNING') publicIp = await compute.gateway.getInstancePublicIp(instance.instanceId);
    if (instance?.lifecycleState === 'RUNNING' && publicIp) break;
    await (deps.sleep?.(5_000) ?? new Promise(resolve => setTimeout(resolve, 5_000)));
  }
  if (!instance || instance.lifecycleState !== 'RUNNING' || !publicIp) throw new Error('ORACLE_PUBLIC_IP_NOT_READY');
  state.instance = { availabilityDomain: instance.availabilityDomain, publicIp };
  await writeState(dir, state);
  const hostPublic = hostPublicKey;
  const knownHostsFile = join(sshDir, 'known_hosts');
  await writeFile(knownHostsFile, `${publicIp} ${hostPublic}\n`, { mode: 0o600 });
  await chmod(knownHostsFile, 0o600);
  await rm(hostPrivatePath, { force: true });
  const target = `agentrouter@${publicIp}`;
  deps.log('Waiting for pinned SSH and cloud-init readiness...');
  await deps.waitForSsh(target, { identityFile: clientKeys.privatePath, knownHostsFile });
  deps.log('Installing Claude Code and starting the remote session...');
  const setupResult = await deps.setup({
    target,
    agent: 'claude-code',
    ...(input.claudeToken !== undefined ? { claudeToken: input.claudeToken } : {}),
    identityFile: clientKeys.privatePath,
    knownHostsFile,
  });
  state.ready = true;
  await writeState(dir, state);
  return {
    status: 'READY' as const,
    publicIp,
    region: state.region!,
    sessionState: setupResult.sessionState,
    connect: 'agent-router connect',
  };
}

export async function oracleDown(input: { yes?: boolean }, deps: OracleDeps) {
  const dir = await ensureDirectory(oracleDirectory(deps.dir));
  const state = await readState(dir);
  if (!state) return { status: 'NOTHING_TO_DELETE' as const };
  const resourcesToDelete = [...ORACLE_RESOURCE_ORDER].reverse().flatMap(kind => {
    const id = state.resources[kind]?.id;
    return id ? [`${kind}: ${id}`] : [];
  });
  if (!input.yes && !(await deps.confirm([
    'Delete the Oracle VM, budget, quota, and all Agent Router network resources?',
    ...resourcesToDelete,
  ]))) {
    return { status: 'CANCELLED' as const };
  }
  const hasResourceEntries = ORACLE_RESOURCE_ORDER.some(kind => Boolean(state.resources[kind]));
  if (hasResourceEntries) {
    if (!state.region) throw new Error('ORACLE_REGION_MISSING');
    deps.onboard.selectRegion(state.region);
  }
  const tenancyId = deps.onboard.tenancyId();
  for (const kind of ORACLE_RESOURCE_ORDER) {
    const resource = state.resources[kind];
    if (!resource || resource.id) continue;
    if (!resourceDependenciesReady(kind, state)) {
      delete state.resources[kind];
      await writeState(dir, state);
      continue;
    }
    const found = await deps.onboard.find(resourceSpec(kind, state, tenancyId), state.initId);
    if (found.managed.length > 1) throw new Error(`ORACLE_AMBIGUOUS_RESOURCE: ${kind}`);
    if (found.managed.length === 1) {
      state.resources[kind] = { ...resource, id: found.managed[0]! };
    } else {
      delete state.resources[kind];
    }
    await writeState(dir, state);
  }
  const compartmentId = state.resources.compartment?.id;
  if (compartmentId) {
    deps.log('Tearing down the Oracle worker and checking for leaked resources...');
    const compute = deps.createCompute(compartmentId);
    try {
      if (!state.region) throw new Error('ORACLE_REGION_MISSING');
      compute.gateway.selectRegion(state.region);
      await new OciWorkerProvisioner({ journal: new OperationJournal(join(dir, 'journal')), gateway: compute.gateway }).teardown('oracle');
      state.ready = false;
      delete state.instance;
      await writeState(dir, state);
    } finally { compute.close(); }
  }
  for (const kind of [...ORACLE_RESOURCE_ORDER].reverse()) {
    const id = state.resources[kind]?.id;
    if (!id) continue;
    if (kind === 'budgetAlert') continue;
    deps.log(`Deleting Oracle ${kind} resource...`);
    try {
      await deps.onboard.delete(kind, id);
      await deps.onboard.waitDeleted(kind, id);
    } catch (err) {
      if (kind === 'compartment') {
        return { status: 'DELETE_FAILED' as const, compartment: 'DELETE_FAILED', guidance: 'Retry agent-router down after Oracle finishes deleting the compartment.' };
      }
      throw err;
    }
    delete state.resources[kind];
    if (kind === 'budget') delete state.resources.budgetAlert;
    await writeState(dir, state);
  }
  await rm(join(dir, 'state.json'), { force: true });
  await rm(join(dir, 'ssh'), { recursive: true, force: true });
  await rm(join(dir, 'journal'), { recursive: true, force: true });
  return { status: 'DELETED' as const };
}

export async function readOracleStatus(path?: string) {
  const dir = oracleDirectory(path);
  try { await checkedDirectory(dir); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const state = await readState(dir);
  if (!state) return null;
  return {
    region: state.region,
    publicIp: state.instance?.publicIp ?? null,
    ready: state.ready,
    resources: Object.fromEntries(ORACLE_RESOURCE_ORDER.flatMap(kind =>
      state.resources[kind]?.id ? [[kind, state.resources[kind]!.id!]] : [],
    )) as Partial<Record<OracleResourceKind, string>>,
  };
}

export async function defaultOracleKeygen(path: string, comment: string): Promise<void> {
  await execFileAsync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-q', '-f', path, '-C', comment]);
}

export const defaultOracleSetup = setupHost;
export const defaultOracleWaitForSsh = waitForOracleSsh;
