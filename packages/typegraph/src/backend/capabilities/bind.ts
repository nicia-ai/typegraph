/**
 * The bundle BINDING half (ruling B1): the actual member functions, bound at
 * the call site off whichever port the site holds. The accessor is the
 * SINGLE owner of binding — it never re-derives presence, only reads the
 * verdict's `present`/`missing` fields to decide which names to bind, then
 * binds them off the port passed to it. It throws the bundle's
 * `portSurfaceCode` when the verdict says present and the port disagrees
 * (I20) — the generalization of the check `store/claims/backing.ts:157-169`
 * performs today.
 */
import { ConfigurationError } from "../../errors";
import {
  legacyBundleSource,
  statementHandle,
} from "../../store/operation-scope";
import { createDataKeyedBag } from "../../utils/object";
import { type Assert, type Equal } from "../../utils/type-assert";
import type { PlainDispatchKey } from "../kernel/api";
import {
  type KeyedSource,
  statementMember,
  type StatementSource,
} from "../statements";
import { isDerivedFromGatewayCallLayer } from "../transaction-gateway";
import { type GraphBackend } from "../types";
import {
  BATCH_POINT_READ,
  CAPABILITY_BUNDLES,
  type CapabilityBundleId,
  CLAIMS,
  CONTRIBUTION_HEALTH,
  ENDPOINT_SET_READ,
  type GatedBundleDefinition,
  type OptionalGraphBackendMember,
  RECORDED_REVISION_ORIGINS,
  STATEMENT_EXECUTION,
  UNIQUE_SIDECAR_BATCH,
} from "./bundle-registry";
import {
  type BundleVerdictOf,
  type ExtraMember,
  type ExtrasOf,
  type ExtraVerdict,
} from "./resolve";

type CoreMember<D> = D extends { core: readonly (infer M)[] } ? M : never;
type ExtraMembers<D> =
  D extends { extras: readonly (infer E)[] } ?
    E extends { members: readonly (infer M)[] } ?
      M
    : never
  : never;
type BundleMemberKey =
  | CoreMember<(typeof CAPABILITY_BUNDLES)[number]>
  | ExtraMembers<(typeof CAPABILITY_BUNDLES)[number]>;

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- compile-time assertion
type _bundleMembersArePlainDispatchKeys = Assert<
  Equal<Extract<BundleMemberKey, PlainDispatchKey>, BundleMemberKey>
>;

/**
 * A port a caller has not narrowed to a statement source yet: at run time a
 * backend object, whose members the facade's legacy arm reads one by one.
 * Deleted with the legacy arm (C6b-L).
 */
export type LegacyBundlePort<M extends BundleMemberKey> = Readonly<
  Partial<Pick<GraphBackend, M>>
>;

/** What a bundle binds off. */
export type BundleSource<M extends BundleMemberKey> =
  KeyedSource<M> | LegacyBundlePort<M>;

/**
 * I21. The brand is what makes a BOUND member type-distinguishable from a
 * PORT member: without it, `binding.getNodes` at a rewired site still has a
 * receiver assignable to `Pick<GraphBackend, …>`, and a syntactic scanner
 * could never tell a bound value from an unbound one.
 */
declare const BUNDLE_BINDING: unique symbol;

/** Every named member, guaranteed present — bound off the port, never a port member itself. */
export type BundleBinding<M extends OptionalGraphBackendMember> = Required<
  Pick<GraphBackend, M>
> &
  Readonly<{ [BUNDLE_BINDING]: true }>;

/**
 * The graduated twin of {@link BundleBinding}: a bundle with no required
 * core cannot promise every member is present, so its bundle-wide "members"
 * accessor (`uniqueSidecarBatchMembers`, `batchPointReadMembers`,
 * `contributionHealthMembers`) reports whichever extras the verdict marks
 * present — never all of them by construction, and never a cast that claims
 * otherwise.
 */
export type PartialBundleBinding<M extends OptionalGraphBackendMember> =
  Readonly<Partial<Pick<GraphBackend, M>>> &
    Readonly<{ [BUNDLE_BINDING]: true }>;

let claimsResolutionObserver: (() => void) | undefined;

type ClaimsBinding = BundleBinding<(typeof CLAIMS)["core"][number]>;
type ClaimsVerdict = Extract<
  BundleVerdictOf<typeof CLAIMS>,
  { supported: true }
>;
type ClaimsCacheEntry = Readonly<{
  verdict: ClaimsVerdict;
  target: object;
  binding: ClaimsBinding;
}>;

/** Bound members live only as long as the received call-scoped source. */
const CLAIMS_BINDINGS = new WeakMap<object, ClaimsCacheEntry>();

/** @internal Observes each claims-member resolution, on a cache miss. */
export function observeClaimsMemberResolution(
  observer: () => void,
): () => void {
  const previous = claimsResolutionObserver;
  claimsResolutionObserver = observer;
  return () => {
    claimsResolutionObserver = previous;
  };
}

function portSurfaceCodeFor(bundle: CapabilityBundleId): string {
  const definition = CAPABILITY_BUNDLES.find(
    (candidate) => candidate.id === bundle,
  );
  return definition?.portSurfaceCode ?? "BUNDLE_PORT_SURFACE_MISMATCH";
}

/**
 * Each name's member, resolved once through the facade, or the first name
 * whose member is not a function. The one owner of "does this source have
 * every one of these names", for the REFUSE arm (`bindNames`) and the
 * FALLBACK arm (`bindExtraIfReachable`, `statementExecutionMembersReachable`).
 */
function resolveMembers<M extends BundleMemberKey>(
  source: StatementSource,
  names: readonly M[],
): Readonly<{ bound: Record<string, unknown> }> | Readonly<{ missing: M }> {
  const bound = createDataKeyedBag<unknown>();
  for (const name of names) {
    const member = statementMember(source, name);
    if (member === undefined) return { missing: name };
    bound[name] = member;
  }
  return { bound };
}

function bindNames<const M extends BundleMemberKey>(
  port: BundleSource<M>,
  names: readonly M[],
  bundle: CapabilityBundleId,
): Record<string, unknown> {
  const resolved = resolveMembers(legacyBundleSource(port), names);
  if ("missing" in resolved) {
    throw new ConfigurationError(
      `The port passed to capability bundle "${bundle}" is missing "${resolved.missing}", which the resolved verdict says is present.`,
      {
        code: portSurfaceCodeFor(bundle),
        bundle,
        member: resolved.missing,
      },
    );
  }
  return resolved.bound;
}

/**
 * Bind a gated bundle's core off the port the calls execute on. The port
 * parameter is the STRUCTURAL MINIMUM over the members (ruling B-1), so
 * every one of the pilot's receiver shapes is accepted:
 * `GraphBackend`, `TransactionBackend`, `WriteTarget`, `IdentityTarget`,
 * `Pick<GraphBackend, "dialect" | "executeStatement">` and the
 * `RevisionOriginBackend`-shaped `Pick<GraphBackend, "dialect" |
 * "ensureRevisionOriginsTable" | "execute" | "executeStatement">`.
 *
 * @throws {ConfigurationError} with the bundle's `portSurfaceCode` when the
 *   verdict says a core member is present and the port lacks it (I20).
 */
export function bindCore<
  const D extends GatedBundleDefinition<
    OptionalGraphBackendMember,
    string,
    OptionalGraphBackendMember
  >,
  M extends D["core"][number] & BundleMemberKey,
>(
  source: BundleSource<M>,
  verdict: Extract<BundleVerdictOf<D>, { supported: true }>,
  definition: D,
): BundleBinding<M> {
  const bound = bindNames(
    source,
    verdict.members as readonly M[],
    definition.id as CapabilityBundleId,
  );
  return bound as BundleBinding<M>;
}

/**
 * Bind one graduated extra. Takes the EXTRA's own verdict, not the bundle's:
 * `requireExtras` (`resolve.ts`) narrows `verdict.extras.someExtra` at an
 * `if`/assertion, not `verdict` as a whole, so a signature demanding the
 * whole narrowed verdict would compile only after that call — the common
 * case is the fallback branch, which never calls `requireExtras` at all.
 *
 * @throws {ConfigurationError} with the bundle's `portSurfaceCode` when the
 *   extra verdict says present and the port lacks the member (I20).
 */
export function bindExtra<const M extends BundleMemberKey>(
  source: BundleSource<M>,
  extraVerdict: Extract<ExtraVerdict<M>, { present: true }>,
  bundle: CapabilityBundleId,
): BundleBinding<M> {
  const bound = bindNames(source, extraVerdict.members, bundle);
  return bound as BundleBinding<M>;
}

/**
 * The FALLBACK arm of I20's disposition-keyed port-mismatch split (ruling,
 * B8 blocker): binds an extra when the verdict says it is present AND the
 * port can reach it, otherwise returns `undefined` — collapsing "the verdict
 * says absent" and "the port cannot reach it" into the site's single declared
 * fallback, which is exactly the shape a `fallback`-dispositioned row already
 * has. Used ONLY at call sites whose registry operation row disposes
 * `fallback`; a `refuse` row keeps calling {@link bindExtra} (or
 * {@link bindCore}) so its port mismatch still throws (I20's REFUSE arm).
 *
 * Deliberately does NOT consult the row's disposition itself: an extra's own
 * disposition and its operation row's disposition can differ (`
 * checkUniqueBatch` is a `fallback` extra owned by both a `fallback` row and
 * two `refuse` rows), so only the call site — which knows which row it is —
 * can choose the arm.
 */
export function bindExtraIfReachable<const M extends BundleMemberKey>(
  source: BundleSource<M>,
  extraVerdict: ExtraVerdict<M>,
  _bundle: CapabilityBundleId,
): BundleBinding<M> | undefined {
  if (!extraVerdict.present) return undefined;
  const resolved = resolveMembers(
    legacyBundleSource(source),
    extraVerdict.members,
  );
  return "bound" in resolved ? (resolved.bound as BundleBinding<M>) : undefined;
}

/**
 * The one owner of "bind every extra the verdict marks present" — the three
 * graduated bundle-wide "members" accessors below each call this with their
 * own bundle id rather than re-spelling the present/absent fold.
 */
function bindPresentExtraVerdicts<const M extends BundleMemberKey>(
  source: BundleSource<M>,
  extras: Readonly<Record<string, ExtraVerdict<M>>>,
  bundle: CapabilityBundleId,
): Record<string, unknown> {
  const bound = createDataKeyedBag<unknown>();
  for (const extraVerdict of Object.values(extras)) {
    if (!extraVerdict.present) continue;
    Object.assign(bound, bindExtra(source, extraVerdict, bundle));
  }
  return bound;
}

export function claimsMembers(
  source: BundleSource<(typeof CLAIMS)["core"][number]>,
  verdict: Extract<BundleVerdictOf<typeof CLAIMS>, { supported: true }>,
): BundleBinding<(typeof CLAIMS)["core"][number]> {
  const target = statementHandle(legacyBundleSource(source));
  const cached = CLAIMS_BINDINGS.get(source);
  if (cached?.verdict === verdict && cached.target === target) {
    return Object.assign(createDataKeyedBag<unknown>(), cached.binding);
  }
  claimsResolutionObserver?.();
  const binding = bindCore(source, verdict, CLAIMS);
  if (isDerivedFromGatewayCallLayer(target)) {
    CLAIMS_BINDINGS.set(source, { verdict, target, binding });
  }
  return binding;
}

/** Whether a supported statement-execution verdict can bind to this port. */
export function statementExecutionMembersReachable(
  source: BundleSource<"executeStatement">,
  verdict: Extract<
    BundleVerdictOf<typeof STATEMENT_EXECUTION>,
    { supported: true }
  >,
): boolean {
  return "bound" in resolveMembers(legacyBundleSource(source), verdict.members);
}

export function statementExecutionMembers(
  source: BundleSource<(typeof STATEMENT_EXECUTION)["core"][number]>,
  verdict: Extract<
    BundleVerdictOf<typeof STATEMENT_EXECUTION>,
    { supported: true }
  >,
): BundleBinding<(typeof STATEMENT_EXECUTION)["core"][number]> {
  return bindCore(source, verdict, STATEMENT_EXECUTION);
}

export function recordedRevisionOriginsMembers(
  source: BundleSource<(typeof RECORDED_REVISION_ORIGINS)["core"][number]>,
  verdict: Extract<
    BundleVerdictOf<typeof RECORDED_REVISION_ORIGINS>,
    { supported: true }
  >,
): BundleBinding<(typeof RECORDED_REVISION_ORIGINS)["core"][number]> {
  return bindCore(source, verdict, RECORDED_REVISION_ORIGINS);
}

type UniqueSidecarBatchExtraMember = ExtraMember<
  typeof UNIQUE_SIDECAR_BATCH,
  keyof ExtrasOf<typeof UNIQUE_SIDECAR_BATCH>
>;

export function uniqueSidecarBatchMembers(
  source: BundleSource<UniqueSidecarBatchExtraMember>,
  verdict: BundleVerdictOf<typeof UNIQUE_SIDECAR_BATCH>,
): PartialBundleBinding<UniqueSidecarBatchExtraMember> {
  const bound = bindPresentExtraVerdicts(
    source,
    verdict.extras,
    UNIQUE_SIDECAR_BATCH.id,
  );
  return bound as unknown as PartialBundleBinding<UniqueSidecarBatchExtraMember>;
}

type BatchPointReadExtraMember = ExtraMember<
  typeof BATCH_POINT_READ,
  keyof ExtrasOf<typeof BATCH_POINT_READ>
>;

export function batchPointReadMembers(
  source: BundleSource<BatchPointReadExtraMember>,
  verdict: BundleVerdictOf<typeof BATCH_POINT_READ>,
): PartialBundleBinding<BatchPointReadExtraMember> {
  const bound = bindPresentExtraVerdicts(
    source,
    verdict.extras,
    BATCH_POINT_READ.id,
  );
  return bound as unknown as PartialBundleBinding<BatchPointReadExtraMember>;
}

type EndpointSetReadExtraMember = ExtraMember<
  typeof ENDPOINT_SET_READ,
  keyof ExtrasOf<typeof ENDPOINT_SET_READ>
>;

export function endpointSetReadMembers(
  source: BundleSource<EndpointSetReadExtraMember>,
  verdict: BundleVerdictOf<typeof ENDPOINT_SET_READ>,
): PartialBundleBinding<EndpointSetReadExtraMember> {
  const bound = bindPresentExtraVerdicts(
    source,
    verdict.extras,
    ENDPOINT_SET_READ.id,
  );
  return bound as unknown as PartialBundleBinding<EndpointSetReadExtraMember>;
}

type ContributionHealthExtraMember = ExtraMember<
  typeof CONTRIBUTION_HEALTH,
  keyof ExtrasOf<typeof CONTRIBUTION_HEALTH>
>;

export function contributionHealthMembers(
  source: BundleSource<ContributionHealthExtraMember>,
  verdict: BundleVerdictOf<typeof CONTRIBUTION_HEALTH>,
): PartialBundleBinding<ContributionHealthExtraMember> {
  const bound = bindPresentExtraVerdicts(
    source,
    verdict.extras,
    CONTRIBUTION_HEALTH.id,
  );
  return bound as unknown as PartialBundleBinding<ContributionHealthExtraMember>;
}
