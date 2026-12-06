import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [root, row, history, countArgument] = process.argv.slice(2);
const count = Number(countArgument);
if (
  !root ||
  !["claim", "node-create", "node-update"].includes(row) ||
  !["0", "1"].includes(history) ||
  ![0, 500].includes(count)
)
  throw new Error("Invalid instruction workload arguments");
const packageRoot = path.join(root, "packages/typegraph");
const manifest = JSON.parse(
  readFileSync(path.join(packageRoot, "package.json"), "utf8"),
);
function entry(subpath) {
  const exported = manifest.exports[subpath];
  return pathToFileURL(path.join(packageRoot, exported.import)).href;
}
const library = await import(entry("."));
const local = await import(entry("./sqlite/local"));
const { z } = await import(
  pathToFileURL(path.join(packageRoot, "node_modules/zod/index.js")).href
);
const person = library.defineNode("ClaimPerfPerson", {
  schema: z.object({ name: z.string() }),
});
const knows = library.defineEdge("claimPerfKnows");
const graph = library.defineGraph({
  id: "b1a_claim_perf",
  nodes: { ClaimPerfPerson: { type: person } },
  edges: {
    claimPerfKnows: {
      type: knows,
      from: [person],
      to: [person],
      cardinality: "one",
    },
  },
});
const ids = Array.from({ length: 502 }, (_, index) => `x-n${index}`);
for (let batch = 0; batch < 7; batch++) {
  const store = await local.createLocalSqliteStore(
    graph,
    history === "1" ? { store: { history: true } } : {},
  );
  await store.nodes.ClaimPerfPerson.bulkInsert(
    ids.map((id) => ({ id, props: { name: id } })),
  );
  for (let index = 0; index < count; index++) {
    if (row === "claim")
      await store.edges.claimPerfKnows.create(
        { kind: "ClaimPerfPerson", id: ids[index] },
        { kind: "ClaimPerfPerson", id: ids[index + 1] },
        {},
      );
    else if (row === "node-create")
      await store.nodes.ClaimPerfPerson.create({ name: `c${batch}-${index}` });
    else
      await store.nodes.ClaimPerfPerson.update(ids[index], {
        name: `u${batch}-${index}`,
      });
  }
  await store.close?.();
}
