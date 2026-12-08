/**
 * The frozen generic keys, re-derived from the checker. Inference over a
 * generic member erases its type parameter, so `dispatch` types those keys
 * through explicit overloads; a type test cannot see that a member became
 * generic, so this test reads every dispatch key's member signature and
 * fails when the generic set and `FROZEN_GENERIC_KEYS` disagree, instead of a
 * new generic member silently dispatching `unknown` rows.
 */
import path from "node:path";

import ts from "typescript";
import { describe, expect, expectTypeOf, it } from "vitest";

import { createKernel } from "../../src/backend/kernel";
import type { KernelSession } from "../../src/backend/kernel/api";
import type { createLocalPgliteBackend } from "../../src/backend/postgres/pglite";
import type { createLocalSqliteBackend } from "../../src/backend/sqlite/local";
import type {
  BackendCapabilities,
  GraphBackend,
  TransactionBackend,
} from "../../src/backend/types";
import type { createFakeBackend } from "./fake-backend";
import {
  FROZEN_DISPATCH_KEYS,
  FROZEN_GENERIC_KEYS,
  FROZEN_OPTIONAL_KEYS,
} from "./frozen-keys";

const PACKAGE_ROOT = path.resolve(import.meta.dirname, "../..");
const KERNEL_API = path.join(PACKAGE_ROOT, "src/backend/kernel/api.ts");
const BAG_SEPARATOR = ".";
const SCAN_TIMEOUT_MS = 120_000;

type TransactionOf<Backend extends GraphBackend> = Parameters<
  Parameters<Backend["transaction"]>[0]
>[0];
type SqliteTransaction = TransactionOf<
  ReturnType<typeof createLocalSqliteBackend>["backend"]
>;
type PostgresTransaction = TransactionOf<
  Awaited<ReturnType<typeof createLocalPgliteBackend>>["backend"]
>;
type FakeTransaction = ReturnType<typeof createFakeBackend>["backend"];
type EngineExtraBackend = TransactionBackend &
  Readonly<{
    engineExtra: () => string;
  }>;

type KernelApiScan = Readonly<{
  checker: ts.TypeChecker;
  statementMembers: ts.Type;
  aliases: ReadonlyMap<string, ts.Type>;
}>;

function createKernelApiProgram(): ts.Program {
  const configPath = path.join(PACKAGE_ROOT, "tsconfig.json");
  const read = ts.readConfigFile(configPath, (file) => ts.sys.readFile(file));
  if (read.error !== undefined) {
    throw new Error(
      `Could not read ${configPath}: ${ts.flattenDiagnosticMessageText(read.error.messageText, " ")}`,
    );
  }
  const parsed = ts.parseJsonConfigFileContent(
    read.config,
    ts.sys,
    PACKAGE_ROOT,
  );
  return ts.createProgram({ rootNames: [KERNEL_API], options: parsed.options });
}

function typeAliasesOf(
  program: ts.Program,
  checker: ts.TypeChecker,
  fileName: string,
): ReadonlyMap<string, ts.Type> {
  const source = program.getSourceFile(fileName);
  if (source === undefined) throw new Error(`${fileName} is not in program`);
  const aliases = new Map<string, ts.Type>();
  ts.forEachChild(source, (node) => {
    if (ts.isTypeAliasDeclaration(node)) {
      aliases.set(node.name.text, checker.getTypeAtLocation(node.name));
    }
  });
  return aliases;
}

function scanKernelApi(): KernelApiScan {
  const program = createKernelApiProgram();
  const checker = program.getTypeChecker();
  const statementMembers = typeAliasesOf(program, checker, KERNEL_API).get(
    "StatementMembers",
  );
  if (statementMembers === undefined) {
    throw new Error("StatementMembers not found");
  }
  return {
    checker,
    statementMembers,
    aliases: typeAliasesOf(program, checker, KERNEL_API),
  };
}

function literalMembers(scan: KernelApiScan, alias: string): string[] {
  const type = scan.aliases.get(alias);
  if (type === undefined) throw new Error(`${alias} not found in api.ts`);
  const members = type.isUnion() ? type.types : [type];
  return members
    .map((member) => (member.isStringLiteral() ? member.value : undefined))
    .filter((value) => value !== undefined)
    .toSorted();
}

/** The member a dispatch key names: top-level, or `bag.member`. */
function memberType(scan: KernelApiScan, key: string): ts.Type | undefined {
  const [head = "", tail] = key.split(BAG_SEPARATOR);
  const top = scan.statementMembers.getProperty(head);
  if (top === undefined) return undefined;
  const type = scan.checker.getNonNullableType(
    scan.checker.getTypeOfSymbol(top),
  );
  if (tail === undefined) return type;
  const inner = type.getProperty(tail);
  return inner === undefined ? undefined : (
      scan.checker.getNonNullableType(scan.checker.getTypeOfSymbol(inner))
    );
}

function isGenericMember(scan: KernelApiScan, key: string): boolean {
  const type = memberType(scan, key);
  if (type === undefined) {
    throw new Error(`Dispatch key ${key} names no statement member`);
  }
  return type
    .getCallSignatures()
    .some((signature) => (signature.typeParameters ?? []).length > 0);
}

describe("frozen kernel dispatch keys", () => {
  it("keeps the covariant session surface signature and capability types", () => {
    expectTypeOf<
      SqliteTransaction["capabilities"]
    >().toEqualTypeOf<BackendCapabilities>();
    expectTypeOf<
      PostgresTransaction["capabilities"]
    >().toEqualTypeOf<BackendCapabilities>();
    expectTypeOf<
      FakeTransaction["capabilities"]
    >().toEqualTypeOf<BackendCapabilities>();
    expectTypeOf(
      createKernel().sessionSurface<EngineExtraBackend>,
    ).toEqualTypeOf<
      (session: KernelSession<EngineExtraBackend>) => EngineExtraBackend
    >();
  });

  const scanned: { current?: KernelApiScan } = {};
  function scan(): KernelApiScan {
    scanned.current ??= scanKernelApi();
    return scanned.current;
  }

  it(
    "the checker's dispatch and optional keys equal the frozen lists",
    { timeout: SCAN_TIMEOUT_MS },
    () => {
      expect(literalMembers(scan(), "DispatchKey")).toEqual(
        [...FROZEN_DISPATCH_KEYS].toSorted(),
      );
      expect(literalMembers(scan(), "OptionalDispatchKey")).toEqual(
        [...FROZEN_OPTIONAL_KEYS].toSorted(),
      );
    },
  );

  it(
    "the generic statement members are exactly FROZEN_GENERIC_KEYS",
    { timeout: SCAN_TIMEOUT_MS },
    () => {
      const generic = FROZEN_DISPATCH_KEYS.filter((key) =>
        isGenericMember(scan(), key),
      );
      expect(generic).toEqual([...FROZEN_GENERIC_KEYS]);
      expect(literalMembers(scan(), "GenericDispatchKey")).toEqual([
        ...FROZEN_GENERIC_KEYS,
      ]);
    },
  );
});
