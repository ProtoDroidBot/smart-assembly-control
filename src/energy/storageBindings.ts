import { bcs } from "@mysten/sui/bcs";
import { SuiGrpcClient } from "@mysten/sui/grpc";
import { Transaction } from "@mysten/sui/transactions";
import { isValidTransactionDigest, normalizeStructTag, SUI_CLOCK_OBJECT_ID, toBase64 } from "@mysten/sui/utils";
import { requireObjectId, resolveAssemblyId, worldTypeOrigin } from "../assembly/config.ts";
import type { NetworkBindingShortcut } from "../assembly/routes.ts";
import { ASSEMBLY_TYPES, type AssemblyConfig } from "../assembly/types.ts";
import { TransactionSubmissionError, type WalletSession } from "../wallet.ts";
import { createEnergyRequest, EnergyApiError, energyItemId, type EnergySession } from "./client.ts";

export const DELINK_FROM_NETWORK = "Delink from Network";
export const LINK_TO_NETWORK = "Link to Network";

export type BindingAssemblyKind = "storage_unit" | "turret" | "gate" | "industry";
export type AdditionalBindingOperationKind = "attach_additional" | "detach_additional";

const additionalBindingActions = {
  attach_additional: { tag: 1, attach: true, commit: "attach_additional_network_node" },
  detach_additional: { tag: 2, attach: false, commit: "detach_additional_network_node" },
} as const;

export function isBindingAssemblyKind(kind: unknown): kind is BindingAssemblyKind {
  return kind === "storage_unit" || kind === "turret" || kind === "gate" || kind === "industry";
}

function bindingMoveModule(kind?: BindingAssemblyKind) {
  return kind === "industry" ? "assembly" : kind ?? "storage_unit";
}

export interface StorageBindingTerms {
  operationID: string;
  assemblyID: number;
  assemblyKind?: BindingAssemblyKind;
  operationKind?: AdditionalBindingOperationKind;
  sourceNodeID: number | null;
  destinationNodeID: number | null;
}

export interface StorageBindingApproval {
  nodeID: number;
  ownerID: number;
  verified?: boolean;
  approval: { nodeItemId: string; digest: string; grantId: string; expiresAtMs: number } | null;
}

export interface StorageBindingOperation extends StorageBindingTerms {
  requesterID: number;
  expectedRevision: number;
  solarSystemID: number;
  status: "awaiting_approval" | "prepared" | "pending" | "confirmed" | "failed" | "declined" | "canceled";
  bindingReady: boolean;
  approvals: StorageBindingApproval[];
  digest?: string;
  revision?: number;
}

export interface StorageBindingCandidateNode {
  nodeID: number;
  name: string;
  ownerID: number;
  distanceMeters: number;
}

export interface StorageBindingCandidate {
  assemblyID: number;
  name: string;
  sourceNode: StorageBindingCandidateNode | null;
  destinations: StorageBindingCandidateNode[];
  additionalNodeIDs?: number[];
  additionalNodes?: StorageBindingCandidateNode[];
  additionalDestinations?: StorageBindingCandidateNode[];
}

type BindingAssemblyCandidate = StorageBindingCandidate & { assemblyKind: BindingAssemblyKind };

export interface StorageBindingCandidates {
  characterID: number;
  storageUnits: StorageBindingCandidate[];
  turrets?: StorageBindingCandidate[];
  gates?: StorageBindingCandidate[];
  industryFacilities?: StorageBindingCandidate[];
}

function validateAdditionalCandidates(candidate: StorageBindingCandidate) {
  const { additionalNodeIDs = [], additionalNodes = [], additionalDestinations = [] } = candidate;
  const primary = candidate.sourceNode?.nodeID;
  const validID = (id: number) => Number.isSafeInteger(id) && id > 0;
  const validNode = (node: StorageBindingCandidateNode | null) => node && validID(node.nodeID) &&
    validID(node.ownerID) && typeof node.name === "string" && Number.isFinite(node.distanceMeters) && node.distanceMeters >= 0;
  if (!Array.isArray(additionalNodeIDs) || !Array.isArray(additionalNodes) || !Array.isArray(additionalDestinations) ||
      ((additionalNodeIDs.length > 0 || additionalNodes.length > 0 || additionalDestinations.length > 0) && !validNode(candidate.sourceNode)) ||
      additionalNodeIDs.some(id => !validID(id) || id === primary) || new Set(additionalNodeIDs).size !== additionalNodeIDs.length ||
      additionalNodes.some(node => !validNode(node) || !additionalNodeIDs.includes(node.nodeID)) ||
      additionalDestinations.some(node => !validNode(node) || node.nodeID === primary || additionalNodeIDs.includes(node.nodeID))) {
    throw new Error("The server returned invalid additional Network Node candidates.");
  }
}

export function findNetworkBindingShortcutCandidate(
  candidates: { characterID: number; assemblies: BindingAssemblyCandidate[] } | null,
  session: EnergySession | null,
  shortcut: NetworkBindingShortcut,
  validUntil: number,
  now = Date.now(),
) {
  if (!candidates || !session || shortcut.assemblyID === null || candidates.characterID !== session.characterID ||
      !(new Date(session.expiresAt).getTime() > now) || !(validUntil > now)) return null;
  const matches = candidates.assemblies.filter(candidate => candidate.assemblyID === shortcut.assemblyID);
  if (matches.length !== 1) return null;
  const candidate = matches[0];
  if (!isBindingAssemblyKind(candidate.assemblyKind)) return null;
  if (shortcut.action === "link") {
    return candidate.sourceNode === null && Array.isArray(candidate.destinations) && candidate.destinations.length > 0 &&
      candidate.destinations.every(node => Number.isSafeInteger(node?.nodeID) && node.nodeID > 0) ? candidate : null;
  }
  const nodeID = candidate.sourceNode?.nodeID;
  return typeof nodeID === "number" && Number.isSafeInteger(nodeID) && nodeID > 0 && !candidate.additionalNodeIDs?.length
    ? candidate : null;
}

type Submitted = { operationID: string; walletAddress: string; digest: string };
export type StorageBindingPending =
  | (Submitted & { kind: "grant"; nodeID: number })
  | (Submitted & { kind: "revocation"; nodeID: number; grantId: string })
  | (Submitted & { kind: "binding"; transactionUUID: string; bytes: string; signature: string });

export interface StorageBindingWalletContext {
  session: EnergySession;
  wallet: WalletSession;
  config: AssemblyConfig;
  assertCurrent?: () => void;
  onPending?: (pending: StorageBindingPending) => void;
}

interface PreparedGrant {
  operationID: string;
  nodeID: number;
  expiresAtMs: number;
  walletAddress: string;
  transactionKind: string;
}

interface PreparedBinding {
  operationID: string;
  transactionUUID: string;
  walletAddress: string;
  sponsorAddress: string;
  expiresAt: number;
  digest: string;
  transactionBytes: string;
  transactionData: string;
}

const GrantEndpoint = bcs.struct("NetworkBindingEndpoint", { node_id: bcs.Address, location_revision: bcs.u64() });
const GrantChange = bcs.struct("NetworkBindingChange", {
  operation_id: bcs.vector(bcs.u8()),
  storage_unit_id: bcs.Address,
  storage_unit_type: bcs.u64(),
  requester: bcs.Address,
  requester_wallet: bcs.Address,
  requester_revision: bcs.u64(),
  source: bcs.option(GrantEndpoint),
  destination: bcs.option(GrantEndpoint),
  binding_revision: bcs.u64(),
  location_revision: bcs.u64(),
  tenant: bcs.string(),
  solar_system_id: bcs.u64(),
});
const GrantCreated = bcs.struct("NetworkBindingGrantCreatedEvent", {
  grant_id: bcs.Address,
  change: GrantChange,
  node_id: bcs.Address,
  owner: bcs.Address,
  expires_at_ms: bcs.u64(),
});
const GrantRevoked = bcs.struct("NetworkBindingGrantRevokedEvent", { grant_id: bcs.Address, owner: bcs.Address });

function operationID(id: string) {
  if (typeof id !== "string" || !/^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(id))
    throw new Error("Select a valid assembly binding request.");
  return id.toLowerCase();
}

function itemID(id: number) {
  return Number(energyItemId(id));
}

function endpoints(operation: StorageBindingTerms) {
  return [operation.sourceNodeID, operation.destinationNodeID].filter((id): id is number => id !== null);
}

function supportsOperationKind(terms: StorageBindingTerms) {
  return terms.operationKind === undefined ||
    ((terms.operationKind === "attach_additional" || terms.operationKind === "detach_additional") &&
      terms.sourceNodeID !== null && terms.destinationNodeID !== null);
}

function operationTerms(terms: StorageBindingTerms): StorageBindingTerms {
  const sourceNodeID = terms.sourceNodeID === null ? null : itemID(terms.sourceNodeID);
  const destinationNodeID = terms.destinationNodeID === null ? null : itemID(terms.destinationNodeID);
  if (sourceNodeID === destinationNodeID) throw new Error(`Choose a different Network Node or select ${DELINK_FROM_NETWORK}.`);
  if (terms.assemblyKind !== undefined && !isBindingAssemblyKind(terms.assemblyKind))
    throw new Error("Select a Storage Unit, Smart Turret, Smart Gate, or Smart Industry facility.");
  if (!supportsOperationKind(terms)) throw new Error("Choose an eligible additional binding for an assembly with a primary Network Node.");
  return { operationID: operationID(terms.operationID), assemblyID: itemID(terms.assemblyID),
    ...(terms.assemblyKind === undefined ? {} : { assemblyKind: terms.assemblyKind }),
    ...(terms.operationKind === undefined ? {} : { operationKind: terms.operationKind }), sourceNodeID, destinationNodeID };
}

function sameTerms(left: StorageBindingTerms, right: StorageBindingTerms) {
  return left.operationID === right.operationID && left.assemblyID === right.assemblyID &&
    (left.assemblyKind ?? "storage_unit") === (right.assemblyKind ?? "storage_unit") &&
    left.operationKind === right.operationKind &&
    left.sourceNodeID === right.sourceNodeID && left.destinationNodeID === right.destinationNodeID;
}

function validateOperation(operation: StorageBindingOperation, id?: string, liveStatus = false) {
  if (!operation || !sameTerms(operation, operationTerms(operation)) || (id && operation.operationID !== id) ||
      !Number.isSafeInteger(operation.requesterID) || operation.requesterID <= 0 ||
      !Number.isSafeInteger(operation.expectedRevision) || operation.expectedRevision < 0 ||
      !Number.isSafeInteger(operation.solarSystemID) || operation.solarSystemID <= 0 ||
      !["awaiting_approval", "prepared", "pending", "confirmed", "failed", "declined", "canceled"].includes(operation.status) ||
      !Array.isArray(operation.approvals) || operation.approvals.length !== endpoints(operation).length ||
      endpoints(operation).some(nodeID => operation.approvals.filter(row => row?.nodeID === nodeID && Number.isSafeInteger(row.ownerID) && row.ownerID > 0).length !== 1)) {
    throw new Error("The server returned an invalid assembly binding request.");
  }
  return { ...operation, bindingReady: liveStatus && operation.bindingReady === true };
}

function isOpen(operation: StorageBindingOperation) {
  return operation.status === "awaiting_approval" || operation.status === "prepared";
}

function hasLiveApproval(row: StorageBindingApproval, now: number) {
  const proof = row.approval;
  return row.verified === true && !!proof && proof.nodeItemId === String(row.nodeID) &&
    typeof proof.digest === "string" && isValidTransactionDigest(proof.digest) &&
    typeof proof.grantId === "string" && /^0x[\da-f]{1,64}$/i.test(proof.grantId) && BigInt(proof.grantId) !== 0n &&
    Number.isSafeInteger(proof.expiresAtMs) && proof.expiresAtMs > now;
}

/** Cheap inbox snapshots never establish readiness. Use a server status response. */
export function canExecuteStorageBinding(operation: StorageBindingOperation, characterID: number, now = Date.now()) {
  if (operation.requesterID !== characterID || operation.bindingReady !== true || !isOpen(operation) ||
      !supportsOperationKind(operation) ||
      (operation.assemblyKind !== undefined && !isBindingAssemblyKind(operation.assemblyKind))) return false;
  const required = endpoints(operation);
  return required.length > 0 && new Set(required).size === required.length &&
    operation.approvals.length === required.length && required.every(nodeID =>
      operation.approvals.filter(row => row.nodeID === nodeID && hasLiveApproval(row, now)).length === 1) &&
    new Set(operation.approvals.map(row => requireObjectId(row.approval!.grantId, "Reviewed grant"))).size === required.length;
}

export function storageBindingRecoveryKey(config: AssemblyConfig, walletAddress: string) {
  return ["storage-binding", config.network, config.chainId || config.rpcUrl, config.packageId,
    config.objectRegistryId, requireObjectId(walletAddress, "Wallet")].join(":");
}

export function readStorageBindingPending(value: string | null, walletAddress: string): StorageBindingPending | null {
  if (!value) return null;
  try {
    const pending = JSON.parse(value) as StorageBindingPending;
    if (pending.walletAddress !== requireObjectId(walletAddress, "Wallet") ||
        operationID(pending.operationID) !== pending.operationID || !isValidTransactionDigest(pending.digest)) throw new Error();
    if (pending.kind === "grant" || pending.kind === "revocation") {
      itemID(pending.nodeID);
      if (pending.kind === "revocation") requireObjectId(pending.grantId, "Revoked grant");
    }
    else if (pending.kind !== "binding" || pending.transactionUUID !== pending.operationID ||
        typeof pending.bytes !== "string" || !pending.bytes || typeof pending.signature !== "string" || !pending.signature) throw new Error();
    return pending;
  } catch {
    throw new Error("The saved binding transaction could not be read. Check its status before starting another wallet action.");
  }
}

export function storageBindingPendingFinished(error: unknown) {
  return error instanceof EnergyApiError && ["TRANSACTION_FAILED", "TRANSACTION_NOT_FOUND"].includes(error.code);
}

function assertWallet(context: StorageBindingWalletContext) {
  context.assertCurrent?.();
  const { config, session, wallet } = context;
  const address = requireObjectId(wallet.address, "Connected wallet");
  if (config.network !== "localnet" || (config.defaultTenant || "dev") !== "dev" || wallet.chain !== "sui:localnet" ||
      requireObjectId(session.walletAddress, "Session wallet") !== address || !session.token ||
      !(new Date(session.expiresAt).getTime() > Date.now())) {
    throw new Error("Reconnect the active game wallet to continue.");
  }
  return address;
}

function deriveID(config: AssemblyConfig, gameID: number) {
  return resolveAssemblyId(config, new URLSearchParams({ itemId: String(itemID(gameID)), tenant: config.defaultTenant || "dev" }));
}

function idBytes(id: string) {
  return Array.from(operationID(id).replace(/-/g, "").match(/../g)!, hex => parseInt(hex, 16));
}

function scopedGrantOperationID(operation: StorageBindingTerms) {
  const bytes = idBytes(operation.operationID);
  if (operation.operationKind) bytes.push(additionalBindingActions[operation.operationKind].tag);
  return bytes;
}

type TxData = ReturnType<Transaction["getData"]>;
type MoveCall = NonNullable<TxData["commands"][number]["MoveCall"]>;
type Argument = MoveCall["arguments"][number];

function reviewedCalls(transaction: Transaction, config: AssemblyConfig, description: string) {
  const data = transaction.getData();
  const packageID = requireObjectId(config.packageId, "World package");
  let index = 0;
  const inputs = new Set<number>();
  const mismatch = (): never => { throw new Error(`The prepared ${description} differs from the reviewed request. Refresh before signing.`); };
  function command(module: string, name: string, count: number, typeArguments: string[] = [], packageId = packageID) {
    const call = data.commands[index++]?.MoveCall;
    if (!call || requireObjectId(call.package, "Call package") !== packageId || call.module !== module || call.function !== name ||
        call.arguments.length !== count || call.typeArguments.length !== typeArguments.length ||
        !call.typeArguments.every((type, i) => normalizeStructTag(type) === normalizeStructTag(typeArguments[i]))) return mismatch();
    return call.arguments;
  }
  function input(value: Argument) {
    if (value.$kind !== "Input" || !data.inputs[value.Input]) return mismatch();
    inputs.add(value.Input);
    return data.inputs[value.Input];
  }
  function object(value: Argument, expected?: string) {
    const ref = input(value).Object;
    const id = ref?.SharedObject?.objectId ?? ref?.ImmOrOwnedObject?.objectId;
    if (!id || (expected && requireObjectId(id, "Transaction object") !== requireObjectId(expected, "Reviewed object"))) return mismatch();
    return requireObjectId(id, "Transaction object");
  }
  function receiving(value: Argument) {
    if (!input(value).Object?.Receiving) mismatch();
  }
  function pure(value: Argument, expected?: string) {
    const encoded = input(value).Pure?.bytes;
    if (!encoded || (expected && encoded !== expected)) mismatch();
  }
  function result(value: Argument, commandIndex: number, returnIndex?: number) {
    if (returnIndex === undefined) {
      if (value.$kind !== "Result" || value.Result !== commandIndex) mismatch();
    } else if (value.$kind !== "NestedResult" || value.NestedResult[0] !== commandIndex || value.NestedResult[1] !== returnIndex) mismatch();
  }
  function complete() {
    if (index !== data.commands.length || inputs.size !== data.inputs.length) mismatch();
  }
  return { command, object, receiving, pure, result, complete, count: () => index };
}

function validateGrantTransaction(prepared: PreparedGrant, operation: StorageBindingOperation, nodeID: number, context: StorageBindingWalletContext) {
  const wallet = assertWallet(context);
  if (prepared.operationID !== operation.operationID || prepared.nodeID !== nodeID ||
      requireObjectId(prepared.walletAddress, "Grant wallet") !== wallet || !(prepared.expiresAtMs > Date.now())) {
    throw new Error("The prepared grant expired or no longer matches your review.");
  }
  const { config, session } = context;
  const transaction = Transaction.fromKind(prepared.transactionKind);
  const review = reviewedCalls(transaction, config, "exact OwnerCap grant");
  const assembly = deriveID(config, operation.assemblyID);
  const module = bindingMoveModule(operation.assemblyKind);
  const endpointType = `${worldTypeOrigin(config)}::storage_unit::NetworkBindingEndpoint`;
  const standard = requireObjectId("0x1", "Move stdlib");
  function option(id: number | null) {
    const start = review.count();
    if (id === null) {
      review.command("option", "none", 0, [endpointType], standard);
      return start;
    }
    review.object(review.command(module, "network_binding_endpoint", 1)[0], deriveID(config, id));
    review.result(review.command("option", "some", 1, [endpointType], standard)[0], start);
    return start + 1;
  }
  const source = option(operation.sourceNodeID);
  const destination = option(operation.destinationNodeID);
  const additional = operation.operationKind && additionalBindingActions[operation.operationKind];
  const termsIndex = review.count();
  const terms = review.command(module, additional ? "new_additional_network_binding_change" : "new_network_binding_change", additional ? 7 : 6);
  review.object(terms[0], assembly);
  review.object(terms[1], deriveID(config, operation.requesterID));
  review.pure(terms[2], bcs.vector(bcs.u8()).serialize(idBytes(operation.operationID)).toBase64());
  review.result(terms[3], source);
  review.result(terms[4], destination);
  review.pure(terms[5], bcs.u64().serialize(operation.solarSystemID).toBase64());
  if (additional) review.pure(terms[6], bcs.bool().serialize(additional.attach).toBase64());
  const grant = review.command(module, "grant_network_binding_change", 7);
  review.object(grant[0], assembly);
  review.object(grant[1], deriveID(config, nodeID));
  review.object(grant[2], deriveID(config, session.characterID));
  review.receiving(grant[3]);
  review.result(grant[4], termsIndex);
  review.pure(grant[5], bcs.u64().serialize(prepared.expiresAtMs).toBase64());
  review.object(grant[6], SUI_CLOCK_OBJECT_ID);
  review.complete();
  return transaction;
}

async function validateBindingTransaction(prepared: PreparedBinding, operation: StorageBindingOperation, context: StorageBindingWalletContext) {
  const wallet = assertWallet(context);
  if (prepared.operationID !== operation.operationID || prepared.transactionUUID !== operation.operationID ||
      requireObjectId(prepared.walletAddress, "Binding wallet") !== wallet || !(prepared.expiresAt > Date.now()) ||
      prepared.transactionData !== prepared.transactionBytes) throw new Error("The prepared binding expired or no longer matches your review.");
  const { config } = context;
  const transaction = Transaction.from(prepared.transactionData);
  const data = transaction.getData();
  const sponsor = requireObjectId(prepared.sponsorAddress, "Binding sponsor");
  if (!transaction.isFullyResolved() || requireObjectId(data.sender || undefined, "Binding sender") !== wallet ||
      requireObjectId(data.gasData.owner || undefined, "Gas owner") !== sponsor || sponsor === wallet ||
      !data.gasData.payment?.length || !data.gasData.price || !data.gasData.budget) throw new Error("The binding transaction has invalid sponsored gas.");
  const review = reviewedCalls(transaction, config, "binding transaction");
  const assembly = deriveID(config, operation.assemblyID);
  const requester = deriveID(config, operation.requesterID);
  const module = bindingMoveModule(operation.assemblyKind);
  const assemblyType = `${worldTypeOrigin(config)}::${ASSEMBLY_TYPES[module]}`;
  const roles = endpoints(operation).map(nodeID => {
    const entry = operation.approvals.find(row => row.nodeID === nodeID);
    if (!entry?.approval) throw new Error("A reviewed Network Node grant is missing.");
    return { node: deriveID(config, nodeID), owner: deriveID(config, entry.ownerID), grant: entry.approval.grantId };
  });
  let signerRegistry = "";
  roles.forEach(role => {
    const authorize = review.command(module, "authorize_network_binding_change", 8);
    review.object(authorize[0], role.grant);
    review.object(authorize[1], assembly);
    review.object(authorize[2], role.node);
    review.object(authorize[3], role.owner);
    review.receiving(authorize[4]);
    review.pure(authorize[5]);
    signerRegistry = review.object(authorize[6], signerRegistry);
    review.object(authorize[7], SUI_CLOCK_OBJECT_ID);
  });
  const borrowIndex = review.count();
  const borrow = review.command("character", "borrow_owner_cap", 2, [assemblyType]);
  review.object(borrow[0], requester);
  review.receiving(borrow[1]);
  const additional = operation.operationKind && additionalBindingActions[operation.operationKind];
  const move = additional ? additional.commit : operation.destinationNodeID === null ? "delink_network_node"
    : operation.sourceNodeID === null ? "link_network_node" : "relink_network_node";
  const usesEnergyConfig = !additional && operation.destinationNodeID !== null;
  const bind = review.command(module, move, 4 + roles.length * 3 + Number(usesEnergyConfig));
  review.object(bind[0], assembly);
  review.object(bind[1], requester);
  review.result(bind[2], borrowIndex, 0);
  review.result(bind[3], borrowIndex, 1);
  roles.forEach((role, index) => {
    review.object(bind[4 + index], role.node);
    review.object(bind[4 + roles.length + index], role.owner);
    review.result(bind[4 + roles.length * 2 + index], index);
  });
  if (usesEnergyConfig) review.object(bind[bind.length - 1], requireObjectId(config.energyConfigId, "Energy configuration"));
  const restore = review.command("character", "return_owner_cap", 3, [assemblyType]);
  review.object(restore[0], requester);
  review.result(restore[1], borrowIndex, 0);
  review.result(restore[2], borrowIndex, 1);
  review.complete();
  if (toBase64(await transaction.build()) !== prepared.transactionData || await transaction.getDigest() !== prepared.digest)
    throw new Error("The binding transaction bytes differ from the server digest.");
  return transaction;
}

interface CheckpointReceipt {
  digest?: string;
  checkpoint?: bigint;
  effects?: { status?: { success?: boolean; error?: { description?: string } } };
  events?: { events: Array<{ eventType?: string; sender?: string; contents?: { value?: Uint8Array } }> };
}

interface BindingEnvironment {
  readTransaction?: (config: AssemblyConfig, digest: string) => Promise<CheckpointReceipt | null>;
  delay?: (milliseconds: number) => Promise<void>;
}

export function createStorageBindingClient(fetcher: typeof fetch = fetch, environment: BindingEnvironment = {}) {
  const request = createEnergyRequest(fetcher);
  function readTransaction(config: AssemblyConfig) {
    if (environment.readTransaction) return (digest: string) => environment.readTransaction!(config, digest);
    const client = new SuiGrpcClient({ network: config.network, baseUrl: config.rpcUrl });
    return async (digest: string) => {
      // The installed SDK's high-level mapper omits the checkpoint number.
      const { response } = await client.ledgerService.getTransaction({ digest,
        readMask: { paths: ["digest", "checkpoint", "effects.status", "events"] } }, { timeout: 3500 });
      return response.transaction ?? null;
    };
  }
  const delay = environment.delay ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)));
  const send = <T>(session: EnergySession, route: string, body: unknown = {}) => request<T>(`/storage-bindings${route}`, session.token, body);
  async function response(session: EnergySession, id: string, action: string, body: unknown = {}) {
    id = operationID(id);
    return validateOperation(await send<StorageBindingOperation>(session, `/${id}/${action}`, body), id, action === "status");
  }

  async function reviewedStatus(context: StorageBindingWalletContext, reviewed: StorageBindingOperation) {
    assertWallet(context);
    const current = await response(context.session, reviewed.operationID, "status");
    assertWallet(context);
    if (!sameTerms(current, reviewed) || current.requesterID !== reviewed.requesterID || current.expectedRevision !== reviewed.expectedRevision ||
        current.solarSystemID !== reviewed.solarSystemID) throw new Error("The binding request changed. Refresh and review it again.");
    return current;
  }

  function ownedNode(operation: StorageBindingOperation, nodeID: number, session: EnergySession) {
    const row = operation.approvals.find(entry => entry.nodeID === nodeID);
    if (!row || row.ownerID !== session.characterID) throw new Error("Only the owner of this Network Node can approve or revoke its grant.");
    return row;
  }

  async function finalized(context: StorageBindingWalletContext, digest: string) {
    if (!isValidTransactionDigest(digest)) throw new Error("The wallet returned an invalid transaction digest.");
    const read = readTransaction(context.config);
    for (let attempt = 0; attempt < 12; attempt++) {
      assertWallet(context);
      const transaction = await read(digest).catch(() => null);
      assertWallet(context);
      if (transaction?.digest === digest && typeof transaction.checkpoint === "bigint" && transaction.checkpoint >= 0n) {
        const status = transaction.effects?.status;
        if (status?.success === false) throw new EnergyApiError(status.error?.description || "The wallet transaction failed.", "TRANSACTION_FAILED");
        if (status?.success === true) return transaction;
      }
      if (attempt < 11) await delay(1000);
    }
    throw new EnergyApiError("The wallet transaction is waiting for a finalized checkpoint. Check the same transaction again.", "TRANSACTION_PENDING");
  }

  async function recordGrant(context: StorageBindingWalletContext, pending: Extract<StorageBindingPending, { nodeID: number }>) {
    const current = await response(context.session, pending.operationID, "status");
    const address = assertWallet(context);
    const { config, session } = context;
    ownedNode(current, pending.nodeID, session);
    const receipt = await finalized(context, pending.digest);
    assertWallet(context);
    const owner = deriveID(config, session.characterID);
    const events = (receipt.events?.events ?? []).filter(event => event.eventType && event.sender &&
      requireObjectId(event.sender, "Event sender") === address && event.contents?.value);
    const eventType = (event: string) => `${worldTypeOrigin(config)}::storage_unit::${event}`;
    if (pending.kind === "revocation") {
      const revoked = events.filter(event => normalizeStructTag(event.eventType!) === eventType("NetworkBindingGrantRevokedEvent"))
        .map(event => GrantRevoked.parse(event.contents!.value!))
        .some(event => event.owner === owner && event.grant_id === pending.grantId);
      if (!revoked) throw new EnergyApiError("The finalized transaction did not revoke the reviewed grant.", "TRANSACTION_FAILED");
      return response(session, pending.operationID, "status");
    }
    const node = deriveID(config, pending.nodeID);
    const assembly = deriveID(config, current.assemblyID);
    const requester = deriveID(config, current.requesterID);
    const scopedOperationID = toBase64(Uint8Array.from(scopedGrantOperationID(current)));
    const matches = events.filter(event => normalizeStructTag(event.eventType!) === eventType("NetworkBindingGrantCreatedEvent"))
      .map(event => GrantCreated.parse(event.contents!.value!))
      .filter(event => event.owner === owner && event.node_id === node && event.change.storage_unit_id === assembly &&
        event.change.requester === requester && event.change.binding_revision === String(current.expectedRevision) &&
        event.change.solar_system_id === String(current.solarSystemID) && event.change.tenant === (config.defaultTenant || "dev") &&
        toBase64(Uint8Array.from(event.change.operation_id)) === scopedOperationID &&
        (event.change.source?.node_id ?? null) === (current.sourceNodeID === null ? null : deriveID(config, current.sourceNodeID)) &&
        (event.change.destination?.node_id ?? null) === (current.destinationNodeID === null ? null : deriveID(config, current.destinationNodeID)));
    if (matches.length !== 1) throw new EnergyApiError("The finalized transaction did not create the exact grant for this request.", "TRANSACTION_FAILED");
    assertWallet(context);
    return response(session, current.operationID, "approve", { nodeID: pending.nodeID, grantID: matches[0].grant_id, transactionDigest: pending.digest });
  }

  function publishPending<T extends StorageBindingPending>(context: StorageBindingWalletContext, pending: T) {
    context.onPending?.(pending);
    return pending;
  }

  async function runOwnerTransaction(context: StorageBindingWalletContext, transaction: Transaction, operation: StorageBindingOperation,
    nodeID: number, revokeGrantId?: string) {
    const walletAddress = assertWallet(context);
    let digest: string;
    try {
      ({ digest } = await context.wallet.signAndExecute(transaction, context.config));
    } catch (error) {
      if (!(error instanceof TransactionSubmissionError) || !isValidTransactionDigest(error.digest)) throw error;
      digest = error.digest;
    }
    if (!isValidTransactionDigest(digest)) throw new Error("The wallet returned an invalid transaction digest. Check the wallet history.");
    const submission = { operationID: operation.operationID, nodeID, walletAddress, digest };
    const pending = publishPending(context, revokeGrantId ? { ...submission, kind: "revocation", grantId: revokeGrantId } : { ...submission, kind: "grant" });
    assertWallet(context);
    return recordGrant(context, pending);
  }

  async function submit(context: StorageBindingWalletContext, pending: Extract<StorageBindingPending, { kind: "binding" }>) {
    assertWallet(context);
    const result = await response(context.session, pending.operationID, "submit", {
      transactionUUID: pending.transactionUUID, bytes: pending.bytes, signature: pending.signature,
    });
    assertWallet(context);
    if (result.status === "pending") throw new EnergyApiError("The binding is still pending. Check the same transaction again.", "TRANSACTION_PENDING");
    if (result.status !== "confirmed" || result.digest !== pending.digest) throw new Error("The server has not confirmed the reviewed binding.");
    return result;
  }

  return {
    async request(session: EnergySession, terms: StorageBindingTerms) {
      const reviewed = operationTerms(terms);
      const created = validateOperation(await send<StorageBindingOperation>(session, "/request", reviewed), reviewed.operationID);
      if (!sameTerms(created, reviewed) || created.requesterID !== session.characterID) throw new Error("The recorded request differs from your review.");
      return created;
    },
    async list(session: EnergySession) {
      const operations = await send<StorageBindingOperation[]>(session, "/list");
      if (!Array.isArray(operations)) throw new Error("The server returned an invalid binding inbox.");
      return operations.map(operation => validateOperation(operation));
    },
    async candidates(session: EnergySession) {
      const candidates = await send<StorageBindingCandidates>(session, "/candidates");
      if (candidates.characterID !== session.characterID || !Array.isArray(candidates.storageUnits) ||
          (candidates.turrets !== undefined && !Array.isArray(candidates.turrets)) ||
          (candidates.gates !== undefined && !Array.isArray(candidates.gates)) ||
          (candidates.industryFacilities !== undefined && !Array.isArray(candidates.industryFacilities)))
        throw new Error("The server returned invalid binding candidates for this character.");
      const assemblies: BindingAssemblyCandidate[] = [
        ...candidates.storageUnits.map(candidate => ({ ...candidate, assemblyKind: "storage_unit" as const })),
        ...(candidates.turrets ?? []).map(candidate => ({ ...candidate, assemblyKind: "turret" as const })),
        ...(candidates.gates ?? []).map(candidate => ({ ...candidate, assemblyKind: "gate" as const })),
        ...(candidates.industryFacilities ?? []).map(candidate => ({ ...candidate, assemblyKind: "industry" as const })),
      ];
      assemblies.forEach(validateAdditionalCandidates);
      return { ...candidates, assemblies };
    },
    status: (session: EnergySession, id: string) => response(session, id, "status"),
    decline: (session: EnergySession, id: string, nodeID: number) => response(session, id, "decline", { nodeID: itemID(nodeID) }),
    cancel: (session: EnergySession, id: string) => response(session, id, "cancel"),
    async approveGrant(context: StorageBindingWalletContext, operation: StorageBindingOperation, nodeID: number) {
      itemID(nodeID);
      const current = await reviewedStatus(context, operation);
      const row = ownedNode(current, nodeID, context.session);
      if (!isOpen(current)) throw new Error("The binding request is closed.");
      if (hasLiveApproval(row, Date.now())) return current;
      const prepared = await send<PreparedGrant>(context.session, `/${current.operationID}/prepare-grant`, { nodeID });
      const transaction = validateGrantTransaction(prepared, current, nodeID, context);
      return runOwnerTransaction(context, transaction, current, nodeID);
    },
    async revokeGrant(context: StorageBindingWalletContext, operation: StorageBindingOperation, nodeID: number) {
      itemID(nodeID);
      const current = await reviewedStatus(context, operation);
      const row = ownedNode(current, nodeID, context.session);
      if (!isOpen(current) || !row.approval || !hasLiveApproval(row, Date.now())) throw new Error("There is no active approval to revoke.");
      const transaction = new Transaction();
      const grant = requireObjectId(row.approval.grantId, "Approved grant");
      const owner = deriveID(context.config, context.session.characterID);
      const module = bindingMoveModule(current.assemblyKind);
      transaction.moveCall({ target: `${requireObjectId(context.config.packageId, "World package")}::${module}::revoke_network_binding_grant`,
        arguments: [transaction.object(grant), transaction.object(owner)] });
      return runOwnerTransaction(context, transaction, current, nodeID, grant);
    },
    async executeBinding(context: StorageBindingWalletContext, operation: StorageBindingOperation) {
      const current = await reviewedStatus(context, operation);
      if (!canExecuteStorageBinding(current, context.session.characterID))
        throw new Error("Every affected Network Node owner must have a live, finalized exact OwnerCap approval.");
      const prepared = await send<PreparedBinding>(context.session, `/${current.operationID}/prepare`);
      const transaction = await validateBindingTransaction(prepared, current, context);
      const walletAddress = assertWallet(context);
      const signed = await context.wallet.signTransaction(transaction, context.config);
      assertWallet(context);
      if (signed.bytes !== prepared.transactionBytes || !signed.signature) throw new Error("The wallet changed the reviewed binding transaction.");
      const pending: Extract<StorageBindingPending, { kind: "binding" }> = {
        kind: "binding", walletAddress, operationID: current.operationID, transactionUUID: prepared.transactionUUID,
        bytes: signed.bytes, signature: signed.signature, digest: prepared.digest,
      };
      publishPending(context, pending);
      return submit(context, pending);
    },
    async resume(context: StorageBindingWalletContext, pending: StorageBindingPending) {
      if (pending.walletAddress !== assertWallet(context)) throw new Error("Connect the wallet that submitted this transaction.");
      return pending.kind === "binding" ? submit(context, pending) : recordGrant(context, pending);
    },
  };
}
