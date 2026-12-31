#!/usr/bin/env node
// PATTERN: one against the grain (see .claude/skills/blog-cover/SKILL.md).
//
// Validity windows run left to right through time. One was stored with its end
// before its start, so it points the other way: nothing crashed, it is simply
// backwards.
//
// Usage:
//   node generate-images.mjs [--out-dir dir]

import process from "node:process";

import {
  INK,
  PAPER,
  parseOutDirArgument,
  printDocument,
  renderPrintLabel,
  renderPrintMark,
  renderPrintTitle,
  SPOT,
  writeBlogImages,
} from "#blog-art";

const SLUG = "quietly-wrong";

/**
 * @typedef {Readonly<{ from: number; to: number; backwards?: boolean; label?: string }>} Interval
 */

/**
 * @param {{ top: number; height: number; gap: number; intervals: readonly Interval[] }} options
 * @returns {string}
 */
function renderIntervals({ top, height, gap, intervals }) {
  const nose = height / 2;
  return intervals
    .map(({ from, to, backwards = false, label }, index) => {
      const y = top + index * (height + gap);
      const bottom = y + height;
      const middle = y + height / 2;
      const outline =
        backwards ?
          `M${to} ${y}H${from + nose}L${from} ${middle}L${from + nose} ${bottom}H${to}z`
        : `M${from} ${y}H${to - nose}L${to} ${middle}L${to - nose} ${bottom}H${from}z`;
      const text =
        label === undefined ? "" : (
          renderPrintLabel({
            text: label,
            x: from + nose + 26,
            y: middle + height * 0.155,
            size: height * 0.44,
            fill: PAPER,
          })
        );
      return `<path d="${outline}" fill="${backwards ? SPOT.correctness : INK}"/>${text}`;
    })
    .join("\n  ");
}

/**
 * @returns {string}
 */
function generateCoverSvg() {
  return printDocument({
    ground: PAPER,
    body: renderIntervals({
      top: -52,
      height: 122,
      gap: 20,
      intervals: [
        { from: -20, to: 905 },
        { from: 310, to: 1290 },
        {
          from: 150,
          to: 1010,
          backwards: true,
          label: "valid_to < valid_from",
        },
        { from: -20, to: 640 },
        { from: 470, to: 1290 },
      ],
    }),
  });
}

/**
 * @returns {string}
 */
function generateSocialSvg() {
  return printDocument({
    ground: PAPER,
    body: `${renderPrintTitle({ lines: ["Five Bugs That", "Didn’t Crash"], x: 56, y: 130, size: 112 })}
  ${renderPrintMark({ x: 1000, y: 38 })}
  ${renderIntervals({
    top: 308,
    height: 98,
    gap: 17,
    intervals: [
      { from: -20, to: 905 },
      { from: 310, to: 1130, backwards: true },
      { from: -20, to: 700 },
    ],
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
