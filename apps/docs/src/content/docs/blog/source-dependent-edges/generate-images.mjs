#!/usr/bin/env node
// PATTERN: matched joints (see .claude/skills/blog-cover/SKILL.md).
//
// Each source kind on the left is cut with its own joint, and only one target on
// the right is cut to receive it. Swap any two and nothing closes.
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

const SLUG = "source-dependent-edges";

/**
 * Each joint runs down the edge of a block, bulging right by `depth`.
 * @type {readonly ((x: number, middle: number, depth: number) => string)[]}
 */
const JOINTS = [
  (x, middle, depth) =>
    `V${middle - depth}A${depth} ${depth} 0 0 1 ${x} ${middle + depth}`,
  (x, middle, depth) =>
    `V${middle - depth}H${x + depth}V${middle + depth}H${x}`,
  (x, middle, depth) =>
    `V${middle - depth}L${x + depth} ${middle}L${x} ${middle + depth}`,
];

/**
 * @param {{ left: number; joint: number; opening: number; gap: number; depth: number }} options
 * @returns {string}
 */
function renderJoints({ left, joint, opening, gap, depth }) {
  const height = (CANVAS_HEIGHT - gap * (JOINTS.length - 1)) / JOINTS.length;
  return JOINTS.map((cut, index) => {
    const top = index * (height + gap);
    const bottom = top + height;
    const middle = top + height / 2;
    const target = joint + opening;
    return `<path d="M${left} ${top}H${joint}${cut(joint, middle, depth)}V${bottom}H${left}z" fill="${INK}"/>
  <path d="M${CANVAS_WIDTH} ${top}H${target}${cut(target, middle, depth)}V${bottom}H${CANVAS_WIDTH}z" fill="${SPOT.schema}"/>`;
  }).join("\n  ");
}

/**
 * @returns {string}
 */
function generateCoverSvg() {
  return printDocument({
    ground: PAPER,
    body: renderJoints({
      left: 0,
      joint: 490,
      opening: 96,
      gap: 16,
      depth: 80,
    }),
  });
}

/**
 * @returns {string}
 */
function generateSocialSvg() {
  return printDocument({
    ground: PAPER,
    body: `${renderPrintTitle({ lines: ["Letting an", "Edge’s Targets", "Depend on", "Its Source"], x: 56, y: 128, size: 88 })}
  ${renderPrintMark({ x: 56, y: 556 })}
  ${renderJoints({
    left: 700,
    joint: 820,
    opening: 64,
    gap: 14,
    depth: 74,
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
