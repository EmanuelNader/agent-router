import { budget, common, core, identity, limits } from 'oci-sdk';
import {
  buildBudgetAlertDetails,
  buildBudgetDetails,
  buildCompartmentDetails,
  buildInternetGatewayDetails,
  buildQuotaDetails,
  buildRouteTableDetails,
  buildSecurityListDetails,
  buildSubnetDetails,
  buildVcnDetails,
  selectUbuntuArmImage,
  type OciOnboardGateway,
  type OracleResourceKind,
  type OracleResourceSpec,
} from './onboard-gateway.js';
import { createOciAuthProvider, perRequestTimeout, type OciAuthKind } from '../../cloud-readiness/src/oci-sdk.js';

const readyStates = new Set(['ACTIVE', 'AVAILABLE']);
const deletedStates = new Set(['DELETED', 'TERMINATED']);
const maxWaitAttempts = 24;
const waitDelayMs = 2_500;

interface PagedResponse<T> {
  items: T[];
  opcNextPage?: string;
}

async function listAll<T>(readPage: (page?: string) => Promise<PagedResponse<T>>): Promise<T[]> {
  const items: T[] = [];
  const seenPages = new Set<string>();
  let page: string | undefined;
  do {
    const response = await readPage(page);
    items.push(...response.items);
    page = response.opcNextPage || undefined;
    if (page && (seenPages.has(page) || seenPages.size >= 20)) {
      throw new Error('Incomplete Oracle resource pagination');
    }
    if (page) seenPages.add(page);
  } while (page);
  return items;
}

function isNotFoundError(err: unknown): boolean {
  const status = (err as { statusCode?: unknown; status?: unknown })?.statusCode ??
    (err as { status?: unknown })?.status;
  return Number(status) === 404;
}

function resourceName(spec: OracleResourceSpec): string {
  return spec.kind === 'compartment' || spec.kind === 'quota' ? spec.name : spec.displayName;
}

function managedMatches<T extends {
  id?: string;
  lifecycleState?: unknown;
  freeformTags?: Record<string, string>;
}>(items: T[], name: string, getName: (item: T) => string | undefined, initId: string) {
  const active = items.filter(item =>
    String(item.lifecycleState).toUpperCase() !== 'DELETED' && getName(item) === name && typeof item.id === 'string',
  );
  return {
    managed: active
      .filter(item => item.freeformTags?.['agent-router-init'] === initId)
      .map(item => item.id!),
    unmanagedNameClash: active.some(item => item.freeformTags?.['agent-router-init'] !== initId),
  };
}

export function createOciOnboardSdkGateway(
  configPath: string,
  profile = 'DEFAULT',
  authKind: OciAuthKind = 'api-key',
) {
  const auth = createOciAuthProvider(configPath, profile, authKind);
  const configuration: common.ClientConfiguration = {
    retryConfiguration: common.NoRetryConfigurationDetails,
    httpOptions: perRequestTimeout(30_000),
  };
  const identityClient = new identity.IdentityClient({ authenticationDetailsProvider: auth }, configuration);
  const quotasClient = new limits.QuotasClient({ authenticationDetailsProvider: auth }, configuration);
  const budgetsClient = new budget.BudgetClient({ authenticationDetailsProvider: auth }, configuration);
  const networkClient = new core.VirtualNetworkClient({ authenticationDetailsProvider: auth }, configuration);
  const computeClient = new core.ComputeClient({ authenticationDetailsProvider: auth }, configuration);
  const tenancyId = auth.getTenantId();

  async function getLifecycleState(kind: OracleResourceKind, id: string): Promise<string> {
    switch (kind) {
      case 'compartment':
        return String((await identityClient.getCompartment({ compartmentId: id })).compartment.lifecycleState);
      case 'quota':
        return String((await quotasClient.getQuota({ quotaId: id })).quota.lifecycleState);
      case 'budget':
        return String((await budgetsClient.getBudget({ budgetId: id })).budget.lifecycleState);
      case 'budgetAlert':
        return 'ACTIVE';
      case 'vcn':
        return String((await networkClient.getVcn({ vcnId: id })).vcn.lifecycleState);
      case 'internetGateway':
        return String((await networkClient.getInternetGateway({ igId: id })).internetGateway.lifecycleState);
      case 'routeTable':
        return String((await networkClient.getRouteTable({ rtId: id })).routeTable.lifecycleState);
      case 'securityList':
        return String((await networkClient.getSecurityList({ securityListId: id })).securityList.lifecycleState);
      case 'subnet':
        return String((await networkClient.getSubnet({ subnetId: id })).subnet.lifecycleState);
    }
  }

  const gateway: OciOnboardGateway = {
    tenancyId() {
      return tenancyId;
    },

    selectRegion(region: string) {
      identityClient.regionId = region;
      quotasClient.regionId = region;
      budgetsClient.regionId = region;
      networkClient.regionId = region;
      computeClient.regionId = region;
    },

    async find(spec: OracleResourceSpec, initId: string) {
      const name = resourceName(spec);
      switch (spec.kind) {
        case 'compartment': {
          const items = await listAll(page =>
            identityClient.listCompartments({
              compartmentId: tenancyId,
              name,
              ...(page ? { page } : {}),
            }),
          );
          return managedMatches(items, name, item => item.name, initId);
        }
        case 'quota': {
          const items = await listAll(page =>
            quotasClient.listQuotas({
              compartmentId: tenancyId,
              name,
              ...(page ? { page } : {}),
            }),
          );
          return managedMatches(items, name, item => item.name, initId);
        }
        case 'budget': {
          const items = await listAll(page =>
            budgetsClient.listBudgets({
              compartmentId: tenancyId,
              displayName: name,
              ...(page ? { page } : {}),
            }),
          );
          return managedMatches(items, name, item => item.displayName, initId);
        }
        case 'budgetAlert': {
          const items = await listAll(page =>
            budgetsClient.listAlertRules({
              budgetId: spec.budgetId,
              displayName: name,
              ...(page ? { page } : {}),
            }),
          );
          return managedMatches(items, name, item => item.displayName, initId);
        }
        case 'vcn': {
          const items = await listAll(page =>
            networkClient.listVcns({
              compartmentId: spec.compartmentId,
              displayName: name,
              ...(page ? { page } : {}),
            }),
          );
          return managedMatches(items, name, item => item.displayName, initId);
        }
        case 'internetGateway': {
          const items = await listAll(page =>
            networkClient.listInternetGateways({
              compartmentId: spec.compartmentId,
              vcnId: spec.vcnId,
              displayName: name,
              ...(page ? { page } : {}),
            }),
          );
          return managedMatches(items, name, item => item.displayName, initId);
        }
        case 'routeTable': {
          const items = await listAll(page =>
            networkClient.listRouteTables({
              compartmentId: spec.compartmentId,
              vcnId: spec.vcnId,
              displayName: name,
              ...(page ? { page } : {}),
            }),
          );
          return managedMatches(items, name, item => item.displayName, initId);
        }
        case 'securityList': {
          const items = await listAll(page =>
            networkClient.listSecurityLists({
              compartmentId: spec.compartmentId,
              vcnId: spec.vcnId,
              displayName: name,
              ...(page ? { page } : {}),
            }),
          );
          return managedMatches(items, name, item => item.displayName, initId);
        }
        case 'subnet': {
          const items = await listAll(page =>
            networkClient.listSubnets({
              compartmentId: spec.compartmentId,
              vcnId: spec.vcnId,
              displayName: name,
              ...(page ? { page } : {}),
            }),
          );
          return managedMatches(items, name, item => item.displayName, initId);
        }
      }
    },

    async create(spec: OracleResourceSpec, tags: Record<string, string>, opcRetryToken: string) {
      switch (spec.kind) {
        case 'compartment':
          return (
            await identityClient.createCompartment({
              createCompartmentDetails: buildCompartmentDetails(tenancyId, spec.description, tags),
              opcRetryToken,
            })
          ).compartment.id;
        case 'quota':
          return (
            await quotasClient.createQuota({
              createQuotaDetails: buildQuotaDetails(tenancyId, tags, spec.statements),
              opcRetryToken,
            })
          ).quota.id;
        case 'budget':
          return (
          await budgetsClient.createBudget({
              createBudgetDetails: {
                ...buildBudgetDetails(tenancyId, spec.targetCompartmentId, tags),
                resetPeriod: budget.models.ResetPeriod.Monthly,
                targetType: budget.models.TargetType.Compartment,
              },
              opcRetryToken,
            })
          ).budget.id;
        case 'budgetAlert':
          return (
            await budgetsClient.createAlertRule({
              budgetId: spec.budgetId,
              createAlertRuleDetails: {
                ...buildBudgetAlertDetails(spec.recipients, tags),
                type: budget.models.AlertType.Actual,
                thresholdType: budget.models.ThresholdType.Absolute,
              },
              opcRetryToken,
            })
          ).alertRule.id;
        case 'vcn':
          return (
            await networkClient.createVcn({
              createVcnDetails: buildVcnDetails(spec.compartmentId, tags),
              opcRetryToken,
            })
          ).vcn.id;
        case 'internetGateway':
          return (
            await networkClient.createInternetGateway({
              createInternetGatewayDetails: buildInternetGatewayDetails(spec.compartmentId, spec.vcnId, tags),
              opcRetryToken,
            })
          ).internetGateway.id;
        case 'routeTable':
          return (
            await networkClient.createRouteTable({
              createRouteTableDetails: {
                ...buildRouteTableDetails(spec.compartmentId, spec.vcnId, spec.internetGatewayId, tags),
                routeRules: [{
                  destination: '0.0.0.0/0',
                  destinationType: core.models.RouteRule.DestinationType.CidrBlock,
                  networkEntityId: spec.internetGatewayId,
                }],
              },
              opcRetryToken,
            })
          ).routeTable.id;
        case 'securityList':
          return (
            await networkClient.createSecurityList({
              createSecurityListDetails: {
                ...buildSecurityListDetails(spec.compartmentId, spec.vcnId, tags),
                ingressSecurityRules: [{
                  protocol: '6',
                  source: '0.0.0.0/0',
                  sourceType: core.models.IngressSecurityRule.SourceType.CidrBlock,
                  tcpOptions: { destinationPortRange: { min: 22, max: 22 } },
                }],
                egressSecurityRules: [{
                  protocol: 'all',
                  destination: '0.0.0.0/0',
                  destinationType: core.models.EgressSecurityRule.DestinationType.CidrBlock,
                }],
              },
              opcRetryToken,
            })
          ).securityList.id;
        case 'subnet':
          return (
            await networkClient.createSubnet({
              createSubnetDetails: buildSubnetDetails(
                spec.compartmentId,
                spec.vcnId,
                spec.routeTableId,
                spec.securityListId,
                tags,
              ),
              opcRetryToken,
            })
          ).subnet.id;
      }
    },

    async waitReady(kind: OracleResourceKind, id: string) {
      if (kind === 'budgetAlert') return;
      const attempts = kind === 'compartment' ? 120 : maxWaitAttempts;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        try {
          if (readyStates.has(await getLifecycleState(kind, id))) return;
        } catch (err) {
          if (!isNotFoundError(err)) throw err;
        }
        await new Promise(resolve => setTimeout(resolve, waitDelayMs));
      }
      throw new Error(`ORACLE_RESOURCE_TIMEOUT: ${kind} did not become ready`);
    },

    async delete(kind: OracleResourceKind, id: string) {
      if (kind === 'budgetAlert') throw new Error('ORACLE_UNSUPPORTED_DELETE');
      try {
        switch (kind) {
          case 'compartment':
            await identityClient.deleteCompartment({ compartmentId: id });
            return;
          case 'quota':
            await quotasClient.deleteQuota({ quotaId: id });
            return;
          case 'budget':
            await budgetsClient.deleteBudget({ budgetId: id });
            return;
          case 'vcn':
            await networkClient.deleteVcn({ vcnId: id });
            return;
          case 'internetGateway':
            await networkClient.deleteInternetGateway({ igId: id });
            return;
          case 'routeTable':
            await networkClient.deleteRouteTable({ rtId: id });
            return;
          case 'securityList':
            await networkClient.deleteSecurityList({ securityListId: id });
            return;
          case 'subnet':
            await networkClient.deleteSubnet({ subnetId: id });
            return;
        }
      } catch (err) {
        if (!isNotFoundError(err)) throw err;
      }
    },

    async waitDeleted(kind: OracleResourceKind, id: string) {
      if (kind === 'budgetAlert') return;
      if (kind === 'compartment') return;
      for (let attempt = 0; attempt < maxWaitAttempts; attempt += 1) {
        try {
          if (deletedStates.has(await getLifecycleState(kind, id))) return;
        } catch (err) {
          if (isNotFoundError(err)) return;
          throw err;
        }
        await new Promise(resolve => setTimeout(resolve, waitDelayMs));
      }
      throw new Error(`ORACLE_RESOURCE_TIMEOUT: ${kind} was not deleted`);
    },

    async findUbuntuArmImage() {
      const images = await listAll(page =>
        computeClient.listImages({
          compartmentId: tenancyId,
          operatingSystem: 'Canonical Ubuntu',
          operatingSystemVersion: '24.04',
          shape: 'VM.Standard.A1.Flex',
          lifecycleState: 'AVAILABLE',
          sortBy: core.requests.ListImagesRequest.SortBy.Timecreated,
          sortOrder: core.requests.ListImagesRequest.SortOrder.Desc,
          ...(page ? { page } : {}),
        }),
      );
      return selectUbuntuArmImage(images.map(image => ({ id: image.id, displayName: image.displayName ?? '' })));
    },
  };

  return {
    gateway,
    close() {
      identityClient.close();
      quotasClient.close();
      budgetsClient.close();
      networkClient.close();
      computeClient.close();
    },
  };
}
