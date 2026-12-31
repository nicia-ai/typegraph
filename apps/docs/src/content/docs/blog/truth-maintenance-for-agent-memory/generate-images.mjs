#!/usr/bin/env node
// PATTERN: withdrawn support (see .claude/skills/blog-cover/SKILL.md).
//
// The red source has been withdrawn, so both red columns have dropped. The belief
// that also rests on a black column stays level. The one that had nothing else
// under it falls.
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

const SLUG = "truth-maintenance-for-agent-memory";

/**
 * @param {number} x
 * @param {number} y
 * @param {number} width
 * @param {string} ink
 * @returns {string}
 */
function column(x, y, width, ink) {
  return `<rect x="${x}" y="${y}" width="${width}" height="${CANVAS_HEIGHT - y}" fill="${ink}"/>`;
}

/**
 * @param {{ left: number; top: number; unit: number }} options
 * @returns {string}
 */
function renderBeliefs({ left, top, unit }) {
  const beam = { width: unit * 5.4, height: unit * 0.95 };
  const under = top + beam.height;
  const dropped = under + unit * 1.55;
  const fallingX = left + unit * 6.1;
  const pivotX = fallingX + unit * 1.5;
  return `<rect x="${left}" y="${top}" width="${beam.width}" height="${beam.height}" fill="${INK}"/>
  ${column(left + unit * 1.75, under - 2, unit * 1.5, INK)}
  ${column(left + unit * 3.85, dropped, unit, SPOT.correctness)}
  ${column(pivotX, dropped, unit, SPOT.correctness)}
  <rect x="${pivotX - unit * 1.4}" y="${dropped - beam.height}" width="${beam.width}" height="${beam.height}" transform="rotate(24 ${pivotX + unit} ${dropped})" fill="${INK}"/>`;
}

/**
 * @returns {string}
 */
function generateCoverSvg() {
  return printDocument({
    ground: PAPER,
    body: renderBeliefs({ left: 40, top: 110, unit: 108 }),
  });
}

/**
 * @returns {string}
 */
function generateSocialSvg() {
  return printDocument({
    ground: PAPER,
    body: `${renderPrintTitle({ lines: ["Agent Memory That Knows", "Why It Believes Things"], x: 56, y: 118, size: 90 })}
  ${renderPrintMark({ x: 56, y: 556 })}
  ${renderBeliefs({ left: 420, top: 262, unit: 74 })}`,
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
