import assert from "node:assert/strict";
import test from "node:test";
import { bcs } from "@mysten/sui/bcs";
import { Transaction } from "@mysten/sui/transactions";
import { normalizeSuiAddress, SUI_CLOCK_OBJECT_ID, toBase64 } from "@mysten/sui/utils";
import { configFromEnv, resolveAssemblyId } from "../src/assembly/config.ts";
import {
  canExecuteStorageBinding, createStorageBindingClient, findNetworkBindingShortcutCandidate, readStorageBindingPending,
  type BindingAssemblyKind, type StorageBindingCandidate, type StorageBindingOperation, type StorageBindingPending, type StorageBindingWalletContext,
} from "../src/energy/storageBindings.ts";
import { TransactionSubmissionError } from "../src/wallet.ts";

const address = (value: number) => normalizeSuiAddress(`0x${value.toString(16)}`);
const config = configFromEnv({ VITE_EVE_WORLD_PACKAGE_ID: address(71), VITE_OBJECT_REGISTRY_ID: address(72), VITE_ENERGY_CONFIG_ID: address(73) });
const operationID = "176c5743-e7b1-4427-8338-53fc96d063dd";
const operationBytes = Array.from(operationID.replace(/-/g, "").match(/../g)!, value => parseInt(value, 16));
const digest = "11111111111111111111111111111111";
const derive = (id: number) => resolveAssemblyId(config, new URLSearchParams({ itemId: String(id), tenant: "dev" }));
const expiresAtMs = Date.now() + 90_000;
const grant = (nodeID: number, ownerID: number) => ({ nodeID, ownerID, verified: true,
  approval: { nodeItemId: String(nodeID), digest, grantId: address(nodeID + 1000), expiresAtMs } });
const operation: StorageBindingOperation = {
  operationID, assemblyID: 201, sourceNodeID: 301, destinationNodeID: 401, requesterID: 101,
  solarSystemID: 501, expectedRevision: 2, status: "awaiting_approval", bindingReady: true,
  approvals: [grant(301, 102), grant(401, 103)],
};
const turretOperation: StorageBindingOperation = { ...operation, assemblyKind: "turret" };

const assemblyTypes = {
  storage_unit: "storage_unit::StorageUnit",
  turret: "turret::Turret",
  gate: "gate::Gate",
  industry: "assembly::Assembly",
};

const ok = (data: unknown) => new Response(JSON.stringify({ success: true, data }));
function context(characterID = operation.requesterID): StorageBindingWalletContext & { pending: StorageBindingPending[]; signed: number; executed: number } {
  const walletAddress = address(characterID);
  const output = { pending: [] as StorageBindingPending[], signed: 0, executed: 0, config,
    session: { token: "test-token", walletAddress, characterID, expiresAt: Date.now() + 90_000 },
    wallet: { address: walletAddress, chain: "sui:localnet" as const, name: "test", dispose() {}, async disconnect() {}, subscribe: () => () => {},
      async signTransaction(transaction: Transaction) { output.signed++; return { bytes: toBase64(await transaction.build()), signature: "Ag==" }; },
      async signAndExecute() { output.executed++; return { digest }; },
    },
    onPending(pending: StorageBindingPending) { output.pending.push(pending); },
  };
  return output;
}

function shared(transaction: Transaction, objectId: string) {
  return transaction.sharedObjectRef({ objectId, initialSharedVersion: "1", mutable: true });
}

function receiving(transaction: Transaction, objectId: string) {
  return transaction.receivingRef({ objectId, version: "1", digest });
}

async function grantBytes(options: { wrongStorage?: boolean; kind?: BindingAssemblyKind; additionalAttach?: boolean } = {}) {
  const transaction = new Transaction();
  const moveModule = assemblyTypes[options.kind ?? "storage_unit"].split("::")[0];
  const scope = (name: string) => `${config.packageId}::${moveModule}::${name}`;
  const endpointType = `${config.packageId}::storage_unit::NetworkBindingEndpoint`;
  const storage = shared(transaction, derive(operation.assemblyID));
  const source = shared(transaction, derive(operation.sourceNodeID!));
  const destination = shared(transaction, derive(operation.destinationNodeID!));
  const requester = shared(transaction, derive(operation.requesterID));
  const owner = shared(transaction, derive(operation.approvals[0].ownerID));
  const constructor = options.additionalAttach === undefined ? "new_network_binding_change" : "new_additional_network_binding_change";
  const terms = transaction.moveCall({ target: scope(constructor), arguments: [
    options.wrongStorage ? shared(transaction, derive(202)) : storage,
    requester, transaction.pure.vector("u8", operationBytes),
    transaction.moveCall({ target: "0x1::option::some", typeArguments: [endpointType], arguments: [
      transaction.moveCall({ target: scope("network_binding_endpoint"), arguments: [source] }),
    ] }),
    transaction.moveCall({ target: "0x1::option::some", typeArguments: [endpointType], arguments: [
      transaction.moveCall({ target: scope("network_binding_endpoint"), arguments: [destination] }),
    ] }),
    transaction.pure.u64(operation.solarSystemID),
    ...(options.additionalAttach === undefined ? [] : [transaction.pure.bool(options.additionalAttach)]),
  ] });
  transaction.moveCall({ target: scope("grant_network_binding_change"), arguments: [
    storage, source, owner, receiving(transaction, address(799)), terms, transaction.pure.u64(expiresAtMs), shared(transaction, SUI_CLOCK_OBJECT_ID),
  ] });
  return toBase64(await transaction.build({ onlyTransactionKind: true }));
}

function grantEvent(options: { wrongNode?: boolean; kind?: BindingAssemblyKind; scopeTag?: number } = {}) {
  const endpoint = bcs.struct("Endpoint", { node_id: bcs.Address, location_revision: bcs.u64() });
  const terms = bcs.struct("Terms", { operation_id: bcs.vector(bcs.u8()), storage_unit_id: bcs.Address, storage_unit_type: bcs.u64(), requester: bcs.Address,
    requester_wallet: bcs.Address, requester_revision: bcs.u64(), source: bcs.option(endpoint), destination: bcs.option(endpoint), binding_revision: bcs.u64(),
    location_revision: bcs.u64(), tenant: bcs.string(), solar_system_id: bcs.u64() });
  const event = bcs.struct("Grant", { grant_id: bcs.Address, change: terms, node_id: bcs.Address, owner: bcs.Address, expires_at_ms: bcs.u64() });
  const typeID = { storage_unit: 860, turret: 92279, gate: 8888, industry: 8899 }[options.kind ?? "storage_unit"];
  return {
    eventType: `${config.packageId}::storage_unit::NetworkBindingGrantCreatedEvent`, sender: address(102),
    contents: { value: event.serialize({ grant_id: address(1301), node_id: derive(options.wrongNode ? 401 : 301), owner: derive(102), expires_at_ms: expiresAtMs,
      change: { operation_id: options.scopeTag === undefined ? operationBytes : [...operationBytes, options.scopeTag],
        storage_unit_id: derive(201), storage_unit_type: typeID,
        requester: derive(101), requester_wallet: address(101),
        requester_revision: 0, source: { node_id: derive(301), location_revision: 0 }, destination: { node_id: derive(401), location_revision: 0 },
        binding_revision: 2, location_revision: 0, tenant: "dev", solar_system_id: 501 },
    }).toBytes() },
  };
}

async function preparedBinding(options: {
  wrongGrant?: boolean;
  kind?: BindingAssemblyKind;
  useStorageCap?: boolean;
  action?: "delink" | "link" | "relink" | "attach_additional" | "detach_additional";
  mutation?: string;
} = {}) {
  const transaction = new Transaction();
  const moveModule = assemblyTypes[options.kind ?? "storage_unit"].split("::")[0];
  const scope = (name: string) => `${config.packageId}::${moveModule}::${name}`;
  const storage = shared(transaction, derive(operation.assemblyID));
  const requester = shared(transaction, derive(operation.requesterID));
  const clock = shared(transaction, SUI_CLOCK_OBJECT_ID);
  const signerRegistry = shared(transaction, address(600));
  const typeArguments = [`${config.packageId}::${assemblyTypes[options.useStorageCap ? "storage_unit" : options.kind ?? "storage_unit"]}`];
  const action = options.action ?? "relink";
  const approvals = action === "delink" ? operation.approvals.slice(0, 1)
    : action === "link" ? operation.approvals.slice(1) : operation.approvals;
  const roles = approvals.map((entry, index) => {
    const node = shared(transaction, derive(entry.nodeID));
    const owner = shared(transaction, derive(entry.ownerID));
    const grantObject = shared(transaction, options.wrongGrant && index === 0 ? address(991) : entry.approval!.grantId);
    const approval = transaction.moveCall({ target: scope("authorize_network_binding_change"), arguments: [
      grantObject, storage, node, owner, receiving(transaction, address(entry.nodeID + 2000)), transaction.pure.vector("u8", [1]), signerRegistry, clock,
    ] });
    return { node, owner, approval };
  });
  const [cap, receipt] = transaction.moveCall({ target: `${config.packageId}::character::borrow_owner_cap`, typeArguments,
    arguments: [requester, receiving(transaction, address(699))] });
  const mutation = options.mutation ?? `${action}_network_node`;
  transaction.moveCall({ target: scope(mutation), arguments: [
    storage, requester, cap, receipt, ...roles.map(role => role.node), ...roles.map(role => role.owner),
    ...roles.map(role => role.approval), ...(action === "link" || action === "relink" ? [shared(transaction, config.energyConfigId)] : []),
  ] });
  transaction.moveCall({ target: `${config.packageId}::character::return_owner_cap`, typeArguments, arguments: [requester, cap, receipt] });
  transaction.setSender(address(101));
  transaction.setGasOwner(address(700));
  transaction.setGasBudget(20_000);
  transaction.setGasPrice(1);
  transaction.setGasPayment([{ objectId: address(701), version: "1", digest }]);
  const transactionBytes = toBase64(await transaction.build());
  return { operationID, transactionUUID: operationID, transactionBytes, transactionData: transactionBytes,
    expiresAt: expiresAtMs, walletAddress: address(101), sponsorAddress: address(700), digest: await transaction.getDigest() };
}

test("binding readiness requires a live server-verified exact grant for both affected nodes", () => {
  assert.equal(canExecuteStorageBinding(operation, 101), true);
  assert.equal(canExecuteStorageBinding({ ...operation, bindingReady: false }, 101), false);
  assert.equal(canExecuteStorageBinding(operation, 102), false);
  assert.equal(canExecuteStorageBinding({ ...operation, approvals: [operation.approvals[0], { ...operation.approvals[1], verified: undefined }] }, 101), false);
  assert.equal(canExecuteStorageBinding({ ...operation, approvals: [operation.approvals[0]] }, 101), false);
  assert.equal(canExecuteStorageBinding(operation, 101, expiresAtMs), false);
  assert.equal(canExecuteStorageBinding({ ...operation, approvals: [operation.approvals[0], { ...operation.approvals[1], approval: { ...operation.approvals[1].approval!, grantId: address(1301) } }] }, 101), false);
  assert.equal(canExecuteStorageBinding({ ...operation, destinationNodeID: null, approvals: [operation.approvals[0]] }, 101), true);
  assert.equal(canExecuteStorageBinding({ ...operation, sourceNodeID: null, approvals: [operation.approvals[1]] }, 101), true);
});

test("supplemental requests keep the primary endpoint and require each node to grant consent", async () => {
  const actor = context();
  const terms = { ...operation, operationKind: "attach_additional" as const };
  let status: StorageBindingOperation = terms;
  const api = createStorageBindingClient(async (url, request) => {
    assert.match(String(url), /\/request$/);
    assert.deepEqual(JSON.parse(String(request?.body)), { operationID, assemblyID: 201, operationKind: "attach_additional",
      sourceNodeID: 301, destinationNodeID: 401 });
    return ok(status);
  });
  assert.equal((await api.request(actor.session, terms)).operationKind, "attach_additional");
  status = operation;
  await assert.rejects(api.request(actor.session, terms), /recorded request differs/);
  await assert.rejects(api.request(actor.session, { ...terms, sourceNodeID: null }), /primary Network Node/);
  assert.equal(canExecuteStorageBinding({ ...terms, approvals: [grant(301, 102), grant(401, 102)] }, 101), true);
  assert.equal(canExecuteStorageBinding({ ...terms, approvals: [grant(301, 102)] }, 101), false);
  assert.equal(canExecuteStorageBinding({ ...terms, sourceNodeID: null, approvals: [grant(401, 103)] }, 101), false);
});

const candidateFamilies = {
  storageUnits: "storage_unit",
  turrets: "turret",
  gates: "gate",
  industryFacilities: "industry",
} as const;

test("candidate reads distinguish persisted additional links from eligible destinations for every family", async () => {
  const actor = context();
  const source = { nodeID: 301, name: "Primary", ownerID: 102, distanceMeters: 1_000 };
  const linked = { nodeID: 401, name: "Attached", ownerID: 103, distanceMeters: 2_000 };
  const available = { nodeID: 501, name: "Available", ownerID: 104, distanceMeters: 3_000 };
  for (const [family, assemblyKind] of Object.entries(candidateFamilies)) {
    const candidate = { assemblyID: 201, name: "Assembly", sourceNode: source, destinations: [],
      additionalNodeIDs: [401, 402], additionalNodes: [linked], additionalDestinations: [available] };
    let published: StorageBindingCandidate = candidate;
    const api = createStorageBindingClient(async () => ok({ characterID: actor.session.characterID,
      storageUnits: [], [family]: [published] }));
    const result = await api.candidates(actor.session);
    assert.deepEqual(result.assemblies, [{ ...candidate, assemblyKind }]);
    assert.equal(findNetworkBindingShortcutCandidate(result, actor.session, { action: "delink", assemblyID: 201 }, Date.now() + 1_000), null);
    published = { ...candidate, additionalDestinations: [linked] };
    await assert.rejects(api.candidates(actor.session), /invalid additional Network Node candidates/);
    published = { ...candidate, sourceNode: null };
    await assert.rejects(api.candidates(actor.session), /invalid additional Network Node candidates/);
  }
});

const supplementalActions = [
  { operationKind: "attach_additional", attach: true, tag: 1 },
  { operationKind: "detach_additional", attach: false, tag: 2 },
] as const;

for (const kind of Object.values(candidateFamilies)) {
  for (const { operationKind, attach, tag } of supplementalActions) {
    test(`${kind} ${operationKind} verifies the grant scope and family before registration`, async () => {
      const actor = context(102);
      const terms = { ...operation, assemblyKind: kind, operationKind };
      const waiting = { ...terms, bindingReady: false,
        approvals: [{ ...operation.approvals[0], approval: null }, operation.approvals[1]] };
      let preparedAttach = !attach;
      let preparedKind: BindingAssemblyKind = kind;
      let scopeTag = tag === 1 ? 2 : 1;
      let recorded = 0;
      const api = createStorageBindingClient(async (url, request) => {
        if (String(url).endsWith("/status")) return ok(waiting);
        if (String(url).endsWith("/prepare-grant")) return ok({ operationID, nodeID: 301, walletAddress: address(102),
          expiresAtMs, transactionKind: await grantBytes({ kind: preparedKind, additionalAttach: preparedAttach }) });
        assert.match(String(url), /\/approve$/);
        assert.deepEqual(JSON.parse(String(request?.body)), { nodeID: 301, grantID: address(1301), transactionDigest: digest });
        recorded++;
        return ok(terms);
      }, { readTransaction: async () => ({ digest, checkpoint: 7n, effects: { status: { success: true } },
        events: { events: [grantEvent({ kind, scopeTag })] } }) });
      await assert.rejects(api.approveGrant(actor, waiting, 301), /differs from the reviewed request/);
      preparedAttach = attach;
      preparedKind = kind === "storage_unit" ? "turret" : "storage_unit";
      await assert.rejects(api.approveGrant(actor, waiting, 301), /differs from the reviewed request/);
      assert.equal(actor.executed, 0);
      preparedKind = kind;
      await assert.rejects(api.approveGrant(actor, waiting, 301), { code: "TRANSACTION_FAILED" });
      assert.equal(recorded, 0);
      scopeTag = tag;
      assert.equal((await api.approveGrant(actor, waiting, 301)).operationKind, operationKind);
      assert.equal(recorded, 1);
    });

    test(`${kind} ${operationKind} signs only the reviewed link change with both grants`, async () => {
      const actor = context();
      const approved = { ...operation, assemblyKind: kind, operationKind };
      let live: StorageBindingOperation = { ...approved, approvals: [grant(301, 102), { ...grant(401, 103), verified: false }] };
      let prepared = await preparedBinding({ kind });
      const actions: string[] = [];
      const api = createStorageBindingClient(async (url, request) => {
        const action = String(url).split("/").at(-1)!;
        actions.push(action);
        if (action === "status") return ok(live);
        if (action === "prepare") return ok(prepared);
        assert.equal(action, "submit");
        assert.equal(JSON.parse(String(request?.body)).bytes, prepared.transactionBytes);
        return ok({ ...approved, status: "confirmed", digest: prepared.digest });
      });
      await assert.rejects(api.executeBinding(actor, approved), /Every affected Network Node owner/);
      assert.deepEqual(actions, ["status"]);
      live = approved;
      await assert.rejects(api.executeBinding(actor, approved), /differs from the reviewed request/);
      if (kind !== "storage_unit") {
        prepared = await preparedBinding({ kind, action: operationKind, useStorageCap: true });
        await assert.rejects(api.executeBinding(actor, approved), /differs from the reviewed request/);
      }
      assert.equal(actor.signed, 0);
      prepared = await preparedBinding({ kind, action: operationKind });
      assert.equal((await api.executeBinding(actor, approved)).status, "confirmed");
      assert.equal(actor.signed, 1);
    });
  }
}

test("the monitor identifies each candidate family and accepts older servers' candidate lists", async () => {
  const actor = context();
  const storage = { assemblyID: 202, name: "Storage", sourceNode: null, destinations: [] };
  const turret = { ...storage, assemblyID: 203, name: "Turret" };
  const gate = { ...storage, assemblyID: 204, name: "Gate" };
  const industry = { ...storage, assemblyID: 205, name: "Industry" };
  let exposeTurrets = false;
  let exposeGates = false;
  let exposeIndustry = false;
  const api = createStorageBindingClient(async () => ok({
    characterID: actor.session.characterID,
    storageUnits: [storage],
    ...(exposeTurrets ? { turrets: [turret] } : {}),
    ...(exposeGates ? { gates: [gate] } : {}),
    ...(exposeIndustry ? { industryFacilities: [industry] } : {}),
  }));
  assert.deepEqual((await api.candidates(actor.session)).assemblies, [{ ...storage, assemblyKind: "storage_unit" }]);
  exposeTurrets = true;
  assert.deepEqual((await api.candidates(actor.session)).assemblies, [
    { ...storage, assemblyKind: "storage_unit" }, { ...turret, assemblyKind: "turret" },
  ]);
  exposeGates = true;
  assert.deepEqual((await api.candidates(actor.session)).assemblies, [
    { ...storage, assemblyKind: "storage_unit" }, { ...turret, assemblyKind: "turret" }, { ...gate, assemblyKind: "gate" },
  ]);
  exposeIndustry = true;
  assert.deepEqual((await api.candidates(actor.session)).assemblies, [
    { ...storage, assemblyKind: "storage_unit" }, { ...turret, assemblyKind: "turret" }, { ...gate, assemblyKind: "gate" },
    { ...industry, assemblyKind: "industry" },
  ]);
});

for (const action of ["delink", "link"] as const) {
  test(`a ${action} shortcut selects only the exact eligible candidate from a fresh character session`, () => {
    const now = Date.now();
    const session = context().session;
    const availableUntil = now + 1_000;
    const attached = { assemblyID: 201, name: "Assembly", assemblyKind: "industry" as const,
      sourceNode: { nodeID: 301, name: "Source", ownerID: 102, distanceMeters: 1_000 },
      destinations: [{ nodeID: 401, name: "Destination", ownerID: 103, distanceMeters: 2_000 }] };
    const detached = { ...attached, sourceNode: null };
    const selected = action === "link" ? detached : attached;
    const unavailable = action === "link" ? attached : detached;
    const elsewhere = { ...selected, assemblyID: 202 };
    const shortcut = { action, assemblyID: 201 };
    const candidates = { characterID: session.characterID, assemblies: [elsewhere, selected] };
    const findCandidate = findNetworkBindingShortcutCandidate;
    assert.equal(findCandidate(candidates, session, shortcut, availableUntil, now), selected);
    assert.equal(findCandidate(candidates, null, shortcut, availableUntil, now), null);
    assert.equal(findCandidate(candidates, session, { ...shortcut, assemblyID: null }, availableUntil, now), null);
    assert.equal(findCandidate(candidates, session, { ...shortcut, assemblyID: 203 }, availableUntil, now), null);
    assert.equal(findCandidate(candidates, session, shortcut, now, now), null);
    assert.equal(findCandidate(candidates, { ...session, expiresAt: now }, shortcut, availableUntil, now), null);
    assert.equal(findCandidate(candidates, { ...session, characterID: 102 }, shortcut, availableUntil, now), null);
    assert.equal(findCandidate({ ...candidates, assemblies: [elsewhere, unavailable] }, session, shortcut, availableUntil, now), null);
    assert.equal(findCandidate({ ...candidates, assemblies: [elsewhere, selected, selected] }, session, shortcut, availableUntil, now), null);
    const withoutDestinations = { ...selected, destinations: [] };
    const expected = action === "link" ? null : withoutDestinations;
    assert.equal(findCandidate({ ...candidates, assemblies: [elsewhere, withoutDestinations] }, session, shortcut, availableUntil, now), expected);
  });
}

test("binding click rechecks live server status before preparing or signing anything", async () => {
  const actor = context();
  const routes: string[] = [];
  const api = createStorageBindingClient(async (url, request) => {
    routes.push(String(url));
    assert.equal(new Headers(request!.headers).get("Authorization"), "Bearer test-token");
    return ok({ ...operation, bindingReady: false });
  });
  await assert.rejects(api.executeBinding(actor, operation), /Every affected Network Node owner/);
  assert.deepEqual(routes, [`/evejs/energy/storage-bindings/${operationID}/status`]);
  assert.equal(actor.signed, 0);
});

test("linking a detached assembly requires its selected destination owner's verified grant before prepare", async () => {
  const actor = context();
  const link = { ...operation, sourceNodeID: null, approvals: [operation.approvals[1]] };
  const prepared = await preparedBinding({ action: "link" });
  let status = { ...link, approvals: [{ ...operation.approvals[1], verified: false }] };
  const calls: string[] = [];
  const api = createStorageBindingClient(async (url, request) => {
    const action = String(url).split("/").at(-1)!;
    calls.push(action);
    if (action === "status") return ok(status);
    if (action === "prepare") return ok(prepared);
    assert.equal(action, "submit");
    assert.equal(JSON.parse(String(request?.body)).bytes, prepared.transactionBytes);
    return ok({ ...link, status: "confirmed", digest: prepared.digest });
  });
  assert.equal(canExecuteStorageBinding(status, actor.session.characterID), false);
  await assert.rejects(api.executeBinding(actor, link), /Every affected Network Node owner/);
  assert.deepEqual(calls, ["status"]);
  assert.equal(actor.signed, 0);
  status = link;
  assert.equal((await api.executeBinding(actor, link)).status, "confirmed");
  assert.deepEqual(calls, ["status", "status", "prepare", "submit"]);
  assert.equal(actor.signed, 1);
});

test("grant approval waits for a finalized checkpoint, then records the exact reviewed event", async () => {
  const actor = context(102);
  const waiting = { ...operation, bindingReady: false, approvals: [{ ...operation.approvals[0], approval: null }, operation.approvals[1]] };
  const calls: string[] = [];
  let checkpoint: bigint | undefined;
  const api = createStorageBindingClient(async (url, request) => {
    const action = String(url).split("/").at(-1)!;
    calls.push(action);
    if (action === "status") return ok(waiting);
    if (action === "prepare-grant") return ok({ operationID, nodeID: 301, walletAddress: address(102), expiresAtMs, transactionKind: await grantBytes() });
    assert.equal(action, "approve");
    assert.deepEqual(JSON.parse(String(request?.body)), { nodeID: 301, grantID: address(1301), transactionDigest: digest });
    assert.equal(typeof checkpoint, "bigint");
    return ok(operation);
  }, {
    readTransaction: async () => ({ digest, checkpoint, effects: { status: { success: true } }, events: { events: [grantEvent()] } }),
    delay: async () => { assert.equal(calls.includes("approve"), false); checkpoint = 9n; },
  });
  assert.deepEqual(await api.approveGrant(actor, waiting, 301), { ...operation, bindingReady: false });
  assert.deepEqual(calls, ["status", "prepare-grant", "status", "approve"]);
  assert.equal(actor.executed, 1);
  assert.deepEqual(readStorageBindingPending(JSON.stringify(actor.pending[0]), address(102)), actor.pending[0]);
});

test("a mismatched prepared node grant never opens a wallet prompt", async () => {
  const actor = context(102);
  const waiting = { ...operation, bindingReady: false, approvals: [{ ...operation.approvals[0], approval: null }, operation.approvals[1]] };
  const api = createStorageBindingClient(async url => String(url).endsWith("/status") ? ok(waiting)
    : ok({ operationID, nodeID: 301, walletAddress: address(102), expiresAtMs, transactionKind: await grantBytes({ wrongStorage: true }) }));
  await assert.rejects(api.approveGrant(actor, waiting, 301), /differs from the reviewed request/);
  assert.equal(actor.executed, 0);
});

test("a checkpointed event for a different node cannot be registered as approval", async () => {
  const actor = context(102);
  const waiting = { ...operation, bindingReady: false, approvals: [{ ...operation.approvals[0], approval: null }, operation.approvals[1]] };
  const api = createStorageBindingClient(async url => {
    if (String(url).endsWith("/status")) return ok(waiting);
    assert.equal(String(url).endsWith("/prepare-grant"), true);
    return ok({ operationID, nodeID: 301, walletAddress: address(102), expiresAtMs, transactionKind: await grantBytes() });
  }, { readTransaction: async () => ({ digest, checkpoint: 8n, effects: { status: { success: true } }, events: { events: [grantEvent({ wrongNode: true })] } }) });
  await assert.rejects(api.approveGrant(actor, waiting, 301), { code: "TRANSACTION_FAILED" });
  assert.equal(actor.executed, 1);
});

test("revoke uses the verified grant and waits for its exact finalized revocation", async () => {
  const actor = context(102);
  const revoked = { ...operation, bindingReady: false, approvals: [{ ...operation.approvals[0], verified: false }, operation.approvals[1]] };
  let finalized = false;
  actor.wallet.signAndExecute = async transaction => {
    actor.executed++;
    const call = transaction.getData().commands[0].MoveCall;
    assert.equal(call?.function, "revoke_network_binding_grant");
    return { digest };
  };
  const revokeEvent = bcs.struct("Revoked", { grant_id: bcs.Address, owner: bcs.Address });
  const api = createStorageBindingClient(async url => {
    assert.equal(String(url).endsWith("/status"), true);
    return ok(finalized ? revoked : operation);
  }, { readTransaction: async () => {
    finalized = true;
    return { digest, checkpoint: 8n, effects: { status: { success: true } }, events: { events: [{
      eventType: `${config.packageId}::storage_unit::NetworkBindingGrantRevokedEvent`, sender: address(102),
      contents: { value: revokeEvent.serialize({ grant_id: address(1301), owner: derive(102) }).toBytes() },
    }] } };
  } });
  assert.deepEqual(await api.revokeGrant(actor, operation, 301), revoked);
  assert.equal(actor.executed, 1);
  assert.deepEqual(actor.pending[0], { kind: "revocation", digest, operationID, walletAddress: address(102), nodeID: 301, grantId: address(1301) });
});

test("an uncertain owner grant can resume without a second wallet signature", async () => {
  const actor = context(102);
  actor.wallet.signAndExecute = async () => { actor.executed++; throw new TransactionSubmissionError("Lost RPC response", digest); };
  const waiting = { ...operation, bindingReady: false, approvals: [{ ...operation.approvals[0], approval: null }, operation.approvals[1]] };
  let checkpoint: bigint | undefined;
  let approvals = 0;
  const api = createStorageBindingClient(async url => {
    if (String(url).endsWith("/status")) return ok(waiting);
    if (String(url).endsWith("/prepare-grant")) return ok({ operationID, nodeID: 301, walletAddress: address(102), expiresAtMs, transactionKind: await grantBytes() });
    approvals++;
    return ok(operation);
  }, { readTransaction: async () => ({ digest, checkpoint, effects: { status: { success: true } }, events: { events: [grantEvent()] } }), delay: async () => {} });
  await assert.rejects(api.approveGrant(actor, waiting, 301), { code: "TRANSACTION_PENDING" });
  assert.equal(approvals, 0);
  assert.equal(actor.pending[0].digest, digest);
  checkpoint = 9n;
  await api.resume(actor, actor.pending[0]);
  assert.equal(approvals, 1);
  assert.equal(actor.executed, 1);
});

test("the reviewed binding submits exact signed bytes once and can recover the same submission", async () => {
  const actor = context();
  const prepared = await preparedBinding();
  const submissions: unknown[] = [];
  const api = createStorageBindingClient(async (url, request) => {
    if (String(url).endsWith("/status")) return ok(operation);
    if (String(url).endsWith("/prepare")) return ok(prepared);
    submissions.push(JSON.parse(String(request?.body)));
    if (submissions.length === 1) return new Response(JSON.stringify({ success: false, errorMsg: "TRANSACTION_PENDING" }), { status: 409 });
    return ok({ ...operation, status: "confirmed", digest: prepared.digest });
  });
  await assert.rejects(api.executeBinding(actor, operation), { code: "TRANSACTION_PENDING" });
  const recovered = readStorageBindingPending(JSON.stringify(actor.pending[0]), address(101))!;
  assert.equal((await api.resume(actor, recovered)).status, "confirmed");
  assert.deepEqual(submissions, Array(2).fill({ transactionUUID: operationID, bytes: prepared.transactionBytes, signature: "Ag==" }));
  assert.equal(actor.signed, 1);
});

test("a prepared binding for a different grant never opens the requester wallet", async () => {
  const actor = context();
  const prepared = await preparedBinding({ wrongGrant: true });
  const api = createStorageBindingClient(async url => ok(String(url).endsWith("/status") ? operation : prepared));
  await assert.rejects(api.executeBinding(actor, operation), /differs from the reviewed request/);
  assert.equal(actor.signed, 0);
});

test("a Smart Turret owner grant waits for its exact finalized event before registration", async () => {
  const actor = context(102);
  const waiting = { ...turretOperation, bindingReady: false,
    approvals: [{ ...operation.approvals[0], approval: null }, operation.approvals[1]] };
  const calls: string[] = [];
  let checkpoint: bigint | undefined;
  const api = createStorageBindingClient(async (url, request) => {
    const action = String(url).split("/").at(-1)!;
    calls.push(action);
    if (action === "status") return ok(waiting);
    if (action === "prepare-grant") return ok({ operationID, nodeID: 301,
      walletAddress: address(102), expiresAtMs, transactionKind: await grantBytes({ kind: "turret" }) });
    assert.equal(action, "approve");
    assert.deepEqual(JSON.parse(String(request?.body)), { nodeID: 301, grantID: address(1301), transactionDigest: digest });
    assert.equal(checkpoint, 9n);
    return ok(turretOperation);
  }, {
    readTransaction: async () => ({ digest, checkpoint, effects: { status: { success: true } },
      events: { events: [grantEvent({ kind: "turret" })] } }),
    delay: async () => { assert.equal(calls.includes("approve"), false); checkpoint = 9n; },
  });
  assert.equal((await api.approveGrant(actor, waiting, 301)).assemblyKind, "turret");
  assert.deepEqual(calls, ["status", "prepare-grant", "status", "approve"]);
  assert.equal(actor.executed, 1);
});

test("Smart Turret prepare and signing require both verified grants and the Turret OwnerCap family", async () => {
  const actor = context();
  const calls: string[] = [];
  const validBinding = await preparedBinding({ kind: "turret" });
  const wrongCapBinding = await preparedBinding({ kind: "turret", useStorageCap: true });
  let live = { ...turretOperation, approvals: [operation.approvals[0], { ...operation.approvals[1], verified: false }] };
  let prepared = wrongCapBinding;
  const api = createStorageBindingClient(async (url, request) => {
    const action = String(url).split("/").at(-1)!;
    calls.push(action);
    if (action === "status") return ok(live);
    if (action === "prepare") return ok(prepared);
    assert.equal(action, "submit");
    assert.deepEqual(JSON.parse(String(request?.body)), { transactionUUID: operationID, bytes: validBinding.transactionBytes, signature: "Ag==" });
    return ok({ ...turretOperation, status: "confirmed", digest: validBinding.digest });
  });
  await assert.rejects(api.executeBinding(actor, turretOperation), /Every affected Network Node owner/);
  assert.deepEqual(calls, ["status"]);
  assert.equal(actor.signed, 0);
  live = turretOperation;
  await assert.rejects(api.executeBinding(actor, turretOperation), /differs from the reviewed request/);
  assert.equal(actor.signed, 0);
  prepared = validBinding;
  assert.equal((await api.executeBinding(actor, turretOperation)).status, "confirmed");
  assert.equal(actor.signed, 1);
});

test("changing a reviewed Smart Turret request to a Storage Unit fails before prepare", async () => {
  const actor = context();
  const calls: string[] = [];
  const api = createStorageBindingClient(async url => {
    calls.push(String(url).split("/").at(-1)!);
    return ok(operation);
  });
  await assert.rejects(api.executeBinding(actor, turretOperation), /The binding request changed/);
  assert.deepEqual(calls, ["status"]);
  assert.equal(actor.signed, 0);
});

const powerBindingFamilies = [
  { kind: "gate", label: "Smart Gate", cap: "Gate", wrongMutation: "link_gates" },
  { kind: "industry", label: "Smart Industry", cap: "Assembly", wrongMutation: "online" },
] as const;

for (const { kind, label, cap, wrongMutation } of powerBindingFamilies) {
  const powerBinding: StorageBindingOperation = { ...operation, assemblyKind: kind };

  test(`${label} power approval uses the native Move module and registers only a checkpointed grant`, async () => {
    const actor = context(102);
    const waiting = { ...powerBinding, bindingReady: false,
      approvals: [{ ...operation.approvals[0], approval: null }, operation.approvals[1]] };
    const actions: string[] = [];
    let checkpoint: bigint | undefined;
    let transactionKind = await grantBytes({ kind: "turret" });
    const api = createStorageBindingClient(async (url, request) => {
      const action = String(url).split("/").at(-1)!;
      actions.push(action);
      if (action === "status") return ok(waiting);
      if (action === "prepare-grant") return ok({ operationID, nodeID: 301,
        walletAddress: address(102), expiresAtMs, transactionKind });
      assert.equal(action, "approve");
      assert.deepEqual(JSON.parse(String(request?.body)), { nodeID: 301, grantID: address(1301), transactionDigest: digest });
      assert.equal(checkpoint, 9n);
      return ok(powerBinding);
    }, {
      readTransaction: async () => ({ digest, checkpoint, effects: { status: { success: true } },
        events: { events: [grantEvent({ kind })] } }),
      delay: async () => { assert.equal(actions.includes("approve"), false); checkpoint = 9n; },
    });
    await assert.rejects(api.approveGrant(actor, waiting, 301), /differs from the reviewed request/);
    assert.equal(actor.executed, 0);
    transactionKind = await grantBytes({ kind });
    assert.equal((await api.approveGrant(actor, waiting, 301)).assemblyKind, kind);
    assert.deepEqual(actions, ["status", "prepare-grant", "status", "prepare-grant", "status", "approve"]);
    assert.equal(actor.executed, 1);
  });

  test(`${label} power relink requires both finalized grants and rejects a different action before signing`, async () => {
    const actor = context();
    const actions: string[] = [];
    let live = { ...powerBinding, approvals: [operation.approvals[0], { ...operation.approvals[1], verified: false }] };
    let prepared = await preparedBinding({ kind, mutation: wrongMutation });
    const api = createStorageBindingClient(async (url, request) => {
      const action = String(url).split("/").at(-1)!;
      actions.push(action);
      if (action === "status") return ok(live);
      if (action === "prepare") return ok(prepared);
      assert.equal(action, "submit");
      assert.equal(JSON.parse(String(request?.body)).bytes, prepared.transactionBytes);
      return ok({ ...powerBinding, status: "confirmed", digest: prepared.digest });
    });
    assert.equal(canExecuteStorageBinding(live, actor.session.characterID), false);
    await assert.rejects(api.executeBinding(actor, powerBinding), /Every affected Network Node owner/);
    assert.deepEqual(actions, ["status"]);
    live = powerBinding;
    assert.equal(canExecuteStorageBinding(live, actor.session.characterID), true);
    await assert.rejects(api.executeBinding(actor, powerBinding), /differs from the reviewed request/);
    prepared = await preparedBinding({ kind, useStorageCap: true });
    await assert.rejects(api.executeBinding(actor, powerBinding), /differs from the reviewed request/);
    assert.equal(actor.signed, 0);
    prepared = await preparedBinding({ kind });
    assert.equal((await api.executeBinding(actor, powerBinding)).status, "confirmed");
    assert.equal(actor.signed, 1);
  });

  test(`${label} power delink accepts the source owner's finalized grant with OwnerCap<${cap}>`, async () => {
    const actor = context();
    const delink = { ...powerBinding, destinationNodeID: null, approvals: [operation.approvals[0]] };
    const prepared = await preparedBinding({ kind, action: "delink" });
    const api = createStorageBindingClient(async url => {
      const action = String(url).split("/").at(-1)!;
      if (action === "status") return ok(delink);
      if (action === "prepare") return ok(prepared);
      assert.equal(action, "submit");
      return ok({ ...delink, status: "confirmed", digest: prepared.digest });
    });
    assert.equal((await api.executeBinding(actor, delink)).status, "confirmed");
    assert.equal(actor.signed, 1);
  });
}
