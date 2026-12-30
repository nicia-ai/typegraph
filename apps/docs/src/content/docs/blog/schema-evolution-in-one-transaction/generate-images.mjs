#!/usr/bin/env node
// PATTERN: moving as one (see .claude/skills/blog-cover/SKILL.md).
//
// Schema, graph rows, recorded history and your own SQL are four stripes laid side
// by side. They go out together, turn together, and come back to one line.
//
// Usage:
//   node generate-images.mjs [--out-dir dir]

import process from "node:process";

import {
  INK,
  PAPER,
  parseOutDirArgument,
  printDocument,
  renderPrintMark,
  renderPrintTitle,
  SPOT,
  writeBlogImages,
} from "#blog-art";

const SLUG = "schema-evolution-in-one-transaction";

const STRIPES = [PAPER, SPOT.performance, SPOT.correctness, INK];

/**
 * @param {{ turnX: number; centerY: number; innerRadius: number; stripe: number; returnsTo: number }} options
 * @returns {string}
 */
function renderStripes({ turnX, centerY, innerRadius, stripe, returnsTo }) {
  return STRIPES.map((ink, index) => {
    const radius = innerRadius + (STRIPES.length - 1 - index) * stripe;
    return `<path d="M-20 ${centerY + radius}H${turnX}A${radius} ${radius} 0 0 0 ${turnX} ${centerY - radius}H${returnsTo}" fill="none" stroke="${ink}" stroke-width="${stripe + 1}"/>`;
  }).join("\n  ");
}

/**
 * @returns {string}
 */
function generateCoverSvg() {
  return printDocument({
    ground: SPOT.schema,
    body: renderStripes({
      turnX: 790,
      centerY: 315,
      innerRadius: 72,
      stripe: 66,
      returnsTo: 170,
    }),
  });
}

/**
 * @returns {string}
 */
function generateSocialSvg() {
  return printDocument({
    ground: SPOT.schema,
    body: `${renderPrintTitle({ lines: ["Schema Changes", "That Roll Back With", "Everything Else"], x: 56, y: 112, size: 74, fill: PAPER })}
  ${renderPrintMark({ x: 56, y: 576, fill: PAPER })}
  ${renderStripes({
    turnX: 930,
    centerY: 312,
    innerRadius: 62,
    stripe: 50,
    returnsTo: 800,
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
