/**
 * A set update over a very large selection on the default SQLite backend is
 * one call that either succeeds or fails whole.
 *
 * Nothing between the statement and the last sidecar write may be bounded by
 * an engine's argument or string limits — spreading the returned rows into a
 * call's arguments overflows the stack well below this size — and a failure
 * after the statement must roll its rows back, so a caller that catches it
 * inside `store.transaction()` and commits keeps no version increment. The
 * failure is injected right after the statement has written every row; the
 * same update without it is the control that the call applies.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createStore, defineGraph, defineNode } from "../src";
import {
  deriveBackend,
  projectGraphBackend,
} from "../src/backend/derive-backend";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { requireDefined } from "../src/utils/presence";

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

const INJECTED = "injected failure after the statement";

describe("a set update over 135,000 rows on default SQLite", () => {
  it.for(["updateWhere", "compareAndSet"] as const)(
    "%s that fails after its statement leaves every row at its version when its failure is caught (control: without the failure it applies to every row)",
    { timeout: 600_000 },
    async (verb) => {
      const { backend } = createLocalSqliteBackend();
      try {
        let failAfterStatement = true;
        // The statement members run, then throw: the rows are written and
        // returned, and the call fails inside its unit.
        const failing = deriveBackend(projectGraphBackend(backend), {
          transaction: (run, options) =>
            backend.transaction((target) => {
              const updateNodeSet = requireDefined(target.updateNodeSet);
              const compareAndSetNode = requireDefined(
                target.compareAndSetNode,
              );
              return run(
                deriveBackend(target, {
                  updateNodeSet: async (params) => {
                    const result = await updateNodeSet(params);
                    if (failAfterStatement) throw new Error(INJECTED);
                    return result;
                  },
                  compareAndSetNode: async (params) => {
                    const result = await compareAndSetNode(params);
                    if (failAfterStatement) throw new Error(INJECTED);
                    return result;
                  },
                }),
              );
            }, options),
        });
        const store = createStore(largeSetGraph, failing);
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

        const attempt = () =>
          store.transaction(async (tx) => {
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
              return {
                failed: true as const,
                error: error instanceof Error ? error.message : String(error),
              };
            }
          });
        const versionCounts = async () => {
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
          return Object.fromEntries(versions);
        };

        const failed = await attempt();
        const afterFailure = await versionCounts();
        failAfterStatement = false;
        const applied = await attempt();
        const afterControl = await versionCounts();

        expect({ failed, afterFailure, applied, afterControl }).toEqual({
          failed: { failed: true, error: INJECTED },
          afterFailure: { 1: ROW_COUNT },
          applied: {
            failed: false,
            applied:
              verb === "updateWhere" ? { affectedCount: ROW_COUNT } : true,
          },
          afterControl:
            verb === "updateWhere" ?
              { 2: ROW_COUNT }
            : { 1: ROW_COUNT - 1, 2: 1 },
        });
      } finally {
        await backend.close();
      }
    },
  );
});
