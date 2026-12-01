/**
 * DOCUMENTED LIMIT, pinned as today's behaviour: installing a graph's first
 * schema over rows raw Stores wrote is an offline step (limitations page,
 * "Installing the first schema over raw writes is offline").
 *
 * A raw Store takes no schema fence, so the first schema commit neither waits
 * for a raw write in progress nor checks the rows raw Stores already wrote
 * against the unique constraints it declares. These cases record what that
 * means for a raw Store enforcing a `"binary"` constraint and a first schema
 * declaring it `"caseInsensitive"`: `BOB` stays keyed as written and the
 * managed Store accepts `bob`. A change that makes the first commit check
 * existing rows, or wait for raw writers, fails these cases; flip them to the
 * refusal and update the limitations page in the same change.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  createStore,
  defineGraph,
  defineNode,
  UniquenessError,
} from "../../../src";
import {
  createGate,
  raceTimeout,
  TIMEOUT_SENTINEL,
} from "../../concurrency-utils";
import { type IntegrationTestContext } from "./test-context";

const Holder = defineNode("FirstSchemaHolder", {
  schema: z.object({ name: z.string() }),
});

function holderGraph(id: string, collation: "binary" | "caseInsensitive") {
  return defineGraph({
    id,
    nodes: {
      FirstSchemaHolder: {
        type: Holder,
        unique: [
          {
            name: "first_schema_name",
            fields: ["name"],
            scope: "kind",
            collation,
          },
        ],
      },
    },
    edges: {},
  });
}

export function registerFirstSchemaInstallIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("first schema installation over raw writes (documented limit)", () => {
    it("does not check rows a raw Store wrote against the constraint the first schema declares", async () => {
      const id = "first_schema_install_sequential";
      const backend = context.getBackend();
      const raw = createStore(holderGraph(id, "binary"), backend);
      await raw.nodes.FirstSchemaHolder.create({ name: "BOB" });

      const [managed] = await createAdapterStoreWithSchema(
        holderGraph(id, "caseInsensitive"),
        backend,
      );
      // The documented limit: a later commit would refuse this collation
      // change on a populated kind; the first one has nothing to compare.
      await managed.nodes.FirstSchemaHolder.create({ name: "bob" });
      expect(await managed.nodes.FirstSchemaHolder.count()).toBe(2);
    });

    it("preserves claims when the first schema uses the drained raw writer's constraint", async () => {
      const id = "first_schema_install_matching";
      const backend = context.getBackend();
      const graph = holderGraph(id, "caseInsensitive");
      const raw = createStore(graph, backend);
      await raw.nodes.FirstSchemaHolder.create({ name: "BOB" });

      const [managed] = await createAdapterStoreWithSchema(graph, backend);
      await expect(
        managed.nodes.FirstSchemaHolder.create({ name: "bob" }),
      ).rejects.toBeInstanceOf(UniquenessError);
      expect(await managed.nodes.FirstSchemaHolder.count()).toBe(1);
    });

    it("does not wait for a raw write in progress on another session", async (testContext) => {
      if (!context.serverLaneConcurrency) {
        testContext.skip();
        return;
      }
      const id = "first_schema_install_concurrent";
      const writerConnection = await context.createSerializedBackend();
      try {
        const installerConnection = await context.createSerializedBackend();
        try {
          const raw = createStore(
            holderGraph(id, "binary"),
            writerConnection.backend,
          );
          const held = createGate();
          const release = createGate();
          const writer = raw.transaction(async (transaction) => {
            await transaction.nodes.FirstSchemaHolder.create({ name: "BOB" });
            held.open();
            await release.opened;
          });
          const installing = (async () => {
            const phase = await raceTimeout(
              Promise.race([held.opened, writer]),
              5000,
            );
            if (phase === TIMEOUT_SENTINEL) {
              throw new Error("the raw writer did not reach its hold");
            }
            return createAdapterStoreWithSchema(
              holderGraph(id, "caseInsensitive"),
              installerConnection.backend,
            );
          })();
          const result = await raceTimeout(installing, 5000).finally(
            async () => {
              release.open();
              await Promise.allSettled([writer, installing]);
            },
          );
          await writer;
          if (result === TIMEOUT_SENTINEL) {
            throw new Error(
              "first schema installation waited for the raw writer",
            );
          }
          const [managed] = result;
          await managed.nodes.FirstSchemaHolder.create({ name: "bob" });
          expect(await managed.nodes.FirstSchemaHolder.count()).toBe(2);
        } finally {
          await installerConnection.close();
        }
      } finally {
        await writerConnection.close();
      }
    });
  });
}
