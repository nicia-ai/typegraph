/**
 * A set update over a very large selection on the default SQLite backend is
 * one call that either succeeds or fails whole.
 *
 * Nothing between the statement and the last sidecar write may be bounded by
 * an engine's argument or string limits — spreading the returned rows into a
 * call's arguments overflows the stack well below this size — and a failure
 * anywhere after the statement must roll its rows back, so a caller that
 * catches it inside `store.transaction()` and commits keeps no version
 * increment.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createStore, defineGraph, defineNode } from "../src";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";

const ROW_COUNT = 135_000;
const INSERT_CHUNK = 15_000;

const LargeSetItem = defineNode("LargeSetItem", {
  schema: z.object({ position: z.number(), tag: z.string() }),
});

const largeSetGraph = defineGraph({
  id: "set_update_large_set",
  nodes: { LargeSetItem: { type: LargeSetItem } },
  edges: {},
});

describe("a set update over 135,000 rows on default SQLite", () => {
  it.for(["updateWhere", "compareAndSet"] as const)(
    "%s either applies to every row or leaves every row at its version when its failure is caught",
    { timeout: 600_000 },
    async (verb) => {
      const { backend } = createLocalSqliteBackend();
      try {
        const store = createStore(largeSetGraph, backend);
        const items = Array.from({ length: ROW_COUNT }, (_, position) => ({
          props: { position, tag: "before" },
        }));
        for (let start = 0; start < items.length; start += INSERT_CHUNK) {
          await store.nodes.LargeSetItem.bulkInsert(
            items.slice(start, start + INSERT_CHUNK),
          );
        }
        // compareAndSet selects by id: one id of the set stands for the
        // whole-call contract there, and every other row must stay put.
        const first = await store.nodes.LargeSetItem.find({
          where: (item) => item.position.eq(0),
        });
        const target = verb === "compareAndSet" ? first[0] : undefined;

        const outcome = await store.transaction(async (tx) => {
          try {
            const applied =
              target === undefined ?
                await tx.nodes.LargeSetItem.updateWhere({
                  patch: { tag: "after" },
                  where: (item) => item.tag.eq("before"),
                })
              : await tx.nodes.LargeSetItem.compareAndSet(target.id, {
                  expected: { tag: "before" },
                  patch: { tag: "after" },
                });
            return { failed: false as const, applied };
          } catch (error) {
            return { failed: true as const, error: String(error) };
          }
        });

        const versions = new Map<number, number>();
        for (const tag of ["before", "after"]) {
          const rows = await store.nodes.LargeSetItem.find({
            where: (item) => item.tag.eq(tag),
          });
          for (const row of rows) {
            versions.set(
              row.meta.version,
              (versions.get(row.meta.version) ?? 0) + 1,
            );
          }
        }
        const expectedWritten = verb === "updateWhere" ? ROW_COUNT : 1;
        expect({
          failed: outcome.failed,
          versions: Object.fromEntries(versions),
        }).toEqual(
          outcome.failed ?
            { failed: true, versions: { 1: ROW_COUNT } }
          : {
              failed: false,
              versions:
                expectedWritten === ROW_COUNT ?
                  { 2: ROW_COUNT }
                : { 1: ROW_COUNT - 1, 2: 1 },
            },
        );
        // On this backend nothing bounds the set but memory: the call applies.
        expect(outcome).toEqual({
          failed: false,
          applied: verb === "updateWhere" ? { affectedCount: ROW_COUNT } : true,
        });
      } finally {
        await backend.close();
      }
    },
  );
});
