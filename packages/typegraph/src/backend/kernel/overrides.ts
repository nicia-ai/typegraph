/**
 * Override stacks (§15 rulings 1 and 3): every push resolves the stack's
 * per-key chains and its capabilities once (s8 §6 H2), so `dispatch` never
 * walks a table.
 */
import { ConfigurationError } from "../../errors";
import { downgradeAtomicBatch } from "../capabilities/execution";
import { capabilitiesUnderOverrides } from "../capability-attenuation";
import { assertCaptureTable } from "../statement-members";
import type { BackendCapabilities } from "../types";
import type {
  CapabilityAttestation,
  CaptureKey,
  CaptureOverrideTable,
  ExactKeys,
  KernelOperation,
  KernelSession,
  OverrideTable,
} from "./api";
import { isDispatchKey } from "./keys";
import { ownedOperation, ownedSession } from "./ownership";
import {
  type GenerationRecord,
  type KernelState,
  OperationRecord,
  type Override,
  type OverrideLayer,
  type ResolvedOverrides,
  type SessionOverlay,
} from "./records";
import { REFUSAL, refuse } from "./refusals";

function overrideOf(table: OverrideTable, key: string): Override | undefined {
  if (!Object.hasOwn(table, key)) return undefined;
  const override: unknown = Reflect.get(table, key);
  return typeof override === "function" ? (override as Override) : undefined;
}

/**
 * Whether `capabilities` declare an atomic batch to withdraw. A custom
 * backend may declare no execution capabilities at all.
 */
function declaresAtomicBatch(capabilities: BackendCapabilities): boolean {
  const execution: unknown = Reflect.get(capabilities, "execution");
  return (
    typeof execution === "object" &&
    execution !== null &&
    "atomicBatch" in execution
  );
}

/**
 * `capabilities` once `table` is pushed over them: attenuated per the
 * attestation (`capabilitiesUnderOverrides`, the one owner), and with the
 * atomic batch withdrawn (`downgradeAtomicBatch`) under either attestation,
 * because an atomic program bypasses per-key overrides.
 */
function capabilitiesAfter(
  capabilities: BackendCapabilities,
  layer: OverrideLayer,
): BackendCapabilities {
  const attenuated = capabilitiesUnderOverrides(
    capabilities,
    (key) => overrideOf(layer.table, key) !== undefined,
    layer.restates,
  );
  return declaresAtomicBatch(attenuated) ?
      downgradeAtomicBatch(attenuated)
    : attenuated;
}

/** Resolve each dispatched key once from the install-time table snapshots. */
class LazyResolvedOverrides extends Map<
  string,
  readonly Override[] | undefined
> {
  constructor(private readonly tables: readonly OverrideTable[]) {
    super();
  }

  override get(key: string): readonly Override[] | undefined {
    if (super.has(key)) return super.get(key);
    const chain: Override[] = [];
    for (let index = this.tables.length - 1; index >= 0; index -= 1) {
      const table = this.tables[index];
      if (table === undefined) continue;
      const override = overrideOf(table, key);
      if (override !== undefined) chain.push(override);
    }
    const resolved = chain.length === 0 ? undefined : chain;
    super.set(key, resolved);
    return resolved;
  }
}

/** Per key, the overrides of `tables` (outermost first), innermost first. */
function resolveOverrides(
  tables: readonly OverrideTable[],
): ResolvedOverrides | undefined {
  return tables.length === 0 ? undefined : new LazyResolvedOverrides(tables);
}

function layerOf(
  table: OverrideTable,
  attestation: CapabilityAttestation,
): OverrideLayer {
  return {
    table: Object.freeze({ ...table }),
    restates: attestation === "restate",
  };
}

/** The session overlay of `layers` over `capabilities`, the backend's own. */
export function sessionOverlayOver(
  capabilities: BackendCapabilities,
  layers: readonly OverrideLayer[],
): SessionOverlay {
  const tables = layers.map((layer) => layer.table);
  let attenuated = capabilities;
  for (const layer of layers) attenuated = capabilitiesAfter(attenuated, layer);
  return {
    layers,
    tables,
    resolved: resolveOverrides(tables),
    capabilities: attenuated,
  };
}

/** Same scope, same charge, `table` innermost; capabilities per `attestation`. */
export function withOverrides(
  kernel: KernelState,
  operation: KernelOperation,
  table: OverrideTable,
  attestation: CapabilityAttestation,
): KernelOperation {
  const owned = ownedOperation(kernel, operation);
  const layer = layerOf(table, attestation);
  const overrides = [...owned.overrides, layer.table];
  return new OperationRecord(
    kernel,
    owned.scope,
    overrides,
    capabilitiesAfter(owned.capabilities, layer),
    owned.charge,
    owned.generationRecord,
    owned.callRecord,
    owned.unitRecord,
    resolveOverrides(overrides),
  );
}

/** Same scope, same charge, no overrides, session tables included: today's `operation.control`. */
export function unoverlaid(
  kernel: KernelState,
  operation: KernelOperation,
): KernelOperation {
  const owned = ownedOperation(kernel, operation);
  return new OperationRecord(
    kernel,
    owned.scope,
    [],
    owned.scope.backend.capabilities,
    owned.charge,
    owned.generationRecord,
    owned.callRecord,
    owned.unitRecord,
    undefined,
  );
}

/** Session-level installs: none once the surface was handed out (N15), none after the generation. */
function refuseSessionInstall(generation: GenerationRecord): void {
  if (generation.surfaceHandedOut) refuse(REFUSAL.SESSION_SURFACE_HANDED_OUT);
  if (generation.outcome !== "open") refuse(REFUSAL.GENERATION_ENDED);
}

function installLayer(
  generation: GenerationRecord,
  layer: OverrideLayer,
): void {
  generation.overlay = sessionOverlayOver(generation.backend.capabilities, [
    ...generation.overlay.layers,
    layer,
  ]);
}

/** The generation ended: its session tables go with it (`commit`, `reject`, `engineEnded`). */
export function removeSessionOverrides(generation: GenerationRecord): void {
  generation.overlay = sessionOverlayOver(generation.backend.capabilities, []);
}

/** Every `startCall` after this, and every unit those calls open, inherits `table`, outermost in installation order. */
export function installSessionOverrides(
  kernel: KernelState,
  session: KernelSession,
  table: OverrideTable,
  attestation: CapabilityAttestation,
): void {
  const generation = ownedSession(kernel, session);
  refuseSessionInstall(generation);
  installLayer(generation, layerOf(table, attestation));
}

/** `assertCaptureTable`'s refusal, which names the key it refused. */
function isCaptureTableRefusal(error: unknown): error is ConfigurationError {
  return (
    error instanceof ConfigurationError &&
    error.details["code"] === REFUSAL.CAPTURE_TABLE_KEY.code
  );
}

/** `installSessionOverrides` for capture keys only, always `"restate"`. */
export function installSessionCaptureOverrides<T extends CaptureOverrideTable>(
  kernel: KernelState,
  session: KernelSession,
  table: ExactKeys<T, CaptureKey>,
): void {
  const generation = ownedSession(kernel, session);
  refuseSessionInstall(generation);
  try {
    assertCaptureTable(table);
  } catch (error) {
    if (!isCaptureTableRefusal(error)) throw error;
    const key = error.details["key"];
    refuse(
      REFUSAL.CAPTURE_TABLE_KEY,
      isDispatchKey(key) ? key : undefined,
      error,
    );
  }
  installLayer(
    generation,
    layerOf(table as unknown as OverrideTable, "restate"),
  );
}
