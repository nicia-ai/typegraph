import { createHash } from "node:crypto";

import fc from "fast-check";
import { expect, it, vi } from "vitest";

import { createSqlSchema } from "../src/query/compiler/schema";
import { recordedAnchorOwner } from "../src/store/recorded-anchor-origin";

function freshNamespace(nodes: string, clock: string): string {
  return createHash("sha256")
    .update(JSON.stringify([nodes, clock]))
    .digest("hex")
    .slice(0, 32);
}

it("reuses only the physical namespace, never a previous allocation's origin", async () => {
  const digest = vi.spyOn(globalThis.crypto.subtle, "digest");
  try {
    await fc.assert(
      fc.asyncProperty(fc.nat(), fc.nat(), async (left, right) => {
        const nodes = `nodes_${left}`;
        const recordedClock = `clock_${right}`;
        const schema = createSqlSchema({ nodes, recordedClock });
        const namespace = freshNamespace(nodes, recordedClock);
        digest.mockClear();
        for (const origin of ["parent", "fork", "rotated"]) {
          expect(await recordedAnchorOwner(schema, origin)).toEqual({
            namespace,
            origin,
          });
        }
        expect(digest).toHaveBeenCalledTimes(1);
        expect(namespace).not.toBe(
          freshNamespace(nodes, `${recordedClock}_other`),
        );
      }),
      { seed: 7703, numRuns: 20 },
    );
  } finally {
    digest.mockRestore();
  }
});

it("retries a failed namespace derivation on the same table set", async () => {
  const schema = createSqlSchema();
  const error = new Error("digest unavailable");
  const digest = vi
    .spyOn(globalThis.crypto.subtle, "digest")
    .mockRejectedValueOnce(error);
  try {
    await expect(recordedAnchorOwner(schema, "first")).rejects.toBe(error);
    expect(await recordedAnchorOwner(schema, "second")).toEqual({
      origin: "second",
      namespace: freshNamespace(
        schema.tables.nodes,
        schema.tables.recordedClock,
      ),
    });
    expect(digest).toHaveBeenCalledTimes(2);
  } finally {
    digest.mockRestore();
  }
});

it("derives the same namespace when another copy owns the schema", async () => {
  const schema = createSqlSchema({
    nodes: "foreign_nodes",
    recordedClock: "foreign_clock",
  });
  // The proxy exposes the same frozen fields without the local private slot.
  const foreign = new Proxy(schema, {});
  await expect(recordedAnchorOwner(foreign, "other")).resolves.toEqual({
    origin: "other",
    namespace: freshNamespace("foreign_nodes", "foreign_clock"),
  });
  expect(Object.isFrozen(schema)).toBe(true);
});
