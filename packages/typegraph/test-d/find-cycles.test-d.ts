import { expectAssignable, expectError, expectType } from "tsd";
import { z } from "zod";

import type {
  ElementaryCycle,
  FindCyclesOptions,
  FindCyclesResult,
  GraphAlgorithms,
  InternalGraphAlgorithms,
  PathEdge,
  RecordedStoreView,
  ResolvedStoreViewGraphAlgorithms,
  StoreView,
  StoreViewFindCyclesOptions,
  StoreViewGraphAlgorithms,
} from "../dist/store-entry";
import { defineEdge, defineGraph, defineNode, type Store } from "..";

const Part = defineNode("Part", { schema: z.object({}) });
const link = defineEdge("link");
const graph = defineGraph({
  id: "find_cycles_types",
  nodes: { Part: { type: Part } },
  edges: { link: { type: link, from: [Part], to: [Part] } },
});

declare const store: Store<typeof graph>;
declare const view: StoreView<typeof graph>;
declare const recorded: RecordedStoreView<typeof graph>;
declare const cycle: ElementaryCycle;

const options = {
  edges: ["link"],
  nodeKinds: ["Part"],
  maxCycles: 1,
  maxLength: 1,
  maxSearchSteps: 20,
  maxWorkingSetSize: 100,
} as const satisfies StoreViewFindCyclesOptions<typeof graph>;
const canonical = "2020-01-01T00:00:00.000Z";
const temporal = {
  ...options,
  temporalMode: "asOf",
  asOf: canonical,
} as const satisfies FindCyclesOptions<typeof graph>;

expectType<Promise<FindCyclesResult>>(store.algorithms.findCycles(temporal));
expectType<Promise<FindCyclesResult>>(view.findCycles(options));
expectType<Promise<FindCyclesResult>>(view.algorithms.findCycles(options));
expectType<Promise<FindCyclesResult>>(recorded.findCycles(options));
expectType<Promise<FindCyclesResult>>(recorded.algorithms.findCycles(options));

expectType<ResolvedStoreViewGraphAlgorithms<typeof graph>>(view.algorithms);
expectType<readonly PathEdge[]>(cycle.edges);
expectType<number>(cycle.length);

expectError(store.algorithms.findCycles({ edges: ["unknown"] }));
expectError(
  store.algorithms.findCycles({ ...options, nodeKinds: ["Unknown"] }),
);
const directRecorded = { ...options, recordedAsOf: canonical };
expectError(store.algorithms.findCycles(directRecorded));
expectError(view.findCycles({ ...options, temporalMode: "current" }));
expectError(view.algorithms.findCycles({ ...options, asOf: canonical }));
expectError(recorded.findCycles({ ...options, asOf: canonical }));
expectError(
  recorded.algorithms.findCycles({ ...options, recordedAsOf: canonical }),
);

// Existing structurally typed algorithm objects can continue to omit the new method.
declare const graphAlgorithms: Omit<
  GraphAlgorithms<typeof graph>,
  "findCycles"
>;
declare const internalAlgorithms: Omit<
  InternalGraphAlgorithms<typeof graph>,
  "findCycles"
>;
declare const viewAlgorithms: Omit<
  StoreViewGraphAlgorithms<typeof graph>,
  "findCycles"
>;
expectAssignable<GraphAlgorithms<typeof graph>>(graphAlgorithms);
expectAssignable<InternalGraphAlgorithms<typeof graph>>(internalAlgorithms);
expectAssignable<StoreViewGraphAlgorithms<typeof graph>>(viewAlgorithms);
