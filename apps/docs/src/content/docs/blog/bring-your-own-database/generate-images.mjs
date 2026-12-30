#!/usr/bin/env node
// PATTERN: interchangeable part (see .claude/skills/blog-cover/SKILL.md).
//
// A database is a stack of discs, and one slot in this one is open. The disc
// sliding into it is yours: a different colour, cut to exactly the same size.
//
// Usage:
//   node generate-images.mjs [--out-dir dir]

import process from "node:process";

import {
  CANVAS_HEIGHT,
  INK,
  parseOutDirArgument,
  printDocument,
  renderPrintMark,
  renderPrintTitle,
  SPOT,
  writeBlogImages,
} from "#blog-art";

const SLUG = "bring-your-own-database";

const GROUND = SPOT.engines;

/**
 * @param {{ centerX: number; top: number; radiusX: number; radiusY: number; thickness: number; ink: string; seam: number }} options
 * @returns {string}
 */
function renderDisc({ centerX, top, radiusX, radiusY, thickness, ink, seam }) {
  const left = centerX - radiusX;
  const right = centerX + radiusX;
  const bottom = top + thickness;
  const arc = `A${radiusX} ${radiusY} 0 0`;
  const side = `V${bottom}${arc} 1 ${left} ${bottom}z`;
  // The ground-coloured backing keeps the seam open over whatever is behind.
  return `<path d="M${left} ${top - seam}${arc} 1 ${right} ${top - seam}${side}" fill="${GROUND}"/>
  <ellipse cx="${centerX}" cy="${top - seam}" rx="${radiusX}" ry="${radiusY}" fill="${ink}"/>
  <path d="M${left} ${top}${arc} 0 ${right} ${top}${side}" fill="${ink}"/>`;
}

/**
 * Discs are painted bottom to top so each one covers the one it rests on.
 * @param {{ centerX: number; top: number; radiusX: number; radiusY: number; thickness: number; pitch: number; openSlot: number; slide: number; seam: number }} options
 * @returns {string}
 */
function renderStack({ centerX, top, pitch, openSlot, slide, ...disc }) {
  const count = Math.ceil((CANVAS_HEIGHT - top) / pitch) + 1;
  return Array.from({ length: count }, (_, index) => {
    const slot = count - 1 - index;
    const isYours = slot === openSlot;
    return renderDisc({
      ...disc,
      centerX: isYours ? centerX + slide : centerX,
      top: top + slot * pitch,
      ink: isYours ? SPOT.correctness : INK,
    });
  }).join("\n  ");
}

/**
 * @returns {string}
 */
function generateCoverSvg() {
  return printDocument({
    ground: GROUND,
    body: renderStack({
      centerX: 450,
      top: 66,
      radiusX: 390,
      radiusY: 70,
      thickness: 150,
      pitch: 169,
      openSlot: 1,
      slide: 430,
      seam: 9,
    }),
  });
}

/**
 * @returns {string}
 */
function generateSocialSvg() {
  return printDocument({
    ground: GROUND,
    body: `${renderStack({
      centerX: 850,
      top: 82,
      radiusX: 235,
      radiusY: 56,
      thickness: 128,
      pitch: 144,
      openSlot: 1,
      slide: 250,
      seam: 7,
    })}
  ${renderPrintTitle({ lines: ["Bring", "Your Own", "Database"], x: 56, y: 140, size: 120 })}
  ${renderPrintMark({ x: 56, y: 556 })}`,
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
