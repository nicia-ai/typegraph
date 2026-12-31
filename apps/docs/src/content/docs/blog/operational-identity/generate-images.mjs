#!/usr/bin/env node
// PATTERN: continuous across the seam (see .claude/skills/blog-cover/SKILL.md).
//
// Two records that look like opposites, one the negative of the other. Every ridge
// of the fingerprint carries across the seam, so they are the same person.
//
// Usage:
//   node generate-images.mjs [--out-dir dir]

import process from "node:process";

import {
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  INK,
  parseOutDirArgument,
  printDocument,
  renderPrintMark,
  renderPrintTitle,
  SPOT,
  writeBlogImages,
} from "#blog-art";

const SLUG = "operational-identity";

/**
 * @param {{ seamX: number; centerY: number; ridges: number; pitch: number }} options
 * @returns {string}
 */
function renderFingerprint({ seamX, centerY, ridges, pitch }) {
  const lines = Array.from({ length: ridges }, (_, index) => {
    const radius = (index + 0.5) * pitch;
    // Ridges flare as they fall, the way a loop opens toward the wrist.
    const flare = radius * 0.16;
    const foot = CANVAS_HEIGHT + 20;
    const knee = (centerY + foot) / 2;
    return `<path d="M${seamX - radius - flare} ${foot}Q${seamX - radius} ${knee} ${seamX - radius} ${centerY}A${radius} ${radius * 1.08} 0 0 1 ${seamX + radius} ${centerY}Q${seamX + radius} ${knee} ${seamX + radius + flare} ${foot}"/>`;
  }).join("");
  const halves = [
    { id: "left", x: 0, width: seamX, ink: INK },
    {
      id: "right",
      x: seamX,
      width: CANVAS_WIDTH - seamX,
      ink: SPOT.correctness,
    },
  ]
    .map(
      ({ id, x, width, ink }) =>
        `<clipPath id="${id}"><rect x="${x}" width="${width}" height="${CANVAS_HEIGHT}"/></clipPath><g clip-path="url(#${id})" fill="none" stroke="${ink}" stroke-width="${pitch * 0.52}">${lines}</g>`,
    )
    .join("\n  ");
  return `<rect x="${seamX}" width="${CANVAS_WIDTH - seamX}" height="${CANVAS_HEIGHT}" fill="${INK}"/>
  ${halves}`;
}

/**
 * @returns {string}
 */
function generateCoverSvg() {
  return printDocument({
    ground: SPOT.correctness,
    body: renderFingerprint({
      seamX: 600,
      centerY: 330,
      ridges: 16,
      pitch: 44,
    }),
  });
}

/**
 * @returns {string}
 */
function generateSocialSvg() {
  return printDocument({
    ground: SPOT.correctness,
    body: `${renderPrintTitle({ lines: ["Tracking", "Which Records", "Are the Same", "Person"], x: 56, y: 128, size: 88 })}
  ${renderPrintMark({ x: 56, y: 556 })}
  ${renderFingerprint({ seamX: 930, centerY: 330, ridges: 7, pitch: 34 })}`,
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
