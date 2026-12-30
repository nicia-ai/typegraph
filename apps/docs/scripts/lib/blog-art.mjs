// Shared primitives for blog cover and social images: canvas size, the ink
// palette, the bundled typeface, titles and the logo mark. Every post's
// generate-images.mjs draws its own art and imports the rest from here as
// "#blog-art". The style itself is described in the blog-cover skill.

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

export const CANVAS_WIDTH = 1200;
export const CANVAS_HEIGHT = 630;

export const INK = "#16150f";
export const PAPER = "#e9e8e2";

/** Spot colours, keyed by what the post is about. */
export const SPOT = /** @type {const} */ ({
  correctness: "#e8391d",
  performance: "#eeb01e",
  agents: "#1f9d63",
  schema: "#1d4fd7",
  engines: "#f29bb4",
});

const PRINT_FONT_URL = new URL("fonts/archivo-latin.woff2", import.meta.url);
const PRINT_LINE_HEIGHT = 0.96;
const PRINT_TRACKING = -0.022;

/**
 * @param {string} text
 * @returns {string}
 */
function escapeXml(text) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/**
 * @param {string} bodyMarkup
 * @returns {string}
 */
function svgDocument(bodyMarkup) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${CANVAS_WIDTH} ${CANVAS_HEIGHT}" width="${CANVAS_WIDTH}" height="${CANVAS_HEIGHT}">
${bodyMarkup}
</svg>
`;
}

/**
 * An SVG document on a flat ground with the title face embedded, so a render
 * never depends on which fonts the machine or wrapping page happens to have.
 * @param {{ ground: string; body: string }} options
 * @returns {string}
 */
export function printDocument({ ground, body }) {
  const font = readFileSync(PRINT_FONT_URL).toString("base64");
  return svgDocument(`<style>
    @font-face { font-family: "Archivo Print"; src: url(data:font/woff2;base64,${font}) format("woff2"); font-weight: 100 900; font-stretch: 62% 125%; }
    text { font-family: "Archivo Print"; font-weight: 800; font-stretch: 84%; }
  </style>
  <rect width="${CANVAS_WIDTH}" height="${CANVAS_HEIGHT}" fill="${ground}"/>
  ${body}`);
}

/**
 * @param {{ text: string; x: number; y: number; size: number; fill?: string }} options
 * @returns {string}
 */
export function renderPrintLabel({ text, x, y, size, fill = INK }) {
  return `<text x="${x}" y="${y}" font-size="${size}" letter-spacing="${(size * PRINT_TRACKING).toFixed(2)}" fill="${fill}">${escapeXml(text)}</text>`;
}

/**
 * A social-card title. Line breaks are chosen by hand: at this size a bad
 * break is the most visible thing on the card.
 * @param {{ lines: readonly string[]; x: number; y: number; size: number; fill?: string }} options
 * @returns {string}
 */
export function renderPrintTitle({ lines, x, y, size, fill = INK }) {
  return lines
    .map((text, index) =>
      renderPrintLabel({
        text,
        x,
        y: y + index * size * PRINT_LINE_HEIGHT,
        size,
        fill,
      }),
    )
    .join("\n  ");
}

/**
 * The logo mark and wordmark in one ink, for social cards only.
 * @param {{ x: number; y: number; fill?: string }} options
 * @returns {string}
 */
export function renderPrintMark({ x, y, fill = INK }) {
  return `<g transform="translate(${x}, ${y}) scale(0.42)" fill="${fill}">
    <path d="M50 40V10M62 56l26 14M38 56L12 82" stroke="${fill}" stroke-width="6"/>
    <path d="M50 28l20 12v24L50 76 30 64V40z"/>
    <circle cx="50" cy="10" r="10"/><circle cx="88" cy="70" r="10"/><circle cx="12" cy="82" r="10"/>
  </g>
  ${renderPrintLabel({ text: "TypeGraph", x: x + 48, y: y + 31, size: 25, fill })}`;
}

/**
 * Every generator script's CLI accepts the same `--out-dir` flag (default
 * `.`). Shared so each per-post `generate-images.mjs` doesn't hand-roll its
 * own copy of this loop.
 * @param {readonly string[]} argv
 * @returns {string | undefined}
 */
export function parseOutDirArgument(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--out-dir") return argv[index + 1];
  }
  return;
}

/**
 * Writes a post's two already-rendered SVG strings to `<slug>-cover.svg` /
 * `<slug>-social.svg` under `outDir` and prints a "Wrote ..." summary —
 * the tail every generator script's `main()` otherwise duplicates. The
 * slug prefix (not just `cover.svg`/`social.svg`) matters even though each
 * post now has its own folder: the rasterization workflow stages every
 * post's SVGs into one shared scratch directory (see the blog-cover
 * skill), where an unprefixed name would collide across posts generated
 * back to back.
 * @param {{ slug: string; outDir: string | undefined; coverSvg: string; socialSvg: string }} options
 * @returns {void}
 */
export function writeBlogImages({ slug, outDir, coverSvg, socialSvg }) {
  const resolvedOutDir = outDir ?? ".";
  const coverPath = path.join(resolvedOutDir, `${slug}-cover.svg`);
  const socialPath = path.join(resolvedOutDir, `${slug}-social.svg`);

  writeFileSync(coverPath, coverSvg);
  writeFileSync(socialPath, socialSvg);
  process.stdout.write(`Wrote ${coverPath}\nWrote ${socialPath}\n`);
}
