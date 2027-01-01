---
title: Audit Trail
description: Complete change tracking with user attribution and diff generation
---

This example shows how to build a comprehensive audit system that:

- **Tracks all changes** using TypeGraph's temporal model
- **Attributes changes** to users and sessions
- **Generates diffs** between versions
- **Supports compliance queries** (who changed what, when)
- **Exports audit logs** for external systems

## How TypeGraph Enables Auditing

TypeGraph's temporal model provides built-in auditing capabilities:

1. **Recorded time** - On a store opened with `history: true`, every committed write is recorded, and
   `asOfRecorded` reads the graph as it stood at an earlier recorded instant
2. **Valid time** - `asOf` and `includeEnded` filter rows by their validity window
   (`validFrom` / `validTo`). An update rewrites a row in place, so these read only its current
   properties, not earlier versions
3. **Metadata fields** - `createdAt`, `updatedAt`, `version` are tracked automatically

This example extends the built-in capabilities with:

- User attribution (who made the change)
- Change descriptions (why the change was made)
- Structured diffs (what exactly changed)

## Schema Definition

```typescript
import { z } from "zod";
import {
  type Node,
  type NodeId,
  type TransactionContext,
  defineNode,
  defineEdge,
  defineGraph,
  searchable,
} from "@nicia-ai/typegraph";

// Audited entity (example: Settings)
const Setting = defineNode("Setting", {
  schema: z.object({
    key: z.string(),
    value: z.string(),
    category: z.string(),
    description: z.string().optional(),
  }),
});

// Audit queries frequently include free-text predicates: "find all
// changes mentioning GDPR" or "find changes where the reason contains
// 'security patch'". Marking `reason` as `searchable()` enables BM25
// ranked fulltext over that column without an external search service.

// Users making changes
const User = defineNode("User", {
  schema: z.object({
    email: z.string().email(),
    name: z.string(),
    role: z.enum(["admin", "editor", "viewer"]),
  }),
});

// Explicit audit log entries (for cross-cutting concerns)
const AuditEntry = defineNode("AuditEntry", {
  schema: z.object({
    entityType: z.string(),
    entityId: z.string(),
    action: z.enum(["create", "update", "delete", "restore"]),
    timestamp: z.string().datetime(),
    changes: z.record(z.string(), z.object({
      before: z.unknown().optional(),
      after: z.unknown().optional(),
    })).optional(),
    reason: searchable({ language: "english" }).optional(),
    ipAddress: z.string().optional(),
    userAgent: z.string().optional(),
  }),
});

// Sessions for grouping changes
const Session = defineNode("Session", {
  schema: z.object({
    startedAt: z.string().datetime(),
    endedAt: z.string().datetime().optional(),
    ipAddress: z.string().optional(),
    userAgent: z.string().optional(),
  }),
});

// Edges
const performedBy = defineEdge("performedBy");
const inSession = defineEdge("inSession");
const hasSession = defineEdge("hasSession");

const graph = defineGraph({
  id: "audit_trail",
  nodes: {
    Setting: {
      type: Setting,
      unique: [
        {
          name: "setting_key",
          fields: ["key"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
    User: {
      type: User,
      unique: [
        {
          name: "user_email",
          fields: ["email"],
          scope: "kind",
          collation: "caseInsensitive",
        },
      ],
    },
    AuditEntry: { type: AuditEntry },
    Session: { type: Session },
  },
  edges: {
    performedBy: { type: performedBy, from: [AuditEntry], to: [User] },
    inSession: { type: inSession, from: [AuditEntry], to: [Session] },
    hasSession: { type: hasSession, from: [User], to: [Session] },
  },
});
```

## Audit Context

Create a context object to track the current user and session:

```typescript
interface AuditContext {
  userId: NodeId<typeof User>;
  sessionId?: NodeId<typeof Session>;
  ipAddress?: string;
  userAgent?: string;
  reason?: string;
}

// Thread-local storage for audit context (Node.js)
import { AsyncLocalStorage } from "async_hooks";

const auditContext = new AsyncLocalStorage<AuditContext>();

function withAuditContext<T>(context: AuditContext, fn: () => Promise<T>): Promise<T> {
  return auditContext.run(context, fn);
}

function getAuditContext(): AuditContext | undefined {
  return auditContext.getStore();
}
```

## Audited Operations

### Create with Audit

```typescript
async function createSetting(
  key: string,
  value: string,
  category: string
): Promise<Node<typeof Setting>> {
  const ctx = getAuditContext();
  if (!ctx) throw new Error("Audit context required");

  return store.transaction(async (tx) => {
    // Create the setting
    const setting = await tx.nodes.Setting.create({
      key,
      value,
      category,
    });

    // Create audit entry
    await createAuditEntry(tx, {
      entityType: "Setting",
      entityId: setting.id,
      action: "create",
      changes: {
        key: { after: key },
        value: { after: value },
        category: { after: category },
      },
    });

    return setting;
  });
}
```

### Update with Audit

```typescript
async function updateSetting(
  id: NodeId<typeof Setting>,
  updates: Partial<{ value: string; description: string }>
): Promise<Node<typeof Setting>> {
  const ctx = getAuditContext();
  if (!ctx) throw new Error("Audit context required");

  return store.transaction(async (tx) => {
    // Get current state
    const current = await tx.nodes.Setting.getById(id);
    if (!current) throw new Error(`Setting not found: ${id}`);

    // Calculate changes
    const changes: Record<string, { before: unknown; after: unknown }> = {};
    for (const [key, newValue] of Object.entries(updates)) {
      const oldValue = current[key as keyof typeof current];
      if (oldValue !== newValue) {
        changes[key] = { before: oldValue, after: newValue };
      }
    }

    // Skip if no actual changes
    if (Object.keys(changes).length === 0) {
      return current;
    }

    // Update the setting
    const updated = await tx.nodes.Setting.update(id, updates);

    // Create audit entry
    await createAuditEntry(tx, {
      entityType: "Setting",
      entityId: id,
      action: "update",
      changes,
    });

    return updated;
  });
}
```

### Delete with Audit

```typescript
async function deleteSetting(id: NodeId<typeof Setting>): Promise<void> {
  const ctx = getAuditContext();
  if (!ctx) throw new Error("Audit context required");

  await store.transaction(async (tx) => {
    // Get current state for audit
    const current = await tx.nodes.Setting.getById(id);
    if (!current) throw new Error(`Setting not found: ${id}`);

    // Delete (soft delete)
    await tx.nodes.Setting.delete(id);

    // Create audit entry
    await createAuditEntry(tx, {
      entityType: "Setting",
      entityId: id,
      action: "delete",
      changes: {
        key: { before: current.key },
        value: { before: current.value },
        category: { before: current.category },
      },
    });
  });
}
```

The audit entry copies the setting's values into `changes`. Deleting the setting, soft or hard,
does not remove those copies, and the logs [exported](#export-audit-logs) to another system are
outside the store. `store.erase()` does not find them either: it removes the nodes you name, and an
audit entry is a node of its own. See [Deleting is not erasure](/limitations#deleting-is-not-erasure).

### Create Audit Entry

```typescript
interface AuditEntryInput {
  entityType: string;
  entityId: string;
  action: "create" | "update" | "delete" | "restore";
  changes?: Record<string, { before?: unknown; after?: unknown }>;
}

async function createAuditEntry(
  tx: TransactionContext<typeof graph>,
  input: AuditEntryInput
): Promise<Node<typeof AuditEntry>> {
  const ctx = getAuditContext()!;

  const entry = await tx.nodes.AuditEntry.create({
    entityType: input.entityType,
    entityId: input.entityId,
    action: input.action,
    timestamp: new Date().toISOString(),
    changes: input.changes,
    reason: ctx.reason,
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });

  // Link to user
  const user = await tx.nodes.User.getById(ctx.userId);
  if (!user) throw new Error(`User not found: ${ctx.userId}`);
  await tx.edges.performedBy.create(entry, user, {});

  // Link to session if present
  if (ctx.sessionId) {
    const session = await tx.nodes.Session.getById(ctx.sessionId);
    if (!session) throw new Error(`Session not found: ${ctx.sessionId}`);
    await tx.edges.inSession.create(entry, session, {});
  }

  return entry;
}
```

## Querying Audit History

### Get Entity History

```typescript
interface HistoryEntry {
  version: number;
  timestamp: string;
  action: string;
  changes?: Record<string, { before?: unknown; after?: unknown }>;
  user: { name: string; email: string };
  reason?: string;
}

async function getEntityHistory(
  entityType: string,
  entityId: string
): Promise<readonly HistoryEntry[]> {
  return store
    .query()
    .from("AuditEntry", "a")
    .whereNode("a", (a) =>
      a.entityType.eq(entityType).and(a.entityId.eq(entityId))
    )
    .traverse("performedBy", "e")
    .to("User", "u")
    .orderBy((ctx) => ctx.a.timestamp, "desc")
    .select((ctx) => ({
      version: ctx.a.meta.version,
      timestamp: ctx.a.timestamp,
      action: ctx.a.action,
      changes: ctx.a.changes,
      user: {
        name: ctx.u.name,
        email: ctx.u.email,
      },
      reason: ctx.a.reason,
    }))
    .execute();
}
```

### Get User Activity

```typescript
interface UserActivity {
  timestamp: string;
  entityType: string;
  entityId: string;
  action: string;
}

async function getUserActivity(
  userId: string,
  options: { since?: Date; limit?: number } = {}
): Promise<readonly UserActivity[]> {
  const { since, limit = 100 } = options;

  let query = store
    .query()
    .from("User", "u")
    .whereNode("u", (u) => u.id.eq(userId))
    .traverse("performedBy", "e", { direction: "in" })
    .to("AuditEntry", "a");

  if (since) {
    query = query.whereNode("a", (a) => a.timestamp.gte(since.toISOString()));
  }

  return query
    .orderBy((ctx) => ctx.a.timestamp, "desc")
    .limit(limit)
    .select((ctx) => ({
      timestamp: ctx.a.timestamp,
      entityType: ctx.a.entityType,
      entityId: ctx.a.entityId,
      action: ctx.a.action,
    }))
    .execute();
}
```

### Changes in Time Range

```typescript
interface ChangeReport {
  entityType: string;
  entityId: string;
  changeCount: number;
  users: string[];
  lastChange: string;
}

async function getChangesInRange(
  startDate: Date,
  endDate: Date
): Promise<readonly ChangeReport[]> {
  const entries = await store
    .query()
    .from("AuditEntry", "a")
    .whereNode("a", (a) =>
      a.timestamp.gte(startDate.toISOString()).and(
        a.timestamp.lte(endDate.toISOString())
      )
    )
    .traverse("performedBy", "e")
    .to("User", "u")
    .select((ctx) => ({
      entityType: ctx.a.entityType,
      entityId: ctx.a.entityId,
      timestamp: ctx.a.timestamp,
      userName: ctx.u.name,
    }))
    .execute();

  // Group by entity
  const grouped = new Map<string, ChangeReport>();

  for (const entry of entries) {
    const key = `${entry.entityType}:${entry.entityId}`;
    const existing = grouped.get(key);

    if (existing) {
      existing.changeCount++;
      if (!existing.users.includes(entry.userName)) {
        existing.users.push(entry.userName);
      }
      if (entry.timestamp > existing.lastChange) {
        existing.lastChange = entry.timestamp;
      }
    } else {
      grouped.set(key, {
        entityType: entry.entityType,
        entityId: entry.entityId,
        changeCount: 1,
        users: [entry.userName],
        lastChange: entry.timestamp,
      });
    }
  }

  return Array.from(grouped.values());
}
```

## Using TypeGraph's Built-in Temporal Features

A setting has one stored row: `update` rewrites it in place and raises `meta.version`, so neither
`asOf` nor `includeEnded` returns an earlier version. The audit entries above are this example's
version history (see [Get Entity History](#get-entity-history)). To reconstruct a setting's complete
state at an earlier time as well, open the store with `history: true`
(`createStoreWithSchema(graph, backend, { history: true })`) and read it at a
[recorded instant](/queries/temporal#reading-at-a-recorded-instant).

### View Entity at Point in Time

```typescript
async function getSettingAsOf(
  id: NodeId<typeof Setting>,
  timestamp: Date
): Promise<Node<typeof Setting> | undefined> {
  const anchor = await store.resolveRecordedInstant(timestamp.toISOString());
  // undefined: nothing was recorded at or before that time.
  if (anchor === undefined) return undefined;
  return store.asOfRecorded(anchor).nodes.Setting.getById(id);
}
```

### Compare Versions

```typescript
interface VersionDiff {
  field: string;
  before: unknown;
  after: unknown;
}

async function compareVersions(
  id: NodeId<typeof Setting>,
  before: Date,
  after: Date
): Promise<readonly VersionDiff[]> {
  const [earlier, later] = await Promise.all([
    getSettingAsOf(id, before),
    getSettingAsOf(id, after),
  ]);

  if (earlier === undefined || later === undefined) {
    throw new Error("Setting not recorded at both times");
  }

  const diffs: VersionDiff[] = [];
  for (const field of ["key", "value", "category", "description"] as const) {
    if (earlier[field] !== later[field]) {
      diffs.push({ field, before: earlier[field], after: later[field] });
    }
  }

  return diffs;
}
```

## Session Management

### Start Session

```typescript
async function startSession(
  userId: NodeId<typeof User>,
  metadata: { ipAddress?: string; userAgent?: string }
): Promise<Node<typeof Session>> {
  return store.transaction(async (tx) => {
    const session = await tx.nodes.Session.create({
      startedAt: new Date().toISOString(),
      ipAddress: metadata.ipAddress,
      userAgent: metadata.userAgent,
    });

    const user = await tx.nodes.User.getById(userId);
    if (!user) throw new Error(`User not found: ${userId}`);
    await tx.edges.hasSession.create(user, session, {});

    return session;
  });
}
```

### End Session

```typescript
async function endSession(sessionId: NodeId<typeof Session>): Promise<void> {
  await store.nodes.Session.update(sessionId, {
    endedAt: new Date().toISOString(),
  });
}
```

### Get Session Activity

```typescript
async function getSessionActivity(
  sessionId: string
): Promise<ReadonlyArray<{ timestamp: string; action: string; entityType: string }>> {
  return store
    .query()
    .from("Session", "s")
    .whereNode("s", (s) => s.id.eq(sessionId))
    .traverse("inSession", "e", { direction: "in" })
    .to("AuditEntry", "a")
    .orderBy((ctx) => ctx.a.timestamp, "asc")
    .select((ctx) => ({
      timestamp: ctx.a.timestamp,
      action: ctx.a.action,
      entityType: ctx.a.entityType,
    }))
    .execute();
}
```

## Compliance Queries

### Who Changed This?

```typescript
async function whoChanged(
  entityType: string,
  entityId: string,
  field: string
): Promise<Array<{ user: string; timestamp: string; before: unknown; after: unknown }>> {
  const entries = await store
    .query()
    .from("AuditEntry", "a")
    .whereNode("a", (a) =>
      a.entityType.eq(entityType).and(a.entityId.eq(entityId))
    )
    .traverse("performedBy", "e")
    .to("User", "u")
    .orderBy((ctx) => ctx.a.timestamp, "desc")
    .select((ctx) => ({
      changes: ctx.a.changes,
      user: ctx.u.name,
      timestamp: ctx.a.timestamp,
    }))
    .execute();

  return entries
    .filter((e) => e.changes && field in e.changes)
    .map((e) => ({
      user: e.user,
      timestamp: e.timestamp,
      before: e.changes![field].before,
      after: e.changes![field].after,
    }));
}
```

### When Was This Value Set?

```typescript
async function whenWasValueSet(
  entityType: string,
  entityId: string,
  field: string,
  value: unknown
): Promise<{ timestamp: string; user: string } | undefined> {
  const entries = await store
    .query()
    .from("AuditEntry", "a")
    .whereNode("a", (a) =>
      a.entityType.eq(entityType).and(a.entityId.eq(entityId))
    )
    .traverse("performedBy", "e")
    .to("User", "u")
    .orderBy((ctx) => ctx.a.timestamp, "asc")
    .select((ctx) => ({
      changes: ctx.a.changes,
      user: ctx.u.name,
      timestamp: ctx.a.timestamp,
    }))
    .execute();

  const entry = entries.find(
    (e) => e.changes && field in e.changes && e.changes[field].after === value
  );

  return entry ? { timestamp: entry.timestamp, user: entry.user } : undefined;
}
```

### Search Audit Trail by Reason

Compliance questions rarely come with exact match criteria — "find
everything related to the data-retention incident in Q3" is more
common than "find entries with reason = 'X'". Fulltext over the
`reason` field gives reviewers a BM25-ranked list instead of a brittle
substring match:

```typescript
async function searchAuditByReason(
  query: string,
  options: { since?: Date; limit?: number } = {},
) {
  const { since, limit = 25 } = options;

  const hits = await store.search.fulltext("AuditEntry", {
    query,
    limit: since ? limit * 4 : limit,
    includeSnippets: true,
  });

  if (since === undefined) {
    return hits.map((hit) => ({
      entry: hit.node,
      score: hit.score,
      snippet: hit.snippet,
    }));
  }

  const cutoff = since.toISOString();
  return hits
    .filter((hit) => hit.node.timestamp >= cutoff)
    .slice(0, limit)
    .map((hit) => ({
      entry: hit.node,
      score: hit.score,
      snippet: hit.snippet,
    }));
}
```

For stricter date-range composition (the fulltext candidate pool is
bounded by the `limit` above), use the query-builder path:

```typescript
async function searchAuditInRange(
  query: string,
  startDate: Date,
  endDate: Date,
  limit = 25,
) {
  return store
    .query()
    .from("AuditEntry", "a")
    .whereNode("a", (a) =>
      a.$fulltext
        .matches(query, limit * 2)
        .and(a.timestamp.gte(startDate.toISOString()))
        .and(a.timestamp.lte(endDate.toISOString())),
    )
    .select((ctx) => ctx.a)
    .execute();
}
```

## Export Audit Logs

### Stream to External System

```typescript
type AuditEntryProps = Node<typeof AuditEntry>;

async function* exportAuditLogs(
  since: Date,
  batchSize = 1000
): AsyncGenerator<AuditEntryProps[]> {
  const stream = store
    .query()
    .from("AuditEntry", "a")
    .whereNode("a", (a) => a.timestamp.gte(since.toISOString()))
    .traverse("performedBy", "e")
    .to("User", "u")
    .orderBy((ctx) => ctx.a.timestamp, "asc")
    .select((ctx) => ({
      ...ctx.a,
      performedBy: ctx.u.email,
    }))
    .stream({ batchSize });

  let batch: AuditEntryProps[] = [];

  for await (const entry of stream) {
    batch.push(entry);

    if (batch.length >= batchSize) {
      yield batch;
      batch = [];
    }
  }

  if (batch.length > 0) {
    yield batch;
  }
}

// Usage
async function syncToExternalAuditSystem(since: Date): Promise<void> {
  for await (const batch of exportAuditLogs(since)) {
    await externalAuditApi.ingestBatch(batch);
  }
}
```

## Next Steps

- [Document Management](/examples/document-management) - CMS with semantic search
- [Product Catalog](/examples/product-catalog) - Categories, variants, inventory
- [Workflow Engine](/examples/workflow-engine) - State machines with approvals
