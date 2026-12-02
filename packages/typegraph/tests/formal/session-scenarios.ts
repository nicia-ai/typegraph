/**
 * The transactions every engine's conformance suite records, and the ledger
 * logic that decides what each recording is expected to earn.
 *
 * A scenario is engine-neutral unless it says otherwise; the suites differ
 * only in how they open a session and in their `KNOWN_NONCONFORMANCE`.
 */
import { z } from "zod";

import {
  asNodeId,
  type createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  disjointWith,
  type TransactionContext,
} from "../../src";
import { type Engine } from "./session-taps";
import {
  describeConformance,
  type InjectedWriteFailure,
  type SessionTrace,
} from "./session-trace";

const Person = defineNode("Person", {
  schema: z.object({ email: z.string() }),
});
const Company = defineNode("Company", {
  schema: z.object({ name: z.string() }),
});
const worksAt = defineEdge("worksAt", { schema: z.object({}) });

export const graph = defineGraph({
  id: "formal_session",
  nodes: {
    Person: {
      type: Person,
      unique: [
        {
          name: "email",
          fields: ["email"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
    Company: { type: Company },
  },
  edges: {
    worksAt: {
      type: worksAt,
      from: [Person],
      to: [Company],
      cardinality: "one",
    },
  },
  ontology: [disjointWith(Person, Company)],
});

export type Tx = TransactionContext<typeof graph>;
export type Store = Awaited<
  ReturnType<typeof createStoreWithSchema<typeof graph>>
>[0];

const PERSON = (id: string) => ({ kind: "Person", id }) as const;
const COMPANY = (id: string) => ({ kind: "Company", id }) as const;

/** Committed state every scenario starts from. */
export async function seed(store: Store): Promise<void> {
  await store.nodes.Person.create({ email: "p1@x" }, { id: "p1" });
  await store.nodes.Person.create({ email: "p2@x" }, { id: "p2" });
  await store.nodes.Company.create({ name: "k1" }, { id: "k1" });
  await store.nodes.Person.create({ email: "gone@x" }, { id: "gone" });
  await store.nodes.Person.delete(asNodeId<typeof Person>("gone"));
}

async function ignoreRejection(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch {
    // The scenario's caller catches the failure and carries on.
  }
}

export type Scenario = Readonly<{
  name: string;
  body: (tx: Tx) => Promise<unknown>;
  inject?: InjectedWriteFailure;
  /**
   * Set only for a scenario that needs SQLite itself: `setup` is SQLite SQL
   * run before the trace starts, and the scenario is skipped on PostgreSQL.
   */
  sqliteOnly?: Readonly<{ setup: string }>;
}>;

export const SCENARIOS: readonly Scenario[] = [
  {
    name: "ordinary writes and a read commit",
    body: async (tx) => {
      await tx.nodes.Person.create({ email: "a@x" }, { id: "a" });
      await tx.nodes.Person.update(asNodeId<typeof Person>("a"), {
        email: "b@x",
      });
      await tx.nodes.Person.getById(asNodeId<typeof Person>("a"));
    },
  },
  {
    name: "a caught uniqueness refusal leaves the transaction usable",
    body: async (tx) => {
      await ignoreRejection(
        tx.nodes.Person.create({ email: "p1@x" }, { id: "a" }),
      );
      await tx.nodes.Person.create({ email: "c@x" }, { id: "c" });
    },
  },
  {
    name: "a caught disjointness refusal on create leaves the transaction usable",
    body: async (tx) => {
      await ignoreRejection(
        tx.nodes.Person.create({ email: "k@x" }, { id: "k1" }),
      );
      await tx.nodes.Person.create({ email: "c@x" }, { id: "c" });
    },
  },
  {
    name: "a caught disjointness refusal on resurrection leaves the transaction usable",
    body: async (tx) => {
      await tx.nodes.Company.create({ name: "gone" }, { id: "gone" });
      await ignoreRejection(
        tx.nodes.Person.upsertById("gone", { email: "z@x" }),
      );
      await tx.nodes.Person.create({ email: "c@x" }, { id: "c" });
    },
  },
  {
    name: "a caught edge batch with a duplicate id leaves nothing behind",
    body: async (tx) => {
      await ignoreRejection(
        tx.edges.worksAt.bulkCreate([
          { id: "dup", from: PERSON("p1"), to: COMPANY("k1"), props: {} },
          { id: "dup", from: PERSON("p2"), to: COMPANY("k1"), props: {} },
        ]),
      );
      await tx.nodes.Person.create({ email: "c@x" }, { id: "c" });
    },
  },
  {
    name: "a call refused after the callback returned rejects the transaction",
    body: async (tx) => {
      await tx.nodes.Person.create({ email: "a@x" }, { id: "a" });
      void ignoreRejection(
        tx.nodes.Person.create({ email: "a@x" }, { id: "b" }),
      );
    },
  },
  {
    name: "no statement follows SQLite ending the transaction",
    sqliteOnly: {
      setup: `CREATE TRIGGER end_transaction BEFORE INSERT ON typegraph_nodes
            WHEN NEW.id = 'poison'
            BEGIN SELECT RAISE(ROLLBACK, 'ended by the engine'); END`,
    },
    body: async (tx) => {
      await tx.nodes.Person.create({ email: "a@x" }, { id: "a" });
      await ignoreRejection(
        tx.nodes.Person.create({ email: "poison@x" }, { id: "poison" }),
      );
      await tx.nodes.Person.create({ email: "c@x" }, { id: "c" });
    },
  },
  {
    name: "overlapping calls commit",
    body: async (tx) => {
      await Promise.all([
        tx.nodes.Person.create({ email: "a@x" }, { id: "a" }),
        tx.nodes.Person.create({ email: "b@x" }, { id: "b" }),
        tx.nodes.Company.create({ name: "k2" }, { id: "k2" }),
      ]);
    },
  },
];

/**
 * Write calls swept with an injected statement failure at each of their
 * writes in turn. The caller catches the failure and keeps writing.
 */
export const FAULT_SWEEP: readonly Readonly<{
  call: string;
  run: (tx: Tx) => Promise<unknown>;
}>[] = [
  {
    call: "tx.nodes.Person.create",
    run: (tx) => tx.nodes.Person.create({ email: "a@x" }, { id: "a" }),
  },
  {
    call: "tx.nodes.Person.update",
    run: (tx) =>
      tx.nodes.Person.update(asNodeId<typeof Person>("p1"), { email: "new@x" }),
  },
  {
    call: "tx.nodes.Person.upsertById",
    run: (tx) => tx.nodes.Person.upsertById("gone", { email: "back@x" }),
  },
  {
    call: "tx.nodes.Person.delete",
    run: (tx) => tx.nodes.Person.delete(asNodeId<typeof Person>("p1")),
  },
  {
    call: "tx.nodes.Person.hardDelete",
    run: (tx) => tx.nodes.Person.hardDelete(asNodeId<typeof Person>("p2")),
  },
  {
    call: "tx.nodes.Person.bulkCreate",
    run: (tx) =>
      tx.nodes.Person.bulkCreate([
        { id: "a", props: { email: "a@x" } },
        { id: "b", props: { email: "b@x" } },
      ]),
  },
  {
    call: "tx.nodes.Person.bulkUpsertById",
    run: (tx) =>
      tx.nodes.Person.bulkUpsertById([
        { id: "p1", props: { email: "p1b@x" } },
        { id: "a", props: { email: "a@x" } },
      ]),
  },
  {
    call: "tx.nodes.Person.getOrCreateByConstraint",
    run: (tx) =>
      tx.nodes.Person.getOrCreateByConstraint("email", { email: "goc@x" }),
  },
  {
    call: "tx.edges.worksAt.create",
    run: (tx) => tx.edges.worksAt.create(PERSON("p1"), COMPANY("k1"), {}),
  },
  {
    call: "tx.edges.worksAt.bulkCreate",
    run: (tx) =>
      tx.edges.worksAt.bulkCreate([
        { from: PERSON("p1"), to: COMPANY("k1"), props: {} },
        { from: PERSON("p2"), to: COMPANY("k1"), props: {} },
      ]),
  },
];

export const MAX_SWEPT_WRITE = 8;

export function sweptScenario(
  call: string,
  run: (tx: Tx) => Promise<unknown>,
  nth: number,
): Scenario {
  return {
    name: `${call} survives a failure at write ${nth}`,
    inject: { call, nth },
    body: async (tx: Tx) => {
      await ignoreRejection(run(tx));
      await tx.nodes.Person.create({ email: "after@x" }, { id: "after" });
    },
  };
}

/** Recorded defects of one engine, by scenario name. */
export type KnownNonconformance = Readonly<Record<string, string>>;

const PG_NEXT_CALL_ON_ABORTED_TRANSACTION =
  "PostgreSQL aborted the transaction at the failed statement, no savepoint unit was open, and TypeGraph did not doom: it admitted the next call, whose first statement hit the aborted transaction (a driver error instead of TRANSACTION_DOOMED)";
const PG_FOLLOW_UP_ON_ABORTED_TRANSACTION =
  "the failed statement aborted the PostgreSQL transaction and the same call then sent a follow-up statement (a re-read or claim release) on it; TypeGraph did doom afterwards, so the next call was refused";

/**
 * Recorded defects, by engine and scenario name. Its entries must fail
 * conformance: remove an entry when its fix lands.
 */
export const KNOWN_NONCONFORMANCE: Readonly<
  Record<Engine, KnownNonconformance>
> = {
  sqlite: {
    "a caught edge batch with a duplicate id leaves nothing behind":
      "edge creates track no effects: the cardinality claim lands, the edge insert fails, and the orphan claim commits",
    "tx.edges.worksAt.create survives a failure at write 2":
      "edge creates track no effects: a failed edge insert after its claim commits the orphan claim",
    "tx.edges.worksAt.bulkCreate survives a failure at write 2":
      "edge creates track no effects: a failed edge batch insert after its claims commits the orphan claims",
    "no statement follows SQLite ending the transaction":
      "claim compensation runs after SQLite ended the transaction, so it autocommits outside any transaction",
  },
  pg: {
    "a caught edge batch with a duplicate id leaves nothing behind":
      PG_NEXT_CALL_ON_ABORTED_TRANSACTION,
    "tx.nodes.Person.create survives a failure at write 1":
      PG_NEXT_CALL_ON_ABORTED_TRANSACTION,
    "tx.nodes.Person.getOrCreateByConstraint survives a failure at write 1":
      PG_NEXT_CALL_ON_ABORTED_TRANSACTION,
    "tx.edges.worksAt.create survives a failure at write 1":
      PG_NEXT_CALL_ON_ABORTED_TRANSACTION,
    "tx.edges.worksAt.bulkCreate survives a failure at write 1":
      PG_NEXT_CALL_ON_ABORTED_TRANSACTION,
    "tx.edges.worksAt.bulkCreate survives a failure at write 2":
      PG_NEXT_CALL_ON_ABORTED_TRANSACTION,
    "tx.nodes.Person.update survives a failure at write 2":
      PG_FOLLOW_UP_ON_ABORTED_TRANSACTION,
    "tx.nodes.Person.upsertById survives a failure at write 2":
      PG_FOLLOW_UP_ON_ABORTED_TRANSACTION,
    "tx.nodes.Person.upsertById survives a failure at write 3":
      PG_FOLLOW_UP_ON_ABORTED_TRANSACTION,
    "tx.nodes.Person.bulkCreate survives a failure at write 2":
      PG_FOLLOW_UP_ON_ABORTED_TRANSACTION,
    "tx.nodes.Person.bulkUpsertById survives a failure at write 2":
      PG_FOLLOW_UP_ON_ABORTED_TRANSACTION,
    "tx.nodes.Person.bulkUpsertById survives a failure at write 5":
      PG_FOLLOW_UP_ON_ABORTED_TRANSACTION,
  },
};

export type Verdict = Readonly<{
  scenario: string;
  conforms: boolean;
  report?: string;
}>;

/** The verdict the ledger expects, and the one the trace earned. */
export function verdicts(
  ledger: KnownNonconformance,
  scenario: Scenario,
  trace: SessionTrace,
  result: ReturnType<SessionTrace["check"]>,
): Readonly<{ expected: Verdict; actual: Verdict }> {
  const expected = {
    scenario: scenario.name,
    conforms: !(scenario.name in ledger),
  };
  const conforms = result.status === "conforms";
  const actual =
    conforms === expected.conforms ?
      { scenario: scenario.name, conforms }
    : {
        scenario: scenario.name,
        conforms,
        report: [
          ledger[scenario.name] ?? "not a recorded defect",
          describeConformance(result, trace.observations),
        ].join("\n"),
      };
  return { expected, actual };
}
