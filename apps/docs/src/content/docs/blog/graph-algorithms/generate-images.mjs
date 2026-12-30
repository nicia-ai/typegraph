#!/usr/bin/env node
// PATTERN: the long way round (see .claude/skills/blog-cover/SKILL.md).
//
// The size of a disc is what it costs to cross. The thin line is the shortest
// route and runs straight under the expensive ones; the thick line is longer,
// cheaper, and the one the algorithm returns.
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

const SLUG = "graph-algorithms";

/**
 * @param {{ left: number; right: number; centerY: number; swing: number; discs: number }} options
 * @returns {string}
 */
function renderRoutes({ left, right, centerY, swing, discs }) {
  const stride = (right - left) / discs;
  const places = Array.from({ length: discs }, (_, index) => ({
    x: left + (index + 0.5) * stride,
    side: index % 2 === 0 ? -1 : 1,
  }));
  const costly = places
    .map(
      ({ x, side }) =>
        `<circle cx="${x}" cy="${centerY + side * swing * 0.36}" r="${stride * 0.42}"/>`,
    )
    .join("");
  const bends = places
    .map(({ x, side }) => {
      const peak = centerY - side * swing;
      return `C${x - stride * 0.42} ${peak} ${x - stride * 0.3} ${peak} ${x} ${peak}S${x + stride * 0.42} ${peak} ${x + stride / 2} ${centerY}`;
    })
    .join("");
  const ends = [left, right]
    .map(
      (x) =>
        `<circle cx="${x}" cy="${centerY}" r="${stride * 0.13}" fill="${SPOT.performance}"/>`,
    )
    .join("");
  return `<path d="M${left} ${centerY}H${right}" stroke="${PAPER}" stroke-width="7"/>
  <g fill="${INK}">${costly}</g>
  <path d="M${left} ${centerY}${bends}" fill="none" stroke="${SPOT.performance}" stroke-width="${stride * 0.13}"/>
  ${ends}`;
}

/**
 * @returns {string}
 */
function generateCoverSvg() {
  return printDocument({
    ground: SPOT.schema,
    body: renderRoutes({
      left: 60,
      right: 1140,
      centerY: 315,
      swing: 222,
      discs: 4,
    }),
  });
}

/**
 * @returns {string}
 */
function generateSocialSvg() {
  return printDocument({
    ground: SPOT.schema,
    body: `${renderPrintTitle({ lines: ["The Cheapest Citation Lineage", "Isn’t the Shortest One"], x: 56, y: 112, size: 80, fill: PAPER })}
  ${renderPrintMark({ x: 56, y: 570, fill: PAPER })}
  ${renderRoutes({
    left: 70,
    right: 1130,
    centerY: 390,
    swing: 118,
    discs: 6,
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
