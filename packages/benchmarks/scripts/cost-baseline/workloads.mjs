/**
 * The operations the baseline measures, each spelled once per layer:
 *
 * - `native`: the least SQL that produces the operation's result on TypeGraph's
 *   own tables. It checks nothing, so it is the database's floor, not a target.
 * - `backend`: the `GraphBackend` call the Store builds on.
 * - `store`: the public API. Run with history it is the fifth layer.
 *
 * The remaining layer, `equivalent`, has no spelling here. It replays what the
 * Store sent (see the runners), so it cannot drift from the Store.
 */
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const GRAPH_ID = "cost";
/** Rows present before the first operation, besides those an operation consumes. */
export const STANDING_USERS = 200;
export const ENDPOINT_EDGES = 10;
const EDGE_READERS = 20;

export async function loadPackage(directory) {
  const require = createRequire(path.resolve(directory, "package.json"));
  const manifest = require("./package.json");
  const load = (entry) =>
    import(
      pathToFileURL(path.resolve(directory, manifest.exports[entry].import))
        .href
    );
  return { require, load, core: await load("."), z: require("zod").z };
}

export function defineCostGraph({ core, z }) {
  const User = core.defineNode("User", {
    schema: z.object({ name: z.string(), city: z.string(), bio: z.string() }),
  });
  const Mail = core.defineNode("Mail", {
    schema: z.object({ email: z.string(), bio: z.string() }),
  });
  const follows = core.defineEdge("follows", {
    schema: z.object({ note: z.string() }),
  });
  return core.defineGraph({
    id: GRAPH_ID,
    nodes: {
      User: { type: User },
      Mail: {
        type: Mail,
        unique: [
          {
            name: "email",
            fields: ["email"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
    },
    edges: { follows: { type: follows, from: [User], to: [User] } },
  });
}

/** The document of a node, `bytes` long as JSON. */
export function userProps(bytes, city = "NY") {
  const empty = JSON.stringify({ name: "n", city, bio: "" }).length;
  return { name: "n", city, bio: "x".repeat(Math.max(0, bytes - empty)) };
}
const mailProps = (bytes, serial) => ({
  email: `e${serial}@example.com`,
  bio: "x".repeat(Math.max(0, bytes - 40)),
});
const standing = (index) => `u${index % STANDING_USERS}`;
const reader = (index) => `u${index % EDGE_READERS}`;
const victim = (index) => `victim${index}`;
const edgeVictim = (index) => `edge${index}`;
const user = (id) => ({ kind: "User", id });
const now = () => new Date().toISOString();

/** Seeds what every layer starts from. `consumed` rows are there to delete. */
export async function seed(store, { bytes, consumed, workload }) {
  const chunked = async (count, write) => {
    for (let start = 0; start < count; start += 100)
      await write(
        Array.from(
          { length: Math.min(100, count - start) },
          (_, offset) => start + offset,
        ),
      );
  };
  const props = userProps(bytes);
  await chunked(STANDING_USERS, (indexes) =>
    store.nodes.User.bulkCreate(
      indexes.map((index) => ({ id: standing(index), props })),
    ),
  );
  await chunked(EDGE_READERS * ENDPOINT_EDGES, (indexes) =>
    store.edges.follows.bulkCreate(
      indexes.map((index) => ({
        from: user(reader(index)),
        to: user(standing(EDGE_READERS + index)),
        props: { note: "n" },
      })),
    ),
  );
  if (workload === "node-delete")
    await chunked(consumed, (indexes) =>
      store.nodes.User.bulkCreate(
        indexes.map((index) => ({ id: victim(index), props })),
      ),
    );
  if (workload === "edge-delete")
    await chunked(consumed, (indexes) =>
      store.edges.follows.bulkCreate(
        indexes.map((index) => ({
          id: edgeVictim(index),
          from: user(standing(index)),
          to: user(standing(index * 7 + 1)),
          props: { note: "n" },
        })),
      ),
    );
}

const graphId = GRAPH_ID;
const nodeParams = (id, props) => ({ graphId, kind: "User", id, props });
const batch = (size) => ({
  rows: size,
  store: ({ store, bytes }) =>
    store.nodes.User.bulkCreate(
      Array.from({ length: size }, () => ({ props: userProps(bytes) })),
    ),
  backend: ({ backend, bytes, id }) =>
    backend.insertNodesBatchReturning(
      Array.from({ length: size }, () => nodeParams(id(), userProps(bytes))),
    ),
  native: ({ sql, bytes, id }) =>
    sql.insertNodes(
      Array.from({ length: size }, () => id()),
      JSON.stringify(userProps(bytes)),
      now(),
    ),
});
const transaction = (writes) => ({
  rows: writes,
  store: ({ store, bytes }) =>
    store.transaction(async (tx) => {
      for (let write = 0; write < writes; write += 1)
        await tx.nodes.User.create(userProps(bytes));
    }),
  backend: ({ backend, bytes, id }) =>
    backend.transaction(async (tx) => {
      for (let write = 0; write < writes; write += 1)
        await tx.insertNode(nodeParams(id(), userProps(bytes)));
    }),
  native: ({ sql, bytes, id }) =>
    sql.transaction(async () => {
      for (let write = 0; write < writes; write += 1)
        await sql.insertNode(
          "User",
          id(),
          JSON.stringify(userProps(bytes)),
          now(),
        );
    }),
});

export const WORKLOADS = {
  "node-create": {
    store: ({ store, bytes }) => store.nodes.User.create(userProps(bytes)),
    backend: ({ backend, bytes, id }) =>
      backend.insertNode(nodeParams(id(), userProps(bytes))),
    native: ({ sql, bytes, id }) =>
      sql.insertNode("User", id(), JSON.stringify(userProps(bytes)), now()),
  },
  "unique-create": {
    store: ({ store, bytes }, index) =>
      store.nodes.Mail.create(mailProps(bytes, index)),
    native: ({ sql, bytes, id }, index) => {
      const props = mailProps(bytes, index);
      return sql.insertClaimedNode(
        "Mail",
        id(),
        JSON.stringify(props),
        now(),
        props.email,
      );
    },
  },
  "node-update": {
    store: ({ store }, index) =>
      store.nodes.User.update(standing(index), { city: `c${index}` }),
    backend: ({ backend, bytes }, index) =>
      backend.updateNode({
        ...nodeParams(standing(index), userProps(bytes, `c${index}`)),
        incrementVersion: true,
      }),
    native: ({ sql, bytes }, index) =>
      sql.updateNode(
        standing(index),
        JSON.stringify(userProps(bytes, `c${index}`)),
        now(),
      ),
  },
  "node-cas": {
    // Each row's city alternates, so every predicate matches.
    store: ({ store }, index) => {
      const round = Math.floor(index / STANDING_USERS);
      return store.nodes.User.compareAndSet(standing(index), {
        expected: { city: round === 0 ? "NY" : `r${round - 1}` },
        patch: { city: `r${round}` },
      });
    },
    native: ({ sql }, index) => {
      const round = Math.floor(index / STANDING_USERS);
      return sql.compareAndSet(
        standing(index),
        round === 0 ? "NY" : `r${round - 1}`,
        `r${round}`,
        now(),
      );
    },
  },
  "node-delete": {
    consumes: true,
    store: ({ store }, index) => store.nodes.User.delete(victim(index)),
    backend: ({ backend }, index) =>
      backend.deleteNode({ graphId, kind: "User", id: victim(index) }),
    native: ({ sql }, index) => sql.deleteNode(victim(index), now()),
  },
  "edge-create": {
    store: ({ store }, index) =>
      store.edges.follows.create(
        user(standing(index)),
        user(standing(index * 7 + 1)),
        { note: "n" },
      ),
    backend: ({ backend, id }, index) =>
      backend.insertEdge({
        graphId,
        id: id(),
        kind: "follows",
        fromKind: "User",
        fromId: standing(index),
        toKind: "User",
        toId: standing(index * 7 + 1),
        props: { note: "n" },
      }),
    native: ({ sql, id }, index) =>
      sql.insertEdge(
        id(),
        standing(index),
        standing(index * 7 + 1),
        '{"note":"n"}',
        now(),
      ),
  },
  "edge-delete": {
    consumes: true,
    store: ({ store }, index) => store.edges.follows.delete(edgeVictim(index)),
    backend: ({ backend }, index) =>
      backend.deleteEdge({ graphId, id: edgeVictim(index) }),
    native: ({ sql }, index) => sql.deleteEdge(edgeVictim(index), now()),
  },
  "point-read": {
    reads: true,
    store: ({ store }, index) => store.nodes.User.getById(standing(index)),
    backend: ({ backend }, index) =>
      backend.getNode(graphId, "User", standing(index)),
    native: ({ sql }, index) => sql.getNode(standing(index)),
  },
  "endpoint-read": {
    reads: true,
    store: ({ store }, index) =>
      store.edges.follows.findFrom(user(reader(index))),
    backend: ({ backend }, index) =>
      backend.findEdgesByKind({
        graphId,
        kind: "follows",
        fromKind: "User",
        fromId: reader(index),
      }),
    native: ({ sql }, index) => sql.edgesFrom(reader(index)),
  },
  "tx-empty": transaction(0),
  "tx-create-1": transaction(1),
  "tx-create-10": transaction(10),
  "batch-1": batch(1),
  "batch-10": batch(10),
  "batch-100": batch(100),
  "batch-1000": batch(1000),
};

export const LAYERS = [
  "native",
  "equivalent",
  "backend",
  "store",
  "history-equivalent",
  "history",
];

/** Whether a layer has anything to run for a workload. */
export function hasLayer(workload, layer) {
  if (layer === "history" || layer === "history-equivalent")
    return WORKLOADS[workload].reads !== true;
  if (layer === "equivalent") return true;
  return WORKLOADS[workload][layer] !== undefined;
}

export function createIds(prefix) {
  let serial = 0;
  return () => `${prefix}-${String((serial += 1)).padStart(12, "0")}`;
}

export const median = (values) => {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = (sorted.length - 1) / 2;
  return (sorted[Math.floor(middle)] + sorted[Math.ceil(middle)]) / 2;
};
export const quantile = (sorted, fraction) =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
