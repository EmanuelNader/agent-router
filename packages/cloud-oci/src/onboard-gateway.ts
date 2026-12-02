export const ORACLE_RESOURCE_ORDER = [
  'compartment',
  'quota',
  'budget',
  'budgetAlert',
  'vcn',
  'internetGateway',
  'routeTable',
  'securityList',
  'subnet',
] as const;

export type OracleResourceKind = (typeof ORACLE_RESOURCE_ORDER)[number];

export type OracleResourceSpec =
  | { kind: 'compartment'; name: 'agent-router'; description: string }
  | { kind: 'quota'; name: 'agent-router-free-tier'; statements: string[] }
  | { kind: 'budget'; displayName: 'agent-router'; targetCompartmentId: string; amount: 1 }
  | {
      kind: 'budgetAlert';
      displayName: 'agent-router-alert';
      budgetId: string;
      thresholdAbsolute: 1;
      recipients: string;
    }
  | { kind: 'vcn'; compartmentId: string; displayName: 'agent-router'; cidrBlock: '10.0.0.0/16' }
  | { kind: 'internetGateway'; compartmentId: string; vcnId: string; displayName: 'agent-router' }
  | {
      kind: 'routeTable';
      compartmentId: string;
      vcnId: string;
      displayName: 'agent-router';
      internetGatewayId: string;
    }
  | { kind: 'securityList'; compartmentId: string; vcnId: string; displayName: 'agent-router-ssh' }
  | {
      kind: 'subnet';
      compartmentId: string;
      vcnId: string;
      displayName: 'agent-router';
      cidrBlock: '10.0.0.0/24';
      routeTableId: string;
      securityListId: string;
    };

export interface OciOnboardGateway {
  tenancyId(): string;
  selectRegion(region: string): void;
  find(spec: OracleResourceSpec, initId: string): Promise<{ managed: string[]; unmanagedNameClash: boolean }>;
  create(spec: OracleResourceSpec, tags: Record<string, string>, opcRetryToken: string): Promise<string>;
  waitReady(kind: OracleResourceKind, id: string): Promise<void>;
  delete(kind: OracleResourceKind, id: string): Promise<void>;
  waitDeleted(kind: OracleResourceKind, id: string): Promise<void>;
  findUbuntuArmImage(): Promise<{ id: string; displayName: string }>;
}

export function buildQuotaStatements(compartmentName: string): string[] {
  return [
    `zero compute-core quotas in compartment ${compartmentName}`,
    `set compute-core quota standard-a1-core-count to 2 in compartment ${compartmentName}`,
    `set compute-memory quota standard-a1-memory-count to 12 in compartment ${compartmentName}`,
    `set block-storage quota total-storage-gb to 50 in compartment ${compartmentName}`,
  ];
}

export function buildCompartmentDetails(
  tenancyId: string,
  description: string,
  freeformTags: Record<string, string> = {},
) {
  return {
    compartmentId: tenancyId,
    name: 'agent-router',
    description,
    freeformTags: { ...freeformTags },
  };
}

export function buildQuotaDetails(
  tenancyId: string,
  freeformTags: Record<string, string> = {},
  statements: string[] = buildQuotaStatements('agent-router'),
) {
  return {
    compartmentId: tenancyId,
    name: 'agent-router-free-tier',
    description: 'Agent Router Always Free resource quotas',
    statements: [...statements],
    freeformTags: { ...freeformTags },
  };
}

export function buildBudgetDetails(
  tenancyId: string,
  targetCompartmentId: string,
  freeformTags: Record<string, string> = {},
) {
  return {
    compartmentId: tenancyId,
    displayName: 'agent-router',
    amount: 1,
    resetPeriod: 'MONTHLY',
    targetType: 'COMPARTMENT',
    targets: [targetCompartmentId],
    freeformTags: { ...freeformTags },
  };
}

export function buildBudgetAlertDetails(recipients: string, freeformTags: Record<string, string> = {}) {
  return {
    displayName: 'agent-router-alert',
    type: 'ACTUAL',
    threshold: 1,
    thresholdType: 'ABSOLUTE',
    recipients,
    freeformTags: { ...freeformTags },
  };
}

export function buildVcnDetails(compartmentId: string, freeformTags: Record<string, string> = {}) {
  return {
    compartmentId,
    displayName: 'agent-router',
    cidrBlock: '10.0.0.0/16',
    freeformTags: { ...freeformTags },
  };
}

export function buildInternetGatewayDetails(
  compartmentId: string,
  vcnId: string,
  freeformTags: Record<string, string> = {},
) {
  return {
    compartmentId,
    vcnId,
    displayName: 'agent-router',
    isEnabled: true,
    freeformTags: { ...freeformTags },
  };
}

export function buildRouteTableDetails(
  compartmentId: string,
  vcnId: string,
  internetGatewayId: string,
  freeformTags: Record<string, string> = {},
) {
  return {
    compartmentId,
    displayName: 'agent-router',
    vcnId,
    routeRules: [
      {
        destination: '0.0.0.0/0',
        destinationType: 'CIDR_BLOCK',
        networkEntityId: internetGatewayId,
      },
    ],
    freeformTags: { ...freeformTags },
  };
}

export function buildSecurityListDetails(
  compartmentId: string,
  vcnId: string,
  freeformTags: Record<string, string> = {},
) {
  return {
    compartmentId,
    vcnId,
    displayName: 'agent-router-ssh',
    ingressSecurityRules: [
      {
        protocol: '6',
        source: '0.0.0.0/0',
        sourceType: 'CIDR_BLOCK',
        tcpOptions: { destinationPortRange: { min: 22, max: 22 } },
      },
    ],
    egressSecurityRules: [
      {
        protocol: 'all',
        destination: '0.0.0.0/0',
        destinationType: 'CIDR_BLOCK',
      },
    ],
    freeformTags: { ...freeformTags },
  };
}

export function buildSubnetDetails(
  compartmentId: string,
  vcnId: string,
  routeTableId: string,
  securityListId: string,
  freeformTags: Record<string, string> = {},
) {
  return {
    compartmentId,
    vcnId,
    displayName: 'agent-router',
    cidrBlock: '10.0.0.0/24',
    prohibitPublicIpOnVnic: false,
    routeTableId,
    securityListIds: [securityListId],
    freeformTags: { ...freeformTags },
  };
}

export interface UbuntuArmImageCandidate {
  id: string;
  displayName: string;
}

const ubuntuArmImageName = /^Canonical-Ubuntu-24\.04-aarch64-\d{4}\.\d{2}\.\d{2}-\d+$/;

export function selectUbuntuArmImage(images: UbuntuArmImageCandidate[]): UbuntuArmImageCandidate {
  const image = images.find(candidate => ubuntuArmImageName.test(candidate.displayName));
  if (!image) throw new Error('ORACLE_IMAGE_NOT_FOUND');
  return { id: image.id, displayName: image.displayName };
}

export type InMemoryOciOnboardCall = {
  operation: 'selectRegion' | 'find' | 'create' | 'waitReady' | 'delete' | 'waitDeleted';
  kind?: OracleResourceKind;
  region?: string;
  id?: string;
  retryToken?: string;
  tags?: Record<string, string>;
};

interface InMemoryResource {
  id: string;
  kind: OracleResourceKind;
  name: string;
  lifecycleState: 'ACTIVE' | 'AVAILABLE' | 'DELETED';
  freeformTags: Record<string, string>;
}

function resourceName(spec: OracleResourceSpec): string {
  return spec.kind === 'compartment' || spec.kind === 'quota' ? spec.name : spec.displayName;
}

export class InMemoryOciOnboardGateway implements OciOnboardGateway {
  private readonly resources = new Map<OracleResourceKind, Map<string, InMemoryResource>>();
  private readonly retryTokens = new Map<string, string>();
  private readonly failedKinds = new Set<OracleResourceKind>();
  private readonly failAfterCreate: OracleResourceKind | undefined;
  private nextId = 0;
  private readonly simulatedTenancyId = 'ocid1.tenancy.oc1..simulated';
  public selectedRegion: string | null = null;
  public readonly createCounts: Record<OracleResourceKind, number> = {
    compartment: 0,
    quota: 0,
    budget: 0,
    budgetAlert: 0,
    vcn: 0,
    internetGateway: 0,
    routeTable: 0,
    securityList: 0,
    subnet: 0,
  };
  public readonly callLog: InMemoryOciOnboardCall[] = [];

  constructor(options: { failAfterCreate?: OracleResourceKind } = {}) {
    this.failAfterCreate = options.failAfterCreate;
    for (const kind of ORACLE_RESOURCE_ORDER) this.resources.set(kind, new Map());
  }

  tenancyId(): string {
    return this.simulatedTenancyId;
  }

  selectRegion(region: string): void {
    this.selectedRegion = region;
    this.callLog.push({ operation: 'selectRegion', region });
  }

  async find(
    spec: OracleResourceSpec,
    initId: string,
  ): Promise<{ managed: string[]; unmanagedNameClash: boolean }> {
    this.callLog.push({ operation: 'find', kind: spec.kind });
    const matches = [...this.resources.get(spec.kind)!.values()].filter(
      resource => resource.lifecycleState !== 'DELETED' && resource.name === resourceName(spec),
    );
    return {
      managed: matches
        .filter(resource => resource.freeformTags['agent-router-init'] === initId)
        .map(resource => resource.id),
      unmanagedNameClash: matches.some(resource => resource.freeformTags['agent-router-init'] !== initId),
    };
  }

  async create(spec: OracleResourceSpec, tags: Record<string, string>, opcRetryToken: string): Promise<string> {
    this.callLog.push({
      operation: 'create',
      kind: spec.kind,
      retryToken: opcRetryToken,
      tags: { ...tags },
    });
    const retryKey = `${spec.kind}:${opcRetryToken}`;
    const existing = this.retryTokens.get(retryKey);
    if (existing) return existing;

    this.nextId += 1;
    this.createCounts[spec.kind] += 1;
    const id = `simulated-${spec.kind}-${this.nextId}`;
    const resource: InMemoryResource = {
      id,
      kind: spec.kind,
      name: resourceName(spec),
      lifecycleState:
        spec.kind === 'vcn' ||
        spec.kind === 'internetGateway' ||
        spec.kind === 'routeTable' ||
        spec.kind === 'securityList' ||
        spec.kind === 'subnet'
          ? 'AVAILABLE'
          : 'ACTIVE',
      freeformTags: { ...tags },
    };
    this.resources.get(spec.kind)!.set(id, resource);
    this.retryTokens.set(retryKey, id);

    if (this.failAfterCreate === spec.kind && !this.failedKinds.has(spec.kind)) {
      this.failedKinds.add(spec.kind);
      throw new Error(`Simulated failure after create for ${spec.kind}`);
    }
    return id;
  }

  async waitReady(kind: OracleResourceKind, id: string): Promise<void> {
    if (kind === 'budgetAlert') return;
    this.callLog.push({ operation: 'waitReady', kind, id });
    const resource = this.resources.get(kind)!.get(id);
    if (!resource || resource.lifecycleState === 'DELETED') {
      throw new Error(`Resource ${kind} ${id} is not ready`);
    }
  }

  async delete(kind: OracleResourceKind, id: string): Promise<void> {
    if (kind === 'budgetAlert') throw new Error('ORACLE_UNSUPPORTED_DELETE');
    this.callLog.push({ operation: 'delete', kind, id });
    const resource = this.resources.get(kind)!.get(id);
    if (resource) resource.lifecycleState = 'DELETED';
    if (kind === 'budget') {
      for (const alert of this.resources.get('budgetAlert')!.values()) alert.lifecycleState = 'DELETED';
    }
  }

  async waitDeleted(kind: OracleResourceKind, id: string): Promise<void> {
    if (kind === 'budgetAlert') return;
    this.callLog.push({ operation: 'waitDeleted', kind, id });
    if (kind === 'compartment') return;
    const resource = this.resources.get(kind)!.get(id);
    if (resource && resource.lifecycleState !== 'DELETED') {
      throw new Error(`Resource ${kind} ${id} has not been deleted`);
    }
  }

  async findUbuntuArmImage(): Promise<UbuntuArmImageCandidate> {
    return selectUbuntuArmImage([
      { id: 'simulated-ubuntu-arm-image', displayName: 'Canonical-Ubuntu-24.04-aarch64-2025.12.01-1' },
    ]);
  }

  seedUnmanagedCompartment(name = 'agent-router'): string {
    this.nextId += 1;
    const id = `unmanaged-compartment-${this.nextId}`;
    this.resources.get('compartment')!.set(id, {
      id,
      kind: 'compartment',
      name,
      lifecycleState: 'ACTIVE',
      freeformTags: {},
    });
    return id;
  }

  preDelete(kind: OracleResourceKind, id: string): void {
    const resource = this.resources.get(kind)!.get(id);
    if (resource) resource.lifecycleState = 'DELETED';
  }
}
