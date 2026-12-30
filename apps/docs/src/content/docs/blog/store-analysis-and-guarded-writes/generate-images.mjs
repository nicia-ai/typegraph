#!/usr/bin/env node
// PATTERN: the field opens (see .claude/skills/blog-cover/SKILL.md).
//
// Every line is a row in the store. Before anything is written, the rows part and
// the store looks back.
//
// Usage:
//   node generate-images.mjs [--out-dir dir]

import process from "node:process";

import {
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

const SLUG = "store-analysis-and-guarded-writes";

/**
 * @param {{ centerX: number; centerY: number; halfHeight: number; rows: number; lid: number; halfWidth: number; iris: number; line: number }} options
 * @returns {string}
 */
function renderEye({
  centerX,
  centerY,
  halfHeight,
  rows,
  lid,
  halfWidth,
  iris,
  line,
}) {
  /**
   * How far the innermost row has lifted at `x`.
   * @param {number} x
   * @returns {number}
   */
  function lift(x) {
    const reach = Math.min(1, Math.abs(x - centerX) / halfWidth);
    return lid * Math.cos((reach * Math.PI) / 2) ** 1.5;
  }

  const lines = [-1, 1]
    .flatMap((side) =>
      Array.from({ length: rows }, (_, row) => {
        const rest = ((row + 0.5) / rows) * halfHeight;
        const points = Array.from({ length: 121 }, (_unused, step) => {
          const x = (step / 120) * CANVAS_WIDTH;
          const opening = lift(x);
          const y = opening + (rest * (halfHeight - opening)) / halfHeight;
          return `${x} ${(centerY + side * y).toFixed(1)}`;
        });
        return `<path d="M${points.join("L")}"/>`;
      }),
    )
    .join("");
  return `<g fill="none" stroke="${INK}" stroke-width="${line}">${lines}</g>
  <circle cx="${centerX}" cy="${centerY}" r="${iris}" fill="${SPOT.correctness}"/>
  <circle cx="${centerX}" cy="${centerY}" r="${iris * 0.44}" fill="${INK}"/>`;
}

/**
 * @returns {string}
 */
function generateCoverSvg() {
  return printDocument({
    ground: PAPER,
    body: renderEye({
      centerX: 600,
      centerY: 315,
      halfHeight: 325,
      rows: 17,
      lid: 178,
      halfWidth: 500,
      iris: 138,
      line: 7.5,
    }),
  });
}

/**
 * @returns {string}
 */
function generateSocialSvg() {
  return printDocument({
    ground: PAPER,
    body: `${renderPrintTitle({ lines: ["Look Before", "You Write"], x: 56, y: 130, size: 112 })}
  ${renderPrintMark({ x: 1000, y: 38 })}
  ${renderEye({
    centerX: 700,
    centerY: 450,
    halfHeight: 188,
    rows: 11,
    lid: 100,
    halfWidth: 420,
    iris: 78,
    line: 6,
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
