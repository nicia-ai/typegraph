import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  broader,
  ConfigurationError,
  defineEdge,
  defineGraph,
  defineNode,
  EndpointError,
  expr,
  implies,
  inverseOf,
  KindNotFoundError,
} from "../../../src";
import type { IntegrationTestContext } from "./test-context";

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const Company = defineNode("Company", { schema: z.object({}) });
const Project = defineNode("Project", { schema: z.object({}) });
enum Priority {
  Low = 1,
  High = 2,
}

const leads = defineEdge("leads", {
  schema: z.object({
    weight: z.number(),
    role: z.string(),
    detail: z.object({ score: z.number(), leadOnly: z.string() }).optional(),
    rank: z.string().optional(),
    status: z.union([z.literal("active"), z.literal("onHold")]).optional(),
    priority: z.enum({ Low: 1, High: 2 } as const).optional(),
  }),
});
const supports = defineEdge("supports", {
  schema: z.object({
    weight: z.number(),
    budget: z.number(),
    detail: z.object({ score: z.number(), supportOnly: z.number() }).optional(),
    rank: z.number().optional(),
    status: z.enum(["active", "done"]).optional(),
    priority: z.enum(Priority).optional(),
  }),
});
const employs = defineEdge("employs", {
  schema: z.object({ weight: z.number() }),
});
const joins = defineEdge("joins");
const assists = defineEdge("assists", {
  schema: z.object({ weight: z.number() }),
});
const ledBy = defineEdge("ledBy", { schema: z.object({ weight: z.number() }) });
const dependsOn = defineEdge("dependsOn");
const pairedWith = defineEdge("pairedWith");
const graph = defineGraph({
  id: "disjunctive_traversals",
  nodes: {
    Person: { type: Person },
    Company: { type: Company },
    Project: { type: Project },
  },
  edges: {
    leads: { type: leads, from: [Person], to: [Project] },
    supports: { type: supports, from: [Person], to: [Project] },
    employs: { type: employs, from: [Person], to: [Company] },
    joins: { type: joins, from: [Company], to: [Project] },
    assists: { type: assists, from: [Person], to: [Project] },
    ledBy: { type: ledBy, from: [Project], to: [Person] },
    dependsOn: { type: dependsOn, from: [Project], to: [Project] },
    pairedWith: { type: pairedWith, from: [Project], to: [Project] },
  },
  ontology: [
    broader(Person, Project),
    implies(assists, supports),
    inverseOf(leads, ledBy),
    inverseOf(pairedWith, pairedWith),
  ],
});

export function registerDisjunctiveTraversalTests(
  context: IntegrationTestContext,
): void {
  describe("Disjunctive Traversals", () => {
    it("filters both listed edge kinds using a shared field and ignores unlisted kinds", async () => {
      const store = await context.createStore(graph);
      const person = await store.nodes.Person.create({ name: "owner" });
      const project = await store.nodes.Project.create({});
      await store.edges.leads.create(person, project, {
        weight: 2,
        role: "lead",
      });
      await store.edges.leads.create(person, project, {
        weight: 1,
        role: "lead",
      });
      await store.edges.supports.create(person, project, {
        weight: 3,
        budget: 20,
      });
      await store.edges.assists.create(person, project, { weight: 10 });

      const rows = await store
        .query()
        .from("Person", "person")
        .traverse(["leads", "supports"], "relationship", { expand: "none" })
        .whereEdge("relationship", (edge) => edge.weight.gte(2))
        .to("Project", "project")
        .project(({ relationship, project: target }) => ({
          kind: relationship.kind,
          weight: relationship.weight,
          targetId: target.id,
        }))
        .execute();

      expect(
        rows.toSorted((left, right) => left.weight - right.weight),
      ).toEqual([
        { kind: "leads", weight: 2, targetId: project.id },
        { kind: "supports", weight: 3, targetId: project.id },
      ]);
    });

    it("filters shared nested fields within the traversal", async () => {
      const store = await context.createStore(graph);
      const person = await store.nodes.Person.create({ name: "owner" });
      const project = await store.nodes.Project.create({});
      await store.edges.leads.create(person, project, {
        weight: 1,
        role: "lead",
        detail: { score: 3, leadOnly: "lead" },
      });
      await store.edges.supports.create(person, project, {
        weight: 1,
        budget: 20,
        detail: { score: 1, supportOnly: 10 },
      });

      const rows = await store
        .query()
        .from("Person", "person")
        .traverse(["leads", "supports"], "relationship", { expand: "none" })
        .whereEdge("relationship", (edge) => edge.detail.get("score").gt(2))
        .to("Project", "project")
        .project(({ relationship }) => ({ score: relationship.detail.score }))
        .execute();

      expect(rows).toEqual([{ score: 3 }]);
    });

    it("filters after to() and sorts numerically by a shared edge field", async () => {
      const store = await context.createStore(graph);
      const person = await store.nodes.Person.create({ name: "owner" });
      const project = await store.nodes.Project.create({});
      await store.edges.supports.create(person, project, {
        weight: 10,
        budget: 20,
      });
      await store.edges.leads.create(person, project, {
        weight: 2,
        role: "lead",
      });
      await store.edges.supports.create(person, project, {
        weight: 1,
        budget: 20,
      });

      const rows = await store
        .query()
        .from("Person", "person")
        .traverse(["leads", "supports"], "relationship", { expand: "none" })
        .to("Project", "project")
        .whereEdge("relationship", (edge) => edge.weight.gte(2))
        .orderBy("relationship", "weight", "asc")
        .select(({ relationship }) => ({
          kind: relationship.kind,
          weight: relationship.weight,
        }))
        .execute();

      expect(rows).toEqual([
        { kind: "leads", weight: 2 },
        { kind: "supports", weight: 10 },
      ]);
    });

    it.each([
      { field: "role", stage: "query" },
      { field: "rank", stage: "query" },
      { field: "role", stage: "selection" },
      { field: "rank", stage: "selection" },
    ])(
      "refuses orderBy on the unshared edge property $field at the $stage stage",
      async ({ field, stage }) => {
        const store = await context.createStore(graph);
        const query = store
          .query()
          .from("Person", "person")
          .traverse(["leads", "supports"], "relationship", { expand: "none" })
          .to("Project", "project");

        const builder =
          stage === "query" ? query : (
            query.select(({ relationship }) => relationship.id)
          );
        const orderBy = () => builder.orderBy("relationship", field as never);
        expect(orderBy).toThrow(ConfigurationError);
        expect(orderBy).toThrow(field);
      },
    );

    it("preserves ordering by a single requested kind's property with inverse expansion", async () => {
      const store = await context.createStore(graph);
      const person = await store.nodes.Person.create({ name: "owner" });
      const project = await store.nodes.Project.create({});
      const forward = await store.edges.leads.create(person, project, {
        weight: 1,
        role: "lead",
      });
      const inverse = await store.edges.ledBy.create(project, person, {
        weight: 2,
      });

      const rows = await store
        .query()
        .from("Person", "person")
        .traverse("leads", "relationship", { expand: "inverse" })
        .to("Project", "project")
        .orderBy("relationship", "role")
        .select(({ relationship }) => relationship.id)
        .execute();

      expect(rows).toEqual([forward.id, inverse.id]);
    });

    it("filters and groups shared fields declared with literal unions and enums", async () => {
      const store = await context.createStore(graph);
      const person = await store.nodes.Person.create({ name: "owner" });
      const project = await store.nodes.Project.create({});
      await store.edges.leads.create(person, project, {
        weight: 1,
        role: "lead",
        status: "active",
        priority: Priority.High,
      });
      await store.edges.supports.create(person, project, {
        weight: 1,
        budget: 20,
        status: "active",
        priority: Priority.High,
      });
      await store.edges.supports.create(person, project, {
        weight: 1,
        budget: 20,
        status: "done",
        priority: Priority.High,
      });

      await store.edges.supports.create(person, project, {
        weight: 1,
        budget: 20,
        status: "active",
        priority: Priority.Low,
      });

      const rows = await store
        .query()
        .from("Person", "person")
        .traverse(["leads", "supports"], "relationship", { expand: "none" })
        .whereEdge("relationship", (edge) =>
          edge.status.startsWith("act").and(edge.priority.gt(1)),
        )
        .to("Project", "project")
        .groupBy(({ relationship }) => relationship.status)
        .aggregate(({ relationship }) => ({
          status: relationship.status,
          count: expr.count(relationship.id),
        }))
        .execute();

      expect(rows).toEqual([{ status: "active", count: 2 }]);
    });

    it("admits either kind's endpoints in both traversal directions", async () => {
      const store = await context.createStore(graph);
      const person = await store.nodes.Person.create({ name: "owner" });
      const company = await store.nodes.Company.create({});
      const project = await store.nodes.Project.create({});
      await store.edges.leads.create(person, project, {
        weight: 1,
        role: "lead",
      });
      await store.edges.employs.create(person, company, { weight: 1 });
      await store.edges.joins.create(company, project, {});

      const configured: readonly ("leads" | "employs")[] = ["leads", "employs"];
      const outgoing = store
        .query()
        .from("Person", "person")
        .traverse(configured, "relationship", { expand: "none" });
      await expect(
        outgoing
          .to("Project", "target")
          .select(({ target }) => target.id)
          .execute(),
      ).resolves.toEqual([project.id]);
      await expect(
        outgoing
          .to("Company", "target")
          .select(({ target }) => target.id)
          .execute(),
      ).resolves.toEqual([company.id]);

      const incoming = store
        .query()
        .from("Project", "project")
        .traverse(["leads", "joins"], "relationship", {
          direction: "in",
          expand: "none",
        });
      await expect(
        incoming
          .to("Person", "target")
          .select(({ target }) => target.id)
          .execute(),
      ).resolves.toEqual([person.id]);
      await expect(
        incoming
          .to("Company", "target")
          .select(({ target }) => target.id)
          .execute(),
      ).resolves.toEqual([company.id]);
    });

    it("identifies both edge kinds when a dynamic endpoint is refused", async () => {
      const store = await context.createStore(graph);
      const traversal = store
        .query()
        .from("Person", "person")
        .traverse(["leads", "employs"], "relationship", { expand: "none" });

      const toPerson = () => traversal.toDynamic("Person", "target");
      expect(toPerson).toThrow(EndpointError);
      expect(toPerson).toThrow(/\bleads\b.*\bemploys\b/);
      await expect(Promise.resolve().then(toPerson)).rejects.toMatchObject({
        details: {
          edgeKinds: ["leads", "employs"],
          actualKind: "Person",
          expectedKinds: ["Project", "Company"],
        },
      });
    });

    it("identifies both edge kinds when a narrower endpoint is refused", async () => {
      const store = await context.createStore(graph);
      const traversal = store
        .query()
        .from("Person", "person")
        .traverse(["leads", "employs"], "relationship", { expand: "none" });

      const toProject = () =>
        traversal.to("Project", "target", { expansion: "narrower" });
      expect(toProject).toThrow(ConfigurationError);
      expect(toProject).toThrow(/\bleads\b.*\bemploys\b/);
      await expect(Promise.resolve().then(toProject)).rejects.toMatchObject({
        details: {
          code: "ONTOLOGY_NARROWER_ENDPOINT_NOT_ADMITTED",
          edgeKinds: ["leads", "employs"],
          rootKind: "Project",
          narrowerKind: "Person",
        },
      });
    });

    it("preserves rows without a matching edge in an optional disjunction", async () => {
      const store = await context.createStore(graph);
      const lead = await store.nodes.Person.create({ name: "lead" });
      const supporter = await store.nodes.Person.create({ name: "supporter" });
      const observer = await store.nodes.Person.create({ name: "observer" });
      const project = await store.nodes.Project.create({});
      await store.edges.leads.create(lead, project, {
        weight: 1,
        role: "lead",
      });
      await store.edges.supports.create(supporter, project, {
        weight: 2,
        budget: 20,
      });
      await store.edges.assists.create(observer, project, { weight: 3 });

      const rows = await store
        .query()
        .from("Person", "person")
        .optionalTraverse(["leads", "supports"], "relationship")
        .to("Project", "project")
        .select(({ person, relationship, project: target }) => ({
          name: person.name,
          kind: relationship?.kind,
          weight: relationship?.weight,
          targetId: target?.id,
        }))
        .execute();

      expect(
        rows.toSorted((left, right) => left.name.localeCompare(right.name)),
      ).toEqual([
        { name: "lead", kind: "leads", weight: 1, targetId: project.id },
        {
          name: "observer",
          kind: undefined,
          weight: undefined,
          targetId: undefined,
        },
        {
          name: "supporter",
          kind: "supports",
          weight: 2,
          targetId: project.id,
        },
      ]);
    });

    it("expands implying and inverse kinds without duplicating an explicitly listed kind", async () => {
      const store = await context.createStore(graph);
      const person = await store.nodes.Person.create({ name: "owner" });
      const project = await store.nodes.Project.create({});
      const inverse = await store.edges.ledBy.create(project, person, {
        weight: 1,
      });
      const implying = await store.edges.assists.create(person, project, {
        weight: 2,
      });
      await store.edges.assists.create(person, project, { weight: 0 });

      const rows = await store
        .query()
        .from("Person", "person")
        .traverse(["leads", "supports", "assists"], "relationship", {
          expand: "all",
        })
        .whereEdge("relationship", (edge) => edge.weight.gt(0))
        .to("Project", "project")
        .select(({ relationship }) => relationship.id)
        .execute();

      expect(rows.toSorted()).toEqual([implying.id, inverse.id].toSorted());

      const implicitlyExpanded = await store
        .query()
        .from("Person", "person")
        .traverse(["leads", "supports"], "relationship", { expand: "all" })
        .whereEdge("relationship", (edge) => edge.weight.gt(0))
        .to("Project", "project")
        .select(({ relationship }) => relationship.kind)
        .execute();

      expect(implicitlyExpanded.toSorted()).toEqual(["assists", "ledBy"]);
    });

    it("chains a disjunctive traversal into a recursive step", async () => {
      const store = await context.createStore(graph);
      const person = await store.nodes.Person.create({ name: "owner" });
      const first = await store.nodes.Project.create({});
      const second = await store.nodes.Project.create({});
      const third = await store.nodes.Project.create({});
      const fourth = await store.nodes.Project.create({});
      await store.edges.leads.create(person, first, {
        weight: 1,
        role: "lead",
      });
      await store.edges.supports.create(person, second, {
        weight: 2,
        budget: 20,
      });
      await store.edges.dependsOn.create(first, third, {});
      await store.edges.dependsOn.create(second, third, {});
      await store.edges.dependsOn.create(third, fourth, {});

      const rows = await store
        .query()
        .from("Person", "person")
        .traverse(["leads", "supports"], "relationship", { expand: "none" })
        .to("Project", "first")
        .traverse("dependsOn", "dependency", { expand: "none" })
        .recursive({ minHops: 2, maxHops: 2 })
        .to("Project", "last")
        .select(({ relationship, last }) => ({
          kind: relationship.kind,
          targetId: last.id,
        }))
        .execute();

      expect(
        rows.toSorted((left, right) => left.kind.localeCompare(right.kind)),
      ).toEqual([
        { kind: "leads", targetId: fourth.id },
        { kind: "supports", targetId: fourth.id },
      ]);
    });

    it("recurses along a path that needs both listed edge kinds", async () => {
      const store = await context.createStore(graph);
      const source = await store.nodes.Project.create({});
      const middle = await store.nodes.Project.create({});
      const target = await store.nodes.Project.create({});
      await store.edges.dependsOn.create(source, middle, {});
      await store.edges.pairedWith.create(middle, target, {});

      const rows = await store
        .query()
        .from("Project", "source")
        .whereNode("source", (node) => node.id.eq(source.id))
        .traverse(["dependsOn", "pairedWith"], "relationship", {
          expand: "none",
        })
        .recursive({ minHops: 2, maxHops: 2, path: "path" })
        .to("Project", "target")
        .select((row) => ({ targetId: row.target.id, path: row.path }))
        .execute();

      expect(rows).toEqual([
        { targetId: target.id, path: [source.id, middle.id, target.id] },
      ]);
    });

    it("returns a self-inverse loop once when both directions admit it", async () => {
      const store = await context.createStore(graph);
      const source = await store.nodes.Project.create({});
      const target = await store.nodes.Project.create({});
      const loop = await store.edges.pairedWith.create(source, source, {});
      const dependency = await store.edges.dependsOn.create(source, target, {});

      const rows = await store
        .query()
        .from("Project", "source")
        .whereNode("source", (node) => node.id.eq(source.id))
        .traverse(["pairedWith", "dependsOn", "pairedWith"], "relationship")
        .to("Project", "target")
        .select(({ relationship }) => relationship.id)
        .execute();

      expect(rows.toSorted()).toEqual([loop.id, dependency.id].toSorted());
    });

    it("refuses empty and unknown edge kind lists", async () => {
      const store = await context.createStore(graph);
      const query = store.query().from("Person", "person");
      const configured: readonly "leads"[] = [];
      for (const traverse of [
        () => query.traverse(configured, "relationship"),
        () => query.optionalTraverse(configured, "relationship"),
      ]) {
        expect(traverse).toThrow(ConfigurationError);
        expect(traverse).toThrow(/requires a nonempty edge kind list/);
      }
      const invalid = ["leads", "unknown"] as unknown as readonly "leads"[];
      expect(() => query.traverse(invalid, "relationship")).toThrow(
        KindNotFoundError,
      );
      expect(() => query.optionalTraverse(invalid, "relationship")).toThrow(
        KindNotFoundError,
      );
    });
  });
}
