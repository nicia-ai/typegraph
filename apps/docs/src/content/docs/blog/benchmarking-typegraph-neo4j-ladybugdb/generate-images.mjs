#!/usr/bin/env node
// PATTERN: reversal (see .claude/skills/blog-cover/SKILL.md).
//
// Four engines ranked fastest at the top: point reads on the left, whole-graph
// algorithms on the right. The yellow band is TypeGraph, first to last.
//
// Usage:
//   node generate-images.mjs [--out-dir dir]

import process from "node:process";

import {
  CANVAS_WIDTH,
  INK,
  PAPER,
  parseOutDirArgument,
  printDocument,
  renderPrintMark,
  renderPrintTitle,
  SPOT,
  writeBlogImages,
} from "#blog-art";

const SLUG = "benchmarking-typegraph-neo4j-ladybugdb";

const RIVALS = [
  { name: "LadybugDB", reads: 1, algorithms: 2 },
  { name: "pgGraph", reads: 2, algorithms: 1 },
  { name: "Neo4j", reads: 3, algorithms: 0 },
];
const TYPEGRAPH = { name: "TypeGraph", reads: 0, algorithms: 3 };

/**
 * @param {{ top: number; pitch: number; thickness: number; bendStart: number; bendEnd: number }} options
 * @returns {string}
 */
function renderRanking({ top, pitch, thickness, bendStart, bendEnd }) {
  const middle = (bendStart + bendEnd) / 2;
  return [...RIVALS, TYPEGRAPH]
    .map((engine) => {
      const from = top + engine.reads * pitch;
      const to = top + engine.algorithms * pitch;
      const line = `M-20 ${from}H${bendStart}C${middle} ${from} ${middle} ${to} ${bendEnd} ${to}H${CANVAS_WIDTH + 20}`;
      const ink = engine === TYPEGRAPH ? SPOT.performance : PAPER;
      return `<path d="${line}" fill="none" stroke="${INK}" stroke-width="${thickness * 1.24}"/><path d="${line}" fill="none" stroke="${ink}" stroke-width="${thickness}"/>`;
    })
    .join("\n  ");
}

/**
 * @returns {string}
 */
function generateCoverSvg() {
  return printDocument({
    ground: INK,
    body: renderRanking({
      top: 84,
      pitch: 154,
      thickness: 100,
      bendStart: 260,
      bendEnd: 940,
    }),
  });
}

/**
 * @returns {string}
 */
function generateSocialSvg() {
  return printDocument({
    ground: INK,
    body: `${renderPrintTitle({ lines: ["TypeGraph vs. Neo4j, LadybugDB", "and pgGraph: Who Wins What"], x: 56, y: 104, size: 74, fill: PAPER })}
  ${renderPrintMark({ x: 56, y: 572, fill: PAPER })}
  ${renderRanking({
    top: 262,
    pitch: 86,
    thickness: 58,
    bendStart: 320,
    bendEnd: 880,
  })}`,
  });
}

function main() {
  writeBlogImages({
    slug: SLUG,
    outDir: parseOutDirArgument(process.argv.slice(2)),
    coverSvg: generateCoverSvg(),
    socialSvg: generateSocialSvg(),
  });
}

main();
