#!/usr/bin/env node
// PATTERN: overprint (see .claude/skills/blog-cover/SKILL.md).
//
// Two feeds are two printing screens on one grid. Where their records match, the
// inks overprint into one dark dot. One pair will not register, and stays two.
// This is the one cover that needs two spot colours: the overprint is the point.
//
// Usage:
//   node generate-images.mjs [--out-dir dir]

import process from "node:process";

import {
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  PAPER,
  parseOutDirArgument,
  printDocument,
  renderPrintMark,
  renderPrintTitle,
  SPOT,
  writeBlogImages,
} from "#blog-art";

const SLUG = "graph-merge";

/**
 * @typedef {Readonly<{ centerX: number; ink: string; drift: -1 | 1 }>} Screen
 */

/**
 * @param {{ screens: readonly Screen[]; radius: number; pitch: number; unmatched: Readonly<{ column: number; row: number }> }} options
 * @returns {string}
 */
function renderScreens({ screens, radius, pitch, unmatched }) {
  const centerY = CANVAS_HEIGHT / 2;
  const columns = Array.from(
    { length: Math.ceil(CANVAS_WIDTH / pitch) + 1 },
    (_, column) => column,
  );
  const rows = Array.from(
    { length: Math.ceil(CANVAS_HEIGHT / pitch) + 1 },
    (_, row) => row,
  );

  return screens
    .map(({ centerX, ink, drift }) => {
      const dots = columns.flatMap((column) =>
        rows.map((row) => {
          const x = (column + 0.5) * pitch;
          const y = row * pitch + (centerY % pitch);
          const distance = Math.hypot(x - centerX, y - centerY) / radius;
          const columnGap = Math.abs(column - unmatched.column);
          const rowGap = Math.abs(row - unmatched.row);
          if (distance > 1) return "";
          if (columnGap === 0 && rowGap === 0) {
            const offset = drift * pitch * 0.42;
            return `<circle cx="${x + offset}" cy="${y + offset}" r="${pitch * 0.4}"/>`;
          }
          if (columnGap <= 1 && rowGap <= 1) return "";
          const dotRadius = pitch * (0.47 - 0.3 * distance ** 2.2);
          return `<circle cx="${x}" cy="${y}" r="${dotRadius.toFixed(1)}"/>`;
        }),
      );
      return `<g fill="${ink}" style="mix-blend-mode: multiply">${dots.join("")}</g>`;
    })
    .join("\n  ");
}

/**
 * @returns {string}
 */
function generateCoverSvg() {
  return printDocument({
    ground: PAPER,
    body: renderScreens({
      screens: [
        { centerX: 330, ink: SPOT.schema, drift: -1 },
        { centerX: 870, ink: SPOT.correctness, drift: 1 },
      ],
      radius: 510,
      pitch: 60,
      unmatched: { column: 10, row: 4 },
    }),
  });
}

/**
 * @returns {string}
 */
function generateSocialSvg() {
  return printDocument({
    ground: PAPER,
    body: `${renderPrintTitle({
      lines: [
        "Merging Two",
        "Feeds That",
        "Disagree About",
        "the Same Patient",
      ],
      x: 56,
      y: 126,
      size: 77,
    })}
  ${renderPrintMark({ x: 56, y: 556 })}
  <svg x="660" width="540" height="${CANVAS_HEIGHT}" viewBox="322 0 540 ${CANVAS_HEIGHT}">
  ${renderScreens({
    screens: [
      { centerX: 470, ink: SPOT.schema, drift: -1 },
      { centerX: 770, ink: SPOT.correctness, drift: 1 },
    ],
    radius: 345,
    pitch: 46,
    unmatched: { column: 13, row: 6 },
  })}
  </svg>`,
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
