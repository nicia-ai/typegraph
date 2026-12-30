#!/usr/bin/env node
// PATTERN: refused at the wall (see .claude/skills/blog-cover/SKILL.md).
//
// A chain of dependencies bends round until its last link is about to reach its
// first. The wall between them is the acyclic rule: the loop never closes.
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

const SLUG = "an-ontology-that-holds";

/**
 * @param {{ centerX: number; centerY: number; radius: number; thickness: number; links: number; wallDegrees: number }} options
 * @returns {string}
 */
function renderChain({
  centerX,
  centerY,
  radius,
  thickness,
  links,
  wallDegrees,
}) {
  const inner = radius - thickness / 2;
  const outer = radius + thickness / 2;
  const wallClearance = 9;
  const point = 6;
  const gap = 2.5;
  const step = (360 - 2 * wallClearance - point) / links;

  /**
   * @param {number} distance
   * @param {number} degrees
   * @returns {string}
   */
  function at(distance, degrees) {
    const angle = ((wallDegrees + degrees) * Math.PI) / 180;
    return `${(centerX + distance * Math.cos(angle)).toFixed(1)} ${(centerY + distance * Math.sin(angle)).toFixed(1)}`;
  }

  const chain = Array.from({ length: links }, (_, index) => {
    const start = wallClearance + index * step;
    const end = start + step - gap;
    const notch = index === 0 ? start : start + point;
    return `<path d="M${at(outer, start)}A${outer} ${outer} 0 0 1 ${at(outer, end)}L${at(radius, end + point)}L${at(inner, end)}A${inner} ${inner} 0 0 0 ${at(inner, start)}L${at(radius, notch)}z" fill="${index === links - 1 ? INK : PAPER}"/>`;
  }).join("\n  ");
  const overhang = 46;
  return `${chain}
  <path d="M${at(inner - overhang, 0)}L${at(outer + overhang, 0)}" stroke="${SPOT.correctness}" stroke-width="34"/>`;
}

/**
 * @returns {string}
 */
function generateCoverSvg() {
  return printDocument({
    ground: SPOT.schema,
    body: renderChain({
      centerX: 560,
      centerY: 330,
      radius: 345,
      thickness: 140,
      links: 9,
      wallDegrees: 0,
    }),
  });
}

/**
 * @returns {string}
 */
function generateSocialSvg() {
  return printDocument({
    ground: SPOT.schema,
    body: `${renderPrintTitle({ lines: ["An Ontology", "That Holds"], x: 56, y: 140, size: 100, fill: PAPER })}
  ${renderPrintMark({ x: 56, y: 556, fill: PAPER })}
  ${renderChain({
    centerX: 960,
    centerY: 350,
    radius: 285,
    thickness: 116,
    links: 9,
    wallDegrees: 180,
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
