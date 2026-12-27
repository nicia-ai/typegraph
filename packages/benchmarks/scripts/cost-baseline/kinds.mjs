/**
 * What an ad-hoc query costs before it reaches the database, against the number
 * of kinds its graph registers, on in-memory SQLite:
 *   node --expose-gc kinds.mjs <packageDirectory>
 * The query names one kind and one row, so a cost that grows with the graph is
 * the library's own. `rebuilt` builds the query anew on every call, as
 * application code does; `prepared` is the same query prepared once.
 */
import { createRequire } from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { loadPackage, median } from "./workloads.mjs";

const loaded = await loadPackage(process.argv[2]);
const { require, load, core, z } = loaded;
const Database = require("better-sqlite3");
const { drizzle } = require("drizzle-orm/better-sqlite3");
const { createSqliteBackend } = await load("./adapters/drizzle/sqlite");
let instructions = () => -1;
if (process.env.INSTRUCTIONS_ADDON !== undefined)
  instructions = createRequire(import.meta.url)(
    path.resolve(process.env.INSTRUCTIONS_ADDON),
  );

const CALLS = 1000;
for (const identity of [false, true])
  for (const kinds of [5, 50, 500]) {
    const nodes = Object.fromEntries(
      Array.from({ length: kinds }, (_, index) => {
        const name = `Kind${index}`;
        const type = core.defineNode(name, {
          schema: z.object({ name: z.string() }),
        });
        return [name, { type }];
      }),
    );
    const graph = core.defineGraph({
      id: "kinds",
      nodes,
      edges: {},
      ...(identity ? { identity: { sameIdAcrossKinds: "fold" } } : {}),
    });
    const sqlite = new Database(":memory:");
    const [store] = await core.createStoreWithSchema(
      graph,
      createSqliteBackend(drizzle(sqlite)),
    );
    const { id } = await store.nodes.Kind0.create({ name: "n" });
    const build = () =>
      store
        .query()
        .from("Kind0", "k")
        .whereNode("k", (k) => k.id.eq(id))
        .select((context) => context.k);
    const prepared = build().prepare();
    const forms = {
      rebuilt: () => build().execute(),
      prepared: () => prepared.execute({}),
      getById: () => store.nodes.Kind0.getById(id),
    };
    for (const [form, call] of Object.entries(forms)) {
      for (let index = 0; index < 2 * CALLS; index += 1) await call();
      const windows = [];
      for (let window = 0; window < 3; window += 1) {
        globalThis.gc?.();
        const instructionsBefore = instructions();
        const before = performance.now();
        for (let index = 0; index < CALLS; index += 1) await call();
        windows.push({
          microseconds: ((performance.now() - before) * 1000) / CALLS,
          kiloinstructions:
            (instructions() - instructionsBefore) / 1000 / CALLS,
        });
      }
      const of = (name) =>
        Number(median(windows.map((window) => window[name])).toFixed(1));
      console.log(
        JSON.stringify({
          part: "kinds",
          identity,
          kinds,
          form,
          microseconds: of("microseconds"),
          kiloinstructions: of("kiloinstructions"),
        }),
      );
    }
    sqlite.close();
  }
