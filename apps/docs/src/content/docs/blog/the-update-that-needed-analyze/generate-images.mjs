#!/usr/bin/env node
// PATTERN: true-scale measurement (see .claude/skills/blog-cover/SKILL.md).
//
// The same 10,000-row UPDATE before and after, on one honest scale: 92.5 s has
// to double back across the whole canvas to fit, and 0.55 s is the stub. The
// stub's length is computed from the drawn path, never placed by eye.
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

const SLUG = "the-update-that-needed-analyze";

const BEFORE_SECONDS = 92.5;
const AFTER_SECONDS = 0.55;

/**
 * @param {{ left: number; right: number; top: number; rows: number; pitch: number; thickness: number; stubY: number }} options
 * @returns {string}
 */
function renderSwitchback({ left, right, top, rows, pitch, thickness, stubY }) {
  const turn = pitch / 2;
  const passes = Array.from({ length: rows }, (_, row) => {
    const rightward = row % 2 === 0;
    const bend =
      row === rows - 1 ?
        ""
      : `a${turn} ${turn} 0 0 ${rightward ? 1 : 0} 0 ${pitch}`;
    return `H${rightward ? right : left}${bend}`;
  }).join("");
  const length = rows * (right - left) + (rows - 1) * Math.PI * turn;
  const stubLength = (length * AFTER_SECONDS) / BEFORE_SECONDS;
  const stub = `<rect x="${left}" y="${stubY - thickness / 2}" width="${stubLength.toFixed(1)}" height="${thickness}" fill="${PAPER}"/>`;
  const size = thickness * 0.8;
  const baseline = size * 0.35;
  const labels = `${renderPrintLabel({ text: `${BEFORE_SECONDS} s`, x: left + 14, y: top + baseline, size, fill: INK })}
  ${renderPrintLabel({ text: `${AFTER_SECONDS} s`, x: left + stubLength + 18, y: stubY + baseline, size, fill: PAPER })}`;
  return `<path d="M${left} ${top}${passes}" fill="none" stroke="${SPOT.performance}" stroke-width="${thickness}"/>
  ${stub}
  ${labels}`;
}

/**
 * @returns {string}
 */
function generateCoverSvg() {
  return printDocument({
    ground: INK,
    body: renderSwitchback({
      left: 70,
      right: 1130,
      top: 196,
      rows: 6,
      pitch: 76,
      thickness: 50,
      stubY: 82,
    }),
  });
}

/**
 * @returns {string}
 */
function generateSocialSvg() {
  return printDocument({
    ground: INK,
    body: `${renderPrintTitle({
      lines: ["The Bulk Update That", "Was Fast Until Nobody", "Ran ANALYZE"],
      x: 56,
      y: 112,
      size: 88,
      fill: PAPER,
    })}
  ${renderPrintMark({ x: 990, y: 562, fill: PAPER })}
  ${renderSwitchback({
    left: 60,
    right: 1140,
    top: 356,
    rows: 4,
    pitch: 54,
    thickness: 36,
    stubY: 586,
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
