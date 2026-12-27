/**
 * Renders the output of `run.mjs` (and `kinds.mjs`, `json.mjs`) as Markdown:
 *   node report.mjs <file.jsonl>... > measurements.md
 * Each cell is the median over the rounds in the files.
 */
import { readFileSync } from "node:fs";

import { LAYERS, median, WORKLOADS } from "./workloads.mjs";

const rows = process.argv
  .slice(2)
  .flatMap((file) => readFileSync(file, "utf8").trim().split("\n"))
  .map((line) => JSON.parse(line));
const failed = rows.filter((row) => row.failed !== undefined);
const measured = rows.filter((row) => row.failed === undefined);
const LAYER_NAMES = {
  native: "Minimal SQL",
  equivalent: "Same SQL, bare driver",
  backend: "Backend API",
  store: "Store",
  "history-equivalent": "Same SQL, history",
  history: "Store, history",
};

function number(value) {
  if (value === undefined || Number.isNaN(value)) return "–";
  const digits =
    Math.abs(value) >= 100 ? 0
    : Math.abs(value) >= 10 ? 1
    : 2;
  return value.toLocaleString("en-US", { maximumFractionDigits: digits });
}

function table(header, body) {
  const line = (cells) => `| ${cells.join(" | ")} |`;
  return [
    line(header),
    line(header.map((_, index) => (index === 0 ? "---" : "---:"))),
    ...body.map((cells) => line(cells)),
  ].join("\n");
}

/** The median of `read` over the rows that match every key of `where`. */
function cell(where, read) {
  const values = measured
    .filter((row) =>
      Object.entries(where).every(([key, value]) => row[key] === value),
    )
    .map((row) => read(row))
    .filter((value) => value !== undefined);
  return values.length === 0 ? undefined : median(values);
}

const distinct = (part, key) => [
  ...new Set(
    measured.filter((row) => row.part === part).map((row) => row[key]),
  ),
];

function layerTable(part, bytes, read) {
  return table(
    ["Workload", ...LAYERS.map((layer) => LAYER_NAMES[layer])],
    Object.keys(WORKLOADS)
      .map((workload) => [
        `\`${workload}\``,
        ...LAYERS.map((layer) =>
          number(cell({ part, workload, layer, bytes }, read)),
        ),
      ])
      .filter((cells) => cells.slice(1).some((value) => value !== "–")),
  );
}

const sections = [];
const add = (title, body) => sections.push(`## ${title}\n\n${body}`);

const SQLITE = [
  ["thousand instructions", (row) => row.kiloinstructions],
  ["microseconds", (row) => row.microseconds],
  ["allocated bytes", (row) => row.allocatedBytes],
];
for (const bytes of distinct("sqlite", "bytes").toSorted((a, b) => a - b))
  for (const [unit, read] of SQLITE)
    add(
      `SQLite, ${bytes}-byte documents: ${unit} per operation`,
      layerTable("sqlite", bytes, read),
    );
if (distinct("sqlite", "bytes").length > 0)
  add(
    "SQLite, first operation of a process: microseconds",
    layerTable("sqlite", 256, (row) => row.cold?.first.microseconds),
  );

const POSTGRES = [
  ["p50 milliseconds", (row) => row.p50],
  ["p99 milliseconds", (row) => row.p99],
  ["sequential exchanges", (row) => row.exchanges],
  ["bytes sent", (row) => row.sentBytes],
  ["client CPU milliseconds", (row) => row.clientCpuMilliseconds],
  ["server CPU milliseconds", (row) => row.serverCpuMilliseconds],
  ["planning milliseconds", (row) => row.planningMilliseconds],
  ["execution milliseconds", (row) => row.executionMilliseconds],
];
for (const bytes of distinct("postgres", "bytes").toSorted((a, b) => a - b))
  for (const [unit, read] of POSTGRES)
    add(
      `PostgreSQL, ${bytes}-byte documents: ${unit} per operation`,
      layerTable("postgres", bytes, read),
    );
if (distinct("postgres", "bytes").length > 0)
  add(
    "PostgreSQL, first operation of a process: milliseconds",
    layerTable("postgres", 256, (row) => row.cold?.milliseconds),
  );

const locks = Map.groupBy(
  measured.filter((row) => row.part === "lock-phases"),
  (row) =>
    [row.workload, row.scenario, row.oneWayMilliseconds, row.clients].join(),
);
if (locks.size > 0) {
  const PHASES = ["begin", "lockRequest", "writes", "flush", "commit", "held"];
  add(
    "PostgreSQL, one graph lock: throughput and phases (milliseconds)",
    table(
      [
        "Workload",
        "Entities",
        "One-way delay",
        "Clients",
        "Per second",
        "p50",
        "p99",
        "1 / held",
        ...PHASES,
        "Failed",
      ],
      [...locks.values()].map((group) => {
        const [first] = group;
        const of = (read) => median(group.map((row) => read(row)));
        const held = of((row) => row.phases.held ?? 0);
        return [
          `\`${first.workload}\``,
          first.scenario,
          first.oneWayMilliseconds,
          first.clients,
          number(of((row) => row.perSecond)),
          number(of((row) => row.p50)),
          number(of((row) => row.p99)),
          held === 0 ? "–" : number(1000 / held),
          ...PHASES.map((phase) => number(of((row) => row.phases[phase]))),
          of((row) =>
            Object.values(row.failures).reduce((sum, count) => sum + count, 0),
          ),
        ];
      }),
    ),
  );
}

const kinds = measured.filter((row) => row.part === "kinds");
if (kinds.length > 0) {
  const counts = [...new Set(kinds.map((row) => row.kinds))];
  add(
    "SQLite, one-row query against registered kinds: thousand instructions",
    table(
      ["Query", ...counts.map((count) => `${count} kinds`)],
      [false, true].flatMap((identity) =>
        ["rebuilt", "prepared", "getById"].map((form) => [
          `${form}${identity ? ", identity on" : ""}`,
          ...counts.map((count) =>
            number(
              cell(
                { part: "kinds", identity, form, kinds: count },
                (row) => row.kiloinstructions,
              ),
            ),
          ),
        ]),
      ),
    ),
  );
}

const json = measured.filter((row) => row.part === "json");
for (const engine of new Set(json.map((row) => row.engine)))
  add(
    `JSON passes over each document, ${engine}`,
    table(
      [
        "Workload",
        "Serialized",
        "Parsed",
        "Serialized, history",
        "Parsed, history",
      ],
      [
        ...new Set(
          json
            .filter((row) => row.engine === engine)
            .map((row) => row.workload),
        ),
      ].map((workload) => [
        `\`${workload}\``,
        ...[false, true].flatMap((history) =>
          ["stringify", "parse"].map((kind) =>
            number(
              cell(
                { part: "json", engine, workload, history },
                (row) => row[kind].perDocument,
              ),
            ),
          ),
        ),
      ]),
    ),
  );

const environments = measured.filter((row) => row.part === "environment");
const [environment] = environments;
console.log(
  [
    "# Cost baseline: measurements",
    environment === undefined ? undefined : (
      `Node.js ${environment.node}, ${environment.cpu}, ${environment.cores} threads, Linux ${environment.kernel}.\nStarted ${environment.startedAt}. Client, server and relay shared this one host;\nevery network delay is simulated.`
    ),
    `Failed measurements: ${failed.length}.${failed
      .map((row) => `\n- \`${row.failed.join(" ")}\``)
      .join("")}`,
    ...sections,
  ]
    .filter((part) => part !== undefined)
    .join("\n\n"),
);
