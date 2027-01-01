import { beforeEach, describe, expect, it } from "vitest";

import {
  avg,
  count,
  countDistinct,
  expr,
  field,
  having,
  havingEq,
  havingGt,
  havingGte,
  havingLt,
  havingLte,
  inSubquery,
  max,
  min,
  param as parameter,
  sum,
} from "../../../src";
import {
  ConfigurationError,
  UnsupportedPredicateError,
} from "../../../src/errors";
import { type Predicate } from "../../../src/query/predicates";
import { countEdges, type NodeAccessor } from "../../../src/query-entry";
import { requireDefined } from "../../../src/utils/presence";
import { type IntegrationStore, type integrationTestGraph } from "./fixtures";
import { type IntegrationTestContext } from "./test-context";

type Nodes = (typeof integrationTestGraph)["nodes"];
type PersonAccessor = NodeAccessor<Nodes["Person"]["type"]>;
type DocumentAccessor = NodeAccessor<Nodes["Document"]["type"]>;

/** Two active people per pair, with every optional property missing somewhere. */
const PEOPLE = [
  { name: "Ada", age: 30, email: "ada@x.test", isActive: true },
  { name: "Ben", age: 41, isActive: false },
  { name: "Cyd", email: "cyd@x.test", isActive: true },
  { name: "Dee", age: 30, email: "dee@y.test" },
  { name: "Eli", age: 65, email: "ada@x.test", isActive: true },
  { name: "100%", isActive: false },
] as const;

const PERSON_PREDICATES: Readonly<
  Record<string, (person: PersonAccessor) => Predicate>
> = {
  equal: (p) => p.isActive.eq(true),
  "not equal skips missing values": (p) => p.age.neq(30),
  range: (p) => p.age.gt(30),
  between: (p) => p.age.between(30, 41),
  "missing property": (p) => p.email.isNull(),
  "present property": (p) => p.email.isNotNull(),
  "no contact": (p) => p.email.isNull().and(p.age.isNull()),
  disjunction: (p) => p.age.isNull().or(p.isActive.eq(false)),
  "negation of an unknown": (p) => p.age.gt(30).not(),
  contains: (p) => p.email.contains("X.TEST"),
  "like metacharacters": (p) => p.name.startsWith("100%"),
  list: (p) => p.name.in(["Ada", "Ben", "Nobody"]),
  "empty list": (p) => p.name.in([]),
  "metadata version": (p) => p.$meta.version.gte(1),
  "matches nothing": (p) => p.name.eq("Nobody"),
};

const DOCUMENT_PREDICATES: Readonly<
  Record<string, (document: DocumentAccessor) => Predicate>
> = {
  "array membership": (d) => d.tags.contains("a"),
  "array length": (d) => d.tags.lengthGt(1),
  "empty or missing array": (d) => d.tags.isEmpty(),
  date: (d) => d.publishedAt.gte(new Date("2025-01-01T00:00:00.000Z")),
  "object path": (d) => d.metadata.pathEquals("/author", "Ada"),
  "object key": (d) => d.metadata.hasKey("version"),
  // `reviewer` is JSON null in one document and missing in the others.
  "null and missing path": (d) => d.metadata.pathIsNull("/reviewer"),
};

function isNobody(person: PersonAccessor) {
  return person.name.eq("Nobody");
}

function isActive(person: PersonAccessor) {
  return person.isActive.eq(true);
}

async function seedDocuments(store: IntegrationStore): Promise<void> {
  await store.nodes.Document.create({
    title: "One",
    tags: ["a", "b"],
    publishedAt: new Date("2025-06-01T00:00:00.000Z"),
    // eslint-disable-next-line unicorn/no-null -- a stored JSON null is the case under test
    metadata: { author: "Ada", reviewer: null, version: 1 },
  });
  await store.nodes.Document.create({
    title: "Two",
    tags: ["a"],
    publishedAt: new Date("2024-06-01T00:00:00.000Z"),
    metadata: { author: "Ben", reviewer: "Cyd", version: 5 },
  });
  await store.nodes.Document.create({ title: "Three", tags: [] });
}

/**
 * Ada knows Ben (weight 1) and Cyd (weight null); Ben knows Eli (no weight);
 * the rest know nobody.
 */
async function seedKnows(
  store: IntegrationStore,
  people: readonly Readonly<{ kind: "Person"; id: string }>[],
): Promise<void> {
  const [ada, ben, cyd, , eli] = people.map((person) => ({
    kind: person.kind,
    id: person.id,
  }));
  await store.edges.knows.create(requireDefined(ada), requireDefined(ben), {
    weight: 1,
    since: "2020",
  });
  await store.edges.knows.create(requireDefined(ada), requireDefined(cyd), {
    // eslint-disable-next-line unicorn/no-null -- the stored JSON null is the case
    weight: null,
    since: "2021",
  });
  await store.edges.knows.create(requireDefined(ben), requireDefined(eli), {});
}

export function registerFilteredAggregateIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("Filtered aggregates", () => {
    beforeEach(async () => {
      const store = context.getStore();
      const people = await store.nodes.Person.bulkCreate(
        PEOPLE.map((props) => ({ props })),
      );
      await seedKnows(store, people);
      await seedDocuments(store);
    });

    it("equals the separate whereNode() query for every Person predicate", async () => {
      const store = context.getStore();
      for (const [name, where] of Object.entries(PERSON_PREDICATES)) {
        const [combined] = await store
          .query()
          .from("Person", "p")
          .aggregate({
            all: count("p"),
            n: count("p", { where }),
            withAge: count("p", "age", { where }),
            emails: countDistinct("p", "email", { where }),
            ids: countDistinct("p", { where }),
            total: sum("p", "age", { where }),
            average: avg("p", "age", { where }),
            youngest: min("p", "age", { where }),
            lastName: max("p", "name", { where }),
          })
          .execute();
        const [separate] = await store
          .query()
          .from("Person", "p")
          .whereNode("p", (p) => where(p))
          .aggregate({
            n: count("p"),
            withAge: count("p", "age"),
            emails: countDistinct("p", "email"),
            ids: countDistinct("p"),
            total: sum("p", "age"),
            average: avg("p", "age"),
            youngest: min("p", "age"),
            lastName: max("p", "name"),
          })
          .execute();
        expect({ name, combined }).toEqual({
          name,
          combined: { all: PEOPLE.length, ...separate },
        });
      }
    });

    it("equals the separate whereNode() query for array, object and date predicates", async () => {
      const store = context.getStore();
      for (const [name, where] of Object.entries(DOCUMENT_PREDICATES)) {
        const [combined] = await store
          .query()
          .from("Document", "d")
          .aggregate({
            all: count("d"),
            n: count("d", { where }),
            latest: max("d", "publishedAt", { where }),
          })
          .execute();
        const [separate] = await store
          .query()
          .from("Document", "d")
          .whereNode("d", (d) => where(d))
          .aggregate({ n: count("d"), latest: max("d", "publishedAt") })
          .execute();
        expect({ name, combined }).toEqual({
          name,
          combined: { all: 3, ...separate },
        });
      }
    });

    it("pins the totals of a mixed query", async () => {
      const [totals] = await context
        .getStore()
        .query()
        .from("Person", "p")
        .aggregate({
          all: count("p"),
          active: count("p", { where: (p) => p.isActive.eq(true) }),
          noEmail: count("p", { where: (p) => p.email.isNull() }),
          activeAge: sum("p", "age", { where: (p) => p.isActive.eq(true) }),
        })
        .execute();
      expect(totals).toEqual({ all: 6, active: 3, noEmail: 2, activeAge: 95 });
    });

    it("returns 0 or undefined when no row passes, as unfiltered aggregates do over no rows", async () => {
      const store = context.getStore();
      const [filtered] = await store
        .query()
        .from("Person", "p")
        .aggregate({
          count: count("p", { where: isNobody }),
          distinct: countDistinct("p", "email", { where: isNobody }),
          sum: sum("p", "age", { where: isNobody }),
          avg: avg("p", "age", { where: isNobody }),
          min: min("p", "age", { where: isNobody }),
          max: max("p", "age", { where: isNobody }),
        })
        .execute();
      expect(filtered).toEqual({
        count: 0,
        distinct: 0,
        sum: undefined,
        avg: undefined,
        min: undefined,
        max: undefined,
      });
    });

    it("keeps a group whose rows all fail the filter", async () => {
      const groups = await context
        .getStore()
        .query()
        .from("Person", "p")
        .groupBy("p", "isActive")
        .aggregate({
          isActive: field("p", "isActive"),
          all: count("p"),
          over40: count("p", { where: (p) => p.age.gt(40) }),
          age: sum("p", "age", { where: (p) => p.age.gt(40) }),
        })
        .execute();
      expect(
        groups.toSorted((a, b) =>
          String(a.isActive).localeCompare(String(b.isActive)),
        ),
      ).toEqual([
        { isActive: false, all: 2, over40: 1, age: 41 },
        { isActive: true, all: 3, over40: 1, age: 65 },
        { isActive: undefined, all: 1, over40: 0, age: undefined },
      ]);
    });

    it("filters groups by a filtered aggregate with every having helper", async () => {
      const store = context.getStore();
      const grouped = store.query().from("Person", "p").groupBy("p", "age");
      const counts = await grouped
        .aggregate({
          age: field("p", "age"),
          active: count("p", { where: isActive }),
        })
        .execute();

      const cases = [
        [
          grouped.having(havingGt(count("p", { where: isActive }), 0)),
          (n: number) => n > 0,
        ],
        [
          grouped.having(havingGte(count("p", { where: isActive }), 1)),
          (n: number) => n >= 1,
        ],
        [
          grouped.having(havingLt(count("p", { where: isActive }), 1)),
          (n: number) => n < 1,
        ],
        [
          grouped.having(havingLte(count("p", { where: isActive }), 0)),
          (n: number) => n <= 0,
        ],
        [
          grouped.having(havingEq(count("p", { where: isActive }), 1)),
          (n: number) => n === 1,
        ],
        [
          grouped.having(having(count("p", { where: isActive }), "neq", 0)),
          (n: number) => n !== 0,
        ],
      ] as const;
      for (const [filteredGroups, passes] of cases) {
        const rows = await filteredGroups
          .aggregate({
            age: field("p", "age"),
            active: count("p", { where: isActive }),
          })
          .execute();
        const expected = counts.filter((row) => passes(row.active));
        expect(expected.length).toBeGreaterThan(0);
        expect(expected.length).toBeLessThan(counts.length);
        expect(rows).toHaveLength(expected.length);
        expect(rows).toEqual(expect.arrayContaining(expected));
      }
    });

    it("compares a filtered MAX in having() by the field's own type", async () => {
      // 9 < 30 as numbers, and "9" > "30" as text.
      const store = context.getStore();
      await store.nodes.Person.create({ name: "Kid", age: 9, isActive: true });
      const names = await store
        .query()
        .from("Person", "p")
        .groupBy("p", "name")
        .having(
          having(
            max("p", "age", { where: (p) => p.isActive.eq(true) }),
            "gt",
            30,
          ),
        )
        .aggregate({ name: field("p", "name") })
        .execute();
      expect(names).toEqual([{ name: "Eli" }]);
    });

    it("counts per node through a traversal, filtering node and edge aliases", async () => {
      const store = context.getStore();
      const base = store
        .query()
        .from("Person", "p")
        .optionalTraverse("knows", "e", { expand: "none" })
        .to("Person", "friend")
        .groupByNode("p");
      const fast = await base
        .aggregate({
          name: field("p", "name"),
          edges: countEdges("e"),
          friends: count("friend"),
          active: count("friend", { where: (f) => f.isActive.eq(true) }),
          // Filters see the missing friend's absent columns as null; a count
          // of the absent friend is still 0.
          noEmail: count("friend", { where: (f) => f.email.isNull() }),
          weighted: count("e", { where: (edge) => edge.weight.isNotNull() }),
          since2021: countDistinct("e", {
            where: (edge) => edge.since.eq("2021"),
          }),
        })
        .orderBy("name")
        .execute();
      const none = {
        edges: 0,
        friends: 0,
        active: 0,
        noEmail: 0,
        weighted: 0,
        since2021: 0,
      };
      expect(fast).toEqual([
        { ...none, name: "100%" },
        {
          name: "Ada",
          edges: 2,
          friends: 2,
          active: 1,
          noEmail: 1,
          weighted: 1,
          since2021: 1,
        },
        { ...none, name: "Ben", edges: 1, friends: 1, active: 1 },
        { ...none, name: "Cyd" },
        { ...none, name: "Dee" },
        { ...none, name: "Eli" },
      ]);

      // A having() every group passes turns the count fast path off, so the
      // same outputs come from the portable plan.
      const portable = await base
        .having(havingGte(count("p"), 0))
        .aggregate({
          name: field("p", "name"),
          edges: countEdges("e"),
          friends: count("friend"),
          active: count("friend", { where: (f) => f.isActive.eq(true) }),
          noEmail: count("friend", { where: (f) => f.email.isNull() }),
          weighted: count("e", { where: (edge) => edge.weight.isNotNull() }),
          since2021: countDistinct("e", {
            where: (edge) => edge.since.eq("2021"),
          }),
        })
        .orderBy("name")
        .execute();
      expect(portable).toEqual(fast);
    });

    it("matches the separate queries over a required and an optional traversal", async () => {
      const store = context.getStore();
      for (const [name, where] of Object.entries(PERSON_PREDICATES)) {
        const traversed = store
          .query()
          .from("Person", "p")
          .optionalTraverse("knows", "e", { expand: "none" })
          .to("Person", "friend");
        const [combined] = await traversed
          .aggregate({
            n: count("friend", { where }),
            age: sum("friend", "age", { where }),
            weight: max("e", "weight", {
              where: (edge) => edge.since.isNotNull(),
            }),
          })
          .execute();
        const [separate] = await store
          .query()
          .from("Person", "p")
          .traverse("knows", "e", { expand: "none" })
          .to("Person", "friend")
          .whereNode("friend", (friend) => where(friend))
          .aggregate({ n: count("friend"), age: sum("friend", "age") })
          .execute();
        expect({ name, combined }).toEqual({
          name,
          combined: { ...separate, weight: 1 },
        });
      }
    });

    it("filters groups by a filtered edge aggregate", async () => {
      const rows = await context
        .getStore()
        .query()
        .from("Person", "p")
        .traverse("knows", "e", { expand: "none" })
        .to("Person", "friend")
        .groupByNode("p")
        .having(
          havingGt(count("e", { where: (edge) => edge.weight.isNotNull() }), 0),
        )
        .aggregate({ name: field("p", "name"), friends: count("friend") })
        .execute();
      expect(rows).toEqual([{ name: "Ada", friends: 2 }]);

      const unfiltered = await context
        .getStore()
        .query()
        .from("Person", "p")
        .traverse("knows", "e", { expand: "none" })
        .to("Person", "friend")
        .groupByNode("p")
        .having(havingGt(countEdges("e"), 1))
        .aggregate({ name: field("p", "name") })
        .execute();
      expect(unfiltered).toEqual([{ name: "Ada" }]);
    });

    it("accepts a subquery predicate", async () => {
      const store = context.getStore();
      const known = store
        .query()
        .from("Person", "q")
        .traverse("knows", "k", { expand: "none" })
        .to("Person", "target")
        .aggregate({ id: field("target", "id") })
        .toAst();
      const [row] = await store
        .query()
        .from("Person", "p")
        .aggregate({
          all: count("p"),
          known: count("p", {
            where: () => {
              const id = field("p", "id");
              return inSubquery(id, known);
            },
          }),
        })
        .execute();
      expect(row).toEqual({ all: 6, known: 3 });
    });

    it("filters by the id of an alias whose id the next hop also carries", async () => {
      const store = context.getStore();
      const [ada] = await store.nodes.Person.find({
        where: (p) => p.name.eq("Ada"),
      });
      const adaId = requireDefined(ada).id;
      const [row] = await store
        .query()
        .from("Person", "p")
        .traverse("knows", "e", { expand: "none" })
        .to("Person", "friend")
        .aggregate({
          all: count("p"),
          ada: count("p", { where: (p) => p.id.startsWith(adaId) }),
          known: count("p", {
            where: () =>
              inSubquery(
                field("p", "id"),
                store
                  .query()
                  .from("Person", "q")
                  .whereNode("q", (q) => q.name.eq("Ben"))
                  .aggregate({ id: field("q", "id") })
                  .toAst(),
              ),
          }),
        })
        .execute();
      expect(row).toEqual({ all: 3, ada: 2, known: 1 });
    });

    it("composes as a relation", async () => {
      const rows = await context
        .getStore()
        .query()
        .from("Person", "p")
        .groupBy("p", "isActive")
        .aggregate({
          isActive: field("p", "isActive"),
          older: count("p", { where: (p) => p.age.gt(40) }),
          olderAge: sum("p", "age", { where: (p) => p.age.gt(40) }),
        })
        .asRelation()
        .aggregate((columns) => ({
          groups: expr.count(columns.older),
          older: expr.sum(columns.older),
          withAge: expr.count(columns.olderAge),
        }))
        .execute();
      expect(rows).toEqual([{ groups: 3, older: 2, withAge: 2 }]);
    });

    it("binds parameters inside aggregate and having filters", async () => {
      const store = context.getStore();
      const prepared = store
        .query()
        .from("Person", "p")
        .groupBy("p", "isActive")
        .having(
          havingGt(
            count("p", { where: (p) => p.age.gte(parameter("floor")) }),
            0,
          ),
        )
        .aggregate({
          isActive: field("p", "isActive"),
          all: count("p"),
          named: count("p", { where: (p) => p.name.in(parameter("names")) }),
          inDomain: count("p", {
            where: (p) => p.email.endsWith(parameter("domain")),
          }),
        })
        .orderBy("isActive")
        .prepare();
      const first = await prepared.execute({
        floor: 41,
        names: ["Ada", "Ben"],
        domain: "@x.test",
      });
      expect(first).toEqual([
        { isActive: false, all: 2, named: 1, inDomain: 0 },
        { isActive: true, all: 3, named: 1, inDomain: 3 },
      ]);
      const second = await prepared.execute({
        floor: 65,
        names: [],
        domain: "@x.test",
      });
      expect(second).toEqual([
        { isActive: true, all: 3, named: 0, inDomain: 3 },
      ]);
      const bound = prepared.bind({
        floor: 41,
        names: ["Ada", "Ben"],
        domain: "@x.test",
      });
      expect(await bound.execute()).toEqual(first);
      await expect(prepared.execute({ floor: 65, names: [] })).rejects.toThrow(
        ConfigurationError,
      );
    });

    it("re-binds the filter's literals when a statement shape is reused", async () => {
      const store = context.getStore();
      const older: number[] = [];
      for (const floor of [20, 35, 60, 90]) {
        const [row] = await store
          .query()
          .from("Person", "p")
          .aggregate({ n: count("p", { where: (p) => p.age.gt(floor) }) })
          .execute();
        older.push(requireDefined(row).n);
      }
      expect(older).toEqual([4, 2, 1, 0]);
    });

    /* eslint-disable @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access -- these callbacks are type errors on purpose */
    it("refuses what a filter cannot apply", () => {
      const store = context.getStore();
      const people = store.query().from("Person", "p");

      expect(() =>
        people.aggregate({
          // @ts-expect-error -- Person declares no such property
          n: count("p", { where: (p) => p.nickname.isNull() }),
        }),
      ).toThrow(
        expect.objectContaining({
          details: expect.objectContaining({
            code: "AGGREGATE_FILTER_FIELD_UNKNOWN",
            field: "nickname",
          }) as unknown,
        }),
      );
      expect(() =>
        people.aggregate({
          // @ts-expect-error -- "q" is not an alias of this query
          n: count("q", { where: (q) => q.name.eq("x") }),
        }),
      ).toThrow(ConfigurationError);
      expect(() =>
        people.aggregate({
          // @ts-expect-error -- a database expression is not a predicate
          n: count("p", { where: () => expr.literal(true) }),
        }),
      ).toThrow(ConfigurationError);
      expect(() =>
        // @ts-expect-error -- `where` is the only option
        count("p", { filter: () => true }),
      ).toThrow(ConfigurationError);
      // @ts-expect-error -- `where` must be a callback
      expect(() => sum("p", "age", { where: undefined })).toThrow(
        ConfigurationError,
      );
      expect(() =>
        store
          .query()
          .from("Article", "a")
          .aggregate({
            n: count("a", { where: (a) => a.$fulltext.matches("graph") }),
          }),
      ).toThrow(UnsupportedPredicateError);
    });
    /* eslint-enable @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access */

    it("refuses a filter that reads another alias", async () => {
      let person: PersonAccessor | undefined;
      const query = context
        .getStore()
        .query()
        .from("Person", "p")
        .whereNode("p", (p) => {
          person = p;
          return p.name.isNotNull();
        })
        .traverse("knows", "e", { expand: "none" })
        .to("Person", "friend")
        .groupByNode("p")
        .aggregate({
          n: count("friend", {
            where: () => requireDefined(person).isActive.eq(true),
          }),
        });
      await expect(query.execute()).rejects.toThrow(
        /where of count\("friend"\) reads alias "p"/u,
      );
    });
  });
}
