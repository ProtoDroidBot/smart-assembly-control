import { useEffect, useId, useRef, useState } from "react";
import type { NetworkBindingShortcut } from "../assembly/routes.ts";
import type { AssemblyConfig } from "../assembly/types.ts";
import { createEnergyClient, EnergyApiError } from "../energy/client.ts";
import type { EnergySession } from "../energy/client.ts";
import {
  canExecuteStorageBinding,
  createStorageBindingClient,
  DELINK_FROM_NETWORK,
  findNetworkBindingShortcutCandidate,
  LINK_TO_NETWORK,
  readStorageBindingPending,
  storageBindingPendingFinished,
  storageBindingRecoveryKey,
} from "../energy/storageBindings.ts";
import type {
  BindingAssemblyKind,
  StorageBindingCandidateNode,
  StorageBindingOperation,
  StorageBindingPending,
  StorageBindingTerms,
  StorageBindingWalletContext,
} from "../energy/storageBindings.ts";
import type { WalletSession } from "../wallet.ts";
import { BindingPicker } from "./BindingPicker.tsx";
import "./storage-network-binding.css";

const energy = createEnergyClient();
const bindings = createStorageBindingClient();
const REFRESH_MS = 5_000;
const STATUS_LIFETIME_MS = 10_000;
const CANDIDATE_REFRESH_MS = 15_000;
type Candidates = Awaited<ReturnType<typeof bindings.candidates>>;

interface StorageBindingAssemblyScope {
  assemblyID: number;
  assemblyKind: BindingAssemblyKind;
  label: string;
}

function matchesAssemblyScope(
  binding: Pick<StorageBindingTerms, "assemblyID" | "assemblyKind">,
  scope: Pick<StorageBindingAssemblyScope, "assemblyID" | "assemblyKind"> | null | undefined,
) {
  return scope === undefined || (
    scope !== null &&
    binding.assemblyID === scope.assemblyID &&
    (binding.assemblyKind ?? "storage_unit") === scope.assemblyKind
  );
}

interface Props {
  config: AssemblyConfig;
  wallet: WalletSession | null;
  disabled: boolean;
  visible?: boolean;
  // Undefined lets the Network Node console browse all assemblies. Null means
  // the page targets an assembly whose binding identity has yet to resolve.
  assemblyScope?: StorageBindingAssemblyScope | null;
  // Null represents a Network Node with an unresolved game item ID.
  nodeScopeID?: number | null;
  bindingShortcut?: NetworkBindingShortcut | null;
  session?: EnergySession | null;
  onSessionChange?: (session: EnergySession | null) => void;
  assertWalletCurrent?: () => void;
  onBusyChange?: (busy: string) => void;
  onBindingConfirmed?: () => void | Promise<void>;
}

const operationLabels: Record<StorageBindingOperation["status"], string> = {
  awaiting_approval: "Awaiting approvals",
  prepared: "Prepared",
  pending: "Confirming",
  confirmed: "Confirmed",
  failed: "Failed",
  declined: "Declined",
  canceled: "Canceled",
};

const open = (operation: StorageBindingOperation) =>
  operation.status === "awaiting_approval" || operation.status === "prepared";

const ATTACH_ADDITIONAL = "Attach additional Network Node";
const DETACH_ADDITIONAL = "Detach additional Network Node";
const REPLACE_NETWORK_NODE = "Replace Network Node";

function bindingActionLabel(operation: StorageBindingOperation) {
  if (operation.operationKind === "attach_additional") return ATTACH_ADDITIONAL;
  if (operation.operationKind === "detach_additional") return DETACH_ADDITIONAL;
  if (operation.destinationNodeID === null) return DELINK_FROM_NETWORK;
  return operation.sourceNodeID === null ? LINK_TO_NETWORK : REPLACE_NETWORK_NODE;
}

const assemblyLabels: Record<BindingAssemblyKind, string> = {
  storage_unit: "Storage Unit",
  turret: "Smart Turret",
  gate: "Smart Gate",
  industry: "Smart Industry",
};

const assemblyLabel = (kind?: BindingAssemblyKind) =>
  assemblyLabels[kind ?? "storage_unit"];

function bindingTitle(operation: StorageBindingOperation) {
  return `${bindingActionLabel(operation)} · ${assemblyLabel(operation.assemblyKind)} #${operation.assemblyID}`;
}

const nodeName = (id: number | null) =>
  id === null ? "Detached" : `Network Node #${id}`;

function nodeOptionLabel(action: string, node: StorageBindingCandidateNode) {
  const distance = (node.distanceMeters / 1000).toLocaleString(undefined, { maximumFractionDigits: 2 });
  return `${action} · ${node.name} · #${node.nodeID} · ${distance} km`;
}

const describe = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause);

const notExpired = (
  row: StorageBindingOperation["approvals"][number],
  now: number,
) => !!row.approval && row.approval.expiresAtMs > now;

function reviewActionName(kind: StorageBindingPending["kind"]) {
  if (kind === "grant") return "Check approval";
  if (kind === "revocation") return "Check approval withdrawal";
  return "Check binding result";
}

export function StorageNetworkBindingPanel({
  config,
  wallet,
  disabled,
  visible = true,
  assemblyScope,
  nodeScopeID,
  bindingShortcut = null,
  session: sharedSession,
  onSessionChange,
  assertWalletCurrent,
  onBusyChange,
  onBindingConfirmed,
}: Props) {
  const heading = useId();
  const [localSession, setLocalSession] = useState<EnergySession | null>(null);
  const candidateSession =
    sharedSession === undefined ? localSession : sharedSession;
  const session =
    candidateSession?.walletAddress === wallet?.address
      ? candidateSession
      : null;
  const [candidates, setCandidates] = useState<Candidates | null>(null);
  const [operations, setOperations] = useState<
    StorageBindingOperation[] | null
  >(null);
  const [selectedID, setSelectedID] = useState("");
  const [review, setReview] = useState<{
    operation: StorageBindingOperation;
    checkedAt: number;
  } | null>(null);
  const [assemblyID, setAssemblyID] = useState("");
  const [target, setTarget] = useState("");
  const [browseBindings, setBrowseBindings] = useState(false);
  const [pending, setPending] = useState<StorageBindingPending | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState("");
  const [now, setNow] = useState(Date.now);
  const locked = useRef(false);
  const inFlightRead = useRef(false);
  const requestDraft = useRef<StorageBindingTerms | null>(null);
  const nextCandidateRead = useRef(0);
  const seenOperationStatus = useRef(
    new Map<string, StorageBindingOperation["status"]>(),
  );
  const completedBindings = useRef(new Set<string>());
  const active = useRef({ wallet, config, mounted: true, onBindingConfirmed });
  active.current.wallet = wallet;
  active.current.config = config;
  active.current.onBindingConfirmed = onBindingConfirmed;
  const shortcut = browseBindings ? null : bindingShortcut;
  const guidedDelink = shortcut?.action === "delink";
  const guidedLink = shortcut?.action === "link";
  const shortcutLabel = guidedLink ? LINK_TO_NETWORK : DELINK_FROM_NETWORK;
  const shortcutCandidate = shortcut
    ? findNetworkBindingShortcutCandidate(candidates, session, shortcut, nextCandidateRead.current, now)
    : null;
  const scoped = assemblyScope !== undefined;
  const scopedAssembly = assemblyScope && candidates?.assemblies.find(
    (candidate) => matchesAssemblyScope(candidate, assemblyScope),
  );
  const requestInScope = (operation: StorageBindingOperation) =>
    matchesAssemblyScope(operation, assemblyScope) &&
    (nodeScopeID === undefined || (
      nodeScopeID !== null &&
      (operation.sourceNodeID === nodeScopeID || operation.destinationNodeID === nodeScopeID)
    ));
  const visibleOperations = scoped || nodeScopeID !== undefined
    ? operations?.filter(requestInScope)
    : operations;
  const listedSelection = visibleOperations?.find((operation) => operation.operationID === selectedID);
  const listedSelectionID = listedSelection?.operationID;
  const selectedAssembly = shortcut
    ? (assemblyScope && shortcutCandidate !== scopedAssembly ? null : shortcutCandidate)
    : scoped ? scopedAssembly : candidates?.assemblies.find(
      (candidate) => String(candidate.assemblyID) === assemblyID,
    );
  const fixedAssembly = scoped || !!shortcut;
  const assemblyOptions = fixedAssembly
    ? (selectedAssembly ? [selectedAssembly] : [])
    : candidates?.assemblies ?? [];
  const chosenTarget = guidedDelink ? (selectedAssembly ? "detach" : "") : target;
  const sourceNode = selectedAssembly?.sourceNode ?? null;
  const additionalNodeIDs = selectedAssembly?.additionalNodeIDs ?? [];
  const canChangePrimary = additionalNodeIDs.length === 0;
  const additionalDestinations = !shortcut && sourceNode ? selectedAssembly?.additionalDestinations ?? [] : [];
  const additionalNodes = !shortcut && sourceNode ? selectedAssembly?.additionalNodes ?? [] : [];
  const primaryDestinations = !guidedDelink && canChangePrimary ? selectedAssembly?.destinations ?? [] : [];
  const attachNode = additionalDestinations.find((node) => chosenTarget === `attach:${node.nodeID}`);
  const detachNode = additionalNodes.find((node) => chosenTarget === `detach:${node.nodeID}`);
  const operationKind = attachNode ? "attach_additional" : detachNode ? "detach_additional" : undefined;
  const targetNode = attachNode ?? detachNode ?? primaryDestinations.find((node) => String(node.nodeID) === chosenTarget);
  const requestValid =
    !!selectedAssembly && (chosenTarget === "detach" ? !!sourceNode && canChangePrimary : !!targetNode);
  const existingRequest =
    requestValid &&
    operations?.find(
      (operation) =>
        operation.requesterID === session?.characterID &&
        matchesAssemblyScope(operation, selectedAssembly) &&
        operation.operationKind === operationKind &&
        operation.sourceNodeID === (sourceNode?.nodeID ?? null) &&
        operation.destinationNodeID === (targetNode?.nodeID ?? null) &&
        (open(operation) || operation.status === "pending"),
    );
  const existingRequestOutsideScope = !!existingRequest && !requestInScope(existingRequest);
  const walletBusy = disabled || !!busy;

  useEffect(() => {
    const state = active.current;
    state.mounted = true;
    return () => {
      state.mounted = false;
    };
  }, []);

  useEffect(() => {
    setLocalSession(null);
    setCandidates(null);
    setOperations(null);
    setReview(null);
    setSelectedID("");
    setError("");
    setNotice("");
    setPending(null);
    requestDraft.current = null;
    nextCandidateRead.current = 0;
    seenOperationStatus.current.clear();
    completedBindings.current.clear();
    if (wallet) {
      try {
        setPending(
          readStorageBindingPending(
            window.sessionStorage.getItem(
              storageBindingRecoveryKey(config, wallet.address),
            ),
            wallet.address,
          ),
        );
      } catch (cause) {
        setError(describe(cause));
      }
    }
  }, [config, wallet]);

  const shortcutAction = bindingShortcut?.action;
  const shortcutAssemblyID = bindingShortcut?.assemblyID;
  const scopedAssemblyID = assemblyScope?.assemblyID;
  const scopedAssemblyKind = assemblyScope?.assemblyKind;
  useEffect(() => {
    if (shortcutAction) setAssemblyID("");
    setTarget("");
  }, [shortcutAction, shortcutAssemblyID, scopedAssemblyID, scopedAssemblyKind, wallet]);

  useEffect(() => {
    if (!visible || !session) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [session, visible]);

  useEffect(() => {
    if (!visible || !session || !wallet || disabled) return;
    let cancelled = false;
    const isCurrent = () =>
      !cancelled &&
      active.current.wallet === wallet &&
      active.current.config === config;
    const refresh = async () => {
      if (locked.current || inFlightRead.current || !isCurrent()) return;
      if (new Date(session.expiresAt).getTime() <= Date.now()) {
        setReview(null);
        setError("Binding access expired. Refresh to connect again.");
        return;
      }
      inFlightRead.current = true;
      try {
        const [list, available] = await Promise.all([
          bindings.list(session),
          Date.now() >= nextCandidateRead.current
            ? bindings.candidates(session)
            : null,
        ]);
        const selected = list.find(
          (operation) => operation.operationID === listedSelectionID,
        );
        const detail = selected
          ? await bindings.status(session, selected.operationID)
          : null;
        if (!isCurrent() || locked.current) return;
        setOperations(list);
        if (available) {
          nextCandidateRead.current = Date.now() + CANDIDATE_REFRESH_MS;
          setCandidates(available);
          if (!scoped && !shortcutAction && available.assemblies.length === 1)
            setAssemblyID((value) => value || String(available.assemblies[0].assemblyID));
        }
        setReview(detail ? { operation: detail, checkedAt: Date.now() } : null);
        const previous =
          detail && seenOperationStatus.current.get(detail.operationID);
        for (const operation of list)
          seenOperationStatus.current.set(
            operation.operationID,
            operation.status,
          );
        if (detail)
          seenOperationStatus.current.set(detail.operationID, detail.status);
        if (
          detail?.status === "confirmed" &&
          previous &&
          previous !== "confirmed" &&
          !completedBindings.current.has(detail.operationID)
        ) {
          completedBindings.current.add(detail.operationID);
          nextCandidateRead.current = 0;
          setCandidates(null);
          setTarget("");
          try {
            await active.current.onBindingConfirmed?.();
          } catch {
            /* The binding receipt remains authoritative. */
          }
        }
      } catch (cause) {
        if (!isCurrent() || locked.current) return;
        setReview(null);
        setError(describe(cause));
      } finally {
        inFlightRead.current = false;
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [config, disabled, scoped, listedSelectionID, session, shortcutAction, visible, wallet]);

  function writeSession(value: EnergySession | null) {
    if (sharedSession === undefined) setLocalSession(value);
    onSessionChange?.(value);
  }

  function assertCurrent() {
    assertWalletCurrent?.();
    if (
      !active.current.mounted ||
      active.current.wallet !== wallet ||
      active.current.config !== config
    ) {
      throw new Error(
        "The wallet or deployment changed. Reopen Network topology to continue.",
      );
    }
  }

  function remember(value: StorageBindingPending | null) {
    if (!wallet) return;
    try {
      const key = storageBindingRecoveryKey(config, wallet.address);
      if (value) window.sessionStorage.setItem(key, JSON.stringify(value));
      else window.sessionStorage.removeItem(key);
    } catch {
      /* The pending transaction stays available in the panel's memory. */
    }
    if (
      active.current.mounted &&
      active.current.wallet === wallet &&
      active.current.config === config
    )
      setPending(value);
  }

  async function accept(
    operation: StorageBindingOperation,
    reviewed = false,
    notifyOnConfirmation = false,
  ) {
    assertCurrent();
    setOperations((list) => [
      operation,
      ...(list || []).filter(
        (entry) => entry.operationID !== operation.operationID,
      ),
    ]);
    if (requestInScope(operation)) {
      setSelectedID(operation.operationID);
      setReview(reviewed ? { operation, checkedAt: Date.now() } : null);
    }
    seenOperationStatus.current.set(operation.operationID, operation.status);
    if (
      notifyOnConfirmation &&
      operation.status === "confirmed" &&
      !completedBindings.current.has(operation.operationID)
    ) {
      completedBindings.current.add(operation.operationID);
      nextCandidateRead.current = 0;
      setCandidates(null);
      setTarget("");
      try {
        await onBindingConfirmed?.();
      } catch {
        /* The binding receipt remains authoritative. */
      }
    }
  }

  async function run(
    label: string,
    operation: (context: Required<StorageBindingWalletContext>) => Promise<void>,
  ) {
    if (!wallet || walletBusy || locked.current) return;
    locked.current = true;
    setBusy(label);
    setError("");
    setNotice("");
    onBusyChange?.(label);
    try {
      assertCurrent();
      const authorized =
        session && new Date(session.expiresAt).getTime() > Date.now() + 5_000
          ? session
          : await energy.authenticate(wallet, config);
      assertCurrent();
      if (authorized !== session) writeSession(authorized);
      await operation({
        session: authorized,
        wallet,
        config,
        assertCurrent,
        onPending: remember,
      });
    } catch (cause) {
      if (
        active.current.mounted &&
        active.current.wallet === wallet &&
        active.current.config === config
      ) {
        setReview(null);
        setError(describe(cause));
        if (cause instanceof EnergyApiError && cause.status === 401)
          writeSession(null);
        if (storageBindingPendingFinished(cause)) remember(null);
      }
    } finally {
      locked.current = false;
      if (active.current.mounted) setBusy("");
      onBusyChange?.("");
    }
  }

  function load() {
    return run(
      "Refreshing assembly bindings",
      async ({ session, assertCurrent }) => {
        const [available, list] = await Promise.all([
          bindings.candidates(session),
          bindings.list(session),
        ]);
        assertCurrent();
        setCandidates(available);
        nextCandidateRead.current = Date.now() + CANDIDATE_REFRESH_MS;
        setOperations(list);
        if (!scoped && !shortcutAction && available.assemblies.length === 1)
          setAssemblyID((value) => value || String(available.assemblies[0].assemblyID));
        const selected = list.find(
          (operation) => operation.operationID === listedSelectionID,
        );
        if (selected)
          await accept(
            await bindings.status(session, selected.operationID),
            true,
          );
      },
    );
  }

  function makeRequest() {
    if (!selectedAssembly || !requestValid || pending || locked.current || existingRequestOutsideScope) return;
    const candidateValidUntil = nextCandidateRead.current;
    if (shortcut && !findNetworkBindingShortcutCandidate(candidates, session, shortcut, candidateValidUntil)) return;
    if (existingRequest) {
      void run("Checking binding approvals", async ({ session }) => {
        await accept(
          await bindings.status(session, existingRequest.operationID),
          true,
        );
      });
      return;
    }
    const sourceNodeID = sourceNode?.nodeID ?? null;
    const destinationNodeID = targetNode?.nodeID ?? null;
    const draft = requestDraft.current;
    const terms: StorageBindingTerms =
      draft?.assemblyID === selectedAssembly.assemblyID &&
      draft.assemblyKind === selectedAssembly.assemblyKind &&
      draft.operationKind === operationKind &&
      draft.sourceNodeID === sourceNodeID &&
      draft.destinationNodeID === destinationNodeID
        ? draft
        : {
            operationID: crypto.randomUUID(),
            assemblyID: selectedAssembly.assemblyID,
            assemblyKind: selectedAssembly.assemblyKind,
            operationKind,
            sourceNodeID,
            destinationNodeID,
          };
    requestDraft.current = terms;
    void run("Sending binding request", async ({ session }) => {
      if (shortcut && !findNetworkBindingShortcutCandidate(candidates, session, shortcut, candidateValidUntil)) {
        throw new Error(`Refresh bindings to verify this ${shortcutLabel} request again.`);
      }
      await accept(await bindings.request(session, terms));
      requestDraft.current = null;
      setNotice("Binding request sent to the affected Network Node owners.");
    });
  }

  const selected =
    review && review.operation.operationID === listedSelectionID && requestInScope(review.operation)
      ? review.operation
      : listedSelection;
  const requestScopeLabel = nodeScopeID !== undefined
    ? "this Network Node"
    : scoped ? "this assembly" : "this character";
  const fresh =
    !!review &&
    review.operation === selected &&
    now - review.checkedAt < STATUS_LIFETIME_MS;
  const canApply =
    !!selected &&
    !!session &&
    fresh &&
    !pending &&
    !walletBusy &&
    new Date(session.expiresAt).getTime() > now &&
    canExecuteStorageBinding(selected, session.characterID, now);

  return (
    <section
      className="panel detail-panel energy-panel storage-binding-panel"
      aria-labelledby={heading}
      aria-busy={!!busy}
    >
      <h2 id={heading}>Assembly bindings</h2>
      <p>
        Manage Network Node links for an offline Storage Unit, Smart Turret,
        Smart Gate, or Smart Industry facility after each affected Network Node
        owner’s exact OwnerCap approval is finalized.
      </p>
      <div className="energy-toolbar">
        <button
          className={operations ? "" : "primary"}
          disabled={!wallet || walletBusy}
          onClick={() => void load()}
        >
          {busy || (operations ? "Refresh bindings" : "Load bindings")}
        </button>
      </div>
      {!wallet && (
        <p>
          Connect your game character’s wallet to request changes or review
          approvals.
        </p>
      )}
      {shortcut && (
        <div className="energy-toolbar">
          {shortcut.assemblyID === null ? (
            <p role="status">{shortcutLabel} is unavailable for this shortcut.</p>
          ) : !candidates ? (
            <p>Load bindings to review {shortcutLabel} for assembly #{shortcut.assemblyID}.</p>
          ) : !selectedAssembly ? (
            <p role="status">
              {shortcutLabel} is unavailable for assembly #{shortcut.assemblyID}.{" "}
              {guidedLink
                ? "A detached assembly and an eligible nearby Network Node are required."
                : "Delinking requires an eligible primary binding and removal of any additional links."}
            </p>
          ) : null}
          <button disabled={walletBusy} onClick={() => setBrowseBindings(true)}>
            Browse assembly bindings
          </button>
        </div>
      )}
      {error && (
        <p className="energy-error" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="positive" role="status">
          {notice}
        </p>
      )}
      {pending && (
        <div className="storage-binding-recovery">
          <p role="status">
            A wallet transaction is awaiting final confirmation. Check its
            result before sending another.
          </p>
          <code title={pending.digest}>{pending.digest}</code>
          <button
            disabled={walletBusy || !wallet}
            onClick={() =>
              void run("Checking transaction result", async (context) => {
                const result = await bindings.resume(context, pending);
                await accept(
                  result,
                  pending.kind === "revocation",
                  pending.kind === "binding",
                );
                if (pending.kind !== "binding" || result.status !== "pending")
                  remember(null);
              })
            }
          >
            {reviewActionName(pending.kind)}
          </button>
        </div>
      )}
      {candidates && (
        <>
          <h3>Request a binding change</h3>
          {assemblyOptions.length ? (
            <form
              className="storage-binding-form"
              onSubmit={(event) => {
                event.preventDefault();
                makeRequest();
              }}
            >
              <BindingPicker
                label="Assembly"
                placeholder="Select an offline assembly"
                value={selectedAssembly ? String(selectedAssembly.assemblyID) : ""}
                disabled={fixedAssembly || walletBusy || !!pending}
                options={assemblyOptions.map((candidate) => ({
                  value: String(candidate.assemblyID),
                  label: `${candidate.name} · ${assemblyLabel(candidate.assemblyKind)} #${candidate.assemblyID}`,
                }))}
                onChange={(value) => {
                  setAssemblyID(value);
                  setTarget("");
                }}
              />
              <BindingPicker
                label={guidedLink ? "Destination Network Node" : "Change"}
                placeholder={guidedLink ? "Select a Network Node" : "Select a change"}
                value={requestValid ? chosenTarget : ""}
                disabled={guidedDelink || walletBusy || !selectedAssembly || !!pending}
                options={[
                  ...(sourceNode && canChangePrimary
                    ? [{ value: "detach", label: DELINK_FROM_NETWORK }]
                    : []),
                  ...primaryDestinations.map((node) => ({
                    value: String(node.nodeID),
                    label: nodeOptionLabel(sourceNode ? REPLACE_NETWORK_NODE : LINK_TO_NETWORK, node),
                  })),
                  ...additionalDestinations.map((node) => ({
                    value: `attach:${node.nodeID}`,
                    label: nodeOptionLabel(ATTACH_ADDITIONAL, node),
                  })),
                  ...additionalNodes.map((node) => ({
                    value: `detach:${node.nodeID}`,
                    label: nodeOptionLabel(DETACH_ADDITIONAL, node),
                  })),
                ]}
                onChange={setTarget}
              />
              <button
                type="submit"
                disabled={walletBusy || !requestValid || !!pending || existingRequestOutsideScope}
              >
                {existingRequestOutsideScope
                  ? "Request already sent"
                  : existingRequest ? "Review existing request" : "Send request"}
              </button>
              {existingRequestOutsideScope && (
                <small>Open the selected assembly’s Network tab to review this request.</small>
              )}
              {selectedAssembly && (
                <small>
                  Primary Network Node{" "}
                  {sourceNode
                    ? `${sourceNode.name} · #${sourceNode.nodeID}`
                    : "Detached"}
                </small>
              )}
              {!canChangePrimary && (
                <small>
                  Additional links {additionalNodeIDs.map(nodeName).join(", ")}. Detach these links before changing the primary binding.
                </small>
              )}
            </form>
          ) : !shortcut ? (
            <p className="storage-empty">
              {scoped
                ? `Binding changes are unavailable for ${assemblyScope?.label || "the selected assembly"}.`
                : "This character has no eligible offline assemblies in the current system."}
            </p>
          ) : null}
        </>
      )}
      {visibleOperations && (
        <>
          <h3>Binding requests</h3>
          {visibleOperations.length ? (
            <ul className="storage-binding-list">
              {visibleOperations.map((operation) => (
                <li key={operation.operationID}>
                  <div>
                    <b>{bindingTitle(operation)}</b>
                    <small>
                      {nodeName(operation.sourceNodeID)} {operation.operationKind ? "·" : "→"}{" "}
                      {nodeName(operation.destinationNodeID)}
                    </small>
                  </div>
                  <span className="muted">
                    {operationLabels[operation.status]}
                  </span>
                  <button
                    disabled={walletBusy}
                    aria-pressed={selectedID === operation.operationID}
                    aria-label={`Review ${bindingActionLabel(operation)} request for ${assemblyLabel(operation.assemblyKind)} ${operation.assemblyID}`}
                    onClick={() => {
                      setReview(null);
                      setSelectedID(operation.operationID);
                      void run(
                        "Checking binding approvals",
                        async ({ session }) =>
                          accept(
                            await bindings.status(
                              session,
                              operation.operationID,
                            ),
                            true,
                          ),
                      );
                    }}
                  >
                    Review
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="storage-empty">
              No binding requests for {requestScopeLabel}.
            </p>
          )}
        </>
      )}
      {selected && session && (
        <div className="storage-binding-review">
          <h3>{bindingTitle(selected)}</h3>
          <dl className="storage-binding-summary">
            <div>
              <dt>{selected.operationKind ? "Primary Network Node" : "Source binding"}</dt>
              <dd>{nodeName(selected.sourceNodeID)}</dd>
            </div>
            <div>
              <dt>{selected.operationKind ? "Additional Network Node" : "Requested binding"}</dt>
              <dd>{nodeName(selected.destinationNodeID)}</dd>
            </div>
            <div>
              <dt>Status</dt>
              <dd>{operationLabels[selected.status]}</dd>
            </div>
          </dl>
          <h4>Required approvals</h4>
          <ul className="storage-binding-list">
            {selected.approvals.map((row) => {
              const alive = notExpired(row, now);
              const verified = alive && row.verified === true;
              const owner = row.ownerID === session.characterID;
              const canManage =
                owner &&
                open(selected) &&
                !walletBusy &&
                !pending &&
                fresh &&
                new Date(session.expiresAt).getTime() > now;
              return (
                <li key={row.nodeID}>
                  <div>
                    <b>{nodeName(row.nodeID)}</b>
                    <small>
                      {selected.operationKind
                        ? row.nodeID === selected.sourceNodeID ? "Primary node owner" : "Additional node owner"
                        : row.nodeID === selected.sourceNodeID ? "Source owner" : "Destination owner"}{" "}
                      #{row.ownerID}
                      {owner ? " · Your approval" : ""}
                    </small>
                  </div>
                  <span className={verified ? "positive" : "muted"}>
                    {verified
                      ? "Finalized"
                      : !row.approval
                        ? "Awaiting approval"
                        : !alive
                          ? "Approval expired"
                          : row.verified === false
                            ? "Approval could not be verified"
                            : "Finalized grant recorded"}
                  </span>
                  {owner && open(selected) && (
                    <div className="gate-row-actions">
                      {verified ? (
                        <button
                          disabled={!canManage}
                          onClick={() =>
                            void run(
                              "Awaiting approval withdrawal in your wallet",
                              async (context) => {
                                await accept(
                                  await bindings.revokeGrant(
                                    context,
                                    selected,
                                    row.nodeID,
                                  ),
                                  true,
                                );
                                remember(null);
                                setNotice("Your approval was withdrawn.");
                              },
                            )
                          }
                        >
                          Withdraw approval
                        </button>
                      ) : (
                        <button
                          disabled={!canManage}
                          onClick={() =>
                            void run(
                              "Awaiting Network Node owner approval",
                              async (context) => {
                                await accept(
                                  await bindings.approveGrant(
                                    context,
                                    selected,
                                    row.nodeID,
                                  ),
                                );
                                remember(null);
                                setNotice(
                                  "Your Network Node approval is finalized.",
                                );
                              },
                            )
                          }
                        >
                          Approve with wallet
                        </button>
                      )}
                      {!row.approval && (
                        <button
                          disabled={!canManage}
                          onClick={() =>
                            void run(
                              "Declining binding request",
                              async ({ session }) => {
                                await accept(
                                  await bindings.decline(
                                    session,
                                    selected.operationID,
                                    row.nodeID,
                                  ),
                                );
                              },
                            )
                          }
                        >
                          Decline
                        </button>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          {open(selected) && selected.requesterID === session.characterID && (
            <div className="storage-binding-apply">
              <p className="muted" aria-live="polite">
                {canApply
                  ? "All required approvals are finalized. Review the binding change in your wallet."
                  : "The binding becomes available after every required approval is finalized and verified."}
              </p>
              <div className="gate-row-actions">
                <button
                  className="primary"
                  disabled={!canApply}
                  onClick={() => {
                    if (
                      !canApply ||
                      !review ||
                      Date.now() - review.checkedAt >= STATUS_LIFETIME_MS ||
                      !canExecuteStorageBinding(
                        selected,
                        session.characterID,
                        Date.now(),
                      )
                    )
                      return;
                    void run(
                      `Awaiting ${assemblyLabel(selected.assemblyKind)} owner signature`,
                      async (context) => {
                        const result = await bindings.executeBinding(
                          context,
                          selected,
                        );
                        await accept(result, false, true);
                        if (result.status !== "pending") remember(null);
                        if (result.status === "confirmed") {
                          const effect = result.operationKind === "attach_additional" ? "The additional link is attached."
                            : result.operationKind === "detach_additional" ? "The additional link is detached."
                            : `The new binding is confirmed. The ${assemblyLabel(selected.assemblyKind)} is offline.`;
                          setNotice(effect);
                        }
                      },
                    );
                  }}
                >
                  Apply {bindingActionLabel(selected)}
                </button>
                <button
                  disabled={walletBusy || !!pending}
                  onClick={() =>
                    void run(
                      "Canceling binding request",
                      async ({ session }) => {
                        await accept(
                          await bindings.cancel(session, selected.operationID),
                        );
                      },
                    )
                  }
                >
                  Cancel request
                </button>
              </div>
            </div>
          )}
          {selected.digest && (
            <code className="storage-binding-digest" title={selected.digest}>
              {selected.digest}
            </code>
          )}
        </div>
      )}
    </section>
  );
}
