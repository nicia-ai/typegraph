/**
 * Type tests for root-level `.readonly()` Zod schemas on `defineNode` /
 * `defineEdge`, and deeply-readonly write-input `props` (`DeepReadonlyInput`,
 * `PropsInput`, `PartialPropsInput`) across Store and Transaction CRUD methods.
 */
import { expectAssignable, expectError, expectType } from "tsd";
import { z } from "zod";

import {
  type EdgeType,
  type EmbeddingValue,
  type Node,
  type NodeId,
  type NodeType,
  type Store,
  asNodeId,
  defineEdge,
  defineGraph,
  defineNode,
  embedding,
  searchable,
  subClassOf,
} from "..";
import {
  type AnyNodeType,
  type KindSchema,
  type UniqueConstraint,
} from "../dist/core";
import { type DeepReadonlyInput } from "../dist/store-entry";

// ============================================================
// Part A: Root-level `.readonly()` Zod schemas
// ============================================================

const ReadonlyBase = defineNode("ReadonlyBase", {
  schema: z.object({ name: z.string() }).readonly(),
});

const ReadonlyChild = defineNode("ReadonlyChild", {
  schema: z
    .object({
      name: z.string(),
      tags: z.array(z.string()).readonly(),
      nested: z.object({ scores: z.array(z.number()) }),
    })
    .readonly(),
});

const ReadonlyStrict = defineNode("ReadonlyStrict", {
  schema: z.strictObject({ code: z.string() }).readonly(),
});

const ReadonlyLoose = defineNode("ReadonlyLoose", {
  schema: z.looseObject({ code: z.string() }).readonly(),
});

const ReadonlyRefined = defineNode("ReadonlyRefined", {
  schema: z
    .object({ code: z.string() })
    .refine((value) => value.code.length > 0)
    .readonly(),
});

const RefinedReadonly = defineNode("RefinedReadonly", {
  schema: z
    .object({ code: z.string() })
    .readonly()
    .refine((value) => value.code.length > 0),
});

const ReadonlyTask = defineNode("ReadonlyTask", {
  schema: z
    .object({
      title: searchable(),
      vec: embedding(3),
      tags: z.array(z.string()).readonly(),
    })
    .readonly(),
});

const taskLink = defineEdge("taskLink", {
  schema: z.object({ relation: z.string() }).readonly(),
  from: [ReadonlyTask],
  to: [ReadonlyTask],
});

const EmailSchema = z.string().brand<"Email">();
type Email = z.infer<typeof EmailSchema>;
const StrictEmailInputSchema = z.custom<Email>(
  (value): value is Email => typeof value === "string",
);

const BrandedTagsSchema = z.array(z.string()).brand<"BrandedTags">();
type BrandedTags = z.infer<typeof BrandedTagsSchema>;
const StrictBrandedTagsInputSchema = z.custom<BrandedTags>(
  (value): value is BrandedTags => Array.isArray(value),
);

const RichNode = defineNode("RichNode", {
  schema: z.object({
    name: z.string(),
    email: StrictEmailInputSchema,
    tags: z.array(z.string()),
    brandedTags: StrictBrandedTagsInputSchema,
    nested: z.object({
      items: z.array(
        z.object({ label: z.string(), weights: z.array(z.number()) }),
      ),
      coords: z.tuple([z.number(), z.number()]),
    }),
    createdAt: z.date(),
    vector: embedding(3),
    note: z.string().optional(),
    nullableTags: z.array(z.string()).nullable(),
  }),
});

const ErrorShapedNode = defineNode("ErrorShapedNode", {
  schema: z.object({
    name: z.string(),
    message: z.string(),
    labels: z.array(z.string()),
    details: z.object({ codes: z.array(z.number()) }),
  }),
});

const plainEdge = defineEdge("plainEdge", {
  schema: z.object({ weight: z.number() }),
  from: [RichNode],
  to: [RichNode],
});

const readonlyEdge = defineEdge("readonlyEdge", {
  schema: z
    .object({
      role: z.string(),
      scopes: z.array(z.string()),
    })
    .readonly(),
  from: [ReadonlyChild, RichNode],
  to: [ReadonlyBase, RichNode],
});

const emptyReadonlyEdge = defineEdge("emptyReadonlyEdge", {
  schema: z.object({}).readonly(),
  from: [ReadonlyBase],
  to: [ReadonlyBase],
});

// Negative tests: non-object schemas remain refused even when wrapped in `.readonly()`
expectError(defineNode("BadString", { schema: z.string().readonly() }));
expectError(
  defineNode("BadOptional", {
    schema: z.object({ name: z.string() }).optional().readonly(),
  }),
);
expectError(
  defineNode("BadUnion", {
    schema: z
      .union([z.object({ a: z.string() }), z.object({ b: z.number() })])
      .readonly(),
  }),
);
expectError(defineEdge("badEdge", { schema: z.string().readonly() }));

const typedReadonlyConstraint: UniqueConstraint<
  (typeof ReadonlyChild)["schema"]
> = {
  name: "name_unique",
  fields: ["name"],
  where: (props) => props.name.isNotNull(),
  scope: "kind",
  collation: "binary",
};
void typedReadonlyConstraint;

const graph = defineGraph({
  id: "readonly_type_test",
  nodes: {
    ReadonlyBase: { type: ReadonlyBase },
    ReadonlyChild: {
      type: ReadonlyChild,
      unique: [
        {
          name: "name_unique",
          fields: ["name"],
          where: (props) => {
            const field = props["name"];
            if (field === undefined) throw new Error("Missing name field");
            return field.isNotNull();
          },
          scope: "kind",
          collation: "binary",
        },
      ],
    },
    ReadonlyStrict: { type: ReadonlyStrict },
    ReadonlyLoose: { type: ReadonlyLoose },
    ReadonlyRefined: { type: ReadonlyRefined },
    RefinedReadonly: { type: RefinedReadonly },
    ReadonlyTask: { type: ReadonlyTask },
    RichNode: {
      type: RichNode,
      unique: [
        {
          name: "rich_email",
          fields: ["email"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
    ErrorShapedNode: { type: ErrorShapedNode },
  },
  edges: {
    plainEdge,
    readonlyEdge: {
      type: readonlyEdge,
      from: [ReadonlyChild, RichNode],
      to: [ReadonlyBase, RichNode],
      matchIdentity: { name: "role_id", fields: ["role"] },
    },
    emptyReadonlyEdge,
    taskLink,
  },
  ontology: [subClassOf(ReadonlyChild, ReadonlyBase)],
});

declare const store: Store<typeof graph>;
declare const email: Email;
declare const brandedTags: BrandedTags;
declare const vector: EmbeddingValue;
declare const readonlyTags: readonly string[];
declare const readonlyItems: readonly Readonly<{
  label: string;
  weights: readonly number[];
}>[];
declare const readonlyCoords: readonly [number, number];
declare const richId: Awaited<
  ReturnType<typeof store.nodes.RichNode.create>
>["id"];
declare const edgeId: Awaited<
  ReturnType<typeof store.edges.readonlyEdge.create>
>["id"];
declare const baseNode: Awaited<
  ReturnType<typeof store.nodes.ReadonlyBase.create>
>;
declare const richNode: Awaited<ReturnType<typeof store.nodes.RichNode.create>>;

// ============================================================
// Part B: ReadonlyArray / Deeply-readonly props on Store & Transaction
// ============================================================

const readonlyRichProps: Readonly<{
  name: string;
  email: Email;
  tags: readonly string[];
  brandedTags: BrandedTags;
  nested: Readonly<{
    items: typeof readonlyItems;
    coords: readonly [number, number];
  }>;
  createdAt: Date;
  vector: EmbeddingValue;
  nullableTags: readonly string[] | null;
}> = {
  name: "Alice",
  email,
  tags: readonlyTags,
  brandedTags,
  nested: { items: readonlyItems, coords: readonlyCoords },
  createdAt: new Date(),
  vector,
  nullableTags: readonlyTags,
};

// Node CRUD & bulk methods on Store
void store.nodes.RichNode.create(readonlyRichProps);
void store.nodes.RichNode.update(richId, {
  tags: readonlyTags,
  nested: { items: readonlyItems, coords: readonlyCoords },
  note: undefined,
});
void store.nodes.RichNode.upsertById("id-1", readonlyRichProps);
void store.nodes.RichNode.bulkCreate([{ props: readonlyRichProps }]);
void store.nodes.RichNode.bulkInsert([{ props: readonlyRichProps }]);
void store.nodes.RichNode.bulkUpsertById([
  { id: "id-1", props: readonlyRichProps },
]);
void store.nodes.RichNode.bulkReplaceById([
  { id: "id-1", props: readonlyRichProps },
]);
void store.nodes.RichNode.findByConstraint("rich_email", readonlyRichProps);
void store.nodes.RichNode.bulkFindByConstraint("rich_email", [
  { props: readonlyRichProps },
]);
void store.nodes.RichNode.bulkFindByIndex("idx", [
  { props: { tags: readonlyTags } },
]);
void store.nodes.RichNode.getOrCreateByConstraint(
  "rich_email",
  readonlyRichProps,
);
void store.nodes.RichNode.bulkGetOrCreateByConstraint("rich_email", [
  { props: readonlyRichProps },
]);
void store.nodes.RichNode.updateWhere({
  patch: { tags: readonlyTags },
  all: true,
});
void store.nodes.RichNode.compareAndSet(richId, {
  expected: { name: "Alice" },
  patch: { tags: readonlyTags },
});

// Edge CRUD & bulk methods on Store (including optional props on empty readonly schema)
void store.edges.emptyReadonlyEdge.create(baseNode, baseNode);
void store.edges.readonlyEdge.create(richNode, baseNode, {
  role: "author",
  scopes: readonlyTags,
});
void store.edges.readonlyEdge.update(edgeId, { scopes: readonlyTags });
void store.edges.readonlyEdge.bulkCreate([
  {
    from: richNode,
    to: baseNode,
    props: { role: "author", scopes: readonlyTags },
  },
]);
void store.edges.readonlyEdge.bulkInsert([
  {
    from: richNode,
    to: baseNode,
    props: { role: "author", scopes: readonlyTags },
  },
]);
void store.edges.readonlyEdge.bulkUpsertById([
  {
    id: edgeId,
    from: richNode,
    to: baseNode,
    props: { role: "author", scopes: readonlyTags },
  },
]);
void store.edges.readonlyEdge.findByEndpoints(richNode, baseNode, {
  matchOn: ["role"],
  props: { role: "author", scopes: readonlyTags },
});
void store.edges.readonlyEdge.getOrCreateByEndpoints(richNode, baseNode, {
  role: "author",
  scopes: readonlyTags,
});
void store.edges.readonlyEdge.bulkGetOrCreateByEndpoints([
  {
    from: richNode,
    to: baseNode,
    props: { role: "author", scopes: readonlyTags },
  },
]);

// TransactionContext accepts the same readonly inputs
void store.transaction(async (tx) => {
  await tx.nodes.RichNode.create(readonlyRichProps);
  await tx.nodes.RichNode.update(richId, { tags: readonlyTags });
  await tx.edges.readonlyEdge.create(richNode, baseNode, {
    role: "reviewer",
    scopes: readonlyTags,
  });
});

// ============================================================
// DeepReadonlyInput preserves non-plain-object types unchanged
// ============================================================

declare const checkDate: DeepReadonlyInput<Date>;
expectType<Date>(checkDate);

declare const checkUint8: DeepReadonlyInput<Uint8Array>;
expectType<Uint8Array>(checkUint8);

declare const checkArrayBuffer: DeepReadonlyInput<ArrayBuffer>;
expectType<ArrayBuffer>(checkArrayBuffer);

declare const checkRegExp: DeepReadonlyInput<RegExp>;
expectType<RegExp>(checkRegExp);

declare const checkMap: DeepReadonlyInput<Map<string, number>>;
expectType<Map<string, number>>(checkMap);

declare const checkSet: DeepReadonlyInput<Set<string>>;
expectType<Set<string>>(checkSet);

declare const checkFn: DeepReadonlyInput<(value: number) => string>;
expectType<(value: number) => string>(checkFn);

declare const checkTuple: DeepReadonlyInput<[string, number]>;
expectType<readonly [string, number]>(checkTuple);

declare const checkEmbedding: DeepReadonlyInput<EmbeddingValue>;
expectType<EmbeddingValue>(checkEmbedding);

declare const checkBrandedPrimitive: DeepReadonlyInput<Email>;
expectType<Email>(checkBrandedPrimitive);

declare const checkBrandedArray: DeepReadonlyInput<BrandedTags>;
expectType<BrandedTags>(checkBrandedArray);

// ============================================================
// Negative type tests: invalid prop types remain rejected
// ============================================================

// Wrong array element type
expectError(
  store.nodes.RichNode.create({
    ...readonlyRichProps,
    tags: [1, 2, 3] as readonly number[],
  }),
);

// Missing required field
expectError(
  store.nodes.RichNode.create({
    name: "Alice",
    tags: readonlyTags,
  }),
);

// Excess property
expectError(
  store.nodes.ReadonlyBase.create({
    name: "Alice",
    unexpected: true,
  }),
);

// Unbranded string for branded Email field
expectError(
  store.nodes.RichNode.create({
    ...readonlyRichProps,
    email: "alice@example.com",
  }),
);

// Unbranded readonly string[] for branded BrandedTags field
expectError(
  store.nodes.RichNode.create({
    ...readonlyRichProps,
    brandedTags: readonlyTags,
  }),
);

// Wrong tuple arity
expectError(
  store.nodes.RichNode.create({
    ...readonlyRichProps,
    nested: {
      items: readonlyItems,
      coords: [1, 2, 3] as readonly [number, number, number],
    },
  }),
);

// Wrong Date field type
expectError(
  store.nodes.RichNode.create({
    ...readonlyRichProps,
    createdAt: "2025-01-01",
  }),
);

// Passing `undefined` to a required field in `update` under exactOptionalPropertyTypes
expectError(
  store.nodes.RichNode.update(richId, {
    name: undefined,
  }),
);

// ============================================================
// Part C: Schema getter compatibility & generic NodeType/EdgeType consumers
// ============================================================

// Known plain z.object() kinds keep direct `.shape` access on Store getters
const richNodeSchema = store.getNodePropsSchemaOrThrow("RichNode");
expectType<(typeof RichNode)["schema"]>(richNodeSchema);
void richNodeSchema.shape.name;
void store.getNodePropsSchema("RichNode")?.shape.name;

const plainEdgeSchema = store.getEdgePropsSchemaOrThrow("plainEdge");
expectType<(typeof plainEdge)["schema"]>(plainEdgeSchema);
void plainEdgeSchema.shape.weight;
void store.getEdgePropsSchema("plainEdge")?.shape.weight;

// Known .readonly() kinds preserve their ZodReadonly type
const readonlyNodeSchema = store.getNodePropsSchemaOrThrow("ReadonlyBase");
expectType<(typeof ReadonlyBase)["schema"]>(readonlyNodeSchema);
void readonlyNodeSchema.unwrap().shape.name;
expectError(readonlyNodeSchema.shape);

const readonlyEdgeSchema = store.getEdgePropsSchemaOrThrow("readonlyEdge");
expectType<(typeof readonlyEdge)["schema"]>(readonlyEdgeSchema);
void readonlyEdgeSchema.unwrap().shape.role;
expectError(readonlyEdgeSchema.shape);

// Dynamic string lookups return KindSchema and narrow cleanly via instanceof
declare const dynamicKind: string;
const dynamicNodeSchema = store.getNodePropsSchemaOrThrow(dynamicKind);
expectType<KindSchema>(dynamicNodeSchema);
expectError(dynamicNodeSchema.shape);
const narrowedNodeObject =
  dynamicNodeSchema instanceof z.ZodReadonly ?
    dynamicNodeSchema.unwrap()
  : dynamicNodeSchema;
void narrowedNodeObject.shape;

const maybeDynamicNodeSchema = store.getNodePropsSchema(dynamicKind);
expectType<KindSchema | undefined>(maybeDynamicNodeSchema);

const dynamicEdgeSchema = store.getEdgePropsSchemaOrThrow(dynamicKind);
expectType<KindSchema>(dynamicEdgeSchema);
expectError(dynamicEdgeSchema.shape);

// Generic unparameterized NodeType and EdgeType consumers preserve `.shape`
function readNodeShape(node: NodeType): z.ZodRawShape {
  return node.schema.shape;
}
function readGenericNodeShape<N extends NodeType>(
  node: N,
): N["schema"]["shape"] {
  return node.schema.shape;
}
function readEdgeShape(edge: EdgeType): z.ZodRawShape {
  return edge.schema.shape;
}
function readGenericEdgeShape<E extends EdgeType>(
  edge: E,
): E["schema"]["shape"] {
  return edge.schema.shape;
}
void readNodeShape(RichNode);
void readGenericNodeShape(RichNode).name;
expectError(readNodeShape(ReadonlyBase));
expectError(readGenericNodeShape(ReadonlyBase));
const unconstrainedPlainEdge = defineEdge("unconstrainedPlainEdge", {
  schema: z.object({ weight: z.number() }),
});
const unconstrainedReadonlyEdge = defineEdge("unconstrainedReadonlyEdge", {
  schema: z.object({ weight: z.number() }).readonly(),
});
void readEdgeShape(unconstrainedPlainEdge);
void readGenericEdgeShape(unconstrainedPlainEdge).weight;
expectError(readEdgeShape(unconstrainedReadonlyEdge));
expectError(readGenericEdgeShape(unconstrainedReadonlyEdge));

// AnyNodeType accepts both plain and .readonly() node definitions
const heterogeneousNodes: readonly AnyNodeType[] = [RichNode, ReadonlyBase];
void heterogeneousNodes;

// ============================================================
// Part D: Ordinary objects with `name` + `message` still convert to readonly
// ============================================================

declare const readonlyCodes: readonly number[];
declare const errorShapedId: Awaited<
  ReturnType<typeof store.nodes.ErrorShapedNode.create>
>["id"];

const readonlyErrorShapedProps: Readonly<{
  name: string;
  message: string;
  labels: readonly string[];
  details: Readonly<{ codes: readonly number[] }>;
}> = {
  name: "ValidationIssue",
  message: "Something failed",
  labels: readonlyTags,
  details: { codes: readonlyCodes },
};

void store.nodes.ErrorShapedNode.create(readonlyErrorShapedProps);
void store.nodes.ErrorShapedNode.update(errorShapedId, {
  labels: readonlyTags,
  details: { codes: readonlyCodes },
});
void store.nodes.ErrorShapedNode.upsertById("err-1", readonlyErrorShapedProps);
void store.nodes.ErrorShapedNode.bulkCreate([
  { props: readonlyErrorShapedProps },
]);
void store.nodes.ErrorShapedNode.updateWhere({
  patch: { labels: readonlyTags },
  all: true,
});
void store.nodes.ErrorShapedNode.compareAndSet(errorShapedId, {
  expected: { name: "ValidationIssue" },
  patch: { labels: readonlyTags },
});

declare const checkErrorShaped: DeepReadonlyInput<{
  name: string;
  message: string;
  labels: string[];
}>;
expectType<{
  readonly name: string;
  readonly message: string;
  readonly labels: readonly string[];
}>(checkErrorShaped);

// ============================================================
// Part E: Search, query, collection, subgraph, and neighbors preserve
// declared readonly kind types (not degraded to generic Node)
// ============================================================

declare const readonlyTask: Node<typeof ReadonlyTask>;

const fulltextTaskHits = store.search.fulltext("ReadonlyTask", {
  query: "launch",
  limit: 10,
  where: (node) => node.title.eq("launch"),
});
type FulltextTaskNode = Awaited<typeof fulltextTaskHits>[number]["node"];
declare const fulltextTaskNode: FulltextTaskNode;
expectType<Node<typeof ReadonlyTask>>(fulltextTaskNode);
expectAssignable<Node>(fulltextTaskNode);

const vectorTaskHits = store.search.vector("ReadonlyTask", {
  fieldPath: "vec",
  queryEmbedding: [0.1, 0.2, 0.3],
  limit: 10,
  where: (node) => node.title.eq("launch"),
});
type VectorTaskNode = Awaited<typeof vectorTaskHits>[number]["node"];
declare const vectorTaskNode: VectorTaskNode;
expectType<Node<typeof ReadonlyTask>>(vectorTaskNode);

const hybridTaskHits = store.search.hybrid("ReadonlyTask", {
  limit: 10,
  fulltext: { query: "launch" },
  vector: { fieldPath: "vec", queryEmbedding: [0.1, 0.2, 0.3] },
  where: (node) => node.title.eq("launch"),
});
type HybridTaskNode = Awaited<typeof hybridTaskHits>[number]["node"];
declare const hybridTaskNode: HybridTaskNode;
expectType<Node<typeof ReadonlyTask>>(hybridTaskNode);

const foundTasks = store.nodes.ReadonlyTask.find();
type FoundTaskNode = Awaited<typeof foundTasks>[number];
declare const foundTaskNode: FoundTaskNode;
expectType<Node<typeof ReadonlyTask>>(foundTaskNode);

const queriedTasks = store
  .query()
  .from("ReadonlyTask", "t")
  .whereNode("t", (node) => node.title.eq("launch"))
  .select((ctx) => ctx.t)
  .execute();
type QueriedTaskNode = Awaited<typeof queriedTasks>[number];
declare const queriedTaskNode: QueriedTaskNode;
expectAssignable<Node<typeof ReadonlyTask>>(queriedTaskNode);
expectType<"ReadonlyTask">(queriedTaskNode.kind);
expectType<NodeId<typeof ReadonlyTask>>(queriedTaskNode.id);
expectType<string>(queriedTaskNode.title);

const taskSubgraph = store.subgraph(readonlyTask, {
  edges: ["taskLink"],
  includeKinds: ["ReadonlyTask"],
});
type SubgraphTaskNode = Awaited<typeof taskSubgraph>["nodes"][number];
declare const subgraphTaskNode: SubgraphTaskNode;
expectType<Node<typeof ReadonlyTask>>(subgraphTaskNode);

const taskOnlyGraph = defineGraph({
  id: "readonly_task_neighbors_test",
  nodes: { ReadonlyTask: { type: ReadonlyTask } },
  edges: { taskLink },
});
declare const taskOnlyStore: Store<typeof taskOnlyGraph>;
const taskNeighbors = taskOnlyStore.neighbors(readonlyTask, {
  edges: ["taskLink"],
});
type TaskNeighborNode = Awaited<typeof taskNeighbors>[number]["node"];
declare const taskNeighborNode: TaskNeighborNode;
expectType<Node<typeof ReadonlyTask>>(taskNeighborNode);

// ============================================================
// Part F: asNodeId() default brand preserves NodeId<NodeType> compatibility
// while accepting readonly kind type arguments
// ============================================================

const rawId = asNodeId("abc");
expectType<NodeId<NodeType>>(rawId);
const nodeId: NodeId<NodeType> = rawId;
const anyNodeId: NodeId<AnyNodeType> = rawId;
void nodeId;
void anyNodeId;

const roId = asNodeId<typeof ReadonlyTask>("abc");
expectType<NodeId<typeof ReadonlyTask>>(roId);
const typedRoId: NodeId<typeof ReadonlyTask> = roId;
const anyNodeIdFromRo: NodeId = roId;
void typedRoId;
void anyNodeIdFromRo;
