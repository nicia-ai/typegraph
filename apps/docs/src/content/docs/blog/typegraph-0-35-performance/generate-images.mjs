#!/usr/bin/env node
// PATTERN: true-scale measurement (see .claude/skills/blog-cover/SKILL.md).
//
// Three measurements, each entering at its 0.34 thickness and leaving at its 0.35
// thickness. Every band is scaled to its own starting value, and the right-hand
// thickness is computed from the numbers.
//
// Usage:
//   node generate-images.mjs [--out-dir dir]

import process from "node:process";

import {
  CANVAS_WIDTH,
  INK,
  parseOutDirArgument,
  printDocument,
  renderPrintMark,
  renderPrintTitle,
  SPOT,
  writeBlogImages,
} from "#blog-art";

const SLUG = "typegraph-0-35-performance";

/** Repeated point query (µs), 50-edge cascade delete (ms), vector search (ms). */
const MEASUREMENTS = [
  { before: 47, after: 2.4 },
  { before: 24.4, after: 3.6 },
  { before: 174, after: 2.1 },
];

/**
 * @param {{ top: number; thickness: number; gap: number; bendStart: number; bendEnd: number }} options
 * @returns {string}
 */
function renderBands({ top, thickness, gap, bendStart, bendEnd }) {
  const middle = (bendStart + bendEnd) / 2;
  return MEASUREMENTS.map(({ before, after }, index) => {
    const y = top + index * (thickness + gap);
    const bottom = y + thickness;
    const end = bottom - (thickness * after) / before;
    return `<path d="M0 ${y}H${bendStart}C${middle} ${y} ${middle} ${end.toFixed(1)} ${bendEnd} ${end.toFixed(1)}H${CANVAS_WIDTH}V${bottom}H0z" fill="${INK}"/>`;
  }).join("\n  ");
}

/**
 * @returns {string}
 */
function generateCoverSvg() {
  return printDocument({
    ground: SPOT.performance,
    body: renderBands({
      top: 24,
      thickness: 180,
      gap: 21,
      bendStart: 240,
      bendEnd: 860,
    }),
  });
}

/**
 * @returns {string}
 */
function generateSocialSvg() {
  return printDocument({
    ground: SPOT.performance,
    body: `${renderPrintTitle({ lines: ["TypeGraph 0.35:", "Faster Almost Everywhere"], x: 56, y: 122, size: 94 })}
  ${renderPrintMark({ x: 1000, y: 38 })}
  ${renderBands({
    top: 268,
    thickness: 98,
    gap: 16,
    bendStart: 200,
    bendEnd: 800,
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
