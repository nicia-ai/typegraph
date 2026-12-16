import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createAdapterStore, defineGraph, defineNode } from "../src";
import { buildRootCallAdmissionOverlay } from "../src/backend/drizzle/engine/root-call-admission";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import type {
  AdapterBackend,
  GraphCommand,
  GraphCommandPort,
  GraphCommandResult,
} from "../src/backend/types";
import { requireDefined } from "../src/utils/presence";
import { createTestBackend } from "./test-utils";

const Item = defineNode("Item", { schema: z.object({ label: z.string() }) });
const graph = defineGraph({
  id: "root_command_port_captures_execute",
  nodes: { Item: { type: Item } },
  edges: {},
});

function expectFrozenCommandPort(
  port: GraphCommandPort,
): GraphCommandPort["execute"] {
  const originalExecute = port.execute;
  expect(Object.isFrozen(port)).toBe(true);
  expect(() => {
    (port as { execute: GraphCommandPort["execute"] }).execute = vi.fn();
  }).toThrow(TypeError);
  expect(() => {
    Object.defineProperty(port, "execute", { value: vi.fn() });
  }).toThrow(TypeError);
  expect(() => {
    delete (port as { execute?: GraphCommandPort["execute"] }).execute;
  }).toThrow(TypeError);
  expect(port.execute).toBe(originalExecute);
  return originalExecute;
}

describe.each(["sqlite", "pglite"] as const)(
  "transaction command port on %s",
  (engine) => {
    it("freezes the exposed function while Store writes continue", async () => {
      const backend =
        engine === "sqlite" ? createTestBackend() : (
          await createLocalPgliteBackend({ vector: false }).then(
            (created) => created.backend,
          )
        );
      try {
        const store = createAdapterStore(
          graph,
          backend as AdapterBackend<unknown>,
        );
        await backend.transaction((target) => {
          expectFrozenCommandPort(requireDefined(target.commands));
          return Promise.resolve();
        });
        await backend.transactionWithNative(async (target, native) => {
          const port = requireDefined(target.commands);
          const originalExecute = expectFrozenCommandPort(port);
          const transactionStore = store.withTransaction(native);
          await transactionStore.nodes.Item.create({ label: "kept" });
          expect(port.execute).toBe(originalExecute);
        });
        const items = await store.nodes.Item.find();
        expect(items.map((item) => item.label)).toEqual(["kept"]);
      } finally {
        await backend.close();
      }
    });
  },
);

it("an admitted command keeps the implementation captured at construction", async () => {
  const originalResult = {} as GraphCommandResult;
  const original = vi.fn<GraphCommandPort["execute"]>(() =>
    Promise.resolve(originalResult),
  );
  const replacement = vi.fn<GraphCommandPort["execute"]>(() =>
    Promise.resolve({} as GraphCommandResult),
  );
  const port: { session: "transaction"; execute: GraphCommandPort["execute"] } =
    {
      session: "transaction",
      execute: original,
    };
  // The public path freezes this port before callers can swap it. The internal
  // overlay is tested directly to check the capture rule on a mutable port.
  const overlay = buildRootCallAdmissionOverlay(
    { commands: port } as AdapterBackend<unknown>,
    {
      handle: { kind: "transaction", handle: {} },
      handleOf: () => {
        throw new Error("adoption is outside this test");
      },
    },
  );
  port.execute = replacement;
  const result = await requireDefined(overlay.commands).execute(
    {} as GraphCommand,
    { session: "transaction", coordination: "none" },
  );
  expect(result).toBe(originalResult);
  expect(original).toHaveBeenCalledOnce();
  expect(replacement).not.toHaveBeenCalled();
});
