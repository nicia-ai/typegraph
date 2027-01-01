/**
 * What `store.erase()` removes from a graph's identity relations.
 *
 * Three kinds of row name a node. An assertion links it to another node and
 * goes whole, live and recorded, as an edge does. The derived closure and
 * separation rows name it as a member or as the label of a class. An entry of
 * the transition log names it as the class it describes, through an assertion
 * it cites, or in the free-form provenance of the decision behind it.
 *
 * Which nodes still belong together without the erased one is not decided
 * here: the live assertions go through the detach of an ordinary hard delete
 * (`detachIdentityForNode`), which repairs the classes of the nodes that stay.
 * Only a graph whose identity is disabled has no classes to repair. Its
 * assertions are dormant, and enabling identity again derives every class
 * afresh, so the rows are deleted as they are.
 */
import { resolveCatalog } from "../backend/capabilities/catalog";
import { type SqlSchema } from "../query/compiler/schema";
import { getDialect } from "../query/dialect";
import { sql, type SqlFragment } from "../query/sql-fragment";
import {
  createEraseStatements,
  groupByKind,
  type NodeColumns,
  type NodeGroup,
  type NodeKey,
  statementGroups,
} from "../store/erase-statements";
import { type OperationBackend } from "../store/operation-scope";
import { identityClassKey } from "./separation";
import {
  cutErasedRestoredTransitions,
  ERASED_TRANSITION_COLUMNS,
  type ErasedTransition,
} from "./transition-log";

/** The identity relations that hold rows of a node. */
type ErasedIdentityRelation =
  | "identityAssertions"
  | "identityClosure"
  | "identitySeparation"
  | "recordedIdentityAssertions"
  | "identityTransitions";

/** The identity relations the database has. An erasure reads no other. */
export type PresentIdentityRelations = ReadonlySet<ErasedIdentityRelation>;

const ERASED_IDENTITY_RELATIONS = [
  "identityAssertions",
  "identityClosure",
  "identitySeparation",
  "recordedIdentityAssertions",
  "identityTransitions",
] as const satisfies readonly ErasedIdentityRelation[];

const ASSERTION_ENDS = [
  { kind: "a_kind", id: "a_id" },
  { kind: "b_kind", id: "b_id" },
] as const satisfies readonly NodeColumns[];

const CLOSURE_NAMES = [
  { kind: "member_kind", id: "member_id" },
  { kind: "class_kind", id: "class_id" },
] as const satisfies readonly NodeColumns[];

const TRANSITION_CLASSES = [
  { kind: "class_kind", id: "class_id" },
  { kind: "prior_class_kind", id: "prior_class_id" },
] as const satisfies readonly NodeColumns[];

const SEPARATION_KEYS = ["class_key_low", "class_key_high"] as const;

/** Rows of the live identity relations that name the erased nodes. */
export type LiveIdentityRows = Readonly<{
  assertionIds: ReadonlySet<string>;
  closureRows: number;
  separationRows: number;
}>;

/**
 * The identity relations of the database `backend` is connected to. One that
 * no graph with identity ever used can lack them; a graph with identity was
 * refused at its open if it did.
 */
export async function presentIdentityRelations(
  backend: OperationBackend,
  schema: SqlSchema,
): Promise<PresentIdentityRelations> {
  const states = await resolveCatalog(backend)?.tablesExist(
    ERASED_IDENTITY_RELATIONS.map((relation) => schema.tables[relation]),
  );
  if (states === undefined) return new Set(ERASED_IDENTITY_RELATIONS);
  const existing = new Set(
    states.filter((state) => state.exists).map((state) => state.name),
  );
  return new Set(
    ERASED_IDENTITY_RELATIONS.filter((relation) =>
      existing.has(schema.tables[relation]),
    ),
  );
}

/** The statements of one erasure over the identity relations of one graph. */
export function createIdentityErasure(
  target: OperationBackend,
  schema: SqlSchema,
  graphId: string,
  present: PresentIdentityRelations,
) {
  const dialect = getDialect(target.dialect);
  const statements = createEraseStatements(target, graphId);
  const isInSeparation = (
    column: string,
    { kind, ids }: NodeGroup,
  ): SqlFragment =>
    dialect.inList(
      sql.identifier(column),
      ids.map((id) => identityClassKey({ kind, id })),
      false,
    );

  /**
   * The entries of the log that name `references`, in one reading of the
   * graph's log: no index covers the ids inside its JSON. An id in `decision`
   * carries no kind, so an entry also goes when its provenance quotes the same
   * text for something else.
   */
  const isTransitionOf = (
    references: readonly NodeKey[],
    assertionIds: ReadonlySet<string>,
  ): SqlFragment => {
    const quotes = (column: string, values: readonly string[]): SqlFragment =>
      dialect.jsonHoldsAnyString(
        sql.identifier(column),
        sql`${dialect.packListValue(values)}`,
      );
    const conditions = [
      ...groupByKind(references).flatMap(({ kind, ids }) =>
        TRANSITION_CLASSES.map(
          (columns) =>
            sql`(${sql.identifier(columns.kind)} = ${kind} AND ${statements.isPacked(sql.identifier(columns.id), ids)})`,
        ),
      ),
      quotes(
        "decision",
        references.map(({ id }) => id),
      ),
      ...(assertionIds.size === 0 ?
        []
      : [quotes("assertion_ids", [...assertionIds])]),
    ];
    return sql`(${sql.join(conditions, sql` OR `)})`;
  };

  return {
    /** Which ids of `group` the identity relations hold a row of. */
    async heldIds(group: NodeGroup): Promise<ReadonlySet<string>> {
      const sources = [
        ["identityAssertions", schema.identityAssertionsTable, ASSERTION_ENDS],
        [
          "recordedIdentityAssertions",
          schema.recordedIdentityAssertionsTable,
          ASSERTION_ENDS,
        ],
        ["identityClosure", schema.identityClosureTable, CLOSURE_NAMES],
        [
          "identityTransitions",
          schema.identityTransitionsTable,
          TRANSITION_CLASSES,
        ],
      ] as const;
      const held = new Set<string>();
      for (const [name, relation, names] of sources) {
        if (!present.has(name)) continue;
        for (const columns of names) {
          for (const id of await statements.ids(
            relation,
            columns.id,
            statements.isAmong(columns, group),
          ))
            held.add(id);
        }
      }
      return held;
    },

    async liveRows(references: readonly NodeKey[]): Promise<LiveIdentityRows> {
      const assertionIds = new Set<string>();
      const closureRows = new Set<string>();
      const separationRows = new Set<string>();
      for (const group of statementGroups(references)) {
        if (present.has("identityAssertions")) {
          for (const end of ASSERTION_ENDS) {
            for (const id of await statements.ids(
              schema.identityAssertionsTable,
              "id",
              statements.isAmong(end, group),
            ))
              assertionIds.add(id);
          }
        }
        if (present.has("identityClosure")) {
          for (const columns of CLOSURE_NAMES) {
            for (const key of await statements.rowKeys(
              schema.identityClosureTable,
              ["member_kind", "member_id"],
              statements.isAmong(columns, group),
            ))
              closureRows.add(key);
          }
        }
        if (present.has("identitySeparation")) {
          for (const column of SEPARATION_KEYS) {
            for (const key of await statements.rowKeys(
              schema.identitySeparationTable,
              SEPARATION_KEYS,
              isInSeparation(column, group),
            ))
              separationRows.add(key);
          }
        }
      }
      return {
        assertionIds,
        closureRows: closureRows.size,
        separationRows: separationRows.size,
      };
    },

    /** Deletes what a graph without identity still holds of `references`. */
    async removeDormant(references: readonly NodeKey[]): Promise<void> {
      for (const group of statementGroups(references)) {
        if (present.has("identityAssertions")) {
          for (const end of ASSERTION_ENDS)
            await statements.remove(
              schema.identityAssertionsTable,
              statements.isAmong(end, group),
            );
        }
        if (present.has("identityClosure")) {
          for (const columns of CLOSURE_NAMES)
            await statements.removeRows(
              schema.identityClosureTable,
              statements.isAmong(columns, group),
              sql`member_id`,
            );
        }
        if (present.has("identitySeparation")) {
          for (const column of SEPARATION_KEYS)
            await statements.removeRows(
              schema.identitySeparationTable,
              isInSeparation(column, group),
              sql`class_key_low`,
            );
        }
      }
    },

    /**
     * Removes the recorded assertions of `references`, and the entries of the
     * transition log that name a node or cite an assertion that went.
     */
    async removeHistory(
      references: readonly NodeKey[],
      liveAssertionIds: ReadonlySet<string>,
    ): Promise<
      Readonly<{
        assertionIds: ReadonlySet<string>;
        recordedIdentityAssertions: number;
        identityTransitions: number;
      }>
    > {
      const assertionIds = new Set(liveAssertionIds);
      let recordedIdentityAssertions = 0;
      if (present.has("recordedIdentityAssertions")) {
        for (const group of statementGroups(references)) {
          for (const end of ASSERTION_ENDS) {
            const versions = await statements.remove(
              schema.recordedIdentityAssertionsTable,
              statements.isAmong(end, group),
            );
            recordedIdentityAssertions += versions.length;
            for (const id of versions) assertionIds.add(id);
          }
        }
      }
      let identityTransitions = 0;
      if (present.has("identityTransitions")) {
        const removed = await statements.removeRows<ErasedTransition>(
          schema.identityTransitionsTable,
          isTransitionOf(references, assertionIds),
          ERASED_TRANSITION_COLUMNS,
        );
        identityTransitions = removed.length;
        await cutErasedRestoredTransitions(target, schema, graphId, removed);
      }
      return { assertionIds, recordedIdentityAssertions, identityTransitions };
    },

    /** Rows {@link removeHistory} should have left none of. */
    async countHistory(
      references: readonly NodeKey[],
      assertionIds: ReadonlySet<string>,
    ): Promise<number> {
      let held = 0;
      if (present.has("recordedIdentityAssertions")) {
        for (const group of statementGroups(references)) {
          for (const end of ASSERTION_ENDS)
            held += await statements.count(
              schema.recordedIdentityAssertionsTable,
              statements.isAmong(end, group),
            );
        }
      }
      if (present.has("identityTransitions"))
        held += await statements.count(
          schema.identityTransitionsTable,
          isTransitionOf(references, assertionIds),
        );
      return held;
    },
  };
}
