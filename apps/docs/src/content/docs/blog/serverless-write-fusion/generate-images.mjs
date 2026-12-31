#!/usr/bin/env node
// PATTERN: back and forth (see .claude/skills/blog-cover/SKILL.md).
//
// Five round trips ricochet between the worker and the database to write one row.
// The red stroke is the same write, fused: it crosses once.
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

const SLUG = "serverless-write-fusion";

const ROUND_TRIPS = 5;

/**
 * @param {{ strokeY: number; strokeWidth: number; top: number; bottom: number; line: number }} options
 * @returns {string}
 */
function renderTrips({ strokeY, strokeWidth, top, bottom, line }) {
  const legs = ROUND_TRIPS * 2;
  const inset = line * 0.4;
  const points = Array.from({ length: legs + 1 }, (_, index) => {
    const x = index % 2 === 0 ? inset : CANVAS_WIDTH - inset;
    const y = top + (index / legs) * (bottom - top);
    return `${x} ${y.toFixed(1)}`;
  });
  return `<rect y="${strokeY - strokeWidth / 2}" width="${CANVAS_WIDTH}" height="${strokeWidth}" fill="${SPOT.correctness}"/>
  <path d="M${points.join("L")}" fill="none" stroke="${INK}" stroke-width="${line}" stroke-linejoin="bevel"/>`;
}

/**
 * @returns {string}
 */
function generateCoverSvg() {
  return printDocument({
    ground: SPOT.performance,
    body: renderTrips({
      strokeY: 88,
      strokeWidth: 104,
      top: 190,
      bottom: 606,
      line: 22,
    }),
  });
}

/**
 * @returns {string}
 */
function generateSocialSvg() {
  return printDocument({
    ground: SPOT.performance,
    body: `${renderPrintTitle({ lines: ["One Round Trip", "Per Write"], x: 56, y: 130, size: 112 })}
  ${renderPrintMark({ x: 1000, y: 38 })}
  ${renderTrips({
    strokeY: 312,
    strokeWidth: 60,
    top: 376,
    bottom: 612,
    line: 13,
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
