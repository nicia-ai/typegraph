import { expectError, expectType } from "tsd";
import { z } from "zod";

import {
  defineEdge,
  defineGraph,
  defineNode,
  type GraphDef,
  type Store,
} from "..";
import type { DynamicEdgeAccessor, QueryBuilder } from "../dist/query-entry";

const Person = defineNode("Person", { schema: z.object({}) });
const Company = defineNode("Company", { schema: z.object({}) });
const Project = defineNode("Project", { schema: z.object({}) });
const leads = defineEdge("leads", {
  schema: z.object({
    weight: z.number(),
    sharedName: z.string(),
    role: z.string(),
    detail: z.object({ score: z.number(), leadOnly: z.string() }),
    status: z.union([z.literal("new"), z.literal("pending")]),
    payload: z.discriminatedUnion("category", [
      z.object({ category: z.literal("primary"), score: z.number() }),
      z.object({ category: z.literal("secondary"), label: z.string() }),
    ]),
  }),
});
const employs = defineEdge("employs", {
  schema: z.object({
    weight: z.number(),
    sharedName: z.number(),
    budget: z.number(),
    detail: z.object({ score: z.number(), companyOnly: z.string() }),
    status: z.enum(["ready", "done"]),
  }),
});
declare const useWeight: boolean;
const joins = defineEdge("joins", {
  schema:
    useWeight ?
      z.object({ mode: z.literal("weight"), score: z.number() })
    : z.object({ mode: z.literal("label"), score: z.string() }),
});
const graph = defineGraph({
  id: "disjunctive_traversal_types",
  nodes: {
    Person: { type: Person },
    Company: { type: Company },
    Project: { type: Project },
  },
  edges: {
    leads: { type: leads, from: [Person], to: [Project] },
    employs: { type: employs, from: [Person], to: [Company] },
    joins: { type: joins, from: [Company], to: [Project] },
  },
});

declare const store: Store<typeof graph>;
declare const configured: readonly ("leads" | "employs")[];
declare const chosen: "leads" | "employs";
declare const runtimeKind: string;

const requested = ["leads", "employs"] as const;
const personQuery = store.query().from("Person", "person");

function widen<G extends GraphDef>(
  query: QueryBuilder<G>,
): QueryBuilder<GraphDef> {
  return query;
}
const broadQuery: QueryBuilder<GraphDef> = store.query();
const widened = widen(broadQuery).from("Person", "person");
const runtimeField = (edge: DynamicEdgeAccessor) =>
  edge.field("weight").number().gt(0);
const wideRequired = widened.traverse(runtimeKind, "relationship");
const wideOptional = widened.optionalTraverse(runtimeKind, "relationship");
expectError(wideRequired.whereEdge("relationship", runtimeField));
expectError(wideOptional.whereEdge("relationship", runtimeField));
expectError(
  wideRequired.to("Project", "project").whereEdge("relationship", runtimeField),
);
expectError(
  wideOptional
    .toDynamic("Project", "project")
    .whereEdge("relationship", runtimeField),
);
void widened
  .traverseDynamic(runtimeKind, "relationship")
  .whereEdge("relationship", runtimeField)
  .toDynamic("Project", "project")
  .whereEdge("relationship", runtimeField);
void widened
  .optionalTraverseDynamic(runtimeKind, "relationship")
  .whereEdge("relationship", runtimeField);

const scalar = personQuery.traverse("leads", "relationship");
expectType<typeof scalar>(personQuery.traverse(["leads"], "relationship"));
const optionalScalar = personQuery.optionalTraverse("leads", "relationship");
expectType<typeof optionalScalar>(
  personQuery.optionalTraverse(["leads"], "relationship"),
);
expectType<Promise<readonly (number | string)[]>>(
  scalar
    .to("Project", "project")
    .select(({ relationship: { payload } }) =>
      payload.category === "primary" ? payload.score : payload.label,
    )
    .execute(),
);
const scalarShape = store
  .query()
  .from("Company", "company")
  .traverse("joins", "membership")
  .whereEdge("membership", (edge) => edge.score.eq(1))
  .to("Project", "project")
  .orderBy("membership", "score");
expectType<Promise<readonly number[]>>(
  scalarShape
    .select(({ membership }) =>
      membership.mode === "weight" ? membership.score : membership.score.length,
    )
    .execute(),
);

const chosenTraversal = personQuery.traverse(chosen, "relationship");
expectError(
  chosenTraversal.whereEdge("relationship", (edge) =>
    edge.sharedName.eq("str"),
  ),
);
const chosenQuery = chosenTraversal.to("Project", "project");
void chosenQuery
  .whereEdge("relationship", (edge) => edge.weight.gt(0))
  .orderBy("relationship", "weight");
expectError(
  chosenQuery.whereEdge("relationship", (edge) => edge.sharedName.eq("str")),
);
expectError(chosenQuery.orderBy("relationship", "sharedName"));
expectError(chosenQuery.select(({ relationship }) => relationship.sharedName));

const outgoing = personQuery.traverse(requested, "relationship", {
  expand: "none",
});
void outgoing.to("Project", "project");
void outgoing.to("Company", "company");
expectError(outgoing.to("Person", "unreachable"));

const projectQuery = store.query().from("Project", "project");
const incoming = projectQuery.traverse(["leads", "joins"], "relationship", {
  direction: "in",
  expand: "none",
});
void incoming.to("Person", "person");
void incoming.to("Company", "company");
expectError(incoming.to("Project", "unreachable"));

const required = outgoing
  .whereEdge("relationship", (edge) => edge.weight.gt(0))
  .to("Project", "target");
expectType<Promise<readonly ("leads" | "employs")[]>>(
  required.select(({ relationship }) => relationship.kind).execute(),
);
expectType<Promise<readonly number[]>>(
  required.select(({ relationship }) => relationship.weight).execute(),
);
expectError(required.select(({ relationship }) => relationship.role));
expectError(required.select(({ relationship }) => relationship.budget));
expectError(required.select(({ relationship }) => relationship.sharedName));
expectError(outgoing.whereEdge("relationship", (edge) => edge.role.eq("lead")));
expectError(
  outgoing.whereEdge("relationship", (edge) => edge.sharedName.eq("one")),
);

const optional = personQuery.optionalTraverse(
  ["leads", "employs"],
  "relationship",
  { expand: "none" },
);
void optional.to("Company", "target");
expectError(optional.to("Person", "unreachable"));
const optionalProject = optional.to("Project", "target");
expectType<Promise<readonly ("leads" | "employs" | undefined)[]>>(
  optionalProject.select(({ relationship }) => relationship?.kind).execute(),
);
expectType<Promise<readonly (number | undefined)[]>>(
  optionalProject.select(({ relationship }) => relationship?.weight).execute(),
);
expectError(optionalProject.select(({ relationship }) => relationship?.role));

expectError(personQuery.traverse([], "relationship"));
expectError(personQuery.optionalTraverse([], "relationship"));
expectError(personQuery.traverse(["leads", "missing"], "relationship"));
expectError(personQuery.optionalTraverse(["leads", "missing"], "relationship"));

void personQuery.traverse(configured, "relationship").to("Company", "company");
void personQuery
  .optionalTraverse(configured, "relationship")
  .to("Project", "project");

void outgoing.whereEdge("relationship", (edge) =>
  edge.detail.get("score").gt(1),
);
void outgoing.whereEdge("relationship", (edge) => edge.status.contains("e"));
expectError(
  outgoing.whereEdge("relationship", (edge) =>
    edge.detail.get("leadOnly").eq("a"),
  ),
);
const grouped = required.groupBy(({ relationship }) => [
  relationship.kind,
  relationship.detail.score,
]);
expectError(required.groupBy(({ relationship }) => relationship.role));
expectError(
  required.groupBy(({ relationship }) => relationship.detail.leadOnly),
);
expectType<
  Promise<
    readonly {
      kind: "leads" | "employs";
      status: "new" | "pending" | "ready" | "done";
      score: number;
    }[]
  >
>(
  grouped
    .project(({ relationship }) => ({
      kind: relationship.kind,
      status: relationship.status,
      score: relationship.detail.score,
    }))
    .execute(),
);
