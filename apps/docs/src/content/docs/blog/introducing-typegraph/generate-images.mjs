#!/usr/bin/env node
// PATTERN: parts closing into a whole (see .claude/skills/blog-cover/SKILL.md).
//
// A graph database, an ORM and a vector store are three pieces of one hexagon,
// the shape in the TypeGraph logo, drawn just before they close. The launch post
// is the one cover that carries three spot colours, one per piece.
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

const SLUG = "introducing-typegraph";

/**
 * @param {number} degrees
 * @param {number} distance
 * @returns {readonly [number, number]}
 */
function offset(degrees, distance) {
  const angle = (degrees * Math.PI) / 180;
  return [distance * Math.cos(angle), distance * Math.sin(angle)];
}

/**
 * @param {{ centerX: number; centerY: number; radius: number; spread: number }} options
 * @returns {string}
 */
function renderHexagon({ centerX, centerY, radius, spread }) {
  const pieces = [
    { direction: -90, ink: SPOT.performance },
    { direction: 30, ink: SPOT.schema },
    { direction: 150, ink: SPOT.correctness },
  ];
  return pieces
    .map(({ direction, ink }) => {
      const [shiftX, shiftY] = offset(direction, spread);
      const corners = [-60, 0, 60].map((turn) => {
        const [x, y] = offset(direction + turn, radius);
        return `${(centerX + shiftX + x).toFixed(1)} ${(centerY + shiftY + y).toFixed(1)}`;
      });
      return `<path d="M${centerX + shiftX} ${centerY + shiftY}L${corners.join("L")}z" fill="${ink}"/>`;
    })
    .join("\n  ");
}

/**
 * @returns {string}
 */
function generateCoverSvg() {
  return printDocument({
    ground: INK,
    body: renderHexagon({
      centerX: 600,
      centerY: 315,
      radius: 280,
      spread: 26,
    }),
  });
}

/**
 * @returns {string}
 */
function generateSocialSvg() {
  return printDocument({
    ground: INK,
    body: `${renderPrintTitle({ lines: ["Introducing", "TypeGraph"], x: 56, y: 150, size: 112, fill: PAPER })}
  ${renderPrintMark({ x: 56, y: 556, fill: PAPER })}
  ${renderHexagon({ centerX: 925, centerY: 325, radius: 262, spread: 24 })}`,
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
