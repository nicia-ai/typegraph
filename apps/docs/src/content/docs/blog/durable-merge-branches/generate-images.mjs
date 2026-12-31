#!/usr/bin/env node
// PATTERN: held open (see .claude/skills/blog-cover/SKILL.md).
//
// Two branches are one curve away from becoming one, and the merge is paused right
// there. The pause bars stand in front of it for as long as the review takes.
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

const SLUG = "durable-merge-branches";

/**
 * @param {{ from: readonly [number, number]; mergeY: number; thickness: number; bendStart: number; bendEnd: number; pauseX: number; bar: number }} options
 * @returns {string}
 */
function renderPausedMerge({
  from,
  mergeY,
  thickness,
  bendStart,
  bendEnd,
  pauseX,
  bar,
}) {
  const middle = (bendStart + bendEnd) / 2;
  const branches = from
    .map(
      (y) =>
        `<path d="M-20 ${y}H${bendStart}C${middle} ${y} ${middle} ${mergeY} ${bendEnd} ${mergeY}H${CANVAS_WIDTH + 20}"/>`,
    )
    .join("");
  const pause = [pauseX, pauseX + bar * 1.9]
    .map(
      (x) =>
        `<rect x="${x}" width="${bar}" height="${CANVAS_HEIGHT}" fill="${INK}"/>`,
    )
    .join("");
  return `<g fill="none" stroke="${PAPER}" stroke-width="${thickness}">${branches}</g>
  ${pause}`;
}

/**
 * @returns {string}
 */
function generateCoverSvg() {
  return printDocument({
    ground: SPOT.agents,
    body: renderPausedMerge({
      from: [120, 510],
      mergeY: 315,
      thickness: 132,
      bendStart: 120,
      bendEnd: 700,
      pauseX: 610,
      bar: 96,
    }),
  });
}

/**
 * @returns {string}
 */
function generateSocialSvg() {
  return printDocument({
    ground: SPOT.agents,
    body: `${renderPrintTitle({ lines: ["Merges", "That Wait"], x: 56, y: 136, size: 116 })}
  ${renderPrintMark({ x: 56, y: 576 })}
  ${renderPausedMerge({
    from: [336, 510],
    mergeY: 423,
    thickness: 76,
    bendStart: 200,
    bendEnd: 780,
    pauseX: 700,
    bar: 92,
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
