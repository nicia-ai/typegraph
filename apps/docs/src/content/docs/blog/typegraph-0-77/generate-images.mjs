#!/usr/bin/env node
// PATTERN: the wider gate (see .claude/skills/blog-cover/SKILL.md).
//
// A crowd of writes waits at one wall. Through the slit goes what one history
// graph took per second on 0.76, through the opening what it takes on 0.77.
// Every row of dots is the same rate, so the two gaps are to scale.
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

const SLUG = "typegraph-0-77";

/** Node creates per second on one history graph, 32 clients. */
const CREATES_PER_SECOND = { before: 243, after: 2436 };
const OPEN_ROWS = Math.round(
  CREATES_PER_SECOND.after / CREATES_PER_SECOND.before,
);

/**
 * @param {{ top: number; pitch: number; radius: number; wallLeft: number; wallRight: number; slitRow: number; openRow: number }} options
 * @returns {string}
 */
function renderGate({
  top,
  pitch,
  radius,
  wallLeft,
  wallRight,
  slitRow,
  openRow,
}) {
  const rows = Math.ceil((CANVAS_HEIGHT - top) / pitch) + 1;
  // Dots sit on one grid whose first column behind the wall touches it.
  const waiting = Math.ceil(wallLeft / pitch);
  const columns = Math.ceil(CANVAS_WIDTH / pitch) + 1;
  const passes = (/** @type {number} */ row) =>
    row === slitRow || (row >= openRow && row < openRow + OPEN_ROWS);
  const rowTop = (/** @type {number} */ row) => top + row * pitch;

  const dots = Array.from({ length: rows }, (_, row) => {
    const y = rowTop(row) + pitch / 2;
    return Array.from(
      { length: passes(row) ? columns : waiting },
      (_, column) => {
        const x = wallLeft + (column - waiting + 0.5) * pitch;
        return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${radius}"/>`;
      },
    ).join("");
  }).join("\n  ");

  const wall = Array.from({ length: rows }, (_, row) => row)
    .filter((row) => !passes(row))
    .map(
      (row) =>
        `<rect x="${wallLeft}" y="${rowTop(row)}" width="${wallRight - wallLeft}" height="${pitch + 1}"/>`,
    )
    .join("");

  return `<g fill="${INK}">${dots}</g>
  <g fill="${SPOT.performance}">${wall}</g>`;
}

/**
 * @returns {string}
 */
function generateCoverSvg() {
  return printDocument({
    ground: PAPER,
    body: renderGate({
      top: 0,
      pitch: 42,
      radius: 14,
      wallLeft: 462,
      wallRight: 798,
      slitRow: 1,
      openRow: 4,
    }),
  });
}

/**
 * @returns {string}
 */
function generateSocialSvg() {
  return printDocument({
    ground: PAPER,
    body: `${renderPrintTitle({ lines: ["TypeGraph 0.77: History", "Without the Queue"], x: 56, y: 118, size: 92 })}
  ${renderPrintMark({ x: 1010, y: 160 })}
  ${renderGate({
    top: 246,
    pitch: 27.5,
    radius: 9,
    wallLeft: 440,
    wallRight: 720,
    slitRow: 1,
    openRow: 3,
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
