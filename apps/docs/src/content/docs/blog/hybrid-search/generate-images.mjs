#!/usr/bin/env node
// PATTERN: two readings of one thing (see .claude/skills/blog-cover/SKILL.md).
//
// A barcode is exact: every bar matters. Seen through an embedding, the circle,
// the same bars turn into rings of nearness around a point, and the code is gone.
//
// Usage:
//   node generate-images.mjs [--out-dir dir]

import process from "node:process";

import {
  CANVAS_HEIGHT,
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

const SLUG = "hybrid-search";

/** Alternating bar and space widths, in modules. */
const BARCODE = [
  2, 1, 1, 3, 1, 2, 4, 1, 1, 1, 3, 2, 1, 1, 2, 3, 1, 1, 1, 4, 2, 1, 3, 1, 1, 2,
];

/**
 * Lays the barcode's bars end to end, repeating it until `length` is filled.
 * @param {number} length
 * @param {number} module
 * @returns {readonly { start: number; width: number }[]}
 */
function barsAlong(length, module) {
  /** @type {{ start: number; width: number }[]} */
  const bars = [];
  let position = 0;
  for (let index = 0; position < length; index += 1) {
    const width = (BARCODE[index % BARCODE.length] ?? 1) * module;
    if (index % 2 === 0) bars.push({ start: position, width });
    position += width;
  }
  return bars;
}

/**
 * @param {{ left: number; module: number; centerX: number; centerY: number; radius: number }} options
 * @returns {string}
 */
function renderBarcode({ left, module, centerX, centerY, radius }) {
  const bars = barsAlong(CANVAS_WIDTH - left, module)
    .map(
      ({ start, width }) =>
        `<rect x="${left + start}" width="${width}" height="${CANVAS_HEIGHT}"/>`,
    )
    .join("");
  const rings = barsAlong(radius - module, module)
    .map(
      ({ start, width }) =>
        `<circle cx="${centerX}" cy="${centerY}" r="${start + width / 2}" fill="none" stroke="${INK}" stroke-width="${width}"/>`,
    )
    .join("");
  return `<g fill="${INK}">${bars}</g>
  <circle cx="${centerX}" cy="${centerY}" r="${radius}" fill="${SPOT.correctness}"/>
  ${rings}`;
}

/**
 * @returns {string}
 */
function generateCoverSvg() {
  return printDocument({
    ground: PAPER,
    body: renderBarcode({
      left: 0,
      module: 15,
      centerX: 690,
      centerY: 325,
      radius: 270,
    }),
  });
}

/**
 * @returns {string}
 */
function generateSocialSvg() {
  return printDocument({
    ground: PAPER,
    body: `${renderPrintTitle({ lines: ["Embeddings", "Can’t Find", "a SKU"], x: 56, y: 140, size: 106 })}
  ${renderPrintMark({ x: 56, y: 556 })}
  ${renderBarcode({
    left: 660,
    module: 12,
    centerX: 930,
    centerY: 330,
    radius: 205,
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
