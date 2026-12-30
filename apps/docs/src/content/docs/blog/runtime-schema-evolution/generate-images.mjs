#!/usr/bin/env node
// PATTERN: growth (see .claude/skills/blog-cover/SKILL.md).
//
// One schema at successive moments, putting out leaves as it goes. The pale pair
// at the top of the last one is the kind nobody designed.
//
// Usage:
//   node generate-images.mjs [--out-dir dir]

import process from "node:process";

import {
  CANVAS_HEIGHT,
  INK,
  PAPER,
  parseOutDirArgument,
  printDocument,
  renderPrintMark,
  renderPrintTitle,
  SPOT,
  writeBlogImages,
} from "#blog-art";

const SLUG = "runtime-schema-evolution";

/**
 * A leaf is the lens between two quarter circles, corner to corner.
 * @param {{ x: number; y: number; size: number; side: -1 | 1; ink: string }} options
 * @returns {string}
 */
function renderLeaf({ x, y, size, side, ink }) {
  const sweep = side === 1 ? 1 : 0;
  const arc = `A${size} ${size} 0 0 ${sweep}`;
  return `<path d="M${x} ${y}${arc} ${x + side * size} ${y - size}${arc} ${x} ${y}z" fill="${ink}"/>`;
}

/**
 * @param {{ left: number; pitch: number; size: number; heights: readonly number[] }} options
 * @returns {string}
 */
function renderGrowth({ left, pitch, size, heights }) {
  const stem = size * 0.13;
  return heights
    .map((pairs, plant) => {
      const x = left + plant * pitch;
      const newest = plant === heights.length - 1 ? pairs - 1 : -1;
      const leaves = Array.from({ length: pairs }, (_, pair) => {
        const y = CANVAS_HEIGHT - pair * size * 0.86;
        const ink = pair === newest ? PAPER : INK;
        return (
          renderLeaf({ x: x - stem / 2, y, size, side: -1, ink }) +
          renderLeaf({ x: x + stem / 2, y, size, side: 1, ink })
        );
      }).join("");
      const top = CANVAS_HEIGHT - (pairs - 1) * size * 0.86;
      return `<rect x="${x - stem / 2}" y="${top}" width="${stem}" height="${CANVAS_HEIGHT - top}" fill="${INK}"/>${leaves}`;
    })
    .join("\n  ");
}

/**
 * @returns {string}
 */
function generateCoverSvg() {
  return printDocument({
    ground: SPOT.agents,
    body: renderGrowth({
      left: 140,
      pitch: 296,
      size: 140,
      heights: [2, 3, 4, 5],
    }),
  });
}

/**
 * @returns {string}
 */
function generateSocialSvg() {
  return printDocument({
    ground: SPOT.agents,
    body: `${renderPrintTitle({ lines: ["An Agent", "That Grows", "Its Own Schema"], x: 56, y: 134, size: 94, fill: PAPER })}
  ${renderPrintMark({ x: 56, y: 556, fill: PAPER })}
  ${renderGrowth({ left: 800, pitch: 262, size: 124, heights: [2, 5] })}`,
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
