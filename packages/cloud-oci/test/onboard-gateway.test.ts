import { expect, test } from 'vitest';
import { evaluateQuotaStatements } from '../../cloud-readiness/src/oci-guardrails.js';
import {
  buildBudgetAlertDetails,
  buildBudgetDetails,
  buildCompartmentDetails,
  buildInternetGatewayDetails,
  buildQuotaDetails,
  buildQuotaStatements,
  buildRouteTableDetails,
  buildSecurityListDetails,
  buildSubnetDetails,
  buildVcnDetails,
  InMemoryOciOnboardGateway,
  ORACLE_RESOURCE_ORDER,
  selectUbuntuArmImage,
  type OracleResourceSpec,
} from '../src/onboard-gateway.js';

const tags = { 'agent-router-managed': 'true', 'agent-router-init': 'init_1234' };

test('builds exactly the scoped Always Free quota statements', () => {
  const statements = buildQuotaStatements('agent-router');

  expect(statements).toEqual([
    'zero compute-core quotas in compartment agent-router',
    'set compute-core quota standard-a1-core-count to 2 in compartment agent-router',
    'set compute-memory quota standard-a1-memory-count to 12 in compartment agent-router',
    'set block-storage quota total-storage-gb to 50 in compartment agent-router',
  ]);
  expect(evaluateQuotaStatements(statements, 'agent-router')).toEqual({
    status: 'VERIFIED',
    zeroedOtherComputeShapes: true,
    maxA1Ocpus: 2,
    maxA1MemoryGb: 12,
    maxStorageGb: 50,
  });
});

test('builds internet SSH-only ingress and all-protocol egress rules', () => {
  const details = buildSecurityListDetails('compartment-id', 'vcn-id', tags);

  expect(details.ingressSecurityRules).toEqual([
    {
      protocol: '6',
      source: '0.0.0.0/0',
      sourceType: 'CIDR_BLOCK',
      tcpOptions: { destinationPortRange: { min: 22, max: 22 } },
    },
  ]);
  expect(details.egressSecurityRules).toEqual([
    {
      protocol: 'all',
      destination: '0.0.0.0/0',
      destinationType: 'CIDR_BLOCK',
    },
  ]);
  expect(details.freeformTags).toEqual(tags);
});

test('builds the default internet route to the selected internet gateway', () => {
  expect(buildRouteTableDetails('compartment-id', 'vcn-id', 'igw-id', tags)).toEqual({
    compartmentId: 'compartment-id',
    displayName: 'agent-router',
    vcnId: 'vcn-id',
    routeRules: [
      {
        destination: '0.0.0.0/0',
        destinationType: 'CIDR_BLOCK',
        networkEntityId: 'igw-id',
      },
    ],
    freeformTags: tags,
  });
});

test('builds a public subnet using the selected route table and security list', () => {
  expect(buildSubnetDetails('compartment-id', 'vcn-id', 'route-id', 'security-id', tags)).toEqual({
    compartmentId: 'compartment-id',
    vcnId: 'vcn-id',
    displayName: 'agent-router',
    cidrBlock: '10.0.0.0/24',
    prohibitPublicIpOnVnic: false,
    routeTableId: 'route-id',
    securityListIds: ['security-id'],
    freeformTags: tags,
  });
});

test('targets the monthly one-dollar budget at the child compartment and builds an absolute actual alert', () => {
  expect(buildBudgetDetails('tenancy-id', 'compartment-id', tags)).toEqual({
    compartmentId: 'tenancy-id',
    displayName: 'agent-router',
    amount: 1,
    resetPeriod: 'MONTHLY',
    targetType: 'COMPARTMENT',
    targets: ['compartment-id'],
    freeformTags: tags,
  });
  expect(buildBudgetAlertDetails('owner@example.com', tags)).toEqual({
    displayName: 'agent-router-alert',
    type: 'ACTUAL',
    threshold: 1,
    thresholdType: 'ABSOLUTE',
    recipients: 'owner@example.com',
    freeformTags: tags,
  });
});

test('parents the compartment and quota under the tenancy and includes ownership tags', () => {
  expect(buildCompartmentDetails('tenancy-id', 'test description', tags)).toEqual({
    compartmentId: 'tenancy-id',
    name: 'agent-router',
    description: 'test description',
    freeformTags: tags,
  });
  expect(buildQuotaDetails('tenancy-id', tags)).toEqual({
    compartmentId: 'tenancy-id',
    name: 'agent-router-free-tier',
    description: 'Agent Router Always Free resource quotas',
    statements: buildQuotaStatements('agent-router'),
    freeformTags: tags,
  });
});

test('builds the VCN and enabled internet gateway inside the child compartment', () => {
  expect(buildVcnDetails('compartment-id', tags)).toEqual({
    compartmentId: 'compartment-id',
    displayName: 'agent-router',
    cidrBlock: '10.0.0.0/16',
    freeformTags: tags,
  });
  expect(buildInternetGatewayDetails('compartment-id', 'vcn-id', tags)).toEqual({
    compartmentId: 'compartment-id',
    vcnId: 'vcn-id',
    displayName: 'agent-router',
    isEnabled: true,
    freeformTags: tags,
  });
});

test('selects only a standard Ubuntu 24.04 Arm image name and fails closed when absent', () => {
  const selected = selectUbuntuArmImage([
    { id: 'minimal', displayName: 'Canonical-Ubuntu-24.04-aarch64-2025.12.01-2-Minimal' },
    { id: 'wrong-shape-name', displayName: 'Canonical-Ubuntu-24.04-aarch64-2025.12.01-latest' },
    { id: 'latest', displayName: 'Canonical-Ubuntu-24.04-aarch64-2025.12.01-1' },
    { id: 'older', displayName: 'Canonical-Ubuntu-24.04-aarch64-2025.11.01-5' },
  ]);

  expect(selected).toEqual({
    id: 'latest',
    displayName: 'Canonical-Ubuntu-24.04-aarch64-2025.12.01-1',
  });
  expect(() => selectUbuntuArmImage([])).toThrow('ORACLE_IMAGE_NOT_FOUND');
});

test('uses retry-token idempotency and records an after-create failure for recovery', async () => {
  const gateway = new InMemoryOciOnboardGateway({ failAfterCreate: 'compartment' });
  const spec: OracleResourceSpec = {
    kind: 'compartment',
    name: 'agent-router',
    description: 'Agent Router test compartment',
  };

  await expect(gateway.create(spec, tags, 'retry-1')).rejects.toThrow(/after create/i);
  const retryId = await gateway.create(spec, tags, 'retry-1');
  const found = await gateway.find(spec, 'init_1234');

  expect(found).toEqual({ managed: [retryId], unmanagedNameClash: false });
  expect(gateway.createCounts.compartment).toBe(1);
  expect(gateway.callLog.filter(call => call.operation === 'create')).toHaveLength(2);
  expect(gateway.callLog[0]).toMatchObject({ retryToken: 'retry-1', tags });
});

test('detects unmanaged names and treats pre-deleted resources as absent', async () => {
  const gateway = new InMemoryOciOnboardGateway();
  const spec: OracleResourceSpec = {
    kind: 'compartment',
    name: 'agent-router',
    description: 'Agent Router test compartment',
  };
  gateway.seedUnmanagedCompartment();
  expect(await gateway.find(spec, 'init_1234')).toEqual({
    managed: [],
    unmanagedNameClash: true,
  });

  const managedId = await gateway.create(spec, tags, 'retry-2');
  gateway.preDelete('compartment', managedId);
  expect(await gateway.find(spec, 'init_1234')).toEqual({
    managed: [],
    unmanagedNameClash: true,
  });
  await expect(gateway.delete('compartment', managedId)).resolves.toBeUndefined();
  await expect(gateway.waitDeleted('compartment', managedId)).resolves.toBeUndefined();
});

test('budget alerts are removed only with their parent budget', async () => {
  const gateway = new InMemoryOciOnboardGateway();
  await expect(gateway.delete('budgetAlert', 'alert-id')).rejects.toThrow('ORACLE_UNSUPPORTED_DELETE');
  await expect(gateway.waitDeleted('budgetAlert', 'alert-id')).resolves.toBeUndefined();
  expect(gateway.callLog).toEqual([]);
});

test('defines the ordered onboarding resources', () => {
  expect(ORACLE_RESOURCE_ORDER).toEqual([
    'compartment',
    'quota',
    'budget',
    'budgetAlert',
    'vcn',
    'internetGateway',
    'routeTable',
    'securityList',
    'subnet',
  ]);
});
