import { expectAssignable, expectError, expectType } from "tsd";
import { z } from "zod";

import type {
  AdapterStore,
  GraphAlgorithms,
  InternalGraphAlgorithms,
  RecordedReadStore,
  RecordedStoreView,
  ResolvedGraphAlgorithms,
  StoreView,
  StoreViewGraphAlgorithms,
  StoreViewWidestPathScoresOptions,
  WidestPathScore,
  WidestPathScoresOptions,
} from "../dist/store-entry";
import { defineEdge, defineGraph, defineNode, type Store } from "..";

const Part = defineNode("Part", { schema: z.object({}) });
const link = defineEdge("link");
const graph = defineGraph({
  id: "widest_path_scores_types",
  nodes: { Part: { type: Part } },
  edges: { link: { type: link, from: [Part], to: [Part] } },
});

declare const store: Store<typeof graph>;
declare const adapterStore: AdapterStore<typeof graph, unknown>;
declare const recordedReadStore: RecordedReadStore<typeof graph>;
declare const view: StoreView<typeof graph>;
declare const recorded: RecordedStoreView<typeof graph>;
declare const score: WidestPathScore;

const source = { kind: "Part", id: "source" } as const;
const options = {
  edges: ["link"],
  direction: "both",
  weightProperty: "weight",
  defaultWeight: -1,
  maxIterations: 100,
} as const satisfies StoreViewWidestPathScoresOptions<typeof graph>;
const canonical = "2020-01-01T00:00:00.000Z";
const temporal = {
  ...options,
  temporalMode: "asOf",
  asOf: canonical,
} as const satisfies WidestPathScoresOptions<typeof graph>;

expectType<Promise<readonly WidestPathScore[]>>(
  store.algorithms.widestPathScores(source, temporal),
);
expectType<Promise<readonly WidestPathScore[]>>(
  adapterStore.algorithms.widestPathScores(source, options),
);
expectType<Promise<readonly WidestPathScore[]>>(
  recordedReadStore.algorithms.widestPathScores(source, options),
);
expectType<Promise<readonly WidestPathScore[]>>(
  view.widestPathScores(source, options),
);
expectType<Promise<readonly WidestPathScore[]>>(
  view.algorithms.widestPathScores(source, options),
);
expectType<Promise<readonly WidestPathScore[]>>(
  recorded.widestPathScores(source, options),
);
expectType<Promise<readonly WidestPathScore[]>>(
  recorded.algorithms.widestPathScores(source, options),
);
expectType<string>(score.kind);
expectType<string>(score.id);
expectType<number>(score.score);

expectError(store.algorithms.widestPathScores(source.id, options));
expectError(
  store.algorithms.widestPathScores({ ...source, kind: "Unknown" }, options),
);
expectError(
  store.algorithms.widestPathScores(source, { ...options, edges: ["unknown"] }),
);
expectError(store.algorithms.widestPathScores(source, { edges: ["link"] }));
const directRecorded = { ...options, recordedAsOf: canonical };
expectError(store.algorithms.widestPathScores(source, directRecorded));
expectError(view.widestPathScores(source, { ...options, asOf: canonical }));
expectError(view.algorithms.widestPathScores(source, directRecorded));
expectError(recorded.widestPathScores(source, directRecorded));
expectError(
  recorded.algorithms.widestPathScores(source, {
    ...options,
    temporalMode: "current",
  }),
);

// Existing structurally typed facades may omit the added method.
declare const graphAlgorithms: Omit<
  GraphAlgorithms<typeof graph>,
  "widestPathScores"
>;
declare const internalAlgorithms: Omit<
  InternalGraphAlgorithms<typeof graph>,
  "widestPathScores"
>;
declare const viewAlgorithms: Omit<
  StoreViewGraphAlgorithms<typeof graph>,
  "widestPathScores"
>;
expectAssignable<GraphAlgorithms<typeof graph>>(graphAlgorithms);
expectAssignable<InternalGraphAlgorithms<typeof graph>>(internalAlgorithms);
expectAssignable<StoreViewGraphAlgorithms<typeof graph>>(viewAlgorithms);
expectAssignable<ResolvedGraphAlgorithms<typeof graph>>(view.algorithms);
expectAssignable<ResolvedGraphAlgorithms<typeof graph>>(recorded.algorithms);
