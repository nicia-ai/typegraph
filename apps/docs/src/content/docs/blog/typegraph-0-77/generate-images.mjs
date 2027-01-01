#!/usr/bin/env node
// PATTERN: held across the distance (see .claude/skills/blog-cover/SKILL.md).
//
// The same padlock twice. On 0.76 its shackle has to reach across the canvas,
// one length for every message a history create sent; on 0.77 it sends one, and
// the lock snaps shut. The two reaches are to scale.
//
// Usage:
//   node generate-images.mjs [--out-dir dir]

import process from "node:process";

import {
  INK,
  parseOutDirArgument,
  printDocument,
  renderPrintMark,
  renderPrintTitle,
  SPOT,
  writeBlogImages,
} from "#blog-art";

const SLUG = "typegraph-0-77";

/** Messages between client and server for one node create with history on. */
const MESSAGES_PER_CREATE = { before: 11, after: 1 };

/**
 * A padlock lying on its side, its body bleeding off the left edge.
 * @param {{ top: number; height: number; bodyWidth: number; stroke: number; reach: number; fill: string }} options
 * @returns {string}
 */
function renderPadlock({ top, height, bodyWidth, stroke, reach, fill }) {
  const inset = height * 0.1 + stroke / 2;
  const radius = height / 2 - inset;
  const upper = top + inset;
  const bend = bodyWidth + reach;
  return `<rect x="0" y="${top}" width="${bodyWidth}" height="${height}" fill="${fill}"/>
  <path d="M${bodyWidth - 1} ${upper}H${bend}a${radius} ${radius} 0 0 1 0 ${radius * 2}H${bodyWidth - 1}" fill="none" stroke="${fill}" stroke-width="${stroke}"/>`;
}

/**
 * @param {{ top: number; height: number; gap: number; bodyWidth: number; stroke: number; reachPerMessage: number }} options
 * @returns {string}
 */
function renderPadlocks({ top, height, gap, reachPerMessage, ...lock }) {
  return `${renderPadlock({
    ...lock,
    top,
    height,
    reach: MESSAGES_PER_CREATE.before * reachPerMessage,
    fill: INK,
  })}
  ${renderPadlock({
    ...lock,
    top: top + height + gap,
    height,
    reach: MESSAGES_PER_CREATE.after * reachPerMessage,
    fill: SPOT.correctness,
  })}`;
}

/**
 * @returns {string}
 */
function generateCoverSvg() {
  return printDocument({
    ground: SPOT.performance,
    body: renderPadlocks({
      top: 30,
      height: 270,
      gap: 30,
      bodyWidth: 270,
      stroke: 58,
      reachPerMessage: 72,
    }),
  });
}

/**
 * @returns {string}
 */
function generateSocialSvg() {
  return printDocument({
    ground: SPOT.performance,
    body: `${renderPrintTitle({ lines: ["TypeGraph 0.77: The Lock No", "Longer Waits for the Network"], x: 56, y: 112, size: 82 })}
  ${renderPrintMark({ x: 1010, y: 560 })}
  ${renderPadlocks({
    top: 236,
    height: 180,
    gap: 24,
    bodyWidth: 190,
    stroke: 40,
    reachPerMessage: 80,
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
