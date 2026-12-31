#!/usr/bin/env node
// PATTERN: interlock (see .claude/skills/blog-cover/SKILL.md).
//
// Two agents' streams are the two sides of a zipper. Every event is a tooth, and
// once the slider has passed they are one record that cannot be told apart.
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

const SLUG = "materializing-event-streams";

/**
 * @param {{ centerY: number; closesAt: number; spread: number; pitch: number; tooth: number }} options
 * @returns {string}
 */
function renderZipper({ centerY, closesAt, spread, pitch, tooth }) {
  /**
   * @param {number} x
   * @returns {number}
   */
  function opening(x) {
    return x >= closesAt ? 0 : spread * ((closesAt - x) / closesAt) ** 1.6;
  }

  const tape = tooth * 0.62;
  const strands = [
    { side: -1, ink: INK, phase: 0 },
    { side: 1, ink: PAPER, phase: 0.5 },
  ]
    .map(({ side, ink, phase }) => {
      const count = Math.ceil(CANVAS_WIDTH / pitch) + 3;
      const teeth = Array.from({ length: count }, (_, index) => {
        const x = (index - 1 + phase) * pitch;
        const y = centerY + side * opening(x);
        const slope = side * (opening(x + 1) - opening(x - 1)) * 0.5;
        const degrees = (Math.atan(slope) * 180) / Math.PI;
        const top = side === -1 ? -tooth * 0.75 : -tooth * 0.35;
        return `<rect x="${-pitch * 0.2}" y="${top.toFixed(1)}" width="${pitch * 0.4}" height="${(tooth * 1.1).toFixed(1)}" rx="${pitch * 0.08}" transform="translate(${x.toFixed(1)} ${y.toFixed(1)}) rotate(${degrees.toFixed(1)})"/>`;
      }).join("");
      const edge = Array.from({ length: 62 }, (_, index) => {
        const x = -20 + index * 20;
        const y = centerY + side * (opening(x) + tooth * 0.7 + tape / 2);
        return `${x} ${y.toFixed(1)}`;
      });
      return `<path d="M${edge.join("L")}" fill="none" stroke="${ink}" stroke-width="${tape}"/><g fill="${ink}">${teeth}</g>`;
    })
    .join("\n  ");
  const half = tooth * 1.05;
  const slider = `<path d="M${closesAt - half} ${centerY - half * 1.15}L${closesAt + half} ${centerY - half * 0.8}V${centerY + half * 0.8}L${closesAt - half} ${centerY + half * 1.15}z" fill="${SPOT.performance}"/>`;
  return `${strands}
  ${slider}`;
}

/**
 * @returns {string}
 */
function generateCoverSvg() {
  return printDocument({
    ground: SPOT.agents,
    body: renderZipper({
      centerY: 315,
      closesAt: 700,
      spread: 235,
      pitch: 62,
      tooth: 104,
    }),
  });
}

/**
 * @returns {string}
 */
function generateSocialSvg() {
  return printDocument({
    ground: SPOT.agents,
    body: `${renderPrintTitle({ lines: ["Turning Two Agents’", "Event Streams Into", "One Canonical Graph"], x: 56, y: 112, size: 82 })}
  ${renderPrintMark({ x: 1000, y: 38 })}
  ${renderZipper({
    centerY: 486,
    closesAt: 760,
    spread: 92,
    pitch: 42,
    tooth: 66,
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
