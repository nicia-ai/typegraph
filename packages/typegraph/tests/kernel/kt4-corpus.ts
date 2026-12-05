/** Build depth-12 KT-4 traces from the native everystate DOT dump. */
import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { createInterface } from "node:readline";

const [dotPath, shardDirectory, shardCountText] = process.argv.slice(2);
if (!dotPath || !shardDirectory || !shardCountText)
  throw new Error("Usage: kt4-corpus.ts <graph.dot> <output-dir> <shards>");
const shardCount = Number(shardCountText);
if (!Number.isSafeInteger(shardCount) || shardCount < 1 || shardCount > 12)
  throw new Error("KT-4 shard count must be 1–12");

type Edge = Readonly<{ target: string; action: string }>;
type Parent = Readonly<{ source: string; action: string }>;
const adjacency = new Map<string, Edge[]>();
let initial: string | undefined;
let nodes = 0;
let rawEdges = 0;
const nodePattern = /^(-?\d+) \[label=/u;
const edgePattern = /^(-?\d+) -> (-?\d+) \[label=("(?:[^"\\]|\\.)*")/u;
const lines = createInterface({ input: createReadStream(dotPath) });
for await (const line of lines) {
  const edge = edgePattern.exec(line);
  if (edge) {
    const source = edge[1];
    const target = edge[2];
    const action = JSON.parse(edge[3] ?? "") as string;
    if (source === undefined || target === undefined)
      throw new Error("Malformed KT-4 edge");
    const successors = adjacency.get(source) ?? [];
    successors.push({ target, action });
    adjacency.set(source, successors);
    rawEdges += 1;
    continue;
  }
  const node = nodePattern.exec(line);
  if (node) {
    initial ??= node[1];
    nodes += 1;
  }
}
if (initial === undefined) throw new Error("KT-4 dump has no initial node");

const streams = Array.from({ length: shardCount }, (_, index) =>
  createWriteStream(`${shardDirectory}/shard-${index}.jsonl`),
);
const sample = createWriteStream(`${shardDirectory}/sample.jsonl`);
const seed = 20_261_204;
let randomState = seed;
function nextRandom(): number {
  randomState = (Math.imul(randomState, 1_664_525) + 1_013_904_223) >>> 0;
  return randomState;
}
const reservoir: string[] = [];
const parents = new Map<string, Parent | undefined>([[initial, undefined]]);
const depths = new Map<string, number>([[initial, 0]]);
const queue: string[] = [initial];
let transitions = 0;
let depth12 = 0;
function traceOf(source: string, finalAction: string): string[] {
  const actions = [finalAction];
  let current = source;
  while (current !== initial) {
    const parent = parents.get(current);
    if (!parent) throw new Error(`Missing predecessor for ${current}`);
    actions.push(parent.action);
    current = parent.source;
  }
  return actions.toReversed();
}
for (const source of queue) {
  const depth = depths.get(source);
  if (depth === undefined) throw new Error(`Missing depth for ${source}`);
  if (depth === 12) continue;
  for (const { target, action } of adjacency.get(source) ?? []) {
    if (!depths.has(target)) {
      depths.set(target, depth + 1);
      parents.set(target, { source, action });
      queue.push(target);
    }
    const trace = traceOf(source, action);
    const record = JSON.stringify({ index: transitions, trace });
    const shard = streams[transitions % shardCount];
    if (shard === undefined) throw new Error("Missing KT-4 shard stream");
    if (!shard.write(`${record}\n`)) await once(shard, "drain");
    if (trace.length === 12) {
      depth12 += 1;
      const choice = nextRandom() % depth12;
      if (reservoir.length < 2000) reservoir.push(record);
      else if (choice < 2000) reservoir[choice] = record;
    }
    transitions += 1;
  }
}
for (const record of reservoir) sample.write(`${record}\n`);
for (const stream of [...streams, sample]) {
  stream.end();
  await once(stream, "finish");
}
console.log(
  JSON.stringify({
    nodes,
    rawEdges,
    reached: queue.length,
    transitions,
    depth12,
    sample: reservoir.length,
    seed,
    shards: shardCount,
  }),
);
