---
title: Aggregate
description: GROUP BY, aggregate functions, and HAVING clauses
---

TypeGraph supports SQL-style aggregations for analytics and reporting. Group nodes by properties,
compute aggregates like COUNT and SUM, and filter groups with HAVING clauses.

Call [`asRelation()`](/queries/relations/) on an aggregate query to filter its completed output or
aggregate those results again. Both expression aggregates and compatibility aggregates support
prepared execution and one-statement batching through the shared relation API.

Typed expression callbacks are recommended for new queries. They provide schema-checked operands,
computed aggregate arguments, and inferred nullable result types:

```typescript
import { expr } from "@nicia-ai/typegraph";

const companySizes = await store
  .query()
  .from("Person", "p")
  .groupBy((e) => [e.p.department])
  .having((e) => expr.gt(expr.count(e.p.id), expr.literal(5)))
  .aggregate((e) => ({
    department: e.p.department,
    employees: expr.count(e.p.id),
    payroll: expr.sum(e.p.salary),
  }))
  .execute();
```

The string helpers below remain supported as compatibility adapters. See
[Database Expressions](/queries/expressions) for arithmetic, conditions, projection, and scope
safety.

## When to Use Aggregations

Aggregations are useful for:

- **Analytics dashboards**: Employee counts by department, revenue by region
- **Reporting**: Average order value, total sales by product category
- **Data exploration**: Find groups meeting certain criteria
- **Metrics**: Count active users, sum transaction amounts

## Basic Aggregation

Use `groupBy()` and `aggregate()` with aggregate helper functions:

```typescript
import { count, field } from "@nicia-ai/typegraph";

const companySizes = await store
  .query()
  .from("Person", "p")
  .traverse("worksAt", "e")
  .to("Company", "c")
  .groupBy("c", "name")                    // Group by company name
  .aggregate({
    companyName: field("c", "name"),       // Include the grouped field
    employeeCount: count("p"),             // Count people in each group
  })
  .execute();

// Result: [{ companyName: "Acme Corp", employeeCount: 42 }, ...]
```

Each key becomes a result column name, so a key must fit in PostgreSQL's 63-byte
identifier limit (bytes, not characters) and must not start with the reserved `__tg`
prefix in any letter case. A longer key is refused with a `ValidationError` carrying
the code `SQL_IDENTIFIER_TOO_LONG`, and a reserved one with a `ConfigurationError`,
before any SQL is sent. Keys need not be identifiers otherwise: `"total count"` works.
Keys that differ only by letter case, such as `total` and `Total`, are refused with
`SQL_IDENTIFIER_COLLISION` when `aggregate()` is called, naming both keys. SQLite
compares result names without regard to case, so such keys would return the wrong
value through some terminals (`orderBy("Total")`, `first()`, `store.batchOnce()`);
the whole query is refused rather than only those terminals. `project()` keys follow
the same rule.

## Aggregate Functions

Import aggregate functions from `@nicia-ai/typegraph`:

```typescript
import { count, countDistinct, sum, avg, min, max, field } from "@nicia-ai/typegraph";
```

### count

Count rows in each group:

```typescript
count("p")              // COUNT(p.id) - count all nodes
count("p", "department") // COUNT(p.props.department) - count non-null values
```

### countDistinct

Count unique values:

```typescript
countDistinct("p")              // COUNT(DISTINCT p.id)
countDistinct("p", "department") // COUNT(DISTINCT p.props.department)
```

Distinct counts support string, number, Boolean, and date fields. Structured JSON, array,
embedding, and unresolved dynamic fields are refused so SQLite and PostgreSQL cannot disagree about
value equality.

### sum

Sum numeric values:

```typescript
sum("p", "salary")      // SUM(p.props.salary)
```

### avg

Average of numeric values:

```typescript
avg("p", "age")         // AVG(p.props.age)
```

### min / max

Minimum and maximum values:

```typescript
min("p", "hireDate")    // MIN(p.props.hireDate)
max("p", "salary")      // MAX(p.props.salary)
```

Aggregate results follow JavaScript value conventions. `count()` and
`countDistinct()` always return a number, including `0` for an empty input.
`sum()`, `avg()`, `min()`, and `max()` return `undefined` when SQL produces
`NULL`, such as an aggregate over an empty input. Minimum and maximum preserve
the schema field's scalar type, so string results remain strings and date
results are decoded as `Date` values. Minimum and maximum support string, number,
and date fields; schema-known boolean and structured operands are refused.
Sum and average require numeric fields.

### field

Include a grouped field in the output:

```typescript
field("p", "department") // The grouped field value
field("c", "id")         // Node ID
field("c", "name")       // Property value
```

## Multiple Aggregations

Combine multiple aggregates in one query:

```typescript
import { count, countDistinct, sum, avg, min, max, field } from "@nicia-ai/typegraph";

const departmentStats = await store
  .query()
  .from("Employee", "e")
  .groupBy("e", "department")
  .aggregate({
    department: field("e", "department"),
    headcount: count("e"),
    uniqueRoles: countDistinct("e", "role"),
    avgSalary: avg("e", "salary"),
    minSalary: min("e", "salary"),
    maxSalary: max("e", "salary"),
    totalPayroll: sum("e", "salary"),
  })
  .execute();
```

## Filtering a Single Aggregate

`count`, `countDistinct`, `sum`, `avg`, `min`, and `max` take a `where` callback that limits that one
aggregate to the rows its predicate holds for. Several totals then come from one query, one scan,
and one consistent view of the data, instead of one query per total:

```typescript
const [totals] = await store
  .query()
  .from("Person", "p")
  .whereNode("p", (p) => p.status.neq("merged"))
  .aggregate({
    all: count("p"),
    highRisk: count("p", { where: (p) => p.isHighRisk.eq(true) }),
    noContact: count("p", {
      where: (p) => p.phone.isNull().and(p.email.isNull()),
    }),
    highRiskValue: sum("p", "value", { where: (p) => p.isHighRisk.eq(true) }),
  })
  .execute();
```

Each filtered aggregate returns what the same aggregate would over a separate query with that
predicate in `whereNode()`. The callback receives the accessor `whereNode()` or `whereEdge()` gives
for the alias being aggregated, so its properties are typed and an undeclared one is refused. Use
`count(edgeAlias, { where })` to count the edges a predicate holds for.

- **Nothing passes the filter**: `count` and `countDistinct` return `0`; the others return
  `undefined`. The group itself stays in the result. Use `whereNode()` to remove rows, or
  `having()` to remove groups.
- **Null and missing properties**: both match `isNull()`. A comparison with one, including `neq()`,
  does not pass, as in `whereNode()`.
- **Optional traversals**: a start node with no match still has a row, whose optional alias is
  absent. Counting that alias does not count the row, even under `isNull()`.
- **`having()`**: the helpers accept filtered aggregates, as in
  `having(havingGt(count("p", { where: (p) => p.isHighRisk.eq(true) }), 5))`.
- **`asRelation()` and prepared queries** work as for other aggregates. `param()` is accepted inside
  the predicate; bind it with `prepare()`.

Some predicates are refused with an error. `$fulltext.matches()` and `.similarTo()` belong in
`whereNode()`. A `where` can read only the alias it aggregates, and must return a predicate, not a
database expression. To compare two aliases, aggregate a conditional expression in the callback form
of `aggregate()`. Recursive traversals do not support aggregates, filtered or not.

The callback's types come from the query, so write the aggregate inside `aggregate()` or `having()`.
To reuse a predicate, name its argument's type:

```typescript
import type { NodeAccessor } from "@nicia-ai/typegraph/query";

const isHighRisk = (p: NodeAccessor<typeof Person>) => p.isHighRisk.eq(true);

query.aggregate({ highRisk: count("p", { where: isHighRisk }) });
```

## Grouping by Multiple Fields

Chain `groupBy()` calls for multi-column grouping:

```typescript
const breakdown = await store
  .query()
  .from("Employee", "e")
  .groupBy("e", "department")
  .groupBy("e", "level")
  .aggregate({
    department: field("e", "department"),
    level: field("e", "level"),
    count: count("e"),
    avgSalary: avg("e", "salary"),
  })
  .execute();

// Result: [
//   { department: "Engineering", level: "Senior", count: 15, avgSalary: 150000 },
//   { department: "Engineering", level: "Junior", count: 8, avgSalary: 80000 },
//   { department: "Sales", level: "Senior", count: 5, avgSalary: 120000 },
//   ...
// ]
```

## Grouping by Node

Use `groupByNode()` to group by unique nodes (by ID):

```typescript
const projectContributions = await store
  .query()
  .from("Commit", "c")
  .traverse("author", "e")
  .to("Developer", "d")
  .groupByNode("d")                        // Group by developer node
  .aggregate({
    developerId: field("d", "id"),
    developerName: field("d", "name"),
    commitCount: count("c"),
  })
  .execute();
```

## Filtering Groups with HAVING

Use `having()` to filter groups based on aggregate values (SQL's HAVING clause):

```typescript
import { count, havingGt } from "@nicia-ai/typegraph";

// Only departments with more than 5 employees
const largeDepartments = await store
  .query()
  .from("Employee", "e")
  .groupBy("e", "department")
  .having(havingGt(count("e"), 5))         // HAVING COUNT(e) > 5
  .aggregate({
    department: field("e", "department"),
    headcount: count("e"),
  })
  .execute();
```

`having()` refuses a predicate containing `$fulltext.matches()` or `.similarTo()` with
`UnsupportedPredicateError` (`details.reason` is `"having"`) when it is called: a relevance
predicate is applied only as a `whereNode()` match constraint, so search in `whereNode()` and
filter the groups by their aggregates here.

### Available HAVING Helpers

```typescript
import {
  having,
  havingGt,
  havingGte,
  havingLt,
  havingLte,
  havingEq,
} from "@nicia-ai/typegraph";

// Comparison helpers
havingGt(aggregate, value)   // >
havingGte(aggregate, value)  // >=
havingLt(aggregate, value)   // <
havingLte(aggregate, value)  // <=
havingEq(aggregate, value)   // =

// Generic comparison (for custom operators)
having(aggregate, "gt", value)
```

### Multiple HAVING Conditions

Chain multiple having conditions:

```typescript
const qualifiedDepartments = await store
  .query()
  .from("Employee", "e")
  .groupBy("e", "department")
  .having(havingGte(count("e"), 5))        // At least 5 employees
  .having(havingGte(avg("e", "salary"), 100000)) // Average salary >= 100k
  .aggregate({
    department: field("e", "department"),
    headcount: count("e"),
    avgSalary: avg("e", "salary"),
  })
  .execute();
```

## Aggregations with Traversals

Combine graph traversals with aggregations:

```typescript
const topContributors = await store
  .query()
  .from("PullRequest", "pr")
  .whereNode("pr", (pr) => pr.state.eq("merged"))
  .traverse("targetsRepo", "e1")
  .to("Repository", "repo")
  .traverse("author", "e2", { direction: "in" })
  .to("Developer", "dev")
  .groupBy("repo", "name")
  .groupBy("dev", "name")
  .aggregate({
    repository: field("repo", "name"),
    developer: field("dev", "name"),
    prCount: count("pr"),
    linesChanged: sum("pr", "linesAdded"),
  })
  .limit(50)
  .execute();
```

## Ordering Aggregated Results

Aggregate queries have their own `orderBy(key, direction?)`, called after
`.aggregate({...})`. `key` is any output name from the fields object — a
grouped field or an aggregate alias — so `limit()` finally means "top N",
not "an arbitrary N":

```typescript
const topDepartments = await store
  .query()
  .from("Employee", "e")
  .groupBy("e", "department")
  .aggregate({
    department: field("e", "department"),
    headcount: count("e"),
    totalSalary: sum("e", "salary"),
  })
  .orderBy("totalSalary", "desc")
  .limit(10)
  .execute();
```

## Real-World Example: Team Analytics

```typescript
import { count, countDistinct, sum, avg, field, havingGt } from "@nicia-ai/typegraph";

// 1. Productivity by department
const departmentMetrics = await store
  .query()
  .from("Developer", "dev")
  .traverse("authored", "e")
  .to("PullRequest", "pr")
  .whereNode("pr", (pr) => pr.state.eq("merged"))
  .groupBy("dev", "department")
  .aggregate({
    department: field("dev", "department"),
    developerCount: countDistinct("dev"),
    totalPRs: count("pr"),
    totalLinesAdded: sum("pr", "linesAdded"),
    avgLinesPerPR: avg("pr", "linesAdded"),
  })
  .execute();

// 2. Active reviewers (reviewed > 10 PRs)
const activeReviewers = await store
  .query()
  .from("Developer", "d")
  .traverse("reviewed", "r")
  .to("PullRequest", "pr")
  .groupByNode("d")
  .having(havingGt(count("pr"), 10))
  .aggregate({
    developer: field("d", "name"),
    reviewCount: count("pr"),
  })
  .orderBy("reviewCount", "desc")
  .execute();

// 3. Repository health
const repoHealth = await store
  .query()
  .from("Repository", "r")
  .traverse("contains", "e")
  .to("PullRequest", "pr")
  .groupByNode("r")
  .aggregate({
    repo: field("r", "name"),
    openPRs: count("pr"),
    avgAge: avg("pr", "daysOpen"),
  })
  .execute();
```

## Next Steps

- [Shape](/queries/shape) - Output transformation with `select()`
- [Order](/queries/order) - Ordering and limiting results
- [Traverse](/queries/traverse) - Graph traversals
