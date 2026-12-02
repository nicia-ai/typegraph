import { expectError, expectType } from "tsd";
import { z } from "zod";

import { defineEdge, defineGraph, defineNode, type Store } from "..";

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
const joins = defineEdge("joins");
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

const requested = ["leads", "employs"] as const;
const personQuery = store.query().from("Person", "person");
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
