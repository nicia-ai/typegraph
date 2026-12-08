/**
 * How a dispatch key reaches a backend object's member: the one reading of a
 * key (top-level, or `bag.member`), the one presence test, the one call, and
 * the one translation of an override table into members a `deriveBackend`
 * overlay carries. The statement facades (`src/backend/statements.ts`) and
 * the session capture installer (`src/store/operation-scope.ts`) build on
 * these until the kernel replaces them.
 */
import { ConfigurationError } from "../errors";
import { createDataKeyedBag } from "../utils/object";
import { type Assert, type Equal } from "../utils/type-assert";
import {
  bindCaptureOverrideContext,
  type CaptureOverrideSession,
} from "./capture-override-context";
import type {
  CaptureKey,
  CaptureOverrideTable,
  DispatchKey,
  OverrideTable,
  SessionParameterKey,
} from "./kernel/api";
import {
  BULK_WRITE_MEMBERS,
  ENTITY_WRITE_MEMBERS,
  SIDECAR_WRITE_MEMBERS,
} from "./member-classes";
import {
  isAdmittedOverride,
  registerAdmittedMember,
} from "./no-change-receipt";

const BAG_KEY_SEPARATOR = ".";

const MEMBER_ABSENT = "MEMBER_ABSENT";
const CAPTURE_TABLE_KEY = "CAPTURE_TABLE_KEY";

/**
 * Port members that take the session they run on as their first argument.
 * A dispatch supplies the backend it runs on; the caller passes no session.
 */
const SESSION_PARAMETER_KEYS = [
  "lineage.revision",
  "lineage.changesSince",
  "recordedTime.revisionNow",
] as const;
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- compile-time assertion
type _sessionParameterKeysAreTheKernels = Assert<
  Equal<(typeof SESSION_PARAMETER_KEYS)[number], SessionParameterKey>
>;
const SESSION_PARAMETER_KEY_SET: ReadonlySet<string> = new Set(
  SESSION_PARAMETER_KEYS,
);

const ENTITY_WRITE_STATEMENTS = ENTITY_WRITE_MEMBERS.filter(
  (key): key is Exclude<(typeof ENTITY_WRITE_MEMBERS)[number], "commands"> =>
    key !== "commands",
);

/** What recorded capture and the mutation witness may override. */
const CAPTURE_KEYS = [
  ...ENTITY_WRITE_STATEMENTS,
  ...SIDECAR_WRITE_MEMBERS,
  ...BULK_WRITE_MEMBERS,
  "executeStatement",
  "executeDdl",
  "commands.execute",
] as const;
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- compile-time assertion
type _captureKeysAreTheKernels = Assert<
  Equal<(typeof CAPTURE_KEYS)[number], CaptureKey>
>;
const CAPTURE_KEY_SET: ReadonlySet<string> = new Set(CAPTURE_KEYS);

type MemberRead = Readonly<{
  /** The object the member is read from and called on: the backend, or its bag. */
  receiver: object | undefined;
  member: unknown;
  /** The member takes the session it runs on as its first argument. */
  takesSession: boolean;
}>;

/** THE reading of `key` on `target`: one read of the bag, one of the member. */
function readStatementMember(target: object, key: DispatchKey): MemberRead {
  const separator = key.indexOf(BAG_KEY_SEPARATOR);
  if (separator === -1) {
    return {
      receiver: target,
      member: Reflect.get(target, key, target) as unknown,
      takesSession: false,
    };
  }
  const bag: unknown = Reflect.get(target, key.slice(0, separator), target);
  if (typeof bag !== "object" || bag === null) {
    return { receiver: undefined, member: undefined, takesSession: false };
  }
  return {
    receiver: bag,
    member: Reflect.get(bag, key.slice(separator + 1), bag) as unknown,
    takesSession: SESSION_PARAMETER_KEY_SET.has(key),
  };
}

/** The value `key`'s member has on `target`, read as a dispatch reads it (bag, then member). */
export function statementMemberValue(
  target: object,
  key: DispatchKey,
): unknown {
  return readStatementMember(target, key).member;
}

/** THE presence test: `key`'s member on `target` is a function, read once. */
export function hasStatementMember(target: object, key: DispatchKey): boolean {
  return typeof readStatementMember(target, key).member === "function";
}

/**
 * THE call of `key`'s member on `target`, read afresh: on its bag for a bag
 * key, with `session` (default `target`) as the session of a session-taking
 * port member. A member that is not a function is refused before anything
 * runs.
 */
export function callStatementMember(
  target: object,
  key: DispatchKey,
  args: readonly unknown[],
  session: object = target,
): unknown {
  const { receiver, member, takesSession } = readStatementMember(target, key);
  if (typeof member !== "function") {
    throw new ConfigurationError(
      `The backend has no "${key}" member to dispatch to.`,
      { code: MEMBER_ABSENT, key },
      {
        suggestion:
          "Test the member with hasStatement() before dispatching an optional key.",
      },
    );
  }
  return Reflect.apply(
    member,
    receiver,
    takesSession ? [session, ...args] : args,
  );
}

/** The first key of `table` that is not a capture key, if any. */
function nonCaptureTableKey(table: object): string | undefined {
  for (const key of Object.keys(table)) {
    if (!CAPTURE_KEY_SET.has(key)) return key;
  }
  return undefined;
}

/** Refuses a capture table that carries a key capture may not override. */
export function assertCaptureTable(table: object): void {
  const key = nonCaptureTableKey(table);
  if (key === undefined) return;
  throw new ConfigurationError(
    `A capture override table cannot override "${key}".`,
    { code: CAPTURE_TABLE_KEY, key },
  );
}

/**
 * The `deriveBackend` overlay members that put `table` in front of `base`:
 * each overridden member calls its override with a `next` that reaches
 * `base`'s member, read afresh at the call; an overridden bag member is
 * carried in a copy of `base`'s bag. A key whose member `base` lacks is not
 * overlaid: an override never makes a member present. `restates`: the
 * overlay restates `base`'s capabilities, so `deriveBackend` keeps them;
 * otherwise it attenuates them for the overridden keys.
 */
export function overrideTableMembers<B extends object>(
  base: B,
  table: OverrideTable | CaptureOverrideTable,
  restates: boolean,
  captureSession?: CaptureOverrideSession,
): Partial<B> {
  const members = createDataKeyedBag<unknown>();
  if (restates) members["capabilities"] = Reflect.get(base, "capabilities");
  for (const [key, override] of Object.entries(table)) {
    if (typeof override !== "function") continue;
    const dispatchKey = key as DispatchKey;
    if (!hasStatementMember(base, dispatchKey)) continue;
    const overridden =
      captureSession === undefined ?
        (session: object | undefined, args: readonly unknown[]): unknown => {
          const next = (...forwarded: readonly unknown[]) =>
            callStatementMember(base, dispatchKey, forwarded, session ?? base);
          return Reflect.apply(override, undefined, [next, ...args]);
        }
      : (session: object | undefined, args: readonly unknown[]): unknown => {
          const next = (...forwarded: readonly unknown[]) =>
            callStatementMember(base, dispatchKey, forwarded, session ?? base);
          bindCaptureOverrideContext(next, captureSession);
          return Reflect.apply(override, undefined, [next, ...args]);
        };
    const separator = key.indexOf(BAG_KEY_SEPARATOR);
    if (separator === -1) {
      const member = (...args: readonly unknown[]) =>
        overridden(undefined, args);
      members[key] = member;
      if (isAdmittedOverride(override)) {
        registerAdmittedMember(member, Reflect.get(base, key, base) as object);
      }
      continue;
    }
    const bagKey = key.slice(0, separator);
    const bag: unknown = members[bagKey] ?? Reflect.get(base, bagKey, base);
    const member =
      SESSION_PARAMETER_KEY_SET.has(key) ?
        (session: object, ...args: readonly unknown[]) =>
          overridden(session, args)
      : (...args: readonly unknown[]) => overridden(undefined, args);
    if (isAdmittedOverride(override)) {
      registerAdmittedMember(
        member,
        Reflect.get(
          Reflect.get(base, bagKey, base) as object,
          key.slice(separator + 1),
        ) as object,
      );
    }
    members[bagKey] = {
      ...(bag as object),
      // A session-taking member receives its session first; the override
      // sees only what a dispatch of the key passes, and `next` hands the
      // session on.
      [key.slice(separator + 1)]: member,
    };
  }
  return members as Partial<B>;
}
