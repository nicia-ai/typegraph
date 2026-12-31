#!/usr/bin/env node
// PATTERN: <name one from .claude/skills/blog-cover/SKILL.md>
//
// Starting point for a new post's cover and social images. Read the
// blog-cover skill before editing. This does NOT render a usable cover as-is:
// replace renderArt() with one huge shape that acts out the post's subject,
// and say in this comment what the shape means.
//
// Usage:
//   node generate-images.mjs [--out-dir dir]

import process from "node:process";

import {
  parseOutDirArgument,
  printDocument,
  renderPrintLabel,
  renderPrintMark,
  renderPrintTitle,
  SPOT,
  writeBlogImages,
} from "#blog-art";

const SLUG = "my-post";
const GROUND = SPOT.schema;

/**
 * @returns {string}
 */
function renderArt() {
  return renderPrintLabel({
    text: "Replace renderArt()",
    x: 56,
    y: 400,
    size: 60,
  });
}

/**
 * @returns {string}
 */
function generateCoverSvg() {
  return printDocument({ ground: GROUND, body: renderArt() });
}

/**
 * @returns {string}
 */
function generateSocialSvg() {
  return printDocument({
    ground: GROUND,
    body: `${renderPrintTitle({ lines: ["Post Title,", "Broken by Hand"], x: 56, y: 130, size: 100 })}
  ${renderPrintMark({ x: 56, y: 556 })}
  ${renderArt()}`,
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
