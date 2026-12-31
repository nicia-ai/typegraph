#!/usr/bin/env node
// PATTERN: many into one (see .claude/skills/blog-cover/SKILL.md).
//
// Every hairline is a read, broken by the round trips it waits on. They compress
// into one uninterrupted stroke, which is the single statement.
//
// Usage:
//   node generate-images.mjs [--out-dir dir]

import process from "node:process";

import {
  CANVAS_WIDTH,
  INK,
  parseOutDirArgument,
  printDocument,
  renderPrintMark,
  renderPrintTitle,
  SPOT,
  writeBlogImages,
} from "#blog-art";

const SLUG = "one-statement-reads";

const GROUND = SPOT.performance;
const HAIRLINE_WIDTH = 2.3;
const BREAK_WIDTH = 16;
const BREAKS_PER_LINE = 5;
// Successive multiples of the golden ratio never line up, so the breaks read
// as texture instead of forming columns.
const GOLDEN_RATIO = 0.618034;

/**
 * @param {{ count: number; top: number; bottom: number; strokeY: number; strokeWidth: number; bendStart: number; bendEnd: number }} options
 * @returns {string}
 */
function renderFunnel({
  count,
  top,
  bottom,
  strokeY,
  strokeWidth,
  bendStart,
  bendEnd,
}) {
  const strokeTop = strokeY - strokeWidth / 2;
  const middle = (bendStart + bendEnd) / 2;
  const lines = Array.from({ length: count }, (_, index) => {
    const share = index / (count - 1);
    const y = top + share * (bottom - top);
    const end = strokeTop + share * strokeWidth;
    const breaks = Array.from({ length: BREAKS_PER_LINE }, (_unused, slot) => {
      const jitter = (index * GOLDEN_RATIO + slot * 0.137) % 1;
      const x = ((slot + jitter * 0.85) / BREAKS_PER_LINE) * (bendStart - 20);
      return `<rect x="${x.toFixed(1)}" y="${(y - 2).toFixed(1)}" width="${BREAK_WIDTH}" height="4" fill="${GROUND}"/>`;
    }).join("");
    return `<path d="M-5 ${y.toFixed(1)}H${bendStart}C${middle} ${y.toFixed(1)} ${middle} ${end.toFixed(1)} ${bendEnd} ${end.toFixed(1)}" fill="none" stroke="${INK}" stroke-width="${HAIRLINE_WIDTH}"/>${breaks}`;
  }).join("\n  ");
  return `${lines}
  <rect x="${bendEnd - 1}" y="${strokeTop - 1}" width="${CANVAS_WIDTH - bendEnd + 1}" height="${strokeWidth + 2}" fill="${INK}"/>`;
}

/**
 * @returns {string}
 */
function generateCoverSvg() {
  return printDocument({
    ground: GROUND,
    body: renderFunnel({
      count: 90,
      top: 8,
      bottom: 622,
      strokeY: 372,
      strokeWidth: 128,
      bendStart: 520,
      bendEnd: 860,
    }),
  });
}

/**
 * @returns {string}
 */
function generateSocialSvg() {
  return printDocument({
    ground: GROUND,
    body: `${renderPrintTitle({ lines: ["Replacing the N+1 Loop", "With One Statement"], x: 56, y: 122, size: 94 })}
  ${renderPrintMark({ x: 56, y: 562 })}
  ${renderFunnel({
    count: 46,
    top: 262,
    bottom: 535,
    strokeY: 480,
    strokeWidth: 88,
    bendStart: 560,
    bendEnd: 860,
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
