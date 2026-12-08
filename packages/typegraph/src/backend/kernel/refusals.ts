/**
 * The kernel's refusals: the one error class a kernel entry throws for a
 * refusal, the shared refusal values, and the one reader (`kernelRefusalOf`,
 * N12). A refusal is always raised before any statement of the entry that
 * raises it.
 */
import { ConfigurationError } from "../../errors";
import type {
  DispatchKey,
  EvidenceRefusal,
  EvidenceRefusalCode,
  KernelRefusal,
  KernelRefusalCode,
  UnitId,
} from "./api";

const REFUSAL_MESSAGES = {
  GENERATION_ENDED: "The transaction has already committed or rolled back.",
  GENERATION_DOOMED:
    "The transaction is doomed: it can no longer commit, and takes no further statement.",
  ENGINE_ENDED:
    "The database ended or aborted the transaction; it takes no further statement.",
  SETTLING: "The transaction callback has settled; it admits no further call.",
  CALL_ENDED: "The call this operation belongs to has already ended.",
  UNIT_FAILED:
    "A savepoint unit of the transaction is pending or aborted and must roll back before any further statement.",
  UNIT_BESIDE_SIBLING:
    "No work can run beside another call's savepoint unit, and a unit cannot open beside an active sibling call or a child unit not yet closed.",
  RELEASE_WITH_PENDING:
    "A savepoint unit with a pending failure, or one a statement error aborted, cannot be released.",
  MEMBER_ABSENT: "The backend has no member to dispatch this key to.",
  CAPTURE_TABLE_KEY: "A capture override table may carry capture keys only.",
  SESSION_BACKEND_NOT_DERIVED:
    "A session backend can be narrowed only to a backend derived from it.",
  SESSION_SURFACE_HANDED_OUT:
    "The session's backend surface was already handed out; session overrides must be installed before it is built.",
  UNIT_CLOSED: "The operation's savepoint unit is released or rolled back.",
  UNIT_EPOCH_ADVANCED:
    "A savepoint unit on the operation's path was rolled back to since the operation was minted.",
  UNIT_RECOVERED: "The savepoint unit has already used its one recovery.",
  CALL_RESULT_CONTRADICTED:
    "The reported call result contradicts the transaction's state.",
} as const satisfies Readonly<Record<KernelRefusalCode, string>>;

const REFUSAL_SUGGESTION =
  "A kernel refusal is raised before any statement. Map it to the caller's typed error at the Store boundary.";

/** The error a kernel entry throws for a refusal. */
class KernelRefusalError extends ConfigurationError {
  readonly refusal: KernelRefusal;

  constructor(refusal: KernelRefusal, options?: Readonly<{ cause?: unknown }>) {
    super(
      REFUSAL_MESSAGES[refusal.code],
      { code: refusal.code, key: refusal.key },
      { cause: options?.cause, suggestion: REFUSAL_SUGGESTION },
    );
    this.name = "KernelRefusalError";
    this.refusal = refusal;
  }
}

function keylessRefusals(): Readonly<Record<KernelRefusalCode, KernelRefusal>> {
  const entries = Object.keys(REFUSAL_MESSAGES).map((code) => [
    code,
    Object.freeze({ code: code as KernelRefusalCode, key: undefined }),
  ]);
  return Object.freeze(Object.fromEntries(entries)) as Readonly<
    Record<KernelRefusalCode, KernelRefusal>
  >;
}

/** One frozen refusal per code, naming no key: what the predicates return. */
export const REFUSAL: Readonly<Record<KernelRefusalCode, KernelRefusal>> =
  keylessRefusals();

/** Throws `refusal`, naming `key` when the refusal was decided for one. */
export function refuse(
  refusal: KernelRefusal,
  key?: DispatchKey,
  cause?: unknown,
): never {
  const named =
    key === undefined || refusal.key === key ?
      refusal
    : { code: refusal.code, key };
  throw new KernelRefusalError(named, { cause });
}

/** The one refusal reader (N12): the `KernelRefusal` a kernel entry threw, else `undefined`. */
export function kernelRefusalOf(error: unknown): KernelRefusal | undefined {
  return error instanceof KernelRefusalError ? error.refusal : undefined;
}

export function evidenceRefusal(
  code: EvidenceRefusalCode,
  unit: UnitId | undefined,
): EvidenceRefusal {
  return { code, unit };
}
