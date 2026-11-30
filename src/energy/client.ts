import { Transaction } from "@mysten/sui/transactions";
import { requireObjectId } from "../assembly/config.ts";
import type { AssemblyConfig } from "../assembly/types.ts";
import type { WalletSession } from "../wallet.ts";

export interface EnergySession {
  token: string;
  characterID: number;
  walletAddress: string;
  expiresAt: string | number;
}

export interface GridAssembly {
  itemID: number;
  typeID: number;
  name: string;
  assemblyStatus: string | number;
  energyRequired: number;
  energyUsed: number;
  distanceMeters?: number;
  networkNodeID?: number | null;
  storageBindingRequired?: boolean;
  canDisconnect?: boolean;
  disconnectReason?: string | null;
}

export type RadarStructureType =
  | "assembly"
  | "industry"
  | "storage_unit"
  | "gate"
  | "turret"
  | "network_node";

export interface RadarProduct {
  typeID: number;
  name: string;
  quantityPerRun: number;
}

export interface RadarAssembly {
  itemID: number;
  typeID: number;
  name: string;
  typeName: string;
  structureType: RadarStructureType;
  assemblyStatus: string | number;
  distanceMeters: number;
  relativePosition: { x: number; y: number; z: number };
  linkedToNode: boolean;
  industry: {
    state: "RUNNING" | "DISCONTINUING";
    jobID: number;
    runEndAtMs: number;
    products: RadarProduct[];
  } | null;
}

interface CreationResourceAmounts {
  power_output_mw: number;
  power_load_mw: number;
  cpu_output_tf: number;
  cpu_load_tf: number;
}

type UnavailableCreationResources = { status: "unavailable" };
type AvailableCreationResources = { status: "available" } & CreationResourceAmounts;
export type CreationResourceReading = AvailableCreationResources | UnavailableCreationResources;
type CreationResourcePreview = (AvailableCreationResources & {
  mode: "fitted";
  live: CreationResourceReading;
}) | UnavailableCreationResources;

export interface CreationGridResourcePreview {
  node: CreationResourcePreview;
  members: { itemID: number; preview: CreationResourcePreview }[];
  live: CreationResourceReading;
}

export interface EnergyGridStatus {
  networkNodeID: number;
  online: boolean;
  radiusMeters: number;
  maxEnergy: number;
  energyUsed: number;
  assemblyEnergyUsed: number;
  temporaryEnergyHeld: number;
  energyAvailable: number;
  connectedAssemblies: GridAssembly[];
  nearbyAssemblies: GridAssembly[];
  radarAssemblies: RadarAssembly[];
  creationResourcePreview?: CreationGridResourcePreview;
}

export type RemoteScanMode = "survey" | "deep";
export type RemoteScanLayer = "sites" | "resources" | "celestials" | "entities";
export type RemoteScanState =
  | "queued"
  | "warming"
  | "scanning"
  | "complete"
  | "cancelled"
  | "failed";

export interface ReachableSystem {
  systemID: number;
  name: string;
  securityStatus: number | null;
  hops: number;
}

export interface RemoteScanConfiguration {
  scannerSourceID: number;
  scannerRelocationRevision?: number;
  scannerSourceClass: string;
  scannerProfileID: string;
  sourceSystemID: number;
  rangeUnit: "stargate_hops";
  minRangeJumps: number;
  maxRangeJumps: number;
  selectedRangeJumps: number;
  modes: RemoteScanMode[];
  layers: RemoteScanLayer[];
  entityClasses: string[];
  actorClassification: "redacted";
  cooldownMs: number;
  energyHoldMs: number;
  costs: Record<RemoteScanMode, { energy: number; committed: boolean }>;
  reachableSystems: ReachableSystem[];
}

export interface RemoteScanRequest {
  operationKey: string;
  scannerRelocationRevision?: number;
  targetSystemID: number;
  mode: RemoteScanMode;
  rangeJumps: number;
  layers: RemoteScanLayer[];
}

export interface RemoteScanActionExecutionRequest {
  actionObjectID: string;
}

export interface RemoteScanJob {
  scanID: string;
  state: RemoteScanState;
  scannerSourceID: number;
  scannerSourceClass: string;
  sourceSystemID: number;
  targetSystemID: number;
  mode: RemoteScanMode;
  layers: RemoteScanLayer[];
  rangeJumps: number;
  routeDistanceJumps: number;
  chainActionObjectID: string | null;
  startedAtMs: number;
  updatedAtMs: number;
  completedAtMs: number | null;
  completesAtMs: number | null;
  cost: {
    energy: number;
    committed: boolean;
    hold?: {
      holdID: string;
      networkNodeID: number;
      energy: number;
      createdAtMs: number;
      expiresAtMs: number;
      reason: string;
      referenceID: string | null;
    };
  };
  errorMsg: string | null;
}

export interface RemoteScanHeatCell {
  cellID: string;
  approximateCenter: { x: number; y: number; z: number };
  uncertaintyRadiusMeters: number;
  confidence: number;
  resolutionTier: string;
  channels: {
    gravimetric: number;
    electromagnetic: number;
    thermal: number;
  };
  entities: {
    ships: string;
    bases: string;
    celestials: string;
    stations: string;
    transientTravel: string;
  };
  observedAtMs: number;
  sourceRevision: number;
}

export interface RemoteScanSite {
  signatureCode: string;
  cellID: string | null;
  approximateCenter: { x: number; y: number; z: number } | null;
  uncertaintyRadiusMeters: number | null;
  confidence: number;
  resolutionTier: string;
  family: string;
  siteKind: string | null;
  displayType: string | null;
  difficulty: string | number | null;
}

export interface RemoteScanResource {
  signatureCode: string;
  cellID: string | null;
  confidence: number;
  resolutionTier: string;
  family: string;
  potential: {
    typeIDs: number[];
    originalQuantityBand: string;
    originalMemberCountBand: string;
  };
  remaining: {
    typeIDs: number[];
    quantityBand: string;
    activeMemberCountBand: string;
    depleted: boolean | null;
  };
  observed: { channels: RemoteScanHeatCell["channels"] | null; asOfMs: number };
}

export interface RemoteScanCelestial {
  signatureCode: string;
  cellID: string | null;
  approximateCenter: { x: number; y: number; z: number } | null;
  uncertaintyRadiusMeters: number | null;
  confidence: number;
  resolutionTier: string;
  objectClass: string;
  name: string;
  groupName: string;
  typeID: number | null;
  radiusMeters: number;
  orbitID: number | null;
  station: boolean;
}

export interface RemoteScanResult {
  scanID: string;
  targetSystemID: number;
  targetSystemName: string;
  state: "complete";
  scannerProfileID: string;
  startedAtMs: number;
  completedAtMs: number;
  asOfMs: number;
  staleAfterMs: number;
  routeDistanceJumps: number;
  confidence: number;
  actorClassification: "redacted";
  entityClasses: string[];
  systemLoadAttempted: boolean;
  systemLoadSucceeded: boolean;
  systemLoadError: string | null;
  warmedByScan: boolean;
  worldRevisionBefore: number;
  worldRevisionAfter: number;
  sites: RemoteScanSite[];
  resources: RemoteScanResource[];
  celestialObjects: RemoteScanCelestial[];
  heatMapCells: RemoteScanHeatCell[];
  sourceRevisions: Record<string, number>;
  incompleteLayers: string[];
  truncated: boolean;
  truncatedLayers: string[];
}

export class EnergyApiError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(message: string, code = "ENERGY_UNAVAILABLE", status = 0) {
    super(message);
    this.name = "EnergyApiError";
    this.code = code;
    this.status = status;
  }
}

export function energyItemId(value: string | number) {
  const id = String(value);
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))
    throw new Error("Select a valid game assembly ID.");
  return id;
}

function scanId(value: string) {
  const id = String(value || "").trim().toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))
    throw new Error("Select a valid remote scan job.");
  return id;
}

export function gridConnectionBlockReason(entry: GridAssembly, action: "connect" | "disconnect", nodeID: number) {
  if (entry.storageBindingRequired) return "Use Assembly bindings to collect Network Node owner approval";
  if (entry.networkNodeID && entry.networkNodeID !== nodeID) return "Connected to another node";
  if (entry.assemblyStatus !== 1) return "Take offline to change connection";
  if (action === "disconnect" && entry.canDisconnect === false)
    return entry.disconnectReason || "This connection cannot be changed";
  return "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validEnergy(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isCreationResourceReading(value: unknown): value is CreationResourceReading {
  return isRecord(value) && (value.status === "unavailable" ||
    (value.status === "available" && [value.power_output_mw, value.power_load_mw,
      value.cpu_output_tf, value.cpu_load_tf].every(validEnergy)));
}

function isCreationResourcePreview(value: unknown): value is CreationResourcePreview {
  return isRecord(value) && (value.status === "unavailable" ||
    (value.mode === "fitted" && isCreationResourceReading(value.live) && isCreationResourceReading(value)));
}

function isCreationGridResourcePreview(value: unknown, connectedIDs: Set<number>): value is CreationGridResourcePreview {
  if (!isRecord(value) || !isCreationResourcePreview(value.node) || !isCreationResourceReading(value.live) ||
      !Array.isArray(value.members)) return false;
  const seen = new Set<number>();
  for (const member of value.members) {
    if (!isRecord(member) || typeof member.itemID !== "number" || !connectedIDs.has(member.itemID) ||
        seen.has(member.itemID) || !isCreationResourcePreview(member.preview)) return false;
    seen.add(member.itemID);
  }
  return true;
}

export function validateEnergyGridStatus(status: EnergyGridStatus, nodeID: string): EnergyGridStatus {
  if (!status || String(status.networkNodeID) !== nodeID)
    throw new Error("The server returned a different network node. Refresh the grid.");
  if (typeof status.online !== "boolean" || ![status.radiusMeters, status.maxEnergy, status.energyUsed, status.energyAvailable].every(validEnergy) ||
      !Array.isArray(status.connectedAssemblies) || !Array.isArray(status.nearbyAssemblies) ||
      (status.radarAssemblies !== undefined && !Array.isArray(status.radarAssemblies)))
    throw new Error("The server returned incomplete energy readings. Refresh the grid.");
  for (const entry of [...status.connectedAssemblies, ...status.nearbyAssemblies]) {
    energyItemId(entry.itemID);
    energyItemId(entry.typeID);
    if (![entry.energyRequired, entry.energyUsed].every(validEnergy))
      throw new Error("An assembly has incomplete energy readings. Refresh the grid.");
  }
  const structureTypes = new Set<RadarStructureType>(["assembly", "industry", "storage_unit", "gate", "turret", "network_node"]);
  const radarAssemblies = status.radarAssemblies || [];
  for (const entry of radarAssemblies) {
    energyItemId(entry.itemID);
    energyItemId(entry.typeID);
    const position = entry.relativePosition;
    if (!structureTypes.has(entry.structureType) || typeof entry.name !== "string" || typeof entry.typeName !== "string" ||
        typeof entry.linkedToNode !== "boolean" || !validEnergy(entry.distanceMeters) || entry.distanceMeters > status.radiusMeters ||
        !position || ![position.x, position.y, position.z].every(Number.isFinite))
      throw new Error("The server returned an invalid radar contact. Refresh the grid.");
    if (entry.industry) {
      if (!["RUNNING", "DISCONTINUING"].includes(entry.industry.state) ||
          !Number.isSafeInteger(entry.industry.jobID) || entry.industry.jobID <= 0 ||
          !Number.isSafeInteger(entry.industry.runEndAtMs) || entry.industry.runEndAtMs < 0 ||
          !Array.isArray(entry.industry.products) || entry.industry.products.some(product =>
            !Number.isSafeInteger(product.typeID) || product.typeID <= 0 || typeof product.name !== "string" ||
            !Number.isSafeInteger(product.quantityPerRun) || product.quantityPerRun <= 0))
        throw new Error("The server returned invalid Industry radar telemetry. Refresh the grid.");
    }
  }
  const { creationResourcePreview, ...grid } = status;
  const connectedIDs = new Set(status.connectedAssemblies.map(entry => entry.itemID));
  return { ...grid, radarAssemblies,
    ...(isCreationGridResourcePreview(creationResourcePreview, connectedIDs) ? { creationResourcePreview } : {}) };
}

export function createEnergyRequest(fetcher: typeof fetch = fetch, base = "/evejs/energy") {
  return async function request<T>(route: string, token: string | undefined, body: unknown): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
      const response = await fetcher(`${base}${route}`, {
        method: "POST", cache: "no-store", credentials: "omit", redirect: "error", signal: controller.signal,
        headers: { Accept: "application/json", "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
      });
      let payload: { success?: boolean; data?: T; message?: string; errorMsg?: string };
      try { payload = await response.json(); }
      catch { throw new EnergyApiError(`The energy server returned an invalid response (HTTP ${response.status}). Refresh the grid before trying again.`, "INVALID_RESPONSE", response.status); }
      if (!response.ok || payload.success !== true || !payload.data)
        throw new EnergyApiError(payload.message || payload.errorMsg || `Energy request failed (HTTP ${response.status}).`, payload.errorMsg, response.status);
      return payload.data;
    } catch (error) {
      if (error instanceof EnergyApiError) throw error;
      throw new EnergyApiError("The energy server could not be reached. Refresh the grid to check whether the connection changed before trying again.");
    } finally { clearTimeout(timeout); }
  };
}

export function createEnergyClient(fetcher: typeof fetch = fetch, base = "/evejs/energy") {
  const request = createEnergyRequest(fetcher, base);
  function route(nodeID: string, action: string) {
    return `/${energyItemId(nodeID)}/${action}`;
  }
  return {
    async authenticate(wallet: WalletSession, config: AssemblyConfig): Promise<EnergySession> {
      if (config.network !== "localnet") throw new Error("Energy grid controls require the game's localnet deployment.");
      const challenge = await request<{ challengeId: string; transactionData: string }>("/auth/challenge", undefined, { walletAddress: wallet.address });
      const transaction = Transaction.from(challenge.transactionData);
      const data = transaction.getData();
      const address = requireObjectId(wallet.address, "Connected wallet");
      const payment = data.gasData.payment;
      // Authentication must contain only the server's synthetic gas reference.
      if (!challenge.challengeId || !transaction.isFullyResolved() || data.commands.length || data.inputs.length || data.expiration !== null ||
          requireObjectId(data.sender || "", "Challenge sender") !== address || requireObjectId(data.gasData.owner || "", "Challenge gas owner") !== address ||
          data.gasData.budget !== "1" || data.gasData.price !== "1" || payment?.length !== 1 || payment[0].version !== "1" || payment[0].digest !== "11111111111111111111111111111111")
        throw new Error("The energy connection challenge is invalid. Reconnect and try again.");
      const signed = await wallet.signTransaction(transaction, config);
      const session = await request<EnergySession>("/auth/session", undefined, { challengeId: challenge.challengeId, ...signed });
      if (requireObjectId(session.walletAddress, "Session wallet") !== requireObjectId(wallet.address, "Connected wallet") || !session.token ||
          !Number.isFinite(new Date(session.expiresAt).getTime()) || new Date(session.expiresAt).getTime() <= Date.now())
        throw new Error("The energy session expired or belongs to a different wallet. Reconnect and try again.");
      return session;
    },
    async status(nodeID: string, token: string) {
      return validateEnergyGridStatus(await request<EnergyGridStatus>(route(nodeID, "status"), token, {}), nodeID);
    },
    async connect(nodeID: string, token: string, assemblyID: number) {
      return validateEnergyGridStatus(await request<EnergyGridStatus>(route(nodeID, "connect"), token, { assemblyID: Number(energyItemId(assemblyID)) }), nodeID);
    },
    async disconnect(nodeID: string, token: string, assemblyID: number) {
      return validateEnergyGridStatus(await request<EnergyGridStatus>(route(nodeID, "disconnect"), token, { assemblyID: Number(energyItemId(assemblyID)) }), nodeID);
    },
    async scanConfiguration(nodeID: string, token: string, rangeJumps?: number) {
      return request<RemoteScanConfiguration>(route(nodeID, "scanning/config"), token,
        rangeJumps === undefined ? {} : { rangeJumps });
    },
    async startScan(nodeID: string, token: string, action: RemoteScanActionExecutionRequest) {
      return request<RemoteScanJob>(route(nodeID, "scanning/start"), token, {
        actionObjectID: requireObjectId(action.actionObjectID, "Queued scan action"),
      });
    },
    async scanStatus(nodeID: string, token: string, id: string) {
      return request<RemoteScanJob>(route(nodeID, `scanning/${scanId(id)}/status`), token, {});
    },
    async scanResult(nodeID: string, token: string, id: string) {
      return request<RemoteScanResult>(route(nodeID, `scanning/${scanId(id)}/result`), token, {});
    },
    async cancelScan(nodeID: string, token: string, id: string) {
      return request<RemoteScanJob>(route(nodeID, `scanning/${scanId(id)}/cancel`), token, {});
    },
  };
}
